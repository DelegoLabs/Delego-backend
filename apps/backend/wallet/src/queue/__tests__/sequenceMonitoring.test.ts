/**
 * Sequence reservation monitoring & drift detection unit tests.
 *
 * Uses ioredis-mock so the Redis-backed helpers can be exercised without
 * external infrastructure.
 */

import { describe, it, expect, beforeEach } from "vitest";
import RedisMock from "ioredis-mock";
import type { Redis } from "ioredis";
import {
  detectSequenceGap,
  getSequenceGaps,
  resolveSequenceGap,
  getAuditTrail,
  getReservationMetrics,
  detectAndCleanupLeakedReservations,
  recordContentionEvent,
} from "../sequenceMonitoring.js";
import type { SequenceReservation } from "../txQueue.js";

const ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function makeRedis(): Redis {
  return new RedisMock() as unknown as Redis;
}

function makeReservation(overrides: Partial<SequenceReservation> = {}): SequenceReservation {
  return {
    account: ACCOUNT,
    firstSequence: "1",
    lastSequence: "10",
    size: 10,
    leaseId: `${Date.now().toString(36)}-lease`,
    expiresAt: String(Date.now() + 60_000),
    ...overrides,
  };
}

describe("sequenceMonitoring", () => {
  let redis: Redis;

  beforeEach(async () => {
    redis = makeRedis();
    await redis.flushall();
  });

  // -------------------------------------------------------------------------
  // Gap detection
  // -------------------------------------------------------------------------

  describe("detectSequenceGap", () => {
    it("returns null for consecutive sequences", async () => {
      const gap = await detectSequenceGap(ACCOUNT, "100", "101", redis);

      expect(gap).toBeNull();
      expect(await getSequenceGaps(ACCOUNT, redis)).toEqual([]);
    });

    it("returns null when the actual sequence has not moved past expected", async () => {
      expect(await detectSequenceGap(ACCOUNT, "100", "100", redis)).toBeNull();
      expect(await detectSequenceGap(ACCOUNT, "100", "99", redis)).toBeNull();
    });

    it("detects a gap and reports its size", async () => {
      const gap = await detectSequenceGap(ACCOUNT, "100", "105", redis);

      expect(gap).not.toBeNull();
      expect(gap).toMatchObject({
        account: ACCOUNT,
        expectedSequence: "100",
        actualSequence: "105",
        gapSize: 4,
        resolved: false,
      });
      expect(gap?.detectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("detects the smallest possible gap (one missing sequence)", async () => {
      const gap = await detectSequenceGap(ACCOUNT, "100", "102", redis);
      expect(gap?.gapSize).toBe(1);
    });

    it("computes gap sizes beyond Number.MAX_SAFE_INTEGER using BigInt", async () => {
      const gap = await detectSequenceGap(
        ACCOUNT,
        "9007199254740993",
        "9007199254740996",
        redis
      );

      expect(gap?.gapSize).toBe(2);
    });

    it("persists detected gaps so they can be listed later", async () => {
      await detectSequenceGap(ACCOUNT, "10", "20", redis);
      await detectSequenceGap(ACCOUNT, "30", "40", redis);

      const gaps = await getSequenceGaps(ACCOUNT, redis);
      expect(gaps).toHaveLength(2);
      expect(gaps.map((g) => g.expectedSequence)).toEqual(["10", "30"]);
    });

    it("keeps only the most recent 100 gaps", async () => {
      for (let i = 0; i < 105; i++) {
        await detectSequenceGap(ACCOUNT, "1", String(i + 3), redis);
      }

      expect(await redis.llen(`seq:gaps:${ACCOUNT}`)).toBe(100);
      const gaps = await getSequenceGaps(ACCOUNT, redis);
      expect(gaps).toHaveLength(100);
      // The 105th detection (actual 107) is last; the first five were trimmed.
      expect(gaps[0].actualSequence).toBe("8");
      expect(gaps[99].actualSequence).toBe("107");
    });

    it("records a gap_detected audit entry with context", async () => {
      await detectSequenceGap(ACCOUNT, "50", "60", redis);

      const audit = await getAuditTrail(ACCOUNT, redis);
      expect(audit[0]).toMatchObject({ account: ACCOUNT, action: "gap_detected" });
      expect(audit[0].details).toContain("expected 50");
      expect(audit[0].details).toContain("got 60");
      expect(audit[0].details).toContain("gap size 9");
    });
  });

  describe("getSequenceGaps", () => {
    it("skips malformed entries stored in Redis", async () => {
      await redis.rpush(`seq:gaps:${ACCOUNT}`, "not-json");
      await detectSequenceGap(ACCOUNT, "1", "5", redis);

      const gaps = await getSequenceGaps(ACCOUNT, redis);
      expect(gaps).toHaveLength(1);
      expect(gaps[0].gapSize).toBe(3);
    });
  });

  describe("resolveSequenceGap", () => {
    it("marks a matching unresolved gap as resolved", async () => {
      await detectSequenceGap(ACCOUNT, "100", "105", redis);

      await expect(resolveSequenceGap(ACCOUNT, "100", redis)).resolves.toBe(true);

      const gaps = await getSequenceGaps(ACCOUNT, redis);
      expect(gaps).toHaveLength(1);
      expect(gaps[0].resolved).toBe(true);
    });

    it("returns false for an already resolved gap", async () => {
      await detectSequenceGap(ACCOUNT, "100", "105", redis);
      await resolveSequenceGap(ACCOUNT, "100", redis);

      await expect(resolveSequenceGap(ACCOUNT, "100", redis)).resolves.toBe(false);
    });

    it("returns false when no gap matches the expected sequence", async () => {
      await detectSequenceGap(ACCOUNT, "100", "105", redis);

      await expect(resolveSequenceGap(ACCOUNT, "999", redis)).resolves.toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Reservation metrics & leak cleanup
  // -------------------------------------------------------------------------

  describe("getReservationMetrics", () => {
    it("counts active, expired and exhausted reservations", async () => {
      const active = makeReservation({ leaseId: `${Date.now().toString(36)}-active` });
      const expired = makeReservation({
        leaseId: `${Date.now().toString(36)}-expired`,
        expiresAt: String(Date.now() - 1_000),
      });
      const exhausted = makeReservation({
        leaseId: `${Date.now().toString(36)}-exhausted`,
        lastSequence: "10",
        size: 20,
      });

      await redis.rpush(
        `seq:reservations:${ACCOUNT}`,
        JSON.stringify(active),
        JSON.stringify(expired),
        JSON.stringify(exhausted)
      );
      await redis.set(`seq:res:${exhausted.leaseId}:cursor`, "11");

      const metrics = await getReservationMetrics(ACCOUNT, redis);

      expect(metrics.activeReservations).toBe(1);
      expect(metrics.expiredReservations).toBe(1);
      expect(metrics.exhaustedReservations).toBe(1);
      expect(metrics.avgReservationSize).toBe(Math.round((10 + 10 + 20) / 3));
    });

    it("reports contention events and the most recent gap timestamp", async () => {
      await recordContentionEvent(ACCOUNT, redis);
      await recordContentionEvent(ACCOUNT, redis);
      const gap = await detectSequenceGap(ACCOUNT, "1", "7", redis);

      const metrics = await getReservationMetrics(ACCOUNT, redis);

      expect(metrics.contentionEvents).toBe(2);
      expect(metrics.lastGapDetectedAt).toBe(gap?.detectedAt);
    });

    it("returns zeroed metrics for an account with no reservations", async () => {
      const metrics = await getReservationMetrics(ACCOUNT, redis);

      expect(metrics).toMatchObject({
        account: ACCOUNT,
        activeReservations: 0,
        expiredReservations: 0,
        exhaustedReservations: 0,
        avgReservationSize: 0,
        avgReservationDurationMs: 0,
        contentionEvents: 0,
      });
    });
  });

  describe("detectAndCleanupLeakedReservations", () => {
    it("removes expired reservations and their cursors, keeping live ones", async () => {
      const expired = makeReservation({
        leaseId: `${Date.now().toString(36)}-leaked`,
        expiresAt: String(Date.now() - 1_000),
      });
      const active = makeReservation({ leaseId: `${Date.now().toString(36)}-live` });

      await redis.rpush(
        `seq:reservations:${ACCOUNT}`,
        JSON.stringify(expired),
        JSON.stringify(active)
      );
      await redis.set(`seq:res:${expired.leaseId}:cursor`, "5");

      const result = await detectAndCleanupLeakedReservations(ACCOUNT, redis);

      expect(result.cleaned).toBe(1);
      expect(result.leaked).toHaveLength(1);
      expect(result.leaked[0].leaseId).toBe(expired.leaseId);
      expect(await redis.get(`seq:res:${expired.leaseId}:cursor`)).toBeNull();
      expect(await redis.llen(`seq:reservations:${ACCOUNT}`)).toBe(1);
    });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RevokedToken } from "./tokenTypes.js";

const getRedisClientMock = vi.hoisted(() => vi.fn());

vi.mock("../rateLimit/redisClient.js", () => ({
  getRedisClient: getRedisClientMock,
}));

import {
  TOKEN_BLACKLIST_PRUNE_INTERVAL_MS,
  isTokenRevoked,
  isTokenRevokedSync,
  listRevokedTokens,
  pruneExpiredTokens,
  resetTokenBlacklist,
  revokeToken,
} from "./tokenBlacklist.js";

function revokedEntry(jti: string, expiresInMs = 60_000): RevokedToken {
  return {
    jti,
    userId: "user-1",
    revokedAt: new Date().toISOString(),
    reason: "logout",
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  };
}

function createFakeRedis() {
  const strings = new Map<string, { value: string; ttlSeconds: number }>();
  const sets = new Map<string, Set<string>>();

  return {
    strings,
    sets,
    set: vi.fn(async (key: string, value: string, _mode: "EX", ttlSeconds: number) => {
      strings.set(key, { value, ttlSeconds });
      return "OK";
    }),
    sadd: vi.fn(async (key: string, member: string) => {
      const set = sets.get(key) ?? new Set<string>();
      set.add(member);
      sets.set(key, set);
      return 1;
    }),
    get: vi.fn(async (key: string) => strings.get(key)?.value ?? null),
  };
}

function captureLogs(): Array<Record<string, unknown>> {
  const logs: Array<Record<string, unknown>> = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    if (typeof line !== "string") return;
    try {
      logs.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // Ignore non-JSON log lines.
    }
  });
  return logs;
}

describe("tokenBlacklist", () => {
  beforeEach(() => {
    resetTokenBlacklist();
    getRedisClientMock.mockReset();
  });

  afterEach(() => {
    resetTokenBlacklist();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("rejects a freshly revoked token synchronously before Redis sync completes", () => {
    const pending = createFakeRedis();
    pending.set.mockImplementation(() => new Promise<string>(() => {}));
    getRedisClientMock.mockReturnValue(pending);

    const entry = revokedEntry("jti-immediate");
    void revokeToken(entry);

    // No `await`: the in-memory cache must already answer synchronously.
    expect(isTokenRevokedSync(entry.jti)).toBe(true);
  });

  it("mirrors revocation to Redis with a TTL derived from the token expiry", async () => {
    const redis = createFakeRedis();
    getRedisClientMock.mockReturnValue(redis);

    const entry = revokedEntry("jti-redis", 30_000);
    await revokeToken(entry);

    const stored = redis.strings.get(`auth:revoked:${entry.jti}`);
    expect(stored?.value).toBe(JSON.stringify(entry));
    expect(stored?.ttlSeconds).toBeGreaterThanOrEqual(29);
    expect(stored?.ttlSeconds).toBeLessThanOrEqual(30);
    expect(redis.sets.get("auth:revoked:set")?.has(entry.jti)).toBe(true);
  });

  it("still enforces local revocation and logs the error when Redis is down", async () => {
    const redis = createFakeRedis();
    redis.set.mockRejectedValue(new Error("connection refused"));
    getRedisClientMock.mockReturnValue(redis);
    const logs = captureLogs();

    const entry = revokedEntry("jti-redis-down");
    await expect(revokeToken(entry)).resolves.toBeUndefined();

    expect(isTokenRevokedSync(entry.jti)).toBe(true);
    await expect(isTokenRevoked(entry.jti)).resolves.toBe(true);

    const failure = logs.find((line) =>
      String(line.message).includes("Failed to mirror token revocation to Redis"),
    );
    expect(failure).toBeDefined();
    expect(failure?.jti).toBe(entry.jti);
    expect(failure?.error).toBe("connection refused");
  });

  it("logs and falls back to a miss when the Redis revocation lookup fails", async () => {
    const redis = createFakeRedis();
    redis.get.mockRejectedValue(new Error("socket closed"));
    getRedisClientMock.mockReturnValue(redis);
    const logs = captureLogs();

    await expect(isTokenRevoked("jti-unknown")).resolves.toBe(false);

    const warning = logs.find((line) =>
      String(line.message).includes("Failed to query Redis for token revocation"),
    );
    expect(warning).toBeDefined();
    expect(warning?.error).toBe("socket closed");
  });

  it("consults Redis for revocations issued by another instance", async () => {
    const redis = createFakeRedis();
    redis.strings.set("auth:revoked:jti-other-instance", {
      value: "{}",
      ttlSeconds: 60,
    });
    getRedisClientMock.mockReturnValue(redis);

    await expect(isTokenRevoked("jti-other-instance")).resolves.toBe(true);
    await expect(isTokenRevoked("jti-not-revoked")).resolves.toBe(false);
  });

  it("stops treating an entry as revoked once its JWT expiry has passed", async () => {
    const redis = createFakeRedis();
    getRedisClientMock.mockReturnValue(redis);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    await revokeToken(revokedEntry("jti-expiring", 1_000));
    expect(isTokenRevokedSync("jti-expiring")).toBe(true);

    vi.advanceTimersByTime(1_001);
    expect(isTokenRevokedSync("jti-expiring")).toBe(false);
  });

  it("prunes expired entries in bounded passes without dropping live ones", async () => {
    const redis = createFakeRedis();
    getRedisClientMock.mockReturnValue(redis);
    vi.useFakeTimers();
    const start = new Date("2026-01-01T00:00:00.000Z");
    vi.setSystemTime(start);

    const expiredCount = 250;
    for (let i = 0; i < expiredCount; i++) {
      await revokeToken(revokedEntry(`jti-expired-${i}`, 60_000));
    }
    await revokeToken(revokedEntry("jti-live", 120_000));

    // Jump past the 250 short-lived tokens' expiry without running timers, so
    // the explicit prune calls below observe all 250 expired entries.
    vi.setSystemTime(new Date(start.getTime() + 61_000));

    // Each pass removes at most 100 entries.
    expect(pruneExpiredTokens()).toBe(100);
    expect(pruneExpiredTokens()).toBe(100);
    expect(pruneExpiredTokens()).toBe(50);
    expect(pruneExpiredTokens()).toBe(0);

    expect(isTokenRevokedSync("jti-live")).toBe(true);
    expect(listRevokedTokens().map((entry) => entry.jti)).toEqual(["jti-live"]);
  });

  it("periodically sweeps expired entries on the background timer", async () => {
    const redis = createFakeRedis();
    getRedisClientMock.mockReturnValue(redis);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    await revokeToken(revokedEntry("jti-sweep", 1_000));

    vi.advanceTimersByTime(TOKEN_BLACKLIST_PRUNE_INTERVAL_MS);
    // The periodic sweep already removed it; no explicit prune call needed.
    expect(pruneExpiredTokens()).toBe(0);
    expect(listRevokedTokens()).toEqual([]);
  });

  it("ignores missing jti values", async () => {
    expect(isTokenRevokedSync(undefined)).toBe(false);
    await expect(isTokenRevoked(undefined)).resolves.toBe(false);
  });
});

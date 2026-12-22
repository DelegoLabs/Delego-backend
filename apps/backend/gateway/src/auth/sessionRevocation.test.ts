import { describe, it, expect, beforeEach } from "vitest";
import {
  AUTH_SESSIONS_REVOKED_CHANNEL,
  hydrateUserSessionRevocations,
  isUserSessionRevoked,
  isUserSessionRevokedSync,
  markUserSessionsRevoked,
  resetSessionRevocationStateForTests,
  revokeRedisSessionsForUser,
  startSessionRevocationListener,
  stopSessionRevocationListener,
  type SessionRevocationRedisClient,
} from "./sessionRevocation.js";

interface FakeRedisOptions {
  pageSize?: number;
  pipelineResults?: Array<[Error | null, unknown]>;
  pipelineExecReject?: Error;
  pipelineNull?: boolean;
  scanReject?: Error;
  setReject?: Error;
  publishReject?: Error;
  getReject?: Error;
}

function createFakeRedis(options: FakeRedisOptions = {}) {
  const strings = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const published: Array<{ channel: string; message: string }> = [];
  const listeners = new Set<(channel: string, message: string) => void>();
  const scanCalls: Array<{ cursor: string; args: Array<string | number> }> = [];
  const deleted: string[] = [];
  const setCalls: Array<{ key: string; value: string; mode: string; seconds: number }> = [];

  const addKey = (key: string, value = "1") => strings.set(key, value);

  const redis: SessionRevocationRedisClient = {
    async scan(cursor, ...args) {
      scanCalls.push({ cursor, args });
      if (options.scanReject) throw options.scanReject;
      const pattern = args[1];
      const match = typeof pattern === "string" ? pattern : "*";
      const regex = new RegExp(
        "^" +
          match
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*")
            .replace(/\?/g, ".") +
          "$",
      );
      const keys = [...strings.keys(), ...sets.keys()].filter((key) => regex.test(key));
      const pageSize = options.pageSize ?? keys.length;
      const start = Number(cursor);
      const page = keys.slice(start, start + pageSize);
      const next = start + pageSize < keys.length ? String(start + pageSize) : "0";
      return [next, page];
    },
    pipeline() {
      const pending: string[] = [];
      return {
        del(...keys: string[]) {
          pending.push(...keys);
          return this;
        },
        async exec() {
          if (options.pipelineExecReject) throw options.pipelineExecReject;
          for (const key of pending) {
            deleted.push(key);
            strings.delete(key);
            sets.delete(key);
          }
          if (options.pipelineNull) return null;
          if (options.pipelineResults) return options.pipelineResults;
          return pending.map(() => [null, 1] as [Error | null, unknown]);
        },
      };
    },
    async publish(channel, message) {
      if (options.publishReject) throw options.publishReject;
      published.push({ channel, message });
      return 1;
    },
    async set(key, value, mode, seconds) {
      if (options.setReject) throw options.setReject;
      setCalls.push({ key, value, mode, seconds });
      strings.set(key, value);
      return "OK";
    },
    async get(key) {
      if (options.getReject) throw options.getReject;
      return strings.get(key) ?? null;
    },
    async subscribe() {
      return 1;
    },
    on(_event, listener) {
      listeners.add(listener);
      return redis;
    },
    async unsubscribe() {
      return 1;
    },
    async quit() {
      return "OK";
    },
  };

  return {
    redis,
    addKey,
    published,
    scanCalls,
    deleted,
    setCalls,
    emit(channel: string, message: string) {
      for (const listener of listeners) listener(channel, message);
    },
  };
}

describe("sessionRevocation", () => {
  beforeEach(() => {
    resetSessionRevocationStateForTests();
  });

  it("scans session:{userId}:*, deletes matches via pipeline, and publishes revocation", async () => {
    const fake = createFakeRedis();
    fake.addKey("session:user-1:device-a");
    fake.addKey("session:user-1:device-b");
    fake.addKey("session:user-2:device-c");
    fake.addKey("session:user-10:device-d");

    const revokedAt = new Date("2026-01-02T03:04:05.000Z");
    const count = await revokeRedisSessionsForUser(
      "user-1",
      revokedAt,
      "security_compromise",
      fake.redis,
    );

    expect(count).toBe(2);
    expect(fake.deleted.sort()).toEqual([
      "session:user-1:device-a",
      "session:user-1:device-b",
    ]);
    expect(fake.scanCalls[0]).toMatchObject({
      cursor: "0",
      args: ["MATCH", "session:user-1:*", "COUNT", 500],
    });
    expect(fake.published).toHaveLength(1);
    expect(fake.published[0].channel).toBe(AUTH_SESSIONS_REVOKED_CHANNEL);
    expect(JSON.parse(fake.published[0].message)).toEqual({
      userId: "user-1",
      reason: "security_compromise",
      revokedAt: revokedAt.toISOString(),
      sessionsRevokedCount: 2,
    });
  });

  it("revokes multiple devices across paginated SCAN results without touching other users", async () => {
    const fake = createFakeRedis({ pageSize: 2 });
    fake.addKey("session:user-1:device-a");
    fake.addKey("session:user-1:device-b");
    fake.addKey("session:user-1:device-c");
    fake.addKey("session:user-1:device-d");
    fake.addKey("session:user-2:device-a");
    fake.addKey("session:user-10:device-a");

    const revokedAt = new Date("2026-03-04T05:06:07.000Z");
    const count = await revokeRedisSessionsForUser("user-1", revokedAt, "user_requested", fake.redis);

    expect(count).toBe(4);
    expect(fake.deleted.sort()).toEqual([
      "session:user-1:device-a",
      "session:user-1:device-b",
      "session:user-1:device-c",
      "session:user-1:device-d",
    ]);
    expect(fake.scanCalls).toHaveLength(2);
    expect(fake.scanCalls[0].cursor).toBe("0");
    expect(fake.scanCalls[1].cursor).toBe("2");
    expect(JSON.parse(fake.published[0].message)).toMatchObject({
      userId: "user-1",
      sessionsRevokedCount: 4,
    });
    expect(isUserSessionRevokedSync("user-2", 1)).toBe(false);
    expect(isUserSessionRevokedSync("user-10", 1)).toBe(false);
  });

  it("marks a JWT cutoff so older access tokens are rejected and newer ones allowed", async () => {
    const revokedAt = new Date("2026-01-02T03:04:05.000Z");
    markUserSessionsRevoked("user-1", revokedAt);

    expect(isUserSessionRevokedSync("user-1", Math.floor(revokedAt.getTime() / 1000))).toBe(true);
    expect(isUserSessionRevokedSync("user-1", Math.floor(revokedAt.getTime() / 1000) + 2)).toBe(false);
    expect(isUserSessionRevokedSync("user-2", 1)).toBe(false);
  });

  it("compares revocation timestamps at second granularity and keeps the newest cutoff", () => {
    const newer = new Date("2026-01-02T03:04:05.500Z");
    const older = new Date("2026-01-02T03:04:00.000Z");

    markUserSessionsRevoked("user-1", newer);
    markUserSessionsRevoked("user-1", older);

    // Older revocations must not move the cutoff backwards.
    expect(isUserSessionRevokedSync("user-1", Math.floor(older.getTime() / 1000))).toBe(true);
    // Same second as the cutoff is rejected because JWT iat has second granularity.
    expect(isUserSessionRevokedSync("user-1", 1_767_323_045)).toBe(true);
    // Next second is issued after the revocation and is accepted.
    expect(isUserSessionRevokedSync("user-1", 1_767_323_046)).toBe(false);
    // Unknown user and missing user never match.
    expect(isUserSessionRevokedSync("user-unknown", 1_767_323_045)).toBe(false);
    expect(isUserSessionRevokedSync(undefined, 1_767_323_045)).toBe(false);
  });

  it("rejects tokens without an issued-at claim when the user has a revocation cutoff", () => {
    markUserSessionsRevoked("user-1", new Date("2026-01-02T03:04:05.000Z"));

    expect(isUserSessionRevokedSync("user-1", undefined)).toBe(true);
    expect(isUserSessionRevokedSync("user-2", undefined)).toBe(false);
  });

  it("ignores invalid revocation dates without overwriting a valid cutoff", () => {
    const valid = new Date("2026-01-02T03:04:05.000Z");
    markUserSessionsRevoked("user-1", valid);
    markUserSessionsRevoked("user-1", new Date("not-a-date"));

    expect(isUserSessionRevokedSync("user-1", Math.floor(valid.getTime() / 1000))).toBe(true);
    expect(isUserSessionRevokedSync("user-1", Math.floor(valid.getTime() / 1000) + 1)).toBe(false);
  });

  it("hydrates persisted revocation cutoffs from Redis", async () => {
    const fake = createFakeRedis();
    fake.addKey("auth:user-sessions-revoked:user-9", "2026-01-02T03:04:05.000Z");

    const loaded = await hydrateUserSessionRevocations(fake.redis);

    expect(loaded).toBe(1);
    expect(isUserSessionRevokedSync("user-9", Math.floor(Date.parse("2026-01-02T03:04:05.000Z") / 1000))).toBe(true);
  });

  it("async check consults the persisted Redis cutoff", async () => {
    const fake = createFakeRedis();
    fake.addKey("auth:user-sessions-revoked:user-7", "2026-01-02T03:04:05.000Z");

    await expect(isUserSessionRevoked("user-7", 1, fake.redis)).resolves.toBe(true);
    await expect(isUserSessionRevoked("user-7", 2_000_000_000, fake.redis)).resolves.toBe(false);
  });

  it("counts only successful deletes when the pipeline partially fails", async () => {
    const fake = createFakeRedis({
      pipelineResults: [
        [null, 1],
        [new Error("READONLY"), null],
        [null, 1],
      ],
    });
    fake.addKey("session:user-1:device-a");
    fake.addKey("session:user-1:device-b");
    fake.addKey("session:user-1:device-c");

    const revokedAt = new Date("2026-01-02T03:04:05.000Z");
    const count = await revokeRedisSessionsForUser(
      "user-1",
      revokedAt,
      "user_requested",
      fake.redis,
    );

    expect(count).toBe(2);
    expect(fake.deleted).toHaveLength(3);
    // The cutoff is still recorded and published so auth fails closed.
    expect(isUserSessionRevokedSync("user-1", Math.floor(revokedAt.getTime() / 1000))).toBe(true);
    expect(fake.setCalls[0]).toMatchObject({
      key: "auth:user-sessions-revoked:user-1",
      value: revokedAt.toISOString(),
      mode: "EX",
    });
    expect(JSON.parse(fake.published[0].message)).toMatchObject({
      userId: "user-1",
      sessionsRevokedCount: 2,
    });
  });

  it("falls back to the scanned key count when pipeline.exec returns null", async () => {
    const fake = createFakeRedis({ pipelineNull: true });
    fake.addKey("session:user-1:device-a");
    fake.addKey("session:user-1:device-b");

    const count = await revokeRedisSessionsForUser(
      "user-1",
      new Date("2026-01-02T03:04:05.000Z"),
      "user_requested",
      fake.redis,
    );

    expect(count).toBe(2);
    expect(JSON.parse(fake.published[0].message)).toMatchObject({ sessionsRevokedCount: 2 });
  });

  it("propagates scan failures without recording a cutoff or publishing", async () => {
    const fake = createFakeRedis({ scanReject: new Error("redis down") });

    await expect(
      revokeRedisSessionsForUser("user-1", new Date(), "user_requested", fake.redis),
    ).rejects.toThrow("redis down");
    expect(fake.setCalls).toHaveLength(0);
    expect(fake.published).toHaveLength(0);
    expect(isUserSessionRevokedSync("user-1", 1)).toBe(false);
  });

  it("propagates pipeline failures without recording a cutoff or publishing", async () => {
    const fake = createFakeRedis({ pipelineExecReject: new Error("EXEC failed") });
    fake.addKey("session:user-1:device-a");

    await expect(
      revokeRedisSessionsForUser("user-1", new Date(), "user_requested", fake.redis),
    ).rejects.toThrow("EXEC failed");
    expect(fake.setCalls).toHaveLength(0);
    expect(fake.published).toHaveLength(0);
    expect(isUserSessionRevokedSync("user-1", 1)).toBe(false);
  });

  it("propagates serialization failures without publishing the revocation", async () => {
    const fake = createFakeRedis({ setReject: new Error("OOM") });
    fake.addKey("session:user-1:device-a");

    await expect(
      revokeRedisSessionsForUser("user-1", new Date(), "user_requested", fake.redis),
    ).rejects.toThrow("OOM");
    expect(fake.published).toHaveLength(0);
  });

  it("propagates publish failures after deleting sessions", async () => {
    const fake = createFakeRedis({ publishReject: new Error("pubsub unavailable") });
    fake.addKey("session:user-1:device-a");

    await expect(
      revokeRedisSessionsForUser("user-1", new Date(), "user_requested", fake.redis),
    ).rejects.toThrow("pubsub unavailable");
    expect(fake.deleted).toEqual(["session:user-1:device-a"]);
  });

  it("returns false without throwing when Redis is unavailable during the async check", async () => {
    const fake = createFakeRedis({ getReject: new Error("connection refused") });

    await expect(isUserSessionRevoked("user-3", 1, fake.redis)).resolves.toBe(false);
  });

  it("still enforces the in-memory cutoff when Redis is unavailable during the async check", async () => {
    const fake = createFakeRedis({ getReject: new Error("connection refused") });
    markUserSessionsRevoked("user-3", new Date("2026-01-02T03:04:05.000Z"));

    await expect(isUserSessionRevoked("user-3", 1, fake.redis)).resolves.toBe(true);
  });

  it("propagates scan failures while hydrating persisted cutoffs", async () => {
    const fake = createFakeRedis({ scanReject: new Error("redis down") });

    await expect(hydrateUserSessionRevocations(fake.redis)).rejects.toThrow("redis down");
  });

  it("subscriber marks cutoffs from pub/sub messages", async () => {
    const fake = createFakeRedis();
    await startSessionRevocationListener(fake.redis);

    fake.emit(
      AUTH_SESSIONS_REVOKED_CHANNEL,
      JSON.stringify({
        userId: "user-8",
        reason: "password_reset",
        revokedAt: "2026-01-02T03:04:05.000Z",
      }),
    );

    expect(isUserSessionRevokedSync("user-8", Math.floor(Date.parse("2026-01-02T03:04:05.000Z") / 1000))).toBe(true);
    await stopSessionRevocationListener();
  });
});

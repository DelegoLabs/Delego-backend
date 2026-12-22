import { describe, it, expect, vi, beforeEach } from "vitest";
import { Op } from "sequelize";

vi.mock("../models/User.js", () => ({
  User: {
    findOne: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock("../models/RefreshToken.js", () => ({
  RefreshToken: {
    update: vi.fn(),
  },
}));

vi.mock("./tokenManager.js", () => ({
  getJwks: vi.fn(),
  getTokenConfig: vi.fn(),
  getJwtValidationConfig: vi.fn(),
  introspectToken: vi.fn(),
  issueAccessToken: vi.fn(),
  issueTokenPair: vi.fn(),
  revokeTokens: vi.fn(),
  rotateRefreshToken: vi.fn(),
  verifyAccessToken: vi.fn(),
  verifyWithStore: vi.fn(),
}));

vi.mock("../rateLimit/redisClient.js", () => ({
  getRedisClient: vi.fn(),
}));

vi.mock("@delegolabs/utils", () => ({
  getRedisPubSubManager: vi.fn(),
}));

vi.mock("./sessionRevocation.js", () => ({
  revokeRedisSessionsForUser: vi.fn(),
}));

import { getRedisClient } from "../rateLimit/redisClient.js";
import { getRedisPubSubManager } from "@delegolabs/utils";
import { RefreshToken } from "../models/RefreshToken.js";
import { revokeRedisSessionsForUser } from "./sessionRevocation.js";
import { revokeAllSessions, revokeAllUserSessions } from "./authService.js";

interface FakePipelineRedisOptions {
  pageSize?: number;
  pipelineResults?: Array<[Error | null, unknown]>;
  pipelineExecReject?: Error;
  scanReject?: Error;
  publishReject?: Error;
}

function createFakeRedis(options: FakePipelineRedisOptions = {}) {
  const keys = new Set<string>();
  const deleted: string[] = [];
  const scanCalls: Array<{ cursor: string; args: Array<string | number> }> = [];
  let pipelineExecCalls = 0;

  const redis = {
    async scan(cursor: string, ...args: Array<string | number>): Promise<[string, string[]]> {
      scanCalls.push({ cursor, args });
      if (options.scanReject) throw options.scanReject;
      const pattern = String(args[1] ?? "*");
      const regex = new RegExp(
        "^" +
          pattern
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, ".*")
            .replace(/\?/g, ".") +
          "$",
      );
      const matched = [...keys].filter((key) => regex.test(key));
      const pageSize = options.pageSize ?? matched.length;
      const start = Number(cursor);
      const page = matched.slice(start, start + pageSize);
      const next = start + pageSize < matched.length ? String(start + pageSize) : "0";
      return [next, page];
    },
    pipeline() {
      const pending: string[] = [];
      return {
        del(...batch: string[]) {
          pending.push(...batch);
          return this;
        },
        async exec() {
          pipelineExecCalls += 1;
          if (options.pipelineExecReject) throw options.pipelineExecReject;
          for (const key of pending) {
            deleted.push(key);
            keys.delete(key);
          }
          if (options.pipelineResults) return options.pipelineResults;
          return pending.map(() => [null, 1] as [Error | null, unknown]);
        },
      };
    },
    async publish(channel: string, message: string): Promise<number> {
      if (options.publishReject) throw options.publishReject;
      return 1;
    },
  };

  return {
    redis,
    keys,
    deleted,
    scanCalls,
    get pipelineExecCalls() {
      return pipelineExecCalls;
    },
  };
}

describe("revokeAllSessions", () => {
  const publish = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRedisPubSubManager).mockReturnValue({
      publish,
    } as unknown as ReturnType<typeof getRedisPubSubManager>);
  });

  it("scans and deletes every device session and publishes a revocation event", async () => {
    const fake = createFakeRedis();
    fake.keys.add("session:user-1:device-a");
    fake.keys.add("session:user-1:device-b");
    fake.keys.add("session:user-1:device-c");
    fake.keys.add("session:user-2:device-a");
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );

    const result = await revokeAllSessions("user-1", "security_compromise");

    expect(result.sessionsRevokedCount).toBe(3);
    expect(fake.deleted.sort()).toEqual([
      "session:user-1:device-a",
      "session:user-1:device-b",
      "session:user-1:device-c",
    ]);
    expect([...fake.keys]).toEqual(["session:user-2:device-a"]);
    expect(fake.scanCalls[0]).toMatchObject({
      cursor: "0",
      args: ["MATCH", "session:user-1:*", "COUNT", 100],
    });
    expect(Number.isFinite(Date.parse(result.revokedAt))).toBe(true);
    expect(publish).toHaveBeenCalledWith("auth:sessions:revoked", "sessions_revoked", {
      userId: "user-1",
      reason: "security_compromise",
      sessionsRevokedCount: 3,
      revokedAt: result.revokedAt,
    });
  });

  it("paginates SCAN until the cursor returns to zero for multi-device users", async () => {
    const fake = createFakeRedis({ pageSize: 2 });
    fake.keys.add("session:user-1:device-a");
    fake.keys.add("session:user-1:device-b");
    fake.keys.add("session:user-1:device-c");
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );

    const result = await revokeAllSessions("user-1", "user_requested");

    expect(result.sessionsRevokedCount).toBe(3);
    expect(fake.scanCalls).toHaveLength(2);
    expect(fake.scanCalls[0].cursor).toBe("0");
    expect(fake.scanCalls[1].cursor).toBe("2");
  });

  it("skips the delete pipeline and publishes count 0 when no sessions exist", async () => {
    const fake = createFakeRedis();
    fake.keys.add("session:user-2:device-a");
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );

    const result = await revokeAllSessions("user-1", "password_reset");

    expect(result.sessionsRevokedCount).toBe(0);
    expect(fake.pipelineExecCalls).toBe(0);
    expect(publish).toHaveBeenCalledWith("auth:sessions:revoked", "sessions_revoked", {
      userId: "user-1",
      reason: "password_reset",
      sessionsRevokedCount: 0,
      revokedAt: result.revokedAt,
    });
  });

  it("counts only successful deletes when the pipeline partially fails", async () => {
    const fake = createFakeRedis({
      pipelineResults: [
        [null, 1],
        [new Error("READONLY"), null],
        [null, 1],
      ],
    });
    fake.keys.add("session:user-1:device-a");
    fake.keys.add("session:user-1:device-b");
    fake.keys.add("session:user-1:device-c");
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );

    const result = await revokeAllSessions("user-1", "user_requested");

    expect(result.sessionsRevokedCount).toBe(2);
    expect(publish).toHaveBeenCalledWith(
      "auth:sessions:revoked",
      "sessions_revoked",
      expect.objectContaining({ sessionsRevokedCount: 2 }),
    );
  });

  it("reports count 0 when pipeline.exec returns null", async () => {
    const fake = createFakeRedis();
    fake.keys.add("session:user-1:device-a");
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );
    vi.spyOn(fake.redis, "pipeline").mockReturnValue({
      del: vi.fn().mockReturnThis(),
      exec: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof fake.redis.pipeline>);

    const result = await revokeAllSessions("user-1", "user_requested");

    expect(result.sessionsRevokedCount).toBe(0);
  });

  it("propagates Redis scan failures", async () => {
    const fake = createFakeRedis({ scanReject: new Error("redis down") });
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );

    await expect(revokeAllSessions("user-1", "user_requested")).rejects.toThrow("redis down");
    expect(publish).not.toHaveBeenCalled();
  });

  it("propagates pipeline failures", async () => {
    const fake = createFakeRedis({ pipelineExecReject: new Error("EXEC failed") });
    fake.keys.add("session:user-1:device-a");
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );

    await expect(revokeAllSessions("user-1", "user_requested")).rejects.toThrow("EXEC failed");
    expect(publish).not.toHaveBeenCalled();
  });

  it("propagates publish failures", async () => {
    const fake = createFakeRedis();
    fake.keys.add("session:user-1:device-a");
    vi.mocked(getRedisClient).mockReturnValue(
      fake.redis as unknown as ReturnType<typeof getRedisClient>,
    );
    publish.mockRejectedValueOnce(new Error("pubsub unavailable"));

    await expect(revokeAllSessions("user-1", "user_requested")).rejects.toThrow(
      "pubsub unavailable",
    );
  });
});

describe("revokeAllUserSessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("revokes Redis sessions, refresh tokens, and returns the revocation cutoff", async () => {
    vi.mocked(revokeRedisSessionsForUser).mockResolvedValue(4);
    vi.mocked(RefreshToken.update).mockResolvedValue([3] as unknown as [number, number]);

    const result = await revokeAllUserSessions({
      userId: "user-1",
      reason: "security_compromise",
    });

    expect(revokeRedisSessionsForUser).toHaveBeenCalledWith(
      "user-1",
      expect.any(Date),
      "security_compromise",
    );
    expect(RefreshToken.update).toHaveBeenCalledWith(
      { revokedAt: expect.any(Date) },
      { where: { userId: "user-1", revokedAt: { [Op.is]: null } } },
    );
    expect(result.sessionsRevokedCount).toBe(4);
    expect(Number.isFinite(Date.parse(result.revokedAt))).toBe(true);
  });

  it("does not revoke refresh tokens when Redis session revocation fails", async () => {
    vi.mocked(revokeRedisSessionsForUser).mockRejectedValue(new Error("redis down"));

    await expect(
      revokeAllUserSessions({ userId: "user-1", reason: "user_requested" }),
    ).rejects.toThrow("redis down");
    expect(RefreshToken.update).not.toHaveBeenCalled();
  });
});

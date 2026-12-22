import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

vi.mock("@delegolabs/utils", () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { createLogger: () => logger };
});

import {
  SseClientPool,
  SseConnectionLimitError,
} from "./clientPool.js";

interface MockResponse extends EventEmitter {
  destroyed: boolean;
  writableEnded: boolean;
  writableLength: number;
  write: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}

function createMockReq(ip = "127.0.0.1"): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage & {
    headers: Record<string, string>;
    socket: { remoteAddress: string };
  };
  req.headers = { "x-forwarded-for": ip };
  req.socket = { remoteAddress: ip };
  return req;
}

function createMockRes(): MockResponse {
  const res = new EventEmitter() as MockResponse;
  res.destroyed = false;
  res.writableEnded = false;
  res.writableLength = 0;
  res.write = vi.fn((_chunk: string, callback?: (err?: Error | null) => void) => {
    callback?.(null);
    return true;
  });
  res.end = vi.fn(() => {
    res.writableEnded = true;
    return res;
  });
  return res;
}

function asServerResponse(res: MockResponse): ServerResponse {
  return res as unknown as ServerResponse;
}

describe("SseClientPool", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("registers sessions, reports stats, and cleans up on response finish", () => {
    const pool = new SseClientPool();
    const req = createMockReq();
    const res = createMockRes();

    const session = pool.register(req, asServerResponse(res), {
      sessionId: "s-1",
      userId: "u-1",
    });

    expect(session.sessionId).toBe("s-1");
    expect(session.userId).toBe("u-1");
    expect(session.ip).toBe("127.0.0.1");
    expect(pool.size).toBe(1);
    expect(pool.stats().activeConnections).toBe(1);

    res.emit("finish");

    expect(pool.size).toBe(0);
    expect(req.listenerCount("close")).toBe(0);
    expect(res.listenerCount("finish")).toBe(0);
    pool.stop();
  });

  it("removes on request close and res error exactly once", () => {
    const pool = new SseClientPool();

    const req1 = createMockReq();
    const res1 = createMockRes();
    pool.register(req1, asServerResponse(res1), { sessionId: "s-1", userId: "u-1" });
    req1.emit("close");
    expect(pool.size).toBe(0);

    const req2 = createMockReq();
    const res2 = createMockRes();
    pool.register(req2, asServerResponse(res2), { sessionId: "s-2", userId: "u-1" });
    res2.emit("error", new Error("ECONNRESET"));
    expect(pool.size).toBe(0);

    // Explicit removal is safe after teardown already ran.
    expect(() => pool.remove("s-2")).not.toThrow();
    pool.stop();
  });

  it("enforces the configurable per-user connection cap", () => {
    const pool = new SseClientPool({
      maxConnectionsPerUser: 2,
      maxConnectionsPerIp: 10,
    });

    pool.register(createMockReq("10.0.0.1"), asServerResponse(createMockRes()), {
      sessionId: "s-1",
      userId: "u-1",
    });
    pool.register(createMockReq("10.0.0.2"), asServerResponse(createMockRes()), {
      sessionId: "s-2",
      userId: "u-1",
    });

    expect(() =>
      pool.register(createMockReq("10.0.0.3"), asServerResponse(createMockRes()), {
        sessionId: "s-3",
        userId: "u-1",
      })
    ).toThrow(SseConnectionLimitError);

    try {
      pool.register(createMockReq("10.0.0.3"), asServerResponse(createMockRes()), {
        sessionId: "s-3",
        userId: "u-1",
      });
    } catch (err) {
      expect(err).toMatchObject({ scope: "user", key: "u-1", limit: 2 });
    }

    expect(pool.size).toBe(2);

    pool.remove("s-1");
    expect(() =>
      pool.register(createMockReq("10.0.0.3"), asServerResponse(createMockRes()), {
        sessionId: "s-3",
        userId: "u-1",
      })
    ).not.toThrow();
    expect(pool.size).toBe(2);
    pool.stop();
  });

  it("enforces the configurable per-IP connection cap across users", () => {
    const pool = new SseClientPool({
      maxConnectionsPerUser: 10,
      maxConnectionsPerIp: 2,
    });

    pool.register(createMockReq("10.0.0.9"), asServerResponse(createMockRes()), {
      sessionId: "s-1",
      userId: "u-1",
    });
    pool.register(createMockReq("10.0.0.9"), asServerResponse(createMockRes()), {
      sessionId: "s-2",
      userId: "u-2",
    });

    expect(() =>
      pool.register(createMockReq("10.0.0.9"), asServerResponse(createMockRes()), {
        sessionId: "s-3",
        userId: "u-3",
      })
    ).toThrow(SseConnectionLimitError);

    // A different IP is still accepted.
    expect(() =>
      pool.register(createMockReq("10.0.0.10"), asServerResponse(createMockRes()), {
        sessionId: "s-4",
        userId: "u-3",
      })
    ).not.toThrow();
    expect(pool.size).toBe(3);
    pool.stop();
  });

  it("uses the first x-forwarded-for address and falls back to the socket address", () => {
    const pool = new SseClientPool();
    const forwardedReq = createMockReq("203.0.113.7, 10.0.0.1");
    pool.register(forwardedReq, asServerResponse(createMockRes()), {
      sessionId: "s-1",
      userId: "u-1",
    });

    const socketReq = new EventEmitter() as unknown as IncomingMessage & {
      headers: Record<string, string>;
      socket: { remoteAddress: string };
    };
    socketReq.headers = {};
    socketReq.socket = { remoteAddress: "198.51.100.4" };
    const session = pool.register(socketReq, asServerResponse(createMockRes()), {
      sessionId: "s-2",
      userId: "u-2",
    });

    expect(session.ip).toBe("198.51.100.4");
    pool.stop();
  });

  it("replaces an existing sessionId without leaking the previous listeners", () => {
    const pool = new SseClientPool();
    const oldRes = createMockRes();
    pool.register(createMockReq(), asServerResponse(oldRes), {
      sessionId: "s-1",
      userId: "u-1",
    });

    const newRes = createMockRes();
    pool.register(createMockReq(), asServerResponse(newRes), {
      sessionId: "s-1",
      userId: "u-1",
    });

    expect(pool.size).toBe(1);
    expect(oldRes.listenerCount("finish")).toBe(0);
    oldRes.emit("finish");
    expect(pool.size).toBe(1);
    pool.stop();
  });

  it("writes heartbeats on each sweep and refreshes lastHeartbeat", () => {
    const pool = new SseClientPool({ heartbeatIntervalMs: 1000 });
    const res = createMockRes();
    const session = pool.register(createMockReq(), asServerResponse(res), {
      sessionId: "s-1",
      userId: "u-1",
    });

    const initialHeartbeat = session.lastHeartbeat;
    vi.advanceTimersByTime(1000);

    expect(res.write).toHaveBeenCalledWith(
      expect.stringContaining(": heartbeat"),
      expect.any(Function)
    );
    expect(session.lastHeartbeat).toBeGreaterThan(initialHeartbeat);
    pool.stop();
  });

  it("prunes a dead socket when the heartbeat write callback reports an error", () => {
    const pool = new SseClientPool({ heartbeatIntervalMs: 1000 });
    const res = createMockRes();
    res.write = vi.fn((_chunk: string, callback?: (err?: Error | null) => void) => {
      callback?.(new Error("EPIPE"));
      return true;
    });

    pool.register(createMockReq(), asServerResponse(res), {
      sessionId: "s-1",
      userId: "u-1",
    });

    vi.advanceTimersByTime(1000);

    expect(pool.size).toBe(0);
    expect(res.end).toHaveBeenCalled();
    pool.stop();
  });

  it("prunes a socket when the heartbeat write throws synchronously", () => {
    const pool = new SseClientPool({ heartbeatIntervalMs: 1000 });
    const res = createMockRes();
    res.write = vi.fn(() => {
      throw new Error("ECONNRESET");
    });

    pool.register(createMockReq(), asServerResponse(res), {
      sessionId: "s-1",
      userId: "u-1",
    });

    vi.advanceTimersByTime(1000);

    expect(pool.size).toBe(0);
    expect(res.end).toHaveBeenCalled();
    pool.stop();
  });

  it("evicts half-open connections past the stale window", () => {
    const pool = new SseClientPool({
      heartbeatIntervalMs: 1000,
      staleAfterMs: 100,
    });
    const res = createMockRes();
    pool.register(createMockReq(), asServerResponse(res), {
      sessionId: "s-1",
      userId: "u-1",
    });

    vi.advanceTimersByTime(1000);

    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
    expect(pool.size).toBe(0);
    pool.stop();
  });

  it("evicts slow clients whose write buffer exceeds the configured limit", () => {
    const pool = new SseClientPool({
      heartbeatIntervalMs: 1000,
      maxBufferedBytes: 16,
    });
    const res = createMockRes();
    res.writableLength = 17;

    pool.register(createMockReq(), asServerResponse(res), {
      sessionId: "s-1",
      userId: "u-1",
    });

    vi.advanceTimersByTime(1000);

    expect(res.end).toHaveBeenCalled();
    expect(pool.size).toBe(0);
    pool.stop();
  });

  it("stops the heartbeat timer cleanly on shutdown", () => {
    const pool = new SseClientPool({ heartbeatIntervalMs: 1000 });
    const res = createMockRes();
    pool.register(createMockReq(), asServerResponse(res), {
      sessionId: "s-1",
      userId: "u-1",
    });

    pool.stop();
    vi.advanceTimersByTime(10_000);

    expect(res.write).not.toHaveBeenCalled();
    // Active sessions remain tracked for graceful drain; only the timer stops.
    expect(pool.size).toBe(1);
    pool.stop();
  });
});

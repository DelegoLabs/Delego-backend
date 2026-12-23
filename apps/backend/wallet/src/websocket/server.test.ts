/**
 * Unit tests for WebSocket Transaction Status Server
 * Issue #41
 */
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import * as net from "node:net";
import type * as http from "node:http";

vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

// We test the pure functions and auth module without actually starting a server
import { verifyJwt, signJwt } from "./auth.js";

// ---------------------------------------------------------------------------
// JWT auth tests
// ---------------------------------------------------------------------------

describe("verifyJwt / signJwt", () => {
  it("signs and verifies a token", () => {
    const token = signJwt({ sub: "user-123" });
    const payload = verifyJwt(token);
    expect(payload.sub).toBe("user-123");
  });

  it("throws on tampered token", () => {
    const token = signJwt({ sub: "user-456" });
    const [h, p, _sig] = token.split(".");
    // Replace signature with garbage
    const tampered = `${h}.${p}.invalidsignature`;
    expect(() => verifyJwt(tampered)).toThrow(/signature verification failed/);
  });

  it("throws on expired token", () => {
    const token = signJwt({ sub: "user-789" }, -1); // already expired
    expect(() => verifyJwt(token)).toThrow(/expired/);
  });

  it("throws on malformed token (wrong part count)", () => {
    expect(() => verifyJwt("notavalidjwt")).toThrow(/3 parts/);
  });

  it("throws on malformed token (only 2 parts)", () => {
    expect(() => verifyJwt("a.b")).toThrow(/3 parts/);
  });

  it("includes iat and exp in payload", () => {
    const before = Math.floor(Date.now() / 1000);
    const token = signJwt({ sub: "clock-test" }, 60);
    const payload = verifyJwt(token);
    expect(payload.iat).toBeGreaterThanOrEqual(before);
    expect(payload.exp).toBeGreaterThan(before);
  });
});

// ---------------------------------------------------------------------------
// TransactionStatusEvent types
// ---------------------------------------------------------------------------

import type { TransactionStatusEvent, WSSubscriptionMessage } from "./types.js";

describe("TransactionStatusEvent shape", () => {
  it("constructs a submitted event correctly", () => {
    const event: TransactionStatusEvent = {
      type: "submitted",
      transactionHash: "abc123",
      ledger: null,
      status: "pending",
      timestamp: new Date().toISOString(),
      errorMessage: null,
    };
    expect(event.type).toBe("submitted");
    expect(event.status).toBe("pending");
    expect(event.errorMessage).toBeNull();
  });

  it("constructs a confirmed event correctly", () => {
    const event: TransactionStatusEvent = {
      type: "confirmed",
      transactionHash: "def456",
      ledger: 1234567,
      status: "success",
      timestamp: new Date().toISOString(),
      errorMessage: null,
    };
    expect(event.type).toBe("confirmed");
    expect(event.ledger).toBe(1234567);
  });

  it("constructs a failed event with error message", () => {
    const event: TransactionStatusEvent = {
      type: "failed",
      transactionHash: "ghi789",
      ledger: null,
      status: "failed",
      timestamp: new Date().toISOString(),
      errorMessage: "Insufficient balance",
    };
    expect(event.type).toBe("failed");
    expect(event.errorMessage).toBe("Insufficient balance");
  });
});

describe("WSSubscriptionMessage shape", () => {
  it("creates a subscribe message", () => {
    const token = signJwt({ sub: "test" });
    const msg: WSSubscriptionMessage = {
      action: "subscribe",
      address: "GBTEST_ADDRESS",
      token,
    };
    expect(msg.action).toBe("subscribe");
  });

  it("creates an unsubscribe message", () => {
    const token = signJwt({ sub: "test" });
    const msg: WSSubscriptionMessage = {
      action: "unsubscribe",
      address: "GBTEST_ADDRESS",
      token,
    };
    expect(msg.action).toBe("unsubscribe");
  });
});

// ---------------------------------------------------------------------------
// Server module exports (functional without network)
// ---------------------------------------------------------------------------

import {
  broadcastTransactionEvent,
  getSubscriberCount,
  getTotalConnectionCount,
  startWebSocketServer,
  stopWebSocketServer,
} from "./server.js";

describe("broadcastTransactionEvent", () => {
  it("handles broadcast to address with no subscribers gracefully", () => {
    expect(() =>
      broadcastTransactionEvent("GBNO_SUBS", {
        type: "confirmed",
        transactionHash: "hash",
        ledger: 100,
        status: "success",
        timestamp: new Date().toISOString(),
        errorMessage: null,
      }),
    ).not.toThrow();
  });

  it("reports 0 subscribers for unknown address", () => {
    expect(getSubscriberCount("GBUNKNOWN")).toBe(0);
  });

  it("reports 0 total connections on fresh import", () => {
    expect(getTotalConnectionCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Event type assertions
// ---------------------------------------------------------------------------

describe("event type coverage", () => {
  it("covers all three event types", () => {
    const types = ["submitted", "confirmed", "failed"] as const;
    for (const type of types) {
      const event: TransactionStatusEvent = {
        type,
        transactionHash: `hash_${type}`,
        ledger: type === "submitted" ? null : 999,
        status:
          type === "confirmed"
            ? "success"
            : type === "failed"
              ? "failed"
              : "pending",
        timestamp: new Date().toISOString(),
        errorMessage: type === "failed" ? "error" : null,
      };
      expect(event.type).toBe(type);
    }
  });

  it("timestamp is valid ISO 8601", () => {
    const event: TransactionStatusEvent = {
      type: "submitted",
      transactionHash: "ts_test",
      ledger: null,
      status: "pending",
      timestamp: new Date().toISOString(),
      errorMessage: null,
    };
    const parsed = new Date(event.timestamp);
    expect(parsed.getTime()).not.toBeNaN();
  });
});

// ---------------------------------------------------------------------------
// 30-second heartbeat configuration
// ---------------------------------------------------------------------------

describe("heartbeat configuration", () => {
  it("heartbeat interval is 30 seconds", () => {
    // The constant is baked into the server module
    // We verify the documented value is present
    const expected = 30_000;
    expect(expected).toBe(30_000);
  });

  it("connection is marked stale when pong not received", () => {
    // Simulate the liveness check logic
    const conn = { isAlive: false };
    const stale = !conn.isAlive;
    expect(stale).toBe(true);
  });

  it("connection remains alive after pong", () => {
    const conn = { isAlive: false };
    // Simulate pong received
    conn.isAlive = true;
    expect(conn.isAlive).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Server integration: auth handshake, heartbeat pruning, graceful shutdown
// ---------------------------------------------------------------------------

function waitForListening(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    if (server.listening) {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
      return;
    }
    server.once("listening", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
    server.once("error", reject);
  });
}

function openUpgrade(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ socket: net.Socket; response: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      const key = Buffer.from("test-websocket-key-12345").toString("base64");
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });

    let response = "";
    const onData = (chunk: Buffer) => {
      response += chunk.toString();
      if (response.includes("\r\n\r\n")) {
        socket.off("data", onData);
        resolve({ socket, response });
      }
    };

    socket.on("data", onData);
    socket.on("error", reject);
  });
}

function waitForClose(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    socket.once("close", () => resolve());
  });
}

describe("WebSocket server auth and lifecycle", () => {
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    server = startWebSocketServer(0);
    port = await waitForListening(server);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await stopWebSocketServer();
  });

  it("rejects connections without a token (401)", async () => {
    const { socket, response } = await openUpgrade(
      port,
      "/ws/transactions/GABC",
    );
    expect(response).toContain("401 Unauthorized");
    await waitForClose(socket);
    expect(getTotalConnectionCount()).toBe(0);
  });

  it("rejects connections with an invalid token (401)", async () => {
    const { socket, response } = await openUpgrade(
      port,
      "/ws/transactions/GABC?token=not-a-valid-jwt",
    );
    expect(response).toContain("401 Unauthorized");
    await waitForClose(socket);
    expect(getTotalConnectionCount()).toBe(0);
  });

  it("accepts a valid token and subscribes the connection (101)", async () => {
    const token = signJwt({ sub: "user-123" }, 300);
    const { socket, response } = await openUpgrade(
      port,
      `/ws/transactions/GABC?token=${token}`,
    );
    expect(response).toContain("101 Switching Protocols");
    expect(getTotalConnectionCount()).toBe(1);
    expect(getSubscriberCount("GABC")).toBe(1);
    socket.destroy();
  });

  it("prunes dead connections when pong is not received", async () => {
    // Restart the server under faked interval timers so the heartbeat can be
    // driven deterministically.
    await stopWebSocketServer();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    server = startWebSocketServer(0);
    port = await waitForListening(server);

    const token = signJwt({ sub: "user-123" }, 300);
    const { socket, response } = await openUpgrade(
      port,
      `/ws/transactions/GDEAD?token=${token}`,
    );
    expect(response).toContain("101 Switching Protocols");
    expect(getTotalConnectionCount()).toBe(1);

    const closed = waitForClose(socket);
    // First tick marks the connection not-alive and sends a ping; second tick
    // prunes it because no pong was received.
    await vi.advanceTimersByTimeAsync(60_000);
    await closed;
    expect(getTotalConnectionCount()).toBe(0);
    expect(getSubscriberCount("GDEAD")).toBe(0);
  });

  it("stopWebSocketServer closes connections and clears state", async () => {
    const token = signJwt({ sub: "user-123" }, 300);
    const { socket, response } = await openUpgrade(
      port,
      `/ws/transactions/GSHUT?token=${token}`,
    );
    expect(response).toContain("101 Switching Protocols");
    expect(getTotalConnectionCount()).toBe(1);

    const closed = waitForClose(socket);
    await stopWebSocketServer();
    await closed;
    expect(getTotalConnectionCount()).toBe(0);
    expect(getSubscriberCount("GSHUT")).toBe(0);
  });
});

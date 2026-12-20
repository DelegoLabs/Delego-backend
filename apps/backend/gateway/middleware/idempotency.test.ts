/**
 * Unit tests for #380 — idempotency-key middleware.
 *
 * Exercises the middleware end-to-end against an in-memory Redis double:
 * first execution claims and completes the key, replays return the cached
 * response, concurrent duplicates get 409, reused keys with another body get
 * 422, records expire, 5xx releases the claim, and Redis outages fail open.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import {
  idempotencyBodyCapture,
  idempotencyMiddleware,
  type IdempotencyRedisClient,
} from "./idempotency.js";

type MockResponse = ServerResponse & {
  statusCode: number;
  body: string;
  headers: Record<string, string | number>;
};

function createMockReq(options: {
  url?: string;
  method?: string;
  idempotencyKey?: string;
} = {}): IncomingMessage {
  const headers: Record<string, string> = {};
  if (options.idempotencyKey) {
    headers["idempotency-key"] = options.idempotencyKey;
  }
  return {
    url: options.url ?? "/api/v1/orders",
    method: options.method ?? "POST",
    headers,
    socket: { remoteAddress: "9.9.9.9" },
  } as unknown as IncomingMessage;
}

/** A real IncomingMessage, so body buffering runs against actual stream semantics. */
function createBodyReq(idempotencyKey: string, body: string): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.url = "/api/v1/orders";
  req.headers = {
    "idempotency-key": idempotencyKey,
    "content-length": String(Buffer.byteLength(body)),
  };
  req.push(Buffer.from(body));
  req.complete = true;
  req.push(null);
  return req;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function createMockRes(): MockResponse {
  const res = {
    statusCode: 0,
    body: "",
    headersSent: false,
    headers: {} as Record<string, string | number>,
    setHeader(name: string, value: string | number) {
      this.headers[name] = value;
    },
    writeHead(status: number, headers?: Record<string, string>) {
      this.statusCode = status;
      this.headersSent = true;
      if (headers) Object.assign(this.headers, headers);
    },
    end(body?: string) {
      if (body !== undefined) this.body = body;
    },
  };
  return res as unknown as MockResponse;
}

/** In-memory Redis double covering get/set/del with EX and NX support. */
function buildMockRedis(): IdempotencyRedisClient & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const expiresAt = new Map<string, number>();
  const evictIfExpired = (key: string) => {
    if ((expiresAt.get(key) ?? Infinity) <= Date.now()) {
      store.delete(key);
      expiresAt.delete(key);
    }
  };
  return {
    store,
    async get(key) {
      evictIfExpired(key);
      return store.get(key) ?? null;
    },
    async set(key, value, mode?, ttl?, condition?) {
      evictIfExpired(key);
      if (condition === "NX" && store.has(key)) return null;
      store.set(key, value);
      if (mode === "EX" && ttl !== undefined) expiresAt.set(key, Date.now() + ttl * 1000);
      else expiresAt.delete(key);
      return "OK";
    },
    async del(key) {
      store.delete(key);
      return 1;
    },
  };
}

/** Simulates a downstream route handler writing a JSON response. */
function respondWith(
  res: MockResponse,
  status: number,
  body: unknown,
): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

describe("idempotencyMiddleware", () => {
  it("calls next() for non-mutating methods even with a key", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });
    const req = createMockReq({ method: "GET", idempotencyKey: "abc" });
    const res = createMockRes();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(0);
    expect(redis.store.size).toBe(0);
  });

  it("calls next() when no Idempotency-Key header is present", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });
    const req = createMockReq({ method: "POST" });
    const res = createMockRes();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(redis.store.size).toBe(0);
  });

  it("rejects keys longer than 255 characters", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });
    const req = createMockReq({ method: "POST", idempotencyKey: "k".repeat(256) });
    const res = createMockRes();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    const parsed = JSON.parse(res.body);
    expect(parsed.error.code).toBe("INVALID_IDEMPOTENCY_KEY");
  });

  it("first execution claims the key, runs the handler, and caches the response", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });
    const req = createMockReq({ method: "POST", idempotencyKey: "key-1" });
    const res = createMockRes();
    const next = vi.fn(async () => {
      respondWith(res, 201, { data: { id: "order-1" }, error: null });
    });

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(201);

    const [stored] = [...redis.store.values()];
    const record = JSON.parse(stored);
    expect(record.status).toBe("completed");
    expect(record.responseCode).toBe(201);
    expect(record.responseBody).toEqual({ data: { id: "order-1" }, error: null });
  });

  it("replays the cached response for a completed record without calling next()", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });

    // First request: executes and caches.
    const req1 = createMockReq({ method: "POST", idempotencyKey: "key-replay" });
    const res1 = createMockRes();
    await middleware(req1, res1, vi.fn(async () => {
      respondWith(res1, 201, { data: { id: "order-1" }, error: null });
    }));

    // Retry of the same logical operation.
    const req2 = createMockReq({ method: "POST", idempotencyKey: "key-replay" });
    const res2 = createMockRes();
    const next2 = vi.fn();
    await middleware(req2, res2, next2);

    expect(next2).not.toHaveBeenCalled();
    expect(res2.statusCode).toBe(201);
    expect(JSON.parse(res2.body)).toEqual({ data: { id: "order-1" }, error: null });
    expect(res2.headers["Idempotency-Replayed"]).toBe("true");
  });

  it("returns 409 for a concurrent duplicate while the first is in progress", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });

    // Simulate a claim written by another in-flight request.
    redis.store.set(
      "idempotency:POST:/api/v1/orders:in-flight",
      JSON.stringify({
        key: "in-flight",
        status: "in_progress",
        responseCode: 0,
        responseBody: null,
      }),
    );

    const req = createMockReq({ method: "POST", idempotencyKey: "in-flight" });
    const res = createMockRes();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    const parsed = JSON.parse(res.body);
    expect(parsed.error.code).toBe("IDEMPOTENCY_KEY_IN_PROGRESS");
    expect(res.headers["Retry-After"]).toBe("1");
  });

  it("releases the claim on a 5xx response so a retry can re-execute", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });

    const req = createMockReq({ method: "POST", idempotencyKey: "key-5xx" });
    const res = createMockRes();
    await middleware(req, res, vi.fn(async () => {
      respondWith(res, 500, { data: null, error: { code: "INTERNAL_ERROR" } });
    }));

    expect(redis.store.size).toBe(0);

    // The retry executes for real instead of replaying the failure.
    const req2 = createMockReq({ method: "POST", idempotencyKey: "key-5xx" });
    const res2 = createMockRes();
    const next2 = vi.fn(async () => {
      respondWith(res2, 201, { data: { ok: true }, error: null });
    });
    await middleware(req2, res2, next2);

    expect(next2).toHaveBeenCalledTimes(1);
    expect(res2.statusCode).toBe(201);
  });

  it("fails open when Redis is unreachable", async () => {
    const brokenRedis: IdempotencyRedisClient = {
      get: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
      set: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
      del: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    };
    const middleware = idempotencyMiddleware({ redisClient: brokenRedis });
    const req = createMockReq({ method: "POST", idempotencyKey: "key-outage" });
    const res = createMockRes();
    const next = vi.fn(async () => {
      respondWith(res, 201, { data: { ok: true }, error: null });
    });

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(201);
  });

  it("scopes keys per method and path", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });

    const reqA = createMockReq({
      method: "POST",
      url: "/api/v1/orders",
      idempotencyKey: "shared",
    });
    const resA = createMockRes();
    await middleware(reqA, resA, vi.fn(async () => {
      respondWith(resA, 201, { data: { where: "orders" }, error: null });
    }));

    // Same key, different endpoint: must not replay.
    const reqB = createMockReq({
      method: "DELETE",
      url: "/api/v1/orders/42",
      idempotencyKey: "shared",
    });
    const resB = createMockRes();
    const nextB = vi.fn(async () => {
      respondWith(resB, 200, { data: { where: "delete" }, error: null });
    });
    await middleware(reqB, resB, nextB);

    expect(nextB).toHaveBeenCalledTimes(1);
    expect(resB.statusCode).toBe(200);
  });

  it("caches 4xx responses but not 5xx", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });

    const req = createMockReq({ method: "POST", idempotencyKey: "key-4xx" });
    const res = createMockRes();
    await middleware(req, res, vi.fn(async () => {
      respondWith(res, 422, { data: null, error: { code: "VALIDATION_FAILED" } });
    }));

    expect(redis.store.size).toBe(1);
    const record = JSON.parse([...redis.store.values()][0]);
    expect(record.responseCode).toBe(422);
  });

  it("handles whitespace-only keys as absent", async () => {
    const redis = buildMockRedis();
    const middleware = idempotencyMiddleware({ redisClient: redis });
    const req = createMockReq({ method: "POST", idempotencyKey: "   " });
    const res = createMockRes();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(redis.store.size).toBe(0);
  });

  describe("concurrent in-flight keys", () => {
    it("lets only one of several simultaneous requests execute", async () => {
      const middleware = idempotencyMiddleware({ redisClient: buildMockRedis() });
      const next = vi.fn();
      const responses = [createMockRes(), createMockRes(), createMockRes()];

      await Promise.all(
        responses.map((res) =>
          middleware(createBodyReq("key-race", '{"qty":1}'), res, next),
        ),
      );

      expect(next).toHaveBeenCalledTimes(1);
      expect(responses.filter((res) => res.statusCode === 409)).toHaveLength(2);
    });

    it("returns 409 while the first runs and replays once it finishes", async () => {
      const middleware = idempotencyMiddleware({ redisClient: buildMockRedis() });
      const next = vi.fn();

      const first = createMockRes();
      await middleware(createBodyReq("key-slow", '{"qty":1}'), first, next);

      const during = createMockRes();
      await middleware(createBodyReq("key-slow", '{"qty":1}'), during, next);
      expect(during.statusCode).toBe(409);
      expect(JSON.parse(during.body).error.code).toBe("IDEMPOTENCY_KEY_IN_PROGRESS");

      respondWith(first, 201, { data: { id: "order-1" }, error: null });

      const after = createMockRes();
      await middleware(createBodyReq("key-slow", '{"qty":1}'), after, next);
      expect(after.statusCode).toBe(201);
      expect(after.headers["Idempotency-Replayed"]).toBe("true");
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe("mismatched payloads", () => {
    it.each(["completed", "in_progress"])(
      "returns 422 when a key with a %s record is reused with another body",
      async (status) => {
        const middleware = idempotencyMiddleware({ redisClient: buildMockRedis() });
        const first = createMockRes();
        await middleware(createBodyReq("key-mismatch", '{"qty":1}'), first, vi.fn());
        if (status === "completed") {
          respondWith(first, 201, { data: { id: "order-1" }, error: null });
        }

        const second = createMockRes();
        const next = vi.fn();
        await middleware(createBodyReq("key-mismatch", '{"qty":2}'), second, next);

        expect(next).not.toHaveBeenCalled();
        expect(second.statusCode).toBe(422);
        expect(JSON.parse(second.body).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
        expect(second.headers["Idempotency-Replayed"]).toBeUndefined();
      },
    );

    it("still compares bodies drained between capture and the middleware", async () => {
      const capture = idempotencyBodyCapture();
      const middleware = idempotencyMiddleware({ redisClient: buildMockRedis() });
      const send = async (body: string) => {
        const req = createBodyReq("key-drained", body);
        const res = createMockRes();
        await capture(req, res, vi.fn());
        expect(await readBody(req)).toBe(body);
        await middleware(req, res, () => respondWith(res, 201, { data: null, error: null }));
        return res.statusCode;
      };

      expect(await send('{"qty":1}')).toBe(201);
      expect(await send('{"qty":2}')).toBe(422);
    });

    it("leaves the body readable for the route handler", async () => {
      const middleware = idempotencyMiddleware({ redisClient: buildMockRedis() });
      const req = createBodyReq("key-readable", '{"qty":1}');
      const next = vi.fn();

      await middleware(req, createMockRes(), next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(await readBody(req)).toBe('{"qty":1}');
    });
  });

  describe("TTL expiration", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    /** Sends a request and reports whether it reached the handler. */
    async function executes(
      middleware: ReturnType<typeof idempotencyMiddleware>,
      respond: boolean,
    ): Promise<boolean> {
      const res = createMockRes();
      const next = vi.fn(() => {
        if (respond) respondWith(res, 201, { data: null, error: null });
      });
      await middleware(createBodyReq("key-ttl", '{"qty":1}'), res, next);
      return next.mock.calls.length === 1;
    }

    it("re-executes once the completed record expires", async () => {
      const middleware = idempotencyMiddleware({ redisClient: buildMockRedis(), ttlSeconds: 60 });

      expect(await executes(middleware, true)).toBe(true);
      vi.advanceTimersByTime(59_000);
      expect(await executes(middleware, true)).toBe(false);
      vi.advanceTimersByTime(1_000);
      expect(await executes(middleware, true)).toBe(true);
    });

    it("releases an abandoned claim after the claim TTL", async () => {
      const middleware = idempotencyMiddleware({
        redisClient: buildMockRedis(),
        claimTtlSeconds: 10,
      });

      expect(await executes(middleware, false)).toBe(true);
      vi.advanceTimersByTime(9_000);
      expect(await executes(middleware, false)).toBe(false);
      vi.advanceTimersByTime(1_000);
      expect(await executes(middleware, false)).toBe(true);
    });

    it.each([
      ["120", "30", 120, 30],
      ["0", "soon", 86_400, 300],
    ])("reads TTLs from the environment (%s, %s)", async (ttl, claimTtl, expected, expectedClaim) => {
      vi.stubEnv("GATEWAY_IDEMPOTENCY_TTL_SECONDS", ttl);
      vi.stubEnv("GATEWAY_IDEMPOTENCY_CLAIM_TTL_SECONDS", claimTtl);
      const redis = buildMockRedis();
      const set = vi.spyOn(redis, "set");

      await executes(idempotencyMiddleware({ redisClient: redis }), true);

      expect(set.mock.calls.map((call) => call[3])).toEqual([expectedClaim, expected]);
    });
  });
});

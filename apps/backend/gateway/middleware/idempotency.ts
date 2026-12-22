/**
 * Idempotency-Key middleware for mutating REST endpoints (Issue #380).
 *
 * Clients retrying after a network timeout cannot know whether the original
 * request reached the server. For mutating endpoints (POST/PUT/PATCH/DELETE)
 * a blind retry risks duplicate side effects (double payouts, double orders).
 *
 * Contract:
 *  - Requests carrying an `Idempotency-Key` header are recorded in Redis.
 *  - The first execution claims the key (`in_progress`), runs the handler,
 *    and upgrades the record to `completed` once the response is written.
 *  - Retries of a `completed` record receive the stored response verbatim
 *    (same status code and body) with an `Idempotency-Replayed: true` header.
 *  - A concurrent duplicate while the first execution is still running gets
 *    `409 IDEMPOTENCY_KEY_IN_PROGRESS` so the client can retry with backoff.
 *  - The claim is a single `SET NX`, so simultaneous duplicates cannot both run.
 *  - Reusing a key with a different request body gets
 *    `422 IDEMPOTENCY_KEY_REUSED`, whether or not the first request finished.
 *  - `5xx` responses are NOT cached: the claim is released so the retry can
 *    actually re-execute the failed operation.
 *  - Redis failures fail open (request proceeds uncached) — availability
 *    takes precedence over deduplication.
 *
 * Keys are scoped per `method + path + key`, so the same client-generated
 * key used against two different endpoints never collides.
 *
 * Issue #380, #834
 */

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { json } from "@delegolabs/utils";
import { getRedisClient } from "../src/rateLimit/redisClient.js";

/** Responses are replayed from cache for 24 hours by default (issue #380 requirement). */
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;

/**
 * In-flight claims expire quickly so a crashed handler cannot block retries
 * of the same operation for the full 24-hour window.
 */
const DEFAULT_CLAIM_TTL_SECONDS = 300;

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const MAX_KEY_LENGTH = 255;

/** Largest body that is buffered to fingerprint a request carrying a key. */
export const DEFAULT_MAX_FINGERPRINT_BODY_BYTES = 1024 * 1024;

export interface IdempotencyRecord {
  key: string;
  status: "in_progress" | "completed";
  responseCode: number;
  responseBody: unknown;
  /** SHA-256 of the request body. Absent on records written before issue #834. */
  requestHash?: string;
}

/** Minimal Redis surface used by the middleware (subset of ioredis). */
export interface IdempotencyRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode?: string, ttl?: number, condition?: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export interface IdempotencyOptions {
  /** Overrides the shared gateway Redis client (used by tests). */
  redisClient?: IdempotencyRedisClient;
  /**
   * How long completed responses are replayable.
   * Default: `GATEWAY_IDEMPOTENCY_TTL_SECONDS`, or 24 hours.
   */
  ttlSeconds?: number;
  /**
   * How long an in-progress claim lives if a handler crashes.
   * Default: `GATEWAY_IDEMPOTENCY_CLAIM_TTL_SECONDS`, or 5 minutes.
   */
  claimTtlSeconds?: number;
  /** Largest request body accepted together with a key. Default: 1 MiB. */
  maxBodyBytes?: number;
}

/** Reads a positive whole number of seconds from the environment. */
function ttlFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function getHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function getScopedKey(req: IncomingMessage, key: string): string {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const method = (req.method ?? "GET").toUpperCase();
  return `idempotency:${method}:${url.pathname}:${key}`;
}

function sha256(body: Buffer): string {
  return createHash("sha256").update(body).digest("hex");
}

class FingerprintBodyTooLargeError extends Error {}

const bodyHashes = new WeakMap<IncomingMessage, string>();

/**
 * Buffers the whole request body, then puts it back on the stream so later
 * middleware and route handlers can still read it.
 *
 * The body must be put back in the same tick as the read that drains it:
 * once the stream emits `end`, `unshift()` is no longer allowed.
 */
function peekBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    const cleanup = () => {
      req.removeListener("readable", collect);
      req.removeListener("error", onError);
      req.removeListener("close", onClose);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => onError(new Error("Request closed before its body was received"));
    const collect = () => {
      // Never read() an empty buffer: that would emit `end` too early.
      while (req.readableLength > 0) {
        const chunk = req.read() as Buffer | null;
        if (chunk === null) break;
        chunks.push(chunk);
        size += chunk.length;
      }
      if (size > maxBytes) {
        onError(new FingerprintBodyTooLargeError());
        return;
      }
      if (!req.complete) return;

      cleanup();
      const body = Buffer.concat(chunks);
      if (body.length > 0) req.unshift(body);
      resolve(body);
    };

    if (req.complete) {
      collect();
      return;
    }
    req.on("error", onError);
    req.on("close", onClose);
    req.on("readable", collect);
  });
}

/**
 * SHA-256 of the request body, or `undefined` when something else already
 * started consuming the stream (see `idempotencyBodyCapture`).
 */
async function getBodyHash(req: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  const known = bodyHashes.get(req);
  if (known) return known;

  const declaredLength = Number(getHeader(req, "content-length") ?? 0);
  let body: Buffer = Buffer.alloc(0);
  if (declaredLength > 0 || getHeader(req, "transfer-encoding") !== undefined) {
    if (declaredLength > maxBytes) throw new FingerprintBodyTooLargeError();
    if (req.readableDidRead || req.readableFlowing !== null) return undefined;
    body = await peekBody(req, maxBytes);
  }

  const hash = sha256(body);
  bodyHashes.set(req, hash);
  return hash;
}

function handleBodyError(res: ServerResponse, err: unknown, next: (err?: any) => void): void {
  if (!(err instanceof FingerprintBodyTooLargeError)) {
    next(err);
    return;
  }
  res.setHeader("Connection", "close");
  json(res, 413, {
    data: null,
    error: {
      code: "PAYLOAD_TOO_LARGE",
      message: "Request body is too large to be used with an Idempotency-Key.",
    },
  });
}

/**
 * Fingerprints the body of requests that carry an `Idempotency-Key`.
 *
 * Mount before any middleware that reads the body (e.g. bodyLimitMiddleware):
 * by the time idempotencyMiddleware runs the stream may already be drained.
 */
export function idempotencyBodyCapture(options: Pick<IdempotencyOptions, "maxBodyBytes"> = {}) {
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_FINGERPRINT_BODY_BYTES;

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    next: (err?: any) => void,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    if (MUTATING_METHODS.has(method) && getHeader(req, "idempotency-key")?.trim()) {
      try {
        await getBodyHash(req, maxBodyBytes);
      } catch (err) {
        handleBodyError(res, err, next);
        return;
      }
    }
    next();
  };
}

function safeParseBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export function idempotencyMiddleware(options: IdempotencyOptions = {}) {
  const ttlSeconds =
    options.ttlSeconds ?? ttlFromEnv("GATEWAY_IDEMPOTENCY_TTL_SECONDS", DEFAULT_TTL_SECONDS);
  const claimTtlSeconds =
    options.claimTtlSeconds ??
    ttlFromEnv("GATEWAY_IDEMPOTENCY_CLAIM_TTL_SECONDS", DEFAULT_CLAIM_TTL_SECONDS);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_FINGERPRINT_BODY_BYTES;

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    next: (err?: any) => void,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();

    // Only mutating endpoints can produce duplicate side effects on retry.
    if (!MUTATING_METHODS.has(method)) {
      next();
      return;
    }

    const headerKey = getHeader(req, "idempotency-key");
    if (!headerKey || headerKey.trim() === "") {
      // No idempotency contract with this client — behave transparently.
      next();
      return;
    }

    const key = headerKey.trim();
    if (key.length > MAX_KEY_LENGTH) {
      json(res, 400, {
        data: null,
        error: {
          code: "INVALID_IDEMPOTENCY_KEY",
          message: `Idempotency-Key header must be at most ${MAX_KEY_LENGTH} characters.`,
        },
      });
      return;
    }

    const redis =
      options.redisClient ?? (getRedisClient() as unknown as IdempotencyRedisClient);
    const storageKey = getScopedKey(req, key);

    let requestHash: string | undefined;
    try {
      requestHash = await getBodyHash(req, maxBodyBytes);
    } catch (err) {
      handleBodyError(res, err, next);
      return;
    }

    // ------------------------------------------------------------------
    // 1. Claim the key as in_progress. NX makes this atomic, so only one of
    //    several simultaneous requests can win.
    // ------------------------------------------------------------------
    const claim: IdempotencyRecord = {
      key,
      status: "in_progress",
      responseCode: 0,
      responseBody: null,
      requestHash,
    };

    let claimed: boolean;
    let existing: IdempotencyRecord | null = null;
    try {
      claimed =
        (await redis.set(storageKey, JSON.stringify(claim), "EX", claimTtlSeconds, "NX")) === "OK";
      if (!claimed) {
        const raw = await redis.get(storageKey);
        existing = raw ? (JSON.parse(raw) as IdempotencyRecord) : null;
      }
    } catch {
      // Redis unavailable → fail open rather than block all writes.
      next();
      return;
    }

    // ------------------------------------------------------------------
    // 2. Mismatch / replay / conflict check
    // ------------------------------------------------------------------
    if (!claimed) {
      if (existing?.requestHash && requestHash && existing.requestHash !== requestHash) {
        json(res, 422, {
          data: null,
          error: {
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "This Idempotency-Key was already used with a different request body.",
          },
        });
        return;
      }

      if (existing?.status === "completed") {
        res.setHeader("Idempotency-Replayed", "true");
        json(res, existing.responseCode, existing.responseBody);
        return;
      }

      // Also covers a record that expired or was released since the claim
      // attempt: the client's retry will then claim the key.
      res.setHeader("Retry-After", "1");
      json(res, 409, {
        data: null,
        error: {
          code: "IDEMPOTENCY_KEY_IN_PROGRESS",
          message:
            "A request with this Idempotency-Key is still in progress. Retry with backoff.",
        },
      });
      return;
    }

    // ------------------------------------------------------------------
    // 3. Capture the response the route handler will write, then upgrade
    //    the record to `completed` so future retries replay it.
    // ------------------------------------------------------------------
    const originalWriteHead = res.writeHead.bind(res);
    const originalEnd = res.end.bind(res);
    let capturedStatus = 0;
    let capturedBody: string | undefined;
    let settled = false;

    (res as unknown as { writeHead: (...args: unknown[]) => ServerResponse }).writeHead = (
      ...args: unknown[]
    ) => {
      const status = args[0];
      if (typeof status === "number") {
        capturedStatus = status;
      }
      return originalWriteHead(...(args as Parameters<ServerResponse["writeHead"]>));
    };

    (res as unknown as { end: (...args: unknown[]) => ServerResponse }).end = (
      ...args: unknown[]
    ) => {
      const [body] = args;
      if (capturedStatus === 0) {
        capturedStatus = res.statusCode;
      }
      if (typeof body === "string") {
        capturedBody = body;
      } else if (body !== undefined && body !== null) {
        capturedBody = String(body);
      }

      const result = originalEnd(...(args as Parameters<ServerResponse["end"]>));

      if (!settled) {
        settled = true;
        const status = capturedStatus || 0;
        const record: IdempotencyRecord = {
          key,
          status: "completed",
          responseCode: status,
          responseBody:
            capturedBody !== undefined ? safeParseBody(capturedBody) : null,
          requestHash,
        };

        if (status >= 500) {
          // Server-side failure: release the claim so a retry re-executes.
          void Promise.resolve(redis.del(storageKey)).catch(() => undefined);
        } else {
          void Promise.resolve(
            redis.set(storageKey, JSON.stringify(record), "EX", ttlSeconds),
          ).catch(() => undefined);
        }
      }

      return result;
    };

    next();
  };
}

/**
 * SSE client pool for the gateway (#337, #1036).
 *
 * `agentChat.ts` streams one response per connected client over
 * `text/event-stream`. Behind certain reverse proxies / load balancers the
 * TCP connection can go half-open on the client side without the server
 * ever observing `req.close` (some proxies buffer or swallow the FIN), so a
 * handler that only cleans up on `req.on('close')` leaks the `ServerResponse`
 * — and everything it closes over — for as long as the process runs.
 *
 * This pool fixes that by:
 *   - Registering every SSE connection in a tracked session map and enforcing
 *     configurable per-user and per-IP concurrency caps.
 *   - Wiring cleanup to req 'close', req 'end' AND res 'finish' (and
 *     res 'close'/'error') so removal happens exactly once no matter which
 *     event a given proxy actually delivers.
 *   - Sending a periodic 15s heartbeat comment frame to every open
 *     connection; a failed write (broken pipe), an oversized write buffer, or
 *     a connection that has gone silent past the stale window is force-closed
 *     and evicted, surfacing half-open sockets the proxy never reported.
 *   - Detaching all listeners and clearing the heartbeat timer on shutdown.
 *   - Exposing pool size + heap usage for telemetry (see metrics.ts).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLogger } from "@delegolabs/utils";

const log = createLogger("gateway:sse-pool", process.env.LOG_LEVEL ?? "info");

export interface SseClientSession {
  sessionId: string;
  userId: string;
  ip: string;
  response: ServerResponse;
  connectedAt: number;
  lastHeartbeat: number;
}

export interface SseClientPoolOptions {
  /** How often to ping every open connection. */
  heartbeatIntervalMs?: number;
  /** Evict a connection that hasn't had a successful heartbeat in this long. */
  staleAfterMs?: number;
  /** Maximum concurrent SSE connections allowed per authenticated user. */
  maxConnectionsPerUser?: number;
  /** Maximum concurrent SSE connections allowed per client IP. */
  maxConnectionsPerIp?: number;
  /** Evict a slow client whose unsent response buffer exceeds this many bytes. */
  maxBufferedBytes?: number;
}

export interface SseClientPoolStats {
  activeConnections: number;
  heapUsedBytes: number;
  rssBytes: number;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
// Three missed heartbeats before we consider the socket half-open.
const DEFAULT_STALE_AFTER_MS = DEFAULT_HEARTBEAT_INTERVAL_MS * 3;
const DEFAULT_MAX_CONNECTIONS_PER_USER = 5;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 20;
// One MiB of unsent frames means the client has stopped reading.
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;

export class SseConnectionLimitError extends Error {
  public readonly scope: "user" | "ip";
  public readonly key: string;
  public readonly limit: number;

  constructor(scope: "user" | "ip", key: string, limit: number) {
    super(`SSE connection limit exceeded for ${scope} "${key}" (limit: ${limit})`);
    this.name = "SseConnectionLimitError";
    this.scope = scope;
    this.key = key;
    this.limit = limit;
  }
}

function resolveClientIp(req: IncomingMessage): string {
  const forwarded = req.headers?.["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const first = raw?.split(",")[0]?.trim();
  if (first) return first;
  return req.socket?.remoteAddress ?? "unknown";
}

export class SseClientPool {
  private readonly sessions = new Map<string, SseClientSession>();
  private readonly cleanupHandlers = new Map<string, (reason: string) => void>();
  private readonly heartbeatIntervalMs: number;
  private readonly staleAfterMs: number;
  private readonly maxConnectionsPerUser: number;
  private readonly maxConnectionsPerIp: number;
  private readonly maxBufferedBytes: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: SseClientPoolOptions = {}) {
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.maxConnectionsPerUser =
      options.maxConnectionsPerUser ?? DEFAULT_MAX_CONNECTIONS_PER_USER;
    this.maxConnectionsPerIp =
      options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP;
    this.maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  }

  /** Starts the periodic heartbeat sweep. Idempotent. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), this.heartbeatIntervalMs);
    // A pool with zero clients shouldn't keep the event loop (and process)
    // alive on its own.
    this.timer.unref?.();
  }

  /** Stops the heartbeat sweep (used on graceful shutdown / tests). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  get size(): number {
    return this.sessions.size;
  }

  /**
   * Registers a new SSE client and wires every disconnect signal Node
   * exposes to a single idempotent cleanup, so the session is always
   * removed from the pool exactly once.
   *
   * Throws {@link SseConnectionLimitError} when the per-user or per-IP
   * connection cap is already saturated; the offending response is not
   * added to the pool.
   */
  register(
    req: IncomingMessage,
    res: ServerResponse,
    init: { sessionId: string; userId: string }
  ): SseClientSession {
    const ip = resolveClientIp(req);
    const now = Date.now();

    const existing = this.sessions.get(init.sessionId);
    if (existing) {
      this.evictSession(existing, "replaced", false);
    }

    let userConnections = 0;
    let ipConnections = 0;
    for (const session of this.sessions.values()) {
      if (session.userId === init.userId) userConnections += 1;
      if (session.ip === ip) ipConnections += 1;
    }

    if (userConnections >= this.maxConnectionsPerUser) {
      log.warn("Rejecting SSE client — per-user connection limit reached", {
        sessionId: init.sessionId,
        userId: init.userId,
        activeConnections: userConnections,
        limit: this.maxConnectionsPerUser,
      });
      throw new SseConnectionLimitError("user", init.userId, this.maxConnectionsPerUser);
    }

    if (ipConnections >= this.maxConnectionsPerIp) {
      log.warn("Rejecting SSE client — per-IP connection limit reached", {
        sessionId: init.sessionId,
        userId: init.userId,
        ip,
        activeConnections: ipConnections,
        limit: this.maxConnectionsPerIp,
      });
      throw new SseConnectionLimitError("ip", ip, this.maxConnectionsPerIp);
    }

    const session: SseClientSession = {
      sessionId: init.sessionId,
      userId: init.userId,
      ip,
      response: res,
      connectedAt: now,
      lastHeartbeat: now,
    };
    this.sessions.set(session.sessionId, session);
    this.start();

    log.info("SSE client registered", {
      sessionId: session.sessionId,
      userId: session.userId,
      ip: session.ip,
      poolSize: this.sessions.size,
    });

    let removed = false;
    const onReqClose = () => cleanup("req:close");
    const onReqEnd = () => cleanup("req:end");
    const onResFinish = () => cleanup("res:finish");
    const onResClose = () => cleanup("res:close");
    const onResError = (err: Error) => {
      log.warn("SSE client response error", {
        sessionId: session.sessionId,
        error: err.message,
      });
      cleanup("res:error");
    };

    const cleanup = (reason: string): void => {
      if (removed) return;
      removed = true;
      if (this.sessions.get(session.sessionId) === session) {
        this.sessions.delete(session.sessionId);
        this.cleanupHandlers.delete(session.sessionId);
      }
      // Detach listeners so long-lived proxies / keep-alive requests don't
      // retain closures for already-evicted sessions.
      req.off("close", onReqClose);
      req.off("end", onReqEnd);
      res.off("finish", onResFinish);
      res.off("close", onResClose);
      res.off("error", onResError);
      log.info("SSE client removed from pool", {
        sessionId: session.sessionId,
        reason,
        poolSize: this.sessions.size,
      });
    };

    this.cleanupHandlers.set(session.sessionId, cleanup);

    // Register on every teardown signal available — some reverse proxies
    // never deliver 'close' on the request, but always deliver 'finish' (or
    // vice versa for long-lived streams that error out).
    req.on("close", onReqClose);
    req.on("end", onReqEnd);
    res.on("finish", onResFinish);
    res.on("close", onResClose);
    res.on("error", onResError);

    return session;
  }

  /** Explicit removal — safe to call even if teardown already ran. */
  remove(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const cleanup = this.cleanupHandlers.get(sessionId);
    if (cleanup) {
      cleanup("explicit");
    } else {
      this.sessions.delete(sessionId);
      log.info("SSE client removed from pool", {
        sessionId,
        reason: "explicit",
        poolSize: this.sessions.size,
      });
    }
  }

  /** Marks a session as recently active (e.g. after a real data frame). */
  touch(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.lastHeartbeat = Date.now();
  }

  /** Point-in-time telemetry snapshot (#337 acceptance criterion). */
  stats(): SseClientPoolStats {
    const mem = process.memoryUsage();
    return {
      activeConnections: this.sessions.size,
      heapUsedBytes: mem.heapUsed,
      rssBytes: mem.rss,
    };
  }

  /**
   * Heartbeat sweep: pings every open connection and evicts anything that
   * is already closed, errors on write (broken pipe), has a backed-up write
   * buffer (slow client), or has gone silent past `staleAfterMs` — the
   * half-open-behind-a-proxy case this issue exists to fix.
   */
  private sweep(): void {
    const now = Date.now();

    for (const session of [...this.sessions.values()]) {
      if (this.sessions.get(session.sessionId) !== session) continue;

      const res = session.response;

      if (res.destroyed || res.writableEnded) {
        this.evictSession(session, "response already closed", false);
        continue;
      }

      if (res.writableLength > this.maxBufferedBytes) {
        log.warn("Evicting slow SSE client — write buffer limit exceeded", {
          sessionId: session.sessionId,
          bufferedBytes: res.writableLength,
          maxBufferedBytes: this.maxBufferedBytes,
        });
        this.evictSession(session, "write buffer exceeded", true);
        continue;
      }

      if (now - session.lastHeartbeat > this.staleAfterMs) {
        log.warn("Evicting stale SSE client (half-open connection)", {
          sessionId: session.sessionId,
          idleMs: now - session.lastHeartbeat,
        });
        this.evictSession(session, "stale", true);
        continue;
      }

      try {
        // Write with a callback so a broken pipe (ECONNRESET/EPIPE) on an
        // otherwise-undetected half-open socket surfaces as an error here
        // instead of silently buffering forever.
        res.write(`: heartbeat ${now}\n\n`, (err) => {
          if (err) {
            log.warn("SSE heartbeat write failed — evicting dead client", {
              sessionId: session.sessionId,
              error: err.message,
            });
            this.evictSession(session, "heartbeat write failed", true);
          }
        });
        session.lastHeartbeat = now;
      } catch (err) {
        log.warn("SSE heartbeat threw synchronously — evicting client", {
          sessionId: session.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
        this.evictSession(session, "heartbeat write threw", true);
      }
    }
  }

  private evictSession(
    session: SseClientSession,
    reason: string,
    closeResponse: boolean
  ): void {
    if (this.sessions.get(session.sessionId) !== session) return;

    const cleanup = this.cleanupHandlers.get(session.sessionId);
    if (cleanup) {
      cleanup(reason);
    } else {
      this.sessions.delete(session.sessionId);
    }

    if (closeResponse) {
      const res = session.response;
      if (!res.destroyed && !res.writableEnded) {
        try {
          res.end();
        } catch {
          // Socket already gone — nothing to clean up.
        }
      }
    }
  }
}

/** Process-wide pool shared by every SSE route in the gateway. */
export const sseClientPool = new SseClientPool();

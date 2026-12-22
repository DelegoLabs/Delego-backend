/**
 * Token revocation blacklist (Issue #77).
 *
 * Revoked access/refresh tokens are rejected via their `jti`. Entries are
 * kept in an in-memory cache for O(1) synchronous checks (< 10ms) and
 * mirrored to Redis so every gateway replica sees the revocation. Entries
 * auto-expire when the original token would have expired.
 */

import { createLogger } from "@delegolabs/utils";
import { getRedisClient } from "../rateLimit/redisClient.js";
import type { RevokedToken } from "./tokenTypes.js";

const log = createLogger("gateway:token-blacklist", process.env.LOG_LEVEL ?? "info");

const REVOKED_KEY_PREFIX = "auth:revoked:";
const REVOKED_SET_KEY = "auth:revoked:set";

/**
 * Maximum number of in-memory entries examined per prune pass. Bounding the
 * scan keeps the synchronous revocation path cheap even if a burst of tokens
 * is revoked, while repeated passes (and the periodic sweep) drain the rest.
 */
const MAX_PRUNE_SCAN_PER_PASS = 100;

/** How often expired entries are swept from the in-memory cache. */
export const TOKEN_BLACKLIST_PRUNE_INTERVAL_MS = 60_000;

const memoryCache = new Map<string, RevokedToken>();
let pruneCursor: string | null = null;
let pruneTimer: ReturnType<typeof setInterval> | null = null;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A malformed or already-passed `expiresAt` is treated as expired. */
function isExpired(entry: RevokedToken, now: number): boolean {
  const expiresAt = Date.parse(entry.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}

/**
 * Removes up to {@link MAX_PRUNE_SCAN_PER_PASS} expired entries from the
 * in-memory cache and returns how many were removed.
 *
 * Scanning resumes from the previous pass's cursor so the work per call is
 * bounded regardless of cache size and entries appended behind a long-lived
 * one are still eventually reached. When the cache is walked to the end the
 * cursor resets to the start for the next sweep.
 */
export function pruneExpiredTokens(): number {
  if (memoryCache.size === 0) {
    pruneCursor = null;
    return 0;
  }
  if (pruneCursor !== null && !memoryCache.has(pruneCursor)) {
    // The saved cursor entry expired or was cleared; restart from the head.
    pruneCursor = null;
  }

  const now = Date.now();
  let scanning = pruneCursor === null;
  let scanned = 0;
  let removed = 0;
  // Cursor only ever points at a retained entry that still exists after the
  // pass, so deleting expired entries cannot invalidate the resume point.
  let lastRetained: string | null = null;
  let walkedToEnd = true;

  for (const [jti, entry] of memoryCache) {
    if (!scanning) {
      if (jti === pruneCursor) scanning = true;
      continue;
    }

    scanned += 1;
    if (isExpired(entry, now)) {
      memoryCache.delete(jti);
      removed += 1;
    } else {
      lastRetained = jti;
    }

    if (scanned >= MAX_PRUNE_SCAN_PER_PASS) {
      walkedToEnd = false;
      break;
    }
  }

  pruneCursor = walkedToEnd ? null : lastRetained;
  return removed;
}

function ensurePruneTimer(): void {
  if (pruneTimer) return;
  pruneTimer = setInterval(() => {
    pruneExpiredTokens();
  }, TOKEN_BLACKLIST_PRUNE_INTERVAL_MS);
  // Never keep the process (or a test runner) alive just for the sweep.
  pruneTimer.unref?.();
}

function serialize(entry: RevokedToken): string {
  return JSON.stringify(entry);
}

function ttlSecondsFor(entry: RevokedToken): number {
  const ttlMs = Date.parse(entry.expiresAt) - Date.now();
  return ttlMs > 0 ? Math.max(1, Math.ceil(ttlMs / 1000)) : 1;
}

/**
 * Revoke a token. Updates the in-memory cache synchronously (so immediate
 * checks on this instance reject in < 10ms) and mirrors to Redis.
 */
export async function revokeToken(entry: RevokedToken): Promise<void> {
  pruneExpiredTokens();
  memoryCache.set(entry.jti, entry);
  ensurePruneTimer();

  try {
    const redis = getRedisClient();
    await redis.set(
      `${REVOKED_KEY_PREFIX}${entry.jti}`,
      serialize(entry),
      "EX",
      ttlSecondsFor(entry),
    );
    await redis.sadd(REVOKED_SET_KEY, entry.jti);
  } catch (err) {
    // Redis unavailable — the in-memory cache still enforces revocation
    // locally. Cross-instance revocation requires Redis to be up.
    log.error("Failed to mirror token revocation to Redis; local revocation remains active", {
      jti: entry.jti,
      error: errorMessage(err),
    });
  }
}

/** Synchronous in-memory revocation check (O(1), no I/O). */
export function isTokenRevokedSync(jti?: string): boolean {
  if (!jti) return false;
  const entry = memoryCache.get(jti);
  if (!entry) return false;
  if (isExpired(entry, Date.now())) {
    memoryCache.delete(jti);
    return false;
  }
  return true;
}

/** Async check that also consults Redis (for cross-instance correctness). */
export async function isTokenRevoked(jti?: string): Promise<boolean> {
  if (!jti) return false;
  if (isTokenRevokedSync(jti)) return true;

  try {
    const redis = getRedisClient();
    const raw = await redis.get(`${REVOKED_KEY_PREFIX}${jti}`);
    return raw !== null;
  } catch (err) {
    log.warn("Failed to query Redis for token revocation; using in-memory cache only", {
      jti,
      error: errorMessage(err),
    });
    return false;
  }
}

/** Lists the tokens currently revoked on this instance. */
export function listRevokedTokens(): RevokedToken[] {
  pruneExpiredTokens();
  const now = Date.now();
  return [...memoryCache.values()].filter((entry) => !isExpired(entry, now));
}

/** For tests: clear the local blacklist state. */
export function resetTokenBlacklist(): void {
  if (pruneTimer) {
    clearInterval(pruneTimer);
    pruneTimer = null;
  }
  memoryCache.clear();
  pruneCursor = null;
}

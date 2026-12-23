import { describe, it, expect, beforeEach } from "vitest";
// @ts-ignore -- ioredis-mock has no first-party types
import MockRedis from "ioredis-mock";
import { getOrSet, setCacheEntry, invalidate, getCacheStats, resetCacheStats } from "./cacheAside.js";
import type { CacheRedisClient } from "./client.js";
import type { CacheEntry } from "./types.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function storedEntry<T>(client: CacheRedisClient, key: string): Promise<CacheEntry<T>> {
  const raw = await client.get(key);
  expect(raw).not.toBeNull();
  return JSON.parse(raw as string) as CacheEntry<T>;
}

/**
 * ioredis-mock (v6+) simulates a shared Redis *server*: separate
 * `new MockRedis()` instances on the same host:port all read/write the
 * same in-memory keyspace, mirroring real Redis. Each test needs its own
 * isolated keyspace, so we give every client a distinct fake port.
 */
let nextMockPort = 10000;
function newClient(): CacheRedisClient {
  return new MockRedis(nextMockPort++) as unknown as CacheRedisClient;
}

describe("getOrSet", () => {
  let client: CacheRedisClient;

  beforeEach(() => {
    client = newClient();
    resetCacheStats();
  });

  it("calls the loader on a miss and caches the result", async () => {
    let loaderCalls = 0;
    const value = await getOrSet(client, "user:1", {
      ttlSeconds: 60,
      loader: async () => {
        loaderCalls += 1;
        return { id: "1", name: "Ada" };
      },
    });

    expect(value).toEqual({ id: "1", name: "Ada" });
    expect(loaderCalls).toBe(1);
  });

  it("returns the cached value on a hit without calling the loader again", async () => {
    let loaderCalls = 0;
    const loader = async () => {
      loaderCalls += 1;
      return { id: "1", name: "Ada" };
    };

    await getOrSet(client, "user:1", { ttlSeconds: 60, loader });
    const second = await getOrSet(client, "user:1", { ttlSeconds: 60, loader });

    expect(second).toEqual({ id: "1", name: "Ada" });
    expect(loaderCalls).toBe(1);
  });

  it("tracks hit/miss stats and computes hit ratio", async () => {
    const loader = async () => "value";
    await getOrSet(client, "k1", { ttlSeconds: 60, loader }); // miss
    await getOrSet(client, "k1", { ttlSeconds: 60, loader }); // hit
    await getOrSet(client, "k1", { ttlSeconds: 60, loader }); // hit

    const stats = getCacheStats();
    expect(stats.misses).toBe(1);
    expect(stats.hits).toBe(2);
    expect(stats.hitRatio).toBeCloseTo(2 / 3);
  });

  it("respects TTL by expiring the underlying key", async () => {
    await getOrSet(client, "short-lived", {
      ttlSeconds: 60,
      loader: async () => "v",
    });
    const ttl = await (client as any).ttl("short-lived");
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });
});

describe("getOrSet stampede protection", () => {
  let client: CacheRedisClient;

  beforeEach(() => {
    client = newClient();
    resetCacheStats();
  });

  it("coalesces concurrent misses for the same key into one loader call", async () => {
    const gate = deferred<string>();
    let loaderCalls = 0;
    let waiterLoaderCalls = 0;

    const first = getOrSet(client, "hot:key", {
      ttlSeconds: 60,
      loader: () => {
        loaderCalls += 1;
        return gate.promise;
      },
    });
    const second = getOrSet(client, "hot:key", {
      ttlSeconds: 60,
      loader: async () => {
        waiterLoaderCalls += 1;
        return "from-second-loader";
      },
    });
    const third = getOrSet(client, "hot:key", {
      ttlSeconds: 60,
      loader: async () => {
        waiterLoaderCalls += 1;
        return "from-third-loader";
      },
    });

    await flushMicrotasks();
    expect(loaderCalls).toBe(1);
    expect(waiterLoaderCalls).toBe(0);

    gate.resolve("fresh");
    const values = await Promise.all([first, second, third]);
    expect(values).toEqual(["fresh", "fresh", "fresh"]);
    expect(loaderCalls).toBe(1);
    expect(waiterLoaderCalls).toBe(0);
  });

  it("does not coalesce different keys or the same key across different clients", async () => {
    const otherClient = newClient();
    const gateA = deferred<string>();
    const gateB = deferred<string>();
    const gateC = deferred<string>();
    const calls = { a: 0, b: 0, c: 0 };

    const a = getOrSet(client, "key:a", {
      ttlSeconds: 60,
      loader: () => {
        calls.a += 1;
        return gateA.promise;
      },
    });
    const b = getOrSet(client, "key:b", {
      ttlSeconds: 60,
      loader: () => {
        calls.b += 1;
        return gateB.promise;
      },
    });
    const c = getOrSet(otherClient, "key:a", {
      ttlSeconds: 60,
      loader: () => {
        calls.c += 1;
        return gateC.promise;
      },
    });

    await flushMicrotasks();
    expect(calls).toEqual({ a: 1, b: 1, c: 1 });

    gateA.resolve("a");
    gateB.resolve("b");
    gateC.resolve("c");
    expect(await Promise.all([a, b, c])).toEqual(["a", "b", "c"]);
  });

  it("clears the in-flight entry after a loader failure so a later call retries", async () => {
    const gate = deferred<string>();
    const boom = new Error("loader exploded");
    let attempts = 0;

    const failing = () => {
      attempts += 1;
      return gate.promise;
    };
    const first = getOrSet(client, "flaky", { ttlSeconds: 60, loader: failing });
    const second = getOrSet(client, "flaky", { ttlSeconds: 60, loader: failing });

    await flushMicrotasks();
    expect(attempts).toBe(1);

    const caught = Promise.allSettled([first, second]);
    gate.reject(boom);
    const results = await caught;
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(results.map((r) => (r.status === "rejected" ? r.reason : null))).toEqual([boom, boom]);

    const recovered = await getOrSet(client, "flaky", {
      ttlSeconds: 60,
      loader: async () => {
        attempts += 1;
        return "recovered";
      },
    });
    expect(recovered).toBe("recovered");
    expect(attempts).toBe(2);
  });

  it("reloads after a successful coalesced load is invalidated", async () => {
    const gate = deferred<string>();
    let loaderCalls = 0;

    const first = getOrSet(client, "cycle", {
      ttlSeconds: 60,
      loader: () => {
        loaderCalls += 1;
        return gate.promise;
      },
    });
    const second = getOrSet(client, "cycle", {
      ttlSeconds: 60,
      loader: () => {
        loaderCalls += 1;
        return gate.promise;
      },
    });

    await flushMicrotasks();
    gate.resolve("v1");
    expect(await Promise.all([first, second])).toEqual(["v1", "v1"]);
    expect(loaderCalls).toBe(1);

    await invalidate(client, { tags: ["cycle"], mode: "exact" });

    const reloaded = await getOrSet(client, "cycle", {
      ttlSeconds: 60,
      loader: async () => {
        loaderCalls += 1;
        return "v2";
      },
    });
    expect(reloaded).toBe("v2");
    expect(loaderCalls).toBe(2);
  });
});

describe("getOrSet TTL jitter", () => {
  let client: CacheRedisClient;

  beforeEach(() => {
    client = newClient();
    resetCacheStats();
  });

  it("uses the exact ttlSeconds and ignores random when jitter is not configured", async () => {
    const random = () => {
      throw new Error("random should not be called without jitter");
    };
    await getOrSet(client, "exact-ttl", {
      ttlSeconds: 60,
      random,
      loader: async () => "v",
    });

    const entry = await storedEntry<string>(client, "exact-ttl");
    expect(entry.ttlSeconds).toBe(60);
    const ttl = await (client as any).ttl("exact-ttl");
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it("adds deterministic integer jitter in [ttlSeconds, ttlSeconds + ttlJitterSeconds)", async () => {
    const cases = [
      { randomValue: 0, expectedTtl: 60 },
      { randomValue: 0.5, expectedTtl: 65 },
      { randomValue: 0.9999, expectedTtl: 69 },
    ];

    for (const [index, { randomValue, expectedTtl }] of cases.entries()) {
      const key = `jittered-${index}`;
      await getOrSet(client, key, {
        ttlSeconds: 60,
        ttlJitterSeconds: 10,
        random: () => randomValue,
        loader: async () => "v",
      });

      const entry = await storedEntry<string>(client, key);
      expect(entry.ttlSeconds).toBe(expectedTtl);
      const ttl = await (client as any).ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(expectedTtl);
    }
  });

  it("accepts zero jitter and keeps the base TTL", async () => {
    await getOrSet(client, "zero-jitter", {
      ttlSeconds: 45,
      ttlJitterSeconds: 0,
      loader: async () => "v",
    });

    const entry = await storedEntry<string>(client, "zero-jitter");
    expect(entry.ttlSeconds).toBe(45);
  });

  it("rejects negative or non-finite jitter without invoking the loader", async () => {
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      let loaderCalls = 0;
      await expect(
        getOrSet(client, `invalid-${String(invalid)}`, {
          ttlSeconds: 60,
          ttlJitterSeconds: invalid,
          loader: async () => {
            loaderCalls += 1;
            return "v";
          },
        })
      ).rejects.toThrow("ttlJitterSeconds must be a non-negative finite number");
      expect(loaderCalls).toBe(0);
    }

    const value = await getOrSet(client, "after-invalid", {
      ttlSeconds: 60,
      loader: async () => "ok",
    });
    expect(value).toBe("ok");
  });
});

describe("setCacheEntry", () => {
  it("stores tags in per-tag index sets", async () => {
    const client = newClient();
    await setCacheEntry(client, "product:1", { id: "1" }, 120, ["products", "catalog"]);

    const productsMembers = await client.smembers("cache:tag:products");
    const catalogMembers = await client.smembers("cache:tag:catalog");

    expect(productsMembers).toContain("product:1");
    expect(catalogMembers).toContain("product:1");
  });

  it("returns the CacheEntry with createdAt and hits populated", async () => {
    const client = newClient();
    const entry = await setCacheEntry(client, "k", "v", 30, ["tag-a"]);

    expect(entry.key).toBe("k");
    expect(entry.value).toBe("v");
    expect(entry.tags).toEqual(["tag-a"]);
    expect(entry.ttlSeconds).toBe(30);
    expect(entry.hits).toBe(0);
    expect(() => new Date(entry.createdAt)).not.toThrow();
    expect(Number.isNaN(new Date(entry.createdAt).getTime())).toBe(false);
  });
});

describe("invalidate", () => {
  let client: CacheRedisClient;

  beforeEach(() => {
    client = newClient();
  });

  it("mode=exact deletes the literal keys", async () => {
    await setCacheEntry(client, "a", 1, 60);
    await setCacheEntry(client, "b", 2, 60);

    const deleted = await invalidate(client, { tags: ["a", "b"], mode: "exact" });

    expect(deleted).toBe(2);
    expect(await client.get("a")).toBeNull();
    expect(await client.get("b")).toBeNull();
  });

  it("mode=prefix deletes all matching keys", async () => {
    await setCacheEntry(client, "session:1", "x", 60);
    await setCacheEntry(client, "session:2", "y", 60);
    await setCacheEntry(client, "other:1", "z", 60);

    const deleted = await invalidate(client, { tags: [], pattern: "session:", mode: "prefix" });

    expect(deleted).toBe(2);
    expect(await client.get("session:1")).toBeNull();
    expect(await client.get("session:2")).toBeNull();
    expect(await client.get("other:1")).not.toBeNull();
  });

  it("mode=tag deletes every member tagged with any of the given tags", async () => {
    await setCacheEntry(client, "product:1", "a", 60, ["catalog"]);
    await setCacheEntry(client, "product:2", "b", 60, ["catalog"]);
    await setCacheEntry(client, "order:1", "c", 60, ["orders"]);

    const deleted = await invalidate(client, { tags: ["catalog"], mode: "tag" });

    expect(deleted).toBe(2);
    expect(await client.get("product:1")).toBeNull();
    expect(await client.get("product:2")).toBeNull();
    expect(await client.get("order:1")).not.toBeNull();

    const remainingTagMembers = await client.smembers("cache:tag:catalog");
    expect(remainingTagMembers).toEqual([]);
  });

  it("mode=tag with an unknown tag deletes nothing and does not throw", async () => {
    const deleted = await invalidate(client, { tags: ["does-not-exist"], mode: "tag" });
    expect(deleted).toBe(0);
  });

  it("mode=prefix with no pattern returns 0", async () => {
    const deleted = await invalidate(client, { tags: [], mode: "prefix" });
    expect(deleted).toBe(0);
  });

  it("mode=exact with an empty key list returns 0", async () => {
    const deleted = await invalidate(client, { tags: [], mode: "exact" });
    expect(deleted).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCachedSimulation, getSimulationCacheMetrics, initSimulationCache, invalidateAllCache, setCachedSimulation } from "./simulationCache.js";

describe("local simulation cache (#821)", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    initSimulationCache({ ttlSeconds: 5, sharedCacheEnabled: false });
    await invalidateAllCache();
  });
  afterEach(async () => {
    await invalidateAllCache();
    vi.useRealTimers();
  });

  it("tracks a miss followed by a hit for the same invocation", async () => {
    const before = getSimulationCacheMetrics();
    await expect(getCachedSimulation("contract", "invoke", [1])).resolves.toBeNull();
    await setCachedSimulation("contract", "invoke", [1], { value: 42 });
    await expect(getCachedSimulation("contract", "invoke", [1])).resolves.toEqual({ result: { value: 42 }, fromCache: true });
    const after = getSimulationCacheMetrics();
    expect(after.misses - before.misses).toBe(1);
    expect(after.hits - before.hits).toBe(1);
  });

  it("misses for different arguments and after TTL expiration", async () => {
    await setCachedSimulation("contract", "invoke", [1], "cached");
    await expect(getCachedSimulation("contract", "invoke", [2])).resolves.toBeNull();
    vi.advanceTimersByTime(4999);
    await expect(getCachedSimulation("contract", "invoke", [1])).resolves.toEqual({ result: "cached", fromCache: true });
    vi.advanceTimersByTime(2);
    await expect(getCachedSimulation("contract", "invoke", [1])).resolves.toBeNull();
  });
});

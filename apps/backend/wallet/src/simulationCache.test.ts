import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCachedSimulation,
  initSimulationCache,
  invalidateAllCache,
  setCachedSimulation,
} from "./simulationCache.js";

vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn() }),
}));

const contract = "test-contract";
const method = "transfer";
const args = ["recipient", "42"];
const result = { resourceFee: "350" };

describe("simulation cache", () => {
  beforeEach(async () => {
    vi.stubEnv("SIM_CACHE_DISABLED", "false");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    initSimulationCache({ ttlSeconds: 2, sharedCacheEnabled: false });
    await invalidateAllCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("misses an unstored key and hits only the matching arguments and footprint", async () => {
    await expect(getCachedSimulation(contract, method, args, "footprint-a")).resolves.toBeNull();
    await setCachedSimulation(contract, method, args, result, "footprint-a");

    await expect(getCachedSimulation(contract, method, args, "footprint-a")).resolves.toEqual({
      result,
      fromCache: true,
    });
    await expect(getCachedSimulation(contract, method, args, "footprint-b")).resolves.toBeNull();
    await expect(getCachedSimulation(contract, method, ["recipient", "43"], "footprint-a"))
      .resolves.toBeNull();
  });

  it("expires after its configured TTL without extending it on a cache hit", async () => {
    await setCachedSimulation(contract, method, args, result);

    vi.advanceTimersByTime(1_999);
    await expect(getCachedSimulation(contract, method, args)).resolves.toEqual({
      result,
      fromCache: true,
    });

    vi.advanceTimersByTime(2);
    await expect(getCachedSimulation(contract, method, args)).resolves.toBeNull();
  });
});

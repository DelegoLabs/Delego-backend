import { beforeEach, describe, expect, it, vi } from "vitest";
import { estimateTransactionFee } from "@delegolabs/payments/fee-estimator";
import { calculateBatchFeeSavings, getDynamicFee, getSorobanFee, getTransactionFee } from "./dynamicFee.js";

vi.mock("@delegolabs/payments/fee-estimator", () => ({
  estimateTransactionFee: vi.fn(),
}));
vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

const endpoint = "https://horizon.example.invalid";
const estimate = vi.mocked(estimateTransactionFee);

beforeEach(() => {
  estimate.mockReset();
  estimate.mockImplementation(async (_url, percentile = "p95") => ({
    source: "horizon",
    baseFeeStroops: 100,
    recommendedFeeStroops: { p50: 120, p95: 700, p99: 2_500 }[percentile],
    p50: 120,
    p95: 700,
    p99: 2_500,
    percentile,
    fetchedAt: "2026-01-01T00:00:00.000Z",
  }));
});

describe("wallet dynamic fees", () => {
  it.each([
    ["economic", "p50", "120"],
    ["normal", "p95", "700"],
    ["fast", "p99", "2500"],
  ] as const)("selects the %s fee from surge estimates", async (priority, percentile, feeStroops) => {
    const result = await getDynamicFee(endpoint, priority);

    expect(estimate).toHaveBeenCalledWith(endpoint, percentile);
    expect(result).toMatchObject({ priority, feeStroops });
  });

  it("uses the normal priority by default and falls back if estimation fails", async () => {
    await expect(getTransactionFee(endpoint)).resolves.toBe("700");
    expect(estimate).toHaveBeenCalledWith(endpoint, "p95");

    estimate.mockRejectedValueOnce(new Error("Horizon unavailable"));
    await expect(getTransactionFee(endpoint)).resolves.toBe("100");
  });

  it("adds the Soroban resource fee to the selected network fee", async () => {
    await expect(getSorobanFee(endpoint, "350", "fast")).resolves.toBe("2850");
  });

  it("compares separate transactions at surge prices with the batched fee", () => {
    expect(calculateBatchFeeSavings(3, 200)).toEqual({
      individualTotal: 600,
      batchedTotal: 120,
      savings: 480,
      savingsPercent: 80,
    });
  });
});

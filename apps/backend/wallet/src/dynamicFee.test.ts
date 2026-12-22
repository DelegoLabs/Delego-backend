import { beforeEach, describe, expect, it, vi } from "vitest";

const { estimateTransactionFee } = vi.hoisted(() => ({ estimateTransactionFee: vi.fn() }));
vi.mock("@delegolabs/payments/fee-estimator", () => ({ estimateTransactionFee }));
import { getDynamicFee, getSorobanFee, getTransactionFee } from "./dynamicFee.js";

describe("dynamic wallet fees (#821)", () => {
  beforeEach(() => { estimateTransactionFee.mockReset(); });

  it.each([["economic", "p50"], ["normal", "p95"], ["fast", "p99"]] as const)(
    "uses %s priority to select %s and returns the estimator's surge fee", async (priority, percentile) => {
      const estimate = { source: "horizon", baseFeeStroops: 100, recommendedFeeStroops: 650, percentile };
      estimateTransactionFee.mockResolvedValue(estimate);
      const result = await getDynamicFee("https://example.test", priority);
      expect(estimateTransactionFee).toHaveBeenCalledWith("https://example.test", percentile);
      expect(result).toMatchObject({ feeStroops: "650", priority, estimate });
      expect(Number.isNaN(Date.parse(result.fetchedAt))).toBe(false);
    },
  );

  it("uses the minimum fallback fee when estimation rejects", async () => {
    estimateTransactionFee.mockRejectedValue(new Error("unavailable"));
    const result = await getTransactionFee("https://example.test");
    expect(result).toBe("100");
  });

  it("adds the simulated resource fee to the recommended network fee", async () => {
    estimateTransactionFee.mockResolvedValue({ recommendedFeeStroops: 250, source: "horizon" });
    await expect(getSorobanFee("https://example.test", "300", "fast")).resolves.toBe("550");
    expect(estimateTransactionFee).toHaveBeenCalledWith("https://example.test", "p99");
  });
});

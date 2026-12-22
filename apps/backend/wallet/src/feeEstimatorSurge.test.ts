import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Horizon } from "@stellar/stellar-sdk";
import { clearFeeCache, estimateTransactionFeeWithServer, setSurgePricingConfig } from "../../payments/escrow/feeEstimator.js";

function serverWithFees(...fees: number[]) {
  const feeStats = vi.fn();
  for (const fee of fees) {
    feeStats.mockResolvedValueOnce({
      last_ledger: 1, last_ledger_base_fee: 100, ledger_capacity_usage: 0.9,
      max_fee: { p50: fee, p95: fee, p99: fee },
    });
  }
  return { feeStats, server: { feeStats } as unknown as Horizon.Server };
}

describe("fee estimator surge bypass used by wallet (#821)", () => {
  beforeEach(() => {
    clearFeeCache();
    setSurgePricingConfig({ enabled: true, surgeThresholdMultiplier: 2 });
  });
  afterEach(() => {
    clearFeeCache();
    setSurgePricingConfig({ enabled: true, surgeThresholdMultiplier: 2 });
  });

  it("refetches when the cached recommended fee exceeds twice the base fee", async () => {
    const { server, feeStats } = serverWithFees(201, 350);
    expect((await estimateTransactionFeeWithServer(server)).recommendedFeeStroops).toBe(201);
    expect((await estimateTransactionFeeWithServer(server)).recommendedFeeStroops).toBe(350);
    expect(feeStats).toHaveBeenCalledTimes(2);
  });

  it("keeps the cache at the threshold, where the comparison is exclusive", async () => {
    const { server, feeStats } = serverWithFees(200, 350);
    await estimateTransactionFeeWithServer(server);
    expect((await estimateTransactionFeeWithServer(server)).recommendedFeeStroops).toBe(200);
    expect(feeStats).toHaveBeenCalledTimes(1);
  });

  it("uses the cached surge estimate when bypass is disabled", async () => {
    setSurgePricingConfig({ enabled: false });
    const { server, feeStats } = serverWithFees(300, 400);
    await estimateTransactionFeeWithServer(server);
    expect((await estimateTransactionFeeWithServer(server)).recommendedFeeStroops).toBe(300);
    expect(feeStats).toHaveBeenCalledTimes(1);
  });
});

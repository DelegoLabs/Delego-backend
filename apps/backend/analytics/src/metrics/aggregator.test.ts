import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sequelize } from "sequelize";
import {
  aggregateSpendMetrics,
  startSpendMetricsAggregator,
  SPEND_AGGREGATION_INTERVAL_MS,
} from "./aggregator.js";

vi.mock("../db.js", () => ({ sequelize: {} }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("spend aggregation scheduler", () => {
  it("rebuilds daily and monthly rollups and reports an empty bucket set", async () => {
    const transaction = {};
    const query = vi.fn()
      .mockResolvedValueOnce([{ acquired: true }])
      .mockResolvedValue([]);
    const db = {
      transaction: vi.fn(async (callback: (transaction: object) => Promise<boolean>) => callback(transaction)),
      query,
    } as unknown as Sequelize;

    await expect(aggregateSpendMetrics(db)).resolves.toBe(true);
    expect(db.transaction).toHaveBeenCalledTimes(1);

    const statements = query.mock.calls.map(([sql]) => String(sql));
    expect(statements[0]).toContain("pg_try_advisory_xact_lock");
    expect(statements[1]).toContain("CREATE TEMP TABLE spend_daily_snapshot");
    expect(statements[1]).toContain("SUM(p.amount_stroops - p.refunded_amount_stroops)");
    expect(statements[2]).toContain("DELETE FROM daily_spend_metrics");
    expect(statements[3]).toContain("INSERT INTO daily_spend_metrics");
    expect(statements[4]).toContain("DELETE FROM monthly_spend_metrics");
    expect(statements[5]).toContain("INSERT INTO monthly_spend_metrics");
    expect(statements[5]).toContain("date_trunc('month'");
  });

  it("handles an empty snapshot without failing and clears stale summaries", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce([{ acquired: true }])
      .mockResolvedValue([]);
    const db = {
      transaction: vi.fn(async (callback: (transaction: object) => Promise<boolean>) => callback({})),
      query,
    } as unknown as Sequelize;

    await expect(aggregateSpendMetrics(db)).resolves.toBe(true);
    expect(query).toHaveBeenCalledTimes(6);
    expect(String(query.mock.calls[2][0])).toContain("DELETE FROM daily_spend_metrics");
    expect(String(query.mock.calls[4][0])).toContain("DELETE FROM monthly_spend_metrics");
  });

  it("returns false without rewriting summaries when the refresh lock is held", async () => {
    const query = vi.fn().mockResolvedValueOnce([{ acquired: false }]);
    const db = {
      transaction: vi.fn(async (callback: (transaction: object) => Promise<boolean>) => callback({})),
      query,
    } as unknown as Sequelize;

    await expect(aggregateSpendMetrics(db)).resolves.toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("runs at startup and hourly, and stops scheduling on shutdown", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockResolvedValue(true);
    const worker = startSpendMetricsAggregator(refresh);
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SPEND_AGGREGATION_INTERVAL_MS - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    await worker.stop();
    await vi.advanceTimersByTimeAsync(SPEND_AGGREGATION_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("skips overlapping ticks and waits for the active refresh on shutdown", async () => {
    vi.useFakeTimers();
    let finish!: (value: boolean) => void;
    const refresh = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const worker = startSpendMetricsAggregator(refresh);
    await vi.advanceTimersByTimeAsync(2 * SPEND_AGGREGATION_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stop = worker.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish(true);
    await stop;
    expect(stopped).toBe(true);
  });

  it("retries on the next hour after a rejected refresh", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockRejectedValueOnce(new Error("database unavailable")).mockResolvedValue(true);
    const worker = startSpendMetricsAggregator(refresh);
    await vi.advanceTimersByTimeAsync(SPEND_AGGREGATION_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("clears the interval and runs the shutdown callback", async () => {
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const onShutdown = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn().mockResolvedValue(true);
    const worker = startSpendMetricsAggregator(refresh, {
      intervalMs: 100,
      batchSize: 50,
      retentionDays: 30,
      onShutdown,
    });

    await vi.advanceTimersByTimeAsync(0);
    await worker.stop();

    expect(clearIntervalSpy).toHaveBeenCalled();
    expect(onShutdown).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

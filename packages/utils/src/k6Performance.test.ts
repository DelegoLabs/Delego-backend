import type { PerformanceBudget, PerformanceMetrics } from "@delegolabs/types";
import { describe, expect, it } from "vitest";
import { K6PerformanceManager } from "./k6Performance.js";

const manager = new K6PerformanceManager();
const budget: PerformanceBudget = {
  endpoint: "/checkout",
  p50LatencyMs: 100,
  p95LatencyMs: 500,
  p99LatencyMs: 1_000,
  throughputRps: 50,
  errorRate: 0.01,
  availability: 0.99,
};

function metrics(p95 = 500, p99 = 1_000, errorRate = 0.01): PerformanceMetrics {
  return {
    httpReqDuration: { avg: 120, p50: 100, p95, p99, max: 1_200 },
    httpReqFailed: { rate: errorRate, count: 1 },
    vus: 5,
    iterations: 100,
  };
}

describe("K6PerformanceManager", () => {
  it("emits k6 percentile and rate threshold expressions", () => {
    const test = manager.createPerformanceTest("checkout-load", "load");

    expect(test.thresholds).toEqual({
      http_req_duration: ["p(95)<500", "p(99)<1000"],
      http_req_failed: ["rate<0.01"],
      checks: ["rate>0.99"],
    });
  });

  it("passes when measured values equal their maximum budgets", () => {
    const result = manager.evaluateBudget(budget, metrics());

    expect(result).toMatchObject({
      testName: "/checkout",
      passed: true,
      regressionDetected: false,
      thresholds: [
        { name: "p95_latency", value: 500, passed: true },
        { name: "p99_latency", value: 1_000, passed: true },
        { name: "error_rate", value: 0.01, passed: true },
      ],
    });
  });

  it.each([
    ["p95_latency", metrics(501)],
    ["p99_latency", metrics(500, 1_001)],
    ["error_rate", metrics(500, 1_000, 0.0101)],
  ] as const)("fails the budget when %s exceeds its threshold", (name, measured) => {
    const result = manager.evaluateBudget(budget, measured);

    expect(result.passed).toBe(false);
    expect(result.thresholds.filter((threshold) => !threshold.passed)).toEqual([
      expect.objectContaining({ name }),
    ]);
  });

  it("flags only regressions over 5% even when absolute thresholds pass", () => {
    const baseline = metrics(200);

    expect(manager.evaluateBudget(budget, metrics(210), baseline)).toMatchObject({
      passed: true,
      regressionDetected: false,
    });

    const result = manager.evaluateBudget(budget, metrics(211), baseline);
    expect(result.thresholds.every((threshold) => threshold.passed)).toBe(true);
    expect(result).toMatchObject({ passed: false, regressionDetected: true });
  });
});

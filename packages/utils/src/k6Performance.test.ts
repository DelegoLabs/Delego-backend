import { describe, expect, it } from "vitest";
import type { PerformanceBudget, PerformanceMetrics } from "@delegolabs/types";
import { K6PerformanceManager } from "./k6Performance.js";

const manager = new K6PerformanceManager();
const budget: PerformanceBudget = {
  endpoint: "/payments", p50LatencyMs: 50, p95LatencyMs: 500, p99LatencyMs: 1000,
  throughputRps: 100, errorRate: 0.01, availability: 0.99,
};
const metrics = (p95 = 500, p99 = 1000, rate = 0.01): PerformanceMetrics => ({
  httpReqDuration: { avg: 10, p50: 10, p95, p99, max: 1100 },
  httpReqFailed: { rate, count: 1 }, vus: 10, iterations: 100,
});

describe("k6 performance budgets (#831)", () => {
  it.each(["load", "stress", "soak", "spike"] as const)("generates standard k6 thresholds for %s", (type) => {
    const definition = manager.createPerformanceTest("checkout", type);
    expect(definition.name).toBe("checkout");
    expect(definition.type).toBe(type);
    expect(definition.thresholds).toEqual({
      http_req_duration: ["p(95)<500", "p(99)<1000"],
      http_req_failed: ["rate<0.01"], checks: ["rate>0.99"],
    });
    expect(definition.stages.at(-1)?.target).toBe(0);
  });

  it("accepts equality at each numeric budget boundary", () => {
    const result = manager.evaluateBudget(budget, metrics());
    expect(result.passed).toBe(true);
    expect(result.thresholds).toEqual([
      { name: "p95_latency", passed: true, value: 500 },
      { name: "p99_latency", passed: true, value: 1000 },
      { name: "error_rate", passed: true, value: 0.01 },
    ]);
  });

  it.each([
    ["p95_latency", metrics(501, 1000, 0.01)],
    ["p99_latency", metrics(500, 1001, 0.01)],
    ["error_rate", metrics(500, 1000, 0.011)],
  ])("reports the failing %s threshold", (name, current) => {
    const result = manager.evaluateBudget(budget, current);
    expect(result.passed).toBe(false);
    expect(result.thresholds.find((threshold) => threshold.name === name)?.passed).toBe(false);
  });

  it("flags p95 regression only when it exceeds five percent", () => {
    const baseline = metrics(100);
    expect(manager.evaluateBudget(budget, metrics(105), baseline).regressionDetected).toBe(false);
    const result = manager.evaluateBudget(budget, metrics(106), baseline);
    expect(result.regressionDetected).toBe(true);
    expect(result.passed).toBe(false);
  });
});

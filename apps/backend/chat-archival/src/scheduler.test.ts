import { describe, expect, it, vi } from "vitest";
import { startArchivalScheduler } from "./scheduler.js";

describe("archival scheduler", () => {
  it("runs on an interval and clears the timer during shutdown", async () => {
    vi.useFakeTimers();
    const run = vi.fn(() => Promise.resolve());
    const scheduler = startArchivalScheduler(run, 1_000);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(2);

    scheduler.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run).toHaveBeenCalledTimes(2);

    vi.useRealTimers();
  });

  it("does not require the scheduled task to be synchronous", async () => {
    vi.useFakeTimers();
    let resolveRun!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => {
      resolveRun = resolve;
    }));
    const scheduler = startArchivalScheduler(run, 1_000);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledOnce();
    scheduler.stop();
    resolveRun();

    vi.useRealTimers();
  });
});

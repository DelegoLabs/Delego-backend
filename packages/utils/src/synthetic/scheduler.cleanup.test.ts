import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { CheckScheduler } from "./scheduler.js";

describe("CheckScheduler cleanup/overlap", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears timers on stop() and stopAll()", async () => {
    const scheduler = new CheckScheduler(false);
    scheduler.addSchedule({
      id: "s1",
      name: "S1",
      cron: "* * * * *",
      checks: ["c1"],
      timezone: "UTC",
    });

    const exec = vi.fn().mockResolvedValue(undefined);
    await scheduler.startSchedule("s1", exec);
    expect(scheduler.getActiveTasks()).toContain("s1");

    await scheduler.stopSchedule("s1");
    expect(scheduler.getActiveTasks()).not.toContain("s1");

    await scheduler.startSchedule("s1", exec);
    scheduler.stopAll();
    expect(scheduler.getActiveTasks()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(exec).not.toHaveBeenCalled();
  });

  it("prevents overlapping executions for the same schedule", async () => {
    const scheduler = new CheckScheduler(false);
    scheduler.addSchedule({
      id: "s-overlap",
      name: "Overlap",
      cron: "* * * * *",
      checks: ["c1"],
      timezone: "UTC",
    });

    let resolveRun!: () => void;
    let calls = 0;
    const exec = vi.fn().mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise<void>((resolve) => {
          resolveRun = resolve;
        });
      }
      return Promise.resolve();
    });

    const run1 = scheduler.executeSchedule("s-overlap", exec);
    const run2 = scheduler.executeSchedule("s-overlap", exec); // skipped while first is in flight

    await run2;
    expect(exec).toHaveBeenCalledTimes(1);

    resolveRun();
    await run1;
    expect(exec).toHaveBeenCalledTimes(1);

    await scheduler.executeSchedule("s-overlap", exec);
    expect(exec).toHaveBeenCalledTimes(2);
  });
});

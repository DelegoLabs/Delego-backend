import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { DlqTriageWorker } from "../dlqTriageWorker.js";
import type { DlqTriageJobData } from "@delegolabs/types";

const mockRedis = {
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  zadd: vi.fn(),
  zrangebyscore: vi.fn(),
  zrem: vi.fn(),
};

describe("DlqTriageWorker", () => {
  let worker: DlqTriageWorker;
  const mockAlerter = {
    sendAlert: vi.fn().mockResolvedValue({ sent: true, statusCode: 200 }),
    formatQuarantineAlert: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const fn of Object.values(mockRedis)) {
      fn.mockReset();
    }
    worker = new DlqTriageWorker(mockRedis as any, {
      alerter: mockAlerter as any,
      policy: {
        transientErrorPatterns: ["timeout", "econnrefused", "rate limit"],
        maxAutomaticRetries: 3,
        slackWebhookUrl: "https://hooks.slack.com/services/test",
      },
      config: {
        baseDelayMs: 1000,
        multiplier: 2,
      },
    });
  });

  afterEach(() => {
    worker.stop();
  });

  it("should triage transient error with retry_now on first attempt", async () => {
    const retrySpy = vi.fn().mockResolvedValue(undefined);
    worker.setRetryHandler(retrySpy);

    const job: DlqTriageJobData = {
      jobId: "job-1",
      errorMessage: "Connection timeout to Horizon",
      failedAt: Date.now(),
      retryCount: 0,
      payload: { tx: "xdr" },
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("retry_now");
    expect(retrySpy).toHaveBeenCalledWith(expect.objectContaining({ jobId: "job-1", retryCount: 1 }));
  });

  it("should schedule retry with backoff for retryCount > 0", async () => {
    const job: DlqTriageJobData = {
      jobId: "job-2",
      errorMessage: "econnrefused: Horizon down",
      failedAt: Date.now(),
      retryCount: 1,
      payload: { tx: "xdr" },
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("schedule_retry");
    expect(result.nextRetryDelayMs).toBe(2000); // 1000 * 2^1 = 2000ms
    expect(mockRedis.zadd).toHaveBeenCalledWith(
      "tx:dlq:scheduled_retries",
      expect.any(Number),
      expect.stringContaining("job-2")
    );
  });

  it("should quarantine and send Slack alert when transient retries exceeded", async () => {
    const job: DlqTriageJobData = {
      jobId: "job-3",
      errorMessage: "rate limit exceeded",
      failedAt: Date.now(),
      retryCount: 3, // equals maxAutomaticRetries (3)
      payload: {},
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("quarantine");
    expect(mockRedis.set).toHaveBeenCalledWith(
      "tx:dlq:quarantine:job-3",
      expect.stringContaining("quarantinedAt")
    );
    expect(mockAlerter.sendAlert).toHaveBeenCalledWith(job, expect.any(String));
    expect(result.alertSent).toBe(true);
  });

  it("should quarantine permanent errors immediately and alert", async () => {
    const job: DlqTriageJobData = {
      jobId: "job-permanent",
      errorMessage: "Invalid XDR: failed to parse signature",
      failedAt: Date.now(),
      retryCount: 0,
      payload: {},
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("quarantine");
    expect(mockRedis.set).toHaveBeenCalledWith(
      "tx:dlq:quarantine:job-permanent",
      expect.stringContaining("quarantinedAt")
    );
    expect(mockAlerter.sendAlert).toHaveBeenCalledWith(job, expect.any(String));
  });

  it("should process due scheduled retries from Redis sorted set", async () => {
    const retrySpy = vi.fn().mockResolvedValue(undefined);
    worker.setRetryHandler(retrySpy);

    const scheduledJob: DlqTriageJobData = {
      jobId: "job-sched-1",
      errorMessage: "timeout",
      failedAt: Date.now(),
      retryCount: 2,
      payload: {},
    };

    const itemStr = `job-sched-1:::${JSON.stringify(scheduledJob)}`;
    mockRedis.zrangebyscore.mockResolvedValue([itemStr]);

    const count = await worker.processDueScheduledRetries();
    expect(count).toBe(1);
    expect(retrySpy).toHaveBeenCalledWith(scheduledJob);
    expect(mockRedis.zrem).toHaveBeenCalledWith("tx:dlq:scheduled_retries", itemStr);
  });

  it("should allow dynamic policy updates", () => {
    worker.updatePolicy({ maxAutomaticRetries: 5 });
    expect(worker.getPolicy().maxAutomaticRetries).toBe(5);
  });

  // -------------------------------------------------------------------------
  // Triage policy matching: retryable vs permanent
  // -------------------------------------------------------------------------

  it("should match a permanent pattern found only in the error code", async () => {
    const job: DlqTriageJobData = {
      jobId: "job-code-permanent",
      errorMessage: "Something went wrong",
      errorCode: "UNAUTHORIZED",
      failedAt: Date.now(),
      retryCount: 0,
      payload: {},
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("quarantine");
    expect(result.reason).toContain("unauthorized");
  });

  it("should prefer permanent classification when transient and permanent patterns both match", async () => {
    const job: DlqTriageJobData = {
      jobId: "job-mixed",
      errorMessage: "timeout while verifying: invalid signature",
      failedAt: Date.now(),
      retryCount: 0,
      payload: {},
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("quarantine");
    expect(result.reason).toContain("invalid signature");
    expect(mockRedis.set).toHaveBeenCalled();
  });

  it("should match transient patterns from the error stack", async () => {
    const retrySpy = vi.fn().mockResolvedValue(undefined);
    worker.setRetryHandler(retrySpy);

    const job: DlqTriageJobData = {
      jobId: "job-stack",
      errorMessage: "submission failed",
      errorStack: "Error: connect ECONNREFUSED 127.0.0.1:8000\n  at request (http.ts:10)",
      failedAt: Date.now(),
      retryCount: 0,
      payload: {},
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("retry_now");
    expect(retrySpy).toHaveBeenCalled();
  });

  it("should use custom transient patterns in place of the defaults", async () => {
    worker.updatePolicy({ transientErrorPatterns: ["custom_retry"] });

    const customJob: DlqTriageJobData = {
      jobId: "job-custom-match",
      errorMessage: "CUSTOM_RETRY requested by upstream",
      failedAt: Date.now(),
      retryCount: 0,
      payload: {},
    };
    expect((await worker.triageJob(customJob)).decision).toBe("retry_now");

    const timeoutJob: DlqTriageJobData = {
      ...customJob,
      jobId: "job-custom-timeout",
      errorMessage: "connection timeout",
    };
    // "timeout" is a default pattern but defaults are replaced by the custom list
    expect((await worker.triageJob(timeoutJob)).decision).toBe("quarantine");
  });

  it("should quarantine unclassified errors", async () => {
    const job: DlqTriageJobData = {
      jobId: "job-unknown",
      errorMessage: "Mysterious catastrophic database inconsistency",
      failedAt: Date.now(),
      retryCount: 0,
      payload: {},
    };

    const result = await worker.triageJob(job);
    expect(result.decision).toBe("quarantine");
    expect(result.reason).toContain("Unclassified error");
  });

  it("should keep the triage result when the immediate retry handler throws", async () => {
    worker.setRetryHandler(vi.fn().mockRejectedValue(new Error("retry transport down")));

    const job: DlqTriageJobData = {
      jobId: "job-retry-throws",
      errorMessage: "econnrefused",
      failedAt: Date.now(),
      retryCount: 0,
      payload: {},
    };

    await expect(worker.triageJob(job)).resolves.toMatchObject({
      jobId: "job-retry-throws",
      decision: "retry_now",
    });
  });

  // -------------------------------------------------------------------------
  // Scheduled retry processing edge cases
  // -------------------------------------------------------------------------

  it("should return 0 when no scheduled retries are due", async () => {
    mockRedis.zrangebyscore.mockResolvedValue([]);
    await expect(worker.processDueScheduledRetries()).resolves.toBe(0);
    expect(mockRedis.zrem).not.toHaveBeenCalled();
  });

  it("should remove malformed scheduled entries without invoking the retry handler", async () => {
    const retrySpy = vi.fn().mockResolvedValue(undefined);
    worker.setRetryHandler(retrySpy);
    mockRedis.zrangebyscore.mockResolvedValue(["entry-without-separator"]);

    const count = await worker.processDueScheduledRetries();

    expect(count).toBe(0);
    expect(retrySpy).not.toHaveBeenCalled();
    expect(mockRedis.zrem).toHaveBeenCalledWith("tx:dlq:scheduled_retries", "entry-without-separator");
  });

  it("should remove scheduled entries with unparseable payloads", async () => {
    const retrySpy = vi.fn().mockResolvedValue(undefined);
    worker.setRetryHandler(retrySpy);
    const item = "job-bad:::{not-json";
    mockRedis.zrangebyscore.mockResolvedValue([item]);

    const count = await worker.processDueScheduledRetries();

    expect(count).toBe(0);
    expect(retrySpy).not.toHaveBeenCalled();
    expect(mockRedis.zrem).toHaveBeenCalledWith("tx:dlq:scheduled_retries", item);
  });

  it("should drop a due retry when the retry handler throws", async () => {
    worker.setRetryHandler(vi.fn().mockRejectedValue(new Error("still failing")));
    const job: DlqTriageJobData = {
      jobId: "job-sched-throws",
      errorMessage: "timeout",
      failedAt: Date.now(),
      retryCount: 1,
      payload: {},
    };
    const item = `job-sched-throws:::${JSON.stringify(job)}`;
    mockRedis.zrangebyscore.mockResolvedValue([item]);

    const count = await worker.processDueScheduledRetries();

    expect(count).toBe(0);
    expect(mockRedis.zrem).toHaveBeenCalledWith("tx:dlq:scheduled_retries", item);
  });

  it("should return 0 when reading the scheduled set fails", async () => {
    mockRedis.zrangebyscore.mockRejectedValue(new Error("redis unavailable"));
    await expect(worker.processDueScheduledRetries()).resolves.toBe(0);
  });

  // -------------------------------------------------------------------------
  // Timer lifecycle / cleanup
  // -------------------------------------------------------------------------

  describe("timer lifecycle", () => {
    it("start() creates a single unref'd interval even when called twice", () => {
      const unref = vi.fn();
      const fakeTimer = { unref } as unknown as NodeJS.Timeout;
      const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(fakeTimer);
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});

      worker.start();
      worker.start();

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalledTimes(1);

      worker.stop();
      expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);

      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    });

    it("stop() clears the interval, is idempotent, and permits a restart", () => {
      const unref = vi.fn();
      const firstTimer = { unref } as unknown as NodeJS.Timeout;
      const secondTimer = { unref } as unknown as NodeJS.Timeout;
      const setIntervalSpy = vi
        .spyOn(globalThis, "setInterval")
        .mockReturnValueOnce(firstTimer)
        .mockReturnValueOnce(secondTimer);
      const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});

      worker.start();
      worker.stop();
      worker.stop(); // no timer left to clear
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      expect(clearIntervalSpy).toHaveBeenCalledWith(firstTimer);

      worker.start();
      expect(setIntervalSpy).toHaveBeenCalledTimes(2);
      worker.stop();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
      expect(clearIntervalSpy).toHaveBeenLastCalledWith(secondTimer);

      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    });

    it("runs the poll cycle on the configured interval and keeps polling after a failure", async () => {
      vi.useFakeTimers();
      try {
        const processSpy = vi
          .spyOn(worker, "processDueScheduledRetries")
          .mockRejectedValueOnce(new Error("redis down"))
          .mockResolvedValue(2);

        worker.start();
        await vi.advanceTimersByTimeAsync(15000);
        expect(processSpy).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(15000);
        expect(processSpy).toHaveBeenCalledTimes(2);
      } finally {
        worker.stop();
        vi.useRealTimers();
      }
    });
  });
});

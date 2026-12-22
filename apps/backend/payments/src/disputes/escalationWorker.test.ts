import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escrowCoordinator } from "../escrowCoordinator/index.js";
import { listAuditLogForDispute, resetAuditLogStore } from "./auditLog.js";
import { getDisputeStore, resetDisputeStore } from "./disputeStore.js";
import { notifyDisputeParties } from "./notifications.js";
import {
  DEFAULT_STALLED_HOURS,
  findAndEscalateStalledDisputes,
  startDisputeEscalationWorker,
} from "./escalationWorker.js";

vi.mock("../escrowCoordinator/index.js", async () => {
  const actual = await vi.importActual<
    typeof import("../escrowCoordinator/index.js")
  >("../escrowCoordinator/index.js");
  return {
    ...actual,
    escrowCoordinator: {
      getEscrowStatus: vi.fn(),
      getRemainingBalance: vi.fn().mockResolvedValue({
        escrowId: "42",
        orderId: "order-1",
        buyerAddress: "GBUYER",
        sellerAddress: "GSELLER",
        totalAmount: "1000",
        releasedAmount: "0",
        refundedAmount: "0",
        remainingAmount: "1000",
      }),
      releaseEscrow: vi.fn(),
      refundEscrow: vi.fn(),
      disputeEscrow: vi.fn(),
      partialRefundEscrow: vi.fn(),
      partialReleaseEscrow: vi.fn(),
      fundEscrow: vi.fn(),
    },
  };
});

vi.mock("./notifications.js", () => ({
  notifyDisputeParties: vi.fn().mockResolvedValue(undefined),
}));

const HOUR_MS = 60 * 60 * 1000;
const INTERVAL_ENV = "DISPUTE_ESCALATION_INTERVAL_SECONDS";
const STALLED_HOURS_ENV = "DISPUTE_STALLED_HOURS";
let savedEnv: Record<string, string | undefined>;

/**
 * Re-installs the happy-path escrow response. `vi.restoreAllMocks()` in
 * afterEach drops mock implementations, so each test starts by restoring it.
 */
function mockEscrowRemainingBalance(): void {
  vi.mocked(escrowCoordinator.getRemainingBalance).mockResolvedValue({
    escrowId: "42",
    orderId: "order-1",
    buyerAddress: "GBUYER",
    sellerAddress: "GSELLER",
    totalAmount: "1000",
    releasedAmount: "0",
    refundedAmount: "0",
    remainingAmount: "1000",
  });
}

async function seedDispute(status?: "open" | "decided" | "resolved") {
  const store = getDisputeStore();
  const dispute = await store.create({
    escrowId: "42",
    orderId: "order-1",
    initiatedBy: "GBUYER",
    reason: "Item not received",
    slaDeadline: new Date(Date.now() + 14 * 24 * HOUR_MS).toISOString(),
  });
  if (status) return store.update(dispute.id, { status });
  return dispute;
}

/** Timestamp exactly `hours` after the dispute was created. */
function hoursAfterCreated(createdAt: string, hours: number): Date {
  return new Date(new Date(createdAt).getTime() + hours * HOUR_MS);
}

describe("findAndEscalateStalledDisputes (#403)", () => {
  beforeEach(() => {
    resetDisputeStore();
    resetAuditLogStore();
    vi.clearAllMocks();
    mockEscrowRemainingBalance();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("escalates a dispute unresolved past the stall window to senior", async () => {
    const dispute = await seedDispute();

    const result = await findAndEscalateStalledDisputes(
      new Date(Date.now() + 73 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.scanned).toBe(1);
    expect(result.escalated).toEqual([
      { disputeId: dispute.id, stalledHours: 72, assignedTier: "senior" },
    ]);

    const updated = await getDisputeStore().findById(dispute.id);
    expect(updated?.escalationTier).toBe("senior");
    expect(updated?.escalationEscalatedAt).toBeDefined();

    expect(vi.mocked(notifyDisputeParties)).toHaveBeenCalledWith(
      "dispute_escalated",
      "order-1",
      expect.objectContaining({ id: dispute.id }),
      expect.objectContaining({ assignedTier: "senior", stalledHours: 72 })
    );

    const audit = await listAuditLogForDispute(dispute.id);
    expect(audit.map((entry) => entry.eventType)).toContain("dispute_escalated");
  });

  it("does not escalate a dispute younger than the stall window", async () => {
    await seedDispute();

    const result = await findAndEscalateStalledDisputes(
      new Date(Date.now() + 71 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.scanned).toBe(0);
    expect(result.escalated).toHaveLength(0);
    expect(notifyDisputeParties).not.toHaveBeenCalled();
  });

  it("treats a dispute as stalled exactly at the stall-window boundary", async () => {
    const dispute = await seedDispute();

    const result = await findAndEscalateStalledDisputes(
      hoursAfterCreated(dispute.createdAt, DEFAULT_STALLED_HOURS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.scanned).toBe(1);
    expect(result.escalated).toHaveLength(1);
  });

  it("does not treat a dispute as stalled one millisecond inside the stall window", async () => {
    const dispute = await seedDispute();
    const justInside = new Date(
      hoursAfterCreated(dispute.createdAt, DEFAULT_STALLED_HOURS).getTime() - 1
    );

    const result = await findAndEscalateStalledDisputes(justInside, DEFAULT_STALLED_HOURS);

    expect(result.scanned).toBe(0);
    expect(result.escalated).toHaveLength(0);
  });

  it("honours a custom stall window at its boundary", async () => {
    const dispute = await seedDispute();

    const justInside = await findAndEscalateStalledDisputes(
      new Date(hoursAfterCreated(dispute.createdAt, 24).getTime() - 1),
      24
    );
    expect(justInside.scanned).toBe(0);

    const atBoundary = await findAndEscalateStalledDisputes(
      hoursAfterCreated(dispute.createdAt, 24),
      24
    );
    expect(atBoundary.scanned).toBe(1);
    expect(atBoundary.escalated[0].stalledHours).toBe(24);
  });

  it("does not escalate disputes that already reached decided/resolved", async () => {
    await seedDispute("decided");
    await seedDispute("resolved");

    const result = await findAndEscalateStalledDisputes(
      new Date(Date.now() + 73 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.scanned).toBe(0);
  });

  it("skips a dispute that is already at the senior tier", async () => {
    const dispute = await seedDispute();
    await getDisputeStore().update(dispute.id, { escalationTier: "senior" });

    const result = await findAndEscalateStalledDisputes(
      new Date(Date.now() + 73 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.scanned).toBe(0);
    expect(result.escalated).toHaveLength(0);
    expect(notifyDisputeParties).not.toHaveBeenCalled();
  });

  it("still considers a dispute explicitly assigned to tier1", async () => {
    const dispute = await seedDispute();
    await getDisputeStore().update(dispute.id, { escalationTier: "tier1" });

    const result = await findAndEscalateStalledDisputes(
      new Date(Date.now() + 73 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.scanned).toBe(1);
    expect(result.escalated).toHaveLength(1);
  });

  it("is idempotent: a second scan does not re-escalate the same dispute", async () => {
    await seedDispute();
    const now = new Date(Date.now() + 73 * HOUR_MS);

    const first = await findAndEscalateStalledDisputes(now, DEFAULT_STALLED_HOURS);
    const second = await findAndEscalateStalledDisputes(now, DEFAULT_STALLED_HOURS);

    expect(first.escalated).toHaveLength(1);
    expect(second.escalated).toHaveLength(0);
    expect(second.scanned).toBe(0);
  });

  it("audits the previous tier and the stall window used", async () => {
    const dispute = await seedDispute();

    await findAndEscalateStalledDisputes(
      new Date(Date.now() + 73 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    const audit = await listAuditLogForDispute(dispute.id);
    const entry = audit.find((item) => item.eventType === "dispute_escalated");
    expect(entry?.details).toMatchObject({
      stalledHours: 72,
      assignedTier: "senior",
      previousTier: "tier1",
    });
  });

  it("escalates but skips notification when the escrow order cannot be resolved", async () => {
    await seedDispute();
    vi.mocked(escrowCoordinator.getRemainingBalance).mockRejectedValueOnce(
      new Error("escrow unavailable")
    );

    const result = await findAndEscalateStalledDisputes(
      new Date(Date.now() + 73 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.escalated).toHaveLength(1);
    expect(notifyDisputeParties).not.toHaveBeenCalled();
  });

  it("continues escalating the rest of the batch when one dispute fails", async () => {
    const store = getDisputeStore();
    const first = await seedDispute();
    const second = await seedDispute();

    const originalUpdate = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation(async (id, update) => {
      if (id === first.id) throw new Error("db unavailable");
      return originalUpdate(id, update);
    });

    const result = await findAndEscalateStalledDisputes(
      new Date(Date.now() + 73 * HOUR_MS),
      DEFAULT_STALLED_HOURS
    );

    expect(result.scanned).toBe(2);
    expect(result.escalated.map((rule) => rule.disputeId)).toEqual([second.id]);
  });
});

describe("startDisputeEscalationWorker", () => {
  beforeEach(() => {
    resetDisputeStore();
    resetAuditLogStore();
    vi.clearAllMocks();
    mockEscrowRemainingBalance();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    savedEnv = {};
    for (const key of [INTERVAL_ENV, STALLED_HOURS_ENV]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("runs on the configured interval and reports each cycle", async () => {
    await seedDispute();
    const onCycleComplete = vi.fn();

    const stop = startDisputeEscalationWorker({
      intervalMs: 1000,
      stalledHours: 0,
      onCycleComplete,
    });

    expect(onCycleComplete).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);

    expect(onCycleComplete).toHaveBeenCalledTimes(1);
    const result = onCycleComplete.mock.calls[0][0];
    expect(result.scanned).toBe(1);
    expect(result.escalated).toHaveLength(1);

    stop();
  });

  it("stops scheduling cycles after the returned stop function runs", async () => {
    await seedDispute();
    const findStalled = vi.spyOn(getDisputeStore(), "findStalled");
    const stop = startDisputeEscalationWorker({ intervalMs: 1000, stalledHours: 0 });

    await vi.advanceTimersByTimeAsync(1000);
    expect(findStalled).toHaveBeenCalledTimes(1);

    stop();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(5000);
    expect(findStalled).toHaveBeenCalledTimes(1);
  });

  it("is safe to stop more than once", () => {
    const stop = startDisputeEscalationWorker({ intervalMs: 1000 });
    stop();

    expect(() => stop()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("prefers the intervalMs option over the environment variable", async () => {
    process.env[INTERVAL_ENV] = "60";
    const findStalled = vi.spyOn(getDisputeStore(), "findStalled");
    const stop = startDisputeEscalationWorker({ intervalMs: 1000 });

    await vi.advanceTimersByTimeAsync(1000);
    expect(findStalled).toHaveBeenCalledTimes(1);

    stop();
  });

  it("uses DISPUTE_ESCALATION_INTERVAL_SECONDS when no interval option is given", async () => {
    process.env[INTERVAL_ENV] = "2";
    const findStalled = vi.spyOn(getDisputeStore(), "findStalled");
    const stop = startDisputeEscalationWorker();

    await vi.advanceTimersByTimeAsync(1999);
    expect(findStalled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(findStalled).toHaveBeenCalledTimes(1);

    stop();
  });

  it("defaults to a one-hour interval", async () => {
    const findStalled = vi.spyOn(getDisputeStore(), "findStalled");
    const stop = startDisputeEscalationWorker();

    await vi.advanceTimersByTimeAsync(3_599_999);
    expect(findStalled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(findStalled).toHaveBeenCalledTimes(1);

    stop();
  });

  it("uses DISPUTE_STALLED_HOURS when no stall-window option is given", async () => {
    const dispute = await seedDispute();
    process.env[STALLED_HOURS_ENV] = "24";
    vi.setSystemTime(hoursAfterCreated(dispute.createdAt, 25));
    const onCycleComplete = vi.fn();

    const stop = startDisputeEscalationWorker({ intervalMs: 1000, onCycleComplete });
    await vi.advanceTimersByTimeAsync(1000);

    expect(onCycleComplete).toHaveBeenCalledTimes(1);
    expect(onCycleComplete.mock.calls[0][0].escalated[0].stalledHours).toBe(24);

    stop();
  });

  it("reports cycle failures through onError", async () => {
    vi.spyOn(getDisputeStore(), "findStalled").mockRejectedValueOnce(
      new Error("store offline")
    );
    const onCycleComplete = vi.fn();
    const onError = vi.fn();

    const stop = startDisputeEscalationWorker({
      intervalMs: 1000,
      onCycleComplete,
      onError,
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(onCycleComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(onError.mock.calls[0][0].message).toBe("store offline");

    stop();
  });

  it("wraps non-Error cycle failures before calling onError", async () => {
    vi.spyOn(getDisputeStore(), "findStalled").mockRejectedValueOnce("boom");
    const onError = vi.fn();

    const stop = startDisputeEscalationWorker({ intervalMs: 1000, onError });
    await vi.advanceTimersByTimeAsync(1000);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(onError.mock.calls[0][0].message).toBe("boom");

    stop();
  });
});

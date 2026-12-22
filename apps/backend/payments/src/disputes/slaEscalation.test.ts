import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { escrowCoordinator } from "../escrowCoordinator/index.js";
import { listAuditLogForDispute, resetAuditLogStore } from "./auditLog.js";
import { getDisputeStore, resetDisputeStore } from "./disputeStore.js";
import { notifyDisputeParties } from "./notifications.js";
import {
  findAndEscalateBreachedDisputes,
  startSlaEscalationScheduler,
} from "./slaEscalation.js";
import type { DisputeStatus } from "./types.js";

vi.mock("../escrowCoordinator/index.js", async () => {
  const actual = await vi.importActual<typeof import("../escrowCoordinator/index.js")>(
    "../escrowCoordinator/index.js"
  );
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

const SCAN_INTERVAL_ENV = "DISPUTE_SLA_SCAN_INTERVAL_SECONDS";
let savedScanInterval: string | undefined;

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

async function seedDispute(overrides: {
  slaDeadline: string;
  status?: DisputeStatus;
  mediator?: string;
}) {
  const store = getDisputeStore();
  const dispute = await store.create({
    escrowId: "42",
    orderId: "order-1",
    initiatedBy: "GBUYER",
    reason: "x",
    slaDeadline: overrides.slaDeadline,
  });
  if (overrides.status || overrides.mediator) {
    return store.update(dispute.id, {
      status: overrides.status,
      mediator: overrides.mediator,
    });
  }
  return dispute;
}

describe("findAndEscalateBreachedDisputes", () => {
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

  it("escalates an open dispute whose SLA deadline has passed", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const dispute = await seedDispute({ slaDeadline: past });

    const result = await findAndEscalateBreachedDisputes(new Date());

    expect(result.scanned).toBe(1);
    expect(result.escalated).toHaveLength(1);
    expect(result.escalated[0].id).toBe(dispute.id);
  });

  it("does not escalate a dispute whose SLA deadline hasn't passed yet", async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    await seedDispute({ slaDeadline: future });

    const result = await findAndEscalateBreachedDisputes(new Date());

    expect(result.scanned).toBe(0);
  });

  it("treats a dispute as breached exactly at its SLA deadline", async () => {
    const now = new Date("2026-01-01T12:00:00.000Z");
    await seedDispute({ slaDeadline: now.toISOString() });

    const result = await findAndEscalateBreachedDisputes(now);

    expect(result.scanned).toBe(1);
    expect(result.escalated).toHaveLength(1);
  });

  it("does not treat a dispute as breached one millisecond before its SLA deadline", async () => {
    const now = new Date("2026-01-01T12:00:00.000Z");
    await seedDispute({ slaDeadline: new Date(now.getTime() + 1).toISOString() });

    const result = await findAndEscalateBreachedDisputes(now);

    expect(result.scanned).toBe(0);
    expect(result.escalated).toHaveLength(0);
  });

  it("does not escalate a dispute that already reached 'decided' or 'resolved'", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    await seedDispute({ slaDeadline: past, status: "decided" });
    await seedDispute({ slaDeadline: past, status: "resolved" });

    const result = await findAndEscalateBreachedDisputes(new Date());

    expect(result.scanned).toBe(0);
  });

  it.each<DisputeStatus>(["open", "evidence_collection", "negotiation", "merchant_responded"])(
    "escalates a breached dispute while it is in the '%s' state",
    async (status) => {
      const past = new Date(Date.now() - 1000).toISOString();
      await seedDispute({ slaDeadline: past, status });

      const result = await findAndEscalateBreachedDisputes(new Date());

      expect(result.scanned).toBe(1);
      expect(result.escalated).toHaveLength(1);
    }
  );

  it("is idempotent: a second scan does not re-escalate the same dispute", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    await seedDispute({ slaDeadline: past });

    const first = await findAndEscalateBreachedDisputes(new Date());
    const second = await findAndEscalateBreachedDisputes(new Date());

    expect(first.scanned).toBe(1);
    expect(second.scanned).toBe(0);
  });

  it("does not re-escalate a dispute that was already escalated before the scan", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const dispute = await seedDispute({ slaDeadline: past });
    await getDisputeStore().update(dispute.id, {
      escalatedAt: new Date(Date.now() - 500).toISOString(),
    });

    const result = await findAndEscalateBreachedDisputes(new Date());

    expect(result.scanned).toBe(0);
    expect(result.escalated).toHaveLength(0);
    expect(notifyDisputeParties).not.toHaveBeenCalled();
  });

  it("records an audit entry with the breach details", async () => {
    const now = new Date("2026-01-01T12:00:00.000Z");
    const dispute = await seedDispute({
      slaDeadline: new Date(now.getTime() - 1000).toISOString(),
      mediator: "mediator-1",
    });

    await findAndEscalateBreachedDisputes(now);

    const audit = await listAuditLogForDispute(dispute.id);
    const entry = audit.find((item) => item.eventType === "dispute_sla_breached");
    expect(entry).toBeDefined();
    expect(entry?.details).toMatchObject({
      slaDeadline: dispute.slaDeadline,
      escalatedAt: now.toISOString(),
      mediator: "mediator-1",
    });
  });

  it("notifies the parties once the escrow order is resolved", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const dispute = await seedDispute({ slaDeadline: past });

    const result = await findAndEscalateBreachedDisputes(new Date());

    expect(notifyDisputeParties).toHaveBeenCalledTimes(1);
    expect(notifyDisputeParties).toHaveBeenCalledWith(
      "dispute_sla_breached",
      "order-1",
      result.escalated[0],
      { slaDeadline: dispute.slaDeadline }
    );
  });

  it("still escalates but skips notification when the escrow order cannot be resolved", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    await seedDispute({ slaDeadline: past });
    vi.mocked(escrowCoordinator.getRemainingBalance).mockRejectedValueOnce(
      new Error("escrow unavailable")
    );

    const result = await findAndEscalateBreachedDisputes(new Date());

    expect(result.escalated).toHaveLength(1);
    expect(notifyDisputeParties).not.toHaveBeenCalled();
  });

  it("continues escalating the rest of the batch when one dispute fails", async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const store = getDisputeStore();
    const first = await seedDispute({ slaDeadline: past });
    const second = await seedDispute({ slaDeadline: past });

    const originalUpdate = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation(async (id, update) => {
      if (id === first.id) throw new Error("db unavailable");
      return originalUpdate(id, update);
    });

    const result = await findAndEscalateBreachedDisputes(new Date());

    expect(result.scanned).toBe(2);
    expect(result.escalated.map((dispute) => dispute.id)).toEqual([second.id]);
  });
});

describe("startSlaEscalationScheduler", () => {
  beforeEach(() => {
    resetDisputeStore();
    resetAuditLogStore();
    vi.clearAllMocks();
    mockEscrowRemainingBalance();
    savedScanInterval = process.env[SCAN_INTERVAL_ENV];
    delete process.env[SCAN_INTERVAL_ENV];
  });

  afterEach(() => {
    if (savedScanInterval === undefined) delete process.env[SCAN_INTERVAL_ENV];
    else process.env[SCAN_INTERVAL_ENV] = savedScanInterval;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("scans on the configured interval and stops cleanly", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    process.env[SCAN_INTERVAL_ENV] = "60";

    const findBreached = vi.spyOn(getDisputeStore(), "findBreached");
    const stop = startSlaEscalationScheduler();

    expect(findBreached).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(findBreached).toHaveBeenCalledTimes(1);

    stop();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(findBreached).toHaveBeenCalledTimes(1);
  });

  it("defaults to a one-hour interval", async () => {
    vi.useFakeTimers();

    const findBreached = vi.spyOn(getDisputeStore(), "findBreached");
    const stop = startSlaEscalationScheduler();

    await vi.advanceTimersByTimeAsync(3_599_999);
    expect(findBreached).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(findBreached).toHaveBeenCalledTimes(1);

    stop();
  });

  it("escalates a breached dispute only once across scheduled scans", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    process.env[SCAN_INTERVAL_ENV] = "60";
    await seedDispute({ slaDeadline: new Date(Date.now() - 1000).toISOString() });

    const stop = startSlaEscalationScheduler();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(notifyDisputeParties).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(notifyDisputeParties).toHaveBeenCalledTimes(1);

    stop();
  });

  it("is safe to stop more than once", () => {
    vi.useFakeTimers();

    const stop = startSlaEscalationScheduler();
    stop();

    expect(() => stop()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });
});

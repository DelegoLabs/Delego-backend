/**
 * Unit tests for subscription billing execution and dunning (Issue #981).
 *
 * Covers the escrow-backed charge path in `billing.ts` (fund + release,
 * per-period idempotency, charge retries across failures), the
 * grace-period ("past_due") retry behaviour driven through the scheduler,
 * mid-cycle cancellation, and the subscription lifecycle event emission in
 * `notifications.ts`.
 *
 * Proration note: there is no separate proration engine — the charge amount
 * for a period is resolved by the caller (see `service.ts`
 * `resolveChargeAmount`) and handed to `chargeSubscriptionPeriod`, which
 * must bill exactly that amount. The "prorated amount" cases below pin
 * that contract.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishPaymentEvent } from "../../events/index.js";
import {
  extractEscrowIdFromTx,
  submitContractInvocation,
} from "../escrowCoordinator/contractClient.js";
import { runBillingCycle } from "./billingScheduler.js";
import { chargeSubscriptionPeriod } from "./billing.js";
import { getChargeStore, resetChargeStore, type SubscriptionCharge } from "./chargeStore.js";
import { emitSubscriptionEvent, subscriptionEvent } from "./notifications.js";
import { resetPlanStore } from "./planStore.js";
import {
  cancelSubscription,
  createSubscription,
  createSubscriptionPlan,
  renewSubscription,
} from "./service.js";
import { getSubscriptionStore, resetSubscriptionStore } from "./subscriptionStore.js";
import {
  SubscriptionNotActiveError,
  UnsupportedPaymentMethodError,
  type Subscription,
  type SubscriptionPlan,
} from "./types.js";

vi.mock("../escrowCoordinator/contractClient.js", async () => {
  const actual = await vi.importActual<typeof import("../escrowCoordinator/contractClient.js")>(
    "../escrowCoordinator/contractClient.js"
  );
  return { ...actual, submitContractInvocation: vi.fn(), extractEscrowIdFromTx: vi.fn() };
});

vi.mock("../../events/index.js", () => ({
  publishPaymentEvent: vi.fn().mockResolvedValue(undefined),
}));

const CONTRACT_ID = "CCONTRACTID000000000000000000000000000000000000000000000000";
const FALLBACK_CONTRACT_ID = "CFALLBACK0000000000000000000000000000000000000000000000";
const BUYER = "GBUYER00000000000000000000000000000000000000000000000000";
const SELLER = "GSELLER0000000000000000000000000000000000000000000000000";
const CURRENCY = "CTOKEN00000000000000000000000000000000000000000000000000";

const PERIOD_START = "2026-01-01T00:00:00.000Z";
const PERIOD_END = "2026-02-01T00:00:00.000Z";

function makePlan(overrides: Partial<SubscriptionPlan> = {}): SubscriptionPlan {
  return {
    id: "plan-1",
    merchantId: SELLER,
    name: "Pro",
    description: "",
    amount: "1000",
    currency: CURRENCY,
    interval: "month",
    intervalCount: 1,
    usageBased: false,
    metadata: {},
    active: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeSubscription(overrides: Partial<Subscription> = {}): Subscription {
  return {
    id: "sub-1",
    planId: "plan-1",
    buyerAddress: BUYER,
    sellerAddress: SELLER,
    status: "active",
    currentPeriodStart: PERIOD_START,
    currentPeriodEnd: PERIOD_END,
    cancelAtPeriodEnd: false,
    paymentMethod: { type: "escrow", escrowContractId: CONTRACT_ID },
    metadata: {},
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function mockSuccessfulCharge(escrowId = "7") {
  vi.mocked(submitContractInvocation).mockResolvedValue({ hash: "tx-hash", ledger: 1, success: true });
  vi.mocked(extractEscrowIdFromTx).mockResolvedValue(escrowId);
}

function mockFailedCharge() {
  vi.mocked(submitContractInvocation).mockResolvedValue({ hash: "tx-fail", ledger: 0, success: false });
}

async function readChargeRow(
  subscriptionId: string,
  periodStart: string,
  periodEnd: string,
  amount: string
): Promise<SubscriptionCharge> {
  // getOrCreate is idempotent per (subscriptionId, periodStart): for an
  // existing period it returns the stored row, which is how the test
  // inspects attempt counts and statuses without poking store internals.
  return getChargeStore().getOrCreate({ subscriptionId, periodStart, periodEnd, amount });
}

describe("subscription billing (billing.ts)", () => {
  beforeEach(() => {
    process.env.ESCROW_CONTRACT_ID = FALLBACK_CONTRACT_ID;
    resetChargeStore();
    vi.mocked(submitContractInvocation).mockReset();
    vi.mocked(extractEscrowIdFromTx).mockReset();
    vi.mocked(publishPaymentEvent).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.ESCROW_CONTRACT_ID;
  });

  describe("successful charge", () => {
    it("funds the escrow from the buyer and releases it to the seller, recording both tx hashes", async () => {
      mockSuccessfulCharge("42");

      const charge = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(charge.status).toBe("succeeded");
      expect(charge.failureReason).toBeUndefined();
      expect(charge.escrowId).toBe("42");
      expect(charge.fundTxHash).toBe("tx-hash");
      expect(charge.releaseTxHash).toBe("tx-hash");
      expect(charge.attemptCount).toBe(1);

      expect(submitContractInvocation).toHaveBeenCalledTimes(2);
      expect(submitContractInvocation).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          sourceAddress: BUYER,
          contractId: CONTRACT_ID,
          method: "deposit",
          amountStroops: "1000",
        })
      );
      expect(submitContractInvocation).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          sourceAddress: SELLER,
          contractId: CONTRACT_ID,
          method: "release",
        })
      );
    });

    it("bills exactly the per-period amount it is given, including a prorated partial-period amount", async () => {
      mockSuccessfulCharge();

      const charge = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "250" // prorated amount for a partial period
      );

      expect(charge.status).toBe("succeeded");
      expect(submitContractInvocation).toHaveBeenCalledWith(
        expect.objectContaining({ method: "deposit", amountStroops: "250" })
      );
      expect(await readChargeRow("sub-1", PERIOD_START, PERIOD_END, "250")).toMatchObject({
        status: "succeeded",
        amount: "250",
      });
    });

    it("uses the subscription's escrow contract when set, falling back to the configured contract otherwise", async () => {
      mockSuccessfulCharge();

      await chargeSubscriptionPeriod(
        makeSubscription({ paymentMethod: { type: "escrow" } }),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(submitContractInvocation).toHaveBeenCalledWith(
        expect.objectContaining({ method: "deposit", contractId: FALLBACK_CONTRACT_ID })
      );
    });

    it("is idempotent per period: a succeeded charge is returned without touching the chain again", async () => {
      mockSuccessfulCharge();

      const first = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );
      const callsAfterFirst = vi.mocked(submitContractInvocation).mock.calls.length;

      const second = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(second.status).toBe("succeeded");
      expect(second.id).toBe(first.id);
      expect(second.attemptCount).toBe(first.attemptCount);
      expect(vi.mocked(submitContractInvocation).mock.calls.length).toBe(callsAfterFirst);
    });
  });

  describe("charge failures and retries", () => {
    it("marks the charge failed without attempting a release when the fund transaction fails on-chain", async () => {
      mockFailedCharge();

      const charge = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(charge.status).toBe("failed");
      expect(charge.failureReason).toBe("Fund transaction failed on-chain");
      expect(submitContractInvocation).toHaveBeenCalledTimes(1);
      expect(submitContractInvocation).toHaveBeenCalledWith(
        expect.objectContaining({ method: "deposit" })
      );
    });

    it("marks the charge failed but keeps the funding evidence when the release transaction fails", async () => {
      vi.mocked(submitContractInvocation)
        .mockResolvedValueOnce({ hash: "fund-hash", ledger: 1, success: true })
        .mockResolvedValueOnce({ hash: "release-fail", ledger: 0, success: false });
      vi.mocked(extractEscrowIdFromTx).mockResolvedValue("9");

      const charge = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(charge.status).toBe("failed");
      expect(charge.failureReason).toBe("Release transaction failed on-chain after funding succeeded");
      expect(charge.escrowId).toBe("9");
      expect(charge.fundTxHash).toBe("fund-hash");
    });

    it("catches a thrown submission error and records it as the failure reason", async () => {
      vi.mocked(submitContractInvocation).mockRejectedValue(new Error("wallet queue unavailable"));

      const charge = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(charge.status).toBe("failed");
      expect(charge.failureReason).toBe("wallet queue unavailable");
    });

    it("fails the charge when the escrow id returned for the funding transaction is malformed", async () => {
      vi.mocked(submitContractInvocation).mockResolvedValue({ hash: "tx-hash", ledger: 1, success: true });
      vi.mocked(extractEscrowIdFromTx).mockResolvedValue("not-an-escrow-id");

      const charge = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(charge.status).toBe("failed");
      expect(charge.failureReason).toContain("Invalid escrow ID");
      // The release step must never run against an unusable escrow id.
      expect(submitContractInvocation).toHaveBeenCalledTimes(1);
    });

    it("retries the same period's charge row after a failure instead of duplicating it", async () => {
      mockFailedCharge();
      await chargeSubscriptionPeriod(makeSubscription(), makePlan(), PERIOD_START, PERIOD_END, "1000");

      // Next scheduler pass: the transport recovers and the retry succeeds.
      mockSuccessfulCharge();
      const retried = await chargeSubscriptionPeriod(
        makeSubscription(),
        makePlan(),
        PERIOD_START,
        PERIOD_END,
        "1000"
      );

      expect(retried.status).toBe("succeeded");
      expect(retried.attemptCount).toBe(2);

      const row = await readChargeRow("sub-1", PERIOD_START, PERIOD_END, "1000");
      expect(row.id).toBe(retried.id);
      expect(row.attemptCount).toBe(2);
      expect(row.status).toBe("succeeded");
    });

    it("rejects unsupported payment methods without counting a charge attempt", async () => {
      mockSuccessfulCharge();

      await expect(
        chargeSubscriptionPeriod(
          makeSubscription({ paymentMethod: { type: "wallet" } }),
          makePlan(),
          PERIOD_START,
          PERIOD_END,
          "1000"
        )
      ).rejects.toThrow(UnsupportedPaymentMethodError);

      expect(submitContractInvocation).not.toHaveBeenCalled();
      const row = await readChargeRow("sub-1", PERIOD_START, PERIOD_END, "1000");
      expect(row.attemptCount).toBe(0);
      expect(row.status).toBe("pending");
    });
  });
});

describe("grace-period dunning and cancellation (billing.ts via service/scheduler)", () => {
  beforeEach(() => {
    process.env.ESCROW_CONTRACT_ID = CONTRACT_ID;
    resetPlanStore();
    resetSubscriptionStore();
    resetChargeStore();
    vi.mocked(submitContractInvocation).mockReset();
    vi.mocked(extractEscrowIdFromTx).mockReset();
    vi.mocked(publishPaymentEvent).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.ESCROW_CONTRACT_ID;
  });

  async function createWeeklySubscription() {
    const plan = await createSubscriptionPlan({
      merchantId: SELLER,
      name: "Weekly",
      amount: "100",
      currency: CURRENCY,
      interval: "week",
    });
    return createSubscription({
      planId: plan.id,
      buyerAddress: BUYER,
      sellerAddress: SELLER,
      paymentMethod: { type: "escrow", escrowContractId: CONTRACT_ID },
    });
  }

  const eightDaysOut = () => new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);

  it("keeps a failed subscription billable as 'past_due' (grace period) and retries the charge on the next cycle", async () => {
    mockFailedCharge();
    const sub = await createWeeklySubscription();
    expect(sub.status).toBe("past_due");

    // Dunning: the failed charge emitted a payment_failed notice keyed to
    // the subscription.
    expect(publishPaymentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "payment_failed", orderId: sub.id })
    );

    vi.mocked(publishPaymentEvent).mockClear();

    // Grace period retry — the scheduler still picks up past_due subs and
    // attempts the charge again once the transport recovers.
    mockSuccessfulCharge();
    const result = await runBillingCycle(eightDaysOut());

    expect(result.failed.map((s) => s.id)).not.toContain(sub.id);
    const recovered = await getSubscriptionStore().findById(sub.id);
    expect(recovered?.status).toBe("active");
    expect(submitContractInvocation).toHaveBeenCalledWith(
      expect.objectContaining({ method: "deposit", amountStroops: "100" })
    );
    expect(publishPaymentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "renewed", orderId: sub.id })
    );
  });

  it("stays in the grace period without advancing the period while retries keep failing, re-issuing dunning notices", async () => {
    mockFailedCharge();
    const sub = await createWeeklySubscription();
    const periodEndBeforeRetry = sub.currentPeriodEnd;

    const firstPass = await runBillingCycle(eightDaysOut());
    expect(firstPass.failed.map((s) => s.id)).toContain(sub.id);

    const secondPass = await runBillingCycle(eightDaysOut());
    expect(secondPass.failed.map((s) => s.id)).toContain(sub.id);

    const stillPastDue = await getSubscriptionStore().findById(sub.id);
    expect(stillPastDue?.status).toBe("past_due");
    // No charge ever succeeded, so the period must not have advanced.
    expect(stillPastDue?.currentPeriodEnd).toBe(periodEndBeforeRetry);

    const dunningNotices = vi.mocked(publishPaymentEvent).mock.calls.filter(
      ([event]) => event.type === "payment_failed" && event.orderId === sub.id
    );
    expect(dunningNotices.length).toBeGreaterThanOrEqual(2);
  });

  it("cancels mid-cycle without a refund-triggering or renewal charge, and stops billing the subscription afterwards", async () => {
    mockSuccessfulCharge();
    const sub = await createWeeklySubscription();
    const periodStart = sub.currentPeriodStart;
    const periodEnd = sub.currentPeriodEnd;
    vi.mocked(submitContractInvocation).mockClear();

    const cancelled = await cancelSubscription(sub.id);

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.currentPeriodStart).toBe(periodStart);
    expect(cancelled.currentPeriodEnd).toBe(periodEnd);
    // Cancelling mid-cycle only emits the lifecycle event — no extra
    // on-chain charge or release runs at cancellation time.
    expect(submitContractInvocation).not.toHaveBeenCalled();
    expect(publishPaymentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "cancelled",
        orderId: sub.id,
        payload: expect.objectContaining({ immediate: true }),
      })
    );

    // The cancelled subscription is excluded from renewal entirely.
    await expect(renewSubscription(sub.id, { force: true })).rejects.toThrow(
      SubscriptionNotActiveError
    );

    const result = await runBillingCycle(eightDaysOut());
    expect(result.renewed.map((s) => s.id)).not.toContain(sub.id);
    expect(result.failed.map((s) => s.id)).not.toContain(sub.id);
    expect(result.cancelled.map((s) => s.id)).not.toContain(sub.id);

    const finalState = await getSubscriptionStore().findById(sub.id);
    expect(finalState?.status).toBe("cancelled");
  });
});

describe("subscription lifecycle notifications (notifications.ts)", () => {
  beforeEach(() => {
    vi.mocked(publishPaymentEvent).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds a typed lifecycle event with an ISO timestamp for a subscription", () => {
    const event = subscriptionEvent("sub-9", "payment_failed", { reason: "insufficient funds" });

    expect(event.subscriptionId).toBe("sub-9");
    expect(event.type).toBe("payment_failed");
    expect(event.data).toEqual({ reason: "insufficient funds" });
    expect(new Date(event.timestamp).toISOString()).toBe(event.timestamp);
  });

  it("publishes the event onto the shared payments stream keyed by the subscription id", async () => {
    const event = subscriptionEvent("sub-9", "renewed", { periodStart: PERIOD_START });

    await emitSubscriptionEvent(event);

    expect(publishPaymentEvent).toHaveBeenCalledTimes(1);
    expect(publishPaymentEvent).toHaveBeenCalledWith({
      type: "renewed",
      orderId: "sub-9",
      payload: { periodStart: PERIOD_START },
      occurredAt: event.timestamp,
    });
  });

  it("swallows transport failures so a dunning notice never blocks the billing flow", async () => {
    vi.mocked(publishPaymentEvent).mockRejectedValueOnce(new Error("redis down"));

    const event = subscriptionEvent("sub-9", "payment_failed", { attempt: 2 });

    await expect(emitSubscriptionEvent(event)).resolves.toBeUndefined();
    expect(publishPaymentEvent).toHaveBeenCalledTimes(1);
  });
});

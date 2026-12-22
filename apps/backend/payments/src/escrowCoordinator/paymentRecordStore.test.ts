import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import {
  ALLOWED_STATUS_TRANSITIONS,
  InvalidStatusTransitionError,
  PaymentRecordConcurrencyError,
  _resetPoolForTesting,
  _setPoolForTesting,
  assertStatusTransition,
  canTransitionStatus,
  createPaymentRecord,
  findPaymentRecordByEscrowId,
  findPaymentRecordByOrderId,
  incrementPaymentRecordAmounts,
  updatePaymentRecord,
  updatePaymentTaxBreakdown,
} from "./paymentRecordStore.js";

const query = vi.fn();

/** SQL (whitespace collapsed) and parameters of the nth query. */
function call(index = 0): { sql: string; params: unknown[] } {
  const [sql, params] = query.mock.calls[index] as [string, unknown[]];
  return { sql: sql.replace(/\s+/g, " ").trim(), params };
}

/** A complete payment_records row, as `mapRow` expects it from pg. */
function makeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "rec-1",
    order_id: "order-1",
    escrow_id: "esc-1",
    escrow_contract_id: "CCONTRACT",
    buyer_address: "GBUYER",
    seller_address: "GSELLER",
    token_contract_id: "CTOKEN",
    amount_stroops: "1000",
    status: "pending",
    fund_tx_hash: null,
    release_tx_hash: null,
    refund_tx_hash: null,
    dispute_tx_hash: null,
    released_amount_stroops: "0",
    refunded_amount_stroops: "0",
    failure_reason: null,
    subtotal_stroops: "1000",
    tax_amount_stroops: "0",
    tax_rate_basis_points: 0,
    tax_jurisdiction: null,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-02T00:00:00Z"),
    ...overrides,
  };
}

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue({ rows: [], rowCount: 0 });
  _setPoolForTesting({ query } as unknown as Pool);
});

afterEach(() => {
  _resetPoolForTesting();
});

// ---------------------------------------------------------------------------
// updatePaymentRecord
// ---------------------------------------------------------------------------

describe("updatePaymentRecord", () => {
  it("builds a fully parameterized UPDATE for every supplied field", async () => {
    query.mockResolvedValueOnce({
      rows: [makeRow({ status: "funded", escrow_id: "esc-9", fund_tx_hash: "tx-1" })],
      rowCount: 1,
    });

    const result = await updatePaymentRecord("rec-1", {
      escrowId: "esc-9",
      status: "funded",
      fundTxHash: "tx-1",
      failureReason: null,
    });

    const { sql, params } = call();
    expect(sql).toContain(
      "UPDATE payment_records SET escrow_id = $2, status = $3, fund_tx_hash = $4, failure_reason = $5, updated_at = NOW() WHERE id = $1 RETURNING *"
    );
    expect(params).toEqual(["rec-1", "esc-9", "funded", "tx-1", null]);
    expect(result.status).toBe("funded");
    expect(result.escrowId).toBe("esc-9");
  });

  it("never interpolates caller values into the SQL text", async () => {
    const malicious = "x'; DROP TABLE payment_records; --";
    query.mockResolvedValueOnce({ rows: [makeRow()], rowCount: 1 });

    await updatePaymentRecord("rec-1", { failureReason: malicious });

    const { sql, params } = call();
    expect(sql).not.toContain(malicious);
    expect(sql).toContain("failure_reason = $2");
    expect(params).toEqual(["rec-1", malicious]);
  });

  it("reads instead of issuing an empty UPDATE when nothing is supplied", async () => {
    query.mockResolvedValueOnce({ rows: [makeRow({ status: "released" })], rowCount: 1 });

    const result = await updatePaymentRecord("rec-1", {});

    expect(call().sql).toBe("SELECT * FROM payment_records WHERE id = $1");
    expect(call().params).toEqual(["rec-1"]);
    expect(result.status).toBe("released");
  });

  it("throws when the no-op read finds no record", async () => {
    await expect(updatePaymentRecord("missing", {})).rejects.toThrow(
      "Payment record not found: missing"
    );
  });

  it("appends an optimistic status guard and its parameter", async () => {
    query.mockResolvedValueOnce({ rows: [makeRow({ status: "funded" })], rowCount: 1 });

    await updatePaymentRecord("rec-1", {
      status: "funded",
      fundTxHash: "tx-1",
      expectedStatus: "pending",
    });

    const { sql, params } = call();
    expect(sql).toContain("WHERE id = $1 AND status = $4");
    expect(params).toEqual(["rec-1", "funded", "tx-1", "pending"]);
  });

  it("throws PaymentRecordConcurrencyError when the guarded UPDATE matches no row", async () => {
    await expect(
      updatePaymentRecord("rec-1", { status: "funded", expectedStatus: "pending" })
    ).rejects.toBeInstanceOf(PaymentRecordConcurrencyError);
  });

  it("guards the no-op read as well", async () => {
    await expect(
      updatePaymentRecord("rec-1", { expectedStatus: "pending" })
    ).rejects.toBeInstanceOf(PaymentRecordConcurrencyError);

    expect(call().sql).toBe("SELECT * FROM payment_records WHERE id = $1 AND status = $2");
    expect(call().params).toEqual(["rec-1", "pending"]);
  });

  it("rejects an illegal status transition before touching the database", async () => {
    await expect(
      updatePaymentRecord("rec-1", { status: "released", expectedStatus: "pending" })
    ).rejects.toBeInstanceOf(InvalidStatusTransitionError);

    expect(query).not.toHaveBeenCalled();
  });

  it("allows an idempotent re-apply of the expected status", async () => {
    query.mockResolvedValueOnce({ rows: [makeRow({ status: "funded" })], rowCount: 1 });

    await updatePaymentRecord("rec-1", { status: "funded", expectedStatus: "funded" });

    expect(call().sql).toContain("status = $2");
    expect(call().params).toEqual(["rec-1", "funded", "funded"]);
  });

  it("throws when an unguarded UPDATE matches no row", async () => {
    await expect(updatePaymentRecord("missing", { status: "funded" })).rejects.toThrow(
      "Payment record not found: missing"
    );
  });

  it("propagates database failures", async () => {
    query.mockRejectedValueOnce(new Error("connection refused"));

    await expect(updatePaymentRecord("rec-1", { status: "funded" })).rejects.toThrow(
      "connection refused"
    );
  });
});

// ---------------------------------------------------------------------------
// Status transition guards
// ---------------------------------------------------------------------------

describe("status transition guards", () => {
  it("defines transitions for every status and only references known statuses", () => {
    const statuses = Object.keys(ALLOWED_STATUS_TRANSITIONS).sort();
    expect(statuses).toEqual([
      "disputed",
      "failed",
      "funded",
      "pending",
      "refunded",
      "released",
    ]);

    for (const targets of Object.values(ALLOWED_STATUS_TRANSITIONS)) {
      for (const target of targets) {
        expect(statuses).toContain(target);
      }
    }
  });

  it.each([
    ["pending", "funded"],
    ["pending", "failed"],
    ["funded", "released"],
    ["funded", "refunded"],
    ["funded", "disputed"],
    ["disputed", "released"],
    ["disputed", "refunded"],
    ["failed", "funded"],
  ] as const)("allows %s -> %s", (from, to) => {
    expect(canTransitionStatus(from, to)).toBe(true);
    expect(() => assertStatusTransition(from, to)).not.toThrow();
  });

  it.each([
    ["pending", "released"],
    ["pending", "refunded"],
    ["funded", "pending"],
    ["released", "refunded"],
    ["refunded", "released"],
    ["released", "failed"],
  ] as const)("rejects %s -> %s", (from, to) => {
    expect(canTransitionStatus(from, to)).toBe(false);
    expect(() => assertStatusTransition(from, to)).toThrow(InvalidStatusTransitionError);
    expect(() => assertStatusTransition(from, to)).toThrow(
      `Invalid payment record status transition: ${from} -> ${to}`
    );
  });

  it("treats re-applying the same status as a no-op", () => {
    expect(canTransitionStatus("released", "released")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// createPaymentRecord
// ---------------------------------------------------------------------------

describe("createPaymentRecord", () => {
  const input = {
    orderId: "order-1",
    escrowContractId: "CCONTRACT",
    buyerAddress: "GBUYER",
    sellerAddress: "GSELLER",
    tokenContractId: "CTOKEN",
    amountStroops: "1000",
  };

  it("parameterizes the INSERT and defaults the tax breakdown", async () => {
    query.mockResolvedValueOnce({ rows: [makeRow()], rowCount: 1 });

    await createPaymentRecord(input);

    const { sql, params } = call();
    expect(sql).toContain("INSERT INTO payment_records");
    expect(sql).toContain(
      "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')"
    );
    expect(params).toEqual([
      "order-1",
      "CCONTRACT",
      "GBUYER",
      "GSELLER",
      "CTOKEN",
      "1000",
      "1000",
      "0",
      0,
      null,
    ]);
  });

  it("passes an explicit tax breakdown through as parameters", async () => {
    query.mockResolvedValueOnce({ rows: [makeRow()], rowCount: 1 });

    await createPaymentRecord({
      ...input,
      subtotalStroops: "900",
      taxAmountStroops: "100",
      taxRateBasisPoints: 1111,
      taxJurisdiction: "US-CA",
    });

    expect(call().params.slice(6)).toEqual(["900", "100", 1111, "US-CA"]);
  });

  it("rejects an invalid tax breakdown before querying", async () => {
    await expect(
      createPaymentRecord({ ...input, subtotalStroops: "100", taxAmountStroops: "200" })
    ).rejects.toThrow("taxAmountStroops must not exceed subtotalStroops");
    await expect(createPaymentRecord({ ...input, taxRateBasisPoints: -1 })).rejects.toThrow(
      "taxRateBasisPoints must be a non-negative integer"
    );
    await expect(
      createPaymentRecord({ ...input, taxAmountStroops: "not-a-number" })
    ).rejects.toThrow("Invalid tax breakdown values");

    expect(query).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// updatePaymentTaxBreakdown
// ---------------------------------------------------------------------------

describe("updatePaymentTaxBreakdown", () => {
  it("parameterizes the tax UPDATE", async () => {
    query.mockResolvedValueOnce({
      rows: [makeRow({ tax_jurisdiction: "US-CA" })],
      rowCount: 1,
    });

    const result = await updatePaymentTaxBreakdown("rec-1", {
      subtotalStroops: "900",
      taxAmountStroops: "100",
      taxRateBasisPoints: 1111,
      taxJurisdiction: "US-CA",
    });

    const { sql, params } = call();
    expect(sql).toContain(
      "SET subtotal_stroops = $2, tax_amount_stroops = $3, tax_rate_basis_points = $4, tax_jurisdiction = $5, updated_at = NOW()"
    );
    expect(sql).toContain("WHERE id = $1");
    expect(params).toEqual(["rec-1", "900", "100", 1111, "US-CA"]);
    expect(result.taxJurisdiction).toBe("US-CA");
  });

  it("validates the breakdown before querying", async () => {
    await expect(
      updatePaymentTaxBreakdown("rec-1", {
        subtotalStroops: "-1",
        taxAmountStroops: "0",
        taxRateBasisPoints: 0,
      })
    ).rejects.toThrow("subtotalStroops must be non-negative");

    await expect(
      updatePaymentTaxBreakdown("rec-1", {
        subtotalStroops: "10",
        taxAmountStroops: "20",
        taxRateBasisPoints: 0,
      })
    ).rejects.toThrow("taxAmountStroops must not exceed subtotalStroops");

    await expect(
      updatePaymentTaxBreakdown("rec-1", {
        subtotalStroops: "10",
        taxAmountStroops: "1",
        taxRateBasisPoints: 1.5,
      })
    ).rejects.toThrow("taxRateBasisPoints must be a non-negative integer");

    expect(query).not.toHaveBeenCalled();
  });

  it("throws when the record does not exist", async () => {
    await expect(
      updatePaymentTaxBreakdown("missing", {
        subtotalStroops: "10",
        taxAmountStroops: "1",
        taxRateBasisPoints: 100,
      })
    ).rejects.toThrow("Payment record not found: missing");
  });
});

// ---------------------------------------------------------------------------
// incrementPaymentRecordAmounts
// ---------------------------------------------------------------------------

describe("incrementPaymentRecordAmounts", () => {
  it("builds atomic increments with parameterized deltas", async () => {
    query.mockResolvedValueOnce({
      rows: [makeRow({ released_amount_stroops: "150", refunded_amount_stroops: "50" })],
      rowCount: 1,
    });

    await incrementPaymentRecordAmounts("rec-1", {
      releasedDelta: "150",
      refundedDelta: "50",
      status: "released",
    });

    const { sql, params } = call();
    expect(sql).toContain("released_amount_stroops = released_amount_stroops + $2::bigint");
    expect(sql).toContain("refunded_amount_stroops = refunded_amount_stroops + $3::bigint");
    expect(sql).toContain("status = $4");
    expect(params).toEqual(["rec-1", "150", "50", "released"]);
  });

  it("reads instead of writing when no delta is supplied", async () => {
    query.mockResolvedValueOnce({ rows: [makeRow()], rowCount: 1 });

    await incrementPaymentRecordAmounts("rec-1", {});

    expect(call().sql).toBe("SELECT * FROM payment_records WHERE id = $1");
    expect(call().params).toEqual(["rec-1"]);
  });

  it("throws when the record does not exist", async () => {
    await expect(incrementPaymentRecordAmounts("missing", {})).rejects.toThrow(
      "Payment record not found: missing"
    );
  });
});

// ---------------------------------------------------------------------------
// Finders & row mapping
// ---------------------------------------------------------------------------

describe("finders", () => {
  it("parameterizes lookups and maps rows", async () => {
    query
      .mockResolvedValueOnce({ rows: [makeRow()], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });

    const byOrder = await findPaymentRecordByOrderId("order-1");
    const byEscrow = await findPaymentRecordByEscrowId("esc-1");

    expect(call(0).sql).toContain("WHERE order_id = $1");
    expect(call(0).params).toEqual(["order-1"]);
    expect(call(1).sql).toContain("WHERE escrow_id = $1");
    expect(call(1).params).toEqual(["esc-1"]);
    expect(byOrder?.orderId).toBe("order-1");
    expect(byEscrow).toBeNull();
  });

  it("propagates lookup failures", async () => {
    query.mockRejectedValueOnce(new Error("pool exhausted"));

    await expect(findPaymentRecordByEscrowId("esc-1")).rejects.toThrow("pool exhausted");
  });
});

describe("row mapping", () => {
  it("falls back to safe defaults for pre-migration rows", async () => {
    query.mockResolvedValueOnce({
      rows: [
        makeRow({
          released_amount_stroops: null,
          refunded_amount_stroops: null,
          subtotal_stroops: null,
          tax_amount_stroops: null,
          tax_rate_basis_points: null,
          tax_jurisdiction: null,
        }),
      ],
      rowCount: 1,
    });

    const record = await findPaymentRecordByOrderId("order-1");

    expect(record).toMatchObject({
      subtotalStroops: "1000",
      taxAmountStroops: "0",
      taxRateBasisPoints: 0,
      taxJurisdiction: null,
      releasedAmountStroops: "0",
      refundedAmountStroops: "0",
    });
  });
});

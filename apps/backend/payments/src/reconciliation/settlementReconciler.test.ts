
import { describe, it, expect, beforeEach, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    query: vi.fn(),
    tracedFetch: vi.fn(),
    logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

vi.mock("@delegolabs/utils", () => ({
    createLogger: () => mocks.logger,
    tracedFetch: mocks.tracedFetch,
}));

vi.mock("pg", () => ({
    Pool: vi.fn(() => ({
        query: mocks.query,
    })),
}));

import { reconcileSettlements } from "./settlementReconciler";

describe("settlementReconciler", () => {
    beforeEach(() => {
        vi.clearAllMocks();

        mocks.tracedFetch.mockResolvedValue({
            ok: true,
            json: async () => ({
                data: { status: "funded" },
            }),
        });
    });

    it("should handle exact matching settlement statuses", async () => {
        mocks.query.mockResolvedValueOnce({
            rows: [
                {
                    id: "payment-1",
                    order_id: "order-1",
                    escrow_id: "escrow-1",
                    status: "funded",
                },
            ],
        });

        const result = await reconcileSettlements();

        expect(result.totalPayments).toBe(1);
        expect(result.discrepancies).toHaveLength(0);
        expect(result.resolved).toBe(0);
        expect(result.failed).toBe(0);
    });

    it("should detect and resolve mismatched settlement statuses", async () => {
        mocks.tracedFetch.mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                data: { status: "released" },
            }),
        });

        mocks.query
            .mockResolvedValueOnce({
                rows: [{
                    id: "payment-1",
                    order_id: "order-1",
                    escrow_id: "escrow-1",
                    status: "pending",
                }],
            })
            .mockResolvedValueOnce({ rowCount: 1 })
            .mockResolvedValueOnce({
                rows: [{ status: "pending", updated_at: new Date() }],
            })
            .mockResolvedValueOnce({ rowCount: 1 })
            .mockResolvedValueOnce({ rowCount: 1 });

        const result = await reconcileSettlements();

        expect(result.discrepancies).toHaveLength(1);
        expect(result.discrepancies[0].discrepancyType)
            .toBe("status_mismatch");
        expect(result.resolved).toBe(1);
        expect(result.failed).toBe(0);
    });

    it("should skip missing on-chain escrow transactions", async () => {
        mocks.tracedFetch.mockResolvedValueOnce({
            ok: false,
            status: 404,
        });

        mocks.query.mockResolvedValueOnce({
            rows: [{
                id: "payment-2",
                order_id: "order-2",
                escrow_id: "missing-escrow",
                status: "pending",
            }],
        });

        const result = await reconcileSettlements();

        expect(result.totalPayments).toBe(1);
        expect(result.discrepancies).toHaveLength(0);
        expect(result.resolved).toBe(0);
    });

    it("should handle failed upstream RPC requests gracefully", async () => {
        mocks.tracedFetch.mockRejectedValueOnce(
            new Error("Upstream RPC unavailable")
        );

        mocks.query.mockResolvedValueOnce({
            rows: [{
                id: "payment-3",
                order_id: "order-3",
                escrow_id: "escrow-3",
                status: "pending",
            }],
        });

        const result = await reconcileSettlements();

        expect(result.totalPayments).toBe(1);
        expect(result.discrepancies).toHaveLength(0);
        expect(result.failed).toBe(0);
        expect(mocks.logger.error).toHaveBeenCalled();
    });

    it("should return empty results when no payments exist", async () => {
        mocks.query.mockResolvedValueOnce({ rows: [] });

        const result = await reconcileSettlements();

        expect(result.totalPayments).toBe(0);
        expect(result.discrepancies).toHaveLength(0);
        expect(result.resolved).toBe(0);
        expect(result.failed).toBe(0);
    });
});

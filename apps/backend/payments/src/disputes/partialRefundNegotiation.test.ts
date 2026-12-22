import { describe, it, expect, beforeEach } from "vitest";
import {
  expireStaleNegotiations,
  createPartialRefundProposal,
  setProposalStore,
  resetProposalStore,
  type PartialRefundProposalStore,
  type PartialRefundOffer,
  type CreatePartialRefundOfferInput,
} from "./partialRefundNegotiation";

describe("expireStaleNegotiation", () => {
  let mockStore: PartialRefundProposalStore;
  let proposals: PartialRefundOffer[] = [];

  beforeEach(() => {
    proposals = [];
    mockStore = {
      create: async (input: CreatePartialRefundOfferInput) => {
        const p: PartialRefundOffer = {
          proposalId: "proposal-" + proposals.length,
          orderId: input.orderId,
          escrowId: input.escrowId,
          totalOrderStroops: input.totalOrderStroops,
          proposerRole: input.proposerRole,
          buyerRefundStroops: input.buyerRefundStroops,
          merchantPayoutStroops: input.merchantPayoutStroops,
          status: "proposed",
          buyerSignature: input.proposerRole === "buyer" ? input.signature : undefined,
          merchantSignature: input.proposerRole === "merchant" ? input.signature : undefined,
          expiresAt: input.expiresAt ?? new Date(Date.now() + 48 * 3600_000).toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        proposals.push(p);
        return p;
      },
      findById: async (id: string) => proposals.find((p) => p.proposalId === id) ?? null,
      findByOrderId: async (orderId: string) => proposals.filter((p) => p.orderId === orderId),
      findAll: async () => proposals,
      update: async (id: string, patch) => {
        const idx = proposals.findIndex((p) => p.proposalId === id);
        if (idx === -1) throw new Error("Not found");
        proposals[idx] = { ...proposals[idx], ...patch, updatedAt: new Date().toISOString() };
        return proposals[idx];
      },
    };
    setProposalStore(mockStore);
  });

  afterEach(() => {
    resetProposalStore();
  });

  it("expires active proposals past their expiration time", async () => {
    const pastDate = new Date(Date.now() - 1000);
    const futureDate = new Date(Date.now() + 48 * 3600_000);

    // Create an already-expired proposal
    await mockStore.create({
      orderId: "order-1",
      escrowId: "escrow-1",
      totalOrderStroops: "1000000",
      proposerRole: "buyer",
      buyerRefundStroops: "500000",
      merchantPayoutStroops: "500000",
      signature: "sig1",
      expiresAt: pastDate.toISOString(),
    });

    // Create an active (not expired) proposal
    await mockStore.create({
      orderId: "order-2",
      escrowId: "escrow-2",
      totalOrderStroops: "1000000",
      proposerRole: "merchant",
      buyerRefundStroops: "300000",
      merchantPayoutStroops: "700000",
      signature: "sig2",
      expiresAt: futureDate.toISOString(),
    });

    const now = new Date();
    const expired = await expireStaleNegotiations(now);

    expect(expired).toHaveLength(1);
    expect(expired[0].orderId).toBe("order-1");
    expect(expired[0].status).toBe("proposed");
  });

  it("does not expire proposals within active window", async () => {
    const futureDate = new Date(Date.now() + 48 * 3600_000);

    await mockStore.create({
      orderId: "order-active",
      escrowId: "escrow-1",
      totalOrderStroops: "1000000",
      proposerRole: "buyer",
      buyerRefundStroops: "500000",
      merchantPayoutStroops: "500000",
      signature: "sig1",
      expiresAt: futureDate.toISOString(),
    });

    const now = new Date();
    const expired = await expireStaleNegotiations(now);

    expect(expired).toHaveLength(0);
  });

  it("does not expire already accepted or expired proposals", async () => {
    const pastDate = new Date(Date.now() - 1000);

    // Create an already-expired proposal manually
    await mockStore.create({
      orderId: "order-accepted",
      escrowId: "escrow-1",
      totalOrderStroops: "1000000",
      proposerRole: "buyer",
      buyerRefundStroops: "500000",
      merchantPayoutStroops: "500000",
      signature: "sig1",
      expiresAt: pastDate.toISOString(),
    });

    // Mark as accepted
    const all = await mockStore.findByOrderId("order-accepted");
    if (all[0]) {
      await mockStore.update(all[0].proposalId, { status: "accepted" });
    }

    const now = new Date();
    const expired = await expireStaleNegotiations(now);

    expect(expired).toHaveLength(0);
  });

  it("returns audit information for each expired proposal", async () => {
    const pastDate = new Date(Date.now() - 1000);

    await mockStore.create({
      orderId: "order-audit",
      escrowId: "escrow-audit",
      totalOrderStroops: "1000000",
      proposerRole: "buyer",
      buyerRefundStroops: "500000",
      merchantPayoutStroops: "500000",
      signature: "sig1",
      expiresAt: pastDate.toISOString(),
    });

    const now = new Date();
    const expired = await expireStaleNegotiations(now);

    expect(expired).toHaveLength(1);
    expect(expired[0]).toHaveProperty("proposalId");
    expect(expired[0]).toHaveProperty("orderId");
    expect(expired[0]).toHaveProperty("status");
    expect(expired[0]).toHaveProperty("expiredAt");
    expect(expired[0].expiredAt).toBe(now.toISOString());
  });
});
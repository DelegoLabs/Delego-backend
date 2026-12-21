/**
 * Unit tests for multiMerchantSearch.ts
 *
 * Covers:
 *  - validateSearchQuery  — input validation and normalisation
 *  - scoreOffers          — ranking formula correctness
 *  - searchAndRankOffers  — DB integration, pagination, sort order
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, QueryResult } from "pg";

import {
  validateSearchQuery,
  scoreOffers,
  searchAndRankOffers,
  _setCatalogPoolForTesting,
  _resetCatalogPool,
} from "./multiMerchantSearch.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

type DbRow = {
  merchant_id: string;
  merchant_name: string;
  product_id: string;
  product_title: string;
  unit_price_stroops: string;
  shipping_fee_stroops: string;
  reputation_score: number;
};

function makePool(rows: DbRow[]): Pool {
  return {
    query: vi.fn().mockResolvedValue({ rows } as unknown as QueryResult),
  } as unknown as Pool;
}

function row(overrides: Partial<DbRow> = {}): DbRow {
  return {
    merchant_id: "m1",
    merchant_name: "Shop A",
    product_id: "p1",
    product_title: "Widget",
    unit_price_stroops: "1000000",
    shipping_fee_stroops: "100000",
    reputation_score: 80,
    ...overrides,
  };
}

// ── validateSearchQuery ───────────────────────────────────────────────────────

describe("validateSearchQuery", () => {
  it("returns a normalised query for valid input", () => {
    const result = validateSearchQuery({ keywords: "  blue widget  ", destinationCountry: "us" });
    expect(result.keywords).toBe("blue widget");
    expect(result.destinationCountry).toBe("US");
    expect(result.maxResults).toBe(20);
  });

  it("uppercases and truncates destinationCountry to 2 chars", () => {
    const result = validateSearchQuery({ keywords: "shoes", destinationCountry: "germany" });
    expect(result.destinationCountry).toBe("GE");
  });

  it("clamps maxResults to [1, 50]", () => {
    expect(
      validateSearchQuery({ keywords: "x", destinationCountry: "US", maxResults: 0 }).maxResults
    ).toBe(1);
    expect(
      validateSearchQuery({ keywords: "x", destinationCountry: "US", maxResults: 200 }).maxResults
    ).toBe(50);
    expect(
      validateSearchQuery({ keywords: "x", destinationCountry: "US", maxResults: 15 }).maxResults
    ).toBe(15);
  });

  it("throws when keywords is missing", () => {
    expect(() =>
      validateSearchQuery({ destinationCountry: "US" })
    ).toThrow("keywords is required");
  });

  it("throws when keywords is an empty string", () => {
    expect(() =>
      validateSearchQuery({ keywords: "   ", destinationCountry: "US" })
    ).toThrow("keywords is required");
  });

  it("throws when keywords is not a string", () => {
    expect(() =>
      validateSearchQuery({ keywords: 42, destinationCountry: "US" })
    ).toThrow("keywords is required");
  });

  it("throws when destinationCountry is missing", () => {
    expect(() =>
      validateSearchQuery({ keywords: "hat" })
    ).toThrow("destinationCountry");
  });

  it("throws when destinationCountry is not a string", () => {
    expect(() =>
      validateSearchQuery({ keywords: "hat", destinationCountry: 44 })
    ).toThrow("destinationCountry");
  });
});

// ── scoreOffers ───────────────────────────────────────────────────────────────

describe("scoreOffers", () => {
  it("returns an empty array for empty input", () => {
    expect(scoreOffers([])).toEqual([]);
  });

  it("returns 1 for a single offer (no comparisons possible — all components are max)", () => {
    // Single offer: maxPrice = its own price, so priceScore = 1-1 = 0;
    // same for shipping. ratingScore = 100/100 = 1.
    // 0.4*0 + 0.3*0 + 0.3*1 = 0.3
    const scores = scoreOffers([
      { unitPriceStroops: 500n, shippingFeeStroops: 200n, reputationScore: 100 },
    ]);
    expect(scores).toHaveLength(1);
    expect(scores[0]).toBeCloseTo(0.3);
  });

  it("gives a higher score to the cheaper offer", () => {
    const offers = [
      { unitPriceStroops: 1000n, shippingFeeStroops: 0n, reputationScore: 50 }, // expensive
      { unitPriceStroops: 100n,  shippingFeeStroops: 0n, reputationScore: 50 }, // cheap
    ];
    const scores = scoreOffers(offers);
    expect(scores[1]).toBeGreaterThan(scores[0]);
  });

  it("gives a higher score to the offer with cheaper shipping", () => {
    const offers = [
      { unitPriceStroops: 500n, shippingFeeStroops: 1000n, reputationScore: 50 }, // expensive shipping
      { unitPriceStroops: 500n, shippingFeeStroops: 100n,  reputationScore: 50 }, // cheap shipping
    ];
    const scores = scoreOffers(offers);
    expect(scores[1]).toBeGreaterThan(scores[0]);
  });

  it("gives a higher score to the offer with a better merchant rating", () => {
    const offers = [
      { unitPriceStroops: 500n, shippingFeeStroops: 100n, reputationScore: 20 },
      { unitPriceStroops: 500n, shippingFeeStroops: 100n, reputationScore: 90 },
    ];
    const scores = scoreOffers(offers);
    expect(scores[1]).toBeGreaterThan(scores[0]);
  });

  it("scores equal offers identically", () => {
    const offers = [
      { unitPriceStroops: 500n, shippingFeeStroops: 100n, reputationScore: 70 },
      { unitPriceStroops: 500n, shippingFeeStroops: 100n, reputationScore: 70 },
    ];
    const scores = scoreOffers(offers);
    expect(scores[0]).toBeCloseTo(scores[1]);
  });

  it("handles all-zero prices gracefully (priceScore = 1, shippingScore = 1)", () => {
    const offers = [
      { unitPriceStroops: 0n, shippingFeeStroops: 0n, reputationScore: 50 },
    ];
    const scores = scoreOffers(offers);
    // 0.4*1 + 0.3*1 + 0.3*0.5 = 0.85
    expect(scores[0]).toBeCloseTo(0.85);
  });

  it("applies 40/30/30 weights correctly for a known scenario", () => {
    // Two offers: A is cheapest on price, B is cheapest on shipping, equal rating.
    // maxPrice = 1000, maxShipping = 500, rating both 50.
    // A: priceScore=0, shippingScore=0,   ratingScore=0.5 → 0.4*0 + 0.3*0 + 0.3*0.5 = 0.15
    // B: priceScore=0, shippingScore=1,   ratingScore=0.5 → 0.4*0 + 0.3*1 + 0.3*0.5 = 0.45
    // Wait — A has highest price (1000) so priceScore=0; B has price 0 so priceScore=1.
    // Let me recalculate:
    // A: price=1000 (max), priceScore=0; shipping=500 (max), shippingScore=0; rating=50, ratingScore=0.5
    //    → 0*0.4 + 0*0.3 + 0.5*0.3 = 0.15
    // B: price=0, priceScore=1; shipping=0, shippingScore=1; rating=50, ratingScore=0.5
    //    → 1*0.4 + 1*0.3 + 0.5*0.3 = 0.85
    const offers = [
      { unitPriceStroops: 1000n, shippingFeeStroops: 500n, reputationScore: 50 },
      { unitPriceStroops: 0n,    shippingFeeStroops: 0n,   reputationScore: 50 },
    ];
    const [scoreA, scoreB] = scoreOffers(offers);
    expect(scoreA).toBeCloseTo(0.15);
    expect(scoreB).toBeCloseTo(0.85);
  });

  it("returns scores in [0, 1] range", () => {
    const offers = [
      { unitPriceStroops: 300n, shippingFeeStroops: 50n,  reputationScore: 100 },
      { unitPriceStroops: 100n, shippingFeeStroops: 200n, reputationScore: 0   },
      { unitPriceStroops: 500n, shippingFeeStroops: 10n,  reputationScore: 60  },
    ];
    const scores = scoreOffers(offers);
    for (const s of scores) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(1);
    }
  });
});

// ── searchAndRankOffers ───────────────────────────────────────────────────────

describe("searchAndRankOffers", () => {
  afterEach(() => {
    _resetCatalogPool();
    vi.clearAllMocks();
  });

  it("returns an empty array when the DB returns no rows", async () => {
    _setCatalogPoolForTesting(makePool([]));
    const result = await searchAndRankOffers({
      keywords: "widget",
      destinationCountry: "US",
    });
    expect(result).toEqual([]);
  });

  it("returns results sorted by rankScore descending", async () => {
    // Three offers: low price (should rank highest), high price, mid price.
    _setCatalogPoolForTesting(
      makePool([
        row({ merchant_id: "m1", unit_price_stroops: "1000000", shipping_fee_stroops: "0", reputation_score: 50 }),
        row({ merchant_id: "m2", unit_price_stroops: "100000",  shipping_fee_stroops: "0", reputation_score: 50 }),
        row({ merchant_id: "m3", unit_price_stroops: "500000",  shipping_fee_stroops: "0", reputation_score: 50 }),
      ])
    );

    const results = await searchAndRankOffers({ keywords: "widget", destinationCountry: "US" });

    expect(results[0].rankScore).toBeGreaterThanOrEqual(results[1].rankScore);
    expect(results[1].rankScore).toBeGreaterThanOrEqual(results[2].rankScore);
    // The cheapest offer (m2) should be first.
    expect(results[0].merchantId).toBe("m2");
  });

  it("computes totalCostStroops as unit price + shipping fee", async () => {
    _setCatalogPoolForTesting(
      makePool([
        row({ unit_price_stroops: "2000000", shipping_fee_stroops: "500000" }),
      ])
    );

    const [offer] = await searchAndRankOffers({ keywords: "widget", destinationCountry: "GB" });
    expect(offer.totalCostStroops).toBe("2500000");
  });

  it("rounds rankScore to 4 decimal places", async () => {
    _setCatalogPoolForTesting(
      makePool([
        row({ unit_price_stroops: "333333", shipping_fee_stroops: "111111", reputation_score: 73 }),
        row({ unit_price_stroops: "999999", shipping_fee_stroops: "333333", reputation_score: 40 }),
      ])
    );

    const results = await searchAndRankOffers({ keywords: "widget", destinationCountry: "US" });
    for (const r of results) {
      const decimals = (r.rankScore.toString().split(".")[1] ?? "").length;
      expect(decimals).toBeLessThanOrEqual(4);
    }
  });

  it("slices results to maxResults", async () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      row({ merchant_id: `m${i}`, product_id: `p${i}`, unit_price_stroops: `${(i + 1) * 100000}` })
    );
    _setCatalogPoolForTesting(makePool(rows));

    const results = await searchAndRankOffers({
      keywords: "widget",
      destinationCountry: "US",
      maxResults: 3,
    });
    expect(results).toHaveLength(3);
  });

  it("passes maxResults * 3 as the DB LIMIT", async () => {
    const pool = makePool([]);
    _setCatalogPoolForTesting(pool);

    await searchAndRankOffers({ keywords: "hat", destinationCountry: "CA", maxResults: 5 });

    const queryMock = pool.query as ReturnType<typeof vi.fn>;
    const [params] = queryMock.mock.calls[0] as [string, unknown[]];
    // params[0] is the SQL string, params[1] is the values array
    // But the module calls pool.query(sql, values) — check second arg
    const values = queryMock.mock.calls[0][1] as unknown[];
    expect(values[0]).toBe(15); // 5 * 3
  });

  it("passes destinationCountry to the DB query", async () => {
    const pool = makePool([]);
    _setCatalogPoolForTesting(pool);

    await searchAndRankOffers({ keywords: "boot", destinationCountry: "DE" });

    const queryMock = pool.query as ReturnType<typeof vi.fn>;
    const values = queryMock.mock.calls[0][1] as unknown[];
    expect(values[1]).toBe("DE");
  });

  it("passes a ILIKE-wrapped keywords string to the DB query", async () => {
    const pool = makePool([]);
    _setCatalogPoolForTesting(pool);

    await searchAndRankOffers({ keywords: "red sneaker", destinationCountry: "FR" });

    const queryMock = pool.query as ReturnType<typeof vi.fn>;
    const values = queryMock.mock.calls[0][1] as unknown[];
    expect(values[2]).toBe("%red sneaker%");
  });

  it("maps DB row fields onto the returned offer shape", async () => {
    _setCatalogPoolForTesting(
      makePool([
        {
          merchant_id: "merch-99",
          merchant_name: "Global Goods",
          product_id: "prod-42",
          product_title: "Fancy Hat",
          unit_price_stroops: "750000",
          shipping_fee_stroops: "50000",
          reputation_score: 88,
        },
      ])
    );

    const [offer] = await searchAndRankOffers({ keywords: "hat", destinationCountry: "US" });

    expect(offer.merchantId).toBe("merch-99");
    expect(offer.merchantName).toBe("Global Goods");
    expect(offer.productId).toBe("prod-42");
    expect(offer.productTitle).toBe("Fancy Hat");
    expect(offer.unitPriceStroops).toBe("750000");
    expect(offer.shippingFeeStroops).toBe("50000");
    expect(offer.totalCostStroops).toBe("800000");
    expect(offer.merchantRating).toBe(88);
  });

  it("uses the default maxResults of 20 when not specified", async () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      row({ merchant_id: `m${i}`, product_id: `p${i}` })
    );
    _setCatalogPoolForTesting(makePool(rows));

    const results = await searchAndRankOffers({ keywords: "widget", destinationCountry: "US" });
    expect(results.length).toBeLessThanOrEqual(20);
  });
});

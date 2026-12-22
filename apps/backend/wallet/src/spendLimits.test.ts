import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findOne: vi.fn(), mget: vi.fn() }));
vi.mock("./models/SpendLimit.js", () => ({ SpendLimit: { findOne: mocks.findOne } }));
vi.mock("./queue/txQueue.js", () => ({ getRedisConnection: () => ({ mget: mocks.mget }) }));
import { checkSpendLimit, getDailyKey } from "./spendLimits.js";

const limits = { limitPerTransaction: "50", limitDaily: "100", limitWeekly: null, limitLifetime: null };

describe("wallet spend limit checks (#821)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findOne.mockReset().mockResolvedValue(limits);
    mocks.mget.mockReset().mockResolvedValue(["60", null, null]);
  });

  it("rejects amounts above the per-transaction cap before querying Redis", async () => {
    expect(await checkSpendLimit("u", "w", null, 51n)).toEqual({
      allowed: false, reason: "Per-transaction limit exceeded", limit: "50", requestedAmount: "51",
    });
    expect(mocks.mget).not.toHaveBeenCalled();
  });

  it("allows a transaction that exactly reaches the daily limit", async () => {
    expect(await checkSpendLimit("u", "w", null, 40n)).toEqual({ allowed: true });
    expect(mocks.mget).toHaveBeenCalledTimes(1);
  });

  it("rejects daily spend above the cap and reports the current amount", async () => {
    expect(await checkSpendLimit("u", "w", null, 41n)).toEqual({
      allowed: false, reason: "Daily limit exceeded", limit: "100", currentSpend: "60", requestedAmount: "41",
    });
  });

  it("allows the exact per-transaction cap when daily capacity is sufficient", async () => {
    mocks.mget.mockResolvedValue(["0", null, null]);
    expect(await checkSpendLimit("u", "w", null, 50n)).toEqual({ allowed: true });
  });

  it("allows unconfigured users without requesting counters", async () => {
    mocks.findOne.mockResolvedValue(null);
    expect(await checkSpendLimit("u", "w", null, 1000n)).toEqual({ allowed: true });
    expect(mocks.mget).not.toHaveBeenCalled();
  });

  it("uses UTC dates for daily counter keys", () => {
    expect(getDailyKey("u", "w", new Date("2026-12-31T23:30:00-02:00"))).toBe("spend:daily:u:w:2027-01-01");
  });
});

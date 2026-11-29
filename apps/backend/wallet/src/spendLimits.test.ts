import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkSpendLimit } from "./spendLimits.js";

const { findOne, mget } = vi.hoisted(() => ({ findOne: vi.fn(), mget: vi.fn() }));
vi.mock("./models/SpendLimit.js", () => ({ SpendLimit: { findOne } }));
vi.mock("./queue/txQueue.js", () => ({ getRedisConnection: () => ({ mget }) }));
vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

describe("checkSpendLimit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T00:00:01Z"));
    findOne.mockReset();
    mget.mockReset();
    mget.mockResolvedValue([null, null, null]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a request above its per-transaction limit before reading Redis", async () => {
    findOne.mockResolvedValue({ limitPerTransaction: "100" });

    await expect(checkSpendLimit("user", "wallet", "delegation", 101n)).resolves.toEqual({
      allowed: false,
      reason: "Per-transaction limit exceeded",
      limit: "100",
      requestedAmount: "101",
    });
    expect(mget).not.toHaveBeenCalled();
  });

  it("allows a request exactly at the per-transaction limit", async () => {
    findOne.mockResolvedValue({ limitPerTransaction: "100" });

    await expect(checkSpendLimit("user", "wallet", null, 100n)).resolves.toEqual({
      allowed: true,
    });
  });

  it("compares the UTC daily total in exact stroops at and over the limit", async () => {
    findOne.mockResolvedValue({ limitDaily: "9007199254740993" });
    mget.mockResolvedValue(["9007199254740992", null, null]);

    await expect(checkSpendLimit("user", "wallet", null, 1n)).resolves.toEqual({
      allowed: true,
    });
    await expect(checkSpendLimit("user", "wallet", null, 2n)).resolves.toEqual({
      allowed: false,
      reason: "Daily limit exceeded",
      limit: "9007199254740993",
      currentSpend: "9007199254740992",
      requestedAmount: "2",
    });
    expect(mget).toHaveBeenCalledWith(
      "spend:daily:user:wallet:2026-01-02",
      "spend:weekly:user:wallet:2026-W01",
      "spend:lifetime:user:wallet",
    );
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PriceFeeder, getPriceFeeder, resetPriceFeederForTesting, convertBetweenTokens } from "./priceFeeder.js";
import { getTokenRegistry, resetTokenRegistryForTesting, type TokenPrice } from "./tokenRegistry.js";

vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// The current oracle is an internal mock; override only that boundary, keeping
// refresh scheduling, validation and the real TokenRegistry under test.
function oracle(feeder: PriceFeeder) {
  return vi.spyOn(feeder as unknown as { getMockPrice(symbol: string): TokenPrice }, "getMockPrice");
}

function price(overrides: Partial<TokenPrice> = {}): TokenPrice {
  return { tokenSymbol: "USDC", priceInUsd: 1, priceInXlm: 8, lastUpdated: Date.now(), source: "fixture", ...overrides };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("PriceFeeder", () => {
  let feeder: PriceFeeder;
  let registry: ReturnType<typeof getTokenRegistry>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    resetTokenRegistryForTesting();
    registry = getTokenRegistry();
    vi.spyOn(registry, "getSupportedSymbols").mockResolvedValue(["XLM", "USDC"]);
    feeder = new PriceFeeder({ updateIntervalMs: 1000, retryDelayMs: 100, maxRetryAttempts: 3 });
  });

  afterEach(() => {
    feeder.stop();
    resetPriceFeederForTesting();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("fetches immediately, skips XLM, refreshes periodically and unsubscribes callbacks", async () => {
    const read = oracle(feeder).mockImplementation(() => price());
    const callback = vi.fn();
    const unsubscribe = feeder.onPriceUpdate(callback);
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("USDC");
    expect(await registry.getTokenPrice("USDC")).toEqual(price());
    expect(callback).toHaveBeenCalledWith({ symbol: "USDC", price: price(), timestamp: Date.now() });
    unsubscribe();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, NaN, Infinity, -Infinity])("rejects invalid oracle values %s without replacing a good price", async (value) => {
    const previous = price({ source: "previous" });
    await registry.updateTokenPrice("USDC", previous);
    const write = vi.spyOn(registry, "updateTokenPrice");
    const read = oracle(feeder).mockReturnValue(price({ priceInUsd: value }));
    const callback = vi.fn();
    feeder.onPriceUpdate(callback);
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    read.mockReturnValue(price({ priceInXlm: value }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(await registry.getTokenPrice("USDC")).toEqual(previous);
  });

  it.each(["stale", "future", "invalid", "wrong-symbol"])("rejects %s oracle metadata", async (kind) => {
    const reading = price();
    if (kind === "stale") reading.lastUpdated -= registry.getMaxPriceAge() + 1;
    if (kind === "future") reading.lastUpdated += 1;
    if (kind === "invalid") reading.lastUpdated = NaN;
    if (kind === "wrong-symbol") reading.tokenSymbol = "BTC";
    oracle(feeder).mockReturnValue(reading);
    const write = vi.spyOn(registry, "updateTokenPrice");
    const callback = vi.fn();
    feeder.onPriceUpdate(callback);
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it("accepts the maximum age boundary but rejects it one millisecond later", async () => {
    feeder = new PriceFeeder({ updateIntervalMs: 1 });
    registry.setMaxPriceAge(1000);
    const reading = price({ lastUpdated: Date.now() - 1000 });
    oracle(feeder).mockReturnValue(reading);
    const write = vi.spyOn(registry, "updateTokenPrice");
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("USDC", reading);
    await vi.advanceTimersByTimeAsync(1);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("does not overlap initial or periodic refreshes while the registry is pending", async () => {
    const pending = deferred<string[]>();
    const symbols = vi.mocked(registry.getSupportedSymbols).mockReturnValueOnce(pending.promise);
    const read = oracle(feeder).mockImplementation(() => price());
    feeder.start();
    feeder.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(symbols).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    pending.resolve(["USDC"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("keeps a pending registry write inside the refresh lock", async () => {
    const pending = deferred<void>();
    const write = vi.spyOn(registry, "updateTokenPrice").mockReturnValueOnce(pending.promise);
    oracle(feeder).mockImplementation(() => price());
    const callback = vi.fn();
    feeder.onPriceUpdate(callback);
    feeder.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(write).toHaveBeenCalledTimes(1);
    feeder.stop();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(callback).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers after a rejected refresh without an unhandled rejection", async () => {
    vi.mocked(registry.getSupportedSymbols).mockRejectedValueOnce(new Error("registry offline"));
    const read = oracle(feeder).mockImplementation(() => price());
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("retries transient failures and bounds persistent failures without overlapping", async () => {
    const read = oracle(feeder).mockImplementation(() => { throw new Error("oracle offline"); });
    feeder.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(3);
    expect(await registry.getTokenPrice("USDC")).toBeNull();
    read.mockImplementation(() => price());
    await vi.advanceTimersByTimeAsync(800);
    expect(await registry.getTokenPrice("USDC")).toEqual(price());
  });

  it("clears interval and retry timers on repeated stop and permits a clean restart", async () => {
    const read = oracle(feeder).mockImplementation(() => { throw new Error("oracle offline"); });
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(2);
    feeder.stop();
    feeder.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockImplementation(() => price());
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("discards a previous generation after immediate stop and restart", async () => {
    const pending = deferred<string[]>();
    vi.mocked(registry.getSupportedSymbols).mockReturnValueOnce(pending.promise);
    const read = oracle(feeder).mockImplementation(() => price());
    feeder.start();
    feeder.stop();
    feeder.start();
    pending.resolve(["USDC"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("continues other tokens after invalid readings and isolates throwing callbacks", async () => {
    vi.mocked(registry.getSupportedSymbols).mockResolvedValue(["USDC", "BTC"]);
    oracle(feeder).mockImplementation((symbol) => price({ tokenSymbol: symbol, priceInUsd: symbol === "USDC" ? 0 : 40000 }));
    feeder.onPriceUpdate(() => { throw new Error("subscriber failed"); });
    const callback = vi.fn();
    feeder.onPriceUpdate(callback);
    feeder.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(await registry.getTokenPrice("USDC")).toBeNull();
    expect(await registry.getTokenPrice("BTC")).toMatchObject({ priceInUsd: 40000 });
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("reset stops the singleton timer and creates a new feeder", async () => {
    const first = getPriceFeeder();
    first.start();
    await vi.advanceTimersByTimeAsync(0);
    resetPriceFeederForTesting();
    expect(vi.getTimerCount()).toBe(0);
    expect(getPriceFeeder()).not.toBe(first);
  });

  it("converts using stored prices and rejects unavailable conversions", async () => {
    await registry.updateTokenPrice("USDC", price());
    await registry.updateTokenPrice("BTC", price({ tokenSymbol: "BTC", priceInUsd: 50000, priceInXlm: 400000 }));
    expect(await convertBetweenTokens("100", "USDC", "BTC")).toEqual({ convertedAmount: "0.002", exchangeRate: 0.00002, slippage: 0 });
    expect(await convertBetweenTokens("100", "UNKNOWN", "BTC")).toBeNull();
  });
});

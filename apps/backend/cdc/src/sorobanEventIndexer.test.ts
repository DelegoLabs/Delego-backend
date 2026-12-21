import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { SorobanEventIndexer } from "./sorobanEventIndexer.js";
import {
  DEFAULT_LEDGER_LAG_WARN_THRESHOLD,
  computeLedgerLag,
  createLedgerLagGauge,
  getLedgerLagWarnThreshold,
  renderLedgerLagPrometheus,
} from "./metrics.js";

const { getEventsMock, getLatestLedgerMock } = vi.hoisted(() => ({
  getEventsMock: vi.fn(),
  getLatestLedgerMock: vi.fn(),
}));

vi.mock("@stellar/stellar-sdk", () => {
  return {
    rpc: {
      Server: vi.fn().mockImplementation(() => ({
        getEvents: getEventsMock,
        getLatestLedger: getLatestLedgerMock,
      })),
    },
    xdr: {
      ScVal: {
        fromXDR: vi.fn().mockImplementation((val) => val),
      },
    },
    scValToNative: vi.fn().mockImplementation((val) => {
      if (val === "AAAAAQ==") return "EscrowFunded";
      if (val === "AAAAAg==") return "order-999";
      return { merchantAddress: "G_MERCHANT", buyerAddress: "G_BUYER", amountStroops: "10000000" };
    }),
  };
});

const escrowEvent = (ledger: number) => ({
  ledger,
  ledgerClosedAt: "2026-10-21T00:00:00Z",
  txHash: "0xabc123",
  topic: ["AAAAAQ==", "AAAAAg=="],
  value: "AAAAAw==",
});

function makeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const CONTRACT = "C_ESCROW_CONTRACT";

describe("SorobanEventIndexer (#598)", () => {
  let indexer: SorobanEventIndexer;

  beforeEach(() => {
    vi.clearAllMocks();
    getEventsMock.mockResolvedValue({ events: [escrowEvent(100)] });
    getLatestLedgerMock.mockResolvedValue({ sequence: 100 });
    indexer = new SorobanEventIndexer({
      rpcUrl: "https://soroban-testnet.stellar.org",
      startLedger: 90,
      lagGauge: createLedgerLagGauge({ thresholdLedgers: 50, logger: makeLogger() }),
    });
  });

  it("successfully parses typed escrow events from Soroban RPC output", async () => {
    const res = await indexer.pollEvents({
      startLedger: 90,
      contractIds: [CONTRACT],
      topics: [],
    });

    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toMatchObject({
      ledger: 100,
      eventType: "EscrowFunded",
      orderId: "order-999",
      merchantAddress: "G_MERCHANT",
      buyerAddress: "G_BUYER",
      amountStroops: "10000000",
    });
    expect(res.latestLedger).toBe(100);
  });
});

describe("SorobanEventIndexer ledger lag", () => {
  let logger: ReturnType<typeof makeLogger>;
  let gauge: ReturnType<typeof createLedgerLagGauge>;
  let clock: number;

  function makeIndexer(startLedger = 90) {
    return new SorobanEventIndexer({
      rpcUrl: "https://soroban-testnet.stellar.org",
      startLedger,
      lagGauge: gauge,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    clock = Date.parse("2026-12-21T00:00:00.000Z");
    logger = makeLogger();
    gauge = createLedgerLagGauge({ thresholdLedgers: 50, warnIntervalMs: 60_000, logger, now: () => clock });
    getEventsMock.mockResolvedValue({ events: [escrowEvent(100)] });
    getLatestLedgerMock.mockResolvedValue({ sequence: 120 });
  });

  it("computes lag from getEvents.latestLedger without an extra RPC call", async () => {
    getEventsMock.mockResolvedValue({ events: [escrowEvent(100)], latestLedger: 130 });
    const res = await makeIndexer().pollEvents({ startLedger: 90, contractIds: [CONTRACT], topics: [] });

    expect(getLatestLedgerMock).not.toHaveBeenCalled();
    expect(res.ledgerLag).toMatchObject({
      contractId: CONTRACT,
      latestLedger: 130,
      checkpointLedger: 100,
      lag: 30,
      thresholdExceeded: false,
    });
    expect(gauge.get(CONTRACT)?.lag).toBe(30);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("falls back to getLatestLedger when getEvents omits latestLedger", async () => {
    const res = await makeIndexer().pollEvents({ startLedger: 90, contractIds: [CONTRACT], topics: [] });
    expect(getLatestLedgerMock).toHaveBeenCalledTimes(1);
    expect(res.ledgerLag?.lag).toBe(20);
  });

  it("measures lag against the start ledger when no events advance the checkpoint", async () => {
    getEventsMock.mockResolvedValue({ events: [], latestLedger: 200 });
    const res = await makeIndexer(90).pollEvents({ startLedger: 90, contractIds: [CONTRACT], topics: [] });
    expect(res.ledgerLag).toMatchObject({ checkpointLedger: 90, lag: 110, thresholdExceeded: true });
  });

  it("logs a warning when lag exceeds the threshold", async () => {
    getEventsMock.mockResolvedValue({ events: [escrowEvent(100)], latestLedger: 151 });
    const res = await makeIndexer().pollEvents({ startLedger: 90, contractIds: [CONTRACT], topics: [] });

    expect(res.ledgerLag?.lag).toBe(51);
    expect(res.ledgerLag?.thresholdExceeded).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Soroban indexer ledger lag above threshold",
      expect.objectContaining({ contractId: CONTRACT, lag: 51, thresholdLedgers: 50 }),
    );
  });

  it("does not warn when lag equals the threshold exactly", async () => {
    getEventsMock.mockResolvedValue({ events: [escrowEvent(100)], latestLedger: 150 });
    const res = await makeIndexer().pollEvents({ startLedger: 90, contractIds: [CONTRACT], topics: [] });
    expect(res.ledgerLag?.lag).toBe(50);
    expect(res.ledgerLag?.thresholdExceeded).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("rate-limits repeat warnings and logs recovery", async () => {
    const indexer = makeIndexer();
    await indexer.checkLedgerLag(CONTRACT, 100, 200);
    await indexer.checkLedgerLag(CONTRACT, 100, 210);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    clock += 60_000;
    await indexer.checkLedgerLag(CONTRACT, 100, 220);
    expect(logger.warn).toHaveBeenCalledTimes(2);

    await indexer.checkLedgerLag(CONTRACT, 200, 220);
    expect(logger.info).toHaveBeenCalledWith(
      "Soroban indexer ledger lag recovered",
      expect.objectContaining({ contractId: CONTRACT, lag: 20 }),
    );

    // Crossing the threshold again warns immediately.
    await indexer.checkLedgerLag(CONTRACT, 100, 220);
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it("clamps negative lag (checkpoint ahead of a lagging RPC node) to zero", async () => {
    const sample = await makeIndexer().checkLedgerLag(CONTRACT, 500, 480);
    expect(sample?.lag).toBe(0);
  });

  it("uses the stored checkpoint when none is passed", async () => {
    const indexer = makeIndexer(42);
    const sample = await indexer.checkLedgerLag(CONTRACT);
    expect(sample).toMatchObject({ checkpointLedger: 42, latestLedger: 120, lag: 78 });
  });

  it("returns null and still completes the poll when the latest ledger is unavailable", async () => {
    getLatestLedgerMock.mockRejectedValue(new Error("rpc down"));
    const res = await makeIndexer().pollEvents({ startLedger: 90, contractIds: [CONTRACT], topics: [] });
    expect(res.events).toHaveLength(1);
    expect(res.ledgerLag).toBeNull();
    expect(gauge.get(CONTRACT)).toBeUndefined();
  });

  it("ignores a malformed latestLedger hint", async () => {
    getEventsMock.mockResolvedValue({ events: [escrowEvent(100)], latestLedger: "nope" });
    const res = await makeIndexer().pollEvents({ startLedger: 90, contractIds: [CONTRACT], topics: [] });
    expect(getLatestLedgerMock).toHaveBeenCalledTimes(1);
    expect(res.ledgerLag?.latestLedger).toBe(120);
  });
});

describe("ledger lag metrics", () => {
  afterEach(() => {
    delete process.env.CDC_LEDGER_LAG_WARN_THRESHOLD;
  });

  it("reads the threshold from CDC_LEDGER_LAG_WARN_THRESHOLD", () => {
    expect(getLedgerLagWarnThreshold()).toBe(DEFAULT_LEDGER_LAG_WARN_THRESHOLD);
    process.env.CDC_LEDGER_LAG_WARN_THRESHOLD = "25";
    expect(getLedgerLagWarnThreshold()).toBe(25);
    expect(createLedgerLagGauge({ logger: makeLogger() }).thresholdLedgers).toBe(25);
    process.env.CDC_LEDGER_LAG_WARN_THRESHOLD = "-1";
    expect(getLedgerLagWarnThreshold()).toBe(DEFAULT_LEDGER_LAG_WARN_THRESHOLD);
    process.env.CDC_LEDGER_LAG_WARN_THRESHOLD = "abc";
    expect(getLedgerLagWarnThreshold()).toBe(DEFAULT_LEDGER_LAG_WARN_THRESHOLD);
  });

  it("computeLedgerLag handles non-finite input", () => {
    expect(computeLedgerLag(10, 4)).toBe(6);
    expect(computeLedgerLag(Number.NaN, 4)).toBe(0);
  });

  it("renders a per-contract Prometheus gauge", () => {
    const gauge = createLedgerLagGauge({ thresholdLedgers: 10, logger: makeLogger() });
    gauge.observe("C_A", 120, 100);
    gauge.observe('C_"B"', 50, 50);
    const text = renderLedgerLagPrometheus(gauge);
    expect(text).toContain("# TYPE delego_cdc_soroban_ledger_lag gauge");
    expect(text).toContain('delego_cdc_soroban_ledger_lag{contract_id="C_A"} 20');
    expect(text).toContain('delego_cdc_soroban_ledger_lag{contract_id="C_\\"B\\""} 0');
    expect(text).toContain("delego_cdc_soroban_ledger_lag_threshold 10");

    gauge.reset();
    expect(gauge.all()).toEqual([]);
  });
});

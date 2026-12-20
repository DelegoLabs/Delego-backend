import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

import { getShipment, registerShipment } from "./service.js";
import {
  PostgresShipmentStore,
  _resetPoolForTesting,
  _setPoolForTesting,
  enablePostgresShipmentStore,
  getShipmentStore,
  resetShipmentStore,
} from "./shipmentStore.js";
import type { InTransitShipment, ShippingAnomalyRecord } from "./types.js";

vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

const SHIPPED_AT = "2026-09-01T12:00:00.000Z";
const ETA = "2026-09-10T12:00:00.000Z";
const SCANNED_AT = "2026-09-28T12:00:00.000Z";

const query = vi.fn();
let store: PostgresShipmentStore;

/** SQL (whitespace collapsed) and parameters of the nth query. */
function call(index: number): { sql: string; params: unknown[] } {
  const [sql, params] = query.mock.calls[index] as [string, unknown[]];
  return { sql: sql.replace(/\s+/g, " "), params };
}

const anomaly: ShippingAnomalyRecord = {
  orderId: "order-1",
  carrier: "ups",
  trackingNumber: "1Z123",
  daysInTransit: 19,
  lastUpdateTimestamp: "2026-09-05T12:00:00.000Z",
  flagReason: "stalled_transit",
};

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue({ rows: [], rowCount: 0 });
  _setPoolForTesting({ query } as unknown as Pool);
  store = new PostgresShipmentStore();
});

afterEach(() => {
  _resetPoolForTesting();
  resetShipmentStore();
});

describe("PostgresShipmentStore", () => {
  it("maps in-transit rows and their tracking events", async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          order_id: "order-1",
          carrier: "ups",
          tracking_number: "1Z123",
          shipped_at: new Date(SHIPPED_AT),
          estimated_delivery_at: new Date(ETA),
          buyer_id: "buyer-1",
          merchant_id: null,
          tracking_events: [
            { status: "label_created", occurredAt: "2026-09-01T13:00:00+00:00" },
            { status: "out_for_delivery", occurredAt: "2026-09-02T13:00:00+00:00" },
          ],
        },
      ],
      rowCount: 1,
    });

    expect(await store.listInTransit()).toEqual([
      {
        orderId: "order-1",
        carrier: "ups",
        trackingNumber: "1Z123",
        shippedAt: SHIPPED_AT,
        estimatedDeliveryAt: ETA,
        buyerId: "buyer-1",
        merchantId: undefined,
        trackingEvents: [
          { status: "in_transit", occurredAt: "2026-09-01T13:00:00.000Z" },
          { status: "out_for_delivery", occurredAt: "2026-09-02T13:00:00.000Z" },
        ],
      },
    ]);
    expect(call(0).sql).toContain("courier_tracking_events");
    expect(call(0).params).toEqual([["delivered", "returned"]]);
  });

  it("upserts a shipment and stores its events without clearing the flag", async () => {
    const shipment: InTransitShipment = {
      orderId: "order-1",
      carrier: "ups",
      trackingNumber: "1Z123",
      shippedAt: SHIPPED_AT,
      estimatedDeliveryAt: ETA,
      trackingEvents: [{ status: "in_transit", occurredAt: SHIPPED_AT }],
    };

    await store.upsertShipment(shipment);

    expect(query).toHaveBeenCalledTimes(2);
    expect(call(0).sql).toContain("INSERT INTO shipments");
    expect(call(0).sql).toContain("ON CONFLICT (order_id) DO UPDATE");
    expect(call(0).params).toEqual(["order-1", "ups", "1Z123", SHIPPED_AT, ETA, null, null]);
    expect(call(1).sql).toContain("INSERT INTO courier_tracking_events");
    expect(call(1).params[4]).toBe(false);
  });

  it("clears the flag on movement but not on a terminal update", async () => {
    await store.recordTrackingUpdate("order-1", { status: "in_transit", occurredAt: SHIPPED_AT });
    await store.recordTrackingUpdate("order-1", { status: "delivered", occurredAt: ETA });

    expect(call(0).params).toEqual([
      "order-1",
      expect.stringMatching(/^[0-9a-f]{64}$/),
      "in_transit",
      SHIPPED_AT,
      true,
    ]);
    expect(call(1).params[4]).toBe(false);
  });

  it("uses the same idempotency key for a redelivered event only", async () => {
    const update = { status: "in_transit", occurredAt: SHIPPED_AT } as const;
    await store.recordTrackingUpdate("order-1", update);
    await store.recordTrackingUpdate("order-1", update);
    await store.recordTrackingUpdate("order-1", { ...update, occurredAt: ETA });

    expect(call(0).sql).toContain("ON CONFLICT (idempotency_key) DO NOTHING");
    expect(call(1).params[1]).toBe(call(0).params[1]);
    expect(call(2).params[1]).not.toBe(call(0).params[1]);
  });

  it("reports a flag as new only when a row was updated", async () => {
    query.mockResolvedValueOnce({ rows: [], rowCount: 1 });

    expect(await store.flagAnomaly(anomaly, SCANNED_AT)).toBe(true);
    expect(await store.flagAnomaly(anomaly, SCANNED_AT)).toBe(false);
    expect(call(0).params).toEqual([
      "order-1",
      "stalled_transit",
      SCANNED_AT,
      anomaly.lastUpdateTimestamp,
    ]);
  });

  it("reads and clears a flag", async () => {
    query.mockResolvedValueOnce({
      rows: [{ anomaly_reason: "stalled_transit", anomaly_detected_at: new Date(SCANNED_AT) }],
      rowCount: 1,
    });

    expect(await store.getFlag("order-1")).toEqual({
      reason: "stalled_transit",
      detectedAt: SCANNED_AT,
    });
    expect(await store.getFlag("order-2")).toBeNull();

    await store.clearFlag("order-1");
    expect(call(2).sql).toContain("SET anomaly_reason = NULL, anomaly_detected_at = NULL");
    expect(call(2).params).toEqual(["order-1"]);
  });

  it("propagates query failures", async () => {
    query.mockRejectedValueOnce(new Error("connection refused"));
    await expect(store.listInTransit()).rejects.toThrow("connection refused");
  });
});

describe("shipment registration", () => {
  const dto = { orderId: "order-1", carrier: "dhl", trackingNumber: "1234567890" } as const;

  it("writes to and reads from PostgreSQL once enabled", async () => {
    enablePostgresShipmentStore();
    expect(getShipmentStore()).toBeInstanceOf(PostgresShipmentStore);

    const result = await registerShipment(dto);
    expect(result.ok).toBe(true);
    expect(call(0).sql).toContain("INSERT INTO shipments");
    expect(call(0).params).toEqual(["order-1", "dhl", "1234567890", expect.any(String)]);

    query.mockResolvedValueOnce({
      rows: [
        {
          order_id: "order-1",
          carrier: "dhl",
          tracking_number: "1234567890",
          registered_at: new Date(SHIPPED_AT),
        },
      ],
      rowCount: 1,
    });
    expect(await getShipment("order-1")).toEqual({
      ...dto,
      status: "registered",
      registeredAt: SHIPPED_AT,
    });
    expect(await getShipment("order-2")).toBeNull();
  });

  it("keeps registrations in memory by default", async () => {
    await registerShipment(dto);

    expect(await getShipment("order-1")).toMatchObject({ ...dto, status: "registered" });
    expect(await getShipment("order-2")).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});

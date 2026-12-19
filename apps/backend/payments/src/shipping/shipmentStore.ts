/**
 * Shipment store for the shipping exception detector (Issue #295).
 *
 * The detector needs two things from storage: every shipment that is still in
 * transit, and a durable record of what has already been flagged — the flag is
 * what stops a daily scan from re-alerting a buyer about the same stuck package
 * every single day.
 *
 * `InMemoryShipmentStore` is the default for tests and local dev; production
 * switches to `PostgresShipmentStore` (`shipments` and `courier_tracking_events`)
 * via {@link enablePostgresShipmentStore}. The carrier webhook that receives
 * tracking updates calls `recordTrackingUpdate`, which also clears a shipment's
 * flag once it starts moving again, so a package that stalls twice alerts twice.
 *
 * The merchant registrations made through `./service.ts` are kept behind the
 * separate {@link ShipmentRegistry} contract, which the Postgres store also
 * implements.
 */

import { createHash } from "node:crypto";
import { Pool, type QueryResultRow } from "pg";
import { createLogger } from "@delegolabs/utils";
import type { RegisterShipmentResponse, ShippingCarrier } from "./service.js";
import { TERMINAL_TRACKING_STATUSES, currentTrackingStatus } from "./tracking.js";
import type {
  InTransitShipment,
  ShipmentTrackingStatus,
  ShipmentTrackingUpdate,
  ShippingAnomalyReason,
  ShippingAnomalyRecord,
} from "./types.js";

const log = createLogger("payments:shipping:store", process.env.LOG_LEVEL ?? "info");

/** Persisted flag for one shipment. */
export interface ShipmentAnomalyFlag {
  reason: ShippingAnomalyReason;
  detectedAt: string;
}

/** Storage contract the detector depends on. */
export interface ShipmentStore {
  /** Every shipment whose latest carrier status is not terminal. */
  listInTransit(): Promise<InTransitShipment[]>;

  /**
   * Records an anomaly.
   *
   * @returns `true` when this is a new flag (first detection, or the reason
   *          changed since the last flag) and a notification should be sent;
   *          `false` when the same reason is already flagged.
   */
  flagAnomaly(record: ShippingAnomalyRecord, detectedAt: string): Promise<boolean>;

  /** Reads the current flag for an order, if any. */
  getFlag(orderId: string): Promise<ShipmentAnomalyFlag | null>;

  /** Clears the flag once the shipment moves again or reaches a terminal state. */
  clearFlag(orderId: string): Promise<void>;
}

/** Storage contract for merchant-submitted tracking numbers, keyed by order id. */
export interface ShipmentRegistry {
  /** Stores (or replaces) the registration for an order. */
  saveRegistration(registration: RegisterShipmentResponse): Promise<void>;

  /** Reads the registration for an order, if any. */
  getRegistration(orderId: string): Promise<RegisterShipmentResponse | null>;
}

/** In-memory shipment store used by default, in tests, and in local dev. */
export class InMemoryShipmentStore implements ShipmentStore {
  private readonly shipments = new Map<string, InTransitShipment>();
  private readonly flags = new Map<string, ShipmentAnomalyFlag>();

  /** Registers (or replaces) a shipment. */
  upsertShipment(shipment: InTransitShipment): void {
    this.shipments.set(shipment.orderId, {
      ...shipment,
      trackingEvents: [...shipment.trackingEvents],
    });
  }

  /**
   * Appends a carrier tracking event. Movement clears any existing flag — if the
   * package stalls again later, the detector flags it afresh instead of treating
   * it as the stale anomaly it already reported.
   */
  recordTrackingUpdate(orderId: string, update: ShipmentTrackingUpdate): void {
    const shipment = this.shipments.get(orderId);
    if (!shipment) return;

    shipment.trackingEvents = [...shipment.trackingEvents, update];
    if (!TERMINAL_TRACKING_STATUSES.includes(update.status)) {
      this.flags.delete(orderId);
    }
  }

  async listInTransit(): Promise<InTransitShipment[]> {
    return [...this.shipments.values()]
      .filter((shipment) => !TERMINAL_TRACKING_STATUSES.includes(currentTrackingStatus(shipment)))
      .map((shipment) => ({ ...shipment, trackingEvents: [...shipment.trackingEvents] }));
  }

  async flagAnomaly(record: ShippingAnomalyRecord, detectedAt: string): Promise<boolean> {
    const existing = this.flags.get(record.orderId);
    if (existing && existing.reason === record.flagReason) {
      return false;
    }
    this.flags.set(record.orderId, { reason: record.flagReason, detectedAt });
    return true;
  }

  async getFlag(orderId: string): Promise<ShipmentAnomalyFlag | null> {
    return this.flags.get(orderId) ?? null;
  }

  async clearFlag(orderId: string): Promise<void> {
    this.flags.delete(orderId);
  }
}

/** In-memory registration store used by default, in tests, and in local dev. */
export class InMemoryShipmentRegistry implements ShipmentRegistry {
  private readonly registrations = new Map<string, RegisterShipmentResponse>();

  async saveRegistration(registration: RegisterShipmentResponse): Promise<void> {
    this.registrations.set(registration.orderId, { ...registration });
  }

  async getRegistration(orderId: string): Promise<RegisterShipmentResponse | null> {
    const registration = this.registrations.get(orderId);
    return registration ? { ...registration } : null;
  }
}

let pool: Pool | null = null;

function getPool(): Pool {
  if (!pool) {
    const databaseUrl = process.env.DATABASE_URL ?? "postgresql://delego:delego@localhost:5432/delego";
    pool = new Pool({ connectionString: databaseUrl });
  }
  return pool;
}

export function _setPoolForTesting(testPool: Pool): void {
  pool = testPool;
}

export function _resetPoolForTesting(): void {
  pool = null;
}

interface InTransitRow extends QueryResultRow {
  order_id: string;
  carrier: string;
  tracking_number: string;
  shipped_at: Date;
  estimated_delivery_at: Date;
  buyer_id: string | null;
  merchant_id: string | null;
  tracking_events: { status: string; occurredAt: string }[];
}

interface FlagRow extends QueryResultRow {
  anomaly_reason: ShippingAnomalyReason;
  anomaly_detected_at: Date;
}

interface RegistrationRow extends QueryResultRow {
  order_id: string;
  carrier: ShippingCarrier;
  tracking_number: string;
  registered_at: Date;
}

const TRACKING_STATUSES: ReadonlySet<string> = new Set<ShipmentTrackingStatus>([
  "in_transit",
  "out_for_delivery",
  "delivered",
  "delivery_failed",
  "exception",
  "return_to_sender",
  "returned",
]);

/** Courier events may carry states the detector has no name for, e.g. `label_created`. */
function toTrackingStatus(status: string): ShipmentTrackingStatus {
  return TRACKING_STATUSES.has(status) ? (status as ShipmentTrackingStatus) : "in_transit";
}

function mapInTransitRow(row: InTransitRow): InTransitShipment {
  return {
    orderId: row.order_id,
    carrier: row.carrier,
    trackingNumber: row.tracking_number,
    shippedAt: row.shipped_at.toISOString(),
    estimatedDeliveryAt: row.estimated_delivery_at.toISOString(),
    buyerId: row.buyer_id ?? undefined,
    merchantId: row.merchant_id ?? undefined,
    trackingEvents: row.tracking_events.map((event) => ({
      status: toTrackingStatus(event.status),
      occurredAt: new Date(event.occurredAt).toISOString(),
    })),
  };
}

/**
 * PostgreSQL-backed shipment store. Shipments, registrations and flags live in
 * `shipments`; the tracking history is read from `courier_tracking_events`,
 * matched on carrier and tracking number (carriers are lowercase there).
 */
export class PostgresShipmentStore implements ShipmentStore, ShipmentRegistry {
  /** Registers (or replaces) a shipment and appends its tracking events. */
  async upsertShipment(shipment: InTransitShipment): Promise<void> {
    await getPool().query(
      `INSERT INTO shipments (
         order_id, carrier, tracking_number, shipped_at, estimated_delivery_at,
         buyer_id, merchant_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (order_id) DO UPDATE
       SET carrier = EXCLUDED.carrier,
           tracking_number = EXCLUDED.tracking_number,
           shipped_at = EXCLUDED.shipped_at,
           estimated_delivery_at = EXCLUDED.estimated_delivery_at,
           buyer_id = EXCLUDED.buyer_id,
           merchant_id = EXCLUDED.merchant_id,
           updated_at = NOW()`,
      [
        shipment.orderId,
        shipment.carrier,
        shipment.trackingNumber,
        shipment.shippedAt,
        shipment.estimatedDeliveryAt,
        shipment.buyerId ?? null,
        shipment.merchantId ?? null,
      ]
    );
    for (const event of shipment.trackingEvents) {
      await this.insertTrackingEvent(shipment.orderId, event, false);
    }
  }

  /**
   * Appends a carrier tracking event; a redelivered event is ignored. Movement
   * clears any existing flag, as in {@link InMemoryShipmentStore.recordTrackingUpdate}.
   * `description` and `location` have no column in `courier_tracking_events`
   * and are not stored.
   */
  async recordTrackingUpdate(orderId: string, update: ShipmentTrackingUpdate): Promise<void> {
    await this.insertTrackingEvent(
      orderId,
      update,
      !TERMINAL_TRACKING_STATUSES.includes(update.status)
    );
  }

  /** Inserts the event and, when asked, clears the flag in the same statement. */
  private async insertTrackingEvent(
    orderId: string,
    update: ShipmentTrackingUpdate,
    clearFlag: boolean
  ): Promise<void> {
    const occurredAt = new Date(update.occurredAt).toISOString();
    const idempotencyKey = createHash("sha256")
      .update(JSON.stringify([orderId, update.status, occurredAt]))
      .digest("hex");

    await getPool().query(
      `WITH inserted AS (
         INSERT INTO courier_tracking_events (
           carrier, tracking_number, idempotency_key, raw_status,
           normalized_status, event_timestamp
         )
         SELECT LOWER(carrier), tracking_number, $2::text, $3::text, $3::text, $4::timestamptz
         FROM shipments
         WHERE order_id = $1
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id
       )
       UPDATE shipments
       SET anomaly_reason = NULL,
           anomaly_detected_at = NULL,
           updated_at = NOW()
       WHERE order_id = $1
         AND $5::boolean
         AND EXISTS (SELECT 1 FROM inserted)`,
      [orderId, idempotencyKey, update.status, occurredAt, clearFlag]
    );
  }

  /**
   * Shipments that are registered but have no hand-off or estimated delivery
   * date yet are left out: the detector cannot measure them.
   */
  async listInTransit(): Promise<InTransitShipment[]> {
    const { rows } = await getPool().query<InTransitRow>(
      `SELECT s.order_id, s.carrier, s.tracking_number, s.shipped_at,
              s.estimated_delivery_at, s.buyer_id, s.merchant_id,
              COALESCE(t.events, '[]'::json) AS tracking_events
       FROM shipments s
       LEFT JOIN LATERAL (
         SELECT json_agg(
                  json_build_object('status', e.normalized_status, 'occurredAt', e.event_timestamp)
                  ORDER BY e.event_timestamp, e.created_at
                ) AS events,
                (array_agg(
                  e.normalized_status ORDER BY e.event_timestamp DESC, e.created_at DESC
                ))[1] AS latest_status
         FROM courier_tracking_events e
         WHERE e.carrier = LOWER(s.carrier)
           AND e.tracking_number = s.tracking_number
       ) t ON TRUE
       WHERE s.shipped_at IS NOT NULL
         AND s.estimated_delivery_at IS NOT NULL
         AND (t.latest_status IS NULL OR t.latest_status <> ALL ($1::text[]))
       ORDER BY s.shipped_at`,
      [[...TERMINAL_TRACKING_STATUSES]]
    );
    return rows.map(mapInTransitRow);
  }

  /**
   * Flags in a single conditional update, so concurrent scans notify once. A
   * flag older than the carrier's last update is stale and is raised afresh;
   * this covers events written to `courier_tracking_events` by other services.
   */
  async flagAnomaly(record: ShippingAnomalyRecord, detectedAt: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE shipments
       SET anomaly_reason = $2::text,
           anomaly_detected_at = $3::timestamptz,
           updated_at = NOW()
       WHERE order_id = $1
         AND (anomaly_reason IS DISTINCT FROM $2::text
              OR anomaly_detected_at < $4::timestamptz)`,
      [record.orderId, record.flagReason, detectedAt, record.lastUpdateTimestamp]
    );
    return (rowCount ?? 0) > 0;
  }

  async getFlag(orderId: string): Promise<ShipmentAnomalyFlag | null> {
    const { rows } = await getPool().query<FlagRow>(
      `SELECT anomaly_reason, anomaly_detected_at
       FROM shipments
       WHERE order_id = $1 AND anomaly_reason IS NOT NULL`,
      [orderId]
    );
    if (!rows[0]) return null;
    return {
      reason: rows[0].anomaly_reason,
      detectedAt: rows[0].anomaly_detected_at.toISOString(),
    };
  }

  async clearFlag(orderId: string): Promise<void> {
    await getPool().query(
      `UPDATE shipments
       SET anomaly_reason = NULL, anomaly_detected_at = NULL, updated_at = NOW()
       WHERE order_id = $1`,
      [orderId]
    );
  }

  async saveRegistration(registration: RegisterShipmentResponse): Promise<void> {
    await getPool().query(
      `INSERT INTO shipments (order_id, carrier, tracking_number, registered_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (order_id) DO UPDATE
       SET carrier = EXCLUDED.carrier,
           tracking_number = EXCLUDED.tracking_number,
           registered_at = EXCLUDED.registered_at,
           updated_at = NOW()`,
      [
        registration.orderId,
        registration.carrier,
        registration.trackingNumber,
        registration.registeredAt,
      ]
    );
  }

  async getRegistration(orderId: string): Promise<RegisterShipmentResponse | null> {
    const { rows } = await getPool().query<RegistrationRow>(
      `SELECT order_id, carrier, tracking_number, registered_at
       FROM shipments
       WHERE order_id = $1 AND registered_at IS NOT NULL`,
      [orderId]
    );
    if (!rows[0]) return null;
    return {
      orderId: rows[0].order_id,
      carrier: rows[0].carrier,
      trackingNumber: rows[0].tracking_number,
      status: "registered",
      registeredAt: rows[0].registered_at.toISOString(),
    };
  }
}

let store: ShipmentStore = new InMemoryShipmentStore();
let registry: ShipmentRegistry = new InMemoryShipmentRegistry();

/** Current shipment store (in-memory unless {@link setShipmentStore} replaced it). */
export function getShipmentStore(): ShipmentStore {
  return store;
}

/** Swaps the backing store (production wiring, or a test double). */
export function setShipmentStore(next: ShipmentStore): void {
  store = next;
}

/** Current registration store, used by the merchant shipment routes. */
export function getShipmentRegistry(): ShipmentRegistry {
  return registry;
}

/** Switches shipments and registrations to the PostgreSQL backend. */
export function enablePostgresShipmentStore(): void {
  const next = new PostgresShipmentStore();
  store = next;
  registry = next;
  log.info("Shipment store switched to PostgreSQL backend");
}

/** Resets to fresh in-memory stores and returns the shipment store, for tests and local dev. */
export function resetShipmentStore(): InMemoryShipmentStore {
  const next = new InMemoryShipmentStore();
  store = next;
  registry = new InMemoryShipmentRegistry();
  return next;
}

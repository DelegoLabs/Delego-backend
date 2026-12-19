-- Migration: 20261219_shipments
-- Issue #799 — Postgres-backed ShipmentStore
-- Description: Persists the payments service's shipments: merchant-registered
--              tracking numbers, the hand-off details the shipping exception
--              detector measures from, and the anomaly it last flagged.
--              Tracking history stays in courier_tracking_events, matched on
--              (LOWER(carrier), tracking_number).

BEGIN;

CREATE TABLE IF NOT EXISTS shipments (
    order_id              VARCHAR(128)  PRIMARY KEY,
    carrier               VARCHAR(32)   NOT NULL,
    tracking_number       VARCHAR(128)  NOT NULL,
    -- Set when a merchant registers the tracking number.
    registered_at         TIMESTAMPTZ,
    -- NULL until known; the detector skips shipments without both dates.
    shipped_at            TIMESTAMPTZ,
    estimated_delivery_at TIMESTAMPTZ,
    buyer_id              VARCHAR(128),
    merchant_id           VARCHAR(128),
    anomaly_reason        VARCHAR(32)
                            CHECK (anomaly_reason IN ('stalled_transit', 'return_to_sender', 'delivery_failed')),
    anomaly_detected_at   TIMESTAMPTZ,
    created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

COMMIT;

/**
 * CDC metrics registry.
 *
 * Tracks the `CDCMetrics` snapshot surfaced by the monitoring dashboard and
 * optionally persists periodic snapshots to `cdc_metric_snapshots` so lag /
 * throughput history survives connector restarts.
 */

import type { CDCConnectorKind, CDCMetrics } from "@delegolabs/types";
import { createLogger, type Logger } from "@delegolabs/utils";

export interface CdcMetricsState {
  eventsProcessed: number;
  eventsPerSecond: number;
  lagMs: number;
  lastEventAt: string;
  status: "running" | "stopped" | "error";
  errors: Array<{ timestamp: string; error: string }>;
}

export interface CdcMetrics {
  /** Record progress (events processed + current lag). */
  record(eventsProcessed: number, lagMs: number, lastEventAt: string): void;
  /** Record a pipeline error. */
  recordError(error: string): void;
  setStatus(status: "running" | "stopped" | "error"): void;
  /** Produce the current `CDCMetrics` snapshot. */
  snapshot(connector: CDCConnectorKind): CDCMetrics;
  /** Exponential-window rate, exposed for callers/tests. */
  getEventsPerSecond(): number;
}

export function createCdcMetrics(log?: Logger): CdcMetrics {
  const logger = log ?? createLogger("cdc:metrics", process.env.LOG_LEVEL ?? "info");

  let eventsProcessed = 0;
  let lagMs = 0;
  let lastEventAt = "";
  let status: CdcMetricsState["status"] = "stopped";
  const errors: CdcMetricsState["errors"] = [];

  // Sliding-window rate estimation (5s window derived from event timestamps).
  const rateWindowMs = 5000;
  const eventTimes: number[] = [];

  return {
    record(processed, lag, lastEvent) {
      eventsProcessed += processed;
      const now = Date.now();
      for (let i = 0; i < processed; i++) {
        eventTimes.push(now);
      }
      const cutoff = now - rateWindowMs;
      while (eventTimes.length && eventTimes[0] < cutoff) {
        eventTimes.shift();
      }
      lagMs = lag;
      lastEventAt = lastEvent;
    },

    recordError(error: string) {
      errors.push({ timestamp: new Date().toISOString(), error });
      if (errors.length > 100) errors.shift();
      logger.error("CDC error", { error });
    },

    setStatus(s) {
      status = s;
    },

    snapshot(connector) {
      return {
        connector,
        status,
        eventsProcessed,
        eventsPerSecond: Math.round((eventTimes.length / rateWindowMs) * 1000),
        lagMs,
        lastEventAt,
        errors: [...errors],
      };
    },

    getEventsPerSecond() {
      return Math.round((eventTimes.length / rateWindowMs) * 1000);
    },
  };
}

/** Formats the metrics in Prometheus text exposition format for a /metrics endpoint. */
export function renderCdcPrometheus(metrics: CDCMetrics): string {
  const lines: string[] = [];
  lines.push(`# TYPE delego_cdc_status gauge`);
  lines.push(`delego_cdc_status{connector="${metrics.connector}"} ${metrics.status === "running" ? 1 : 0}`);
  lines.push(`# TYPE delego_cdc_events_processed counter`);
  lines.push(`delego_cdc_events_processed ${metrics.eventsProcessed}`);
  lines.push(`# TYPE delego_cdc_events_per_second gauge`);
  lines.push(`delego_cdc_events_per_second ${metrics.eventsPerSecond}`);
  lines.push(`# TYPE delego_cdc_lag_ms gauge`);
  lines.push(`delego_cdc_lag_ms ${metrics.lagMs}`);
  lines.push(`# TYPE delego_cdc_errors counter`);
  lines.push(`delego_cdc_errors ${metrics.errors.length}`);
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Soroban ledger lag
// ---------------------------------------------------------------------------

export const DEFAULT_LEDGER_LAG_WARN_THRESHOLD = 100;
export const DEFAULT_LEDGER_LAG_WARN_INTERVAL_MS = 60_000;

/** Warning threshold in ledgers (env: CDC_LEDGER_LAG_WARN_THRESHOLD). */
export function getLedgerLagWarnThreshold(): number {
  const raw = Number.parseInt(process.env.CDC_LEDGER_LAG_WARN_THRESHOLD ?? "", 10);
  return Number.isInteger(raw) && raw >= 0 ? raw : DEFAULT_LEDGER_LAG_WARN_THRESHOLD;
}

export interface LedgerLagSample {
  contractId: string;
  /** Latest ledger sequence reported by the Stellar network. */
  latestLedger: number;
  /** Last ledger sequence the indexer has checkpointed. */
  checkpointLedger: number;
  /** max(0, latestLedger - checkpointLedger). */
  lag: number;
  thresholdExceeded: boolean;
  observedAt: string;
}

export interface LedgerLagGaugeOptions {
  /** Lag (in ledgers) above which a warning is logged. Defaults to env / 100. */
  thresholdLedgers?: number;
  /** Minimum gap between repeat warnings while lag stays above threshold. */
  warnIntervalMs?: number;
  logger?: Logger;
  now?: () => number;
}

export interface LedgerLagGauge {
  readonly thresholdLedgers: number;
  /** Set the gauge for a contract and log if above threshold. */
  observe(contractId: string, latestLedger: number, checkpointLedger: number): LedgerLagSample;
  get(contractId: string): LedgerLagSample | undefined;
  all(): LedgerLagSample[];
  reset(): void;
}

export function computeLedgerLag(latestLedger: number, checkpointLedger: number): number {
  if (!Number.isFinite(latestLedger) || !Number.isFinite(checkpointLedger)) return 0;
  return Math.max(0, Math.floor(latestLedger) - Math.floor(checkpointLedger));
}

export function createLedgerLagGauge(options: LedgerLagGaugeOptions = {}): LedgerLagGauge {
  const logger = options.logger ?? createLogger("cdc:ledger-lag", process.env.LOG_LEVEL ?? "info");
  const thresholdLedgers = options.thresholdLedgers ?? getLedgerLagWarnThreshold();
  const warnIntervalMs = options.warnIntervalMs ?? DEFAULT_LEDGER_LAG_WARN_INTERVAL_MS;
  const now = options.now ?? Date.now;

  const samples = new Map<string, LedgerLagSample>();
  const lastWarnAt = new Map<string, number>();

  return {
    thresholdLedgers,

    observe(contractId, latestLedger, checkpointLedger) {
      const lag = computeLedgerLag(latestLedger, checkpointLedger);
      const thresholdExceeded = lag > thresholdLedgers;
      const ts = now();
      const sample: LedgerLagSample = {
        contractId,
        latestLedger,
        checkpointLedger,
        lag,
        thresholdExceeded,
        observedAt: new Date(ts).toISOString(),
      };
      const previous = samples.get(contractId);
      samples.set(contractId, sample);

      if (thresholdExceeded) {
        const last = lastWarnAt.get(contractId);
        // Warn on crossing the threshold, then at most once per interval.
        if (!previous?.thresholdExceeded || last === undefined || ts - last >= warnIntervalMs) {
          lastWarnAt.set(contractId, ts);
          logger.warn("Soroban indexer ledger lag above threshold", {
            contractId,
            lag,
            thresholdLedgers,
            latestLedger,
            checkpointLedger,
          });
        }
      } else if (previous?.thresholdExceeded) {
        lastWarnAt.delete(contractId);
        logger.info("Soroban indexer ledger lag recovered", { contractId, lag, thresholdLedgers });
      }

      return sample;
    },

    get(contractId) {
      return samples.get(contractId);
    },

    all() {
      return [...samples.values()];
    },

    reset() {
      samples.clear();
      lastWarnAt.clear();
    },
  };
}

let defaultLedgerLagGauge: LedgerLagGauge | undefined;

/** Process-wide gauge shared by indexers and the /metrics endpoint. */
export function getDefaultLedgerLagGauge(): LedgerLagGauge {
  if (!defaultLedgerLagGauge) defaultLedgerLagGauge = createLedgerLagGauge();
  return defaultLedgerLagGauge;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Prometheus text for the ledger lag gauge. */
export function renderLedgerLagPrometheus(gauge: LedgerLagGauge): string {
  const lines: string[] = [
    `# HELP delego_cdc_soroban_ledger_lag Ledgers between the latest Stellar ledger and the last indexed checkpoint`,
    `# TYPE delego_cdc_soroban_ledger_lag gauge`,
  ];
  for (const s of gauge.all()) {
    lines.push(`delego_cdc_soroban_ledger_lag{contract_id="${escapeLabel(s.contractId)}"} ${s.lag}`);
  }
  lines.push(`# TYPE delego_cdc_soroban_ledger_lag_threshold gauge`);
  lines.push(`delego_cdc_soroban_ledger_lag_threshold ${gauge.thresholdLedgers}`);
  return lines.join("\n") + "\n";
}

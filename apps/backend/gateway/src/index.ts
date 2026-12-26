/**
 * @delegolabs/gateway — API entry point
 * Routes external requests to internal services.
 */
// Must stay the first import: initialises Sentry before other modules load (Issue #10).
import { sentryConfig } from "./instrument.js";
import { createLogger, initTelemetry, startHttpServer, corsMiddleware, securityHeadersMiddleware, ServiceMetricsRegistry } from "@delegolabs/utils";
import { registerRoutes } from "../routes/index.js";
import { bodyLimitMiddleware, getBodyLimitConfig, parseJsonLimit } from "../routes/api-v1.js";
import { courierWebhookBodyCapture } from "../routes/webhookBody.js";
import { rateLimitMiddleware } from "../middleware/rateLimit.js";
import {
  DEFAULT_MAX_FINGERPRINT_BODY_BYTES,
  idempotencyBodyCapture,
  idempotencyMiddleware,
} from "../middleware/idempotency.js";
import { requestIdMiddleware } from "../middleware/requestId.js";
import { compressionMiddleware } from "../middleware/compression.js";
import { openApiValidationMiddleware } from "../middleware/openApiValidation.js";
import { requestResponseLoggingMiddleware } from "./logging/middleware.js";
import { startLogPruning } from "./logging/logStore.js";
import { raspMiddleware } from "../middleware/rasp.js";
import { versionNegotiationMiddleware } from "./middleware/versioning.js";
import { metricsMiddleware } from "./metrics.js";
import { killSwitchMiddleware } from "../middleware/killSwitch.js";
import { getEmergencyKillSwitchService } from "./emergency/killSwitch.js";
import { startSessionRevocationListener } from "./auth/sessionRevocation.js";
import { registerGracefulShutdown } from "./shutdown.js";
import { startMetricsSampling, adaptiveRateLimitingMiddleware } from "./rateLimit/adaptive.js";
import { initializeDbMetrics } from "./db.js";
import { withSentryMiddleware, withSentryRoutes, type Middleware } from "./observability/sentryRequest.js";
import { startBulkCatalogImportWorker } from "./catalog/bulkImport/queue.js";
import { validateRequest } from "./middleware/validateRequest.js";

const SERVICE_NAME = "gateway";
const DEFAULT_PORT = 3000;

const nodeEnv = process.env.NODE_ENV ?? "development";
const logLevel = process.env.LOG_LEVEL ?? "info";
const log = createLogger(SERVICE_NAME, logLevel);

// Distributed tracing (Issue #307): enabled when OTEL_EXPORTER_OTLP_ENDPOINT is set.
void initTelemetry(SERVICE_NAME).catch((err: unknown) =>
  log.warn("Telemetry init failed", { error: err instanceof Error ? err.message : String(err) })
);
if (sentryConfig) {
  log.info("Sentry enabled", {
    environment: sentryConfig.environment,
    tracesSampleRate: sentryConfig.tracesSampleRate,
  });
} else {
  log.info("Sentry disabled (SENTRY_DSN not set)");
}

const port = Number(process.env.GATEWAY_PORT ?? DEFAULT_PORT);

log.info("Starting gateway", { port, nodeEnv, logLevel });

// Start emergency kill-switch subscriber
getEmergencyKillSwitchService().start().catch((err) => {
  log.warn("Failed to initialize emergency kill-switch service", { error: err.message });
});

// Keep per-user JWT revocation cutoffs in sync across gateway replicas.
startSessionRevocationListener().catch((err) => {
  log.warn("Failed to initialize session revocation listener", {
    error: err instanceof Error ? err.message : String(err),
  });
});

// Initialize database query latency metrics (Issue #387)
const metricsRegistry = new ServiceMetricsRegistry();
initializeDbMetrics(metricsRegistry);

startMetricsSampling();
startLogPruning();

// Bulk CSV catalog imports run in-process; disable on API-only replicas with
// ENABLE_CATALOG_IMPORT_WORKER=false and run a dedicated worker deployment.
const catalogImportWorker =
  process.env.ENABLE_CATALOG_IMPORT_WORKER !== "false" ? startBulkCatalogImportWorker() : null;
process.once("SIGTERM", () => {
  void catalogImportWorker?.close();
});

const server = startHttpServer({
  port,
  serviceName: SERVICE_NAME,
  // Sentry wrappers report errors, then hand them back to the router's existing
  // error responses. They are no-ops when SENTRY_DSN is unset.
  middleware: withSentryMiddleware([
    metricsMiddleware(),
    requestIdMiddleware(),
    corsMiddleware(),
    securityHeadersMiddleware(),
    killSwitchMiddleware() as unknown as Middleware,
    raspMiddleware(),
    // Version negotiation must run before auth and rate-limiting so that
    // sunset versions get 410 Gone before any further processing.
    versionNegotiationMiddleware(),
    // Version negotiation must run before auth and rate-limiting so that
    // sunset versions get 410 Gone before any further processing.
    versionNegotiationMiddleware(),
    // Hashes bodies sent with an Idempotency-Key and leaves them readable. Must run
    // before any middleware drains the stream (Issue #834).
    idempotencyBodyCapture({
      maxBodyBytes: Math.max(
        DEFAULT_MAX_FINGERPRINT_BODY_BYTES,
        parseJsonLimit(getBodyLimitConfig().jsonLimit),
      ),
    }),
    // Buffers courier webhook bodies before any middleware drains the stream (Issue #577).
    courierWebhookBodyCapture(),
    bodyLimitMiddleware(),
    // OpenAPI request validation - validates path, query, and body parameters
    validateRequest(),
    openApiValidationMiddleware({
      validateResponses: process.env.GATEWAY_VALIDATE_RESPONSES === "true",
    }),
    adaptiveRateLimitingMiddleware() as unknown as Middleware,
    rateLimitMiddleware(),
    // Deduplicates retried mutations (Issue #380): must wrap route handlers,
    // so it runs after auth/rate-limiting and before response capture points.
    idempotencyMiddleware(),
    compressionMiddleware(),
    requestResponseLoggingMiddleware(),
  ]),
  routes: withSentryRoutes(registerRoutes()),
});

registerGracefulShutdown(server);

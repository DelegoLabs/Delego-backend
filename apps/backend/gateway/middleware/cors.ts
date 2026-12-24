import type { IncomingMessage, ServerResponse } from "node:http";
import { createLogger } from "@delegolabs/utils";
import { getRequestContext } from "./requestId.js";

const log = createLogger("gateway");

export interface CorsRejectionLog {
  requestId: string;
  origin: string;
  path: string;
  rejectedAt: string;
}

export interface CorsOptions {
  credentials?: boolean;
}

/** Apply CORS headers for browser clients; logs origins that are rejected. */
export function applyCors(req: IncomingMessage, res: ServerResponse, options: CorsOptions = {}): void {
  const allowed = (process.env.CORS_ORIGIN?.split(",") ?? ["http://localhost:3001"])
    .map((origin) => origin.trim())
    .filter(Boolean);
  const requestOrigin = req.headers.origin ?? "";
  const isCredentialed =
    options.credentials === true ||
    Boolean(req.headers.cookie) ||
    req.headers["access-control-request-credentials"] === "true";

  const explicitlyAllowed = requestOrigin !== "" && allowed.includes(requestOrigin);
  const allowWildcard = allowed.includes("*") && !isCredentialed;

  res.setHeader("Vary", "Origin");

  if (explicitlyAllowed) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    if (options.credentials) {
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
  } else if (allowWildcard && requestOrigin) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else if (requestOrigin) {
    logRejectedOrigin(req, requestOrigin);
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Correlation-ID");
  res.setHeader("Access-Control-Expose-Headers", "X-Correlation-ID");

  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Max-Age", "600");
    res.statusCode = 204;
    res.end();
  }
}

function logRejectedOrigin(req: IncomingMessage, origin: string): void {
  const entry: CorsRejectionLog = {
    requestId: getRequestContext(req)?.requestId ?? "unknown",
    origin,
    path: (req.url ?? "").split("?")[0],
    rejectedAt: new Date().toISOString(),
  };
  log.warn("CORS origin rejected", { ...entry });
}

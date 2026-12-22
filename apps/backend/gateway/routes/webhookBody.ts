/**
 * Raw body capture for courier webhooks (Issue #577).
 *
 * The gateway chain attaches body listeners (bodyLimitMiddleware) and awaits
 * Redis before routes run, so the request stream is already drained when the
 * route handler runs. This middleware must be mounted before
 * bodyLimitMiddleware. It buffers the exact bytes for the HMAC check.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export const COURIER_WEBHOOK_PREFIX = "/api/v1/courier/webhooks/";
export const COURIER_WEBHOOK_BODY_LIMIT_BYTES = 100 * 1024;

const captured = new WeakMap<IncomingMessage, Buffer>();

/** The raw bytes captured for this request, if the middleware ran. */
export function getCapturedBody(req: IncomingMessage): Buffer | undefined {
  return captured.get(req);
}

const noop = (): void => {};

/**
 * Stops reading immediately, sends 413 with `Connection: close`, and destroys
 * the request stream once the response is flushed (destroying first would tear
 * down the shared socket before the 413 reaches the client).
 */
function tooLarge(req: IncomingMessage, res: ServerResponse): void {
  // Late socket errors (ECONNRESET after destroy) must not become uncaught.
  if (req.listenerCount("error") === 0) req.on("error", noop);
  req.pause();

  let destroyed = false;
  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    req.destroy();
  };

  if (res.headersSent || res.writableEnded) {
    destroy();
    return;
  }
  res.once("finish", destroy);
  res.once("close", destroy);
  res.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
  res.end(
    JSON.stringify({
      data: null,
      error: { code: "PAYLOAD_TOO_LARGE", message: "Request body exceeds the size limit" },
    }),
  );
}

export function courierWebhookBodyCapture(
  limitBytes: number = COURIER_WEBHOOK_BODY_LIMIT_BYTES,
) {
  return (req: IncomingMessage, res: ServerResponse, next: (err?: unknown) => void): void => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const isCarrierPath =
      pathname.startsWith(COURIER_WEBHOOK_PREFIX) &&
      pathname.length > COURIER_WEBHOOK_PREFIX.length &&
      !pathname.slice(COURIER_WEBHOOK_PREFIX.length).includes("/");
    if ((req.method ?? "GET").toUpperCase() !== "POST" || !isCarrierPath) {
      next();
      return;
    }

    const declared = Number.parseInt(String(req.headers["content-length"] ?? ""), 10);
    if (Number.isFinite(declared) && declared > limitBytes) {
      tooLarge(req, res);
      return;
    }

    let chunks: Buffer[] = [];
    let size = 0;
    let done = false;

    const cleanup = (): void => {
      done = true;
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("close", onClose);
    };

    function onData(chunk: Buffer | string): void {
      if (done) return;
      // Count encoded bytes, not characters: a string chunk (setEncoding) of
      // multi-byte UTF-8 is longer on the wire than its .length.
      const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (size + buffer.length > limitBytes) {
        cleanup();
        chunks = [];
        tooLarge(req, res);
        return;
      }
      size += buffer.length;
      chunks.push(buffer);
    }

    function onEnd(): void {
      if (done) return;
      const body = Buffer.concat(chunks, size);
      cleanup();
      chunks = [];
      captured.set(req, body);
      next();
    }

    function onError(): void {
      if (done) return;
      cleanup();
      chunks = [];
      req.on("error", noop);
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: null,
          error: { code: "INVALID_PAYLOAD", message: "Could not read request body" },
        }),
      );
    }

    // Client went away before 'end': drop buffers and listeners, nothing to answer.
    function onClose(): void {
      if (done) return;
      cleanup();
      chunks = [];
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  };
}
// END-OF-FILE-MARKER

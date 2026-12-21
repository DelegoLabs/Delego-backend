/**
 * Unit tests for the courier webhook raw body capture middleware (Issue #577).
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  COURIER_WEBHOOK_BODY_LIMIT_BYTES,
  courierWebhookBodyCapture,
  getCapturedBody,
} from "./webhookBody.js";

type MockReq = IncomingMessage & { destroy: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> };

function makeReq(url: string, headers: Record<string, string> = {}): MockReq {
  const req = new EventEmitter() as MockReq;
  req.method = "POST";
  req.url = url;
  req.headers = headers;
  req.pause = vi.fn(() => req);
  req.destroy = vi.fn(() => req);
  return req;
}

type MockRes = ServerResponse & { statusCode: number; body: string; headers: Record<string, string> };

function makeRes(): MockRes {
  const res = new EventEmitter() as MockRes;
  Object.assign(res, {
    statusCode: 0,
    body: "",
    headers: {},
    headersSent: false,
    writableEnded: false,
    writeHead(status: number, headers?: Record<string, string>) {
      this.statusCode = status;
      this.headersSent = true;
      if (headers) Object.assign(this.headers, headers);
      return this;
    },
    end(chunk?: string) {
      if (chunk !== undefined) this.body = chunk;
      this.writableEnded = true;
    },
  });
  return res;
}

const URL_OK = "/api/v1/courier/webhooks/fedex";

function ourListenerCounts(req: IncomingMessage) {
  return {
    data: req.listenerCount("data"),
    end: req.listenerCount("end"),
    close: req.listenerCount("close"),
  };
}

describe("courierWebhookBodyCapture", () => {
  it("control: captures the exact bytes for a carrier path and calls next once", () => {
    const req = makeReq(URL_OK);
    const next = vi.fn();
    courierWebhookBodyCapture()(req, makeRes(), next);
    req.emit("data", Buffer.from('{"a":'));
    req.emit("data", Buffer.from("1}"));
    req.emit("end");
    expect(next).toHaveBeenCalledTimes(1);
    expect(getCapturedBody(req)?.toString("utf8")).toBe('{"a":1}');
  });

  it("removes all body listeners after a successful capture", () => {
    const req = makeReq(URL_OK);
    courierWebhookBodyCapture()(req, makeRes(), vi.fn());
    req.emit("data", Buffer.from("{}"));
    req.emit("end");
    expect(ourListenerCounts(req)).toEqual({ data: 0, end: 0, close: 0 });
    expect(req.listenerCount("error")).toBe(0);
  });

  it("responds 400 and does not advance when the request errors before end", () => {
    const req = makeReq(URL_OK);
    const res = makeRes();
    const next = vi.fn();
    courierWebhookBodyCapture()(req, res, next);
    req.emit("data", Buffer.from("{"));
    req.emit("error", new Error("aborted"));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe("INVALID_PAYLOAD");
    expect(next).not.toHaveBeenCalled();
    expect(ourListenerCounts(req)).toEqual({ data: 0, end: 0, close: 0 });
    // A late second socket error is swallowed rather than thrown.
    expect(() => req.emit("error", new Error("ECONNRESET"))).not.toThrow();
  });

  it("does not buffer paths with extra segments after the carrier", () => {
    const req = makeReq("/api/v1/courier/webhooks/fedex/extra");
    const next = vi.fn();
    courierWebhookBodyCapture()(req, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.listenerCount("data")).toBe(0);
  });

  it("drops buffers and listeners when the client disconnects before end", () => {
    const req = makeReq(URL_OK);
    const res = makeRes();
    const next = vi.fn();
    courierWebhookBodyCapture()(req, res, next);
    req.emit("data", Buffer.from("partial"));
    req.emit("close");
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(0);
    expect(ourListenerCounts(req)).toEqual({ data: 0, end: 0, close: 0 });
  });
});

describe("courierWebhookBodyCapture — oversized payloads (413)", () => {
  it("defaults to a 100 KiB limit", () => {
    expect(COURIER_WEBHOOK_BODY_LIMIT_BYTES).toBe(100 * 1024);
  });

  it("rejects on declared Content-Length without attaching listeners", () => {
    const req = makeReq(URL_OK, { "content-length": "11" });
    const res = makeRes();
    const next = vi.fn();
    courierWebhookBodyCapture(10)(req, res, next);
    expect(res.statusCode).toBe(413);
    expect(res.headers.Connection).toBe("close");
    expect(JSON.parse(res.body).error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(req.pause).toHaveBeenCalled();
    expect(req.listenerCount("data")).toBe(0);
    expect(next).not.toHaveBeenCalled();
  });

  it("accepts a body of exactly limitBytes", () => {
    const req = makeReq(URL_OK);
    const res = makeRes();
    const next = vi.fn();
    courierWebhookBodyCapture(10)(req, res, next);
    req.emit("data", Buffer.alloc(4, 0x61));
    req.emit("data", Buffer.alloc(6, 0x62));
    req.emit("end");
    expect(next).toHaveBeenCalledTimes(1);
    expect(getCapturedBody(req)).toHaveLength(10);
    expect(res.statusCode).toBe(0);
  });

  it("aborts on the chunk that crosses the limit by a single byte", () => {
    const req = makeReq(URL_OK);
    const res = makeRes();
    const next = vi.fn();
    courierWebhookBodyCapture(10)(req, res, next);
    req.emit("data", Buffer.alloc(10));
    expect(res.statusCode).toBe(0);
    req.emit("data", Buffer.alloc(1));

    expect(res.statusCode).toBe(413);
    expect(req.pause).toHaveBeenCalledTimes(1);
    expect(ourListenerCounts(req)).toEqual({ data: 0, end: 0, close: 0 });

    // Stream is destroyed as soon as the 413 is flushed, exactly once.
    expect(req.destroy).not.toHaveBeenCalled();
    res.emit("finish");
    res.emit("close");
    expect(req.destroy).toHaveBeenCalledTimes(1);

    // Late data/end after abort never reaches the route or the capture map.
    req.emit("data", Buffer.alloc(1000));
    req.emit("end");
    expect(next).not.toHaveBeenCalled();
    expect(getCapturedBody(req)).toBeUndefined();
  });

  it("aborts with a single oversized first chunk before buffering any of it", () => {
    const req = makeReq(URL_OK);
    const res = makeRes();
    courierWebhookBodyCapture(1024)(req, res, vi.fn());
    req.emit("data", Buffer.alloc(1024 * 1024));
    expect(res.statusCode).toBe(413);
    res.emit("finish");
    expect(req.destroy).toHaveBeenCalledTimes(1);
  });

  it("counts UTF-8 bytes, not characters, for string chunks", () => {
    // "€" is 3 bytes in UTF-8: 4 chars = 12 bytes > 10-byte limit.
    const req = makeReq(URL_OK);
    const res = makeRes();
    const next = vi.fn();
    courierWebhookBodyCapture(10)(req, res, next);
    req.emit("data", "€€€€");
    expect(res.statusCode).toBe(413);
    expect(next).not.toHaveBeenCalled();
  });

  it("accepts multi-byte content that lands exactly on the limit", () => {
    // 3 × "€" (9 bytes) + "a" (1 byte) = 10 bytes.
    const req = makeReq(URL_OK);
    const next = vi.fn();
    courierWebhookBodyCapture(10)(req, makeRes(), next);
    req.emit("data", "€€€a");
    req.emit("end");
    expect(next).toHaveBeenCalledTimes(1);
    expect(getCapturedBody(req)?.toString("utf8")).toBe("€€€a");
  });

  it("aborts when a multi-byte character is split across the limit boundary", () => {
    const euro = Buffer.from("€", "utf8"); // e2 82 ac
    const req = makeReq(URL_OK);
    const res = makeRes();
    courierWebhookBodyCapture(10)(req, res, vi.fn());
    req.emit("data", Buffer.concat([Buffer.alloc(8, 0x61), euro.subarray(0, 2)])); // 10 bytes
    expect(res.statusCode).toBe(0);
    req.emit("data", euro.subarray(2)); // 11th byte
    expect(res.statusCode).toBe(413);
  });

  it("destroys immediately if a response was already sent", () => {
    const req = makeReq(URL_OK);
    const res = makeRes();
    courierWebhookBodyCapture(1)(req, res, vi.fn());
    (res as unknown as { headersSent: boolean }).headersSent = true;
    req.emit("data", Buffer.alloc(2));
    expect(req.destroy).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(0);
  });

  it("swallows socket errors emitted after the abort", () => {
    const req = makeReq(URL_OK);
    const res = makeRes();
    courierWebhookBodyCapture(1)(req, res, vi.fn());
    req.emit("data", Buffer.alloc(2));
    res.emit("finish");
    expect(() => req.emit("error", new Error("ECONNRESET"))).not.toThrow();
    expect(res.statusCode).toBe(413);
  });

  it("does not accumulate listeners across many oversized requests", () => {
    for (let i = 0; i < 50; i++) {
      const req = makeReq(URL_OK);
      const res = makeRes();
      courierWebhookBodyCapture(1)(req, res, vi.fn());
      req.emit("data", Buffer.alloc(2));
      expect(ourListenerCounts(req)).toEqual({ data: 0, end: 0, close: 0 });
      expect(req.listenerCount("error")).toBe(1); // the no-op guard only
    }
  });
});
// END-OF-FILE-MARKER

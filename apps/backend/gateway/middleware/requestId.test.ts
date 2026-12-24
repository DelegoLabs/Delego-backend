import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { getRequestContext, requestIdMiddleware } from "./requestId.js";

interface MockResponse extends ServerResponse {
  headers: Record<string, string>;
}

function makeReq(headers: Record<string, string | string[] | undefined> = {}): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage;
  req.headers = headers;
  return req;
}

function makeRes(): MockResponse {
  const headers: Record<string, string> = {};
  const res = new EventEmitter() as unknown as MockResponse;
  res.headers = headers;
  res.setHeader = ((name: string, value: string | number | readonly string[]) => {
    headers[name.toLowerCase()] = String(value);
    return res;
  }) as MockResponse["setHeader"];
  res.getHeader = ((name: string) => headers[name.toLowerCase()]) as MockResponse["getHeader"];
  return res;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function run(headers: Record<string, string | string[] | undefined> = {}) {
  const req = makeReq(headers);
  const res = makeRes();
  const next = vi.fn();
  requestIdMiddleware()(req, res, next);
  return { req, res, next, requestId: res.headers["x-request-id"] };
}

describe("requestIdMiddleware", () => {
  it("propagates a valid forwarded X-Request-Id to the response and request context", () => {
    const { req, res, next, requestId } = run({ "x-request-id": "client-supplied-id_1.0:2" });

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith();
    expect(requestId).toBe("client-supplied-id_1.0:2");
    expect(res.getHeader("X-Request-Id")).toBe("client-supplied-id_1.0:2");
    expect(getRequestContext(req)).toMatchObject({ requestId: "client-supplied-id_1.0:2" });
    expect(getRequestContext(req)?.startedAt).toEqual(expect.any(Number));
  });

  it("propagates a valid UUID after trimming surrounding whitespace", () => {
    const uuid = "550e8400-e29b-41d4-a716-446655440000";
    const { req, requestId } = run({ "x-request-id": `  ${uuid}  ` });

    expect(requestId).toBe(uuid);
    expect(getRequestContext(req)?.requestId).toBe(uuid);
  });

  it("rejects an oversized X-Request-Id and generates a new UUID", () => {
    const oversized = "a".repeat(129);
    const { req, next, requestId } = run({ "x-request-id": oversized });

    expect(next).toHaveBeenCalledTimes(1);
    expect(requestId).toMatch(UUID_V4);
    expect(requestId).not.toBe(oversized);
    expect(getRequestContext(req)?.requestId).toBe(requestId);
  });

  it("accepts an X-Request-Id at the maximum allowed length", () => {
    const maxLength = "a".repeat(128);
    const { requestId } = run({ "x-request-id": maxLength });

    expect(requestId).toBe(maxLength);
  });

  it.each([
    ["CRLF header injection", "req-123\r\nX-Injected: yes"],
    ["newline injection", "req-123\nX-Injected: yes"],
    ["null byte", "req-123\u0000"],
    ["control characters", "req-123\u001f"],
    ["embedded spaces", "req 123"],
    ["non-ASCII characters", "req-é"],
    ["quotes and angle brackets", 'req-123"><script>'],
    ["duplicate header values", ["req-123", "req-456"]],
  ])("rejects an X-Request-Id with %s and generates a new UUID", (_label, value) => {
    const { req, next, requestId } = run({ "x-request-id": value });

    expect(next).toHaveBeenCalledTimes(1);
    expect(requestId).toMatch(UUID_V4);
    expect(getRequestContext(req)?.requestId).toBe(requestId);
  });

  it("generates a new UUID when no X-Request-Id header is present", () => {
    const first = run();
    const second = run();

    expect(first.next).toHaveBeenCalledTimes(1);
    expect(first.requestId).toMatch(UUID_V4);
    expect(second.requestId).toMatch(UUID_V4);
    expect(first.requestId).not.toBe(second.requestId);
    expect(getRequestContext(first.req)?.requestId).toBe(first.requestId);
    expect(getRequestContext(second.req)?.requestId).toBe(second.requestId);
  });

  it("generates a new UUID when the forwarded header is blank", () => {
    const { req, next, requestId } = run({ "x-request-id": "   " });

    expect(next).toHaveBeenCalledTimes(1);
    expect(requestId).toMatch(UUID_V4);
    expect(getRequestContext(req)?.requestId).toBe(requestId);
  });

  it("returns undefined context for requests the middleware has not processed", () => {
    expect(getRequestContext(makeReq())).toBeUndefined();
  });
});

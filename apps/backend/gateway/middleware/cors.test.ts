import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyCors, type CorsOptions } from "./cors.js";
import { requestIdMiddleware } from "./requestId.js";

interface MockResponse extends ServerResponse {
  headers: Record<string, string>;
  ended: boolean;
}

function makeReq(headers: Record<string, string | string[] | undefined> = {}, method = "GET", url = "/api/v1/delegations?limit=10"): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage;
  req.headers = headers;
  req.method = method;
  req.url = url;
  return req;
}

function makeRes(): MockResponse {
  const headers: Record<string, string> = {};
  const res = new EventEmitter() as unknown as MockResponse;
  res.headers = headers;
  res.statusCode = 200;
  res.ended = false;
  res.setHeader = ((name: string, value: string | number | readonly string[]) => {
    headers[name.toLowerCase()] = String(value);
    return res;
  }) as MockResponse["setHeader"];
  res.getHeader = ((name: string) => headers[name.toLowerCase()]) as MockResponse["getHeader"];
  res.writeHead = ((status: number) => {
    res.statusCode = status;
    return res;
  }) as MockResponse["writeHead"];
  res.end = (() => {
    res.ended = true;
    return res;
  }) as MockResponse["end"];
  return res;
}

function rejectionLogs(logs: unknown[][]): Array<Record<string, unknown>> {
  return logs
    .map(([line]) => {
      try {
        return JSON.parse(String(line)) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })
    .filter((entry): entry is Record<string, unknown> => entry?.message === "CORS origin rejected");
}

describe("applyCors", () => {
  const originalEnv = process.env;
  let stdout: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env = { ...originalEnv, CORS_ORIGIN: "https://app.delego.dev, https://admin.delego.dev" };
    stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("allows an origin from the configured allowlist without logging a rejection", () => {
    const req = makeReq({ origin: "https://app.delego.dev" });
    const res = makeRes();

    applyCors(req, res);

    expect(res.headers["access-control-allow-origin"]).toBe("https://app.delego.dev");
    expect(res.headers["vary"]).toBe("Origin");
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, PUT, DELETE, OPTIONS");
    expect(res.headers["access-control-allow-headers"]).toContain("Authorization");
    expect(res.headers["access-control-expose-headers"]).toContain("X-Correlation-ID");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(rejectionLogs(stdout.mock.calls)).toHaveLength(0);
  });

  it("allows multiple trimmed origins from CORS_ORIGIN", () => {
    const req = makeReq({ origin: "https://admin.delego.dev" });
    const res = makeRes();

    applyCors(req, res);

    expect(res.headers["access-control-allow-origin"]).toBe("https://admin.delego.dev");
    expect(rejectionLogs(stdout.mock.calls)).toHaveLength(0);
  });

  it("falls back to the localhost default when CORS_ORIGIN is unset", () => {
    delete process.env.CORS_ORIGIN;
    const req = makeReq({ origin: "http://localhost:3001" });
    const res = makeRes();

    applyCors(req, res);

    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3001");
    expect(rejectionLogs(stdout.mock.calls)).toHaveLength(0);
  });

  it("rejects a non-allowlisted origin and logs the request context and sanitized path", () => {
    const req = makeReq({ origin: "https://evil.example.com" }, "GET", "/api/v1/delegations?secret=token");
    const res = makeRes();
    requestIdMiddleware()(req, res, () => {});

    applyCors(req, res);

    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
    const logs = rejectionLogs(stdout.mock.calls);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      requestId: res.headers["x-request-id"],
      origin: "https://evil.example.com",
      path: "/api/v1/delegations",
    });
    expect(logs[0].rejectedAt).toEqual(expect.any(String));
    expect(logs[0].secret).toBeUndefined();
  });

  it("does not set the allow header or log a rejection when Origin is absent", () => {
    const req = makeReq();
    const res = makeRes();

    applyCors(req, res);

    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(rejectionLogs(stdout.mock.calls)).toHaveLength(0);
  });

  describe("wildcard and credentials", () => {
    beforeEach(() => {
      process.env.CORS_ORIGIN = "*";
    });

    it("uses a wildcard origin for non-credentialed requests without allowing credentials", () => {
      const req = makeReq({ origin: "https://client.example.com" });
      const res = makeRes();

      applyCors(req, res);

      expect(res.headers["access-control-allow-origin"]).toBe("*");
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(rejectionLogs(stdout.mock.calls)).toHaveLength(0);
    });

    it("rejects wildcard origins when the request carries credentials", () => {
      const req = makeReq({
        origin: "https://client.example.com",
        cookie: "session=secret",
      });
      const res = makeRes();
      requestIdMiddleware()(req, res, () => {});

      applyCors(req, res);

      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(rejectionLogs(stdout.mock.calls)).toHaveLength(1);
    });

    it("rejects wildcard origins when credentials are explicitly enabled", () => {
      const req = makeReq({ origin: "https://client.example.com" });
      const res = makeRes();

      applyCors(req, res, { credentials: true });

      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(rejectionLogs(stdout.mock.calls)).toHaveLength(1);
    });

    it("allows explicit origins with credentials and rejects unlisted ones", () => {
      process.env.CORS_ORIGIN = "https://app.delego.dev, *";
      const options: CorsOptions = { credentials: true };

      const allowedReq = makeReq({ origin: "https://app.delego.dev" });
      const allowedRes = makeRes();
      applyCors(allowedReq, allowedRes, options);

      expect(allowedRes.headers["access-control-allow-origin"]).toBe("https://app.delego.dev");
      expect(allowedRes.headers["access-control-allow-credentials"]).toBe("true");

      const deniedReq = makeReq({ origin: "https://other.example.com" });
      const deniedRes = makeRes();
      applyCors(deniedReq, deniedRes, options);

      expect(deniedRes.headers["access-control-allow-origin"]).toBeUndefined();
      expect(deniedRes.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(rejectionLogs(stdout.mock.calls)).toHaveLength(1);
    });
  });

  describe("preflight OPTIONS", () => {
    it("responds 204 with preflight headers for an allowed origin", () => {
      const req = makeReq({
        origin: "https://app.delego.dev",
        "access-control-request-method": "POST",
      }, "OPTIONS");
      const res = makeRes();

      applyCors(req, res);

      expect(res.statusCode).toBe(204);
      expect(res.ended).toBe(true);
      expect(res.headers["access-control-allow-origin"]).toBe("https://app.delego.dev");
      expect(res.headers["access-control-allow-methods"]).toContain("POST");
      expect(res.headers["access-control-allow-headers"]).toContain("Content-Type");
      expect(res.headers["access-control-max-age"]).toBe("600");
      expect(rejectionLogs(stdout.mock.calls)).toHaveLength(0);
    });

    it("responds 204 without an allow origin when the preflight origin is rejected", () => {
      const req = makeReq({ origin: "https://evil.example.com" }, "OPTIONS");
      const res = makeRes();

      applyCors(req, res);

      expect(res.statusCode).toBe(204);
      expect(res.ended).toBe(true);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-methods"]).toContain("OPTIONS");
      expect(rejectionLogs(stdout.mock.calls)).toHaveLength(1);
    });

    it("rejects a credentialed wildcard preflight", () => {
      process.env.CORS_ORIGIN = "*";
      const req = makeReq({
        origin: "https://client.example.com",
        "access-control-request-credentials": "true",
      }, "OPTIONS");
      const res = makeRes();

      applyCors(req, res);

      expect(res.statusCode).toBe(204);
      expect(res.ended).toBe(true);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(rejectionLogs(stdout.mock.calls)).toHaveLength(1);
    });
  });
});

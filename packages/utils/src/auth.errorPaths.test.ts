import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { requireAuth } from "./auth.js";

function b64url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return buf.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function makeToken(payload: Record<string, unknown>, secret: string, badSignature = false): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const sigInput = `${header}.${body}`;
  const sig = createHmac("sha256", secret).update(sigInput).digest();
  if (badSignature) sig[0] = sig[0] ^ 0xff;
  return `${header}.${body}.${b64url(sig)}`;
}

function mockRes() {
  let status = 0;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
    writeHead: (s: number) => { status = s; },
    end: (b: string) => { body = b; },
  } as unknown as ServerResponse;
  return { res, get status() { return status; }, get body() { return body; }, headers };
}

function mockReq(auth?: string, url = "/api/protected"): IncomingMessage {
  return { url, headers: auth ? { authorization: auth } : {} } as unknown as IncomingMessage;
}

const SECRET = "test-secret-that-is-long-enough-32chars";

describe("requireAuth error paths", () => {
  beforeEach(() => { process.env.JWT_SECRET = SECRET; });
  afterEach(() => { delete process.env.JWT_SECRET; });

  it("rejects malformed JWT format", async () => {
    const mw = requireAuth();
    const response = mockRes();
    let nextCalled = false;
    mw(mockReq("Bearer not-a-jwt"), response.res, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(response.status).toBe(401);
    expect(response.body).toContain("Invalid or expired token");
  });

  it("rejects invalid signature", async () => {
    const token = makeToken({ userId: "u1", exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET, true);
    const mw = requireAuth();
    const response = mockRes();
    let nextCalled = false;
    mw(mockReq(`Bearer ${token}`), response.res, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(response.status).toBe(401);
  });

  it("rejects token missing user identity claim", async () => {
    const token = makeToken({ exp: Math.floor(Date.now() / 1000) + 3600 }, SECRET);
    const mw = requireAuth();
    const response = mockRes();
    let nextCalled = false;
    mw(mockReq(`Bearer ${token}`), response.res, () => { nextCalled = true; });
    expect(nextCalled).toBe(false);
    expect(response.status).toBe(401);
  });
});

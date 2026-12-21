/**
 * SSRF prevention validator for merchant webhook URLs (Issue #614).
 *
 * Merchants can configure outbound webhook callback URLs. Without this
 * guard, a malicious merchant could point a webhook at an internal address
 * (`http://169.254.169.254`, `http://localhost:5432`) and use Delego's own
 * servers to probe/attack internal network or cloud-metadata endpoints.
 *
 * `validateSsrfUrl` resolves DNS and verifies the resolved IP does not fall
 * into RFC 1918 (private), RFC 3927 (link-local), loopback, or cloud
 * metadata ranges. IPv6 answers are fully parsed so that IPv4-mapped
 * (::ffff:127.0.0.1), IPv4-compatible, NAT64 and 6to4 encodings of internal
 * IPv4 addresses, plus fe80::/10 link-local, are rejected in any textual form. `dispatchWithSsrfProtection` then pins that exact IP for
 * the actual HTTP request and re-validates immediately before connecting —
 * closing the DNS-rebinding window between validation and dispatch, where a
 * hostname that resolved safely moments ago could have been repointed at a
 * private address by the time the request is actually sent.
 */

import { lookup as dnsLookupCallback } from "node:dns";
import { request as httpsRequest } from "node:https";
import { promisify } from "node:util";
import type { LookupAddress } from "node:dns";

const defaultDnsLookup = promisify(dnsLookupCallback) as unknown as (
  hostname: string,
) => Promise<LookupAddress>;

export type SsrfRejectionReason =
  | "private_ip"
  | "loopback"
  | "link_local"
  | "cloud_metadata"
  | "dns_rebinding"
  | "unsupported_protocol"
  | "dns_resolution_failed";

export interface SsrfValidationResult {
  isValid: boolean;
  resolvedIp?: string;
  rejectionReason?: SsrfRejectionReason;
}

/** Cloud metadata endpoints shared across AWS/GCP/Azure/DigitalOcean (IPv4) and AWS IPv6. */
const CLOUD_METADATA_IPV4 = new Set(["169.254.169.254", "169.254.170.2"]);

function isLoopbackIPv4(ip: string): boolean {
  return ip === "127.0.0.1" || ip.startsWith("127.");
}

function isLinkLocalIPv4(ip: string): boolean {
  return ip.startsWith("169.254.");
}

/** RFC 1918 private ranges and other reserved/special-use IPv4 ranges. */
function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    // Not a well-formed IPv4 literal — fail closed.
    return true;
  }
  const [a, b] = parts;

  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 0) return true; // 0.0.0.0/8 — "this network"
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 — CGNAT
  if (a === 198 && b === 18) return true; // 198.18.0.0/15 — benchmarking
  if (a >= 224) return true; // multicast + reserved

  return false;
}

/**
 * Parses any textual IPv6 form (compressed, expanded, upper/lower case,
 * bracketed, zone-scoped, dotted-quad tail) into 8 16-bit hextets.
 * Returns null for anything that is not a well-formed IPv6 literal.
 */
export function parseIPv6(raw: string): number[] | null {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  if (!ip.includes(":")) return null;

  // Convert a trailing dotted-quad (e.g. ::ffff:127.0.0.1) into two hextets.
  const dotted = ip.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const octets = dotted.slice(2).map(Number);
    if (octets.some((o) => o > 255)) return null;
    ip =
      dotted[1] +
      ((octets[0] << 8) | octets[1]).toString(16) +
      ":" +
      ((octets[2] << 8) | octets[3]).toString(16);
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":");
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  const head = parseGroups(halves[0]);
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];
  if (!head || !tail) return null;

  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function hextetsToIPv4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

function classifyIPv4(ip: string): SsrfRejectionReason | undefined {
  if (CLOUD_METADATA_IPV4.has(ip)) return "cloud_metadata";
  if (isLoopbackIPv4(ip)) return "loopback";
  if (isLinkLocalIPv4(ip)) return "link_local";
  if (isPrivateIPv4(ip)) return "private_ip";
  return undefined;
}

/** fd00:ec2::254 — AWS IMDS over IPv6. */
const CLOUD_METADATA_IPV6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254];

function classifyIPv6(raw: string): SsrfRejectionReason | undefined {
  const h = parseIPv6(raw);
  if (!h) return "private_ip"; // malformed — fail closed

  if (h.every((v, i) => v === CLOUD_METADATA_IPV6[i])) return "cloud_metadata";

  const first80Zero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;

  // ::ffff:a.b.c.d — IPv4-mapped. The OS connects to the embedded IPv4, so
  // classify that address (catches ::ffff:127.0.0.1, ::ffff:169.254.169.254 ...).
  if (first80Zero && h[5] === 0xffff) return classifyIPv4(hextetsToIPv4(h[6], h[7]));

  if (first80Zero && h[5] === 0) {
    if (h[6] === 0 && h[7] === 0) return "private_ip"; // :: unspecified
    if (h[6] === 0 && h[7] === 1) return "loopback"; // ::1
    // ::a.b.c.d — deprecated IPv4-compatible; treat as the embedded IPv4.
    return classifyIPv4(hextetsToIPv4(h[6], h[7])) ?? "private_ip";
  }

  // ::ffff:0:a.b.c.d — IPv4-translated (RFC 2765).
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return classifyIPv4(hextetsToIPv4(h[6], h[7])) ?? "private_ip";
  }

  // 64:ff9b::/96 — NAT64 well-known prefix embeds the target IPv4.
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return classifyIPv4(hextetsToIPv4(h[6], h[7]));
  }

  // 2002::/16 — 6to4 embeds an IPv4 in hextets 1-2.
  if (h[0] === 0x2002) {
    const reason = classifyIPv4(hextetsToIPv4(h[1], h[2]));
    if (reason) return reason;
  }

  if ((h[0] & 0xffc0) === 0xfe80) return "link_local"; // fe80::/10
  if ((h[0] & 0xffc0) === 0xfec0) return "private_ip"; // fec0::/10 — deprecated site-local
  if ((h[0] & 0xfe00) === 0xfc00) return "private_ip"; // fc00::/7 — unique local
  if ((h[0] & 0xff00) === 0xff00) return "private_ip"; // ff00::/8 — multicast

  return undefined;
}

/**
 * Classifies a resolved IP into the first matching rejection reason, or
 * undefined if public. The literal itself decides the family: a resolver that
 * labels "::ffff:10.0.0.1" as family 4 (or vice versa) cannot bypass checks.
 */
function classifyIp(ip: string, _family: 4 | 6): SsrfRejectionReason | undefined {
  return ip.includes(":") ? classifyIPv6(ip) : classifyIPv4(ip);
}

export function isPrivateOrReservedIp(ip: string, family: 4 | 6): boolean {
  return classifyIp(ip, family) !== undefined;
}

export interface SsrfValidationOptions {
  /** Injectable for tests; defaults to `dns.lookup`. */
  resolveHostname?: (hostname: string) => Promise<LookupAddress>;
  /** Require HTTPS. Defaults to true. */
  requireHttps?: boolean;
}

/**
 * Resolves `rawUrl`'s hostname and checks the resolved IP against private,
 * loopback, link-local, and cloud-metadata ranges. Must be called
 * immediately before each delivery attempt — a hostname that resolves
 * safely now can be repointed at a private address later (DNS rebinding).
 */
export async function validateSsrfUrl(
  rawUrl: string,
  options: SsrfValidationOptions = {},
): Promise<SsrfValidationResult> {
  const resolveHostname = options.resolveHostname ?? defaultDnsLookup;
  const requireHttps = options.requireHttps ?? true;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { isValid: false, rejectionReason: "unsupported_protocol" };
  }

  if (requireHttps && parsed.protocol !== "https:") {
    return { isValid: false, rejectionReason: "unsupported_protocol" };
  }
  if (!requireHttps && parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { isValid: false, rejectionReason: "unsupported_protocol" };
  }

  let resolved: LookupAddress;
  try {
    resolved = await resolveHostname(parsed.hostname);
  } catch {
    return { isValid: false, rejectionReason: "dns_resolution_failed" };
  }

  const { address, family } = resolved;
  const rejectionReason = classifyIp(address, family as 4 | 6);
  if (rejectionReason) {
    return { isValid: false, resolvedIp: address, rejectionReason };
  }

  return { isValid: true, resolvedIp: address };
}

/**
 * Builds a `lookup` function for Node's `http(s).request` options that
 * always resolves to `pinnedIp`, ignoring whatever DNS answers at connect
 * time. Combined with a fresh re-validation immediately before the request
 * (see `dispatchWithSsrfProtection`), this defeats DNS rebinding: the
 * connection is forced onto the exact address that was just validated,
 * rather than re-resolving the hostname and potentially getting a
 * different, attacker-controlled answer.
 */
export function createPinnedLookup(pinnedIp: string, family: 4 | 6) {
  return (
    _hostname: string,
    _options: unknown,
    callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
  ): void => {
    callback(null, pinnedIp, family);
  };
}

export interface SsrfSafeDispatchResult {
  status: number;
  statusText: string;
  body: string;
}

/**
 * POSTs `body` to the validated, resolved IP behind `rawUrl`, pinning the
 * TCP connection to that address. Immediately before dispatch, the hostname
 * is resolved a second time and compared to the IP from the initial
 * validation; a mismatch means the DNS answer changed between validation
 * and send (DNS rebinding) and the request is refused rather than sent to
 * the new, unvalidated address.
 */
export async function dispatchWithSsrfProtection(
  rawUrl: string,
  body: string,
  headers: Record<string, string>,
  options: SsrfValidationOptions & { timeoutMs?: number } = {},
): Promise<{ result: SsrfValidationResult; response?: SsrfSafeDispatchResult }> {
  const timeoutMs = options.timeoutMs ?? 10_000;

  const initial = await validateSsrfUrl(rawUrl, options);
  if (!initial.isValid || !initial.resolvedIp) {
    return { result: initial };
  }

  // Re-resolve right before connecting; a changed answer is a rebinding attempt.
  const resolveHostname = options.resolveHostname ?? defaultDnsLookup;
  const parsed = new URL(rawUrl);
  let revalidated: LookupAddress;
  try {
    revalidated = await resolveHostname(parsed.hostname);
  } catch {
    return { result: { isValid: false, rejectionReason: "dns_resolution_failed" } };
  }

  if (revalidated.address !== initial.resolvedIp) {
    return {
      result: { isValid: false, resolvedIp: revalidated.address, rejectionReason: "dns_rebinding" },
    };
  }

  const family = initial.resolvedIp.includes(":") ? 6 : 4;
  const lookup = createPinnedLookup(initial.resolvedIp, family);
  const payload = Buffer.from(body, "utf8");

  const response = await new Promise<SsrfSafeDispatchResult>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: parsed.hostname,
        servername: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: { ...headers, "Content-Length": String(payload.byteLength) },
        lookup: lookup as unknown as never,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? "",
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );

    req.on("timeout", () => req.destroy(new Error(`Webhook request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });

  return { result: initial, response };
}

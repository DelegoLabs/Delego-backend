import { describe, expect, it } from "vitest";
import {
  validateSsrfUrl,
  dispatchWithSsrfProtection,
  isPrivateOrReservedIp,
  parseIPv6,
} from "./ssrfGuard.js";

function stubResolver(address: string, family: 4 | 6 = 4) {
  return async () => ({ address, family });
}

describe("validateSsrfUrl", () => {
  it("rejects loopback addresses", async () => {
    const result = await validateSsrfUrl("https://internal.example.com", {
      resolveHostname: stubResolver("127.0.0.1"),
    });
    expect(result).toEqual({ isValid: false, resolvedIp: "127.0.0.1", rejectionReason: "loopback" });
  });

  it("rejects RFC 1918 private ranges", async () => {
    const result = await validateSsrfUrl("https://internal.example.com", {
      resolveHostname: stubResolver("10.0.0.5"),
    });
    expect(result.isValid).toBe(false);
    expect(result.rejectionReason).toBe("private_ip");
  });

  it("rejects the AWS/GCP cloud metadata address", async () => {
    const result = await validateSsrfUrl("https://metadata.example.com", {
      resolveHostname: stubResolver("169.254.169.254"),
    });
    expect(result.rejectionReason).toBe("cloud_metadata");
  });

  it("rejects link-local addresses distinct from cloud metadata", async () => {
    const result = await validateSsrfUrl("https://link-local.example.com", {
      resolveHostname: stubResolver("169.254.1.1"),
    });
    expect(result.rejectionReason).toBe("link_local");
  });

  it("rejects non-HTTPS URLs", async () => {
    const result = await validateSsrfUrl("http://example.com", {
      resolveHostname: stubResolver("93.184.216.34"),
    });
    expect(result).toEqual({ isValid: false, rejectionReason: "unsupported_protocol" });
  });

  it("allows a legitimate public IPv4 address", async () => {
    const result = await validateSsrfUrl("https://merchant.example.com/webhook", {
      resolveHostname: stubResolver("93.184.216.34"),
    });
    expect(result).toEqual({ isValid: true, resolvedIp: "93.184.216.34" });
  });

  it("rejects malformed/unparseable IPs by failing closed", () => {
    expect(isPrivateOrReservedIp("not-an-ip", 4)).toBe(true);
  });
});

describe("IPv4-mapped IPv6 and fe80::/10 hardening", () => {
  it.each([
    ["::ffff:127.0.0.1", "loopback"],
    ["::ffff:7f00:1", "loopback"],
    ["::FFFF:127.0.0.1", "loopback"],
    ["0:0:0:0:0:ffff:127.0.0.1", "loopback"],
    ["0000:0000:0000:0000:0000:ffff:7f00:0001", "loopback"],
    ["[::ffff:127.0.0.1]", "loopback"],
    ["::ffff:10.0.0.1", "private_ip"],
    ["::ffff:a00:1", "private_ip"],
    ["::ffff:172.16.5.4", "private_ip"],
    ["::ffff:192.168.1.1", "private_ip"],
    ["::ffff:0.0.0.0", "private_ip"],
    ["::ffff:169.254.169.254", "cloud_metadata"],
    ["::ffff:a9fe:a9fe", "cloud_metadata"],
    ["::ffff:169.254.170.2", "cloud_metadata"],
    ["::ffff:169.254.1.1", "link_local"],
  ])("rejects IPv4-mapped %s as %s", async (ip, reason) => {
    const result = await validateSsrfUrl("https://mapped.example.com", {
      resolveHostname: stubResolver(ip, 6),
    });
    expect(result).toEqual({ isValid: false, resolvedIp: ip, rejectionReason: reason });
  });

  it("rejects a mapped private address even when the resolver mislabels it as family 4", async () => {
    const result = await validateSsrfUrl("https://mapped.example.com", {
      resolveHostname: stubResolver("::ffff:10.0.0.1", 4),
    });
    expect(result.rejectionReason).toBe("private_ip");
  });

  it.each([
    "fe80::1",
    "FE80::1",
    "fe80::1%eth0",
    "fe80:0000:0000:0000:0000:0000:0000:0001",
    "fe8f::abcd",
    "fe90::1",
    "fea0::1",
    "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  ])("rejects link-local %s (fe80::/10)", async (ip) => {
    const result = await validateSsrfUrl("https://ll.example.com", {
      resolveHostname: stubResolver(ip, 6),
    });
    expect(result.rejectionReason).toBe("link_local");
  });

  it("does not treat fec0::/10 as link-local but still rejects it as private", () => {
    expect(isPrivateOrReservedIp("fec0::1", 6)).toBe(true);
  });

  it.each([
    ["::1", "loopback"],
    ["0:0:0:0:0:0:0:1", "loopback"],
    ["::", "private_ip"],
    ["::127.0.0.1", "loopback"],
    ["::ffff:0:10.0.0.1", "private_ip"],
    ["64:ff9b::7f00:1", "loopback"],
    ["64:ff9b::169.254.169.254", "cloud_metadata"],
    ["2002:7f00:1::1", "loopback"],
    ["2002:a00:1::", "private_ip"],
    ["fd00:ec2::254", "cloud_metadata"],
    ["fd12:3456::1", "private_ip"],
    ["ff02::1", "private_ip"],
    ["not:an:ip::addr", "private_ip"],
    ["1:2:3:4:5:6:7:8:9", "private_ip"],
    ["::ffff:300.0.0.1", "private_ip"],
  ])("rejects other internal IPv6 encodings: %s → %s", async (ip, reason) => {
    const result = await validateSsrfUrl("https://v6.example.com", {
      resolveHostname: stubResolver(ip, 6),
    });
    expect(result.rejectionReason).toBe(reason);
  });

  it.each(["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:93.184.216.34", "2002:5db8:d822::1"])(
    "allows public IPv6 %s",
    async (ip) => {
      const result = await validateSsrfUrl("https://public.example.com", {
        resolveHostname: stubResolver(ip, 6),
      });
      expect(result).toEqual({ isValid: true, resolvedIp: ip });
    },
  );

  it("parseIPv6 expands compressed, dotted and zone-scoped forms", () => {
    expect(parseIPv6("::ffff:127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001]);
    expect(parseIPv6("fe80::1%25eth0")).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIPv6("1::")).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect(parseIPv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("parseIPv6 rejects malformed input", () => {
    for (const bad of ["", "127.0.0.1", ":::", "1::2::3", "12345::", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7::8", "g::1"]) {
      expect(parseIPv6(bad)).toBeNull();
    }
  });

  it("refuses to dispatch to a mapped loopback address", async () => {
    const { result, response } = await dispatchWithSsrfProtection(
      "https://mapped.example.com/webhook",
      "{}",
      {},
      { resolveHostname: stubResolver("::ffff:127.0.0.1", 6) },
    );
    expect(result.rejectionReason).toBe("loopback");
    expect(response).toBeUndefined();
  });
});

describe("dispatchWithSsrfProtection", () => {
  it("refuses to dispatch when DNS answers differently between validation and send (rebinding)", async () => {
    let call = 0;
    const flippingResolver = async () => {
      call++;
      return call === 1
        ? { address: "93.184.216.34", family: 4 as const }
        : { address: "10.0.0.1", family: 4 as const };
    };

    const { result, response } = await dispatchWithSsrfProtection(
      "https://merchant.example.com/webhook",
      JSON.stringify({ event: "order.created" }),
      { "Content-Type": "application/json" },
      { resolveHostname: flippingResolver },
    );

    expect(result.isValid).toBe(false);
    expect(result.rejectionReason).toBe("dns_rebinding");
    expect(response).toBeUndefined();
  });

  it("refuses to dispatch when initial validation fails", async () => {
    const { result, response } = await dispatchWithSsrfProtection(
      "https://internal.example.com/webhook",
      "{}",
      {},
      { resolveHostname: stubResolver("127.0.0.1") },
    );

    expect(result.isValid).toBe(false);
    expect(result.rejectionReason).toBe("loopback");
    expect(response).toBeUndefined();
  });
});

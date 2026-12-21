import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import {
  SMS_RATE_LIMIT,
  enqueueSmsNotification,
  handleTwilioStatusCallback,
  maskPhoneNumber,
  sendSmsNotification,
  parseRetryAfterHeader,
  setSmsTimeout,
  getSmsTimeout,
  DEFAULT_SMS_TIMEOUT_MS,
  type SmsNotificationJobData,
} from "./smsWorker.js";
import type { SmsSender } from "./sms/types.js";

const job: SmsNotificationJobData = {
  orderId: "order-1",
  recipientPhone: "+2348012345678",
  messageText: "Your order is out for delivery",
  priority: "standard",
};

describe("sendSmsNotification", () => {
  it("sends through the injected sender and returns the provider id", async () => {
    const sender: SmsSender = {
      send: vi.fn(async () => ({ providerMessageId: "SM123" })),
    };

    await expect(sendSmsNotification(job, sender)).resolves.toEqual({
      providerMessageId: "SM123",
    });
    expect(sender.send).toHaveBeenCalledWith({
      channel: "sms",
      to: "+2348012345678",
      body: "Your order is out for delivery",
    });
  });

  it("rejects an invalid E.164 number before calling Twilio", async () => {
    const sender: SmsSender = { send: vi.fn() };
    await expect(
      sendSmsNotification({ ...job, recipientPhone: "08012345678" }, sender)
    ).rejects.toThrow(/E\.164/);
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("rejects a job without an order id", async () => {
    const sender: SmsSender = { send: vi.fn() };
    await expect(
      sendSmsNotification({ ...job, orderId: " " }, sender)
    ).rejects.toThrow(/orderId/);
  });

  it("rejects an invalid priority", async () => {
    const sender: SmsSender = { send: vi.fn() };
    await expect(
      sendSmsNotification(
        { ...job, priority: "urgent" as SmsNotificationJobData["priority"] },
        sender
      )
    ).rejects.toThrow(/priority/);
  });
});

describe("enqueueSmsNotification", () => {
  it("validates before touching Redis", async () => {
    await expect(
      enqueueSmsNotification({ ...job, recipientPhone: "not-a-phone" })
    ).rejects.toThrow(/E\.164/);
  });
});

describe("maskPhoneNumber", () => {
  it("keeps a short prefix and the last four digits", () => {
    expect(maskPhoneNumber("+2348012345678")).toBe("+23****5678");
    expect(maskPhoneNumber("1234")).toBe("****");
  });
});

describe("handleTwilioStatusCallback", () => {
  it("reports delivered messages", () => {
    expect(
      handleTwilioStatusCallback({
        MessageSid: "SM1",
        MessageStatus: "delivered",
        To: "+2348012345678",
      })
    ).toEqual({ delivered: true });
  });

  it("reports undelivered and failed messages", () => {
    for (const status of ["undelivered", "failed"] as const) {
      expect(
        handleTwilioStatusCallback({
          MessageSid: "SM1",
          MessageStatus: status,
          To: "+2348012345678",
          ErrorCode: "30003",
        })
      ).toEqual({ delivered: false });
    }
  });
});

describe("SMS_RATE_LIMIT", () => {
  it("caps sends at 10 per second", () => {
    expect(SMS_RATE_LIMIT).toEqual({ max: 10, duration: 1_000 });
  });
});
describe("parseRetryAfterHeader", () => {
  it("parses numeric seconds", () => {
    expect(parseRetryAfterHeader("120")).toBe(120000);
    expect(parseRetryAfterHeader("0")).toBe(0);
    expect(parseRetryAfterHeader("  60  ")).toBe(60000);
  });

  it("parses HTTP-date format", () => {
    // Future date
    const futureDate = new Date(Date.now() + 60000);
    const result = parseRetryAfterHeader(futureDate.toUTCString());
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThan(120000);
  });

  it("returns null for invalid input", () => {
    expect(parseRetryAfterHeader(undefined)).toBeNull();
    expect(parseRetryAfterHeader(null)).toBeNull();
    expect(parseRetryAfterHeader("")).toBeNull();
    expect(parseRetryAfterHeader("invalid")).toBeNull();
  });

  it("returns null for past HTTP-date", () => {
    const pastDate = new Date(Date.now() - 60000);
    expect(parseRetryAfterHeader(pastDate.toUTCString())).toBeNull();
  });
});

describe("SMS timeout configuration", () => {
  const originalTimeout = getSmsTimeout();

  afterEach(() => {
    setSmsTimeout(originalTimeout);
  });

  it("has default timeout of 30 seconds", () => {
    expect(getSmsTimeout()).toBe(DEFAULT_SMS_TIMEOUT_MS);
  });

  it("allows configurable timeout", () => {
    setSmsTimeout(60000);
    expect(getSmsTimeout()).toBe(60000);
  });

  it("rejects timeout below 1000ms", () => {
    expect(() => setSmsTimeout(500)).toThrow();
  });
});

describe("sendSmsNotification with timeout", () => {
  const job: SmsNotificationJobData = {
    orderId: "order-timeout",
    recipientPhone: "+2348012345678",
    messageText: "Test message",
    priority: "standard",
  };

  beforeEach(() => {
    setSmsTimeout(100);
  });

  afterEach(() => {
    setSmsTimeout(DEFAULT_SMS_TIMEOUT_MS);
  });

  it("times out when sender takes too long", async () => {
    const slowSender: SmsSender = {
      send: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return { providerMessageId: "SM123" };
      }),
    };

    await expect(sendSmsNotification(job, slowSender)).rejects.toThrow("timed out");
  });

  it("sends successfully when within timeout", async () => {
    const fastSender: SmsSender = {
      send: vi.fn(async () => ({ providerMessageId: "SM123" })),
    };

    const result = await sendSmsNotification(job, fastSender);
    expect(result.providerMessageId).toBe("SM123");
  });
});
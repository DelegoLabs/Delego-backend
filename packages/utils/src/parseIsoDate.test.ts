import { describe, it, expect } from "vitest";
import { parseIsoDate } from "./parseIsoDate.js";

describe("parseIsoDate", () => {
  it("parses a valid ISO-8601 UTC date string", () => {
    const result = parseIsoDate("2026-06-30T12:00:00Z");
    expect(result.valid).toBe(true);
    expect(result.date).toBeInstanceOf(Date);
    expect(result.date!.toISOString()).toBe("2026-06-30T12:00:00.000Z");
  });

  it("parses with numeric timezone offset", () => {
    const result = parseIsoDate("2026-06-30T12:00:00+02:00");
    expect(result.valid).toBe(true);
  });

  it("normalizes positive, negative, and half-hour offsets to the same instant", () => {
    expect(parseIsoDate("2026-06-30T14:00:00+02:00").date!.toISOString()).toBe(
      "2026-06-30T12:00:00.000Z"
    );
    expect(parseIsoDate("2026-06-30T07:00:00-05:00").date!.toISOString()).toBe(
      "2026-06-30T12:00:00.000Z"
    );
    expect(parseIsoDate("2026-06-30T17:30:00+05:30").date!.toISOString()).toBe(
      "2026-06-30T12:00:00.000Z"
    );
    expect(parseIsoDate("2026-06-30T12:00:00-00:00").valid).toBe(true);
  });

  it("rejects null/undefined", () => {
    expect(parseIsoDate(null)).toMatchObject({ valid: false, error: "missing" });
    expect(parseIsoDate(undefined)).toMatchObject({ valid: false, error: "missing" });
  });

  it("rejects non-string input", () => {
    expect(parseIsoDate(123)).toMatchObject({ valid: false, error: "invalid_type" });
    expect(parseIsoDate(new Date())).toMatchObject({ valid: false, error: "invalid_type" });
    expect(parseIsoDate({})).toMatchObject({ valid: false, error: "invalid_type" });
  });

  it("rejects empty string", () => {
    expect(parseIsoDate("")).toMatchObject({ valid: false, error: "missing" });
  });

  it("rejects whitespace-only strings", () => {
    expect(parseIsoDate("   \t\n")).toMatchObject({ valid: false, error: "missing" });
  });

  it("trims leading and trailing whitespace around a valid date", () => {
    const result = parseIsoDate("  2026-06-30T12:00:00Z  ");
    expect(result.valid).toBe(true);
    expect(result.date!.toISOString()).toBe("2026-06-30T12:00:00.000Z");
  });

  it("rejects date-only strings", () => {
    expect(parseIsoDate("2026-06-30")).toMatchObject({ valid: false, error: "invalid_format" });
  });

  it("rejects invalid date strings", () => {
    expect(parseIsoDate("not-a-date")).toMatchObject({ valid: false, error: "invalid_format" });
  });

  it("rejects malformed calendar dates instead of rolling them over", () => {
    for (const value of [
      "2026-02-30T12:00:00Z",
      "2026-02-29T12:00:00Z",
      "2026-04-31T12:00:00Z",
      "2026-00-10T12:00:00Z",
      "2026-13-01T12:00:00Z",
      "2026-01-00T12:00:00Z",
      "2026-01-32T12:00:00Z",
    ]) {
      expect(parseIsoDate(value), value).toMatchObject({ valid: false, error: "invalid_format" });
    }
  });

  it("honors Gregorian leap year rules", () => {
    expect(parseIsoDate("2024-02-29T12:00:00Z").valid).toBe(true);
    expect(parseIsoDate("2028-02-29T12:00:00Z").valid).toBe(true);
    expect(parseIsoDate("2000-02-29T12:00:00Z").valid).toBe(true);
    expect(parseIsoDate("2400-02-29T12:00:00Z").valid).toBe(true);
    expect(parseIsoDate("0000-02-29T12:00:00Z").valid).toBe(true);
    expect(parseIsoDate("1900-02-29T12:00:00Z").valid).toBe(false);
    expect(parseIsoDate("2100-02-29T12:00:00Z").valid).toBe(false);
  });

  it("rejects out-of-range clock times", () => {
    for (const value of [
      "2026-06-30T24:00:00Z",
      "2026-06-30T12:60:00Z",
      "2026-06-30T12:00:60Z",
      "2026-06-30T25:00:00Z",
    ]) {
      expect(parseIsoDate(value), value).toMatchObject({ valid: false, error: "invalid_format" });
    }
  });

  it("accepts fractional seconds up to nanosecond precision only", () => {
    expect(parseIsoDate("2026-06-30T12:00:00.1Z").valid).toBe(true);
    expect(parseIsoDate("2026-06-30T12:00:00.123Z").valid).toBe(true);
    expect(parseIsoDate("2026-06-30T12:00:00.123456789Z").valid).toBe(true);
    expect(parseIsoDate("2026-06-30T12:00:00.1234567890Z")).toMatchObject({
      valid: false,
      error: "invalid_format",
    });
    expect(parseIsoDate("2026-06-30T12:00:00.Z")).toMatchObject({
      valid: false,
      error: "invalid_format",
    });
  });

  it("rejects invalid or missing timezone offsets", () => {
    for (const value of [
      "2026-06-30T12:00:00",
      "2026-06-30T12:00:00z",
      "2026-06-30T12:00:00+0200",
      "2026-06-30T12:00:00+24:00",
      "2026-06-30T12:00:00-24:00",
      "2026-06-30T12:00:00+02:60",
      "2026-06-30T12:00:00 02:00",
      "2026-06-30 12:00:00Z",
    ]) {
      expect(parseIsoDate(value), value).toMatchObject({ valid: false, error: "invalid_format" });
    }
  });

  it("rejects future dates when rejectFuture is set", () => {
    const farFuture = "3000-01-01T00:00:00Z";
    expect(parseIsoDate(farFuture, { rejectFuture: true })).toMatchObject({
      valid: false,
      error: "future_not_allowed",
    });
  });

  it("accepts past dates when rejectFuture is set", () => {
    expect(parseIsoDate("2020-01-01T00:00:00Z", { rejectFuture: true })).toMatchObject({
      valid: true,
    });
  });

  it("rejects past dates when rejectPast is set", () => {
    expect(parseIsoDate("2000-01-01T00:00:00Z", { rejectPast: true })).toMatchObject({
      valid: false,
      error: "past_not_allowed",
    });
  });

  it("accepts future dates when rejectPast is set", () => {
    expect(parseIsoDate("2099-01-01T00:00:00Z", { rejectPast: true })).toMatchObject({
      valid: true,
    });
  });
});

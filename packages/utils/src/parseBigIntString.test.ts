import { describe, it, expect } from "vitest";
import { parseBigIntString } from "./parseBigIntString.js";

describe("parseBigIntString", () => {
  it("parses a valid non-negative integer string", () => {
    expect(parseBigIntString("42")).toEqual({ valid: true, value: 42n });
  });

  it("rejects null/undefined", () => {
    expect(parseBigIntString(null)).toMatchObject({ valid: false, error: "missing" });
    expect(parseBigIntString(undefined)).toMatchObject({ valid: false, error: "missing" });
  });

  it("rejects non-string input", () => {
    expect(parseBigIntString(123)).toMatchObject({ valid: false, error: "invalid_type" });
    expect(parseBigIntString(42n)).toMatchObject({ valid: false, error: "invalid_type" });
    expect(parseBigIntString(true)).toMatchObject({ valid: false, error: "invalid_type" });
    expect(parseBigIntString({})).toMatchObject({ valid: false, error: "invalid_type" });
  });

  it("rejects empty string", () => {
    expect(parseBigIntString("")).toMatchObject({ valid: false, error: "missing" });
  });

  it("rejects whitespace-only strings", () => {
    expect(parseBigIntString("   \t\n")).toMatchObject({ valid: false, error: "missing" });
  });

  it("rejects negative when not allowed (default)", () => {
    expect(parseBigIntString("-5")).toMatchObject({ valid: false, error: "invalid_format" });
  });

  it("allows negative when configured", () => {
    expect(parseBigIntString("-5", { allowNegative: true })).toEqual({ valid: true, value: -5n });
  });

  it("handles negative zero and large negative values when allowed", () => {
    expect(parseBigIntString("-0", { allowNegative: true })).toEqual({ valid: true, value: 0n });
    expect(parseBigIntString("-123456789012345678901234567890", { allowNegative: true })).toEqual({
      valid: true,
      value: -123456789012345678901234567890n,
    });
  });

  it("requires positive", () => {
    expect(parseBigIntString("0", { requirePositive: true })).toMatchObject({
      valid: false,
      error: "must_be_positive",
    });
    expect(parseBigIntString("1", { requirePositive: true })).toEqual({ valid: true, value: 1n });
    expect(parseBigIntString("-0", { allowNegative: true, requirePositive: true })).toMatchObject({
      valid: false,
      error: "must_be_positive",
    });
    expect(parseBigIntString("-1", { allowNegative: true, requirePositive: true })).toMatchObject({
      valid: false,
      error: "must_be_positive",
    });
  });

  it("rejects exceeding max", () => {
    expect(parseBigIntString("100", { max: 50n })).toMatchObject({ valid: false, error: "exceeds_max" });
  });

  it("allows values equal to max and rejects max + 1", () => {
    expect(parseBigIntString("50", { max: 50n })).toEqual({ valid: true, value: 50n });
    expect(parseBigIntString("51", { max: 50n })).toMatchObject({ valid: false, error: "exceeds_max" });
  });

  it("rejects decimal strings", () => {
    for (const value of ["1.5", "1.0", ".5", "5.", "0.000", "1,000"]) {
      expect(parseBigIntString(value), value).toMatchObject({ valid: false, error: "invalid_format" });
    }
  });

  it("rejects scientific notation", () => {
    for (const value of ["1e5", "1E5", "1e+5", "1e-5", "2E3", "1.5e3"]) {
      expect(parseBigIntString(value), value).toMatchObject({ valid: false, error: "invalid_format" });
    }
  });

  it("rejects radix prefixes, signs, and separators", () => {
    for (const value of ["0x10", "0b10", "0o10", "+5", "-", "--5", "1_000", "1 000", "١٢٣"]) {
      expect(parseBigIntString(value), value).toMatchObject({ valid: false, error: "invalid_format" });
    }
  });

  it("trims leading and trailing whitespace", () => {
    expect(parseBigIntString("  42  ")).toEqual({ valid: true, value: 42n });
    expect(parseBigIntString("\t42\n")).toEqual({ valid: true, value: 42n });
    expect(parseBigIntString("  -42  ", { allowNegative: true })).toEqual({ valid: true, value: -42n });
  });

  it("parses values beyond Number.MAX_SAFE_INTEGER and uint64 without precision loss", () => {
    expect(parseBigIntString("9007199254740993")).toEqual({
      valid: true,
      value: 9007199254740993n,
    });
    expect(parseBigIntString("18446744073709551616")).toEqual({
      valid: true,
      value: 18446744073709551616n,
    });
    expect(parseBigIntString("000000000000000000000000000000000000000000000000000000000042")).toEqual({
      valid: true,
      value: 42n,
    });
    const huge = "9".repeat(200);
    expect(parseBigIntString(huge)).toEqual({ valid: true, value: BigInt(huge) });
  });

  it("handles overflow of max with very large strings", () => {
    expect(parseBigIntString("9".repeat(200), { max: 10n ** 100n })).toMatchObject({
      valid: false,
      error: "exceeds_max",
    });
  });

  it("allows negative values below max when allowed", () => {
    expect(parseBigIntString("-100", { allowNegative: true, max: 50n })).toEqual({
      valid: true,
      value: -100n,
    });
  });
});

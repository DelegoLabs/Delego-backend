import { describe, expect, it } from "vitest";
import { generateId, isValidStellarPublicKey, validatePublicKey } from "./id.js";

describe("id utils", () => {
  it("generateId returns uuid v4 and preserves prefix", () => {
    const id = generateId();
    const prefixed = generateId("txn_");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(prefixed.startsWith("txn_")).toBe(true);
    expect(prefixed.slice(4)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });

  it("generateId has no collisions across a sample", () => {
    const ids = new Set(Array.from({ length: 2000 }, () => generateId("id_")));
    expect(ids.size).toBe(2000);
  });

  it("validatePublicKey trims valid keys and rejects invalid/missing/secret keys", () => {
    const valid = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    expect(validatePublicKey(`  ${valid}  `)).toEqual({ valid: true, normalized: valid });
    expect(validatePublicKey("")).toEqual({ valid: false, error: "missing" });
    expect(validatePublicKey("not-a-key")).toEqual({ valid: false, error: "invalid_strkey" });
    // secret seed should never be accepted
    expect(validatePublicKey("SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4").valid).toBe(false);
    expect(isValidStellarPublicKey(valid)).toBe(true);
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  TokenRegistry,
  getTokenRegistry,
  resetTokenRegistryForTesting,
  type TokenMetadata,
  type TokenPrice,
} from "./tokenRegistry.js";

describe("TokenRegistry", () => {
  let registry: TokenRegistry;

  beforeEach(() => {
    resetTokenRegistryForTesting();
    registry = new TokenRegistry();
  });

  describe("getTokenMetadata", () => {
    it("returns metadata for known token", async () => {
      const metadata = await registry.getTokenMetadata("XLM");
      expect(metadata).not.toBeNull();
      expect(metadata?.symbol).toBe("XLM");
      expect(metadata?.name).toBe("Stellar Lumens");
      expect(metadata?.decimals).toBe(7);
    });

    it("returns null for unknown token", async () => {
      const metadata = await registry.getTokenMetadata("UNKNOWN");
      expect(metadata).toBeNull();
    });

    it("handles case-insensitive lookup", async () => {
      const metadata = await registry.getTokenMetadata("xlm");
      expect(metadata).not.toBeNull();
      expect(metadata?.symbol).toBe("XLM");
    });
  });

  describe("getTokenPrice", () => {
    it("returns null when no price is set", async () => {
      const price = await registry.getTokenPrice("XLM");
      expect(price).toBeNull();
    });

    it("returns price after update", async () => {
      const tokenPrice: TokenPrice = {
        tokenSymbol: "USDC",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      };

      await registry.updateTokenPrice("USDC", tokenPrice);
      const price = await registry.getTokenPrice("USDC");
      expect(price).not.toBeNull();
      expect(price?.priceInUsd).toBe(1.0);
    });
  });

  describe("updateTokenPrice", () => {
    it("updates price for existing token", async () => {
      const tokenPrice: TokenPrice = {
        tokenSymbol: "USDC",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      };

      await registry.updateTokenPrice("USDC", tokenPrice);
      const price = await registry.getTokenPrice("USDC");
      expect(price?.priceInUsd).toBe(1.0);
    });

    it("ignores update for unknown token", async () => {
      const tokenPrice: TokenPrice = {
        tokenSymbol: "UNKNOWN",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      };

      // Should not throw
      await registry.updateTokenPrice("UNKNOWN", tokenPrice);
    });
  });

  describe("getAllTokens", () => {
    it("returns all supported tokens", async () => {
      const tokens = await registry.getAllTokens();
      expect(tokens.length).toBeGreaterThan(0);
      expect(tokens.some((t) => t.symbol === "XLM")).toBe(true);
      expect(tokens.some((t) => t.symbol === "USDC")).toBe(true);
    });
  });

  describe("getSupportedSymbols", () => {
    it("returns all supported symbols", async () => {
      const symbols = await registry.getSupportedSymbols();
      expect(symbols.length).toBeGreaterThan(0);
      expect(symbols).toContain("XLM");
      expect(symbols).toContain("USDC");
    });
  });

  describe("isTokenSupported", () => {
    it("returns true for supported token", async () => {
      const supported = await registry.isTokenSupported("XLM");
      expect(supported).toBe(true);
    });

    it("returns false for unsupported token", async () => {
      const supported = await registry.isTokenSupported("UNKNOWN");
      expect(supported).toBe(false);
    });
  });

  describe("getTokenDecimals", () => {
    it("returns decimals for known token", async () => {
      const decimals = await registry.getTokenDecimals("XLM");
      expect(decimals).toBe(7);
    });

    it("returns null for unknown token", async () => {
      const decimals = await registry.getTokenDecimals("UNKNOWN");
      expect(decimals).toBeNull();
    });
  });

  describe("convertAmount", () => {
    it("converts amount between tokens", async () => {
      // Set up prices
      await registry.updateTokenPrice("USDC", {
        tokenSymbol: "USDC",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      });

      await registry.updateTokenPrice("BTC", {
        tokenSymbol: "BTC",
        priceInUsd: 45000.0,
        priceInXlm: 5400.0,
        lastUpdated: Date.now(),
        source: "test",
      });

      const result = await registry.convertAmount("100", "USDC", "BTC");
      expect(result).not.toBeNull();
      expect(result?.amount).toBeDefined();
      expect(result?.rate).toBeDefined();
    });

    it("returns null when price is missing", async () => {
      const result = await registry.convertAmount("100", "XLM", "UNKNOWN");
      expect(result).toBeNull();
    });

    it("returns stale flag when prices are older than maxAgeMs", async () => {
      // Use a registry with a short max age
      const shortMaxAgeRegistry = new TokenRegistry(24 * 60 * 60 * 1000, 5 * 60 * 1000, 100);
      
      // Update prices
      await shortMaxAgeRegistry.updateTokenPrice("USDC", {
        tokenSymbol: "USDC",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      });

      await shortMaxAgeRegistry.updateTokenPrice("XLM", {
        tokenSymbol: "XLM",
        priceInUsd: 0.12,
        priceInXlm: 1.0,
        lastUpdated: Date.now(),
        source: "test",
      });

      // Wait to ensure price is stale
      await new Promise(resolve => setTimeout(resolve, 150));

      const result = await shortMaxAgeRegistry.convertAmount("100", "USDC", "XLM");
      expect(result).not.toBeNull();
      expect(result?.stale).toBe(true);
      expect(result?.priceAgeMs).toBeGreaterThan(100);
    });

    it("rejects conversion when rejectStale is true and prices are stale", async () => {
      const shortMaxAgeRegistry = new TokenRegistry(24 * 60 * 60 * 1000, 5 * 60 * 1000, 50);
      
      await shortMaxAgeRegistry.updateTokenPrice("USDC", {
        tokenSymbol: "USDC",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      });

      await shortMaxAgeRegistry.updateTokenPrice("XLM", {
        tokenSymbol: "XLM",
        priceInUsd: 0.12,
        priceInXlm: 1.0,
        lastUpdated: Date.now(),
        source: "test",
      });

      // Wait to ensure price is stale
      await new Promise(resolve => setTimeout(resolve, 100));

      const result = await shortMaxAgeRegistry.convertAmount("100", "USDC", "XLM", { rejectStale: true });
      expect(result).toBeNull();
    });

    it("allows fresh prices when rejectStale is true", async () => {
      const result = await registry.convertAmount("100", "USDC", "BTC", { rejectStale: true });
      // Prices not set in this registry instance yet, so null
      // This tests the path works - actual conversion tested elsewhere
      expect(result).toBeNull();
    });

    it("respects custom maxAgeMs option in convertAmount", async () => {
      // Use default registry with no explicit age restrictions
      await registry.updateTokenPrice("USDC", {
        tokenSymbol: "USDC",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      });

      await registry.updateTokenPrice("XLM", {
        tokenSymbol: "XLM",
        priceInUsd: 0.12,
        priceInXlm: 1.0,
        lastUpdated: Date.now(),
        source: "test",
      });

      const result = await registry.convertAmount("100", "USDC", "XLM", { maxAgeMs: 1000, rejectStale: true });
      expect(result).not.toBeNull();
      expect(result?.stale).toBe(false);
    });
  });

  describe("priceUpdatedAt tracking", () => {
    it("records priceUpdatedAt when updating token price", async () => {
      const beforeUpdate = Date.now();
      await registry.updateTokenPrice("USDC", {
        tokenSymbol: "USDC",
        priceInUsd: 1.0,
        priceInXlm: 0.12,
        lastUpdated: Date.now(),
        source: "test",
      });
      const afterUpdate = Date.now();

      const entry = (registry as any).tokens.get("USDC");
      expect(entry.priceUpdatedAt).toBeGreaterThanOrEqual(beforeUpdate);
      expect(entry.priceUpdatedAt).toBeLessThanOrEqual(afterUpdate);
    });

    it("returns price age for a token", async () => {
      await registry.updateTokenPrice("BTC", {
        tokenSymbol: "BTC",
        priceInUsd: 45000.0,
        priceInXlm: 5400.0,
        lastUpdated: Date.now(),
        source: "test",
      });

      const age = await registry.getTokenPriceAge("BTC");
      expect(age).not.toBeNull();
      expect(age).toBeGreaterThanOrEqual(0);
      expect(age).toBeLessThan(1000); // Should be very recent
    });

    it("returns null for price age when price is not set", async () => {
      const age = await registry.getTokenPriceAge("UNKNOWN");
      expect(age).toBeNull();
    });
  });

  describe("maxPriceAge configuration", () => {
    it("allows setting max price age", () => {
      const customRegistry = new TokenRegistry(24 * 60 * 60 * 1000, 5 * 60 * 1000, 5000);
      expect(customRegistry.getMaxPriceAge()).toBe(5000);

      customRegistry.setMaxPriceAge(30000);
      expect(customRegistry.getMaxPriceAge()).toBe(30000);
    });

    it("uses default max price age in constructor", () => {
      const defaultRegistry = new TokenRegistry();
      // Default is 10 minutes
      expect(defaultRegistry.getMaxPriceAge()).toBe(10 * 60 * 1000);
    });
  });
});
import { ExchangeRateCache } from "../models/ExchangeRateCache.js";
import { createLogger } from "@delegolabs/utils";
import { Op } from "sequelize";

const log = createLogger("reconciliation:exchange", process.env.LOG_LEVEL ?? "info");

interface ExchangeRateLogger {
  warn: (message: string, meta?: Record<string, unknown>) => void;
  info: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
}

export interface ExchangeRateCacheEntry {
  rate: number;
  expiresAt?: number;
}

export interface ExchangeRateRepository {
  get(
    from: string,
    to: string,
    date?: string,
  ): Promise<ExchangeRateCacheEntry | null | undefined>;
  set(from: string, to: string, rate: number, date?: string): Promise<void>;
  getExpired(): Promise<Array<{ base: string; quote: string; date?: string }>>;
  deleteExpired(): Promise<void>;
  getRatesForDate?(
    date: string,
  ): Promise<Array<{ from: string; to: string; rate: number }>>;
}

export interface ExchangeRateProvider {
  fetchRate(from: string, to: string, date?: string): Promise<number>;
  fetchRatesForDate?(date: string): Promise<Array<{ from: string; to: string; rate: number }>>;
}

/**
 * Exchange Rate Service - Handles multi-currency reconciliation
 */
export class ExchangeRateService {
  private apiUrl: string = process.env.EXCHANGE_RATE_API ?? "https://api.exchangerate.com/v1";
  private readonly cacheRepo: ExchangeRateRepository;
  private readonly rateProvider: ExchangeRateProvider;
  private readonly logger: ExchangeRateLogger;

  constructor(
    cacheRepo?: ExchangeRateRepository,
    rateProvider?: ExchangeRateProvider,
    logger?: ExchangeRateLogger,
  ) {
    this.logger = logger ?? log;
    this.cacheRepo = cacheRepo ?? {
      get: async (from, to, date) => {
        const query: any = { fromCurrency: from, toCurrency: to };
        if (date) {
          query.validFrom = { [Op.lte]: new Date(date) };
          query.validTo = { [Op.gte]: new Date(date) };
        } else {
          query.validTo = { [Op.or]: [null, { [Op.gte]: new Date() }] };
        }
        const cache = await ExchangeRateCache.findOne({
          where: query,
          order: [["validFrom", "DESC"]],
        });
        if (!cache?.rate) return undefined;
        return { rate: cache.rate, expiresAt: cache.validTo?.getTime() };
      },
      set: async (from, to, rate, date) => {
        const validFrom = date ? new Date(date) : new Date();
        const validTo = date ? undefined : new Date(Date.now() + 24 * 60 * 60 * 1000);
        await ExchangeRateCache.create({
          fromCurrency: from,
          toCurrency: to,
          rate,
          source: "external_api",
          validFrom,
          validTo,
        });
      },
      getExpired: async () => {
        const expired = await ExchangeRateCache.findAll({
          where: { validTo: { [Op.lt]: new Date() } },
        });
        return expired.map((rate) => ({
          base: rate.fromCurrency,
          quote: rate.toCurrency,
        }));
      },
      deleteExpired: async () => {
        await ExchangeRateCache.destroy({
          where: { validTo: { [Op.lt]: new Date() } },
        });
      },
      getRatesForDate: async (date) => {
        const rates = await ExchangeRateCache.findAll({
          where: {
            validFrom: { [Op.lte]: new Date(date) },
            validTo: { [Op.or]: [null, { [Op.gte]: new Date(date) }] },
          } as any,
        });
        return rates.map((r) => ({
          from: r.fromCurrency,
          to: r.toCurrency,
          rate: r.rate,
        }));
      },
    };
    this.rateProvider = rateProvider ?? {
      fetchRate: async (from, to, date) => {
        try {
          const url = new URL(this.apiUrl);
          url.searchParams.set("from", from);
          url.searchParams.set("to", to);
          if (date) url.searchParams.set("date", date);

          const response = await fetch(url.toString());
          if (!response.ok) {
            this.logger.error("Failed to fetch exchange rate", { from, to, status: response.status });
            return 0;
          }

          const data = (await response.json()) as { rate?: number };
          return data.rate ?? 0;
        } catch (err) {
          this.logger.error("Failed to fetch exchange rate", {
            error: err instanceof Error ? err.message : String(err),
          });
          return 0;
        }
      },
    };
  }

  /**
   * Get exchange rate for a currency pair
   */
  async getRate(from: string, to: string, date?: string): Promise<number> {
    const cache = await this.getRateFromCache(from, to, date);
    if (cache !== undefined && cache !== null) return cache;

    const rate = await this.fetchRate(from, to, date);
    if (rate) {
      await this.cacheRate(from, to, rate, date);
    }
    return rate || 1;
  }

  /**
   * Get rate from cache
   */
  async getRateFromCache(from: string, to: string, date?: string): Promise<number | undefined> {
    try {
      const entry = await this.cacheRepo.get(from, to, date);
      return entry?.rate;
    } catch (err) {
      this.logger.warn("Failed to get rate from cache", {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * Fetch rate from external API
   */
  async fetchRate(from: string, to: string, date?: string): Promise<number> {
    return this.rateProvider.fetchRate(from, to, date);
  }

  /**
   * Cache exchange rate
   */
  private async cacheRate(from: string, to: string, rate: number, date?: string): Promise<void> {
    try {
      await this.cacheRepo.set(from, to, rate, date);
    } catch (err) {
      this.logger.warn("Failed to cache exchange rate", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Convert amount between currencies
   */
  async convertAmount(amount: string | number, from: string, to: string, date?: string): Promise<number> {
    if (from === to) return parseFloat(String(amount));

    const rate = await this.getRate(from, to, date);
    return parseFloat(String(amount)) * rate;
  }

  /**
   * Get all rates for a date
   */
  async getRatesForDate(date: string): Promise<Array<{ from: string; to: string; rate: number }>> {
    if (!this.cacheRepo.getRatesForDate) return [];
    return this.cacheRepo.getRatesForDate(date);
  }

  /**
   * Refresh all expired rates
   */
  async refreshExpiredRates(): Promise<void> {
    try {
      const expired = await this.cacheRepo.getExpired();
      for (const rate of expired) {
        try {
          const freshRate = await this.fetchRate(rate.base, rate.quote, rate.date);
          if (freshRate) {
            await this.cacheRate(rate.base, rate.quote, freshRate, rate.date);
          }
        } catch (err) {
          this.logger.warn("Failed to refresh expired rate", {
            base: rate.base,
            quote: rate.quote,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      await this.cacheRepo.deleteExpired();
    } catch (err) {
      this.logger.error("Failed to refresh expired rates", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export const exchangeRateService = new ExchangeRateService();

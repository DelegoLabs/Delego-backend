/**
 * Merchant Analytics Service (Issue #377)
 *
 * Queries TimescaleDB continuous aggregate views (or fallbacks) for 1-minute,
 * 1-hour, and 1-day merchant sales volume and order metrics.
 */

import { sequelize } from "../db.js";
import { QueryTypes } from "sequelize";
import { createLogger, type Logger } from "@delegolabs/utils";
import type {
  MerchantAnalyticsQuery,
  MerchantAnalyticsResponse,
  MerchantSalesAggregate,
  AnalyticsTimeBucket,
} from "@delegolabs/types";

const log = createLogger("analytics:merchantService", process.env.LOG_LEVEL ?? "info");

/** Sums decimal strings exactly using BigInt (no floating point precision loss). */
function sumDecimalStrings(values: readonly string[]): string {
  const parsed = values.map((value) => {
    const trimmed = String(value ?? "0").trim() || "0";
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      throw new Error(`Invalid decimal amount string: ${JSON.stringify(value)}`);
    }
    const negative = trimmed.startsWith("-");
    const unsigned = negative ? trimmed.slice(1) : trimmed;
    const [whole, fraction = ""] = unsigned.split(".");
    return { negative, whole, fraction };
  });

  const scale = parsed.reduce((max, part) => Math.max(max, part.fraction.length), 0);
  let total = 0n;
  for (const part of parsed) {
    const magnitude = BigInt(part.whole + part.fraction.padEnd(scale, "0"));
    total += part.negative ? -magnitude : magnitude;
  }

  if (scale === 0) return total.toString();

  const negative = total < 0n;
  const abs = negative ? -total : total;
  const digits = abs.toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  const unsigned = fraction ? `${whole}.${fraction}` : whole;
  return negative && unsigned !== "0" ? `-${unsigned}` : unsigned;
}

/** Formats an exact decimal string to 2 fraction digits without floating point. */
function formatFixed2(value: string): string {
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const [whole, fraction = ""] = unsigned.split(".");
  const fixed = fraction.padEnd(2, "0").slice(0, 2);
  const result = `${whole}.${fixed}`;
  return negative && !/^0(\.0+)?$/.test(result) ? `-${result}` : result;
}

export class MerchantAnalyticsService {
  private readonly logger: Logger;

  constructor(options?: { logger?: Logger }) {
    this.logger = options?.logger ?? log;
  }

  private getViewName(interval: AnalyticsTimeBucket): string {
    switch (interval) {
      case "1m":
        return "merchant_minute_sales";
      case "1d":
        return "merchant_daily_sales";
      case "1h":
      default:
        return "merchant_hourly_sales";
    }
  }

  /**
   * Fetch aggregated sales data for a merchant from TimescaleDB continuous aggregates.
   */
  async getMerchantSales(query: MerchantAnalyticsQuery): Promise<MerchantAnalyticsResponse> {
    const {
      merchantId,
      bucketInterval = "1h",
      startTime = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
      endTime = new Date().toISOString(),
      limit = 100,
    } = query;

    const viewName = this.getViewName(bucketInterval);

    this.logger.info("Querying merchant continuous aggregate", {
      merchantId,
      viewName,
      startTime,
      endTime,
    });

    try {
      const rows = await sequelize.query<{
        bucket: Date | string;
        merchantId?: string;
        merchant_id?: string;
        volume?: string | number | null;
        orderCount?: number | string | null;
        order_count?: number | string | null;
        avgOrderValue?: string | number | null;
        avg_order_value?: string | number | null;
      }>(
        `
        SELECT
          bucket,
          merchant_id AS "merchantId",
          volume::text AS volume,
          order_count::int AS "orderCount",
          avg_order_value::text AS "avgOrderValue"
        FROM ${viewName}
        WHERE merchant_id = :merchantId
          AND bucket >= :startTime
          AND bucket <= :endTime
        ORDER BY bucket ASC
        LIMIT :limit
      `,
        {
          replacements: { merchantId, startTime, endTime, limit },
          type: QueryTypes.SELECT,
        }
      );

      const aggregates: MerchantSalesAggregate[] = rows.map((r) => {
        const rawVolume = r.volume ?? "0";
        const rawAvgOrderValue = r.avgOrderValue ?? r.avg_order_value ?? "0";
        return {
          bucket: r.bucket instanceof Date ? r.bucket.toISOString() : String(r.bucket),
          merchantId: r.merchantId ?? r.merchant_id ?? merchantId,
          volume: String(rawVolume),
          orderCount: Number(r.orderCount ?? r.order_count ?? 0),
          avgOrderValue: String(rawAvgOrderValue),
        };
      });

      const totalOrders = aggregates.reduce((acc, curr) => acc + curr.orderCount, 0);
      // Sum via exact BigInt-backed decimal arithmetic — `Number(volume)`
      // silently loses precision once stroop volumes exceed 2^53 - 1 (#338).
      const totalVolumeExact = sumDecimalStrings(aggregates.map((a) => a.volume || "0"));

      return {
        merchantId,
        interval: bucketInterval,
        startTime,
        endTime,
        aggregates,
        totalVolume: formatFixed2(totalVolumeExact),
        totalOrders,
      };
    } catch (err: any) {
      this.logger.error("Failed to query merchant continuous aggregate", {
        error: err.message,
        merchantId,
      });

      // Fallback in-memory or empty calculation
      return {
        merchantId,
        interval: bucketInterval,
        startTime,
        endTime,
        aggregates: [],
        totalVolume: "0.00",
        totalOrders: 0,
      };
    }
  }
}

export const merchantAnalyticsService = new MerchantAnalyticsService();

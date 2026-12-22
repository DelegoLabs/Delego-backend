/**
 * Hardened discount routes.
 *
 * Wraps the core discount handlers from ../src/routes/discounts.js with strict
 * input guards that run before any database work:
 *   - percentage discounts must be > 0 and <= 100 (no negatives, no > 100%)
 *   - fixed discounts must be finite and > 0
 *   - expiresAt / validUntil must be strictly after startsAt / validFrom
 *   - batch creation is capped at MAX_DISCOUNT_BATCH_SIZE items
 *
 * Every violation returns 400 VALIDATION_ERROR with per-field details.
 * `startsAt` / `expiresAt` are accepted as aliases of `validFrom` / `validUntil`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Route } from "@delegolabs/utils";
import { route, createLogger } from "@delegolabs/utils";
import { extractAuth, getAuthenticatedUserContext } from "../middleware/auth.js";
import { readJsonBody, InvalidJsonError, BodyTooLargeError } from "../src/request.js";
import { badRequest, notFound, unauthorized, forbidden, sendApiError } from "../src/errors.js";
import { Merchant, Discount } from "../src/models/index.js";
import {
  CreateDiscountSchema,
  createDiscountHandler as baseCreateDiscountHandler,
  formatDiscountResponse,
  isAuthorizedRole,
  type CreateDiscountDTO,
} from "../src/routes/discounts.js";

export * from "../src/routes/discounts.js";

const log = createLogger("gateway:discounts", process.env.LOG_LEVEL ?? "info");

export const DEFAULT_MAX_DISCOUNT_BATCH_SIZE = 100;
export const MAX_PERCENTAGE_DISCOUNT = 100;

/** Max number of discounts accepted in a single batch request (env: DISCOUNT_MAX_BATCH_SIZE). */
export function getMaxDiscountBatchSize(): number {
  const raw = Number.parseInt(process.env.DISCOUNT_MAX_BATCH_SIZE ?? "", 10);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_DISCOUNT_BATCH_SIZE;
}

export interface DiscountViolation {
  field: string;
  message: string;
}

type DiscountInput = Record<string, unknown>;

function isPlainObject(value: unknown): value is DiscountInput {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : null;
}

/**
 * Maps `startsAt` / `expiresAt` onto `validFrom` / `validUntil` (canonical names
 * win if both are present) and stringifies numeric discount values.
 * Mutates and returns the same object so cached parsed bodies stay in sync.
 */
export function normalizeDiscountInput(input: DiscountInput): DiscountInput {
  if (input.validFrom === undefined && input.startsAt !== undefined) {
    input.validFrom = input.startsAt;
  }
  if (input.validUntil === undefined && input.expiresAt !== undefined) {
    input.validUntil = input.expiresAt;
  }
  delete input.startsAt;
  delete input.expiresAt;
  if (typeof input.discountValue === "number") {
    input.discountValue = String(input.discountValue);
  }
  return input;
}

/**
 * Bounds and window checks for a single (already normalized) discount.
 * Returns an empty array when the input passes.
 */
export function validateDiscountBounds(input: unknown, fieldPrefix = ""): DiscountViolation[] {
  const at = (field: string) => `${fieldPrefix}${field}`;
  if (!isPlainObject(input)) {
    return [{ field: fieldPrefix.replace(/\.$/, "") || "body", message: "Discount must be an object" }];
  }

  const violations: DiscountViolation[] = [];
  const { discountType, discountValue } = input;

  if (discountValue !== undefined) {
    const raw = typeof discountValue === "string" ? discountValue.trim() : discountValue;
    const value = typeof raw === "string" && raw !== "" ? Number(raw) : typeof raw === "number" ? raw : NaN;

    if (!Number.isFinite(value)) {
      violations.push({ field: at("discountValue"), message: "Discount value must be a finite number" });
    } else if (value <= 0) {
      violations.push({
        field: at("discountValue"),
        message:
          discountType === "percentage"
            ? "Percentage discount cannot be zero or negative"
            : "Discount value must be greater than zero",
      });
    } else if (discountType === "percentage" && value > MAX_PERCENTAGE_DISCOUNT) {
      violations.push({
        field: at("discountValue"),
        message: `Percentage discount cannot exceed ${MAX_PERCENTAGE_DISCOUNT}%`,
      });
    }
  }

  const startsAt = parseTimestamp(input.validFrom);
  const expiresAt = parseTimestamp(input.validUntil);
  if (input.validFrom !== undefined && startsAt === null) {
    violations.push({ field: at("startsAt"), message: "startsAt must be a valid ISO date string" });
  }
  if (input.validUntil !== undefined && expiresAt === null) {
    violations.push({ field: at("expiresAt"), message: "expiresAt must be a valid ISO date string" });
  }
  if (startsAt !== null && expiresAt !== null && expiresAt <= startsAt) {
    violations.push({ field: at("expiresAt"), message: "expiresAt must be strictly after startsAt" });
  }

  return violations;
}

/** Full validation (bounds + schema) of one discount; normalizes in place. */
export function validateDiscountInput(
  input: unknown,
  fieldPrefix = "",
): { ok: true; data: CreateDiscountDTO } | { ok: false; details: DiscountViolation[] } {
  if (isPlainObject(input)) normalizeDiscountInput(input);

  const bounds = validateDiscountBounds(input, fieldPrefix);
  if (bounds.length > 0) return { ok: false, details: bounds };

  const parsed = CreateDiscountSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      details: parsed.error.errors.map((err) => ({
        field: `${fieldPrefix}${err.path.join(".")}`,
        message: err.message,
      })),
    };
  }
  return { ok: true, data: parsed.data };
}

export type BatchValidationResult =
  | { ok: true; items: CreateDiscountDTO[] }
  | { ok: false; message: string; details: DiscountViolation[] };

/**
 * Validates a batch body: `{ discounts: [...] }` or a bare array.
 * Rejects empty / oversized batches before inspecting any item.
 */
export function validateDiscountBatch(
  body: unknown,
  maxBatchSize: number = getMaxDiscountBatchSize(),
): BatchValidationResult {
  const list = Array.isArray(body) ? body : isPlainObject(body) ? body.discounts : undefined;

  if (!Array.isArray(list)) {
    return {
      ok: false,
      message: "Invalid request body",
      details: [{ field: "discounts", message: "discounts must be an array" }],
    };
  }
  if (list.length === 0) {
    return {
      ok: false,
      message: "Invalid request body",
      details: [{ field: "discounts", message: "discounts must contain at least one item" }],
    };
  }
  if (list.length > maxBatchSize) {
    return {
      ok: false,
      message: `Batch size ${list.length} exceeds the maximum of ${maxBatchSize}`,
      details: [{ field: "discounts", message: `At most ${maxBatchSize} discounts may be created per request` }],
    };
  }

  const details: DiscountViolation[] = [];
  const items: CreateDiscountDTO[] = [];
  const seenCodes = new Map<string, number>();

  list.forEach((item, index) => {
    const result = validateDiscountInput(item, `discounts.${index}.`);
    if (!result.ok) {
      details.push(...result.details);
      return;
    }
    const firstIndex = seenCodes.get(result.data.code);
    if (firstIndex !== undefined) {
      details.push({
        field: `discounts.${index}.code`,
        message: `Duplicate code '${result.data.code}' (also at discounts.${firstIndex})`,
      });
      return;
    }
    seenCodes.set(result.data.code, index);
    items.push(result.data);
  });

  if (details.length > 0) return { ok: false, message: "Invalid request body", details };
  return { ok: true, items };
}

function handleBodyError(err: unknown, req: IncomingMessage, res: ServerResponse): boolean {
  if (err instanceof InvalidJsonError || err instanceof BodyTooLargeError) {
    badRequest(res, err.message, req);
    return true;
  }
  return false;
}

/**
 * POST /api/v1/discounts and /api/v1/merchants/:merchantId/discounts.
 * Runs the bounds guard, then delegates to the core handler (which re-reads the
 * cached, normalized body).
 */
export async function createDiscountHandler(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string> = {},
): Promise<void> {
  // Let the core handler own the 401 path so auth errors keep precedence.
  if (!extractAuth(req).userId) {
    return baseCreateDiscountHandler(req, res, params);
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (handleBodyError(err, req, res)) return;
    return baseCreateDiscountHandler(req, res, params);
  }

  if (isPlainObject(body)) {
    normalizeDiscountInput(body);
    const violations = validateDiscountBounds(body);
    if (violations.length > 0) {
      badRequest(res, "Invalid request body", req, violations);
      return;
    }
  }

  return baseCreateDiscountHandler(req, res, params);
}

async function resolveMerchant(
  req: IncomingMessage,
  res: ServerResponse,
  userId: string,
  merchantId: string | undefined,
): Promise<Merchant | null> {
  if (merchantId) {
    const merchant = await Merchant.findByPk(merchantId);
    if (!merchant) notFound(res, `Merchant '${merchantId}' not found`, req);
    return merchant;
  }
  const merchant = await Merchant.findOne({
    where: { ownerUserId: userId },
    order: [["createdAt", "DESC"]],
  });
  if (!merchant) notFound(res, "No merchant profile found for authenticated user", req);
  return merchant;
}

/**
 * POST /api/v1/discounts/batch and /api/v1/merchants/:merchantId/discounts/batch.
 * Validates batch size and every item before touching the database.
 */
export async function createDiscountBatchHandler(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string> = {},
): Promise<void> {
  try {
    const auth = extractAuth(req);
    if (!auth.userId) {
      unauthorized(res, "Authentication required", req);
      return;
    }

    const rawBody = await readJsonBody(req);
    const validation = validateDiscountBatch(rawBody);
    if (!validation.ok) {
      badRequest(res, validation.message, req, validation.details);
      return;
    }

    const bodyMerchantId = isPlainObject(rawBody) && typeof rawBody.merchantId === "string" ? rawBody.merchantId : undefined;
    const merchantId = params.merchantId ?? bodyMerchantId ?? (req.headers["x-merchant-id"] as string | undefined);
    const merchant = await resolveMerchant(req, res, auth.userId, merchantId);
    if (!merchant) return;

    const userContext = getAuthenticatedUserContext(req);
    const roles = userContext?.roles ?? [];
    const isOwner = merchant.ownerUserId === auth.userId;
    if (!isOwner && !isAuthorizedRole(roles, userContext?.permissions ?? [])) {
      forbidden(res, "Forbidden: Only merchant owners or authorized staff can create discounts", req);
      return;
    }
    if (!isOwner && !roles.includes("admin") && !roles.some((r) => r.startsWith("merchant:"))) {
      forbidden(res, "Forbidden: You are not authorized to create discounts for this merchant store", req);
      return;
    }

    const codes = validation.items.map((d) => d.code);
    const existing = await Discount.findAll({ where: { merchantId: merchant.id, code: codes } });
    if (existing.length > 0) {
      sendApiError(
        res,
        409,
        "DUPLICATE_DISCOUNT_CODE",
        `Discount codes already exist for this merchant: ${existing.map((d) => d.code).join(", ")}`,
        req,
      );
      return;
    }

    const created = await Discount.bulkCreate(
      validation.items.map((data) => ({
        merchantId: merchant.id,
        code: data.code,
        discountType: data.discountType,
        discountValue: data.discountValue,
        minOrderStroops: data.minOrderStroops ?? null,
        maxUses: data.maxUses ?? null,
        usesCount: 0,
        validFrom: new Date(data.validFrom),
        validUntil: new Date(data.validUntil),
        isActive: true,
      })),
    );

    log.info("Discount batch created", { merchantId: merchant.id, count: created.length, userId: auth.userId });

    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: created.map(formatDiscountResponse), error: null }));
  } catch (err: any) {
    if (handleBodyError(err, req, res)) return;
    if (
      err?.name === "SequelizeUniqueConstraintError" ||
      err?.errors?.some((e: any) => e.type === "unique violation")
    ) {
      sendApiError(res, 409, "DUPLICATE_DISCOUNT_CODE", "One or more discount codes already exist", req);
      return;
    }
    log.error("Failed to create discount batch", { error: err instanceof Error ? err.message : String(err) });
    sendApiError(res, 500, "DISCOUNT_CREATE_FAILED", "Failed to create discounts", req);
  }
}

export function registerDiscountRoutes(): Route[] {
  return [
    route("POST", "/api/v1/merchants/:merchantId/discounts", createDiscountHandler),
    route("POST", "/api/v1/discounts", createDiscountHandler),
    route("POST", "/api/v1/merchants/:merchantId/discounts/batch", createDiscountBatchHandler),
    route("POST", "/api/v1/discounts/batch", createDiscountBatchHandler),
  ];
}

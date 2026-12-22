import { z } from "zod";

export class ValidationError extends Error {
  public readonly fieldPath: string;
  public readonly expectedType: string;

  constructor(fieldPath: string, expectedType: string) {
    super(`Validation failed at "${fieldPath}": expected ${expectedType}`);
    this.name = "ValidationError";
    this.fieldPath = fieldPath;
    this.expectedType = expectedType;
  }
}

export const HealthCheckResponseSchema = z.object({
  status: z.enum(["ok", "degraded", "down"]),
  service: z.string(),
  version: z.string(),
  timestamp: z.string(),
});

export const DelegationStatusSchema = z.enum([
  "pending",
  "active",
  "paused",
  "revoked",
  "expired",
]);

/**
 * Signed base-10 integer string (e.g. an i128 value) parsed to BigInt without
 * passing through a lossy JS number.
 */
export const BigIntStringSchema = z
  .string()
  .regex(/^-?\d+$/, "Must be a valid base-10 integer string")
  .transform((value) => BigInt(value));

export type BigIntString = z.infer<typeof BigIntStringSchema>;

/**
 * Non-negative stroop amount encoded as a canonical decimal integer string.
 * Rejects fractions, signs, scientific notation, whitespace and leading zeros.
 */
export const StroopAmountStringSchema = z
  .string()
  .regex(/^(0|[1-9]\d*)$/, "Must be a non-negative base-10 integer string")
  .transform((value) => BigInt(value));

export type StroopAmountString = z.infer<typeof StroopAmountStringSchema>;

/**
 * Accepts stroop amounts as safe non-negative integers, bigints, or decimal
 * integer strings and normalises them to bigint.
 */
export const StroopAmountSchema = z
  .union([
    z.bigint().refine((value) => value >= 0n, "Must be a non-negative integer"),
    z
      .number()
      .int("Must be an integer")
      .refine((value) => Number.isSafeInteger(value), "Must be a safe integer")
      .refine((value) => value >= 0, "Must be a non-negative integer"),
    StroopAmountStringSchema,
  ])
  .transform((value) => (typeof value === "bigint" ? value : BigInt(value)));

export type StroopAmount = z.infer<typeof StroopAmountSchema>;

export const SpendingPolicySchema = z.object({
  maxPerTransaction: StroopAmountSchema,
  maxTotal: StroopAmountSchema,
  allowedMerchants: z.array(z.string()),
  expiresAt: z.string().nullable(),
});

export const DelegationSchema = z.object({
  id: z.string(),
  userId: z.string(),
  agentId: z.string(),
  status: DelegationStatusSchema,
  policy: SpendingPolicySchema,
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type ValidatedDelegation = z.infer<typeof DelegationSchema>;

export const OrderStatusSchema = z.enum([
  "draft",
  "pending_approval",
  "approved",
  "escrowed",
  "fulfilled",
  "settled",
  "cancelled",
  "disputed",
]);

export const OrderLineItemSchema = z.object({
  productId: z.string(),
  quantity: z.number(),
  unitPriceStroops: StroopAmountSchema,
});

export const OrderSchema = z.object({
  id: z.string(),
  userId: z.string(),
  delegationId: z.string(),
  merchantId: z.string(),
  status: OrderStatusSchema,
  lineItems: z.array(OrderLineItemSchema),
  totalStroops: StroopAmountSchema,
  escrowContractId: z.string().nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type ValidatedOrder = z.infer<typeof OrderSchema>;

/**
 * Request metadata included on gateway responses (see gateway/src/errors.ts).
 */
export const ApiMetaSchema = z.object({
  requestId: z.string().min(1),
  timestamp: z.string().min(1),
});

export type ApiMeta = z.infer<typeof ApiMetaSchema>;

export const ApiErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.unknown().optional(),
});

export type ValidatedApiError = z.infer<typeof ApiErrorSchema>;

/**
 * Standard error response envelope: `data` is always null and `error` carries
 * the structured failure payload.
 */
export const ApiErrorEnvelopeSchema = z.object({
  data: z.null(),
  error: ApiErrorSchema,
  meta: ApiMetaSchema.optional(),
});

export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

export const ApiResponseSchema = <T extends z.ZodType>(dataSchema: T) =>
  z.object({
    data: dataSchema.nullable(),
    error: ApiErrorSchema.nullable(),
    meta: ApiMetaSchema.optional(),
  });

/**
 * Cursor-paginated response envelope (`items` + opaque `nextCursor`, null on
 * the final page), as used by storefront product listings.
 */
export const CursorPaginatedResponseSchema = <T extends z.ZodType>(
  itemSchema: T
) =>
  z.object({
    items: z.array(itemSchema),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean().optional(),
    totalCount: z.number().int().nonnegative().optional(),
  });

/**
 * Offset-paginated response envelope matching `@delegolabs/types`'
 * `PaginatedResponse<T>`.
 */
export const PaginatedResponseSchema = <T extends z.ZodType>(itemSchema: T) =>
  z.object({
    items: z.array(itemSchema),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    limit: z.number().int().positive(),
  });

export function validateResponse<S extends z.ZodTypeAny>(
  data: unknown,
  schema: S
): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const fieldPath = firstIssue.path.join(".") || "root";
    const expectedType = firstIssue.message;
    throw new ValidationError(fieldPath, expectedType);
  }
  return result.data;
}

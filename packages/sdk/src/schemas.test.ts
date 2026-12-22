import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  validateResponse,
  ValidationError,
  DelegationSchema,
  OrderSchema,
  HealthCheckResponseSchema,
  ApiResponseSchema,
  ApiErrorSchema,
  ApiErrorEnvelopeSchema,
  ApiMetaSchema,
  BigIntStringSchema,
  StroopAmountStringSchema,
  StroopAmountSchema,
  CursorPaginatedResponseSchema,
  PaginatedResponseSchema,
} from "./schemas.js";

describe("validateResponse", () => {
  it("validates valid response and returns typed data", () => {
    const data = {
      id: "123",
      userId: "user-1",
      agentId: "agent-1",
      status: "active",
      policy: {
        maxPerTransaction: 1000n,
        maxTotal: 10000n,
        allowedMerchants: [],
        expiresAt: null,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = validateResponse(data, DelegationSchema);
    expect(result.id).toBe("123");
    expect(result.status).toBe("active");
  });

  it("throws ValidationError with field path for missing required field", () => {
    const data = {
      id: "123",
      // missing userId
    };

    expect(() => validateResponse(data, DelegationSchema)).toThrow(
      ValidationError
    );
    expect(() => validateResponse(data, DelegationSchema)).toThrow(
      'Validation failed at "userId"'
    );
  });

  it("throws ValidationError for invalid enum value", () => {
    const data = {
      id: "123",
      userId: "user-1",
      agentId: "agent-1",
      status: "invalid-status",
      policy: {
        maxPerTransaction: 1000n,
        maxTotal: 10000n,
        allowedMerchants: [],
        expiresAt: null,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    expect(() => validateResponse(data, DelegationSchema)).toThrow(
      ValidationError
    );
  });

  it("strips extra fields in strict mode", () => {
    const data = {
      id: "123",
      userId: "user-1",
      agentId: "agent-1",
      status: "active",
      policy: {
        maxPerTransaction: 1000n,
        maxTotal: 10000n,
        allowedMerchants: [],
        expiresAt: null,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
      extraField: "should be stripped",
    };

    const result = validateResponse(data, DelegationSchema);
    expect(result).not.toHaveProperty("extraField");
  });

  it("validates ApiResponse wrapper", () => {
    const rawData = {
      data: {
        id: "123",
        userId: "user-1",
        agentId: "agent-1",
        status: "active",
        policy: {
          maxPerTransaction: 1000n,
          maxTotal: 10000n,
          allowedMerchants: [],
          expiresAt: null,
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      error: null,
    };

    const schema = ApiResponseSchema(DelegationSchema);
    const result = validateResponse(rawData, schema);
    expect(result.data).toBeTruthy();
    expect(result.error).toBeNull();
  });

  it("validates Order schema", () => {
    const data = {
      id: "order-1",
      userId: "user-1",
      delegationId: "del-1",
      merchantId: "merchant-1",
      status: "escrowed",
      lineItems: [
        {
          productId: "prod-1",
          quantity: 2,
          unitPriceStroops: 500n,
        },
      ],
      totalStroops: 1000n,
      escrowContractId: "escrow-1",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = validateResponse(data, OrderSchema);
    expect(result.id).toBe("order-1");
    expect(result.lineItems).toHaveLength(1);
  });

  it("validates HealthCheckResponse schema", () => {
    const data = {
      status: "ok",
      service: "gateway",
      version: "1.0.0",
      timestamp: "2024-01-01T00:00:00Z",
    };

    const result = validateResponse(data, HealthCheckResponseSchema);
    expect(result.status).toBe("ok");
  });
});

describe("BigInt and stroop amount schemas", () => {
  it("parses signed base-10 integer strings without precision loss", () => {
    const huge = "900719925474099312345678901234567890";
    expect(validateResponse(huge, BigIntStringSchema)).toBe(BigInt(huge));
    expect(validateResponse("-12345678901234567890", BigIntStringSchema)).toBe(
      -12345678901234567890n
    );
    expect(validateResponse("0", BigIntStringSchema)).toBe(0n);
  });

  it.each([
    ["decimal string", "12.5"],
    ["scientific notation", "1e10"],
    ["plus sign", "+100"],
    ["whitespace", " 100"],
    ["empty string", ""],
    ["letters", "abc"],
    ["number input", 100],
    ["bigint input", 100n],
  ])("rejects non-integer BigInt string input: %s", (_label, value) => {
    expect(BigIntStringSchema.safeParse(value).success).toBe(false);
  });

  it("parses canonical non-negative stroop amount strings", () => {
    expect(validateResponse("0", StroopAmountStringSchema)).toBe(0n);
    expect(validateResponse("100000000000000000000", StroopAmountStringSchema)).toBe(
      100000000000000000000n
    );
  });

  it.each([
    ["negative amount", "-1"],
    ["leading zero", "01"],
    ["decimal amount", "1.5"],
    ["scientific notation", "1e5"],
    ["plus sign", "+5"],
    ["whitespace", " 5"],
    ["letters", "5x"],
    ["empty string", ""],
    ["number input", 9007199254740993],
  ])("rejects invalid stroop amount input: %s", (_label, value) => {
    expect(StroopAmountStringSchema.safeParse(value).success).toBe(false);
  });

  it("normalises bigint, safe number, and string stroop amounts to bigint", () => {
    expect(validateResponse("5000", StroopAmountSchema)).toBe(5000n);
    expect(validateResponse(5000, StroopAmountSchema)).toBe(5000n);
    expect(validateResponse(5000n, StroopAmountSchema)).toBe(5000n);
    expect(validateResponse("900719925474099300000", StroopAmountSchema)).toBe(
      900719925474099300000n
    );
  });

  it.each([
    ["negative number", -1],
    ["negative bigint", -1n],
    ["negative string", "-1"],
    ["fractional number", 1.5],
    ["unsafe integer", 9007199254740992],
    ["non-numeric string", "ten"],
  ])("rejects invalid stroop amount: %s", (_label, value) => {
    expect(StroopAmountSchema.safeParse(value).success).toBe(false);
  });

  it("accepts string stroop amounts in delegation policy and order schemas", () => {
    const delegation = validateResponse(
      {
        id: "d-1",
        userId: "u-1",
        agentId: "a-1",
        status: "active",
        policy: {
          maxPerTransaction: "900719925474099300000",
          maxTotal: "1000000000000000000000",
          allowedMerchants: ["m-1"],
          expiresAt: null,
        },
        createdAt: "2024-01-01T00:00:00Z",
        updatedAt: "2024-01-01T00:00:00Z",
      },
      DelegationSchema
    );
    expect(delegation.policy.maxPerTransaction).toBe(900719925474099300000n);
    expect(delegation.policy.maxTotal).toBe(1000000000000000000000n);

    const order = validateResponse(
      {
        id: "o-1",
        userId: "u-1",
        delegationId: "d-1",
        merchantId: "m-1",
        status: "escrowed",
        lineItems: [
          {
            productId: "p-1",
            quantity: 3,
            unitPriceStroops: "100000000000000000",
          },
        ],
        totalStroops: "300000000000000000",
        escrowContractId: null,
        createdAt: "2024-01-01T00:00:00Z",
        updatedAt: "2024-01-01T00:00:00Z",
      },
      OrderSchema
    );
    expect(order.lineItems[0].unitPriceStroops).toBe(100000000000000000n);
    expect(order.totalStroops).toBe(300000000000000000n);
  });
});

describe("pagination schemas", () => {
  const itemSchema = z.object({
    id: z.string(),
    amountStroops: StroopAmountSchema.optional(),
  });
  const PageSchema = CursorPaginatedResponseSchema(itemSchema);
  const OffsetSchema = PaginatedResponseSchema(itemSchema);

  it("validates a cursor-paginated page with a next cursor", () => {
    const result = validateResponse(
      {
        items: [{ id: "p-1", amountStroops: "100" }, { id: "p-2" }],
        nextCursor: "eyJpZCI6InAtMiJ9",
        hasMore: true,
        totalCount: 42,
      },
      PageSchema
    );

    expect(result.items).toHaveLength(2);
    expect(result.items[0].amountStroops).toBe(100n);
    expect(result.nextCursor).toBe("eyJpZCI6InAtMiJ9");
    expect(result.totalCount).toBe(42);
  });

  it("validates the final cursor page with nextCursor null and no items", () => {
    const result = validateResponse(
      { items: [], nextCursor: null, hasMore: false, totalCount: 0 },
      PageSchema
    );
    expect(result.items).toEqual([]);
    expect(result.nextCursor).toBeNull();
    expect(result.hasMore).toBe(false);
  });

  it.each([
    [
      "missing nextCursor",
      { items: [] },
      "nextCursor",
    ],
    [
      "non-string nextCursor",
      { items: [], nextCursor: 123 },
      "nextCursor",
    ],
    [
      "items is not an array",
      { items: "not-an-array", nextCursor: null },
      "items",
    ],
    [
      "invalid item payload",
      { items: [{ id: 42 }], nextCursor: null },
      "items.0.id",
    ],
    [
      "negative totalCount",
      { items: [], nextCursor: null, totalCount: -1 },
      "totalCount",
    ],
    [
      "fractional totalCount",
      { items: [], nextCursor: null, totalCount: 1.5 },
      "totalCount",
    ],
  ])("rejects invalid cursor page: %s", (_label, payload, expectedPath) => {
    expect(() => validateResponse(payload, PageSchema)).toThrow(ValidationError);
    expect(() => validateResponse(payload, PageSchema)).toThrow(
      `Validation failed at "${expectedPath}"`
    );
  });

  it("validates offset-paginated responses", () => {
    const result = validateResponse(
      {
        items: [{ id: "p-1" }],
        total: 25,
        page: 2,
        limit: 10,
      },
      OffsetSchema
    );
    expect(result.page).toBe(2);
    expect(result.total).toBe(25);
  });

  it.each([
    ["non-positive page", { items: [], total: 1, page: 0, limit: 10 }, "page"],
    ["non-positive limit", { items: [], total: 1, page: 1, limit: 0 }, "limit"],
    ["negative total", { items: [], total: -1, page: 1, limit: 10 }, "total"],
    ["missing items", { total: 1, page: 1, limit: 10 }, "items"],
  ])("rejects invalid offset page: %s", (_label, payload, expectedPath) => {
    expect(() => validateResponse(payload, OffsetSchema)).toThrow(
      `Validation failed at "${expectedPath}"`
    );
  });
});

describe("API error envelopes", () => {
  it("validates a structured error envelope with metadata and details", () => {
    const result = validateResponse(
      {
        data: null,
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid request body",
          details: [{ field: "email", message: "Expected string" }],
        },
        meta: {
          requestId: "req-123",
          timestamp: "2024-01-01T00:00:00.000Z",
        },
      },
      ApiErrorEnvelopeSchema
    );

    expect(result.data).toBeNull();
    expect(result.error.code).toBe("VALIDATION_ERROR");
    expect(result.error.details).toEqual([
      { field: "email", message: "Expected string" },
    ]);
    expect(result.meta?.requestId).toBe("req-123");
  });

  it("allows error envelopes without optional details or meta", () => {
    const result = validateResponse(
      {
        data: null,
        error: { code: "NOT_FOUND", message: "Order not found" },
      },
      ApiErrorEnvelopeSchema
    );
    expect(result.error.details).toBeUndefined();
    expect(result.meta).toBeUndefined();
  });

  it.each([
    [
      "non-null data",
      { data: { id: "o-1" }, error: { code: "X", message: "Y" } },
      "data",
    ],
    [
      "missing error",
      { data: null },
      "error",
    ],
    [
      "empty error code",
      { data: null, error: { code: "", message: "Boom" } },
      "error.code",
    ],
    [
      "missing error message",
      { data: null, error: { code: "X" } },
      "error.message",
    ],
    [
      "invalid meta requestId",
      {
        data: null,
        error: { code: "X", message: "Y" },
        meta: { requestId: "", timestamp: "2024-01-01T00:00:00Z" },
      },
      "meta.requestId",
    ],
    [
      "invalid meta timestamp",
      {
        data: null,
        error: { code: "X", message: "Y" },
        meta: { requestId: "req-1", timestamp: 123 },
      },
      "meta.timestamp",
    ],
  ])("rejects invalid error envelope: %s", (_label, payload, expectedPath) => {
    expect(() => validateResponse(payload, ApiErrorEnvelopeSchema)).toThrow(
      ValidationError
    );
    expect(() => validateResponse(payload, ApiErrorEnvelopeSchema)).toThrow(
      `Validation failed at "${expectedPath}"`
    );
  });

  it("validates ApiErrorSchema directly", () => {
    expect(
      validateResponse(
        { code: "RATE_LIMIT_EXCEEDED", message: "Slow down" },
        ApiErrorSchema
      )
    ).toEqual({ code: "RATE_LIMIT_EXCEEDED", message: "Slow down" });
    expect(ApiErrorSchema.safeParse({ code: "X" }).success).toBe(false);
  });

  it("validates ApiMetaSchema directly", () => {
    expect(
      validateResponse(
        { requestId: "req-1", timestamp: "2024-01-01T00:00:00Z" },
        ApiMetaSchema
      ).requestId
    ).toBe("req-1");
    expect(ApiMetaSchema.safeParse({ requestId: "req-1" }).success).toBe(false);
  });

  it("validates success and error responses through ApiResponseSchema with meta", () => {
    const schema = ApiResponseSchema(DelegationSchema);
    const meta = { requestId: "req-1", timestamp: "2024-01-01T00:00:00Z" };

    const errorResponse = validateResponse(
      {
        data: null,
        error: { code: "NOT_FOUND", message: "Delegation not found", details: { id: "d-1" } },
        meta,
      },
      schema
    );
    expect(errorResponse.data).toBeNull();
    expect(errorResponse.error?.code).toBe("NOT_FOUND");
    expect(errorResponse.meta).toEqual(meta);

    expect(() =>
      validateResponse(
        { data: null, error: { code: "X", message: "Y" }, meta: { requestId: "req-1" } },
        schema
      )
    ).toThrow(ValidationError);
  });
});

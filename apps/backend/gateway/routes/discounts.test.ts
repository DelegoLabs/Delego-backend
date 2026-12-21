import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CreateDiscountSchema,
  DEFAULT_MAX_DISCOUNT_BATCH_SIZE,
  createDiscountBatchHandler,
  createDiscountHandler,
  getMaxDiscountBatchSize,
  registerDiscountRoutes,
  validateDiscountBatch,
  validateDiscountBounds,
  validateDiscountInput,
} from "./discounts.js";

const { merchantFindByPk, merchantFindOne, discountFindOne, discountFindAll, discountCreate, discountBulkCreate } =
  vi.hoisted(() => ({
    merchantFindByPk: vi.fn(),
    merchantFindOne: vi.fn(),
    discountFindOne: vi.fn(),
    discountFindAll: vi.fn(),
    discountCreate: vi.fn(),
    discountBulkCreate: vi.fn(),
  }));

const { extractAuthMock, getUserContextMock } = vi.hoisted(() => ({
  extractAuthMock: vi.fn(),
  getUserContextMock: vi.fn(),
}));

const bodyState = vi.hoisted(() => ({ body: {} as unknown }));

vi.mock("../middleware/auth.js", () => ({
  extractAuth: (req: IncomingMessage) => extractAuthMock(req),
  getAuthenticatedUserContext: (req: IncomingMessage) => getUserContextMock(req),
}));

vi.mock("../src/models/index.js", () => ({
  Merchant: { findByPk: merchantFindByPk, findOne: merchantFindOne },
  Discount: {
    findOne: discountFindOne,
    findAll: discountFindAll,
    create: discountCreate,
    bulkCreate: discountBulkCreate,
  },
}));

vi.mock("../src/request.js", () => ({
  readJsonBody: vi.fn(async () => bodyState.body),
  InvalidJsonError: class InvalidJsonError extends Error {},
  BodyTooLargeError: class BodyTooLargeError extends Error {},
}));

type MockResponse = ServerResponse & { statusCode: number; body: string; headersSent: boolean };

function createResponse(): MockResponse {
  return {
    statusCode: 0,
    body: "",
    headersSent: false,
    setHeader() {},
    writeHead(status: number) {
      this.statusCode = status;
      this.headersSent = true;
    },
    end(body?: string) {
      if (body) this.body = body;
    },
  } as unknown as MockResponse;
}

function createRequest(): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage;
  req.headers = { authorization: "Bearer valid-token" };
  return req;
}

const merchant = { id: "merchant-123", ownerUserId: "user-owner-1" };

function validDiscount(overrides: Record<string, unknown> = {}) {
  return {
    code: "SUMMER2026",
    discountType: "percentage",
    discountValue: "20",
    validFrom: "2026-06-01T00:00:00.000Z",
    validUntil: "2026-08-31T23:59:59.000Z",
    ...overrides,
  };
}

function fakeRecord(data: Record<string, any>) {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return { id: `d-${data.code}`, usesCount: 0, isActive: true, createdAt: now, updatedAt: now, ...data };
}

beforeEach(() => {
  vi.clearAllMocks();
  extractAuthMock.mockReturnValue({ userId: "user-owner-1", token: "valid-token" });
  getUserContextMock.mockReturnValue({ roles: ["merchant:owner"], permissions: ["catalog:write"] });
  merchantFindByPk.mockResolvedValue(merchant);
  merchantFindOne.mockResolvedValue(merchant);
  discountFindOne.mockResolvedValue(null);
  discountFindAll.mockResolvedValue([]);
  discountCreate.mockImplementation(async (data) => fakeRecord(data));
  discountBulkCreate.mockImplementation(async (rows: any[]) => rows.map(fakeRecord));
});

afterEach(() => {
  delete process.env.DISCOUNT_MAX_BATCH_SIZE;
});

describe("route registration", () => {
  it("exports the core schema and handlers", () => {
    expect(CreateDiscountSchema).toBeDefined();
    expect(createDiscountHandler).toBeDefined();
    expect(createDiscountBatchHandler).toBeDefined();
  });

  it("registers single and batch routes for merchant-scoped and root paths", () => {
    const routes = registerDiscountRoutes();
    expect(routes).toHaveLength(4);
    for (const r of routes) expect(r.method).toBe("POST");

    const match = (path: string) => routes.filter((r) => r.pattern.test(path));
    expect(match("/api/v1/discounts")).toHaveLength(1);
    expect(match("/api/v1/discounts/batch")).toHaveLength(1);
    expect(match("/api/v1/merchants/m-1/discounts")).toHaveLength(1);
    expect(match("/api/v1/merchants/m-1/discounts/batch")).toHaveLength(1);
    expect(match("/api/v1/discounts/batch")[0].handler).toBe(createDiscountBatchHandler);
  });
});

describe("validateDiscountBounds", () => {
  it.each(["-1", "-0.01", "0", "100.01", "101", "1000", "NaN", "Infinity", "", "abc"])(
    "rejects percentage value %s",
    (value) => {
      const v = validateDiscountBounds(validDiscount({ discountValue: value }));
      expect(v.map((x) => x.field)).toContain("discountValue");
    },
  );

  it.each(["0.5", "1", "50", "100"])("accepts percentage value %s", (value) => {
    expect(validateDiscountBounds(validDiscount({ discountValue: value }))).toEqual([]);
  });

  it("rejects negative and non-finite fixed discounts but allows large positive ones", () => {
    const fixed = (discountValue: string) => validDiscount({ discountType: "fixed_stroops", discountValue });
    expect(validateDiscountBounds(fixed("-5"))).toHaveLength(1);
    expect(validateDiscountBounds(fixed("Infinity"))).toHaveLength(1);
    expect(validateDiscountBounds(fixed("5000000"))).toEqual([]);
  });

  it("rejects expiresAt equal to startsAt", () => {
    const v = validateDiscountBounds(
      validDiscount({ validFrom: "2026-06-01T00:00:00.000Z", validUntil: "2026-06-01T00:00:00.000Z" }),
    );
    expect(v).toEqual([{ field: "expiresAt", message: "expiresAt must be strictly after startsAt" }]);
  });

  it("rejects expiresAt before startsAt", () => {
    const v = validateDiscountBounds(
      validDiscount({ validFrom: "2026-06-02T00:00:00.000Z", validUntil: "2026-06-01T00:00:00.000Z" }),
    );
    expect(v[0].field).toBe("expiresAt");
  });

  it("rejects unparseable dates", () => {
    const v = validateDiscountBounds(validDiscount({ validFrom: "not-a-date", validUntil: 12 }));
    expect(v.map((x) => x.field)).toEqual(["startsAt", "expiresAt"]);
  });

  it("prefixes fields and rejects non-object input", () => {
    expect(validateDiscountBounds(validDiscount({ discountValue: "-1" }), "discounts.3.")[0].field).toBe(
      "discounts.3.discountValue",
    );
    expect(validateDiscountBounds(null)[0].message).toBe("Discount must be an object");
  });
});

describe("validateDiscountInput", () => {
  it("maps startsAt/expiresAt aliases and numeric values onto the canonical schema", () => {
    const input: Record<string, unknown> = {
      code: "WINTER",
      discountType: "percentage",
      discountValue: 15,
      startsAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2026-12-31T00:00:00.000Z",
    };
    const result = validateDiscountInput(input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.validFrom).toBe("2026-12-01T00:00:00.000Z");
      expect(result.data.validUntil).toBe("2026-12-31T00:00:00.000Z");
      expect(result.data.discountValue).toBe("15");
    }
  });

  it("rejects alias windows where expiresAt <= startsAt", () => {
    const result = validateDiscountInput({
      code: "WINTER",
      discountType: "percentage",
      discountValue: "15",
      startsAt: "2026-12-31T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    });
    expect(result.ok).toBe(false);
  });

  it("surfaces schema errors when bounds pass", () => {
    const result = validateDiscountInput(validDiscount({ code: "lower-case" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.details[0].field).toBe("code");
  });
});

describe("validateDiscountBatch", () => {
  it("defaults the batch cap and honours DISCOUNT_MAX_BATCH_SIZE", () => {
    expect(getMaxDiscountBatchSize()).toBe(DEFAULT_MAX_DISCOUNT_BATCH_SIZE);
    process.env.DISCOUNT_MAX_BATCH_SIZE = "5";
    expect(getMaxDiscountBatchSize()).toBe(5);
    process.env.DISCOUNT_MAX_BATCH_SIZE = "-3";
    expect(getMaxDiscountBatchSize()).toBe(DEFAULT_MAX_DISCOUNT_BATCH_SIZE);
  });

  it("accepts a batch exactly at the cap", () => {
    const items = Array.from({ length: 3 }, (_, i) => validDiscount({ code: `CODE${i}` }));
    const result = validateDiscountBatch({ discounts: items }, 3);
    expect(result.ok).toBe(true);
  });

  it("rejects a batch one over the cap without inspecting items", () => {
    const items = Array.from({ length: 4 }, () => ({ garbage: true }));
    const result = validateDiscountBatch({ discounts: items }, 3);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toBe("Batch size 4 exceeds the maximum of 3");
      expect(result.details).toHaveLength(1);
    }
  });

  it("rejects missing, non-array and empty batches", () => {
    expect(validateDiscountBatch({}).ok).toBe(false);
    expect(validateDiscountBatch({ discounts: "x" }).ok).toBe(false);
    expect(validateDiscountBatch({ discounts: [] }).ok).toBe(false);
    expect(validateDiscountBatch(null).ok).toBe(false);
  });

  it("accepts a bare array body", () => {
    expect(validateDiscountBatch([validDiscount()]).ok).toBe(true);
  });

  it("reports every invalid item with its index, plus duplicate codes", () => {
    const result = validateDiscountBatch({
      discounts: [
        validDiscount({ code: "A" }),
        validDiscount({ code: "B", discountValue: "150" }),
        validDiscount({ code: "C", validUntil: "2026-05-01T00:00:00.000Z" }),
        validDiscount({ code: "A" }),
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.details.map((d) => d.field)).toEqual([
        "discounts.1.discountValue",
        "discounts.2.expiresAt",
        "discounts.3.code",
      ]);
    }
  });
});

describe("createDiscountHandler (hardened)", () => {
  async function post(body: unknown) {
    bodyState.body = body;
    const res = createResponse();
    await createDiscountHandler(createRequest(), res, { merchantId: "merchant-123" });
    return { res, json: JSON.parse(res.body || "null") };
  }

  it.each([
    ["negative percentage", { discountValue: "-10" }],
    ["percentage over 100", { discountValue: "150" }],
    ["expiresAt equal to startsAt", { validUntil: "2026-06-01T00:00:00.000Z" }],
    ["expiresAt before startsAt", { validUntil: "2026-05-01T00:00:00.000Z" }],
  ])("returns 400 for %s without touching the database", async (_label, overrides) => {
    const { res, json } = await post(validDiscount(overrides));
    expect(res.statusCode).toBe(400);
    expect(json.error.code).toBe("VALIDATION_ERROR");
    expect(merchantFindByPk).not.toHaveBeenCalled();
    expect(discountCreate).not.toHaveBeenCalled();
  });

  it("returns 400 when startsAt/expiresAt aliases form an inverted window", async () => {
    const body: Record<string, unknown> = validDiscount();
    delete body.validFrom;
    delete body.validUntil;
    body.startsAt = "2026-07-01T00:00:00.000Z";
    body.expiresAt = "2026-06-01T00:00:00.000Z";
    const { res } = await post(body);
    expect(res.statusCode).toBe(400);
  });

  it("creates a valid discount supplied with startsAt/expiresAt aliases", async () => {
    const body: Record<string, unknown> = validDiscount({ discountValue: "100" });
    delete body.validFrom;
    delete body.validUntil;
    body.startsAt = "2026-06-01T00:00:00.000Z";
    body.expiresAt = "2026-07-01T00:00:00.000Z";
    const { res } = await post(body);
    expect(res.statusCode).toBe(201);
    expect(discountCreate).toHaveBeenCalledWith(
      expect.objectContaining({ validFrom: new Date("2026-06-01T00:00:00.000Z"), discountValue: "100" }),
    );
  });

  it("keeps 401 precedence for unauthenticated requests", async () => {
    extractAuthMock.mockReturnValue({ userId: null, token: null });
    const { res } = await post(validDiscount({ discountValue: "-10" }));
    expect(res.statusCode).toBe(401);
  });
});

describe("createDiscountBatchHandler", () => {
  async function postBatch(body: unknown) {
    bodyState.body = body;
    const res = createResponse();
    await createDiscountBatchHandler(createRequest(), res, { merchantId: "merchant-123" });
    return { res, json: JSON.parse(res.body || "null") };
  }

  it("returns 400 for oversized batches before any database access", async () => {
    const items = Array.from({ length: DEFAULT_MAX_DISCOUNT_BATCH_SIZE + 1 }, (_, i) =>
      validDiscount({ code: `CODE${i}` }),
    );
    const { res, json } = await postBatch({ discounts: items });
    expect(res.statusCode).toBe(400);
    expect(json.error.message).toContain("exceeds the maximum");
    expect(merchantFindByPk).not.toHaveBeenCalled();
    expect(discountBulkCreate).not.toHaveBeenCalled();
  });

  it("returns 400 when any item violates bounds", async () => {
    const { res, json } = await postBatch({
      discounts: [validDiscount({ code: "OK" }), validDiscount({ code: "BAD", discountValue: "-1" })],
    });
    expect(res.statusCode).toBe(400);
    expect(json.error.details[0].field).toBe("discounts.1.discountValue");
    expect(discountBulkCreate).not.toHaveBeenCalled();
  });

  it("creates every item in a valid batch", async () => {
    const { res, json } = await postBatch({
      discounts: [validDiscount({ code: "ONE" }), validDiscount({ code: "TWO", discountType: "fixed_stroops", discountValue: "500" })],
    });
    expect(res.statusCode).toBe(201);
    expect(json.data).toHaveLength(2);
    expect(discountBulkCreate).toHaveBeenCalledTimes(1);
    expect(discountBulkCreate.mock.calls[0][0][0]).toMatchObject({ merchantId: "merchant-123", code: "ONE" });
  });

  it("returns 409 when a code already exists", async () => {
    discountFindAll.mockResolvedValue([{ code: "ONE" }]);
    const { res } = await postBatch({ discounts: [validDiscount({ code: "ONE" })] });
    expect(res.statusCode).toBe(409);
    expect(discountBulkCreate).not.toHaveBeenCalled();
  });

  it("returns 401 without auth and 404 for unknown merchant", async () => {
    extractAuthMock.mockReturnValueOnce({ userId: null, token: null });
    expect((await postBatch({ discounts: [validDiscount()] })).res.statusCode).toBe(401);

    merchantFindByPk.mockResolvedValueOnce(null);
    expect((await postBatch({ discounts: [validDiscount()] })).res.statusCode).toBe(404);
  });

  it("returns 403 for a non-owner without staff privileges", async () => {
    extractAuthMock.mockReturnValue({ userId: "someone-else", token: "t" });
    getUserContextMock.mockReturnValue({ roles: [], permissions: [] });
    const { res } = await postBatch({ discounts: [validDiscount()] });
    expect(res.statusCode).toBe(403);
  });
});

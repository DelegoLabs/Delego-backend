/**
 * Issue #66 — Audit log query API.
 *
 * All routes require the caller to carry a valid JWT that includes the
 * "admin" role — the audit log records who changed what across the whole
 * system, so reading it is itself an admin-only capability, same pattern
 * as `admin.ts`'s rate-limit dashboard.
 *
 * Routes
 * ------
 *   GET /api/v1/admin/audit-log
 *     Query the audit log with filtering + cursor pagination. Query params:
 *       tableName, recordId, operation (INSERT|UPDATE|DELETE), userId,
 *       from, to (ISO-8601 timestamps), limit (1-100, default 20),
 *       cursor, sort (asc|desc, default desc).
 *
 *   GET /api/v1/admin/audit-log/verify
 *     Walks the hash chain (optionally scoped to a from/to window) and
 *     reports whether it's intact. Meant as an on-demand integrity check,
 *     not something called on every request — see
 *     docs/deployment/audit-log-siem-retention.md for how this fits into
 *     a real monitoring setup.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Pool } from "pg";
import {
  json,
  queryAuditLog,
  getChainSegment,
  verifyChain,
  type AuditOperation,
} from "@delegolabs/utils";
import { extractAuth, getAuthenticatedUserContext } from "../middleware/auth.js";
import { sendApiError, forbidden, unauthorized } from "../src/errors.js";

let pool: Pool | null = null;

function getPool(): Pool {
  if (!pool) {
    const databaseUrl =
      process.env.DATABASE_URL ?? "postgresql://delego:delego@localhost:5432/delego";
    pool = new Pool({ connectionString: databaseUrl });
  }
  return pool;
}

export function _setPoolForTesting(testPool: Pool): void {
  pool = testPool;
}

export function _resetPoolForTesting(): void {
  pool = null;
}

const VALID_OPERATIONS: readonly AuditOperation[] = ["INSERT", "UPDATE", "DELETE"];
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function isAdmin(req: IncomingMessage): boolean {
  const ctx = getAuthenticatedUserContext(req);
  return ctx?.roles?.includes("admin") ?? false;
}

function parseIso8601(raw: string, field: string): { value?: Date; error?: string } {
  // Accept calendar dates and date-times with Z or ±HH:mm offsets. Date-only
  // and timezone-less values are normalized as UTC for a consistent contract.
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(raw);
  if (!match) return { error: `${field} must be a valid ISO-8601 timestamp` };

  const [, yearText, monthText, dayText, hourText = "00", minuteText = "00", secondText = "00", , offset] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (
    month < 1 || month > 12 ||
    day < 1 || day > daysInMonth ||
    hour > 23 || minute > 59 || second > 59
  ) {
    return { error: `${field} must be a valid ISO-8601 timestamp` };
  }

  if (offset && offset !== "Z") {
    const compact = offset.replace(":", "");
    const offsetHour = Number(compact.slice(1, 3));
    const offsetMinute = Number(compact.slice(3, 5));
    if (offsetHour > 23 || offsetMinute > 59) {
      return { error: `${field} must be a valid ISO-8601 timestamp` };
    }
  }

  const normalized = raw.includes("Z") ? raw : raw.replace(/([+-]\d{2}:?\d{2})$/, (_m, zone: string) => zone);
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    return { error: `${field} must be a valid ISO-8601 timestamp` };
  }
  return { value: date };
}

function parseDateParam(raw: string | null, field: string): { value?: Date; error?: string } {
  if (raw === null) return {};
  if (raw.trim() === "") return { error: `${field} must be a valid ISO-8601 timestamp` };
  return parseIso8601(raw, field);
}

/**
 * GET /api/v1/admin/audit-log
 */
export async function auditLogQueryHandler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const auth = extractAuth(req);
  if (!auth.userId) {
    unauthorized(res, "Authentication required", req);
    return;
  }
  if (!isAdmin(req)) {
    forbidden(res, "Admin role required", req);
    return;
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const params = url.searchParams;

  const operationValues = params.getAll("operation");
  if (operationValues.length > 1) {
    sendApiError(res, 400, "VALIDATION_ERROR", "operation must be supplied only once", req);
    return;
  }
  const operationParam = operationValues[0] ?? null;
  if (operationParam !== null && !VALID_OPERATIONS.includes(operationParam as AuditOperation)) {
    sendApiError(
      res,
      400,
      "VALIDATION_ERROR",
      `operation must be one of ${VALID_OPERATIONS.join(", ")}`,
      req
    );
    return;
  }

  const sortValues = params.getAll("sort");
  if (sortValues.length > 1) {
    sendApiError(res, 400, "VALIDATION_ERROR", "sort must be supplied only once", req);
    return;
  }
  const sortParam = sortValues[0] ?? null;
  if (sortParam !== null && sortParam !== "asc" && sortParam !== "desc") {
    sendApiError(res, 400, "VALIDATION_ERROR", "sort must be 'asc' or 'desc'", req);
    return;
  }

  const limitValues = params.getAll("limit");
  if (limitValues.length > 1) {
    sendApiError(res, 400, "VALIDATION_ERROR", "limit must be supplied only once", req);
    return;
  }
  let limit = DEFAULT_LIMIT;
  if (limitValues[0] !== undefined) {
    const rawLimit = limitValues[0];
    if (!/^\d+$/.test(rawLimit)) {
      sendApiError(res, 400, "VALIDATION_ERROR", "limit must be an integer between 1 and 100", req);
      return;
    }
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
      sendApiError(res, 400, "VALIDATION_ERROR", "limit must be an integer between 1 and 100", req);
      return;
    }
    limit = parsed;
  }

  const cursorValues = params.getAll("cursor");
  if (cursorValues.length > 1) {
    sendApiError(res, 400, "VALIDATION_ERROR", "cursor must be supplied only once", req);
    return;
  }
  const cursor = cursorValues[0];
  if (cursor !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) {
    sendApiError(res, 400, "VALIDATION_ERROR", "cursor must be a valid opaque cursor", req);
    return;
  }
  if (cursor !== undefined && params.has("offset")) {
    sendApiError(res, 400, "VALIDATION_ERROR", "cursor and offset cannot be used together", req);
    return;
  }
  if (params.has("offset")) {
    sendApiError(res, 400, "VALIDATION_ERROR", "offset is not supported; use cursor pagination", req);
    return;
  }

  const fromValues = params.getAll("from");
  const toValues = params.getAll("to");
  if (fromValues.length > 1 || toValues.length > 1) {
    sendApiError(res, 400, "VALIDATION_ERROR", "from and to must each be supplied only once", req);
    return;
  }
  const from = parseDateParam(fromValues[0] ?? null, "from");
  if (from.error) {
    sendApiError(res, 400, "VALIDATION_ERROR", from.error, req);
    return;
  }
  const to = parseDateParam(params.get("to"), "to");
  if (to.error) {
    sendApiError(res, 400, "VALIDATION_ERROR", to.error, req);
    return;
  }
  if (from.value && to.value && from.value.getTime() > to.value.getTime()) {
    sendApiError(res, 400, "VALIDATION_ERROR", "from must be less than or equal to to", req);
    return;
  }

  try {
    const result = await queryAuditLog(getPool(), {
      tableName: params.get("tableName") ?? undefined,
      recordId: params.get("recordId") ?? undefined,
      operation: (operationParam as AuditOperation | null) ?? undefined,
      userId: params.get("userId") ?? undefined,
      from: from.value,
      to: to.value,
      limit,
      cursor,
      sort: (sortParam as "asc" | "desc" | null) ?? undefined,
    });

    json(res, 200, {
      data: {
        entries: result.entries,
        nextCursor: result.nextCursor,
      },
      error: null,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to query audit log";
    sendApiError(res, 500, "INTERNAL_ERROR", message, req);
  }
}

/**
 * GET /api/v1/admin/audit-log/verify
 */
export async function auditLogVerifyHandler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const auth = extractAuth(req);
  if (!auth.userId) {
    unauthorized(res, "Authentication required", req);
    return;
  }
  if (!isAdmin(req)) {
    forbidden(res, "Admin role required", req);
    return;
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const params = url.searchParams;

  const fromValues = params.getAll("from");
  const toValues = params.getAll("to");
  if (fromValues.length > 1 || toValues.length > 1) {
    sendApiError(res, 400, "VALIDATION_ERROR", "from and to must each be supplied only once", req);
    return;
  }
  const from = parseDateParam(fromValues[0] ?? null, "from");
  if (from.error) {
    sendApiError(res, 400, "VALIDATION_ERROR", from.error, req);
    return;
  }
  const to = parseDateParam(toValues[0] ?? null, "to");
  if (to.error) {
    sendApiError(res, 400, "VALIDATION_ERROR", to.error, req);
    return;
  }
  if (from.value && to.value && from.value.getTime() > to.value.getTime()) {
    sendApiError(res, 400, "VALIDATION_ERROR", "from must be less than or equal to to", req);
    return;
  }

  try {
    const segment = await getChainSegment(getPool(), { from: from.value, to: to.value });
    const result = verifyChain(segment);
    json(res, 200, { data: result, error: null });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to verify audit log chain";
    sendApiError(res, 500, "INTERNAL_ERROR", message, req);
  }
}

/**
 * Schema evolution handling.
 *
 * Tracks the observed column layout per source table and assigns a monotonically
 * increasing version each time the layout changes (new/dropped columns or a
 * column's decoded type changes). The transformer uses the version a change was
 * observed against so downstream consumers can interpret a payload that was
 * shaped by an older layout.
 *
 * Before a changed layout is recorded it is checked for backward compatibility:
 * the new layout must be able to represent rows written under the current one.
 * Breaking changes are rejected with `SchemaCompatibilityError` and leave the
 * current version untouched.
 *
 * Storage: the postgres store persists versions to `cdc_schema_versions`; an
 * in-memory store backs tests and local dev.
 */

import type { Pool } from "pg";
import { createLogger, type Logger } from "@delegolabs/utils";

/** A column's decoded type plus whatever constraints the source reports. */
export interface ColumnDefinition {
  type: string;
  /** `undefined` when the source does not report nullability. */
  nullable?: boolean;
  /** Whether the column has a default (existing rows can be backfilled). */
  hasDefault?: boolean;
}

/** Column name -> bare type name, or a full definition when constraints are known. */
export type ColumnLayout = Record<string, string | ColumnDefinition>;

export interface SchemaVersion {
  schema: string;
  table: string;
  version: number;
  columns: ColumnLayout;
  detectedAt: string;
}

export interface SchemaEvolutionStore {
  /** Current version for a table, or 0 when unknown. */
  currentVersion(schema: string, table: string): Promise<number>;
  /** Version for a table at a specific version number. */
  getVersion(schema: string, table: string, version: number): Promise<SchemaVersion | null>;
  /**
   * Record a new observed layout, returning the (new) version it was assigned.
   * Rejects with `SchemaCompatibilityError` when the change is breaking.
   */
  recordLayout(
    schema: string,
    table: string,
    columns: ColumnLayout
  ): Promise<SchemaVersion>;
}

export type SchemaViolationKind =
  | "required_column_added"
  | "incompatible_type_change"
  | "nullability_tightened";

export interface SchemaViolation {
  kind: SchemaViolationKind;
  column: string;
  message: string;
}

export class SchemaCompatibilityError extends Error {
  constructor(
    readonly schema: string,
    readonly table: string,
    readonly fromVersion: number,
    readonly violations: SchemaViolation[]
  ) {
    super(
      `Incompatible schema change for ${schema}.${table} (from version ${fromVersion}): ` +
        violations.map((v) => v.message).join("; ")
    );
    this.name = "SchemaCompatibilityError";
  }
}

/**
 * List every way `next` breaks backward compatibility with `prev` (empty when
 * the transition is safe).
 *
 * Only facts the source reported are enforced: an `"unknown"` type or an
 * undefined `nullable` never causes a rejection. Dropped columns are allowed,
 * because they cannot be told apart from key-only DELETE/UPDATE tuples, which
 * carry a subset of the table's columns.
 */
export function findSchemaViolations(prev: ColumnLayout, next: ColumnLayout): SchemaViolation[] {
  const violations: SchemaViolation[] = [];
  for (const [column, value] of Object.entries(next)) {
    const after = toDefinition(value);

    if (!Object.hasOwn(prev, column)) {
      if (after.nullable === false && !after.hasDefault) {
        violations.push({
          kind: "required_column_added",
          column,
          message: `column "${column}" was added as non-nullable without a default`,
        });
      }
      continue;
    }

    const before = toDefinition(prev[column]);
    if (!isTypeCompatible(before.type, after.type)) {
      violations.push({
        kind: "incompatible_type_change",
        column,
        message: `column "${column}" changed type from ${before.type} to ${after.type}`,
      });
    }
    // A default does not help here: it never replaces NULLs already stored.
    if (before.nullable === true && after.nullable === false) {
      violations.push({
        kind: "nullability_tightened",
        column,
        message: `column "${column}" changed from nullable to non-nullable`,
      });
    }
  }
  return violations;
}

export class InMemorySchemaEvolutionStore implements SchemaEvolutionStore {
  private readonly versions = new Map<string, SchemaVersion>();
  private readonly current = new Map<string, number>();

  private key(schema: string, table: string): string {
    return `${schema}.${table}`;
  }

  async currentVersion(schema: string, table: string): Promise<number> {
    return this.current.get(this.key(schema, table)) ?? 0;
  }

  async getVersion(
    schema: string,
    table: string,
    version: number
  ): Promise<SchemaVersion | null> {
    return this.versions.get(`${this.key(schema, table)}#${version}`) ?? null;
  }

  async recordLayout(
    schema: string,
    table: string,
    columns: ColumnLayout
  ): Promise<SchemaVersion> {
    const key = this.key(schema, table);
    const prevVersion = this.current.get(key) ?? 0;
    const prev = prevVersion > 0 ? this.versions.get(`${key}#${prevVersion}`) : undefined;
    if (prev && sameLayout(prev.columns, columns)) {
      return prev;
    }
    if (prev) {
      assertCompatible(prev, columns);
    }
    const version = prevVersion + 1;
    const record: SchemaVersion = {
      schema,
      table,
      version,
      columns,
      detectedAt: new Date().toISOString(),
    };
    this.versions.set(`${key}#${version}`, record);
    this.current.set(key, version);
    return record;
  }
}

export class PostgresSchemaEvolutionStore implements SchemaEvolutionStore {
  private readonly pool: Pool;
  private readonly log: Logger;

  constructor(pool: Pool, log?: Logger) {
    this.pool = pool;
    this.log = log ?? createLogger("cdc:schema-evolution", process.env.LOG_LEVEL ?? "info");
  }

  async currentVersion(schema: string, table: string): Promise<number> {
    const res = await this.pool.query<{ version: number }>(
      `SELECT version FROM cdc_schema_versions
       WHERE schema_name = $1 AND table_name = $2
       ORDER BY version DESC LIMIT 1`,
      [schema, table]
    );
    return res.rows[0]?.version ?? 0;
  }

  async getVersion(
    schema: string,
    table: string,
    version: number
  ): Promise<SchemaVersion | null> {
    const res = await this.pool.query<{
      version: number;
      columns: ColumnLayout;
      detected_at: string;
    }>(
      `SELECT version, columns, detected_at FROM cdc_schema_versions
       WHERE schema_name = $1 AND table_name = $2 AND version = $3`,
      [schema, table, version]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      schema,
      table,
      version: row.version,
      columns: row.columns,
      detectedAt: row.detected_at,
    };
  }

  async recordLayout(
    schema: string,
    table: string,
    columns: ColumnLayout
  ): Promise<SchemaVersion> {
    const current = await this.currentVersion(schema, table);
    if (current > 0) {
      const existing = await this.getVersion(schema, table, current);
      if (existing && sameLayout(existing.columns, columns)) {
        return existing;
      }
      if (existing) {
        assertCompatible(existing, columns);
      }
    }
    const version = current + 1;
    const detectedAt = new Date().toISOString();
    this.log.info("Schema layout change detected", {
      schema,
      table,
      fromVersion: current,
      toVersion: version,
    });
    await this.pool.query(
      `INSERT INTO cdc_schema_versions (schema_name, table_name, version, columns, detected_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (schema_name, table_name, version) DO NOTHING`,
      [schema, table, version, JSON.stringify(columns), detectedAt]
    );
    return { schema, table, version, columns, detectedAt };
  }
}

function toDefinition(column: string | ColumnDefinition): ColumnDefinition {
  return typeof column === "string" ? { type: column } : column;
}

function sameLayout(a: ColumnLayout, b: ColumnLayout): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => {
    if (!Object.hasOwn(b, k)) return false;
    const x = toDefinition(a[k]);
    const y = toDefinition(b[k]);
    return x.type === y.type && x.nullable === y.nullable && x.hasDefault === y.hasDefault;
  });
}

function assertCompatible(prev: SchemaVersion, next: ColumnLayout): void {
  const violations = findSchemaViolations(prev.columns, next);
  if (violations.length > 0) {
    throw new SchemaCompatibilityError(prev.schema, prev.table, prev.version, violations);
  }
}

const UNKNOWN_TYPE = "unknown";

/** PostgreSQL spellings that name the same type. */
const TYPE_ALIASES: Record<string, string> = {
  int2: "smallint",
  smallserial: "smallint",
  int: "integer",
  int4: "integer",
  serial: "integer",
  int8: "bigint",
  bigserial: "bigint",
  decimal: "numeric",
  float4: "real",
  float8: "double precision",
  double: "double precision",
  float: "double precision",
  bool: "boolean",
  "character varying": "varchar",
  character: "char",
  bpchar: "char",
  timestamptz: "timestamp with time zone",
  "timestamp without time zone": "timestamp",
  timetz: "time with time zone",
  "time without time zone": "time",
};

/** Lossless conversions between unparameterised types. */
const WIDENINGS: Record<string, readonly string[]> = {
  smallint: ["integer", "bigint", "real", "double precision"],
  integer: ["bigint", "double precision"],
  real: ["double precision"],
};

/** Decimal digits needed to hold every value of an integer type. */
const INTEGER_DIGITS: Record<string, number> = { smallint: 5, integer: 10, bigint: 19 };

interface ParsedType {
  base: string;
  params: number[];
}

/** Parse e.g. `character varying(50)` or `timestamp(3) with time zone`. */
function parseType(raw: string): ParsedType {
  const text = raw.trim().toLowerCase().replace(/\s+/g, " ");
  const match = /^([^(]+?) ?\(([\d, -]+)\)(.*)$/.exec(text);
  const name = match ? match[1] + match[3] : text;
  const params = match ? match[2].split(",").map(Number) : [];
  const base = Object.hasOwn(TYPE_ALIASES, name) ? TYPE_ALIASES[name] : name;
  // SQL shorthands: char = char(1), numeric(p) = numeric(p,0).
  if (base === "char" && params.length === 0 && name !== "bpchar") params.push(1);
  if (base === "numeric" && params.length === 1) params.push(0);
  return { base, params };
}

/** True when every value of type `from` is representable, losslessly, as `to`. */
function isTypeCompatible(from: string, to: string): boolean {
  const a = parseType(from);
  const b = parseType(to);
  if (a.base === UNKNOWN_TYPE || b.base === UNKNOWN_TYPE) return true;

  if (b.base === "numeric" && (a.base === "numeric" || Object.hasOwn(INTEGER_DIGITS, a.base))) {
    if (b.params.length === 0) return true;
    const [precision, scale] = a.base === "numeric" ? a.params : [INTEGER_DIGITS[a.base], 0];
    if (precision === undefined) return false; // unbounded -> bounded
    return b.params[1] >= scale && b.params[0] - b.params[1] >= precision - scale;
  }

  if (isTextType(a) && isTextType(b)) {
    // Casting to char(n) pads values, so only char itself may become char.
    if (b.base === "char" && a.base !== "char") return false;
    return maxLength(a) <= maxLength(b);
  }

  if (a.base === b.base) {
    if (/^(timestamp|time)\b/.test(a.base)) {
      // Fractional-second precision defaults to 6, the maximum.
      return (a.params[0] ?? 6) <= (b.params[0] ?? 6);
    }
    return a.params.join() === b.params.join();
  }

  return Object.hasOwn(WIDENINGS, a.base) && WIDENINGS[a.base].includes(b.base);
}

function isTextType(type: ParsedType): boolean {
  return type.base === "char" || type.base === "varchar" || type.base === "text";
}

/** Length limit of a text type; unbounded when none is declared. */
function maxLength(type: ParsedType): number {
  return type.params[0] ?? Infinity;
}

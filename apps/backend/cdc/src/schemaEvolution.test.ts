import { describe, it, expect } from "vitest";
import type { Pool } from "pg";

import {
  InMemorySchemaEvolutionStore,
  PostgresSchemaEvolutionStore,
  SchemaCompatibilityError,
  findSchemaViolations,
  type ColumnLayout,
  type SchemaEvolutionStore,
} from "./schemaEvolution.js";

describe("InMemorySchemaEvolutionStore", () => {
  it("starts at version 0 and assigns incrementing versions on layout change", async () => {
    const store = new InMemorySchemaEvolutionStore();
    expect(await store.currentVersion("public", "orders")).toBe(0);

    const v1 = await store.recordLayout("public", "orders", { id: "int", amount: "int" });
    expect(v1.version).toBe(1);
    expect(await store.currentVersion("public", "orders")).toBe(1);

    // Same layout -> no new version.
    const again = await store.recordLayout("public", "orders", { amount: "int", id: "int" });
    expect(again.version).toBe(1);

    // New column -> version 2.
    const v2 = await store.recordLayout("public", "orders", {
      id: "int",
      amount: "int",
      status: "text",
    });
    expect(v2.version).toBe(2);
  });

  it("tracks multiple tables independently", async () => {
    const store = new InMemorySchemaEvolutionStore();
    await store.recordLayout("public", "orders", { id: "int" });
    await store.recordLayout("public", "wallets", { id: "int" });
    expect(await store.currentVersion("public", "orders")).toBe(1);
    expect(await store.currentVersion("public", "wallets")).toBe(1);
  });

  it("remembers per-version layouts", async () => {
    const store = new InMemorySchemaEvolutionStore();
    await store.recordLayout("public", "orders", { id: "int" });
    await store.recordLayout("public", "orders", { id: "int", status: "text" });
    const v1 = await store.getVersion("public", "orders", 1);
    const v2 = await store.getVersion("public", "orders", 2);
    expect(v1!.columns).toEqual({ id: "int" });
    expect(v2!.columns).toEqual({ id: "int", status: "text" });
  });
});

describe("findSchemaViolations", () => {
  const kinds = (prev: ColumnLayout, next: ColumnLayout) =>
    findSchemaViolations(prev, next).map((v) => `${v.column}:${v.kind}`);

  it.each<[string, ColumnLayout, ColumnLayout]>([
    ["nullable column added", { id: "int" }, { id: "int", note: { type: "text", nullable: true } }],
    [
      "non-nullable column added with a default",
      { id: "int" },
      { id: "int", status: { type: "text", nullable: false, hasDefault: true } },
    ],
    ["column added with unreported nullability", { id: "int" }, { id: "int", note: "text" }],
    ["column dropped", { id: "int", note: "text" }, { id: "int" }],
    [
      "nullability relaxed",
      { note: { type: "text", nullable: false } },
      { note: { type: "text", nullable: true } },
    ],
    ["type becomes known", { id: "unknown" }, { id: "int" }],
    ["type becomes unknown", { id: "int" }, { id: "unknown" }],
  ])("allows: %s", (_name, prev, next) => {
    expect(kinds(prev, next)).toEqual([]);
  });

  it("rejects a non-nullable column added without a default", () => {
    const added = { type: "text", nullable: false };
    expect(kinds({ id: "int" }, { id: "int", status: added })).toEqual([
      "status:required_column_added",
    ]);
    // Names that exist on Object.prototype are still new columns.
    expect(kinds({ id: "int" }, { id: "int", constructor: added })).toEqual([
      "constructor:required_column_added",
    ]);
  });

  it("rejects nullable -> non-nullable even with a default", () => {
    expect(
      kinds(
        { note: { type: "text", nullable: true } },
        { note: { type: "text", nullable: false, hasDefault: true } }
      )
    ).toEqual(["note:nullability_tightened"]);
  });

  it.each([
    ["int", "integer"],
    ["int4", "bigint"],
    ["smallint", "real"],
    ["integer", "double precision"],
    ["bigint", "numeric"],
    ["integer", "numeric(12,2)"],
    ["numeric(10,2)", "numeric(12, 4)"],
    ["numeric(10,2)", "numeric"],
    ["real", "float8"],
    ["varchar(50)", "character varying(100)"],
    ["varchar(50)", "text"],
    ["varchar", "text"],
    ["text", "varchar"],
    ["char(2)", "varchar(2)"],
    ["timestamp(3) with time zone", "timestamptz"],
    ["uuid", "UUID"],
  ])("allows type change %s -> %s", (from, to) => {
    expect(kinds({ c: from }, { c: to })).toEqual([]);
  });

  it.each([
    ["bigint", "integer"],
    ["integer", "smallint"],
    ["integer", "real"],
    ["bigint", "double precision"],
    ["integer", "numeric(10,2)"],
    ["numeric", "numeric(10,2)"],
    ["numeric(10,2)", "numeric(10,4)"],
    ["numeric(10,2)", "numeric(10,0)"],
    ["numeric(10,2)", "integer"],
    ["double precision", "real"],
    ["text", "varchar(255)"],
    ["varchar(100)", "varchar(50)"],
    ["varchar(2)", "char(2)"],
    ["char(2)", "char"],
    ["timestamptz", "timestamp"],
    ["timestamp", "timestamp(3)"],
    ["text", "integer"],
    ["integer", "text"],
    ["integer[]", "integer"],
  ])("rejects type change %s -> %s", (from, to) => {
    expect(kinds({ c: from }, { c: to })).toEqual(["c:incompatible_type_change"]);
  });

  it("reports every violation", () => {
    expect(
      kinds({ id: "bigint" }, { id: "int", status: { type: "text", nullable: false } })
    ).toEqual(["id:incompatible_type_change", "status:required_column_added"]);
  });
});

/** Minimal pool that keeps `cdc_schema_versions` rows for a single table. */
function fakePool(): Pool {
  const rows: Array<{ version: number; columns: ColumnLayout; detected_at: string }> = [];
  return {
    async query(sql: string, params: unknown[]) {
      if (sql.startsWith("INSERT")) {
        rows.push({
          version: params[2] as number,
          columns: JSON.parse(params[3] as string),
          detected_at: params[4] as string,
        });
        return { rows: [] };
      }
      if (sql.includes("ORDER BY version DESC")) return { rows: rows.slice(-1) };
      return { rows: rows.filter((r) => r.version === params[2]) };
    },
  } as unknown as Pool;
}

describe.each<[string, () => SchemaEvolutionStore]>([
  ["InMemorySchemaEvolutionStore", () => new InMemorySchemaEvolutionStore()],
  ["PostgresSchemaEvolutionStore", () => new PostgresSchemaEvolutionStore(fakePool())],
])("%s compatibility enforcement", (_name, createStore) => {
  it("records compatible transitions, including constraint changes", async () => {
    const store = createStore();
    const id = { type: "integer", nullable: false };
    // The first layout has no predecessor, so required columns are fine.
    expect((await store.recordLayout("public", "orders", { id })).version).toBe(1);
    expect((await store.recordLayout("public", "orders", { id: { ...id } })).version).toBe(1);

    const widened = { id: { ...id, type: "bigint" }, note: { type: "text", nullable: true } };
    expect((await store.recordLayout("public", "orders", widened)).version).toBe(2);

    const relaxed = { ...widened, id: { type: "bigint", nullable: true } };
    expect((await store.recordLayout("public", "orders", relaxed)).version).toBe(3);
  });

  it("rejects breaking transitions and keeps the current version", async () => {
    const store = createStore();
    await store.recordLayout("public", "orders", { id: "bigint" });

    const err = await store
      .recordLayout("public", "orders", { id: "integer" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaCompatibilityError);
    expect(err).toMatchObject({
      schema: "public",
      table: "orders",
      fromVersion: 1,
      violations: [{ kind: "incompatible_type_change", column: "id" }],
    });
    await expect(
      store.recordLayout("public", "orders", {
        id: "bigint",
        status: { type: "text", nullable: false },
      })
    ).rejects.toThrow(/"status" was added as non-nullable without a default/);

    expect(await store.currentVersion("public", "orders")).toBe(1);
    expect(await store.getVersion("public", "orders", 2)).toBeNull();

    // A compatible change is still accepted after a rejection.
    const v2 = await store.recordLayout("public", "orders", { id: "bigint", note: "text" });
    expect(v2.version).toBe(2);
  });
});

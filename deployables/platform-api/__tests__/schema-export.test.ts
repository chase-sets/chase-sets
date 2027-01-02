import { describe, expect, it } from "vitest";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { orderedSchemaMigrations } from "@chase-sets/bounded-context-runtime";
import { platformControlPlaneSchemaMigrations } from "@chase-sets/platform-runtime/control-plane";
import { apiContextRegistry } from "../src/context-registry";
import {
  checkSchemaExport,
  databasesDigest,
  exportSchema,
  schemaDigest,
  type ExportedDatabase,
  type SchemaExport,
  type SchemaSources,
} from "../src/schema-export";

const plain: BcSchemaMigration = { migrationId: "20270101_plain", description: "Plain.", statements: ["SELECT 1"] };
const step: BcSchemaMigration = {
  migrationId: "20270102_step",
  description: "Runs TypeScript.",
  statements: [],
  dataStep: async () => undefined,
  emptyDatabaseStatements: [],
};
const sources = (
  schemaMigrations: readonly BcSchemaMigration[] = [plain, step],
  schemaSql = "CREATE TABLE cards ()",
): SchemaSources => ({ contexts: [{ contextName: "cards", module: { schemaSql, schemaMigrations } }] });
type Mutable<T> = T extends readonly (infer Item)[]
  ? Mutable<Item>[]
  : T extends object
    ? { -readonly [Key in keyof T]: Mutable<T[Key]> }
    : T;

describe("the schema export", () => {
  it("has every context and every migration that the modules declare", () => {
    const schema = JSON.parse(exportSchema({ contexts: apiContextRegistry })) as SchemaExport;
    expect(schema.contexts.map(({ name }) => name)).toEqual(apiContextRegistry.map(({ contextName }) => contextName));
    for (const [at, { module }] of apiContextRegistry.entries())
      expect(schema.contexts[at]!.migrations.map(({ id }) => id)).toEqual(
        orderedSchemaMigrations(module.schemaMigrations).map(({ migrationId }) => migrationId),
      );
    expect(schema.control.migrations).toHaveLength(platformControlPlaneSchemaMigrations.length);
    expect(schema.control.migrations.every(({ recordsItself }) => recordsItself)).toBe(true);
  });

  it("logs the tables of every context after all its other migrations", () => {
    const schema = JSON.parse(exportSchema({ contexts: apiContextRegistry })) as SchemaExport;
    expect(new Set(schema.contexts.map(({ migrations }) => migrations.at(-1)?.id))).toEqual(
      new Set(["20270102_log_projection_tables"]),
    );
  });

  it("knows the index that a statement builds without a lock", () => {
    const schema = JSON.parse(exportSchema({ contexts: apiContextRegistry })) as SchemaExport;
    const statements = schema.contexts.flatMap(({ migrations }) => migrations.flatMap((m) => m.statements));
    const building = statements.filter(({ sql }) => /CREATE (UNIQUE )?INDEX CONCURRENTLY/i.test(sql));
    expect(building.length).toBeGreaterThan(0);
    expect(building.filter(({ builds }) => !builds)).toEqual([]);
  });

  const refused: readonly (readonly [string, SchemaSources, string])[] = [
    ["no context", { contexts: [] }, "no context"],
    ["a context that lost its schema", sources([plain], " "), "cards has no schema"],
    [
      "no control plane",
      { ...sources(), control: { sql: "", migrations: platformControlPlaneSchemaMigrations } },
      "platform-control has no schema",
    ],
    [
      "no migration of the control plane",
      { ...sources(), control: { sql: "SELECT 1", migrations: [] } },
      "lost the migrations",
    ],
    ["a context twice", { contexts: [...sources().contexts, ...sources().contexts] }, "a database twice"],
    ["a migration twice", sources([plain, plain]), "20270101_plain twice"],
    ["a migration without an id", sources([{ ...plain, migrationId: " " }]), "without an id"],
    ["a migration without a statement", sources([{ ...plain, statements: [] }]), "does nothing"],
    ["an empty statement", sources([{ ...plain, statements: ["SELECT 1", " "] }]), "empty statement"],
    [
      "an empty statement for an empty database",
      sources([{ ...step, emptyDatabaseStatements: [""] }]),
      "empty statement",
    ],
    [
      "TypeScript alone",
      sources([{ ...step, emptyDatabaseStatements: undefined }]),
      "names no emptyDatabaseStatements",
    ],
    ["an empty form of plain SQL", sources([{ ...plain, emptyDatabaseStatements: [] }]), "no dataStep"],
    [
      "an index built concurrently in a transaction",
      sources([{ ...step, statements: ["CREATE INDEX CONCURRENTLY cards_idx ON cards (id)"] }]),
      "cannot use CONCURRENTLY",
    ],
  ];
  it.each(refused)("refuses %s", (_, from, reason) => {
    expect(() => exportSchema(from)).toThrow(reason);
  });

  const lost: readonly (readonly [string, (schema: Mutable<SchemaExport>) => void, string])[] = [
    ["a context", (schema) => schema.contexts.pop(), "not cards"],
    ["a migration", (schema) => schema.contexts[0]!.migrations.pop(), "declares"],
    ["a word of a statement", (schema) => (schema.contexts[0]!.sql += " "), "digest of cards"],
    ["its digest", (schema) => (schema.digest = ""), "digest of the export"],
  ];
  it.each(lost)("refuses a file that lost %s", (_, lose, reason) => {
    const schema = JSON.parse(exportSchema(sources())) as Mutable<SchemaExport>;
    lose(schema);
    expect(() => checkSchemaExport(JSON.stringify(schema), sources())).toThrow(reason);
  });

  // The native bootstrap has the same schema and the same digest in its own tests.
  it("tells the digests that the native bootstrap works out", () => {
    const database: Omit<ExportedDatabase, "digest"> = {
      name: "cards",
      sql: "CREATE TABLE cards (name text) -- Pok\u00e9mon",
      migrations: [
        {
          id: "a",
          description: "An index.",
          statements: [{ sql: "CREATE INDEX CONCURRENTLY cards_idx ON cards (name)", builds: "cards_idx" }],
        },
        { id: "b", description: "Data.", statements: [], whenEmpty: ["DELETE FROM cards"] },
        { id: "c", description: "Itself.", statements: [{ sql: "SELECT 1" }], recordsItself: true },
      ],
    };
    expect(schemaDigest(database)).toBe("901debcd86845d422382e017b9f06cdca7b619647a31c0e58a22273a3aade492");
    const whole = { ...database, digest: schemaDigest(database) };
    expect(databasesDigest({ control: whole, contexts: [whole] })).toBe(
      "0f94a36b775bbd310a547a2b9be2f9ab18955fea44ad002240f3b90821874fa0",
    );
  });
});

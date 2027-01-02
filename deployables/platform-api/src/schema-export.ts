import { createHash } from "node:crypto";
import type { BcApiModule, BcSchemaMigration } from "@chase-sets/bounded-context-module";
import {
  composeModuleSchemaSql,
  concurrentlyCreatedIndexName,
  CONCURRENTLY_KEYWORD_RE,
  contextSchemaMigrations,
} from "@chase-sets/bounded-context-runtime";
import {
  platformControlPlaneSchemaMigrations,
  platformControlPlaneSchemaMigrationSql,
  platformControlPlaneSchemaSql,
  type PlatformControlPlaneSchemaMigration,
} from "@chase-sets/platform-runtime/control-plane";

/**
 * Every database's schema as data, for the native bootstrap in
 * `infrastructure/bounded-context-runtime/native-schema-bootstrap`, which reads this format.
 */
export const SCHEMA_EXPORT_FORMAT = 1;
export const CONTROL_DATABASE = "platform-control";

/** `builds` is the index that the statement makes without a lock, by the name PostgreSQL gives it. */
export type ExportedStatement = Readonly<{ sql: string; builds?: string }>;

export type ExportedMigration = Readonly<{
  id: string;
  description: string;
  statements: readonly ExportedStatement[];
  /** There when the migration runs TypeScript: what does the same in an empty database, and nowhere else. */
  whenEmpty?: readonly string[];
  /** Its statements write the ledger row, or leave the database alone when it is there. */
  recordsItself?: true;
}>;

export type ExportedDatabase = Readonly<{
  name: string;
  /** Applied at each bootstrap, before the migrations. */
  sql: string;
  migrations: readonly ExportedMigration[];
  /** Says which schema this is. The native bootstrap works it out again. */
  digest: string;
}>;

export type SchemaExport = Readonly<{
  format: typeof SCHEMA_EXPORT_FORMAT;
  control: ExportedDatabase;
  contexts: readonly ExportedDatabase[];
  /** Says which databases these are, so that a file that lost one is noticed. */
  digest: string;
}>;

export type ExportedModule = Pick<BcApiModule, "schemaSql" | "schemaMigrations">;
export type SchemaSources = Readonly<{
  contexts: readonly Readonly<{ contextName: string; module: ExportedModule }>[];
  control?: Readonly<{ sql: string; migrations: readonly PlatformControlPlaneSchemaMigration[] }>;
}>;

const controlPlane = { sql: platformControlPlaneSchemaSql, migrations: platformControlPlaneSchemaMigrations };

/** Each part with its length in bytes before it, so no two schemas give the same text. */
export function schemaDigest({ name, sql, migrations }: Omit<ExportedDatabase, "digest">): string {
  const hash = createHash("sha256");
  const text = (value: string) => hash.update(`${Buffer.byteLength(value)}:${value}`);
  const count = (value: number) => hash.update(`${value};`);
  text(name);
  text(sql);
  count(migrations.length);
  for (const migration of migrations) {
    text(migration.id);
    text(migration.description);
    count(migration.statements.length);
    for (const statement of migration.statements) {
      text(statement.sql);
      text(statement.builds ?? "");
    }
    hash.update(migration.whenEmpty ? "empty;" : "any;");
    if (migration.whenEmpty) {
      count(migration.whenEmpty.length);
      migration.whenEmpty.forEach(text);
    }
    hash.update(migration.recordsItself ? "itself;" : "ledger;");
  }
  return hash.digest("hex");
}

/** Each database's digest has its name in it. */
export function databasesDigest({ control, contexts }: Pick<SchemaExport, "control" | "contexts">): string {
  const hash = createHash("sha256").update(`${contexts.length};`);
  for (const { digest } of [control, ...contexts]) hash.update(`${digest.length}:${digest}`);
  return hash.digest("hex");
}

function exportStatement(sql: string): ExportedStatement {
  const builds = concurrentlyCreatedIndexName(sql);
  return builds === undefined ? { sql } : { sql, builds };
}

function exportMigration(migration: BcSchemaMigration): ExportedMigration {
  const { migrationId: id, description, dataStep, emptyDatabaseStatements: whenEmpty } = migration;
  if (dataStep && !whenEmpty)
    throw new Error(
      `Migration ${id} runs TypeScript and names no emptyDatabaseStatements. Write new data work as SQL.`,
    );
  if (!dataStep && whenEmpty) throw new Error(`Migration ${id} names emptyDatabaseStatements and no dataStep.`);
  if (dataStep && [...migration.statements, ...whenEmpty!].some((sql) => CONCURRENTLY_KEYWORD_RE.test(sql)))
    throw new Error(`Migration ${id} runs in a transaction and cannot use CONCURRENTLY.`);
  return { id, description, statements: migration.statements.map(exportStatement), ...(whenEmpty && { whenEmpty }) };
}

const withDigest = (database: Omit<ExportedDatabase, "digest">): ExportedDatabase => ({
  ...database,
  digest: schemaDigest(database),
});

/** The text of the file. It is read back and compared with what the modules declare before it is given out. */
export function exportSchema(sources: SchemaSources): string {
  const { contexts, control = controlPlane } = sources;
  const databases = {
    control: withDigest({
      name: CONTROL_DATABASE,
      sql: control.sql,
      migrations: control.migrations.map((migration) => ({
        id: migration.migrationId,
        description: migration.description,
        statements: [{ sql: platformControlPlaneSchemaMigrationSql(migration) }],
        recordsItself: true,
      })),
    }),
    contexts: contexts.map(({ contextName, module }) =>
      withDigest({
        name: contextName,
        sql: composeModuleSchemaSql(module),
        migrations: [...contextSchemaMigrations, ...(module.schemaMigrations ?? [])].map(exportMigration),
      }),
    ),
  };
  const schema: SchemaExport = { format: SCHEMA_EXPORT_FORMAT, ...databases, digest: databasesDigest(databases) };
  const text = `${JSON.stringify(schema)}\n`;
  checkSchemaExport(text, sources);
  return text;
}

/** Throws unless the file has every database and every migration, each with something in it. */
export function checkSchemaExport(text: string, { contexts, control = controlPlane }: SchemaSources): void {
  const schema = JSON.parse(text) as SchemaExport;
  if (contexts.length === 0) throw new Error("The schema export has no context.");
  const declared = contexts.map(({ contextName }) => contextName);
  const exported = schema.contexts.map(({ name }) => name);
  if (JSON.stringify(exported) !== JSON.stringify(declared))
    throw new Error(`The schema export has the contexts ${exported.join(", ")}, not ${declared.join(", ")}.`);
  if (new Set([CONTROL_DATABASE, ...exported]).size !== exported.length + 1)
    throw new Error("The schema export names a database twice.");
  // Without what the runtime puts before it, a context that lost its own schema would still have one.
  for (const { contextName, module } of contexts)
    if (module.schemaSql.trim() === "") throw new Error(`${contextName} has no schema.`);

  const declaredCounts = [
    control.migrations.length,
    ...contexts.map(({ module }) => contextSchemaMigrations.length + (module.schemaMigrations?.length ?? 0)),
  ];
  if (control.migrations.length === 0 || contextSchemaMigrations.length === 0)
    throw new Error("The schema export lost the migrations of the control plane or those that every context gets.");
  for (const [at, database] of [schema.control, ...schema.contexts].entries()) {
    const { name, sql, migrations } = database;
    if (sql.trim() === "") throw new Error(`${name} has no schema.`);
    if (migrations.length !== declaredCounts[at])
      throw new Error(`${name} has ${migrations.length} migrations in the export and declares ${declaredCounts[at]}.`);
    const ids = new Set<string>();
    for (const { id, statements, whenEmpty } of migrations) {
      if (id.trim() === "") throw new Error(`${name} has a migration without an id.`);
      if (ids.has(id)) throw new Error(`${name} has migration ${id} twice.`);
      ids.add(id);
      if (statements.length === 0 && !whenEmpty) throw new Error(`Migration ${id} of ${name} does nothing.`);
      if ([...statements.map((statement) => statement.sql), ...(whenEmpty ?? [])].some((text) => text.trim() === ""))
        throw new Error(`Migration ${id} of ${name} has an empty statement.`);
    }
    if (database.digest !== schemaDigest(database)) throw new Error(`The digest of ${name} is not that of its schema.`);
  }
  if (schema.digest !== databasesDigest(schema))
    throw new Error("The digest of the export is not that of its databases.");
}

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as commercialTermsModule } from "@chase-sets/commercial-terms";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { module as pricingModule } from "../index";

/** A disposable database, marked as one by its comment, and a native crate's built example that reads it. */
export type DatabaseFixture = Readonly<{ database: string; url: URL; marker: string; major: string; binary: string }>;

/**
 * The fixture a parity script names in `<prefix>_URL`, `_MARKER`, `_BINARY` and `_PG_MAJOR`, or none when it names
 * none. The database bears its owner's name, and `<database>:<marker>` as its comment.
 */
export function databaseFixture(database: string, prefix: string): DatabaseFixture | undefined {
  const [address, marker, binary] = ["URL", "MARKER", "BINARY"].map((name) => process.env[`${prefix}_${name}`]);
  if (address === undefined && marker === undefined && binary === undefined) return undefined;
  // Staging runs PostgreSQL 18 and production 16.
  const major = process.env[`${prefix}_PG_MAJOR`] ?? "18";
  const url = URL.parse(address ?? "");
  const random = /^[0-9a-f]{64}$/;
  assert(
    url?.protocol === "postgresql:" &&
      url.hostname === "127.0.0.1" &&
      !["", "5432"].includes(url.port) &&
      url.username === database &&
      random.test(url.password) &&
      url.pathname === `/${database}` &&
      marker &&
      random.test(marker) &&
      ["16", "18"].includes(major) &&
      binary &&
      isAbsolute(binary),
    `Invalid ${prefix} fixture.`,
  );
  return { database, url, marker, major, binary };
}

/** What the example's login of one context may do: its grants on what `create` makes in a schema of its own. */
export type Login = Readonly<{ create: (db: PgTransactionalPool) => Promise<unknown>; grants: readonly string[] }>;

/** What Commercial Terms is read from. */
export const termsTables = ["commercial_terms_account_pages", "platform_policy_documents"];

/** The logins of a job that reads `tables` of Pricing's, and Commercial Terms for its Economics. */
export const pricingLogins = (tables: readonly string[]) => ({
  pricing: {
    create: (db: PgTransactionalPool) => bootstrapContextDatabase(pricingModule, db),
    grants: [`SELECT ON ${tables.join(", ")}`],
  },
  control: {
    create: (db: PgTransactionalPool) => db.query(platformControlPlaneSchemaSql),
    grants: [
      "SELECT, INSERT, UPDATE, DELETE ON platform_control_leases, platform_control_lease_fencing_tokens",
      "SELECT, INSERT, UPDATE ON platform_scheduled_runners",
    ],
  },
  "commercial-terms": {
    create: (db: PgTransactionalPool) => bootstrapContextDatabase(commercialTermsModule, db),
    grants: [`SELECT ON ${termsTables.join(", ")}`],
  },
});

/** Adds rows. A column that none of them names has its default, and a row that is already there stays. */
export async function addRows(
  db: PgQueryable,
  table: string,
  rows: readonly Readonly<Record<string, unknown>>[],
): Promise<void> {
  if (rows.length === 0) return;
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].join(", ");
  await db.query(
    `INSERT INTO ${table} (${columns})
     SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) ON CONFLICT DO NOTHING`,
    [JSON.stringify(rows)],
  );
}

/**
 * Starts the example over a fresh schema and login of each context. It reads a line that names the logins and then
 * the requests, one JSON value a line, and answers each with a line.
 */
export async function withNativeExample<Context extends string>(
  { database, url, marker, major, binary }: DatabaseFixture,
  logins: Readonly<Record<Context, Login>>,
  work: (
    contexts: Readonly<Record<Context, PgTransactionalPool>>,
    ask: (request: unknown) => Promise<unknown>,
  ) => Promise<void>,
): Promise<void> {
  const contexts = (Object.keys(logins) as Context[]).map((context) => ({
    context,
    ...logins[context],
    name: `${database}_${context.replaceAll("-", "_")}`,
    password: randomBytes(32).toString("hex"),
  }));
  // A pool for each context, as a deployed host has.
  const pools = createMultiContextTestPools(
    Object.fromEntries(contexts.map(({ context }) => [context, url.href])) as Record<Context, string>,
  );
  const directory = await mkdtemp(join(tmpdir(), "pricing-native-parity-"));
  try {
    await withPgTransaction(pools[contexts[0]!.context], async (db) => {
      await assertFresh(db, `${database}:${marker}`, major);
      for (const { name, password } of contexts) {
        await db.query(`CREATE SCHEMA ${name}`);
        await db.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}'`);
        await db.query(`ALTER ROLE ${name} IN DATABASE ${database} SET search_path TO ${name},pg_catalog`);
        await db.query(`GRANT USAGE ON SCHEMA ${name} TO ${name}`);
      }
    });
    const databases = {} as Record<Context, PgTransactionalPool>;
    for (const { context, name, create, grants } of contexts) {
      const db = schemaPool(pools[context], name);
      await create(db);
      for (const grant of grants) await db.query(`GRANT ${grant} TO ${name}`);
      databases[context] = db;
    }

    const certificates = await createCertificates(directory);
    // The managed client trusts this file under RUNNER_TEMP when it runs in CI.
    const authority = join(directory, "digitalocean-managed-postgres-ca.pem");
    await copyFile(certificates.caA, authority);
    const proxy = await startTlsProxy(certificates.serverA, { host: url.hostname, port: Number(url.port) });
    const example = spawn(binary, [], {
      env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: directory, SystemRoot: process.env.SystemRoot },
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    try {
      const lines = linesOf(example.stdout);
      // A stopped example is noticed by its missing answer.
      example.stdin.on("error", () => undefined);
      example.on("error", () => undefined);
      const tell = (value: unknown) => example.stdin.write(`${JSON.stringify(value)}\n`);
      const address = (name: string, password: string) => {
        const login = new URL(`postgresql://${name}:${password}@localhost:${proxy.port}/${database}`);
        login.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: authority,
        }).toString();
        return login.href;
      };
      tell({
        marker,
        logins: Object.fromEntries(contexts.map((own) => [own.context, address(own.name, own.password)])),
      });
      await work(databases, async (request) => {
        tell(request);
        const answer = await lines.next();
        assert(!answer.done, "The native example stopped.");
        return JSON.parse(answer.value) as unknown;
      });
    } finally {
      example.kill();
      await proxy.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    await closeMultiContextTestPools(pools);
  }
}

/** The lines an example writes. `readline` would also end one at a U+2028, which JSON leaves as it is in a text. */
async function* linesOf(output: Readable): AsyncGenerator<string> {
  let rest = "";
  for await (const chunk of output.setEncoding("utf8")) {
    const lines = (rest + String(chunk)).split("\n");
    rest = lines.pop()!;
    yield* lines;
  }
}

async function assertFresh(db: PgQueryable, comment: string, major: string): Promise<void> {
  const { rows } = await db.query(
    `SELECT current_user = current_database() AND shobj_description(oid, 'pg_database') = $1
       AND current_setting('server_version_num')::integer / 10000 = $2::integer
       AND NOT EXISTS (
         SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public', 'information_schema')
       ) AS fresh
     FROM pg_database WHERE datname = current_database()`,
    [comment, major],
  );
  assert.deepEqual(rows, [{ fresh: true }], "The fixture is not a fresh database of its own.");
}

function schemaPool(pool: PgTransactionalPool, schema: string): PgTransactionalPool {
  const connect = async () => {
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [`${schema}, pg_catalog`]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    query: async <Row>(sql: string, values?: readonly unknown[]) => {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

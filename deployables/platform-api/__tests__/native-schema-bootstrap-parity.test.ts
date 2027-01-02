import { spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  bootstrapContextDatabase,
  withSchemaBootstrapLock,
  type SchemaBootstrapOptions,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { bootstrapPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { apiContextRegistry } from "../src/context-registry";
import { CONTROL_DATABASE, databasesDigest, exportSchema, schemaDigest, type SchemaExport } from "../src/schema-export";
import { clusterName, parityConfig } from "./native-parity/config";

const config = parityConfig();
/** Where an older commit is checked out and installed. */
const older = process.env.PLATFORM_API_NATIVE_PARITY_OLDER;
const names = [CONTROL_DATABASE, ...apiContextRegistry.map(({ contextName }) => contextName)];
const text = exportSchema({ contexts: apiContextRegistry });
const schema = JSON.parse(text) as SchemaExport;
const exported = new Map([schema.control, ...schema.contexts].map((database) => [database.name, database]));
/** The contexts with migrations that run TypeScript, which are the ones a first bootstrap can go wrong in. */
const stepping = schema.contexts.filter(({ migrations }) => migrations.some(({ whenEmpty }) => whenEmpty));
const steps = stepping.flatMap(({ name, migrations }) =>
  migrations.filter(({ whenEmpty }) => whenEmpty).map(({ id }) => ({ name, id })),
);

/** A file with these contexts alone. */
const fileOf = (contexts: SchemaExport["contexts"]) =>
  JSON.stringify({ ...schema, contexts, digest: databasesDigest({ ...schema, contexts }) });

/** What the native bootstrap keeps for itself. */
const own = "bounded_context_schema_versions";
const ledger = "bounded_context_schema_migrations";

const mine = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'";
/** Everything a dump of the schema tells, by the server's own words for it. */
const catalog: Readonly<Record<string, string>> = {
  relations: `SELECT c.relname, c.relkind, c.relpersistence, c.reloptions, c.relrowsecurity, c.relforcerowsecurity, c.relreplident,
      c.relacl::text, c.relowner::regrole::text AS owner, pg_get_expr(c.relpartbound, c.oid) AS bound,
      pg_get_partkeydef(c.oid) AS partition, CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END AS view
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${mine} AND c.relname NOT LIKE '${own}%'`,
  columns: `SELECT c.relname, a.attnum, a.attname, a.attisdropped, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
      a.attidentity, a.attgenerated, a.attstorage, a.attcompression, a.attstattarget, a.attacl::text,
      a.attcollation::regcollation::text AS collation, pg_get_expr(d.adbin, d.adrelid) AS default
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE ${mine} AND a.attnum > 0 AND c.relname NOT LIKE '${own}%'`,
  constraints: `SELECT c.conrelid::regclass::text AS relation, c.conname, c.contype, c.convalidated, c.condeferrable,
      c.condeferred, pg_get_constraintdef(c.oid) AS definition
    FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE ${mine} AND c.conrelid::regclass::text <> '${own}'`,
  indexes: `SELECT i.indexrelid::regclass::text AS name, pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid, i.indisready,
      i.indisclustered, i.indisreplident
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${mine} AND c.relname <> '${own}'`,
  triggers: `SELECT t.tgrelid::regclass::text AS relation, pg_get_triggerdef(t.oid) AS definition, t.tgenabled
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${mine} AND NOT t.tgisinternal`,
  functions: `SELECT p.oid::regprocedure::text AS name, p.prokind, p.proacl::text,
      CASE WHEN p.prokind IN ('f', 'p') THEN pg_get_functiondef(p.oid) END AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${mine} AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
  types: `SELECT t.typname, t.typtype, t.typnotnull, t.typdefault, format_type(t.typbasetype, t.typtypmod) AS base,
      (SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)::text FROM pg_enum e WHERE e.enumtypid = t.oid) AS labels
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${mine} AND t.typtype IN ('d', 'e', 'r') AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')`,
  sequences: `SELECT schemaname, sequencename, data_type::text, start_value, min_value, max_value, increment_by, cycle, cache_size, last_value
    FROM pg_sequences`,
  policies: "SELECT * FROM pg_policies",
  rules: "SELECT * FROM pg_rules WHERE schemaname NOT IN ('pg_catalog', 'information_schema')",
  extensions: "SELECT extname, extversion, extnamespace::regnamespace::text AS schema FROM pg_extension",
  schemas: `SELECT n.nspname, n.nspacl::text FROM pg_namespace n WHERE ${mine}`,
  statistics: "SELECT pg_get_statisticsobjdef(oid) AS definition FROM pg_statistic_ext",
  publications: "SELECT pubname, puballtables FROM pg_publication",
  comments: `SELECT d.classoid::regclass::text AS of, pg_describe_object(d.classoid, d.objoid, d.objsubid) AS object, d.description
    FROM pg_description d WHERE d.objoid >= 16384
      AND NOT EXISTS (SELECT FROM pg_depend e WHERE e.classid = d.classoid AND e.objid = d.objoid AND e.deptype = 'e')`,
  roles: `SELECT COALESCE(r.rolname, 'any') AS role, s.setconfig::text AS settings
    FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole
    WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())`,
};

type Picture = Readonly<Record<string, readonly string[]>>;

/** The whole database as text: its schema, and every row with a time in it told only as being there. */
async function picture(db: PgTransactionalPool): Promise<Picture> {
  const parts: Record<string, readonly string[]> = {};
  for (const [part, sql] of Object.entries(catalog)) {
    const { rows } = await db.query<{ row: string }>(`SELECT row_to_json(part)::text AS row FROM (${sql}) AS part`);
    parts[part] = rows.map(({ row }) => row).sort();
  }
  const tables = await db.query<{ name: string; times: string[] }>(
    `SELECT c.oid::regclass::text AS name,
        ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0
          AND a.atttypid IN ('timestamptz'::regtype, 'timestamp'::regtype)) AS times
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${mine} AND c.relkind IN ('r', 'p') AND c.relname <> '${own}'`,
  );
  for (const { name, times } of tables.rows) {
    const { rows } = await db.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM ${name} AS t`);
    parts[`rows of ${name}`] = rows
      .map(({ row }) =>
        JSON.stringify({
          ...row,
          ...Object.fromEntries(times.map((time) => [time, row[time] === null ? null : "then"])),
        }),
      )
      .sort();
  }
  return parts;
}

/** A row that is there twice counts as two. */
function numbered(rows: readonly string[]): string[] {
  const times = new Map<string, number>();
  return rows.map((row) => {
    times.set(row, (times.get(row) ?? 0) + 1);
    return times.get(row) === 1 ? row : `${row} (${times.get(row)})`;
  });
}

/** Names what differs instead of printing two databases. */
function differences(left: Picture, right: Picture): string[] {
  const all = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...all].flatMap((part) => {
    if (!left[part] || !right[part]) return [`${part}: only one has it`];
    const [one, other] = [numbered(left[part]), numbered(right[part])];
    const [first, second] = [new Set(one), new Set(other)];
    return [
      ...one.filter((row) => !second.has(row)).map((row) => `${part} -${row.slice(0, 400)}`),
      ...other.filter((row) => !first.has(row)).map((row) => `${part} +${row.slice(0, 400)}`),
    ];
  });
}

type Side = Readonly<{
  /** The superuser's pool of each database. */
  pools: Readonly<Record<string, PgTransactionalPool>>;
  names: readonly string[];
  database: (name: string) => string;
}>;
type Ran = Readonly<{ code: number | null; output: string }>;

describe.skipIf(!config)("the native schema bootstrap beside the TypeScript one", { timeout: 600_000 }, () => {
  const { url, binary, marker, major } = config ?? {
    url: new URL("postgresql://none"),
    binary: "",
    marker: "",
    major: 0,
  };
  const cleanups: (() => Promise<unknown>)[] = [];
  let admin: PgTransactionalPool;
  let directory: string;
  let proxyPort: number;
  let ca: string;
  let made = 0;

  const addressOf = (database: string) => {
    const address = new URL(url);
    address.pathname = `/${database}`;
    return address.href;
  };

  beforeAll(async () => {
    const pools = createMultiContextTestPools({ admin: url.href });
    cleanups.push(() => closeMultiContextTestPools(pools));
    admin = pools.admin;
    const fresh = await admin.query<{ fresh: boolean }>(
      `SELECT current_database() = $1 AND shobj_description(d.oid, 'pg_database') = $2
          AND current_setting('server_version_num')::int / 10000 = $3
          AND NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN ($1, 'postgres', 'template0', 'template1')) AS fresh
        FROM pg_database d WHERE d.datname = current_database()`,
      [clusterName, `platform-api-native-parity:${marker}`, major],
    );
    if (fresh.rows[0]?.fresh !== true) throw new Error("the parity cluster is not the fresh, marked one it must be");
    directory = await mkdtemp(join(tmpdir(), "schema-bootstrap-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const certificates = await createCertificates(directory);
    ca = join(directory, "schema-bootstrap-ca.pem");
    await copyFile(certificates.caA, ca);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(url.port) });
    cleanups.push(() => proxy.close());
    proxyPort = proxy.port;
    await admin.query("CREATE DATABASE schema_bootstrap_lock");
  });
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  /** New databases for these: empty, or what `from` has. */
  async function empty(of: readonly string[] = names, from?: Side): Promise<Side> {
    made += 1;
    const prefix = `schema_bootstrap_${made}_`;
    const database = (name: string) => `${prefix}${name.replaceAll("-", "_")}`;
    for (const name of of)
      await admin.query(`CREATE DATABASE ${database(name)} TEMPLATE ${from?.database(name) ?? "template1"}`);
    const pools = createMultiContextTestPools(Object.fromEntries(of.map((name) => [name, addressOf(database(name))])));
    cleanups.push(() => closeMultiContextTestPools(pools));
    return { pools, names: of, database };
  }

  async function typescript(
    side: Side,
    asLocked: <T>(action: () => Promise<T>) => Promise<T> = (action) => action(),
    retryMs = 5_000,
    logTables?: SchemaBootstrapOptions["logTables"],
  ) {
    const work = async () => {
      for (const { contextName, module } of apiContextRegistry) {
        const pool = side.pools[contextName];
        if (pool)
          await bootstrapContextDatabase(module as Parameters<typeof bootstrapContextDatabase>[0], pool, {
            advisoryLockMode: "held-by-caller",
            lockTimeoutRetryBudgetMs: retryMs,
            ...(logTables === undefined ? {} : { logTables }),
          });
      }
    };
    const control = side.pools[CONTROL_DATABASE];
    // It takes no lock for the first part, so an API that starts beside another one can lose, and starts again.
    for (let tries = 1; control; tries += 1) {
      const lost = await bootstrapPlatformControlPlane(control).then(
        () => undefined,
        (error: { code?: string }) => error,
      );
      if (!lost) break;
      if (tries === 5 || !["23505", "42P07", "42710"].includes(lost.code ?? "")) throw lost;
    }
    await asLocked(work);
  }

  /** `heard` is given everything it said so far, whenever it says more, and a way to kill it. */
  async function native(
    side: Side,
    options: Readonly<{
      tableLockMs?: number;
      retryMs?: number;
      logTablesMs?: { begin: number; end: number } | "count";
      looks?: boolean;
      file?: string;
      heard?: (output: string, kill: () => void) => void;
    }> = {},
  ): Promise<Ran> {
    const file = join(directory, "schema.json");
    const contexts = schema.contexts.filter(({ name }) => side.names.includes(name));
    await writeFile(file, options.file ?? fileOf(contexts));
    const throughTls = (database: string) => {
      const address = new URL(addressOf(database));
      address.hostname = "localhost";
      address.port = String(proxyPort);
      address.search = String(new URLSearchParams({ sslmode: "verify-full", uselibpqcompat: "true", sslrootcert: ca }));
      return address.href;
    };
    const child = spawn(binary, [], {
      stdio: ["pipe", "pipe", "inherit"],
      env: { PATH: process.env.PATH, DEPLOYMENT_ENVIRONMENT: "test", CHASE_SETS_DEV_POSTGRES_CA: ca },
    });
    let output = "";
    child.stdout.on("data", (said: Buffer) => {
      output += said.toString();
      options.heard?.(output, () => child.kill("SIGKILL"));
    });
    child.stdin.end(
      JSON.stringify({
        file,
        lock: throughTls("schema_bootstrap_lock"),
        urls: Object.fromEntries(side.names.map((name) => [name, throughTls(side.database(name))])),
        tableLockMs: options.tableLockMs ?? 5_000,
        retryMs: options.retryMs ?? 5_000,
        logTablesMs:
          options.logTablesMs === "count"
            ? null
            : [options.logTablesMs?.begin ?? 180_000, options.logTablesMs?.end ?? 540_000],
        looks: options.looks ?? false,
      }),
    );
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    return { code, output };
  }

  const succeeded = ({ code, output }: Ran) => expect(code === 0 ? "" : output).toBe("");

  async function same(left: Side, right: Side, of: readonly string[] = left.names) {
    const found: string[] = [];
    for (const name of of)
      found.push(
        ...differences(await picture(left.pools[name]!), await picture(right.pools[name]!)).map(
          (it) => `${name}: ${it}`,
        ),
      );
    expect(found.slice(0, 40)).toEqual([]);
  }

  const digests = async (side: Side) => {
    const found: Record<string, string[]> = {};
    for (const name of side.names) {
      const { rows } = await side.pools[name]!.query<{ digest: string }>(`SELECT digest FROM ${own}`);
      found[name] = rows.map(({ digest }) => digest);
    }
    return found;
  };
  const wanted = (of: readonly string[]) => Object.fromEntries(of.map((name) => [name, [exported.get(name)!.digest]]));
  const forget = (side: Side, name: string, ids: readonly string[]) =>
    side.pools[name]!.query(`DELETE FROM ${ledger} WHERE migration_id = ANY($1::text[])`, [ids]);
  const store = (db: PgTransactionalPool) =>
    db.query(
      `WITH stream AS (INSERT INTO event_store_streams VALUES ('parity.thing-1', 1, now()))
       INSERT INTO event_store_events (event_id, stream_id, stream_version, event_type, tenant_id, performed_by_user_id,
         for_account_id, payload, metadata, occurred_at, recorded_at, stream_context_name, stream_category)
       VALUES ('evt_1', 'parity.thing-1', 1, 'parity.thing.happened', 'tnt_1', 'usr_1', 'acc_1', '{}', '{}', now(), now(),
         'parity', 'parity.thing')`,
    );

  /** A database's statements that define anything fail once its ledger has this many rows. */
  const stopAt = async (db: PgTransactionalPool, rows: number) => {
    await db.query(`CREATE FUNCTION public.stop_here() RETURNS event_trigger LANGUAGE plpgsql AS $$
      DECLARE recorded bigint := 0;
      BEGIN
        IF to_regclass('${ledger}') IS NOT NULL THEN SELECT count(*) INTO recorded FROM ${ledger}; END IF;
        IF recorded >= ${rows} THEN RAISE EXCEPTION 'stopped here'; END IF;
      END $$`);
    await db.query("CREATE EVENT TRIGGER stop_here ON ddl_command_start EXECUTE FUNCTION public.stop_here()");
  };
  const goOn = async (db: PgTransactionalPool) => {
    await db.query("DROP EVENT TRIGGER stop_here");
    await db.query("DROP FUNCTION public.stop_here()");
  };

  /** The indexes that a migration builds while others go on, each with its migration. */
  const building = schema.contexts.flatMap(({ name, migrations }) =>
    // One that does more would also bring back what later ones changed.
    migrations
      .filter(({ statements }) => statements.every(({ sql, builds }) => builds || sql.startsWith("SET ")))
      .flatMap(({ id, statements }) =>
        statements.flatMap(({ builds }) =>
          builds && id !== "20260628_event_store_events_concurrent_indexes" ? [{ name, id, index: builds }] : [],
        ),
      ),
  );

  let first: Side;
  let incumbent: Side;

  it("makes the same of empty databases, their rows included", async () => {
    [first, incumbent] = [await empty(), await empty()];
    succeeded(await native(first));
    await typescript(incumbent);
    await same(incumbent, first);
    expect(await digests(first)).toEqual(wanted(names));
    for (const name of names)
      expect(
        (await first.pools[name]!.query("SELECT relname FROM pg_class WHERE relpersistence = 'u'")).rows,
        `${name} has tables that a crash empties`,
      ).toEqual([]);
  });

  it("changes nothing when either runs after the other", async () => {
    const again = await native(first);
    succeeded(again);
    expect(again.output.match(/with 0 new migrations/g)).toHaveLength(names.length);
    await same(incumbent, first);

    const over = await native(incumbent);
    succeeded(over);
    expect(over.output.match(/with 0 new migrations/g)).toHaveLength(names.length);
    await typescript(first);
    await same(incumbent, first);
    expect(await digests(incumbent)).toEqual(wanted(names));
  });

  it("looks at every database without changing one", async () => {
    const { name, migrations } = stepping[0]!;
    const { id: step } = migrations.find(({ whenEmpty }) => whenEmpty)!;
    const side = await empty([CONTROL_DATABASE, name]);
    const look = async (tableLockMs = 5_000) => {
      const ran = await native(side, { looks: true, tableLockMs });
      succeeded(ran);
      return ran.output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    const found = (database: string, but: Record<string, readonly string[]> = {}) => ({
      database,
      missing: [],
      needsTypescript: [],
      unknown: [],
      ...but,
    });
    const all = (database: string) => exported.get(database)!.migrations.map(({ id }) => id);

    const nothing = await picture(side.pools[name]!);
    expect(await look()).toEqual([
      found(CONTROL_DATABASE, { missing: all(CONTROL_DATABASE) }),
      found(name, { missing: all(name) }),
    ]);
    expect(differences(nothing, await picture(side.pools[name]!))).toEqual([]);

    await typescript(side);
    expect(await look()).toEqual([found(CONTROL_DATABASE), found(name)]);

    const db = side.pools[name]!;
    await store(db);
    await forget(side, name, [step]);
    await db.query(`INSERT INTO ${ledger} (migration_id, description) VALUES ('later', 'Of a later release.')`);
    const before = await picture(db);
    expect(await look()).toEqual([
      found(CONTROL_DATABASE),
      found(name, { missing: [step], needsTypescript: [step], unknown: ["later"] }),
    ]);
    expect(differences(before, await picture(db))).toEqual([]);
    expect(await db.query(`SELECT to_regclass('${own}') IS NULL AS untouched`)).toMatchObject({
      rows: [{ untouched: true }],
    });

    const holder = await side.pools[CONTROL_DATABASE]!.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`LOCK TABLE ${ledger} IN ACCESS EXCLUSIVE MODE`);
      const [control, context] = await look(300);
      expect(control!.problem).toContain("(55P03)");
      expect(context).toMatchObject({ database: name, unknown: ["later"] });
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });

  it("goes on after a first bootstrap that stopped, with every migration that runs TypeScript still to come", async () => {
    const of = stepping.map(({ name }) => name);
    const side = await empty([CONTROL_DATABASE, ...of]);
    for (const { name, migrations } of stepping) {
      const db = side.pools[name]!;
      const at = migrations.map(({ whenEmpty }) => Boolean(whenEmpty));
      // After the first ledger row, and right before the first and the last of them. The row that says it began counts.
      for (const rows of new Set([2, at.indexOf(true) + 1, at.lastIndexOf(true) + 1])) {
        await stopAt(db, rows);
        const alone = { ...side, names: [CONTROL_DATABASE, name] };
        const stopped = await native(alone);
        // What is next may define nothing, and then it is stopped a little later, or not at all by the last ones.
        if (stopped.code !== 0) expect(stopped.output).toContain("stopped here");
        await goOn(db);
        if (stopped.code !== 0) {
          const kept = await db.query(`SELECT to_regclass('${own}') IS NULL AS unfinished`);
          expect(kept.rows).toEqual([{ unfinished: true }]);
        }
      }
      succeeded(await native({ ...side, names: [CONTROL_DATABASE, name] }));
    }
    await same(incumbent, side, side.names);
    expect(await digests(side)).toEqual(wanted(side.names));
  });

  it("goes on after it was killed, each time at another place", async () => {
    const side = await empty();
    let output = "";
    for (const after of [1, 3, 9, 12]) {
      const killed = await native(side, {
        heard: (said, kill) => {
          if ((said.match(/ finished /g)?.length ?? 0) >= after) kill();
        },
      });
      expect(killed.code).toBeNull();
      output += killed.output;
    }
    expect(output).toContain("finished catalog");
    succeeded(await native(side));
    await same(incumbent, side);
    expect(await digests(side)).toEqual(wanted(names));
  });

  it("ends the same when each migration is cut off before its ledger row and applied again", async () => {
    // One that cannot be applied twice would stop every later bootstrap. All of them are named.
    const once: string[] = [];
    for (;;) {
      const side = await empty();
      const contexts = schema.contexts.map((database) => {
        const migrations = database.migrations.map((migration) =>
          migration.whenEmpty || once.includes(migration.id)
            ? migration
            : { ...migration, statements: [...migration.statements, ...migration.statements] },
        );
        const twice = { ...database, migrations };
        return { ...twice, digest: schemaDigest(twice) };
      });
      const ran = await native(side, { file: fileOf(contexts), retryMs: 1 });
      if (ran.code === 0) {
        await same(incumbent, side);
        break;
      }
      const stopped = /schema migration (\S+) of/.exec(ran.output)?.[1];
      if (!stopped || once.includes(stopped)) succeeded(ran);
      once.push(stopped!);
    }
    expect(once).toEqual([]);
  });

  it("ends the same when what only has statements is applied again", async () => {
    const [left, right] = [await empty(), await empty()];
    await typescript(left);
    await typescript(right);
    // Each bootstrap ends by logging what these made unlogged, and PostgreSQL refuses to unlog a table that a logged one
    // refers to. Each is in the ledger by then, so no bootstrap applies it afterwards. Their other statements, mostly
    // foreign keys, are not applied again here either.
    const unlogs = ({ statements }: { statements: readonly { sql: string }[] }) =>
      statements.some(({ sql }) => /^ALTER TABLE .* SET UNLOGGED;?$/.test(sql));
    expect(schema.contexts.flatMap(({ migrations }) => migrations.filter(unlogs)).length).toBeGreaterThan(0);
    for (const { name, migrations } of schema.contexts) {
      const plain = migrations.filter((one) => !one.whenEmpty && !unlogs(one)).map(({ id }) => id);
      for (const side of [left, right]) await forget(side, name, plain);
      succeeded(await native({ ...left, names: [CONTROL_DATABASE, name] }));
      await typescript({ ...right, pools: { [name]: right.pools[name]! } });
    }
    await same(right, left);
  });

  it("logs the tables that the other left unlogged when its time was up", async () => {
    const [left, right] = [await empty([CONTROL_DATABASE, "auth"]), await empty([CONTROL_DATABASE, "auth"])];
    const markers = "event_projection_recovery_markers";
    const unlogged = async (side: Side) =>
      (
        await side.pools.auth!.query<{ relname: string }>(
          "SELECT relname FROM pg_class WHERE relkind = 'r' AND relpersistence = 'u' ORDER BY relname",
        )
      ).rows.map(({ relname }) => relname);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    /** What each says of it. */
    const line = async (side: Side, logTablesMs: { begin: number; end: number } | "count") => {
      if (side === left) {
        const ran = await native(left, { logTablesMs });
        succeeded(ran);
        return ran.output.split("\n").filter((said) => said.startsWith("[unlogged-tables]"));
      }
      warned.mockClear();
      const now = Date.now();
      await typescript(
        right,
        undefined,
        undefined,
        logTablesMs === "count" ? logTablesMs : { beginUntil: now + logTablesMs.begin, endAt: now + logTablesMs.end },
      );
      return warned.mock.calls.flat();
    };
    const answer = (body: string) =>
      `CREATE OR REPLACE FUNCTION public.slowly(text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN ${body} RETURN $1; END $$`;
    try {
      for (const side of [left, right]) {
        await typescript(side);
        const db = side.pools.auth!;
        await db.query(answer(""));
        await db.query("CREATE UNLOGGED TABLE slow_pages (id text)");
        await db.query("CREATE INDEX slow_pages_idx ON slow_pages (public.slowly(id))");
        await db.query("INSERT INTO slow_pages SELECT 'page ' || n FROM generate_series(1, 5000) AS n");
        await db.query("ANALYZE slow_pages");
        for (const table of [markers, "identity_session_lookup"]) await db.query(`ALTER TABLE ${table} SET UNLOGGED`);

        for (const leaves of ["count", { begin: 0, end: 60_000 }] as const) {
          expect(await line(side, leaves)).toEqual([
            `[unlogged-tables] auth: 3 left, which a database crash empties. ${leaves === "count" ? "Not logged here" : "Left to the next release"}: ${markers}, identity_session_lookup, slow_pages.`,
          ]);
          expect(await unlogged(side)).toEqual([markers, "identity_session_lookup", "slow_pages"]);
        }

        // The others are logged before it, so it is only left. Then it has the whole time, and is given up.
        await db.query(answer("PERFORM pg_sleep(600);"));
        expect(await line(side, { begin: 60_000, end: 8_000 })).toEqual([
          `[unlogged-tables] auth: 2 left, which a database crash empties. Left to the next release: ${markers}, slow_pages.`,
        ]);
        const givenUp = [
          `[unlogged-tables] auth: 2 left, which a database crash empties. Too slow to log in a release, and no later one tries again: slow_pages. Left to the next release: ${markers}.`,
        ];
        expect(await line(side, { begin: 60_000, end: 8_000 })).toEqual(givenUp);
        await db.query(answer(""));
        expect(await line(side, { begin: 60_000, end: 60_000 })).toEqual(givenUp);
        await db.query("COMMENT ON TABLE slow_pages IS NULL");
      }

      await typescript(left);
      succeeded(await native(right));
      for (const side of [left, right]) expect(await unlogged(side)).toEqual([]);
      for (const side of [left, right]) succeeded(await native(side));
      await same(left, right);
    } finally {
      warned.mockRestore();
    }
  });

  it.each(steps)("leaves $id to TypeScript in a database that is not empty", async ({ name, id }) => {
    const side = { ...first, names: [CONTROL_DATABASE, name] };
    const db = side.pools[name]!;
    await forget(side, name, [id]);
    for (const has of ["other migrations", "an event"]) {
      if (has === "an event") await store(db);
      const before = await picture(db);
      const refused = await native(side);
      expect([has, refused.code]).toEqual([has, 1]);
      expect(refused.output).toContain(`lacks migrations that run TypeScript: ${id}.`);
      expect(differences(before, await picture(db))).toEqual([]);
    }
    await db.query("DELETE FROM event_store_streams");
    await db.query("SELECT setval('event_store_events_global_position_seq', 1, false)");
    await db.query(`INSERT INTO ${ledger} SELECT $1::text, $2::text, now()`, [
      id,
      exported.get(name)!.migrations.find((migration) => migration.id === id)!.description,
    ]);
  });

  it("changes no database when TypeScript has to do one of the last", async () => {
    const side = await empty([CONTROL_DATABASE, "catalog", "inventory"]);
    for (const name of ["catalog", "inventory"])
      await side.pools[name]!.query(`CREATE TABLE ${ledger} AS SELECT 'an earlier one' AS migration_id`);
    const refused = await native(side);
    expect(refused.code).toBe(1);
    for (const { name, id } of steps) if (side.names.includes(name)) expect(refused.output).toContain(id);
    const { rows } = await side.pools[CONTROL_DATABASE]!.query(
      "SELECT to_regclass('platform_worker_quiesces') AS made",
    );
    expect(rows).toEqual([{ made: null }]);
  });

  it("leaves a database to TypeScript that has rows and neither an event nor a ledger", async () => {
    for (const { name, id } of steps) {
      const side = await empty([CONTROL_DATABASE, name]);
      const db = side.pools[name]!;
      await db.query('CREATE TABLE "Restored first" (id integer)');
      await db.query("CREATE TABLE restored_next AS SELECT 1 AS id");
      const before = await picture(db);
      const refused = await native(side);
      expect([id, refused.code]).toEqual([id, 1]);
      expect(refused.output).toContain(`${name} is not empty`);
      expect(refused.output).toContain(id);
      expect(differences(before, await picture(db))).toEqual([]);
    }
  });

  it("holds events off while it does what TypeScript would", async () => {
    const side = await empty([CONTROL_DATABASE, ...stepping.map(({ name }) => name)]);
    for (const { name } of stepping) {
      const db = side.pools[name]!;
      const ids = steps.filter((step) => step.name === name).map(({ id }) => id);
      await db.query(`CREATE TABLE ${ledger} (migration_id text PRIMARY KEY, description text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`);
      // Its row is written in the migration's own transaction.
      await db.query(`CREATE FUNCTION public.held_off() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.migration_id = ANY(TG_ARGV) AND NOT EXISTS (
            SELECT FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation' AND granted
              AND relation = to_regclass('event_store_events') AND mode = 'ShareLock'
          ) THEN RAISE EXCEPTION 'an event could be stored during %', NEW.migration_id; END IF;
          RETURN NEW;
        END $$`);
      await db.query(`CREATE TRIGGER held_off BEFORE INSERT ON ${ledger} FOR EACH ROW
        EXECUTE FUNCTION public.held_off(${ids.map((id) => `'${id}'`).join(", ")})`);
    }
    succeeded(await native(side));
    expect(await digests(side)).toEqual(wanted(side.names));
  });

  it("does not go on without TypeScript when somebody stored an event in between", async () => {
    const side = await empty([CONTROL_DATABASE, "inventory"]);
    const db = side.pools.inventory!;
    await stopAt(db, 12);
    expect((await native(side)).output).toContain("stopped here");
    await goOn(db);
    await store(db);
    const refused = await native(side);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("inventory is not empty");
  });

  it("takes turns with the TypeScript bootstrap", async () => {
    const side = await empty();
    const lock = createMultiContextTestPools({ lock: addressOf("schema_bootstrap_lock") });
    try {
      const [ran] = await Promise.all([
        native(side),
        typescript(side, (action) => withSchemaBootstrapLock(lock.lock, {}, action)),
      ]);
      succeeded(ran);
    } finally {
      await closeMultiContextTestPools(lock);
    }
    await same(incumbent, side);
  });

  describe("when others are in the way", () => {
    /** Another session has the table for as long as `during` takes, or until it asks for the end. */
    async function holding<T>(db: PgTransactionalPool, during: (end: () => Promise<void>) => Promise<T>): Promise<T> {
      const client = await db.connect();
      let isHeld = true;
      const end = async () => {
        if (isHeld) await client.query("ROLLBACK");
        isHeld = false;
      };
      try {
        await client.query("BEGIN");
        await client.query("LOCK TABLE event_store_events IN ACCESS EXCLUSIVE MODE");
        return await during(end);
      } finally {
        await end();
        client.release();
      }
    }
    const side = () => ({ ...first, names: [CONTROL_DATABASE, "collections"] });

    it("names who holds a table, and is through once it is free", async () => {
      const { pools } = side();
      const ran = await holding(pools.collections!, (end) =>
        native(side(), {
          tableLockMs: 200,
          retryMs: 30_000,
          heard: (output) => {
            if (output.includes("retryable failure")) void end();
          },
        }),
      );
      succeeded(ran);
      expect(ran.output).toContain("holds table locks: {");
      expect(ran.output).toContain("event_store_events AccessExclusiveLock");
      expect(ran.output).toContain("condition=lock_timeout code=55P03 attempt=1");
      await same(incumbent, first, ["collections"]);
    });

    it("gives up when the time is over", async () => {
      const ran = await holding(side().pools.collections!, () => native(side(), { tableLockMs: 200, retryMs: 2_000 }));
      expect(ran.code).toBe(1);
      expect(ran.output).toMatch(/hit PostgreSQL lock_timeout for \d+ attempts/);
    });

    it("stops when it loses the lock", async () => {
      let ended = false;
      const ran = await holding(side().pools.collections!, () =>
        native(side(), {
          tableLockMs: 20_000,
          retryMs: 30_000,
          heard: (output) => {
            if (ended || !output.includes("has the lock")) return;
            ended = true;
            void admin.query(
              `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted
                AND database = (SELECT oid FROM pg_database WHERE datname = 'schema_bootstrap_lock')`,
            );
          },
        }),
      );
      expect(ran.code).toBe(1);
      expect(ran.output).toContain("the session with the schema bootstrap lock ended");
    });
  });

  it("builds an index again that an interrupted build left invalid", async () => {
    let rebuilt = 0;
    for (const { name, id, index } of building) {
      const db = first.pools[name]!;
      const { rowCount } = await db.query("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)", [
        index,
      ]);
      if (rowCount !== 1) continue; // A later migration dropped it.
      await forget(first, name, [id]);
      rebuilt += 1;
    }
    expect(rebuilt).toBeGreaterThan(10);
    succeeded(await native(first));
    await same(incumbent, first);
  });

  describe("when the one before was killed, and the server is still at its statement", () => {
    /** One context of `first`, for a native bootstrap and for a TypeScript one. */
    const only = (name: string) => ({
      native: { ...first, names: [CONTROL_DATABASE, name] },
      typescript: { ...first, names: [name], pools: { [name]: first.pools[name]! } },
      db: first.pools[name]!,
      database: first.database(name),
    });

    /** Waits until the server says so, or until `unless` is over, whose failure the test then sees. */
    async function until(what: string, sql: string, database: string, unless: Promise<unknown>) {
      let isOver = false;
      const over = () => {
        isOver = true;
      };
      unless.then(over, over);
      for (let tries = 0; !isOver; tries += 1) {
        const { rows } = await admin.query(sql, [database]);
        if (rows.length > 0) return;
        if (tries === 300) throw new Error(`${what} did not happen`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    const waits = "SELECT FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'";
    const bothWait = `${waits} HAVING count(*) = 2`;
    /** What each bootstrap applies locks this table, which no look at a database reads. */
    const held = "LOCK TABLE event_projection_poison_events IN ACCESS EXCLUSIVE MODE";
    const builds =
      "SELECT FROM pg_stat_progress_create_index WHERE datname = $1 AND phase = 'waiting for old snapshots'";
    /** The schema lets a server end such a statement within seconds. Not every server can, and seconds are enough. */
    const abandoned = "ALTER ROLE CURRENT_USER IN DATABASE";

    /** Has a transaction open that did `sql`, for as long as `during` takes or until it asks for the end. */
    async function beside<T>(db: PgTransactionalPool, sql: string, during: (end: () => Promise<void>) => Promise<T>) {
      const client = await db.connect();
      let isOpen = true;
      const end = async () => {
        if (isOpen) await client.query("ROLLBACK");
        isOpen = false;
      };
      try {
        await client.query("BEGIN");
        await client.query(sql);
        return await during(end);
      } finally {
        await end();
        client.release();
      }
    }

    /** Starts the native one, kills it once the server is at `at`, and lets TypeScript begin meanwhile. */
    async function handedOver(name: string, sql: string, at: string) {
      const of = only(name);
      await of.db.query(`${abandoned} ${of.database} RESET client_connection_check_interval`);
      await beside(of.db, sql, async (end) => {
        let kill = () => {};
        const killed = native(of.native, {
          tableLockMs: 120_000,
          retryMs: 120_000,
          heard: (_, stop) => {
            kill = stop;
          },
        });
        await until("the statement", at, of.database, killed);
        kill();
        expect((await killed).code).toBeNull();
        expect((await admin.query(at, [of.database])).rows).toHaveLength(1);

        const after = typescript(of.typescript, undefined, 60_000);
        await until("the wait", bothWait, of.database, after);
        await end();
        await after;
      });
      await of.db.query(`${abandoned} ${of.database} SET client_connection_check_interval = '5s'`);
      await same(incumbent, first, [name]);
    }

    it("waits for what each bootstrap applies", async () => {
      await handedOver("collections", held, waits);
    });

    it("waits for a table that is being made", async () => {
      // IF NOT EXISTS does not see a table whose statement is not done, so to send the same meanwhile is an error.
      const { db } = only("channels");
      await db.query("DROP TABLE channels_ebay_listing_looks");
      await forget(first, "channels", ["20261228_channels_ebay_listing_looks"]);
      // Its reference to the other table comes last, and waits for this.
      await handedOver("channels", "LOCK TABLE channels_ebay_sale_links IN ROW EXCLUSIVE MODE", waits);
    });

    it("waits for an index that is being built", async () => {
      for (const { name, id, index } of building) {
        const { db } = only(name);
        const { rows } = await db.query<{ made: string | null }>("SELECT to_regclass($1)::text AS made", [index]);
        if (!rows[0]!.made) continue; // A later migration dropped it.
        await db.query(`DROP INDEX ${rows[0]!.made}`);
        await forget(first, name, [id]);
        // Whoever may still see older rows keeps the build from its end. Until then no query may use the index.
        await handedOver(name, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; SELECT 1", builds);
        return;
      }
      throw new Error("no index to build");
    });

    it("waits for TypeScript too", async () => {
      const of = only("collections");
      await beside(of.db, held, async (end) => {
        const before = typescript(of.typescript, undefined, 60_000);
        await until("the statement", waits, of.database, before);
        const after = native(of.native, { tableLockMs: 120_000, retryMs: 120_000 });
        await until("the wait", bothWait, of.database, after);
        await end();
        await before;
        succeeded(await after);
      });
      await same(incumbent, first, ["collections"]);
    });
  });

  describe.skipIf(!older)("in databases that an older release made and filled", () => {
    /** That release's own bootstrap, with the seeds it has for a developer's machine. No provider has a key there. */
    async function bootstrapped(): Promise<Side> {
      const side = await empty();
      const url = (name: string) => addressOf(side.database(name));
      const cwd = join(older!, "deployables/platform-api");
      // Every address the example has leads to this side's control database, so that no other server is asked.
      const example = await readFile(join(cwd, ".env.example"), "utf8");
      const addresses = [...example.matchAll(/^(\w+)=postgres(?:ql)?:/gmu)].map(([, name]) => name!);
      expect(addresses).toContain("PLATFORM_CONTROL_DATABASE_URL");
      const child = spawn("npx", ["--no-install", "tsx", "--env-file=.env.example", "src/bootstrap.ts"], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          OBSERVABILITY_ENABLED: "false",
          LOG_LEVEL: "error",
          LOG_FILE_PATH: join(directory, "older.jsonl"),
          CATALOG_ASSET_LOCAL_ROOT: join(directory, "older-assets"),
          MARKETPLACE_LISTING_PHOTO_LOCAL_ROOT: join(directory, "older-photos"),
          ...Object.fromEntries(addresses.map((name) => [name, url(CONTROL_DATABASE)])),
          ...Object.fromEntries(
            apiContextRegistry.map(({ contextName }) => [
              `DATABASE_URL_${contextName.replaceAll("-", "_").toUpperCase()}`,
              url(contextName),
            ]),
          ),
        },
      });
      let said = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (more: Buffer) => (said = (said + more.toString()).slice(-4_000)));
      const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
      expect(code === 0 ? "" : said).toBe("");
      return side;
    }

    it("makes the same of them, their rows included", async () => {
      const before = await bootstrapped();
      const [left, right] = [await empty(names, before), await empty(names, before)];
      const missing: { name: string; id: string }[] = [];
      let rows = 0;
      for (const { name, migrations } of schema.contexts) {
        const db = right.pools[name]!;
        const had = await db.query<{ id: string }>(`SELECT migration_id AS id FROM ${ledger}`);
        const ids = new Set(had.rows.map(({ id }) => id));
        missing.push(...migrations.filter(({ id }) => !ids.has(id)).map(({ id }) => ({ name, id })));
        const events = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM event_store_events");
        rows += events.rows[0]!.count;
      }
      expect(missing.length).toBeGreaterThan(0);
      expect(rows).toBeGreaterThan(0);

      const typescriptOnly = steps.filter(({ id }) => missing.some((it) => it.id === id));
      console.log(
        `${missing.length} migrations are missing, ${typescriptOnly.length} of them for TypeScript, and ${rows} events are there.`,
      );

      await typescript(left);
      if (typescriptOnly.length > 0) {
        const refused = await native(right);
        expect(refused.code).toBe(1);
        for (const { id } of typescriptOnly) expect(refused.output).toContain(id);
        await same(right, await empty(names, before));
        for (const pool of Object.values(right.pools))
          expect((await pool.query(`SELECT to_regclass('${own}') AS made`)).rows).toEqual([{ made: null }]);
        // The native bootstrap does those that need no TypeScript in a copy of their own.
        const others = names.filter((name) => !typescriptOnly.some((it) => it.name === name));
        const alone = await empty(others, before);
        succeeded(await native(alone));
        await same(left, alone, others);
        await typescript(right);
      }
      succeeded(await native(right));
      await same(left, right);
      expect(await digests(right)).toEqual(wanted(names));
    });
  });

  it("applies nothing from a file that was changed", async () => {
    const side = await empty([CONTROL_DATABASE, "collections"]);
    const ran = await native(side, { file: text.replace("CREATE TABLE IF NOT EXISTS", "CREATE  TABLE IF NOT EXISTS") });
    expect(ran).toEqual({ code: 1, output: "the schema of platform-control is not the one its digest names\n" });
    const { rows } = await side.pools[CONTROL_DATABASE]!.query(
      "SELECT to_regclass('platform_worker_quiesces') AS made",
    );
    expect(rows).toEqual([{ made: null }]);
  });
});

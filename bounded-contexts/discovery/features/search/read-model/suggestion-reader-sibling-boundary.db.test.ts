import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createMultiContextTestDatabaseUrls,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  discoverySuggestionReaderSiblingPrivilegesClean,
  discoverySuggestionReaderSiblingsSql,
} from "./suggestion-reader-sibling-boundary";

// The sibling half of the staging isolation boundary in
// docs/runbooks/discovery-suggestion-reader-view.md, run as a fresh login in its
// own sessions against a disposable sibling database on loopback PostgreSQL 18.

const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for the reader sibling DB test in CI.");
if (adminUrl && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(adminUrl).hostname)) {
  throw new Error("The reader sibling test requires a disposable loopback PostgreSQL backend.");
}
const describeDb = adminUrl ? describe : describe.skip;

const suffix = randomBytes(6).toString("hex");
const role = `sibling_reader_${suffix}`;
const sibling = `sibling_check_${suffix}`;
// Stands in for template1: connecting to the real one would block concurrent CREATE DATABASE.
const template = `sibling_template_${suffix}`;
const password = randomBytes(24).toString("hex");

function urlFor(database: string, login?: { user: string; password: string }) {
  const url = new URL(adminUrl!);
  url.pathname = `/${database}`;
  if (login) {
    url.username = login.user;
    url.password = login.password;
  }
  return url.toString();
}

async function connect(database: string, login?: { user: string; password: string }) {
  return open(urlFor(database, login));
}

async function open(connectionString: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

async function asReader<T>(database: string, run: (client: pg.Client) => Promise<T>, readOnly = true): Promise<T> {
  const client = await connect(database, { user: role, password });
  try {
    if (readOnly) await client.query("SET default_transaction_read_only = on");
    return await run(client);
  } finally {
    await client.end();
  }
}

const clean = (database = sibling) =>
  asReader(database, (client) => discoverySuggestionReaderSiblingPrivilegesClean(client));

async function refused(client: pg.Client, sql: string) {
  await expect(client.query(sql)).rejects.toMatchObject({ code: "42501" });
}

describeDb("Discovery suggestion reader sibling boundary on PostgreSQL 18", () => {
  let admin: pg.Client;
  let owner: pg.Client;
  let largeObject: number;

  beforeAll(async () => {
    // The superuser session that creates the role and siblings runs in this test's own context database.
    const urls = createMultiContextTestDatabaseUrls(adminUrl!, ["discovery"], "discovery_reader_sibling");
    await ensureMultiContextTestDatabases(adminUrl!, urls);
    // Superuser credentials in the context database, as the helper does for extensions.
    admin = await connect(new URL(urls.discovery).pathname.slice(1));
    expect(Number((await admin.query("SHOW server_version_num")).rows[0].server_version_num)).toBeGreaterThanOrEqual(
      180000,
    );
    await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'`);
    // Default PUBLIC CONNECT and TEMP, as on the managed staging siblings.
    await admin.query(`CREATE DATABASE ${sibling}`);
    await admin.query(`CREATE DATABASE ${template} IS_TEMPLATE true`);
    owner = await connect(sibling);
    await owner.query(`
      CREATE TABLE public.private_rows (id int PRIMARY KEY, secret text);
      INSERT INTO public.private_rows VALUES (1, 'not for the reader');
      CREATE SEQUENCE public.private_sequence;
      CREATE FUNCTION public.definer_revoked() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';
      REVOKE EXECUTE ON FUNCTION public.definer_revoked() FROM PUBLIC;
      CREATE FOREIGN DATA WRAPPER sibling_wrapper;
      CREATE SERVER sibling_server FOREIGN DATA WRAPPER sibling_wrapper;`);
    largeObject = (await owner.query("SELECT lo_from_bytea(0, 'not for the reader'::bytea) AS oid")).rows[0].oid;
  });

  afterAll(async () => {
    await owner?.end();
    if (!admin) return;
    await admin.query(`DROP DATABASE IF EXISTS ${sibling} WITH (FORCE)`);
    await admin.query(`ALTER DATABASE ${template} IS_TEMPLATE false`).catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${template} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });

  it("lists the admitted siblings, including postgres and template1, and accepts clean siblings", async () => {
    const names = await asReader(
      sibling,
      async (client) => (await client.query(discoverySuggestionReaderSiblingsSql)).rows[0].names,
    );
    expect(names).toEqual(expect.arrayContaining(["postgres", "template1"]));
    expect(names).not.toContain(sibling);
    expect(names).not.toContain("template0");
    expect(await clean()).toBe(true);
    expect(names).toContain(template);
    expect(await clean(template)).toBe(true);
    // The shared postgres database may hold other tests' objects; the check must still complete there.
    expect(typeof (await clean("postgres"))).toBe("boolean");
  });

  it("admits the session but refuses every read, write, sequence, large-object and revoked-function use", async () => {
    await asReader(
      sibling,
      async (client) => {
        await refused(client, "SELECT secret FROM public.private_rows");
        await refused(client, "INSERT INTO public.private_rows VALUES (2, 'x')");
        await refused(client, "SELECT nextval('public.private_sequence')");
        await refused(client, `SELECT lo_get(${largeObject})`);
        await refused(client, "SELECT public.definer_revoked()");
        await refused(client, "CREATE TABLE public.reader_table (id int)");
        // Accepted residuals, recorded rather than refused.
        await client.query("CREATE TEMP TABLE reader_scratch (id int)");
        await client.query("LISTEN reader_sibling_channel");
      },
      false,
    );
  });

  const hazards: ReadonlyArray<readonly [string, string, string]> = [
    [
      "a PUBLIC-executable SECURITY DEFINER function",
      "CREATE FUNCTION public.definer_open() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
      "DROP FUNCTION public.definer_open()",
    ],
    [
      "PUBLIC EXECUTE restored on a revoked SECURITY DEFINER function",
      "GRANT EXECUTE ON FUNCTION public.definer_revoked() TO PUBLIC",
      "REVOKE EXECUTE ON FUNCTION public.definer_revoked() FROM PUBLIC",
    ],
    [
      "a PUBLIC user mapping",
      "CREATE USER MAPPING FOR PUBLIC SERVER sibling_server",
      "DROP USER MAPPING FOR PUBLIC SERVER sibling_server",
    ],
    [
      "foreign server USAGE",
      "GRANT USAGE ON FOREIGN SERVER sibling_server TO PUBLIC",
      "REVOKE USAGE ON FOREIGN SERVER sibling_server FROM PUBLIC",
    ],
    [
      "foreign data wrapper USAGE",
      "GRANT USAGE ON FOREIGN DATA WRAPPER sibling_wrapper TO PUBLIC",
      "REVOKE USAGE ON FOREIGN DATA WRAPPER sibling_wrapper FROM PUBLIC",
    ],
    [
      "a table grant",
      "GRANT SELECT ON public.private_rows TO PUBLIC",
      "REVOKE SELECT ON public.private_rows FROM PUBLIC",
    ],
    [
      "a column grant",
      "GRANT SELECT (secret) ON public.private_rows TO PUBLIC",
      "REVOKE SELECT (secret) ON public.private_rows FROM PUBLIC",
    ],
    [
      "a sequence grant",
      "GRANT USAGE ON SEQUENCE public.private_sequence TO PUBLIC",
      "REVOKE USAGE ON SEQUENCE public.private_sequence FROM PUBLIC",
    ],
    ["schema CREATE", "GRANT CREATE ON SCHEMA public TO PUBLIC", "REVOKE CREATE ON SCHEMA public FROM PUBLIC"],
  ];

  it.each(hazards)("refuses %s and accepts the sibling again once it is removed", async (_label, apply, remove) => {
    await owner.query(apply);
    try {
      expect(await clean()).toBe(false);
    } finally {
      await owner.query(remove);
    }
    expect(await clean()).toBe(true);
  });

  it("refuses a large-object grant and legacy large-object privileges", async () => {
    await owner.query(`GRANT SELECT ON LARGE OBJECT ${largeObject} TO PUBLIC`);
    try {
      expect(await clean()).toBe(false);
    } finally {
      await owner.query(`REVOKE SELECT ON LARGE OBJECT ${largeObject} FROM PUBLIC`);
    }
    expect(await clean()).toBe(true);
    await admin.query(`ALTER DATABASE ${sibling} SET lo_compat_privileges = on`);
    try {
      expect(await clean()).toBe(false);
    } finally {
      await admin.query(`ALTER DATABASE ${sibling} RESET lo_compat_privileges`);
    }
    expect(await clean()).toBe(true);
  });

  it("refuses database CREATE and any role membership, including a predefined role", async () => {
    for (const [apply, remove] of [
      [`GRANT CREATE ON DATABASE ${sibling} TO PUBLIC`, `REVOKE CREATE ON DATABASE ${sibling} FROM PUBLIC`],
      [`GRANT pg_read_all_data TO ${role}`, `REVOKE pg_read_all_data FROM ${role}`],
    ]) {
      await admin.query(apply);
      try {
        expect(await clean()).toBe(false);
      } finally {
        await admin.query(remove);
      }
      expect(await clean()).toBe(true);
    }
  });
});

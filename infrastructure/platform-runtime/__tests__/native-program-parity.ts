import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { expect } from "vitest";

/** One database, named as its owner, for one run of a spec. */
export type ParityFixture = Readonly<{ url: URL; marker: string; binary: string; major: number }>;

/** What the variables `<prefix>_URL`, `_MARKER`, `_BINARY` and `_PG_MAJOR` name, or nothing without them. */
export function parityFixture(prefix: string, name: string): ParityFixture | undefined {
  const given = (member: string) => process.env[`${prefix}_${member}`];
  const url = given("URL"),
    marker = given("MARKER"),
    binary = given("BINARY"),
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = given("PG_MAJOR") ?? "18";
  if ([url, marker, binary].every((value) => value === undefined)) return undefined;
  const at = url ? URL.parse(url) : null;
  if (
    !at ||
    at.protocol !== "postgresql:" ||
    at.username !== name ||
    !/^[0-9a-f]{64}$/u.test(at.password) ||
    at.hostname !== "127.0.0.1" ||
    !at.port ||
    at.port === "5432" ||
    at.pathname !== `/${name}` ||
    at.search + at.hash !== "" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid parity fixture");
  return { url: at, marker, binary, major: Number(major) };
}

export function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

/** Makes each role with a schema of its name in the marked, empty database, and says their passwords. */
export async function createSchemaRoles(raw: PgTransactionalPool, fixture: ParityFixture, roles: readonly string[]) {
  const name = fixture.url.username;
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    const { rows } = await db.query(
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [name, name.replaceAll("_", "-") + ":" + fixture.marker, roles, fixture.major],
    );
    expect(rows).toEqual([{ fresh: true }]);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE SCHEMA ${role}`);
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${role},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${role} TO ${role}`);
    }
  });
  return passwords;
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

/** A native program that is told something a line at a time, and answers in lines of JSON. */
export type NativeProgram = Readonly<{
  tell: (line: string) => void;
  next: () => Promise<Record<string, unknown>>;
  ended: Promise<unknown>;
}>;

/** Starts the fixture's program with an address for each role behind TLS, and ends it after `work`. */
export async function withNativeProgram(
  fixture: ParityFixture,
  roles: readonly string[],
  passwords: readonly string[],
  work: (program: NativeProgram, urls: readonly string[]) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "native-parity-"));
  try {
    const cert = await createCertificates(dir);
    await copyFile(cert.caA, fixtureCaPath(dir));
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(fixture.url.port) });
    const urls = roles.map((role, i) => {
      const at = new URL(fixture.url);
      at.username = role;
      at.password = passwords[i]!;
      at.hostname = "localhost";
      at.port = String(proxy.port);
      at.search = new URLSearchParams({
        sslmode: "verify-full",
        uselibpqcompat: "true",
        sslrootcert: fixtureCaPath(dir),
      }).toString();
      return at.href;
    });
    const program = spawn(fixture.binary, [], {
      env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 60_000,
      windowsHide: true,
    });
    try {
      const lines = createInterface({ input: program.stdout })[Symbol.asyncIterator]();
      program.stdin.on("error", () => program.kill());
      await work(
        {
          tell: (line) => void program.stdin.write(line + "\n"),
          next: async () => {
            const line = await lines.next();
            if (line.done) throw new Error("the native program ended without a word");
            return JSON.parse(line.value) as Record<string, unknown>;
          },
          ended: once(program, "close"),
        },
        urls,
      );
    } finally {
      program.kill("SIGKILL");
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

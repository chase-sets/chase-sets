import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { fixtureCaPath } from "../../features/search/read-model/native-suggestion-probe.test-support";
import { module as discoveryModule } from "../../index";

/**
 * What an opt-in parity spec of a native Discovery job runs on: a marked database of its own, which holds
 * Discovery's deployed tables twice, once for each runtime, and the job's example binary.
 */
export type JobFixture = Readonly<{
  /** The database, its owner and the example. */
  name: string;
  /** Before the marker in the database's comment. */
  comment: string;
  /** Before `_URL`, `_MARKER`, `_BINARY` and `_PG_MAJOR`. */
  variables: string;
  /** The native job's logins for Discovery's tables and for the control plane. */
  target: string;
  lease: string;
  /** The native tables are in `public`, as a deployed database has them. */
  schemas: Readonly<{ control: string; incumbent: string; incumbentControl: string }>;
  /** What the target login may do. */
  grants: string;
}>;

export type JobConfiguration = Readonly<{ url: URL; marker: string; binary: string; major: number }>;

/** The database and the binary the environment names, or undefined when it names none. */
export function jobConfiguration({ name, variables }: JobFixture): JobConfiguration | undefined {
  const [url, marker, binary] = ["URL", "MARKER", "BINARY"].map((part) => process.env[`${variables}_${part}`]);
  // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
  const major = process.env[`${variables}_PG_MAJOR`] ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const own = new RegExp(`^postgresql://${name}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${name}$`, "u");
  const u = url && own.test(url) ? URL.parse(url) : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error(`invalid ${name} fixture`);
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
  const path = schema === "public" ? "public, pg_catalog" : schema + ", pg_catalog, public";
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [path]);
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

/** Discovery's whole deployed schema for each runtime, a control plane for each, and the native logins. */
export async function setUpJob(raw: PgTransactionalPool, fixture: JobFixture, config: JobConfiguration) {
  const { name, comment, target, lease, schemas, grants } = fixture;
  const logins = [
    { role: target, schema: "public", password: randomBytes(32).toString("hex") },
    { role: lease, schema: schemas.control, password: randomBytes(32).toString("hex") },
  ];
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, `${comment}:${config.marker}`, [target, lease], config.major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const extension of ["vector", "pg_trgm"]) await db.query(`CREATE EXTENSION ${extension} SCHEMA public`);
    for (const schema of Object.values(schemas)) await db.query("CREATE SCHEMA " + schema);
    for (const { role, schema, password } of logins) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const [native, control] = [schemaPool(raw, "public"), schemaPool(raw, schemas.control)];
  const [inc, otherControl] = [schemaPool(raw, schemas.incumbent), schemaPool(raw, schemas.incumbentControl)];
  // The incumbent's comes first: its search path ends in `public`, where nothing of the same name may be yet.
  for (const tables of [inc, native]) await bootstrapContextDatabase(discoveryModule, tables);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(grants);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${lease};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${lease}`);
  return { native, control, inc, otherControl, logins };
}
type Logins = Awaited<ReturnType<typeof setUpJob>>["logins"];

/** Runs `work` under a lease as the platform worker would, or gives null when another holds it. */
export async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  return result.acquired ? { done: result.result } : null;
}

export const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** The row count of every table: a job that wrote anywhere else would show. */
export async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}

export const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

export type NativeJob = Readonly<{
  /** The native job, once, with what the example reads beside its two logins. */
  run: (input: Readonly<Record<string, unknown>>) => Promise<string>;
  /** Ends every native process that runs, as a crash would. */
  crash: () => void;
}>;

/** The example behind a TLS proxy. Its receipt may name none of `secrets`. */
export async function withNativeJob(
  fixture: JobFixture,
  config: JobConfiguration,
  logins: Logins,
  { input: sample, secrets }: Readonly<{ input: Readonly<Record<string, unknown>>; secrets: readonly string[] }>,
  work: (job: NativeJob) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), `${fixture.comment}-`));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = logins.map(({ role, password }) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = password;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const running = new Set<ChildProcess>();
      const run = async (input: Readonly<Record<string, unknown>>) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 75_000,
          windowsHide: true,
        });
        running.add(proc);
        const said = { stdout: "", stderr: "" };
        for (const stream of ["stdout", "stderr"] as const)
          proc[stream].setEncoding("utf8").on("data", (chunk: string) => {
            said[stream] += chunk;
            if (said[stream].length > 512) proc.kill();
          });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, ...input }));
        const ended = await done;
        running.delete(proc);
        expect(said.stderr).toBe("");
        if (!ended) return "gone";
        const receipt: unknown = JSON.parse(said.stdout);
        if (typeof receipt !== "string" || secrets.some((secret) => receipt.includes(secret)))
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await run(sample)).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work({
        run,
        crash: () => {
          for (const proc of running) proc.kill("SIGKILL");
        },
      });
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

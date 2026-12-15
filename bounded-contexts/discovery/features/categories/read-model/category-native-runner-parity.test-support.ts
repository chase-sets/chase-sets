import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import { type PgQueryable, type PgTransactionalPool, withPgTransaction } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { fixtureCaPath } from "../../search/read-model/native-suggestion-probe.test-support";
import { discoverySlugSchemaSql } from "../../../support/runtime-support/slug-schema";
import { discoveryCategorySchemaSql } from "./schema";
import { schemaPool, item, key } from "./category-projection-replay.test-support";

const name = "category_runner_parity";
export const leaseName = "projection-group:discovery.discovery-category-projection";

export function configuration() {
  const url = process.env.DISCOVERY_CATEGORY_RUNNER_URL,
    marker = process.env.DISCOVERY_CATEGORY_RUNNER_MARKER,
    probe = process.env.DISCOVERY_CATEGORY_RUNNER_BINARY,
    host = process.env.DISCOVERY_CATEGORY_HOST_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_CATEGORY_RUNNER_PG_MAJOR ?? "18",
    binary = host ?? probe;
  if ([url, marker, probe, host].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/category_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/category_runner_parity$/u.test(url)
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    (host !== undefined && probe !== undefined) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid category runner fixture");
  return { url: u, marker, binary, host: host !== undefined, major: Number(major) };
}
export async function setup(raw: PgTransactionalPool, marker: string, major = 18) {
  const roles = ["category_source_reader", "category_target_writer", "category_lease_writer"] as const;
  const schemas = [
    "category_events",
    "category_native",
    "category_control",
    "category_incumbent",
    "incumbent_control",
  ] as const;
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "category-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(
        `ALTER ROLE ${role} IN DATABASE category_runner_parity SET search_path TO ${schemas[i]},pg_catalog`,
      );
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const source = schemaPool(raw, schemas[0]),
    native = schemaPool(raw, schemas[1]),
    control = schemaPool(raw, schemas[2]),
    inc = schemaPool(raw, schemas[3]),
    otherControl = schemaPool(raw, schemas[4]);
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  for (const target of [native, inc]) {
    await target.query(
      composeModuleSchemaSql({ schemaSql: discoverySlugSchemaSql + "\n" + discoveryCategorySchemaSql }),
    );
    await target.query(
      "INSERT INTO discovery_slug_redirects VALUES ('item','retained',$1,'original','2020-01-01T00:00:00Z')",
      [item],
    );
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO category_source_reader",
  );
  // Recovery starts and settles the group's generation and saves its revision.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON discovery_categories,discovery_category_catalog_items,discovery_category_catalog_categories,discovery_slug_redirects,
        event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO category_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO category_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO category_lease_writer",
  );
  return { source, native, inc, control, otherControl, passwords, roles };
}
async function withEndpoints(
  config: NonNullable<ReturnType<typeof configuration>>,
  setupResult: Awaited<ReturnType<typeof setup>>,
  work: (dir: string, urls: string[], cert: Awaited<ReturnType<typeof createCertificates>>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "category-runner-"));
  try {
    const cert = await createCertificates(dir);
    await copyFile(cert.caA, fixtureCaPath(dir));
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = setupResult.roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = setupResult.passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      await work(dir, urls, cert);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  setupResult: Awaited<ReturnType<typeof setup>>,
  work: (probe: (checkpoint: number, processed: number) => Promise<string>) => Promise<void>,
) {
  await withEndpoints(config, setupResult, async (dir, urls, cert) => {
    async function probe(checkpoint: number, processed: number) {
      const proc = spawn(config.binary, [], {
        env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 55_000,
        windowsHide: true,
      });
      let result = "";
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk: string) => {
        result += chunk;
        if (result.length > 128) proc.kill();
      });
      const done = new Promise<boolean>((resolve) => {
        proc.once("error", () => resolve(false));
        proc.once("close", (code) => resolve(code === 0));
      });
      proc.stdin.on("error", () => proc.kill());
      proc.stdin.end(
        JSON.stringify({
          catalog: urls[0],
          discovery: urls[1],
          control: urls[2],
          marker: config.marker,
          checkpoint,
          processed,
        }),
      );
      if (!(await done)) throw new Error("category runner exited without receipt");
      const receipt: unknown = JSON.parse(result);
      if (
        typeof receipt !== "string" ||
        ![
          "matched",
          "page refused",
          "cursor refused",
          "generation refused",
          "identity refused",
          "pass refused",
          "contended",
          "lease lost",
          "drain unconfirmed",
          "mismatch",
        ].includes(receipt)
      )
        throw new Error("invalid runner receipt");
      return receipt;
    }
    await copyFile(cert.caB, fixtureCaPath(dir));
    expect(await probe(0, 0)).toBe("pass refused");
    await copyFile(cert.caA, fixtureCaPath(dir));
    await work(probe);
  });
}

function request(path: string, frame: string) {
  return new Promise<string>((resolve, reject) => {
    const peer = createConnection(path);
    let response = "";
    peer.setEncoding("utf8");
    peer.setTimeout(80_000, () => peer.destroy(new Error("host timeout")));
    peer.on("error", () => reject(new Error("category host unavailable")));
    peer.on("data", (chunk: string) => {
      response += chunk;
      if (response.length > (frame === "fingerprint\n" ? 4096 : 192)) peer.destroy(new Error("oversize receipt"));
    });
    peer.on("end", () => resolve(response));
    peer.end(frame);
  });
}

/** The databases a category host started by withCategoryHost is bound to. */
export function hostDatabases(fixture: Awaited<ReturnType<typeof setup>>, server: string) {
  const schemas = ["category_events", "category_native", "category_control"] as const;
  const [catalog, discovery, control] = schemas.map((schema, i) => ({
    database: name,
    schema,
    role: fixture.roles[i]!,
    server,
  }));
  return { catalog: catalog!, discovery: discovery!, control: control! };
}
export async function withCategoryHost(
  config: NonNullable<ReturnType<typeof configuration>>,
  fixture: Awaited<ReturnType<typeof setup>>,
  work: (run: () => Promise<string>, socket: string, server: string) => Promise<void>,
) {
  await withEndpoints(config, fixture, async (dir, urls) => {
    const socket = join(dir, "host.sock");
    const env: NodeJS.ProcessEnv = {
      GITHUB_ACTIONS: "true",
      RUNNER_TEMP: dir,
      DISCOVERY_CATEGORY_SOCKET: socket,
      DISCOVERY_CATEGORY_MARKER: config.marker,
    };
    for (const [i, group] of ["CATALOG", "DISCOVERY", "CONTROL"].entries()) {
      const prefix = "DISCOVERY_CATEGORY_" + group;
      env[prefix + "_URL"] = urls[i];
      env[prefix + "_ROLE"] = fixture.roles[i];
      env[prefix + "_DATABASE"] = name;
      env[prefix + "_SCHEMA"] = ["category_events", "category_native", "category_control"][i];
    }
    const child = spawn(config.binary, [], { env, stdio: "ignore" });
    const done = new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
    try {
      const deadline = Date.now() + 52_000;
      while (!(await stat(socket).catch(() => undefined))?.isSocket()) {
        if (Date.now() >= deadline || child.exitCode !== null || !child.pid)
          throw new Error("category host did not start");
        await delay(25);
      }
      expect(await request(socket, "live\n")).toBe("live\n");
      expect(await request(socket, "ready\n")).toBe("ready\n");
      // This helper trusts whatever the host attests; dispatch tests derive it instead.
      const run = async () => request(socket, "category.run " + (await request(socket, "fingerprint\n")));
      await work(run, socket, new URL(urls[0]!).host);
    } finally {
      child.kill("SIGTERM");
      const limit = setTimeout(() => child.kill("SIGKILL"), 85_000);
      try {
        expect(await done).toBe(true);
        await expect(stat(socket)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        clearTimeout(limit);
      }
    }
  });
}
export async function leased<T>(control: PgQueryable, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: "category-incumbent", ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire category lease");
  return result.result;
}
export async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return BigInt(r.rows[0]!.fencing_token);
}
export async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query<{ pos: string; marker: string; owner: string; token: string }>(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name='discovery-category-projection' AND source_context_name='catalog' AND subscription_version=2`,
    [key],
  );
  return rows[0];
}
export async function ledger(db: PgQueryable) {
  return (
    await db.query(
      `SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position`,
    )
  ).rows;
}
export async function holdGate(db: PgTransactionalPool, work: () => Promise<void>) {
  const lock = await db.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(199351)");
    await work();
  } finally {
    try {
      await lock.query("SELECT pg_advisory_unlock(199351)");
    } finally {
      lock.release();
    }
  }
}
export async function waitFor(db: PgQueryable, sql: string, observationMs = 4000) {
  const end = Date.now() + observationMs;
  while (Date.now() < end) {
    if ((await db.query(sql)).rows.length) return;
    await delay(20);
  }
  const sessions = await db.query(`SELECT usename,state,wait_event_type,wait_event FROM pg_stat_activity
    WHERE datname=current_database() AND usename IN ('category_target_writer','category_source_reader','category_lease_writer')
    ORDER BY usename`);
  throw new Error("fixture observation deadline: " + sql + "; sessions: " + JSON.stringify(sessions.rows));
}

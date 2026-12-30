import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { expect } from "vitest";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import { type PgQueryable, type PgTransactionalPool, withPgTransaction } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { fixtureCaPath } from "./native-suggestion-probe.test-support";
import { discoveryMarketSchemaSql } from "../../../support/market-support/schema";
import { discoverySlugSchemaSql } from "../../../support/runtime-support/slug-schema";
import { discoverySearchSchemaSql } from "./schema";
import { aliasSearchContributionEnabled } from "../domain/alias-rollout";
import { schemaPool, key } from "./search-projection-replay.test-support";

export const tables = [
  "discovery_search_items",
  "discovery_search_item_identity_terms",
  "discovery_search_product_contents",
  "discovery_search_catalog_items",
  "discovery_search_catalog_blueprints",
  "discovery_search_catalog_dimensions",
  "discovery_search_catalog_dimension_options",
  "discovery_search_catalog_blueprint_dimensions",
  "discovery_search_catalog_categories",
  "discovery_search_catalog_fields",
  "discovery_search_catalog_reference_records",
  "discovery_slug_redirects",
] as const;

const name = "search_runner_parity";
export const leaseName = "projection-group:discovery.discovery-search-item-projection";
// Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
const searchRunnerPgMajor = () => process.env.DISCOVERY_SEARCH_RUNNER_PG_MAJOR ?? "18";

export function configuration() {
  const url = process.env.DISCOVERY_SEARCH_RUNNER_URL,
    marker = process.env.DISCOVERY_SEARCH_RUNNER_MARKER,
    binary = process.env.DISCOVERY_SEARCH_RUNNER_BINARY,
    major = searchRunnerPgMajor();
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/search_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/search_runner_parity$/u.test(url)
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary) ||
    !["16", "18"].includes(major)
  )
    throw new Error("invalid search runner fixture");
  return { url: u, marker, binary };
}
/**
 * `nativeSchema: "public"` puts the native target where a deployed Discovery database keeps it,
 * beside the public reader views a reset must rebind.
 */
export async function setup(
  raw: PgTransactionalPool,
  marker: string,
  nativeSchema: "search_native" | "public" = "search_native",
) {
  const roles = ["search_source_reader", "search_target_writer", "search_lease_writer"] as const;
  const schemas = ["search_events", nativeSchema, "search_control", "search_incumbent", "incumbent_control"] as const;
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND (SELECT count(*) FROM pg_extension WHERE extname IN ('vector','pg_trgm') AND extnamespace='public'::regnamespace)=2
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "search-runner-parity:" + marker, roles, searchRunnerPgMajor()],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) if (schema !== "public") await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE search_runner_parity SET search_path TO ${schemas[i]},pg_catalog`);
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
    // A live upsert refreshes the item's market signals from the market projection's tables.
    await target.query(
      composeModuleSchemaSql({
        schemaSql: discoverySlugSchemaSql + "\n" + discoverySearchSchemaSql + "\n" + discoveryMarketSchemaSql,
      }),
    );
    // This pass consumes a bootstrapped active generation. No generation
    // creation or reset authority is granted to the native writer.
    await target.query(`INSERT INTO event_projection_group_revisions
        (target_context_name,projection_name,projection_revision,updated_at)
        VALUES ('discovery','discovery-search-item-projection',2,now());
        INSERT INTO event_projection_group_generations
        (target_context_name,projection_name,state,updated_at)
        VALUES ('discovery','discovery-search-item-projection','active',now())`);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO search_source_reader",
  );
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${tables.join(",")},
        event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO search_target_writer;
        GRANT SELECT,UPDATE (projection_name) ON event_projection_group_generations,event_projection_group_revisions TO search_target_writer;
        GRANT SELECT ON discovery_market_listings,discovery_market_accounts TO search_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO search_lease_writer",
  );
  return { source, native, inc, control, otherControl, passwords, roles, nativeSchema };
}
export async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  setupResult: Awaited<ReturnType<typeof setup>>,
  work: (
    probe: (checkpoint: number, processed: number) => Promise<string>,
    recover: (rebuild?: boolean) => Promise<string>,
    retry: (stream: string) => Promise<string>,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "search-runner-"));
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
      async function probe(
        checkpoint: number,
        processed: number,
        recover: false | "recover" | "rebuild" = false,
        retry?: string,
      ) {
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
            aliases: aliasSearchContributionEnabled(),
            checkpoint,
            processed,
            ...(setupResult.nativeSchema === "public" ? { target_schema: "public" } : {}),
            ...(recover ? { recover: true } : {}),
            ...(recover === "rebuild" ? { rebuild: true } : {}),
            ...(retry === undefined ? {} : { retry }),
          }),
        );
        if (!(await done)) throw new Error("search runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        const retried = /^(?:resolved|already-resolved|transient|poison|deferred|cascade|deadline) \d+ \d+$/u;
        if (
          typeof receipt !== "string" ||
          !(
            (retry !== undefined && retried.test(receipt)) ||
            [
              "matched",
              "page refused",
              "cursor refused",
              "generation refused",
              "identity refused",
              "pass refused",
              "handler refused",
              "contended",
              "lease lost",
              "drain unconfirmed",
              "mismatch",
              ...(recover ? ["current", "reset", "replayed", "completed"] : []),
            ].includes(receipt)
          )
        )
          throw new Error("invalid runner receipt");
        return receipt;
      }
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe(0, 0)).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(
        probe,
        (rebuild = false) => probe(0, 0, rebuild ? "rebuild" : "recover"),
        (stream) => probe(0, 0, false, stream),
      );
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function leased<T>(control: PgQueryable, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: "search-incumbent", ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire search lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name='discovery-search-item-projection' AND source_context_name='catalog' AND subscription_version=9`,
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

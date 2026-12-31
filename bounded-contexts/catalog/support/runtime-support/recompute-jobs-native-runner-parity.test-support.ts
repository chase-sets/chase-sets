import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect } from "vitest";
import {
  bootstrapContextDatabase,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  all,
  others,
  schemaPool,
  servicesOf,
} from "../../features/source-observations/api/bulk-review-jobs-native-runner-parity.test-support";
import { module as catalogModule } from "../../index";

const name = "catalog_recompute_jobs_runner_parity";
export const roles = ["recompute_target_writer", "recompute_lease_writer"] as const;
/** Each role's own schema, then the incumbent's. */
const schemas = ["recompute_native", "recompute_control", "recompute_incumbent"] as const;

export function configuration() {
  const url = process.env.CATALOG_RECOMPUTE_JOBS_RUNNER_URL,
    marker = process.env.CATALOG_RECOMPUTE_JOBS_RUNNER_MARKER,
    binary = process.env.CATALOG_RECOMPUTE_JOBS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_RECOMPUTE_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && new RegExp(`^postgresql://${name}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${name}$`, "u").test(url)
      ? URL.parse(url)
      : null;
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
    throw new Error("invalid catalog recompute jobs runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

export async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    const fresh = await db.query(
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [name, "catalog-recompute-jobs-runner-parity:" + marker, roles, major],
    );
    expect(fresh.rows).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      // No statement may read a time in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const native = schemaPool(raw, schemas[0]);
  const control = schemaPool(raw, schemas[1]);
  const inc = schemaPool(raw, schemas[2]);
  // One migration looks for this table's columns in every schema, so the first copy's is out of sight for the second.
  const seen = "catalog_tcgplayer_automation_domain_rate_limits";
  await bootstrapContextDatabase(catalogModule, native);
  await native.query(`ALTER TABLE ${seen} RENAME TO ${seen}_aside`);
  await bootstrapContextDatabase(catalogModule, inc);
  await native.query(`ALTER TABLE ${seen}_aside RENAME TO ${seen}`);
  await control.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON catalog_items,catalog_blueprints,catalog_dimension_options,catalog_product_measure_profiles,
          event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,
          event_projection_blocked_streams,event_projection_group_generations,event_projection_group_revisions,
          event_store_events_global_position_seq TO ${roles[0]};
        GRANT SELECT,INSERT ON event_store_events TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,catalog_product_measure_sweeps TO ${roles[0]};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${roles[0]};
        GRANT SELECT ON catalog_fields,catalog_categories,catalog_reference_records,catalog_display_templates,catalog_item_aliases,
          catalog_reference_record_aliases,catalog_external_product_references,catalog_external_catalog_item_references TO ${roles[0]};
        GRANT SELECT,UPDATE ON catalog_item_display_identity_recompute_work,catalog_item_alias_recompute_work,
          catalog_reference_record_alias_recompute_work TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE ON catalog_item_display_identities,catalog_admin_catalog_item_list_pages,
          catalog_admin_catalog_item_detail_pages TO ${roles[0]};
        GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_item_resolved_aliases,catalog_reference_record_resolved_aliases TO ${roles[0]}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${roles[1]};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${roles[1]}`);
  return { native, control, inc, passwords };
}

/** One running pass of a job. */
export type Pass = Readonly<{ receipt: () => Promise<string>; crash: () => Promise<void> }>;
export type Start = (input: Readonly<{ job: string; owner?: string; interval?: number }>) => Pass;

export async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-recompute-jobs-runner-"));
  try {
    const cert = await createCertificates(dir);
    // The file the managed client trusts under RUNNER_TEMP in CI mode.
    const ca = join(dir, "digitalocean-managed-postgres-ca.pem");
    await copyFile(cert.caA, ca);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: ca,
        }).toString();
        return u.href;
      });
      await work(({ job, owner = "recompute-worker", interval = 1 }): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 90_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => (result += chunk));
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => {});
        proc.stdin.end(JSON.stringify({ job, target, control, marker: config.marker, interval, owner }));
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("recompute jobs runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
            return receipt;
          },
          crash: async () => {
            proc.kill("SIGKILL");
            expect(await done).toBe(false);
          },
        };
      });
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export type Projectors = ReturnType<typeof servicesOf>["projectors"];

/** One of the two copies: its store, its services and the worker's own projection groups. */
export function copyOf(db: PgTransactionalPool) {
  const eventStore = createPostgresEventStore({
    pool: db,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "catalog" }),
  });
  const services = servicesOf(db);
  const groups = (projectors: Projectors = services.projectors) => {
    const entry = {
      contextName: "catalog",
      mountRole: "active" as const,
      module: catalogModule,
      services,
      pool: db,
      projectionHandlerSets: projectors,
    };
    return resolveModuleProjectionGroups([entry], resolveModuleSubscriptions([entry]));
  };
  const group = (projectionName: string, from = groups()) =>
    from.find((candidate) => candidate.projectionName === projectionName)!;
  return {
    db,
    services,
    groups,
    group,
    append: (streamId: string, ...events: readonly (readonly [string, JsonObject])[]) =>
      eventStore.appendToStream({
        streamId,
        expectedVersion: "any",
        context: others,
        events: events.map(([eventType, payload]) => ({ eventType, payload })),
      }),
    sync: async (projections: readonly string[]) => {
      const from = groups();
      for (const projection of projections) await syncProjectionGroup(group(projection, from));
    },
  };
}
export type Copy = ReturnType<typeof copyOf>;

/** Every event of the streams, without the ids and times each copy gives its own. */
export const eventsOf = (db: PgQueryable, prefix: string) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload::text AS payload,
        performed_by_user_id,for_account_id,trace_id,recorded_at>now()-interval '10 minutes' AS recent
      FROM event_store_events WHERE starts_with(stream_id,$1) ORDER BY stream_id COLLATE "C",stream_version`,
    [prefix],
  );

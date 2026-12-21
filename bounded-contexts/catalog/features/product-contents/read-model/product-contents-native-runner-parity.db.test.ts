import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  localProjectionCheckpointKey,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as catalogModule } from "../../../index";

const name = "catalog_product_contents_runner_parity";
const identity = "catalog-product-contents-projection";
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
const resolved = "catalog.product-contents.resolved";
const replaced = "catalog.product-contents.replaced";
const eventTypes = [resolved];
const roles = ["contents_source_reader", "contents_target_writer", "contents_lease_writer"] as const;
const schemas = [
  "contents_events",
  "contents_native",
  "contents_control",
  "contents_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_PRODUCT_CONTENTS_RUNNER_URL,
    marker = process.env.CATALOG_PRODUCT_CONTENTS_RUNNER_MARKER,
    binary = process.env.CATALOG_PRODUCT_CONTENTS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_PRODUCT_CONTENTS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_product_contents_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_product_contents_runner_parity$/u.test(
      url,
    )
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
    throw new Error("invalid catalog product contents runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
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

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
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
          [name, "catalog-product-contents-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [source, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(catalogModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO contents_source_reader",
  );
  // A pass takes the container's advisory lock, reads its stream from the
  // target's own event store (Catalog's single database in production), and
  // deletes and upserts resolved lines; the reset truncates them. The reset
  // clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON catalog_resolved_product_contents TO contents_target_writer;
        GRANT SELECT ON event_store_events TO contents_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO contents_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO contents_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO contents_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO contents_lease_writer",
  );
  // The resolved lines reference Catalog Items, content types and inclusion
  // policies, which other groups and the API write.
  for (const target of [native, inc]) {
    await target.query(
      "INSERT INTO catalog_items (catalog_item_id) VALUES ('ci_1'),('ci_2'),('ci_3'),('ci_4'),('ci_5')",
    );
    await target.query(
      `INSERT INTO catalog_product_content_types (content_type_id, key, display_name) VALUES
        ('ct_pack', 'pack', '{"defaultLocale":"en","values":{"en":"Pack"}}')`,
    );
    await target.query(
      `INSERT INTO catalog_product_content_inclusion_policies (inclusion_policy_id, key, display_name) VALUES
        ('pol_1', 'guaranteed', '{"defaultLocale":"en","values":{"en":"Guaranteed"}}')`,
    );
  }
  return { source, native, control, inc, otherControl, passwords };
}

// The handler reads the container's stream in its own transaction, from
// Catalog's one database. The fixture keeps a read-only source schema for the
// native source role, so it copies every stored fact to both targets' event
// stores after each append.
async function mirror(raw: PgQueryable) {
  for (const target of ["contents_native", "contents_incumbent"]) {
    await raw.query(
      `INSERT INTO ${target}.event_store_streams (stream_id, current_version, updated_at)
       SELECT stream_id, current_version, updated_at FROM contents_events.event_store_streams
       ON CONFLICT (stream_id) DO UPDATE SET current_version = EXCLUDED.current_version, updated_at = EXCLUDED.updated_at`,
    );
    const columns =
      "global_position, event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id, trace_id, span_id, parent_span_id, trace_state";
    await raw.query(
      `INSERT INTO ${target}.event_store_events (${columns})
       SELECT ${columns} FROM contents_events.event_store_events ON CONFLICT (global_position) DO NOTHING`,
    );
  }
}

// The worker builds Catalog's own product contents subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("catalog", target, source, {
    subscriptionName: "catalog." + identity,
    handlerKind: "projection",
    sourceContextName: "catalog",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes,
    streamPrefixes: ["catalog."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("catalog", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Catalog builds its groups from context.json plus code-defined ones.
  const groups = catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "catalog",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...catalogModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the product contents lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='catalog' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// The checkpoint position and recovery marker, without the lease owner and token.
async function progress(db: PgQueryable) {
  const { pos, marker } = (await checkpoint(db)) ?? {};
  return { pos, marker };
}
// Every column, jsonb and numeric as their normalized text and the times as
// text in the session's zone; updated_at by its relation to the row's write.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT line_id,container_catalog_item_id,container_selected_options::text AS container_selected_options,container_product_id,
        contained_catalog_item_id,contained_selected_options::text AS contained_selected_options,contained_product_id,quantity,
        content_type_id,content_type_display_name::text AS content_type_display_name,content_type_discovery_search_weight::text AS weight,
        inclusion_policy_id,inclusion_policy_display_name::text AS inclusion_policy_display_name,provenance::text AS provenance,
        resolution_status,target_lifecycle_status,resolved_fact_hash,resolver_version,resolved_at::text AS resolved_at,updated_at<=now() AS stamped
        FROM catalog_resolved_product_contents ORDER BY line_id`,
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [identity],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "catalog-product-contents-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const probe = async (input: ProbeInput = {}) => {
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
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("catalog product contents runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "replays stored Product Contents facts natively with the incumbent's guard, resolved lines, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog product contents fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_contents_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      // The API appends a replacement and its resolved fact together.
      async function appendTo(streamId: string, events: { type: string; payload: unknown }[]) {
        const facts = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: events.map((e) => ({ eventType: e.type, payload: e.payload as JsonObject })),
        });
        await mirror(pools.admin);
        return Number(facts.at(-1)!.globalPosition);
      }
      const stream = (item: string) => "catalog.product-contents-" + item;
      let resolvedAt = 0;
      const fact = (item: unknown, lines: unknown, extra: Record<string, unknown> = {}) => ({
        containerCatalogItemId: item,
        containerSelectedOptions: null,
        containerProductId: null,
        lines,
        resolvedFactHash: "hash_" + ++resolvedAt,
        resolverVersion: 1,
        resolvedAt: new Date(Date.UTC(2026, 11, 1, 0, 0, resolvedAt)).toISOString(),
        ...extra,
      });
      const line = (id: unknown, container: string, extra: Record<string, unknown> = {}) => ({
        lineId: id,
        containerCatalogItemId: container,
        containerSelectedOptions: null,
        containerProductId: null,
        containedCatalogItemId: "ci_5",
        containedSelectedOptions: null,
        containedProductId: null,
        quantity: 1,
        contentTypeId: "ct_pack",
        contentTypeDisplayName: { defaultLocale: "en", values: { en: "Pack" } },
        contentTypeDiscoverySearchWeight: null,
        inclusionPolicyId: null,
        inclusionPolicyDisplayName: null,
        provenance: {},
        resolutionStatus: "resolved",
        targetLifecycleStatus: "active",
        ...extra,
      });
      const resolve = (streamId: string, payload: ReturnType<typeof fact>) =>
        appendTo(streamId, [
          {
            type: replaced,
            payload: {
              containerCatalogItemId: payload.containerCatalogItemId,
              containerSelectedOptions: payload.containerSelectedOptions,
              lineCount: Array.isArray(payload.lines) ? payload.lines.length : 0,
            },
          },
          { type: resolved, payload },
        ]);
      const ts = (db = inc, c = otherControl, owner = "catalog-contents-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "catalog-contents-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const pair = (dimensionId: string, optionId: string) => ({ dimensionId, optionId });

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // ci_1 with no selection: a full line, and one with no display name
        // (the English fallback), numbers and a falsy policy name. ci_1 with a
        // selection, then the same selection reordered, whose newer fact
        // guards the older one. ci_2 resolved twice, so only the newer writes.
        // A padded container id locks untrimmed and deletes nothing. A fact on
        // ci_4's stream for ci_2 is guarded by ci_2's newer stream version.
        // One fact outside the prefix and one replacement are passed over.
        await resolve(
          stream("ci_1"),
          fact("ci_1", [
            line("l_1a", "ci_1", {
              quantity: 3,
              contentTypeDiscoverySearchWeight: 0.25,
              inclusionPolicyId: "pol_1",
              inclusionPolicyDisplayName: { defaultLocale: "en", values: { en: "Guaranteed" } },
              provenance: { source: "seed", weight: 1.5 },
              containedSelectedOptions: [pair("d1", "o1")],
              containedProductId: "ci_5::d1:o1",
            }),
            line("l_1b", "ci_1", {
              contentTypeDisplayName: undefined,
              quantity: null,
              inclusionPolicyDisplayName: "",
              containedCatalogItemId: null,
              targetLifecycleStatus: null,
            }),
          ]),
        );
        await resolve(
          stream("ci_1"),
          fact("ci_1", [line("l_1c", "ci_1", { containerProductId: "ci_1::d1:o1|d2:o2" })], {
            containerSelectedOptions: [pair("d2", "o2"), pair("d1", "o1")],
            containerProductId: "ci_1::d1:o1|d2:o2",
          }),
        );
        await resolve(
          stream("ci_1"),
          fact("ci_1", [line("l_1d", "ci_1", { containerProductId: "ci_1::d1:o1|d2:o2" })], {
            containerSelectedOptions: [pair(" d1", "o1 "), pair("d2", "o2")],
            containerProductId: "ci_1::d1:o1|d2:o2",
          }),
        );
        await resolve(stream("ci_2"), fact("ci_2", [line("l_2a", "ci_2")]));
        await resolve(stream("ci_2"), fact("ci_2", [line("l_2b", "ci_2", { quantity: 2 })]));
        await resolve(stream("ci_3"), fact(" ci_3 ", [line("l_3a", "ci_3")]));
        await resolve(stream("ci_4"), fact("ci_2", [line("l_4a", "ci_2")]));
        await resolve("catalogs.product-contents-ci_1", fact("ci_1", [line("l_x", "ci_1")]));
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.map((r) => r.line_id)).toEqual(["l_1a", "l_1b", "l_1d", "l_2b", "l_3a"]);
        expect(a.find((r) => r.line_id === "l_1b")).toMatchObject({
          content_type_display_name: '{"values": {"en": "ct_pack"}, "defaultLocale": "en"}',
          inclusion_policy_display_name: null,
          quantity: null,
        });
        expect(a.every((r) => r.stamped)).toBe(true);
        console.info("a: the stream guard, selections, fallbacks and padded ids match");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await resolve(stream("ci_3"), fact("ci_3", [line("l_3b", "ci_3")]));
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "catalog-contents-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-contents-incumbent" });
        await resolve(stream("ci_2"), fact("ci_2", [line("l_2c", "ci_2")]));
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-contents-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay, as
        // the incumbent's own sync does on its target. A tampered line and a
        // deleted one on both targets show the replay ran.
        const kept = await rows(native);
        const tamper = async (db: PgQueryable) => {
          await db.query("UPDATE catalog_resolved_product_contents SET quantity=99 WHERE line_id='l_1a'");
          await db.query("DELETE FROM catalog_resolved_product_contents WHERE line_id='l_2c'");
          expect(await rows(db)).not.toEqual(kept);
        };
        for (const db of [native, inc]) {
          await tamper(db);
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-contents-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await rows(native)).toEqual(kept);
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1");

        // An operator's rebuild truncates and replays even a current group,
        // restoring the tampered native rows.
        await tamper(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await ts();
        await parity();
        expect(await rows(native)).toEqual(kept);
        console.info("g: operator rebuild");

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: lines that are null, an object, hold a null or are a
        // string; a container id that is a number or blank; a selection that
        // is a string or repeats a dimension; a line with no display name and
        // a numeric content type; an unknown content type, an unknown
        // container item and a quantity that is not an integer; a valid fact
        // whose newer resolved fact's selection cannot be normalized; and throws
        // the native runner would otherwise stall before: a numeric container
        // id with a dimension outside printable ASCII, an array product id with
        // lines that are not iterable, and an object line id before a null line.
        // Each quarantines its stream while ci_3 keeps moving: lines that are an
        // empty string delete ci_3's rows, and its next fact restores one.
        const q = (n: number) => "q" + n;
        await resolve(stream(q(1)), fact(q(1), null));
        await resolve(stream(q(2)), fact(q(2), {}));
        await resolve(stream(q(3)), fact(q(3), [null]));
        await resolve(stream(q(4)), fact(q(4), "ab"));
        await resolve(stream(q(5)), fact(7, []));
        await resolve(stream(q(6)), fact("  ", []));
        await resolve(stream(q(7)), fact(q(7), [], { containerSelectedOptions: "x" }));
        await resolve(stream(q(8)), fact(q(8), [], { containerSelectedOptions: [pair("d1", "o1"), pair("d1", "o2")] }));
        await resolve(
          stream(q(9)),
          fact(q(9), [line("l_q9", "ci_3", { contentTypeDisplayName: null, contentTypeId: 7 })]),
        );
        await resolve(stream(q(10)), fact(q(10), [line("l_q10", "ci_3", { contentTypeId: "ct_missing" })]));
        await resolve(stream(q(11)), fact(q(11), [line("l_q11", "ci_missing")]));
        await resolve(stream(q(12)), fact(q(12), [line("l_q12", "ci_3", { quantity: "many" })]));
        await resolve(stream(q(13)), fact(q(13), [line("l_q13", "ci_3")]));
        await resolve(stream(q(13)), fact(q(13), [], { containerSelectedOptions: "x" }));
        await resolve(stream(q(14)), fact(7, [], { containerSelectedOptions: [pair("caf\u00e9", "o1")] }));
        await resolve(stream(q(15)), fact(q(15), {}, { containerProductId: ["p"] }));
        await resolve(stream(q(16)), fact(q(16), [line({ x: 1 }, "ci_3"), null]));
        await resolve(stream("ci_3"), fact("ci_3", ""));
        note("d", await probe());
        await ts();
        await parity();
        // Lines that are an empty string delete ci_3's rows and write none.
        expect((await rows(native)).filter((r) => r.container_catalog_item_id === "ci_3")).toEqual([]);
        await resolve(stream("ci_3"), fact("ci_3", [line("l_3c", "ci_3", { quantity: 4 })]));
        note("d-republished", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream(q(1)) }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "catalog-contents-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream(q(1)), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array product id (a PostgreSQL array literal), an object line id
        // (its JSON.stringify text) and a dimension outside printable ASCII:
        // the incumbent applies each; the native runner stalls the group
        // without writing, and the incumbent applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, append, check] of [
          [
            "c",
            () => resolve(stream("k_c"), fact("k_c", [], { containerProductId: ["p"] })),
            // The literal matches no product, so the rows stay as they were.
            async (db: PgQueryable, before: Awaited<ReturnType<typeof rows>>) => expect(await rows(db)).toEqual(before),
          ],
          [
            "o",
            () => resolve(stream("k_o"), fact("k_o", [line({ x: 1 }, "ci_4")])),
            async (db: PgQueryable, _before: Awaited<ReturnType<typeof rows>>) =>
              expect((await rows(db)).filter((r) => r.container_catalog_item_id === "ci_4")).toMatchObject([
                { line_id: '{"x":1}' },
              ]),
          ],
          [
            "s",
            () =>
              resolve(
                stream("k_s"),
                fact("k_s", [line("l_s", "ci_4")], { containerSelectedOptions: [pair("caf\u00e9", "o1")] }),
              ),
            async (db: PgQueryable, _before: Awaited<ReturnType<typeof rows>>) =>
              expect((await rows(db)).map((r) => r.line_id)).toContain("l_s"),
          ],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const rowsBefore = await rows(native);
          const at = await append();
          stalledAt[label] = at;
          note(label + "-native", await probe());
          // Its replacement, one position earlier, is not subscribed: the
          // checkpoint stays on the last applied resolved fact.
          expect((await checkpoint(native)).pos).toBe(String(at - 2));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the rows unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "catalog-contents-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          await check(native, rowsBefore);
        }
        console.info("c, o, s: array, object and collation stalls; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. The native replay
        // stops at the first stalled fact.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "catalog-contents-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect((await checkpoint(native)).pos).toBe(String(stalledAt.c! - 2));
        expect((await ledger(native)).filter((row) => row.global_position === String(stalledAt.c))).toMatchObject([
          { status: "transient" },
        ]);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // Rows are not compared here: the native replay stops before the
        // stalled fact while the incumbent's replay re-applies the later
        // facts, so the rows those touch legitimately differ. Both block the
        // same streams again, all before the stall.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(
          (await quarantineDetail(native)).blocked.every((b) => Number(b.first_blocked_global_position) < stalledAt.c!),
        ).toBe(true);
        console.info("e: replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  // Seven resolved facts under the prefix; one outside it and every
  // replacement are passed over.
  "a=applied 16 7",
  "b-incumbent=1",
  "b-native=applied 20 1",
  // A lost marker truncates and replays, settling revision 1.
  "f-steps=reset,completed",
  "f-incumbent=completed",
  "f-generation={\"state\":\"active\",\"rebuilding\":false,\"projection_revision\":1}",
  "f-current=current",
  "f-after=applied 20 0",
  "g-steps=reset,completed",
  "g-after=applied 20 0",
  // Twelve throws, the newer fact's selection throw, three rejections and
  // ci_3's emptying; the newer q13 fact is deferred behind its stream.
  "d=applied 56 18",
  "d-republished=applied 58 1",
  "d-blocked=[[\"catalog.product-contents-q1\",0],[\"catalog.product-contents-q10\",0],[\"catalog.product-contents-q11\",0],[\"catalog.product-contents-q12\",0],[\"catalog.product-contents-q13\",1],[\"catalog.product-contents-q14\",0],[\"catalog.product-contents-q15\",0],[\"catalog.product-contents-q16\",0],[\"catalog.product-contents-q2\",0],[\"catalog.product-contents-q3\",0],[\"catalog.product-contents-q4\",0],[\"catalog.product-contents-q5\",0],[\"catalog.product-contents-q6\",0],[\"catalog.product-contents-q7\",0],[\"catalog.product-contents-q8\",0],[\"catalog.product-contents-q9\",0]]",
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  // Each stall is a refused page on the native side.
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 60 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 62 0",
  "s-native=page refused",
  "s-incumbent=1",
  "s-resume=applied 64 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'catalog.catalog-product-contents-projection' cannot complete rebuild with blocked streams.",
];

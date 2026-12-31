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

const name = "catalog_admin_category_runner_parity";
const identity = "catalog-admin-category-projection";
const adminIdentity = identity;
const key = identity + ":catalog:v1";
const leaseName = "projection-group:catalog." + identity;
// The projection every handler here waits on, run by its incumbent on each target.
const sourceIdentity = "catalog-category-projection";
const sourceLease = "projection-group:catalog." + sourceIdentity;
const eventTypes = [
  "catalog.category.archived",
  "catalog.category.created",
  "catalog.category.deprecated",
  "catalog.category.published",
  "catalog.category.revised",
];
const roles = ["admin_category_source_reader", "admin_category_target_writer", "admin_category_lease_writer"] as const;
const schemas = [
  "admin_category_events",
  "admin_category_native",
  "admin_category_control",
  "admin_category_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CATALOG_ADMIN_CATEGORY_RUNNER_URL,
    marker = process.env.CATALOG_ADMIN_CATEGORY_RUNNER_MARKER,
    binary = process.env.CATALOG_ADMIN_CATEGORY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CATALOG_ADMIN_CATEGORY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/catalog_admin_category_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/catalog_admin_category_runner_parity$/u.test(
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
    throw new Error("invalid catalog admin category runner fixture");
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
          [name, "catalog-admin-category-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO admin_category_source_reader",
  );
  // A pass reads categories, refreshes and deletes page rows and writes the
  // realtime outbox; recovery truncates nothing. The gate reads the category
  // projection's checkpoint, marker, ledger and blocked streams, which the
  // writer can read already. The reset clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT ON catalog_categories TO admin_category_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON catalog_admin_category_list_pages,catalog_admin_category_detail_pages TO admin_category_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO admin_category_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO admin_category_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO admin_category_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO admin_category_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO admin_category_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO admin_category_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO admin_category_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each Catalog subscription from its handler set: the admin
// pages' gated and wrapped one, and the category projection's that it waits
// on. The runner reads its source from a separate schema here so the native
// side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, identity = adminIdentity) {
  const services = catalogModule.createServices(createProjectionAwarePool(target), {});
  const sets = catalogModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("catalog", target, source, {
    subscriptionName: "catalog." + identity,
    handlerKind: "projection",
    sourceContextName: "catalog",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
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
  expect(runner.checkpointKey).toBe(identity + ":catalog:v1");
  // Catalog declares no group for this projection, so the runtime gives it a
  // local one: revision 1, no owned tables and no reset strategy.
  expect(catalogModule.buildProjectionGroups().filter((g) => g.projectionName === identity)).toEqual([]);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "catalog",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...catalogModule, eventSubscriptions: [], buildProjectionGroups: () => [] },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: undefined, projectionRevision: 1, ownedTables: [] });
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  lease = leaseName,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: lease, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the lease " + lease);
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
// Both page tables. Timestamps as the server renders them; jsonb as its
// normalized text.
async function rows(db: PgQueryable) {
  const page = async (table: string) =>
    (
      await db.query(
        `SELECT category_id,key,name_i18n::text AS name_i18n,name,description_i18n::text AS description_i18n,description,status,parent_category_id,parent_category::text AS parent_category,display_order,marketplace_facts::text AS marketplace_facts,updated_at::text AS updated_at FROM ${table} ORDER BY category_id`,
      )
    ).rows;
  return {
    list: await page("catalog_admin_category_list_pages"),
    detail: await page("catalog_admin_category_detail_pages"),
  };
}
// Outbox rows by their identity, not their sequence-assigned id. The payload
// text is compared as jsonb text (exact digits, normalized key order) and by
// its byte count: key order may differ.
async function outbox(db: PgQueryable) {
  return (
    await db.query(
      `SELECT o.source_global_position::text AS position,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb AS payload,o.payload_json::jsonb::text AS payload_text,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json) AS stored_bytes,o.recorded_at::text AS recorded_at,o.expires_at::text AS expires_at,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows
        FROM realtime_projection_outbox o ORDER BY o.source_global_position,o.patch_key`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT h.topic,o.source_global_position::text AS position,o.patch_key,h.updated_at::text AS updated_at
        FROM realtime_projection_topic_heads h JOIN realtime_projection_outbox o ON o.outbox_id=h.outbox_id ORDER BY h.topic`,
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications WHERE projection_key=$1 ORDER BY global_position",
      [key],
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
  const dir = await mkdtemp(join(tmpdir(), "catalog-admin-category-runner-"));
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
        if (!(await done)) throw new Error("catalog admin category runner exited without receipt");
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
  "refreshes admin category pages natively after the category projection, with the incumbent's rows, patches, ledger, replay and handback",
  async () => {
    if (!config) throw new Error("missing catalog admin category fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_admin_category_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (id: string) => "catalog.category-" + id;
      const facts = (id: string, payload: Record<string, unknown>) =>
        ({
          categoryId: id,
          key: "key_" + id,
          name: "Name " + id,
          description: "About " + id,
          parentCategoryId: null,
          displayOrder: 0,
          ...payload,
        }) as JsonObject;
      const create = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.category.created", facts(id, payload));
      const revise = (id: string, payload: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "catalog.category.revised", facts(id, payload));
      const status = (id: string, change: "published" | "deprecated" | "archived", streamId = stream(id)) =>
        appendTo(streamId, "catalog.category." + change, { categoryId: id });
      // The admin incumbent on a target, under its own lease.
      const ts = (db = inc, c = otherControl, owner = "catalog-admin-category-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      // The same, answering a dependency wait's message instead of throwing it.
      // The incumbent's dependency wait names the event, so only its kind is kept.
      const tsWait = (db = inc, c = otherControl) =>
        ts(db, c).then(
          (r) => "processed " + r.processed,
          (error: unknown) =>
            error instanceof Error && error.message.startsWith("catalog-category-projection has not applied ")
              ? "dependency wait"
              : error instanceof Error
                ? error.message
                : "rejected",
        );
      // The category projection's incumbent, which writes what the pages read.
      const src = (db: PgTransactionalPool, c: PgQueryable) =>
        leased(
          c,
          "catalog-category-incumbent",
          (ctx) => incumbent(db, source, sourceIdentity).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          sourceLease,
        );
      const sources = async () => {
        await src(inc, otherControl);
        await src(native, control);
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const) {
        await leased(c, "catalog-admin-category-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
        await leased(
          c,
          "catalog-category-setup",
          (ctx) => rebuildProjectionGroup(incumbent(db, source, sourceIdentity).group, ctx),
          sourceLease,
        );
      }
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A parent and a localized child, a revision of the parent (which
        // refreshes the child's parent name), its lifecycle, a category whose
        // parent has no row, a created fact on another Catalog stream family,
        // a revision and a status change of categories never created, a fact
        // outside the prefix and another type.
        await create("c_a");
        await create("c_b", {
          name: { defaultLocale: "en", values: { en: " Set ", "fr-ca": "Série" } },
          description: null,
          parentCategoryId: "c_a",
          displayOrder: 2,
        });
        await create("c_d", { parentCategoryId: "c_b" });
        await revise("c_a", { name: "Renamed", displayOrder: 5 });
        await status("c_a", "published");
        await create("c_c", { key: 7, parentCategoryId: 9, displayOrder: "3" });
        await create("c_f", {}, "catalog.elsewhere-c_f");
        await revise("c_missing");
        await status("c_none", "archived");
        await create("c_z", {}, "catalogs.category-c_z");
        await appendTo(stream("c_a"), "catalog.category.viewed", { categoryId: "c_a" });
        await sources();
        // A category time with microseconds: node-postgres reads it as a
        // JavaScript Date, so the incumbent writes whole milliseconds.
        for (const db of [native, inc])
          await db.query(
            "UPDATE catalog_categories SET updated_at = updated_at + interval '0.000789 seconds' WHERE category_id = 'c_d'",
          );
        note("a", await probe());
        note("a-incumbent", await tsWait());
        await parity();
        const { list, detail } = await rows(native);
        expect(detail).toEqual(list);
        expect(list.map((r) => [r.category_id, r.name, r.status, r.parent_category, r.display_order])).toEqual([
          ["c_a", "Renamed", "active", null, 5],
          ["c_b", "Set", "draft", '{"name": "Renamed", "categoryId": "c_a"}', 2],
          ["c_c", "Name c_c", "draft", null, 3],
          ["c_d", "Name c_d", "draft", '{"name": "Set", "categoryId": "c_b"}', 0],
          ["c_f", "Name c_f", "draft", null, 0],
        ]);
        expect(
          (
            await native.query(
              `SELECT extract(microseconds FROM c.updated_at)::bigint % 1000 AS sub, p.updated_at = date_trunc('milliseconds', c.updated_at) AS whole
              FROM catalog_categories c JOIN catalog_admin_category_list_pages p USING (category_id) WHERE category_id = 'c_d'`,
            )
          ).rows,
        ).toEqual([{ sub: "789", whole: true }]);
        // One invalidation per handled fact, on the one admin topic.
        expect(new Set((await outbox(native)).map((o) => o.patch_key))).toEqual(
          new Set([
            ...["c_a", "c_b", "c_d", "c_c", "c_missing", "c_none"].map((id) => "categories:" + stream(id)),
            "categories:catalog.elsewhere-c_f",
          ]),
        );
        console.info("a: parents, children, lifecycle, unknown categories and filters, with their invalidations");

        // A fact the category projection has not applied yet: both groups
        // wait on it as transient and apply it once that projection has.
        await revise("c_b", { name: "Child", parentCategoryId: "c_a", displayOrder: 2 });
        note("w-native", await probe());
        note("w-incumbent", await tsWait());
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect((await ledger(native)).at(-1)).toMatchObject({ status: "transient" });
        expect(await rows(native)).toEqual(await rows(inc));
        await sources();
        note("w-resume", await probe());
        note("w-resume-incumbent", await tsWait());
        await parity();
        expect((await rows(native)).list.find((r) => r.category_id === "c_d")?.parent_category).toBe(
          '{"name": "Child", "categoryId": "c_b"}',
        );
        console.info("w: both wait for the category projection, then refresh");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await status("c_b", "published");
        await sources();
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-admin-category-incumbent" });
        await status("c_b", "deprecated");
        await sources();
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "catalog-admin-category-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // What is said of a category for marketplaces: named and then left alone,
        // cleared, and in shapes no command writes. The replays below go over them.
        const game = { ebay: { gameName: "Flesh and Blood" } };
        await create("m_named", { marketplaceFacts: game });
        await revise("m_named", { displayOrder: 4 });
        await create("m_cleared", { marketplaceFacts: game });
        await revise("m_cleared", { marketplaceFacts: {} });
        await create("m_none");
        await create("m_odd", { marketplaceFacts: ["x", { a: null }] });
        await create("m_null", { marketplaceFacts: game });
        await revise("m_null", { marketplaceFacts: null });
        await sources();
        note("m", await probe());
        await ts();
        await parity();
        expect(
          (await rows(native)).detail
            .filter((r) => String(r.category_id).startsWith("m_"))
            .map((r) => [r.category_id, r.marketplace_facts]),
        ).toEqual([
          ["m_cleared", "{}"],
          ["m_named", '{"ebay": {"gameName": "Flesh and Blood"}}'],
          ["m_none", "{}"],
          ["m_null", "{}"],
          ["m_odd", '["x", {"a": null}]'],
        ]);
        console.info("m: the pages show the category's marketplace facts");

        // A lost recovery marker makes the native step replay every fact over
        // the kept rows (the group owns no tables), which restores a page row
        // changed out of band from its category, as the incumbent's sync does.
        const kept = await rows(native);
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query("UPDATE catalog_admin_category_list_pages SET name = 'tampered' WHERE category_id = 'c_b'");
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "catalog-admin-category-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        expect((await rows(native)).list).toEqual(kept.list);
        expect((await rows(native)).detail).toEqual(kept.detail);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await progress(native)).toEqual(await progress(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 and restores the pages");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A created array id (a PostgreSQL array literal) and object id (its
        // JSON.stringify text): the category projection writes each, the
        // admin incumbent refreshes its pages; the native runner stalls the
        // group without writing, and the incumbent applies each on handback.
        const stalledAt: Record<string, number> = {};
        for (const [label, id, stored] of [
          ["c", ["c_k"], '{"c_k"}'],
          ["o", { c: "k" }, '{"c":"k"}'],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const pagesBefore = await rows(native);
          const at = await appendTo(
            "catalog.category-k_" + label,
            "catalog.category.created",
            facts("x", { categoryId: id }),
          );
          stalledAt[label] = at;
          await sources();
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          expect(await rows(native)).toEqual(pagesBefore);
          note(label + "-incumbent", String((await ts(native, control)).processed));
          note(label + "-resume", await probe());
          await ts();
          expect((await rows(native)).list.map((r) => r.category_id)).toContain(stored);
        }
        console.info("c, o: array and object ids stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with the stalled facts in the history: the
        // native replay stops at the first one; the incumbent completes its
        // own and, handed the native target, completes that too.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        expect(await generation(native)).toEqual({ state: "rebuilding", rebuilding: true, projection_revision: 1 });
        expect((await checkpoint(native)).pos).toBe(String(stalledAt.c! - 1));
        for (const [db, c] of [
          [inc, otherControl],
          [native, control],
        ] as const)
          note(
            "e-incumbent",
            await leased(c, "catalog-admin-category-incumbent", (ctx) =>
              syncProjectionGroup(incumbent(db, source).group, ctx),
            ).then(
              () => "completed",
              (error: unknown) => (error instanceof Error ? error.message : "rejected"),
            ),
          );
        await parity();
        console.info("e: a replay over stalled facts stops natively and completes on handback");

        // A revision under another stream family: the category projection
        // quarantines it, so its checkpoint never covers the fact and both
        // admin groups hold on it until an operator resolves that stream.
        await revise("q", {}, "catalog.categoryx-q");
        await sources();
        note("z-native", await probe());
        note("z-incumbent", await tsWait());
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect((await quarantineDetail(native)).blocked).toEqual([]);
        console.info("z: a fact the category projection quarantined holds both groups");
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
  // The stream and type filters pass over two facts.
  "a=applied 11 9",
  "a-incumbent=processed 9",
  // The dependency wait: the native pass stops on it as transient, the
  // incumbent throws it; both resume once the category projection applies it.
  "w-native=page refused",
  "w-incumbent=dependency wait",
  "w-resume=applied 12 1",
  "w-resume-incumbent=processed 1",
  "b-incumbent=1",
  "b-native=applied 14 1",
  "m=applied 22 8",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 22 0",
  "g-steps=reset,completed",
  "g-after=applied 22 0",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 23 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 24 0",
  "e-steps=reset,recovery database error",
  "e-incumbent=completed",
  "e-incumbent=completed",
  "z-native=page refused",
  "z-incumbent=dependency wait",
];

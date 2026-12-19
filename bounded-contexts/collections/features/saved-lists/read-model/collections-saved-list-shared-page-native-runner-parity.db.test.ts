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
import { module as collectionsModule } from "../../../index";

const name = "collections_shared_page_runner_parity";
const identity = "collections.saved-list-shared-page-projection";
const key = identity + ":collections:v1";
const leaseName = "projection-group:collections." + identity;
// The handler set's sorted names, which the worker graph lists.
const eventTypes = [
  "collections.saved-list-sharing.configured",
  "collections.saved-list-sharing.disclosure-changed",
  "collections.saved-list-sharing.unlisted-access-revoked",
  "collections.saved-list-sharing.unlisted-access-rotated",
  "collections.saved-list.archived",
  "collections.saved-list.cover-changed",
  "collections.saved-list.created",
  "collections.saved-list.details-changed",
  "collections.saved-list.line-added",
  "collections.saved-list.line-changed",
  "collections.saved-list.line-removed",
  "collections.saved-list.line-reordered",
  "collections.saved-list.visibility-changed",
];
const tables = [
  "collections_saved_list_shared_pages",
  "collections_saved_list_shared_lines",
  "collections_saved_list_access_policies",
] as const;
const roles = [
  "collections_shared_page_source_reader",
  "collections_shared_page_target_writer",
  "collections_shared_page_lease_writer",
] as const;
const schemas = [
  "collections_shared_page_events",
  "collections_shared_page_native",
  "collections_shared_page_control",
  "collections_shared_page_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.COLLECTIONS_SAVED_LIST_SHARED_PAGE_RUNNER_URL,
    marker = process.env.COLLECTIONS_SAVED_LIST_SHARED_PAGE_RUNNER_MARKER,
    binary = process.env.COLLECTIONS_SAVED_LIST_SHARED_PAGE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.COLLECTIONS_SAVED_LIST_SHARED_PAGE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/collections_shared_page_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/collections_shared_page_runner_parity$/u.test(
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
    throw new Error("invalid collections saved list shared page runner fixture");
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
          [name, "collections-shared-page-runner-parity:" + marker, roles, major],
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
  // Collections' full schema: the shared page tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(collectionsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO collections_shared_page_source_reader",
  );
  // A pass upserts, updates and deletes the group's rows; its reset
  // truncates the three tables and clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON ${tables.join(",")} TO collections_shared_page_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO collections_shared_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO collections_shared_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO collections_shared_page_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO collections_shared_page_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds a local subscription from Collections' projection
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = collectionsModule.createServices(createProjectionAwarePool(target), {});
  const sets = collectionsModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  // No manifest subscription names the group.
  expect(collectionsModule.eventSubscriptions?.filter((s) => s.projectionName === identity) ?? []).toEqual([]);
  const runner = createSubscriptionRunner("collections", target, source, {
    subscriptionName: "collections." + identity,
    handlerKind: "projection",
    sourceContextName: "collections",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["collections."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("collections", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (collectionsModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "collections",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...collectionsModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the collections saved list shared page lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='collections' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every column of the three tables, jsonb as text and times as the server renders them.
async function rows(db: PgQueryable) {
  return {
    pages: (
      await db.query(
        "SELECT list_id,title,description,visibility,lifecycle,cover_line_id,ordered_line_ids::text AS ordered_line_ids,line_count,show_tracked_quantities,show_current_estimated_value,source_changed_at::text AS source_changed_at,source_version,policy_version,policy_changed_at::text AS policy_changed_at FROM collections_saved_list_shared_pages ORDER BY list_id",
      )
    ).rows,
    lines: (
      await db.query(
        "SELECT list_id,line_id,product::text AS product,tracked_quantity FROM collections_saved_list_shared_lines ORDER BY list_id,line_id",
      )
    ).rows,
    policies: (
      await db.query(
        "SELECT list_id,owner_account_id,unlisted_verifier,unlisted_generation,policy_version,changed_at::text AS changed_at FROM collections_saved_list_access_policies ORDER BY list_id",
      )
    ).rows,
  };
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
  const dir = await mkdtemp(join(tmpdir(), "collections-shared-page-runner-"));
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
        if (!(await done)) throw new Error("collections saved list shared page runner exited without receipt");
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
  "replays stored Saved List and sharing facts into Collections' shared pages natively with the incumbent's rows, ledger, quarantine, truncating replay and handback",
  async () => {
    if (!config) throw new Error("missing collections saved list shared page fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_collections_shared_page_fixture",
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
      const list = (id: string) => "collections.saved-list-" + id;
      const sharing = (id: string) => "collections.saved-list-sharing-" + id;
      const at = (minute: number) => `2026-12-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
      const fact = (kind: string, id: string, data: Record<string, unknown>, streamId = list(id)) =>
        appendTo(streamId, "collections.saved-list." + kind, { listId: id, ...data } as JsonObject);
      const share = (kind: string, id: string, data: Record<string, unknown>) =>
        appendTo(sharing(id), "collections.saved-list-sharing." + kind, { listId: id, ...data } as JsonObject);
      const created = (id: string, data: Record<string, unknown> = {}) =>
        fact("created", id, {
          ownerAccountId: "acc_1",
          title: "List " + id,
          description: null,
          createdAt: at(1),
          ...data,
        });
      const card = { productId: "prd_1", name: "Card", price: { amount: 1.5, currency: "USD" } };
      const added = (id: string, lineId: unknown, trackedQuantity: unknown, minute = 2, extra = {}) =>
        fact("line-added", id, { lineId, product: card, trackedQuantity, addedAt: at(minute), ...extra });
      const shown = { showTrackedQuantities: true, showCurrentEstimatedValue: false };
      const ts = (db = inc, c = otherControl, owner = "collections-shared-page-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "collections-shared-page-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const page = async (db: PgQueryable, id: string) => (await rows(db)).pages.find((p) => p.list_id === id);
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
        // list_a gains lines (one added twice, its product with a nested
        // object, a non-ASCII member and a trailing-zero number), changes
        // one, sets and loses its cover line, removes a line it does not
        // hold, is reordered to the front, behind another line, with no
        // after line and for an unknown line, is renamed, made unlisted and
        // shared, has its disclosure changed and its unlisted access rotated
        // and revoked. list_b has a number title and is archived. list_c has
        // a number line id and a text quantity and is created again, which
        // keeps its lines. Facts on a missing list update nothing. Another
        // type and another context's stream pass by.
        await created("list_a", { createdAt: "2026-12-01T01:00:00+02:00" });
        await added("list_a", "ln_1", 3, 2, { product: { b: 1.1, a: "\u00e9", nested: { z: [1, "x"] } } });
        await added("list_a", "ln_2", 2);
        await added("list_a", "ln_3", 1);
        await added("list_a", "ln_4", 4);
        await added("list_a", "ln_1", 5, 3);
        await fact("line-changed", "list_a", { lineId: "ln_2", trackedQuantity: 6, changedAt: at(4) });
        await fact("cover-changed", "list_a", { lineId: "ln_3", changedAt: at(5) });
        await fact("line-removed", "list_a", { lineId: "ln_3", changedAt: at(6) });
        await fact("line-removed", "list_a", { lineId: "ln_9", changedAt: at(7) });
        await fact("line-reordered", "list_a", { lineId: "ln_4", afterLineId: null, changedAt: at(8) });
        await fact("line-reordered", "list_a", { lineId: "ln_1", afterLineId: "ln_2", changedAt: at(9) });
        await fact("line-reordered", "list_a", { lineId: "ln_2", changedAt: at(10) });
        await fact("line-reordered", "list_a", { lineId: "ln_8", afterLineId: null, changedAt: at(11) });
        await fact("details-changed", "list_a", { title: "Binder  \u00e9", description: "Trades", changedAt: at(12) });
        await fact("visibility-changed", "list_a", { visibility: "unlisted", changedAt: at(13) });
        await share("configured", "list_a", { ownerAccountId: "acc_1", disclosure: shown, configuredAt: at(14) });
        await share("disclosure-changed", "list_a", {
          disclosure: { showTrackedQuantities: false, showCurrentEstimatedValue: true },
          changedAt: at(15),
        });
        await share("unlisted-access-rotated", "list_a", {
          keyId: "k1",
          verifier: "v1",
          generation: 1,
          rotatedAt: at(16),
        });
        await share("unlisted-access-revoked", "list_a", { generation: 2, revokedAt: at(17) });
        await created("list_b", { title: 42, description: "x" });
        await fact("archived", "list_b", { archivedAt: at(9) });
        await created("list_c");
        await added("list_c", 7, "4");
        await created("list_c", { title: "Again", createdAt: at(10) });
        await fact("line-reordered", "missing", { lineId: "ln_1", afterLineId: null, changedAt: at(8) });
        await fact("cover-changed", "missing", { lineId: null, changedAt: at(8) });
        await appendTo(list("list_a"), "collections.saved-list.shared", { listId: "list_a" });
        await appendTo("other.saved-list-x", "collections.saved-list.created", {
          listId: "list_x",
          ownerAccountId: "acc_1",
          title: "X",
          createdAt: at(1),
        });
        note("a", await probe());
        await ts();
        await parity();
        expect(await page(native, "list_a")).toMatchObject({
          title: "Binder  \u00e9",
          visibility: "unlisted",
          cover_line_id: null,
          ordered_line_ids: '["ln_4", "ln_2", "ln_1"]',
          line_count: 3,
          show_tracked_quantities: false,
          show_current_estimated_value: true,
          policy_version: 4,
        });
        expect(await page(native, "list_c")).toMatchObject({
          title: "Again",
          ordered_line_ids: '["7"]',
          line_count: 1,
        });
        expect((await rows(native)).policies.find((p) => p.list_id === "list_a")).toMatchObject({
          unlisted_verifier: null,
          unlisted_generation: 2,
          policy_version: 4,
        });
        console.info("a: lines, cover, removals, reorders, details, sharing, recreation, missing lists and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await added("list_a", "ln_5", 1, 18);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "collections-shared-page-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "collections-shared-page-incumbent" });
        await fact("line-removed", "list_a", { lineId: "ln_5", changedAt: at(19) });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "collections-shared-page-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate the three
        // tables and replay to the incumbent's rows, then settle revision 1,
        // as the incumbent's own sync does on its target. A stray list on each
        // side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO collections_saved_list_shared_pages (list_id,title,visibility,lifecycle,source_changed_at,source_version) VALUES ('list_stray','Stray','private','active','2026-12-01T00:00:00Z',1)",
          );
          await db.query(
            "INSERT INTO collections_saved_list_shared_lines (list_id,line_id,product,tracked_quantity) VALUES ('list_stray','ln_stray','{}',1)",
          );
          await db.query(
            "INSERT INTO collections_saved_list_access_policies (list_id,owner_account_id) VALUES ('list_stray','acc_stray')",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "collections-shared-page-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const replayed = await rows(native);
        for (const table of [replayed.pages, replayed.lines, replayed.policies])
          expect(table.map((r) => r.list_id)).not.toContain("list_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate, and the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE collections_shared_page_dependent (list_id text REFERENCES collections_saved_list_shared_pages (list_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE collections_shared_page_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: a creation without a title (deferring a later valid
        // creation), a line without a product, with a zero quantity or with a
        // product that is not an object, a sharing configuration without a
        // disclosure (it throws after its policy write) and a disclosure
        // change with a null one, a configuration for a missing page, an
        // unknown visibility, a text quantity change and a line on a missing
        // list. Each quarantines its stream while list_a keeps moving.
        await created("q1", { title: null });
        await created("q1");
        await created("q2");
        await added("q2", "ln_1", 1, 2, { product: undefined });
        await created("q3");
        await added("q3", "ln_1", 0);
        await created("q4");
        await added("q4", "ln_1", 1, 2, { product: "card" });
        await created("q5");
        await share("configured", "q5", { ownerAccountId: "acc_1", configuredAt: at(3) });
        await created("q6");
        await share("configured", "q6", { ownerAccountId: "acc_1", disclosure: shown, configuredAt: at(3) });
        await share("disclosure-changed", "q6", { disclosure: null, changedAt: at(4) });
        await share("configured", "q7", { ownerAccountId: "acc_1", disclosure: shown, configuredAt: at(3) });
        await created("q8");
        await fact("visibility-changed", "q8", { visibility: "secret", changedAt: at(3) });
        await created("q9");
        await added("q9", "ln_1", 1);
        await fact("line-changed", "q9", { lineId: "ln_1", trackedQuantity: "many", changedAt: at(4) });
        await added("q10", "ln_1", 1);
        await added("list_a", "ln_6", 2, 20);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: list("q2") }));
        note("d-retry-none", await probe({ retry: list("none_blocked") }));
        const retriedOnIncumbent = await leased(otherControl, "collections-shared-page-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(list("q2"), ctx),
        );
        note("d-retry-incumbent", String(retriedOnIncumbent.state));
        await parity();
        console.info("d: the handler's throws and PostgreSQL's rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal) and an object member
        // (its JSON.stringify text) bound directly: the incumbent writes each as
        // text; the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        for (const [label, id, extra, stored] of [
          ["c", "list_arr", { title: ["x"] }, { title: '{"x"}' }],
          ["o", "list_obj", { description: { en: "x" } }, { description: '{"en":"x"}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const position = await created(id, extra);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the list unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await page(native, id)).toBeUndefined();
          note(
            label + "-incumbent",
            String((await ts(native, control, "collections-shared-page-incumbent")).processed),
          );
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect(await page(native, id)).toMatchObject(stored);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "collections-shared-page-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const stalledIds: unknown[] = ["list_arr", "list_obj"];
        const without = (all: Awaited<ReturnType<typeof rows>>) => ({
          pages: all.pages.filter((r) => !stalledIds.includes(r.list_id)),
          lines: all.lines.filter((r) => !stalledIds.includes(r.list_id)),
          policies: all.policies.filter((r) => !stalledIds.includes(r.list_id)),
        });
        expect(await rows(native)).toEqual(without(await rows(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type and stream filters pass over two facts.
        "a=applied 29 27",
        "b-incumbent=1",
        "b-native=applied 31 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 31 0",
        "g-steps=reset,completed",
        "g-after=applied 31 0",
        "h-rebuild=recovery stalled",
        // Eight rejections and two throws, the creation q1 defers, the other
        // lists' facts and list_a's line.
        "d=applied 52 21",
        'd-blocked=[["collections.saved-list-q1",1],["collections.saved-list-q10",0],["collections.saved-list-q2",0],["collections.saved-list-q3",0],["collections.saved-list-q4",0],["collections.saved-list-q8",0],["collections.saved-list-q9",0],["collections.saved-list-sharing-q5",0],["collections.saved-list-sharing-q6",0],["collections.saved-list-sharing-q7",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 53 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 54 0",
        // The replay stops at the first stalled fact; the incumbent's at the blocked streams.
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'collections.collections.saved-list-shared-page-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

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

const name = "collections_saved_list_runner_parity";
const identity = "collections-saved-list-projection";
const key = identity + ":collections:v1";
const leaseName = "projection-group:collections." + identity;
// The manifest subscription's order.
const eventTypes = [
  "collections.saved-list.created",
  "collections.saved-list.details-changed",
  "collections.saved-list.archived",
  "collections.saved-list.visibility-changed",
  "collections.saved-list.cover-changed",
  "collections.saved-list.line-added",
  "collections.saved-list.line-changed",
  "collections.saved-list.line-removed",
  "collections.saved-list.line-reordered",
];
const tables = ["collections_saved_list_summaries", "collections_saved_list_lines"] as const;
const roles = [
  "collections_saved_list_source_reader",
  "collections_saved_list_target_writer",
  "collections_saved_list_lease_writer",
] as const;
const schemas = [
  "collections_saved_list_events",
  "collections_saved_list_native",
  "collections_saved_list_control",
  "collections_saved_list_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.COLLECTIONS_SAVED_LIST_RUNNER_URL,
    marker = process.env.COLLECTIONS_SAVED_LIST_RUNNER_MARKER,
    binary = process.env.COLLECTIONS_SAVED_LIST_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.COLLECTIONS_SAVED_LIST_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/collections_saved_list_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/collections_saved_list_runner_parity$/u.test(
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
    throw new Error("invalid collections saved list runner fixture");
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
          [name, "collections-saved-list-runner-parity:" + marker, roles, major],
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
  // Collections' full schema: the summary and line tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(collectionsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO collections_saved_list_source_reader",
  );
  // A pass upserts, updates and deletes the group's rows; its reset
  // truncates the two tables and clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON ${tables.join(",")} TO collections_saved_list_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO collections_saved_list_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO collections_saved_list_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO collections_saved_list_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO collections_saved_list_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Collections' Saved List summary subscription from its
// manifest, with the projection's own handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = collectionsModule.createServices(createProjectionAwarePool(target), {});
  const matches = collectionsModule.buildSubscriptions!(services).filter((s) => s.projectionName === identity);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "collections.saved-list-projection",
    handlerKind: "projection",
    sourceContextName: "collections",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("collections", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (collectionsModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "collections",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...collectionsModule,
          eventSubscriptions: collectionsModule.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the collections saved list lease");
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
// Every column of the two tables, jsonb as text and times as the server renders them.
async function rows(db: PgQueryable) {
  return {
    summaries: (
      await db.query(
        "SELECT list_id,owner_account_id,title,description,visibility,lifecycle,cover_line_id,line_count,tracked_unit_count,created_at::text AS created_at,changed_at::text AS changed_at,archived_at::text AS archived_at,created_global_position,last_global_position,last_stream_version FROM collections_saved_list_summaries ORDER BY list_id",
      )
    ).rows,
    lines: (
      await db.query(
        "SELECT line_id,list_id,catalog_item_id,product_id,selected_options::text AS selected_options,tracked_quantity,private_notes,private_tags::text AS private_tags,position,added_at::text AS added_at,changed_at::text AS changed_at,last_stream_version FROM collections_saved_list_lines ORDER BY line_id",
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
  const dir = await mkdtemp(join(tmpdir(), "collections-saved-list-runner-"));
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
        if (!(await done)) throw new Error("collections saved list runner exited without receipt");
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
  "replays stored Saved List facts into Collections' summaries and lines natively with the incumbent's rows, ledger, quarantine, truncating replay and handback",
  async () => {
    if (!config) throw new Error("missing collections saved list fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_collections_saved_list_fixture",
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
      const at = (minute: number) => `2026-12-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
      const fact = (kind: string, id: string, data: Record<string, unknown>, streamId = list(id)) =>
        appendTo(streamId, "collections.saved-list." + kind, { listId: id, ...data } as JsonObject);
      const created = (id: string, data: Record<string, unknown> = {}, streamId = list(id)) =>
        fact(
          "created",
          id,
          {
            ownerAccountId: "acc_1",
            title: "List " + id,
            description: null,
            visibility: "private",
            createdAt: at(1),
            ...data,
          },
          streamId,
        );
      const product = (lineId: unknown) => ({
        catalogItemId: "cat_1",
        productId: "prd_" + String(lineId),
        selectedOptions: [],
      });
      const added = (id: string, lineId: unknown, trackedQuantity: unknown, minute = 2, extra = {}) =>
        fact("line-added", id, {
          lineId,
          product: product(lineId),
          trackedQuantity,
          privateNotes: null,
          privateTags: [],
          addedAt: at(minute),
          ...extra,
        });
      const reordered = (id: string, lineId: string, after: Record<string, unknown>, minute: number) =>
        fact("line-reordered", id, { lineId, ...after, changedAt: at(minute) });
      const ts = (db = inc, c = otherControl, owner = "collections-saved-list-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "collections-saved-list-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const summary = async (db: PgQueryable, id: string) => (await rows(db)).summaries.find((r) => r.list_id === id);
      const line = async (db: PgQueryable, id: string) => (await rows(db)).lines.find((r) => r.line_id === id);
      const order = async (db: PgQueryable, id: string) =>
        (await rows(db)).lines
          .filter((r) => r.list_id === id)
          .sort((a, b) => Number(a.position) - Number(b.position))
          .map((r) => [r.line_id, r.position]);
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
        // list_a gains four lines (one product with a nested, non-ASCII
        // option, private notes and tags), adds one of them again, changes
        // another, sets and loses its cover line, removes a line it does not
        // hold, and is reordered to the front, behind another line, with no
        // after line (also the front) and for an unknown line (which leaves a
        // gap); then it is renamed and made unlisted. list_b has a number
        // title and is archived. list_c has a number line id and a text
        // quantity and is created again, which zeroes its counts and keeps its
        // line. A line on a missing list is stored without a summary, and a
        // cover on one updates nothing. A creation on another context's
        // stream is applied (the group has no stream prefix); another type
        // passes by.
        await created("list_a", { createdAt: "2026-12-01T01:00:00+02:00" });
        const optioned = {
          product: { ...product("ln_1"), selectedOptions: [{ optionId: "\u00e9", b: 1.5, a: { z: [1, "x"] } }] },
          privateNotes: "Binder page 3",
          privateTags: ["foil", "\u00e9"],
        };
        await added("list_a", "ln_1", 3, 2, optioned);
        await added("list_a", "ln_2", 2);
        await added("list_a", "ln_3", 1);
        await added("list_a", "ln_4", 4);
        await added("list_a", "ln_1", 5, 3, optioned);
        await fact("line-changed", "list_a", {
          lineId: "ln_2",
          trackedQuantity: 6,
          privateNotes: "Trade",
          privateTags: ["t"],
          changedAt: at(4),
        });
        await fact("cover-changed", "list_a", { lineId: "ln_3", changedAt: at(5) });
        await fact("line-removed", "list_a", { lineId: "ln_3", changedAt: at(6) });
        await fact("line-removed", "list_a", { lineId: "ln_9", changedAt: at(7) });
        await reordered("list_a", "ln_4", { afterLineId: null }, 8);
        await reordered("list_a", "ln_1", { afterLineId: "ln_2" }, 9);
        await reordered("list_a", "ln_2", {}, 10);
        await reordered("list_a", "ln_8", { afterLineId: null }, 11);
        await fact("details-changed", "list_a", { title: "Binder  \u00e9", description: "Trades", changedAt: at(12) });
        await fact("visibility-changed", "list_a", { visibility: "unlisted", changedAt: at(13) });
        await created("list_b", { title: 42, description: "x" });
        await fact("archived", "list_b", { archivedAt: at(9) });
        await created("list_c");
        await added("list_c", 7, "4");
        await created("list_c", { title: "Again", createdAt: at(10) });
        await added("missing", "ln_m", 1);
        await fact("cover-changed", "missing", { lineId: null, changedAt: at(8) });
        await created("list_x", {}, "other.saved-list-x");
        await appendTo(list("list_a"), "collections.saved-list.shared", { listId: "list_a" });
        note("a", await probe());
        await ts();
        await parity();
        expect(await summary(native, "list_a")).toMatchObject({
          title: "Binder  \u00e9",
          description: "Trades",
          visibility: "unlisted",
          cover_line_id: null,
          line_count: 3,
          tracked_unit_count: "15",
        });
        expect(await order(native, "list_a")).toEqual([
          ["ln_2", 1],
          ["ln_4", 2],
          ["ln_1", 3],
        ]);
        expect(await summary(native, "list_b")).toMatchObject({ lifecycle: "archived", line_count: 0 });
        expect(await summary(native, "list_c")).toMatchObject({
          title: "Again",
          line_count: 0,
          tracked_unit_count: "0",
        });
        expect(await order(native, "list_c")).toEqual([["7", 0]]);
        expect(await summary(native, "missing")).toBeUndefined();
        expect(await order(native, "missing")).toEqual([["ln_m", 0]]);
        expect(await summary(native, "list_x")).toMatchObject({ title: "List list_x" });
        console.info("a: lines, cover, removals, reorders, details, recreation, missing lists and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await added("list_a", "ln_5", 1, 18);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "collections-saved-list-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "collections-saved-list-incumbent" });
        await fact("line-removed", "list_a", { lineId: "ln_5", changedAt: at(19) });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "collections-saved-list-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate the two
        // tables and replay to the incumbent's rows, then settle revision 1,
        // as the incumbent's own sync does on its target. A stray list on each
        // side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO collections_saved_list_summaries (list_id,owner_account_id,title,visibility,lifecycle,created_at,changed_at,created_global_position,last_global_position,last_stream_version) VALUES ('list_stray','acc_stray','Stray','private','active','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z',1,1,1)",
          );
          await db.query(
            "INSERT INTO collections_saved_list_lines (line_id,list_id,catalog_item_id,product_id,tracked_quantity,position,added_at,changed_at,last_stream_version) VALUES ('ln_stray','list_stray','cat_1','prd_1',1,0,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z',1)",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "collections-saved-list-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const replayed = await rows(native);
        for (const table of [replayed.summaries, replayed.lines])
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
          "CREATE TABLE collections_saved_list_dependent (list_id text REFERENCES collections_saved_list_summaries (list_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE collections_saved_list_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: a creation without a title (deferring a later valid
        // creation), a line without a product (a throw before any write), with
        // a zero quantity, with a product that is not an object, without
        // selected options or repeating a product already in the list, a null
        // visibility, a text quantity change, an unparseable creation time and
        // a line id list_a holds, which the primary key keeps in one list.
        // Each quarantines its stream while list_a keeps moving, and the line
        // list_a holds stays as it was.
        await created("q1", { title: null });
        await created("q1");
        await created("q2");
        await added("q2", "q2_ln", 1, 2, { product: undefined });
        await created("q3");
        await added("q3", "q3_ln", 0);
        await created("q4");
        await added("q4", "q4_ln", 1, 2, { product: "card" });
        await created("q5");
        await added("q5", "q5_ln", 1, 2, { product: { catalogItemId: "cat_1", productId: "prd_1" } });
        await created("q6");
        await added("q6", "q6_ln_1", 1);
        await added("q6", "q6_ln_2", 1, 3, { product: product("q6_ln_1") });
        await created("q7");
        await fact("visibility-changed", "q7", { visibility: null, changedAt: at(3) });
        await created("q8");
        await added("q8", "q8_ln", 1);
        await fact("line-changed", "q8", {
          lineId: "q8_ln",
          trackedQuantity: "many",
          privateTags: [],
          changedAt: at(4),
        });
        await created("q9", { createdAt: "not a time" });
        await created("q10");
        await added("q10", "ln_1", 9);
        await added("list_a", "ln_6", 2, 20);
        const held = await line(native, "ln_1");
        expect(held).toMatchObject({ list_id: "list_a", tracked_quantity: 5 });
        note("d", await probe());
        await ts();
        await parity();
        expect(await line(native, "ln_1")).toEqual(held);
        expect(await order(native, "q10")).toEqual([]);
        expect(await summary(native, "q10")).toMatchObject({ line_count: 0, tracked_unit_count: "0" });
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: list("q2") }));
        note("d-retry-none", await probe({ retry: list("none_blocked") }));
        const retriedOnIncumbent = await leased(otherControl, "collections-saved-list-incumbent", (ctx) =>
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
          expect(await summary(native, id)).toBeUndefined();
          note(label + "-incumbent", String((await ts(native, control, "collections-saved-list-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect(await summary(native, id)).toMatchObject(stored);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "collections-saved-list-incumbent", (ctx) =>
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
          summaries: all.summaries.filter((r) => !stalledIds.includes(r.list_id)),
          lines: all.lines.filter((r) => !stalledIds.includes(r.list_id)),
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
        // The type filter passes over one fact; the foreign stream's creation applies.
        "a=applied 25 24",
        "b-incumbent=1",
        "b-native=applied 27 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 27 0",
        "g-steps=reset,completed",
        "g-after=applied 27 0",
        "h-rebuild=recovery stalled",
        // Nine rejections and a throw, the creation q1 defers, the other
        // lists' facts and list_a's line.
        "d=applied 49 22",
        'd-blocked=[["collections.saved-list-q1",1],["collections.saved-list-q10",0],["collections.saved-list-q2",0],["collections.saved-list-q3",0],["collections.saved-list-q4",0],["collections.saved-list-q5",0],["collections.saved-list-q6",0],["collections.saved-list-q7",0],["collections.saved-list-q8",0],["collections.saved-list-q9",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 50 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 51 0",
        // The replay stops at the first stalled fact; the incumbent's at the blocked streams.
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'collections.collections-saved-list-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

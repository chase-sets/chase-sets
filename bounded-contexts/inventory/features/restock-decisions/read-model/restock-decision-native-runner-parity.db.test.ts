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
import { module as inventory } from "../../../index";
import { inventoryHoldSchemaSql } from "../../holds/read-model/schema";
import { inventoryItemSchemaSql } from "../../inventory-items/read-model/schema";
import { inventoryStorageLocationSchemaSql } from "../../storage-locations/read-model/schema";
import { inventoryRestockDecisionSchemaSql } from "./schema";

const name = "restock_decision_runner_parity";
const identity = "inventory-restock-decision-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:inventory." + identity;
const eventTypes = ["inventory.restock-decision.pending", "inventory.restock-decision.recorded"];
const roles = ["restock_source_reader", "restock_target_writer", "restock_lease_writer"] as const;
const schemas = [
  "restock_events",
  "restock_native",
  "restock_control",
  "restock_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.INVENTORY_RESTOCK_DECISION_RUNNER_URL,
    marker = process.env.INVENTORY_RESTOCK_DECISION_RUNNER_MARKER,
    binary = process.env.INVENTORY_RESTOCK_DECISION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_RESTOCK_DECISION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/restock_decision_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/restock_decision_runner_parity$/u.test(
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
    throw new Error("invalid restock decision runner fixture");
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
          [name, "restock-decision-runner-parity:" + marker, roles, major],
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
  // The group's reset locks the restock decisions with the locations, items
  // and holds linked to them, so both targets carry all four tables.
  const linked = [
    inventoryStorageLocationSchemaSql,
    inventoryItemSchemaSql,
    inventoryRestockDecisionSchemaSql,
    inventoryHoldSchemaSql,
  ].join("\n");
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql({ schemaSql: linked }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO restock_source_reader",
  );
  // A pass upserts and updates; the reset deletes every decision after locking
  // the linked tables (SHARE ROW EXCLUSIVE needs UPDATE on each) and reading
  // whether a pending decision stored beside the target names a missing item.
  // It clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON inventory_restock_decisions TO restock_target_writer;
        GRANT SELECT,UPDATE ON inventory_items,inventory_storage_locations,inventory_holds TO restock_target_writer;
        GRANT SELECT ON event_store_events TO restock_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO restock_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO restock_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO restock_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO restock_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Inventory's own handler set into a local subscription; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = inventory.createServices(createProjectionAwarePool(target), {});
  const sets = inventory.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("inventory", target, source, {
    subscriptionName: "inventory." + identity,
    handlerKind: "projection",
    sourceContextName: "inventory",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["inventory."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("inventory", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = inventory.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "inventory",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...inventory, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the restock decision lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='inventory' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps as the server renders them and the source reference as stored jsonb text.
async function decisions(db: PgQueryable) {
  return (
    await db.query(
      `SELECT decision_id,account_id,order_id,item_id,quantity,source,source_ref::text AS source_ref,shipment_id,return_reason,
        status,outcome,damage_note,pending_at::text AS pending_at,decided_at::text AS decided_at,updated_at::text AS updated_at,
        last_stream_version FROM inventory_restock_decisions ORDER BY decision_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "restock-decision-runner-"));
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
        if (!(await done)) throw new Error("restock decision runner exited without receipt");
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
  "replays stored restock decision facts natively with the incumbent's rows, ledger, quarantine, reset and handback",
  async () => {
    if (!config) throw new Error("missing restock decision fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const context = {
        tenantId: "tnt_restock_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const store = createPostgresEventStore({ pool: source });
      async function appendTo(streamId: string, type: string, payload: JsonObject, on = store) {
        const [fact] = await on.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (id: string) => "inventory.restock-decision-" + id;
      const fields = (id: string, extra: JsonObject = {}): JsonObject => ({
        decisionId: id,
        accountId: "acc_seller",
        orderId: "ord_1",
        itemId: "itm_1",
        quantity: 1,
        source: "shipment-return",
        sourceRef: { shipmentId: "shp_1" },
        shipmentId: "shp_1",
        returnReason: "damaged",
        pendingAt: "2026-11-30T12:00:00Z",
        ...extra,
      });
      const pending = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.restock-decision.pending", fields(id, extra));
      const recorded = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.restock-decision.recorded", {
          decisionId: id,
          outcome: "restock",
          damageNote: null,
          decidedAt: "2026-12-01T00:00:00Z",
          ...extra,
        });
      // The items the decisions reference, on both targets; the item projection owns them.
      const item = (id: string) =>
        `INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity) VALUES ('${id}','acc_seller','cat_1','prd_1','loc_1',5)`;
      for (const db of [native, inc]) {
        await db.query(
          "INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code) VALUES ('loc_1','acc_seller','Shelf','US-TX')",
        );
        for (const id of ["itm_1", "itm_2"]) await db.query(item(id));
      }
      const ts = (db = inc, c = otherControl, owner = "restock-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      const tsReceipt = (db = inc, c = otherControl, owner = "restock-incumbent") =>
        ts(db, c, owner).then(
          (r) => String(r.processed),
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "restock-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await decisions(native)).toEqual(await decisions(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
          for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        note("empty", await probe());
        // A source reference with the number shapes JSON.stringify sends and
        // escapes, a null reference (stored as jsonb null), a string reference,
        // absent shipment and reason, values bound through String, an offset
        // timestamp; a newer pending fact updating a pending decision, its
        // recording, a pending fact after the recording (no change), and a
        // recording of a decision never made pending.
        await pending("r_obj", {
          sourceRef: {
            shipmentId: 'shp"\u00e9\n',
            big: 12345678901234567890,
            sum: 0.30000000000000004,
            exp: 1e21,
            nested: { z: [true, null] },
          },
        });
        const nullRef = fields("r_null", { sourceRef: null, accountId: 7, quantity: "3" });
        delete nullRef.shipmentId;
        delete nullRef.returnReason;
        await appendTo(stream("r_null"), "inventory.restock-decision.pending", {
          ...nullRef,
          pendingAt: "2026-11-30T12:00:00+02:00",
        });
        await pending("r_str", { sourceRef: "shp_9", itemId: "itm_2" });
        await pending("r_obj", { quantity: 2, returnReason: "wrong item" });
        await recorded("r_obj");
        await pending("r_obj", { quantity: 4 });
        await recorded("r_str", { outcome: "damaged", damageNote: "scratched" });
        await recorded("r_none");
        // The same types off the inventory. prefix, and another type on a
        // decision stream, are read by neither side.
        await appendTo("fulfillment.restock-decision-r_x", "inventory.restock-decision.pending", fields("r_x"));
        await appendTo(stream("r_str"), "inventory.restock-decision.voided", { decisionId: "r_str" });
        note("a", await probe());
        await ts();
        await parity();
        expect((await decisions(native)).find((r) => r.decision_id === "r_null")).toMatchObject({
          account_id: "7",
          quantity: 3,
          source_ref: "null",
          shipment_id: null,
        });
        expect((await decisions(native)).find((r) => r.decision_id === "r_obj")).toMatchObject({
          quantity: 2,
          return_reason: "wrong item",
          status: "recorded",
        });
        console.info("a: pending, update, recording, guards, absent target, prefix and type filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await pending("r_b");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "restock-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "restock-incumbent" });
        await recorded("r_b");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "restock-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A pending decision whose item the item projection has not written yet
        // fails its foreign key on both sides, which both treat as transient:
        // the fact is retried, not quarantined, and applies once the item exists.
        {
          const at = await pending("r_wait", { itemId: "itm_late" });
          await recorded("r_null");
          note("m-native", await probe());
          note("m-incumbent", await tsReceipt());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          expect((await ledger(native)).at(-1)).toMatchObject({ global_position: String(at), status: "transient" });
          await parity();
          expect((await quarantineDetail(native)).blocked).toEqual([]);
          for (const db of [native, inc]) await db.query(item("itm_late"));
          note("m-resume", await probe());
          await ts();
          await parity();
          expect((await decisions(native)).find((r) => r.decision_id === "r_wait")).toMatchObject({
            item_id: "itm_late",
          });
        }
        console.info("m: a missing item is transient on both sides and applies once the item exists");

        // A lost recovery marker makes the native step reset (lock, check the
        // stored pending decisions' items, delete) and replay to the incumbent's
        // rows, then settle revision 1, as the incumbent's own sync does. A
        // stray row on each side shows the delete ran, and a pending decision
        // stored beside each target names an item that exists, so neither
        // reset refuses.
        const besideStore = (db: PgTransactionalPool) => createPostgresEventStore({ pool: db });
        for (const db of [native, inc]) {
          await appendTo(stream("r_beside"), "inventory.restock-decision.pending", fields("r_beside"), besideStore(db));
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `INSERT INTO inventory_restock_decisions (decision_id,account_id,order_id,item_id,quantity,source,source_ref,status,pending_at,updated_at)
             VALUES ('r_stray','acc_stray','ord_stray','itm_1',1,'manual','{}','pending',now(),now())`,
          );
        }
        note("f-steps", await recoverUntilSettled());
        let settled = "completed";
        await leased(otherControl, "restock-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await decisions(native)).map((r) => r.decision_id)).not.toContain("r_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: reset and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it.
        const rows = await decisions(native);
        note("g-steps", await recoverUntilSettled(await probe({ step: "rebuild" })));
        expect(await decisions(native)).toEqual(rows);
        note("g-after", await probe());

        // While a pending decision stored beside the target names an item the
        // item projection lacks, both resets refuse and leave the rows and
        // generation untouched; once the item exists both complete.
        for (const db of [native, inc])
          await appendTo(
            stream("r_ghost"),
            "inventory.restock-decision.pending",
            fields("r_ghost", { itemId: "itm_ghost" }),
            besideStore(db),
          );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await decisions(native)).toEqual(rows);
        expect(await generation(native)).toEqual(serving);
        let refused = "completed";
        await leased(otherControl, "restock-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          refused = error instanceof Error ? error.message : "rejected";
        });
        note("h-incumbent", refused);
        expect(await decisions(inc)).toEqual(rows);
        for (const db of [native, inc]) await db.query(item("itm_ghost"));
        note("h-after", await recoverUntilSettled());
        await leased(otherControl, "restock-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await parity();
        console.info("g, h: operator rebuild, and a pending decision's missing item refuses the reset on both sides");

        // A zero quantity (CHECK), an absent source reference (NOT NULL) and a
        // pending time PostgreSQL cannot parse fail on both sides and
        // quarantine their streams, deferring their later facts, while another
        // stream moves.
        await pending("r_zero", { quantity: 0 });
        await recorded("r_zero");
        const noRef = fields("r_noref");
        delete noRef.sourceRef;
        await appendTo(stream("r_noref"), "inventory.restock-decision.pending", noRef);
        await pending("r_when", { pendingAt: "soon" });
        await recorded("r_wait", { outcome: "damaged", damageNote: "bent" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("d-retry", await probe({ retry: stream("r_zero") }));
        note("d-retry-none", await probe({ retry: stream("r_none_blocked") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "restock-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("r_zero"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (node-postgres binds a PostgreSQL array literal) and
        // an object member (its JSON.stringify text): the native runner stalls
        // the group without writing, and the incumbent applies each on handback.
        for (const [label, id, extra, expected] of [
          ["c", "r_array", { shipmentId: ["shp_a", "shp_b"] }, { shipment_id: '{"shp_a","shp_b"}' }],
          ["c2", "r_object", { returnReason: { why: 1 } }, { return_reason: '{"why":1}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await pending(id, extra as JsonObject);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await decisions(native)).map((r) => r.decision_id)).not.toContain(id);
          note(label + "-incumbent", String((await ts(native, control, "restock-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await decisions(native)).find((r) => r.decision_id === id)).toMatchObject(expected);
        }
        console.info("c: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the array fact in the
        // history: both reset and replay and complete no rebuild. The native
        // replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled());
        let incumbentRebuild = "completed";
        await leased(otherControl, "restock-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await decisions(native)).toEqual(
          (await decisions(inc)).filter((r) => r.decision_id !== "r_array" && r.decision_id !== "r_object"),
        );
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: reset and replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 10 8",
        "b-incumbent=1",
        "b-native=applied 12 1",
        // A missing item fails the pass on both sides without quarantine.
        "m-native=page refused",
        "m-incumbent=Inventory restock decision 'r_wait' is missing item 'itm_late'; rebuild inventory-item-projection first.",
        "m-resume=applied 14 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 14 0",
        "g-steps=reset,completed",
        "g-after=applied 14 0",
        // The native reset refuses without deleting; the incumbent's throws.
        "h-rebuild=recovery stalled",
        "h-incumbent=Cannot reset Inventory restock decisions: missing item 'itm_ghost'; rebuild inventory-item-projection first.",
        "h-after=current",
        "d=applied 19 5",
        'd-blocked=[["inventory.restock-decision-r_noref",0],["inventory.restock-decision-r_when",0],["inventory.restock-decision-r_zero",1]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        // A stalled fact fails the pass; nothing past it commits.
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 20 0",
        "c2-native=page refused",
        "c2-incumbent=1",
        "c2-resume=applied 21 0",
        // The native replay stalls at the stored array fact (a refused page).
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-restock-decision-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);

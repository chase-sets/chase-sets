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
import { inventoryItemSchemaSql } from "../../inventory-items/read-model/schema";
import { inventoryRestockDecisionSchemaSql } from "../../restock-decisions/read-model/schema";
import { inventoryStorageLocationSchemaSql } from "../../storage-locations/read-model/schema";
import { inventoryHoldSchemaSql } from "./schema";

const name = "hold_runner_parity";
const identity = "inventory-hold-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:inventory." + identity;
const eventTypes = [
  "inventory.hold.consumed",
  "inventory.hold.converted",
  "inventory.hold.expired",
  "inventory.hold.extended",
  "inventory.hold.placed",
  "inventory.hold.released",
];
const roles = ["hold_source_reader", "hold_target_writer", "hold_lease_writer"] as const;
const schemas = ["hold_events", "hold_native", "hold_control", "hold_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.INVENTORY_HOLD_RUNNER_URL,
    marker = process.env.INVENTORY_HOLD_RUNNER_MARKER,
    binary = process.env.INVENTORY_HOLD_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_HOLD_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && /^postgresql:\/\/hold_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/hold_runner_parity$/u.test(url)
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
    throw new Error("invalid hold runner fixture");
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
          [name, "hold-runner-parity:" + marker, roles, major],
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
  // The group's reset locks the holds with the locations, items and restock
  // decisions linked to them, so both targets carry all four tables.
  const linked = [
    inventoryStorageLocationSchemaSql,
    inventoryItemSchemaSql,
    inventoryRestockDecisionSchemaSql,
    inventoryHoldSchemaSql,
  ].join("\n");
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql({ schemaSql: linked }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO hold_source_reader",
  );
  // A pass upserts and updates; the reset deletes every hold after locking the
  // linked tables (SHARE ROW EXCLUSIVE needs UPDATE on each) and reading whether
  // a placement stored beside the target names a missing item. It clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON inventory_holds TO hold_target_writer;
        GRANT SELECT,UPDATE ON inventory_items,inventory_storage_locations,inventory_restock_decisions TO hold_target_writer;
        GRANT SELECT ON event_store_events TO hold_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO hold_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO hold_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO hold_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO hold_lease_writer",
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
  if (!result.acquired) throw new Error("incumbent could not acquire the hold lease");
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
async function holds(db: PgQueryable) {
  return (
    await db.query(
      `SELECT hold_id,account_id,item_id,quantity,reason,notes,purpose,source_ref::text AS source_ref,expires_at::text AS expires_at,
        status,created_at::text AS created_at,updated_at::text AS updated_at,released_at::text AS released_at,release_reason,
        consumed_at::text AS consumed_at,expired_at::text AS expired_at,extension_count,last_stream_version
        FROM inventory_holds ORDER BY hold_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "hold-runner-"));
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
        if (!(await done)) throw new Error("hold runner exited without receipt");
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
  "replays stored hold facts natively with the incumbent's rows, ledger, quarantine, reset and handback",
  async () => {
    if (!config) throw new Error("missing hold fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const context = {
        tenantId: "tnt_hold_fixture",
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
      const stream = (id: string) => "inventory.hold-" + id;
      const placed = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.hold.placed", {
          holdId: id,
          accountId: "acc_seller",
          itemId: "itm_1",
          quantity: 1,
          reason: "Damaged",
          notes: null,
          ...extra,
        });
      const fact = (id: string, type: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.hold." + type, { holdId: id, ...extra });
      // The items the holds reference, on both targets; the item projection owns them.
      const item = (id: string) =>
        `INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity) VALUES ('${id}','acc_seller','cat_1','prd_1','loc_1',5)`;
      for (const db of [native, inc]) {
        await db.query(
          "INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code) VALUES ('loc_1','acc_seller','Shelf','US-TX')",
        );
        for (const id of ["itm_1", "itm_2"]) await db.query(item(id));
      }
      const ts = (db = inc, c = otherControl, owner = "hold-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      const tsReceipt = (db = inc, c = otherControl, owner = "hold-incumbent") =>
        ts(db, c, owner).then(
          (r) => String(r.processed),
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "hold-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await holds(native)).toEqual(await holds(inc));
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
        // Placements with an explicit purpose and source reference (number
        // shapes JSON.stringify sends, escapes), an ordering commitment, a
        // manual hold whose notes fall back to its reason, a falsy purpose, an
        // account and quantity bound through String, and an offset timestamp.
        await placed("h_checkout", {
          purpose: "checkout",
          sourceRef: {
            cartId: 'c"\u00e9\n',
            big: 12345678901234567890,
            sum: 0.30000000000000004,
            exp: 1e21,
            nested: { z: [true, null] },
          },
          expiresAt: "2026-12-01T10:00:00+02:00",
          notes: "held for checkout",
        });
        await placed("h_order", { reason: "Ordering commitment", notes: null, itemId: "itm_2" });
        await placed("h_manual", { reason: "Photo shoot" });
        await placed("h_falsy", { purpose: "", reason: "Grading", notes: "at PSA", sourceRef: { ignored: true } });
        await placed("h_cast", { accountId: 7, quantity: "3", sourceRef: 0, purpose: "manual" });
        // Transitions: convert, extend, consume, expire, a release with and
        // without a reason, an extension and conversion after the hold left
        // active (no-ops), and facts for a hold never placed.
        await fact("h_checkout", "extended", { expiresAt: "2026-12-02T10:00:00Z", extensionCount: 1 });
        await fact("h_checkout", "converted", { purpose: "order", sourceRef: { orderId: "o_1" }, expiresAt: null });
        await fact("h_order", "consumed", { consumedAt: "2026-12-03T00:00:00Z" });
        await fact("h_manual", "expired", { expiredAt: "2026-12-04T00:00:00Z" });
        await fact("h_manual", "extended", { expiresAt: "2026-12-05T00:00:00Z", extensionCount: 2 });
        await fact("h_falsy", "released", { releasedAt: "2026-12-06T00:00:00Z", releaseReason: "buyer-cancelled" });
        await fact("h_falsy", "converted", { purpose: "order", sourceRef: null, expiresAt: null });
        await fact("h_cast", "released", { releasedAt: "2026-12-06T00:00:00Z" });
        await fact("h_none", "released", { releasedAt: "2026-12-06T00:00:00Z" });
        // The same types off the inventory. prefix, and another type on a hold
        // stream, are read by neither side.
        await appendTo("catalog.hold-h_x", "inventory.hold.placed", { holdId: "h_x", itemId: "itm_1" });
        await appendTo(stream("h_order"), "inventory.hold.renamed", { holdId: "h_order" });
        note("a", await probe());
        await ts();
        await parity();
        expect((await holds(native)).find((r) => r.hold_id === "h_cast")).toMatchObject({
          account_id: "7",
          quantity: 3,
          source_ref: null,
          status: "released",
        });
        expect((await holds(native)).find((r) => r.hold_id === "h_manual")).toMatchObject({
          notes: "Photo shoot",
          status: "expired",
          extension_count: 0,
        });
        console.info("a: placements, transitions, guards, absent target, prefix and type filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await fact("h_checkout", "extended", { expiresAt: "2026-12-07T10:00:00Z", extensionCount: 2 });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "hold-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "hold-incumbent" });
        await fact("h_checkout", "consumed", { consumedAt: "2026-12-08T00:00:00Z" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "hold-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A placement whose item the item projection has not written yet fails
        // its foreign key on both sides, which both treat as transient: the
        // fact is retried, not quarantined, and applies once the item exists.
        {
          const at = await placed("h_wait", { itemId: "itm_late" });
          await fact("h_cast", "released", { releasedAt: "2026-12-09T00:00:00Z" });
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
          expect((await holds(native)).find((r) => r.hold_id === "h_wait")).toMatchObject({ item_id: "itm_late" });
        }
        console.info("m: a missing item is transient on both sides and applies once the item exists");

        // A lost recovery marker makes the native step reset (lock, check the
        // stored placements' items, delete) and replay to the incumbent's rows,
        // then settle revision 1, as the incumbent's own sync does. A stray row
        // on each side shows the delete ran, and a placement stored beside each
        // target names an item that exists, so neither reset refuses.
        const besideStore = (db: PgTransactionalPool) => createPostgresEventStore({ pool: db });
        for (const db of [native, inc]) {
          await appendTo(
            stream("h_beside"),
            "inventory.hold.placed",
            { holdId: "h_beside", itemId: "itm_1" },
            besideStore(db),
          );
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO inventory_holds (hold_id,account_id,item_id,quantity,reason) VALUES ('h_stray','acc_stray','itm_1',1,'Stray')",
          );
        }
        note("f-steps", await recoverUntilSettled());
        let settled = "completed";
        await leased(otherControl, "hold-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await holds(native)).map((r) => r.hold_id)).not.toContain("h_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: reset and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it.
        const rows = await holds(native);
        note("g-steps", await recoverUntilSettled(await probe({ step: "rebuild" })));
        expect(await holds(native)).toEqual(rows);
        note("g-after", await probe());

        // While a placement stored beside the target names an item the item
        // projection lacks, both resets refuse and leave the rows and
        // generation untouched; once the item exists both complete.
        for (const db of [native, inc])
          await appendTo(
            stream("h_ghost"),
            "inventory.hold.placed",
            { holdId: "h_ghost", itemId: "itm_ghost" },
            besideStore(db),
          );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await holds(native)).toEqual(rows);
        expect(await generation(native)).toEqual(serving);
        let refused = "completed";
        await leased(otherControl, "hold-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          refused = error instanceof Error ? error.message : "rejected";
        });
        note("h-incumbent", refused);
        expect(await holds(inc)).toEqual(rows);
        for (const db of [native, inc]) await db.query(item("itm_ghost"));
        note("h-after", await recoverUntilSettled());
        await leased(otherControl, "hold-incumbent", (ctx) => syncProjectionGroup(incumbent(inc, source).group, ctx));
        await parity();
        console.info("g, h: operator rebuild, and a placement's missing item refuses the reset on both sides");

        // A zero quantity (CHECK), a missing reason (NOT NULL) and a quantity
        // PostgreSQL cannot parse fail on both sides and quarantine their
        // streams, deferring their later facts, while another stream moves.
        await placed("h_zero", { quantity: 0 });
        await fact("h_zero", "released", { releasedAt: "2026-12-10T00:00:00Z" });
        const noReason: JsonObject = {
          holdId: "h_noreason",
          accountId: "acc_seller",
          itemId: "itm_1",
          quantity: 1,
          notes: "n",
        };
        await appendTo(stream("h_noreason"), "inventory.hold.placed", noReason);
        await placed("h_text", { quantity: "many" });
        await fact("h_wait", "released", { releasedAt: "2026-12-10T00:00:00Z", releaseReason: "seller" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("d-retry", await probe({ retry: stream("h_zero") }));
        note("d-retry-none", await probe({ retry: stream("h_none_blocked") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "hold-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("h_zero"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (node-postgres binds a PostgreSQL array literal) and
        // an object member (its JSON.stringify text): the native runner stalls
        // the group without writing, and the incumbent applies each on handback.
        for (const [label, id, extra, expected] of [
          ["c", "h_array", { notes: ["x", "y"] }, { notes: '{"x","y"}' }],
          ["c2", "h_object", { reason: { why: 1 }, notes: "n" }, { reason: '{"why":1}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await placed(id, extra as JsonObject);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await holds(native)).map((r) => r.hold_id)).not.toContain(id);
          note(label + "-incumbent", String((await ts(native, control, "hold-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await holds(native)).find((r) => r.hold_id === id)).toMatchObject(expected);
        }
        console.info("c: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the array fact in the
        // history: both reset and replay and complete no rebuild. The native
        // replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled());
        let incumbentRebuild = "completed";
        await leased(otherControl, "hold-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await holds(native)).toEqual(
          (await holds(inc)).filter((r) => r.hold_id !== "h_array" && r.hold_id !== "h_object"),
        );
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: reset and replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 16 14",
        "b-incumbent=1",
        "b-native=applied 18 1",
        // A missing item fails the pass on both sides without quarantine.
        "m-native=page refused",
        "m-incumbent=Inventory hold 'h_wait' is missing item 'itm_late'; rebuild inventory-item-projection first.",
        "m-resume=applied 20 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 20 0",
        "g-steps=reset,completed",
        "g-after=applied 20 0",
        // The native reset refuses without deleting; the incumbent's throws.
        "h-rebuild=recovery stalled",
        "h-incumbent=Cannot reset Inventory holds: missing item 'itm_ghost'; rebuild inventory-item-projection first.",
        "h-after=current",
        "d=applied 25 5",
        'd-blocked=[["inventory.hold-h_noreason",0],["inventory.hold-h_text",0],["inventory.hold-h_zero",1]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        // A stalled fact fails the pass; nothing past it commits.
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 26 0",
        "c2-native=page refused",
        "c2-incumbent=1",
        "c2-resume=applied 27 0",
        // The native replay stalls at the stored array fact (a refused page).
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-hold-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);

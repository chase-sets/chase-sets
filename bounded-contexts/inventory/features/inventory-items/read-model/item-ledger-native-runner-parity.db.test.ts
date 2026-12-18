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
import { inventoryStorageLocationSchemaSql } from "../../storage-locations/read-model/schema";
import { inventoryItemSchemaSql } from "./schema";

const name = "item_ledger_runner_parity";
const identity = "inventory-item-ledger-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:inventory." + identity;
// The incumbent's handler order.
const handlerOrder = [
  "inventory.item.created",
  "inventory.item.adjusted",
  "inventory.item.offline-sale-recorded",
  "inventory.hold.placed",
  "inventory.hold.converted",
  "inventory.hold.consumed",
  "inventory.hold.released",
  "inventory.hold.expired",
  "inventory.restock-decision.recorded",
];
const roles = ["ledger_source_reader", "ledger_target_writer", "ledger_lease_writer"] as const;
const schemas = ["ledger_events", "ledger_native", "ledger_control", "ledger_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.INVENTORY_ITEM_LEDGER_RUNNER_URL,
    marker = process.env.INVENTORY_ITEM_LEDGER_RUNNER_MARKER,
    binary = process.env.INVENTORY_ITEM_LEDGER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_ITEM_LEDGER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/item_ledger_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/item_ledger_runner_parity$/u.test(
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
    throw new Error("invalid item ledger runner fixture");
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
          [name, "item-ledger-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc])
    await target.query(
      composeModuleSchemaSql({
        schemaSql: [inventoryStorageLocationSchemaSql, inventoryItemSchemaSql, inventoryHoldSchemaSql].join("\n"),
      }),
    );
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ledger_source_reader",
  );
  // A pass inserts and reads the hold projection's rows, and the reset truncates; no row is deleted.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON inventory_item_ledger TO ledger_target_writer;
        GRANT SELECT ON inventory_holds TO ledger_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO ledger_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO ledger_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO ledger_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ledger_lease_writer",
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
  expect(Object.keys(set.handlers)).toEqual(handlerOrder);
  // The worker's local subscription defaults the prefix to the context's own.
  expect([...(set.eventTypes ?? [])].sort()).toEqual([...handlerOrder].sort());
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
  if (!result.acquired) throw new Error("incumbent could not acquire the item ledger lease");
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
// Timestamps as the server renders them and jsonb as stored text.
async function entries(db: PgQueryable) {
  return (
    await db.query(
      `SELECT ledger_entry_id,item_id,account_id,occurred_at::text AS occurred_at,kind,quantity_delta,hold_quantity,purpose,
        reason,reason_code,note,sale_price_amount::text AS sale_price_amount,channel,source_ref::text AS source_ref,actor,
        event_type,stream_id,stream_version,recorded_at::text AS recorded_at FROM inventory_item_ledger ORDER BY ledger_entry_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "item-ledger-runner-"));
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
        if (!(await done)) throw new Error("item ledger runner exited without receipt");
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
  "replays stored item ledger facts natively with the incumbent's entries, audit reads, hold lookups, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing item ledger fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const contextFor = (actor: string, account: string) =>
        ({
          tenantId: "tnt_ledger_fixture",
          audit: { performedByUserId: actor, forAccountId: account },
        }) as EventStoreContext;
      let head = 0;
      async function appendTo(
        streamId: string,
        type: string,
        payload: JsonObject,
        actor = "usr_seller",
        account = "acc_audit",
      ) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: contextFor(actor, account),
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const item = (id: string) => "inventory.item-" + id;
      const hold = (id: string) => "inventory.hold-" + id;
      const sourceRef = (n: number): JsonObject => ({ orderId: "ord_" + n, reservationRequestId: "rr_" + n });
      // The hold projection's rows the lookup reads. Its item foreign key is
      // the hold group's concern, so the fixture drops it rather than seeding
      // items.
      for (const db of [native, inc]) {
        await db.query("ALTER TABLE inventory_holds DROP CONSTRAINT inventory_holds_item_id_fkey");
        await db.query(
          `INSERT INTO inventory_holds (hold_id,account_id,item_id,quantity,reason,purpose,source_ref)
           VALUES ('hld_row','acc_row','itm_row',4,'row reason','pos','{"orderId":"ord_row","reservationRequestId":"rr_row"}'),
                  ('hld_blank','acc_blank_row','itm_blank_row',6,'blank','channel',NULL)`,
        );
      }
      const ts = (db = inc, c = otherControl, owner = "ledger-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "ledger-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await entries(native)).toEqual(await entries(inc));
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
        // Item facts under seller and system actors and the audit account;
        // numbers, nulls and booleans through String; a truthy non-object
        // source; a restock decision falling back to its outcome.
        await appendTo(item("itm_1"), "inventory.item.created", {
          itemId: "itm_1",
          accountId: "acc_1",
          totalQuantity: 4,
        });
        await appendTo(
          item("itm_2"),
          "inventory.item.created",
          { itemId: "itm_2", accountId: "acc_2", totalQuantity: "7" },
          "usr_system_import",
        );
        await appendTo(
          item("itm_1"),
          "inventory.item.adjusted",
          {
            itemId: "itm_1",
            quantityDelta: -2,
            reason: "count",
            reasonCode: "damaged",
            note: true,
            sourceRef: { orderId: "ord_1", reservationRequestId: "rr_1", extra: [1e21, 'q"\u00e9\n', null] },
          },
          "usr_counter",
          "acc_other",
        );
        await appendTo(item("itm_1"), "inventory.item.adjusted", {
          itemId: "itm_1",
          quantityDelta: 1,
          reason: "found",
          reasonCode: null,
          sourceRef: "loose",
        });
        await appendTo(item("itm_1"), "inventory.item.adjusted", {
          itemId: "itm_1",
          quantityDelta: 1,
          reason: "zero",
          sourceRef: 0,
        });
        await appendTo(
          item("itm_1"),
          "inventory.item.offline-sale-recorded",
          { itemId: "itm_1", quantity: 1, salePriceAmount: "4.5", channel: "show" },
          "svc_system",
        );
        await appendTo(item("itm_1"), "inventory.restock-decision.recorded", {
          accountId: "acc_1",
          itemId: "itm_1",
          quantity: 1,
          outcome: "restock",
          reason: "",
          sourceRef: sourceRef(9),
        });
        // Placements: an order purpose (system actor), a defaulted manual
        // purpose (seller), a blank purpose the lookup treats as absent.
        await appendTo(hold("hld_1"), "inventory.hold.placed", {
          holdId: "hld_1",
          accountId: "acc_1",
          itemId: "itm_1",
          quantity: 2,
          reason: "order hold",
          purpose: "order",
          sourceRef: sourceRef(1),
        });
        await appendTo(hold("hld_2"), "inventory.hold.placed", {
          holdId: "hld_2",
          accountId: "acc_1",
          itemId: "itm_1",
          quantity: 1,
          reason: "manual hold",
          purpose: null,
        });
        await appendTo(hold("hld_blank"), "inventory.hold.placed", {
          holdId: "hld_blank",
          accountId: "acc_1",
          itemId: "itm_1",
          quantity: 3,
          reason: "blank",
          purpose: "",
        });
        // Lifecycle: from the stream's placement (with a reason key order and
        // a data source overriding the placement's), from the hold row (a
        // blank-purpose placement and a stream with none), and from the
        // payload; a manual release by a seller.
        await appendTo(hold("hld_1"), "inventory.hold.released", {
          holdId: "hld_1",
          reason: "  ",
          releaseReason: "buyer cancelled",
        });
        await appendTo(hold("hld_1"), "inventory.hold.consumed", { holdId: "hld_1", sourceRef: sourceRef(2) });
        await appendTo(hold("hld_2"), "inventory.hold.released", { holdId: "hld_2" }, "usr_releaser");
        await appendTo(hold("hld_blank"), "inventory.hold.expired", { holdId: "hld_blank", expirationReason: "aged" });
        await appendTo(hold("hld_row"), "inventory.hold.converted", { holdId: "hld_row" });
        await appendTo(hold("hld_pay"), "inventory.hold.released", {
          holdId: "hld_pay",
          accountId: "acc_pay",
          itemId: "itm_pay",
          quantity: 3,
          purpose: "manual",
          sourceRef: sourceRef(3),
        });
        await appendTo(hold("hld_pay2"), "inventory.hold.expired", {
          holdId: "hld_pay2",
          accountId: "acc_pay",
          itemId: "itm_pay",
          quantity: 2,
          purpose: "bogus",
        });
        // No hold is found: a fractional or text quantity, a missing or blank
        // hold id.
        await appendTo(hold("hld_frac"), "inventory.hold.expired", {
          holdId: "hld_frac",
          accountId: "a",
          itemId: "i",
          quantity: 2.5,
        });
        await appendTo(hold("hld_text"), "inventory.hold.expired", {
          holdId: "hld_text",
          accountId: "a",
          itemId: "i",
          quantity: "2",
        });
        await appendTo(hold("hld_none"), "inventory.hold.released", { reason: "no id" });
        await appendTo(hold("hld_empty"), "inventory.hold.released", { holdId: "" });
        // The same type off the inventory. prefix, and an unsubscribed type,
        // are read by neither side.
        await appendTo("catalog.item-itm_x", "inventory.item.created", {
          itemId: "itm_x",
          accountId: "a",
          totalQuantity: 1,
        });
        await appendTo(item("itm_1"), "inventory.item.archived", { itemId: "itm_1" });
        note("a", await probe());
        await ts();
        await parity();
        const rows = await entries(native);
        const kinds = rows.map((r) => [r.ledger_entry_id, r.kind, r.actor, r.account_id]);
        expect(kinds).toContainEqual([item("itm_2") + ":1", "created", "system", "acc_2"]);
        expect(kinds).toContainEqual([item("itm_1") + ":2", "adjusted", "seller", "acc_other"]);
        expect(kinds).toContainEqual([hold("hld_2") + ":2", "hold-released", "seller", "acc_1"]);
        expect(kinds).toContainEqual([hold("hld_row") + ":1", "hold-converted", "system", "acc_row"]);
        expect(kinds).toContainEqual([hold("hld_blank") + ":2", "hold-expired", "system", "acc_blank_row"]);
        expect(kinds).toContainEqual([hold("hld_pay") + ":1", "hold-released", "seller", "acc_pay"]);
        expect(rows.map((r) => r.stream_id)).not.toContain(hold("hld_frac"));
        console.info("a: entries, actors, audit accounts, hold lookups, number and source shapes, the filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await appendTo(item("itm_2"), "inventory.item.adjusted", { itemId: "itm_2", quantityDelta: 2, reason: "r" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "ledger-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "ledger-incumbent" });
        await appendTo(item("itm_2"), "inventory.item.adjusted", { itemId: "itm_2", quantityDelta: 3, reason: "r" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "ledger-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's entries, then settle revision 1, as the incumbent's
        // own sync does on its target. A stray entry on each side shows the
        // truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(`INSERT INTO inventory_item_ledger (ledger_entry_id,item_id,account_id,occurred_at,kind,reason,actor,
            event_type,stream_id,stream_version,recorded_at)
            VALUES ('stray:1','itm_stray','acc_stray',now(),'created','stray','system','stray','stray',1,now())`);
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "ledger-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await entries(native)).map((r) => r.ledger_entry_id)).not.toContain("stray:1");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's entries");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await entries(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await entries(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the entries and generation untouched.
        await native.query(
          "CREATE UNLOGGED TABLE ledger_dependent (entry text REFERENCES inventory_item_ledger (ledger_entry_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await entries(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE ledger_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // A text quantity in an integer column, an invalid price, a restock
        // decision with neither reason nor outcome and a placement without an
        // item fail in PostgreSQL on both sides and quarantine their streams,
        // deferring a stream's later facts, while another stream keeps moving.
        await appendTo(item("itm_d"), "inventory.item.created", {
          itemId: "itm_d",
          accountId: "a",
          totalQuantity: "x",
        });
        await appendTo(item("itm_d"), "inventory.item.adjusted", { itemId: "itm_d", quantityDelta: 1, reason: "r" });
        await appendTo(item("itm_e"), "inventory.item.offline-sale-recorded", {
          itemId: "itm_e",
          quantity: 1,
          salePriceAmount: "abc",
          channel: "show",
        });
        await appendTo(item("itm_f"), "inventory.restock-decision.recorded", {
          accountId: "a",
          itemId: "itm_f",
          quantity: 1,
          reason: "",
        });
        await appendTo(hold("hld_g"), "inventory.hold.placed", {
          holdId: "hld_g",
          accountId: "a",
          quantity: 1,
          reason: "r",
        });
        await appendTo(item("itm_2"), "inventory.item.adjusted", {
          itemId: "itm_2",
          quantityDelta: 1,
          reason: "still moving",
        });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: item("itm_e") }));
        note("d-retry-none", await probe({ retry: item("itm_none") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "ledger-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(item("itm_e"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // An array member and an object member bound directly: node-postgres
        // binds a PostgreSQL array literal and JSON text, which the incumbent
        // writes as text; the native runner stalls the group at the first
        // without writing, and the incumbent applies both on handback.
        {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await appendTo(item("itm_2"), "inventory.item.adjusted", {
            itemId: "itm_2",
            quantityDelta: 1,
            reason: "array",
            note: ["a", "b"],
          });
          await appendTo(item("itm_2"), "inventory.item.adjusted", {
            itemId: "itm_2",
            quantityDelta: 1,
            reason: "object",
            note: { n: 1 },
          });
          note("c-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no entry.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await entries(native)).map((r) => r.reason)).not.toContain("array");
          note("c-incumbent", String((await ts(native, control, "ledger-incumbent")).processed));
          note("c-resume", await probe());
          await ts();
          await parity();
          expect((await entries(native)).filter((r) => r.stream_id === item("itm_2")).map((r) => r.note)).toEqual(
            expect.arrayContaining(['{"a","b"}', '{"n":1}']),
          );
        }
        console.info("c: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the array fact in the
        // history: both truncate and replay and complete no rebuild. The native
        // replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "ledger-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await entries(native)).toEqual(
          (await entries(inc)).filter((r) => !["array", "object"].includes(r.reason as string)),
        );
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 23 21",
        "b-incumbent=1",
        "b-native=applied 25 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 25 0",
        "g-steps=reset,completed",
        "g-after=applied 25 0",
        "h-rebuild=recovery stalled",
        "d=applied 31 6",
        'd-blocked=[["inventory.hold-hld_g",0],["inventory.item-itm_d",1],["inventory.item-itm_e",0],["inventory.item-itm_f",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        "c-native=page refused",
        "c-incumbent=2",
        "c-resume=applied 33 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-item-ledger-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);

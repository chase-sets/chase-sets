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
import { module as checkout } from "../../../../index";

const name = "inventory_supply_runner_parity";
const identity = "checkout-inventory-supply-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:checkout." + identity;
// The manifest's order, which the subscription keeps.
const eventTypes = [
  "inventory.item.created",
  "inventory.item.adjusted",
  "inventory.hold.placed",
  "inventory.hold.converted",
  "inventory.hold.extended",
  "inventory.hold.released",
  "inventory.hold.expired",
  "inventory.hold.consumed",
  "inventory.storage-location.created",
  "inventory.storage-location.updated",
  "inventory.storage-location.archived",
];
// The incumbent handler map's key order.
const handlerOrder = [...eventTypes.slice(8), ...eventTypes.slice(0, 8)];
const owned = ["checkout_supply_items", "checkout_supply_locations", "checkout_supply_holds"];
const roles = ["supply_source_reader", "supply_target_writer", "supply_lease_writer"] as const;
const schemas = ["supply_events", "supply_native", "supply_control", "supply_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.CHECKOUT_INVENTORY_SUPPLY_RUNNER_URL,
    marker = process.env.CHECKOUT_INVENTORY_SUPPLY_RUNNER_MARKER,
    binary = process.env.CHECKOUT_INVENTORY_SUPPLY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHECKOUT_INVENTORY_SUPPLY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/inventory_supply_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/inventory_supply_runner_parity$/u.test(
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
    throw new Error("invalid inventory supply runner fixture");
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
          [name, "inventory-supply-runner-parity:" + marker, roles, major],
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
  // Checkout's full schema: the supply tables and the seller options are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(checkout));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO supply_source_reader",
  );
  // A pass upserts and updates its own tables and recomputes the seller
  // options' counters; nothing is deleted. The replay-only reset clears only
  // the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${owned.join(",")} TO supply_target_writer;
        GRANT SELECT,UPDATE ON checkout_marketplace_seller_options TO supply_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO supply_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO supply_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Checkout's Inventory subscription from its manifest; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = checkout.createServices(createProjectionAwarePool(target), {});
  const matches = checkout.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "inventory",
  );
  expect(matches).toHaveLength(1);
  expect(Object.keys(matches[0]!.handlers)).toEqual(handlerOrder);
  expect(matches[0]!.eventTypes).toEqual(eventTypes);
  expect(matches[0]!.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("checkout", target, source, matches[0]!);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 1,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = checkout.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "checkout",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...checkout,
          eventSubscriptions: checkout.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the inventory supply lease");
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
async function supply(db: PgQueryable) {
  const rows = async (sql: string) => (await db.query(sql)).rows;
  return {
    locations: await rows(
      `SELECT storage_location_id,account_id,name,ship_from_code,ship_from_address::text AS ship_from_address,is_archived,
        updated_at::text AS updated_at FROM checkout_supply_locations ORDER BY storage_location_id`,
    ),
    items: await rows(
      `SELECT item_id,account_id,catalog_catalog_item_id,product_id,selected_options::text AS selected_options,
        graded_card::text AS graded_card,storage_location_id,total_quantity,last_stream_version,updated_at::text AS updated_at
        FROM checkout_supply_items ORDER BY item_id`,
    ),
    holds: await rows(
      `SELECT hold_id,item_id,quantity,status,released_at::text AS released_at,last_stream_version,updated_at::text AS updated_at
        FROM checkout_supply_holds ORDER BY hold_id`,
    ),
    options: await rows(
      "SELECT listing_id,inventory_item_id,supply_total_quantity,active_held_quantity FROM checkout_marketplace_seller_options ORDER BY listing_id",
    ),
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
  const dir = await mkdtemp(join(tmpdir(), "inventory-supply-runner-"));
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
        if (!(await done)) throw new Error("inventory supply runner exited without receipt");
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
  "replays stored Inventory supply facts natively with the incumbent's tables, seller option counters, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing inventory supply fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_supply_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function append(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const item = (id: string) => "inventory.item-" + id;
      const hold = (id: string) => "inventory.hold-" + id;
      const location = (id: string) => "inventory.storage-location-" + id;
      const created = (id: string, extra: JsonObject = {}): JsonObject => ({
        itemId: id,
        accountId: "acc_seller",
        catalogItemId: "cat_1",
        productId: "prd_1",
        selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
        gradedCard: null,
        storageLocationId: "loc_1",
        totalQuantity: 5,
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "supply-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "supply-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      // Seller option rows the marketplace listing options group owns; the
      // recompute writes their counters. lst_none names an item with no supply.
      for (const db of [native, inc])
        await db.query(
          `INSERT INTO checkout_marketplace_seller_options (listing_id,seller_account_id,product_id,catalog_catalog_item_id,price_amount,
            listing_quantity_cap,status,updated_at,inventory_item_id) VALUES
            ('lst_1a','acc_seller','prd_1','cat_1',1,5,'active',now(),'itm_1'),
            ('lst_1b','acc_seller','prd_1','cat_1',2,5,'active',now(),'itm_1'),
            ('lst_2','acc_seller','prd_2','cat_1',3,5,'active',now(),'itm_2'),
            ('lst_none','acc_seller','prd_3','cat_1',4,5,'active',now(),'itm_none')`,
        );
      async function parity() {
        expect(await supply(native)).toEqual(await supply(inc));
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
        // Locations with an address object, an absent one, a string and a
        // number-bound code; an update and an archive. Items with options that
        // are not a list, a graded card that is an array, a string or an
        // object, numbers bound through String and a later creation replacing
        // the row; an adjustment, and an older creation on another stream the
        // version guard keeps out. Holds placed, converted, extended, released
        // and expired, each recomputing the counters on every seller option
        // naming the item; a release of an unknown hold; a hold on an empty
        // item id; an order's units that ship, leaving the total and then their
        // hold; and a type outside the subscription.
        await append(location("loc_1"), "inventory.storage-location.created", {
          storageLocationId: "loc_1",
          accountId: "acc_seller",
          name: "Shelf",
          shipFromCode: 42,
          shipFromAddress: { line1: "1 Main", zip: 1.0, nested: { big: 12345678901234567890, s: 'q"\u00e9\n' } },
        });
        await append(location("loc_2"), "inventory.storage-location.created", {
          storageLocationId: "loc_2",
          accountId: "acc_seller",
          name: "Bin",
          shipFromCode: "B",
        });
        await append(location("loc_1"), "inventory.storage-location.updated", {
          storageLocationId: "loc_1",
          name: true,
          shipFromCode: "A",
          shipFromAddress: "street",
        });
        await append(location("loc_2"), "inventory.storage-location.archived", { storageLocationId: "loc_2" });
        await append(item("itm_1"), "inventory.item.created", created("itm_1"));
        await append(
          item("itm_2"),
          "inventory.item.created",
          created("itm_2", { selectedOptions: { a: 1 }, gradedCard: [9, "psa"], totalQuantity: "4", accountId: null }),
        );
        await append(
          item("itm_2"),
          "inventory.item.created",
          created("itm_2", { gradedCard: { grader: "PSA", grade: 9.5 }, catalogItemId: 7, totalQuantity: 6 }),
        );
        await append(item("itm_3"), "inventory.item.created", created("itm_3", { gradedCard: "slab" }));
        await append(item("itm_1"), "inventory.item.adjusted", { itemId: "itm_1", quantityDelta: -2 });
        await append(item("itm_dup"), "inventory.item.created", created("itm_1", { totalQuantity: 99 }));
        await append(hold("hld_1"), "inventory.hold.placed", { holdId: "hld_1", itemId: "itm_1", quantity: 1 });
        await append(hold("hld_2"), "inventory.hold.placed", { holdId: "hld_2", itemId: "itm_1", quantity: "2" });
        await append(hold("hld_3"), "inventory.hold.placed", { holdId: "hld_3", itemId: "itm_2", quantity: 3 });
        await append(hold("hld_1"), "inventory.hold.extended", { holdId: "hld_1" });
        await append(hold("hld_3"), "inventory.hold.converted", { holdId: "hld_3" });
        await append(hold("hld_2"), "inventory.hold.released", {
          holdId: "hld_2",
          releasedAt: "2026-12-02T00:00:00.123456+05:30",
        });
        await append(hold("hld_3"), "inventory.hold.expired", { holdId: "hld_3", expiredAt: "2026-12-03 00:00:00" });
        await append(hold("hld_x"), "inventory.hold.released", { holdId: "hld_x", releasedAt: "2026-12-02T00:00:00Z" });
        await append(hold("hld_e"), "inventory.hold.placed", { holdId: "hld_e", itemId: "", quantity: 1 });
        await append(hold("hld_e"), "inventory.hold.released", { holdId: "hld_e", releasedAt: "2026-12-02T00:00:00Z" });
        await append(hold("hld_6"), "inventory.hold.placed", { holdId: "hld_6", itemId: "itm_2", quantity: 2 });
        await append(item("itm_2"), "inventory.item.adjusted", {
          itemId: "itm_2",
          quantityDelta: -2,
          reasonCode: "sale-consumed",
        });
        await append(hold("hld_6"), "inventory.hold.consumed", { holdId: "hld_6", consumedAt: "2026-12-04T00:00:00Z" });
        await append(item("itm_1"), "inventory.item.archived", { itemId: "itm_1" });
        note("a", await probe());
        await ts();
        await parity();
        const options = (await supply(native)).options;
        expect(options).toEqual([
          { listing_id: "lst_1a", inventory_item_id: "itm_1", supply_total_quantity: 3, active_held_quantity: 1 },
          { listing_id: "lst_1b", inventory_item_id: "itm_1", supply_total_quantity: 3, active_held_quantity: 1 },
          { listing_id: "lst_2", inventory_item_id: "itm_2", supply_total_quantity: 4, active_held_quantity: 0 },
          {
            listing_id: "lst_none",
            inventory_item_id: "itm_none",
            supply_total_quantity: null,
            active_held_quantity: null,
          },
        ]);
        console.info("a: locations, items, adjustments and holds with their counters, guards and shapes");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append(hold("hld_4"), "inventory.hold.placed", { holdId: "hld_4", itemId: "itm_2", quantity: 2 });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "supply-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "supply-incumbent" });
        await append(item("itm_2"), "inventory.item.adjusted", { itemId: "itm_2", quantityDelta: 1 });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "supply-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "supply-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 with the incumbent's rows");

        // An operator's rebuild replays even a current group over its rows.
        const rows = await supply(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await supply(native)).toEqual(rows);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A null name (NOT NULL), a fractional adjustment into an integer, a
        // non-numeric quantity and an invalid release time fail in PostgreSQL
        // on both sides and quarantine their streams, deferring a stream's
        // later facts, while another stream keeps moving.
        await append(location("loc_3"), "inventory.storage-location.created", {
          storageLocationId: "loc_3",
          accountId: "acc_seller",
          name: null,
          shipFromCode: "C",
        });
        await append(location("loc_3"), "inventory.storage-location.archived", { storageLocationId: "loc_3" });
        await append(item("itm_1"), "inventory.item.adjusted", { itemId: "itm_1", quantityDelta: 1.5 });
        await append(item("itm_4"), "inventory.item.created", created("itm_4", { totalQuantity: "many" }));
        await append(hold("hld_1"), "inventory.hold.released", { holdId: "hld_1", releasedAt: "not a date" });
        await append(hold("hld_4"), "inventory.hold.extended", { holdId: "hld_4" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: item("itm_4") }));
        note("d-retry-none", await probe({ retry: item("itm_none") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "supply-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(item("itm_4"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // An array member: node-postgres binds a PostgreSQL array literal,
        // which the incumbent writes as text; the native runner stalls the
        // group without writing, and the incumbent applies it on handback.
        {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await append(hold("hld_5"), "inventory.hold.placed", {
            holdId: "hld_5",
            itemId: ["itm_2"],
            quantity: 1,
          });
          note("c-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await supply(native)).holds.map((r) => r.hold_id)).not.toContain("hld_5");
          note("c-incumbent", String((await ts(native, control, "supply-incumbent")).processed));
          note("c-resume", await probe());
          await ts();
          await parity();
          expect((await supply(native)).holds.find((r) => r.hold_id === "hld_5")).toMatchObject({
            item_id: '{"itm_2"}',
          });
        }
        // An object member bound into a text column: the incumbent writes its
        // JSON.stringify in the jsonb key order, which the native runner does
        // not reproduce, so it stalls without writing until a handback.
        {
          const at = await append(location("loc_4"), "inventory.storage-location.created", {
            storageLocationId: "loc_4",
            accountId: "acc_seller",
            name: { ab: 1, b: 2 },
            shipFromCode: "D",
          });
          note("c-object-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          expect((await supply(native)).locations.map((r) => r.storage_location_id)).not.toContain("loc_4");
          note("c-object-incumbent", String((await ts(native, control, "supply-incumbent")).processed));
          note("c-object-resume", await probe());
          await ts();
          await parity();
          expect((await supply(native)).locations.find((r) => r.storage_location_id === "loc_4")).toMatchObject({
            // jsonb keeps shorter keys first; a lexical order would put "ab" first.
            name: '{"b":2,"ab":1}',
          });
        }
        console.info("c: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the array fact in
        // the history: both replay and complete no rebuild. The native replay
        // stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "supply-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // Replay-only keeps the rows the handback wrote on both sides.
        expect(await supply(native)).toEqual(await supply(inc));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type outside the subscription is read but not applied.
        "a=applied 24 23",
        "b-incumbent=1",
        "b-native=applied 26 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 26 0",
        "g-steps=reset,completed",
        "g-after=applied 26 0",
        "d=applied 32 6",
        'd-blocked=[["inventory.hold-hld_1",0],["inventory.item-itm_1",0],["inventory.item-itm_4",0],["inventory.storage-location-loc_3",1]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        // A stalled fact fails the pass; nothing past it commits.
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 33 0",
        "c-object-native=page refused",
        "c-object-incumbent=1",
        "c-object-resume=applied 34 0",
        // The native replay stalls at the stored array fact (a refused page).
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'checkout.checkout-inventory-supply-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);

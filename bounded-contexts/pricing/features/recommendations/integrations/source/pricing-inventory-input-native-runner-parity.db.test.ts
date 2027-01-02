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
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../../index";

const name = "pricing_inventory_input_runner_parity";
const projection = "pricing-inventory-input-projection";
const key = projection + ":inventory:v3";
const leaseName = "projection-group:pricing." + projection;
// The manifest subscription's order.
const eventTypes = [
  "inventory.item.created",
  "inventory.item.adjusted",
  "inventory.external-channel-sale.recorded",
  "inventory.item.offline-sale-recorded",
  "inventory.hold.placed",
  "inventory.hold.converted",
  "inventory.hold.extended",
  "inventory.hold.released",
  "inventory.hold.expired",
  "inventory.hold.consumed",
];
const roles = [
  "pricing_inventory_input_source_reader",
  "pricing_inventory_input_target_writer",
  "pricing_inventory_input_lease_writer",
] as const;
const schemas = [
  "pricing_inventory_input_events",
  "pricing_inventory_input_native",
  "pricing_inventory_input_control",
  "pricing_inventory_input_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_INVENTORY_INPUT_RUNNER_URL,
    marker = process.env.PRICING_INVENTORY_INPUT_RUNNER_MARKER,
    binary = process.env.PRICING_INVENTORY_INPUT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_INVENTORY_INPUT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_inventory_input_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_inventory_input_runner_parity$/u.test(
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
    throw new Error("invalid pricing inventory input runner fixture");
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
          [name, "pricing-inventory-input-runner-parity:" + marker, roles, major],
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
  // Pricing's full schema: the four inventory input tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO pricing_inventory_input_source_reader",
  );
  // A pass inserts and updates the four tables; replay-only recovery
  // truncates nothing. The reset clears the subscription's ledger, checkpoint
  // and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON pricing_inventory_item_inputs,pricing_inventory_hold_inputs,pricing_own_sale_observations,pricing_inventory_acquisition_lots TO pricing_inventory_input_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO pricing_inventory_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO pricing_inventory_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO pricing_inventory_input_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO pricing_inventory_input_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Pricing's inventory input subscription from its manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const matches = pricingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "pricing.inventory-input-projection",
    handlerKind: "projection",
    sourceContextName: "inventory",
    subscriptionVersion: 3,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("pricing", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...pricingModule,
          eventSubscriptions: pricingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the pricing inventory input lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='inventory' AND subscription_version=3`,
    [key, projection],
  );
  return rows[0];
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return { checkpoints: rows, generation: await generation(db) };
}
// Every column of the four tables, amounts and times as the server renders them.
async function rows(db: PgQueryable) {
  const all = async (sql: string) => (await db.query(sql)).rows;
  return {
    items: await all(
      `SELECT item_id,seller_account_id,catalog_catalog_item_id,product_id,total_quantity,acquisition_cost_amount::text AS cost,
        acquisition_cost_currency_code AS currency,updated_at::text AS updated_at,last_stream_version FROM pricing_inventory_item_inputs ORDER BY item_id`,
    ),
    holds: await all(
      `SELECT hold_id,item_id,seller_account_id,quantity,status,released_at::text AS released_at,updated_at::text AS updated_at,last_stream_version
        FROM pricing_inventory_hold_inputs ORDER BY hold_id`,
    ),
    sales: await all(
      `SELECT sale_event_id,seller_account_id,inventory_item_id,catalog_catalog_item_id,product_id,source,provider_key,offline_channel,requested_quantity,
        applied_quantity,unit_price_amount::text AS unit,currency_code,shipping_collected_amount::text AS shipping,channel_fee_amount::text AS fee,
        sold_at::text AS sold_at,recorded_at::text AS recorded_at,sale_at::text AS sale_at,updated_at::text AS updated_at
        FROM pricing_own_sale_observations ORDER BY recorded_at,sale_event_id`,
    ),
    lots: await all(
      `SELECT account_id,inventory_item_id,event_stream_version,quantity,occurrence_kind,acquired_at::text AS acquired_at,occurrence_source,
        last_source_event_id,last_source_event_recorded_at::text AS recorded_at FROM pricing_inventory_acquisition_lots ORDER BY account_id,inventory_item_id,event_stream_version`,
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
      [projection],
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
  const dir = await mkdtemp(join(tmpdir(), "pricing-inventory-input-runner-"));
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
        if (!(await done)) throw new Error("pricing inventory input runner exited without receipt");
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
  "replays stored Inventory facts into Pricing's inventory inputs, own sales and acquisition lots natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing pricing inventory input fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      // After every acquisition but q3's, since none may be later than the command that tells of it.
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity(Date.UTC(2026, 11, 1)) });
      const audit = (forAccountId: string) =>
        ({
          tenantId: "tnt_pricing_inventory_input_fixture",
          audit: { performedByUserId: "usr_audit", forAccountId },
        }) as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, forAccountId = "acc_fixture") {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: audit(forAccountId),
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const item = (id: string) => "inventory.item-" + id;
      const hold = (id: string) => "inventory.hold-" + id;
      const created = (id: string, data: Record<string, unknown> = {}, streamId = item(id)) =>
        appendTo(streamId, "inventory.item.created", {
          itemId: id,
          accountId: "acc_1",
          catalogItemId: "ci_" + id,
          productId: "p_" + id,
          totalQuantity: 3,
          ...data,
        } as JsonObject);
      const adjusted = (id: string, quantityDelta: unknown, data: Record<string, unknown> = {}, streamId = item(id)) =>
        appendTo(streamId, "inventory.item.adjusted", { itemId: id, quantityDelta, ...data } as JsonObject);
      const placed = (id: string, itemId: string, quantity: unknown = 1) =>
        appendTo(hold(id), "inventory.hold.placed", { holdId: id, itemId, accountId: "acc_1", quantity } as JsonObject);
      const holdEvent = (id: string, type: string, data: Record<string, unknown> = {}) =>
        appendTo(hold(id), "inventory.hold." + type, { holdId: id, ...data } as JsonObject);
      const externalSale = (id: string, itemId: string, data: Record<string, unknown> = {}, streamId = item(itemId)) =>
        appendTo(streamId, "inventory.external-channel-sale.recorded", {
          accountId: "acc_1",
          inventoryItemId: itemId,
          saleKey: { providerKey: "ebay", externalSaleId: id },
          requestedQuantity: 2,
          result: { appliedQuantity: 1 },
          unitPriceAmount: "4.505",
          currencyCode: "usd",
          ...data,
        } as JsonObject);
      const offlineSale = (
        itemId: string,
        data: Record<string, unknown> = {},
        forAccountId = "acc_1",
        streamId = item(itemId),
      ) =>
        appendTo(
          streamId,
          "inventory.item.offline-sale-recorded",
          { itemId, channel: "card-show", quantity: 1, salePriceAmount: 3, ...data } as JsonObject,
          forAccountId,
        );
      const occurred = (occurredAt: string, source = "seller-supplied") => ({
        acquisitionOccurrence: { kind: "occurred", occurredAt, source },
      });
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "pricing-inventory-input-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "pricing-inventory-input-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "pricing-inventory-input-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await reached(native)).toEqual(await reached(inc));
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
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // itm_a has a cost and a seller-supplied occurrence with an offset and
        // a fraction, a positive adjustment (its lot binds the input row's
        // account), a negative one and a whole-number float. itm_b has no
        // cost or occurrence (an unknown lot). itm_c records an explicit
        // unknown occurrence and an import-supplied adjustment. Holds are
        // placed, converted, extended, released and expired; one release
        // arrives before its placement. One ends as its unit ships and leaves
        // itm_b's total, which adds no lot. Two external sales (one for an item
        // Pricing never saw, binding no catalog item) and an offline sale under
        // a different audit account. Another Inventory type passes by.
        await created("itm_a", {
          acquisitionCostAmount: "1.255",
          acquisitionCostCurrencyCode: "usd",
          ...occurred("2026-11-30T10:00:00.12345+02:00"),
        });
        await created("itm_b");
        await created("itm_c", { totalQuantity: 2.0, acquisitionOccurrence: { kind: "unknown" } });
        await adjusted("itm_a", 2);
        await adjusted("itm_a", -4);
        await adjusted("itm_c", 1, occurred("2026-11-29T00:00:00Z", "import-supplied"));
        await placed("h1", "itm_a", 2);
        await holdEvent("h1", "converted");
        await placed("h2", "itm_a");
        await holdEvent("h2", "extended", { expiresAt: "2026-12-09T00:00:00Z" });
        await holdEvent("h2", "released", { releasedAt: "2026-12-02T10:00:00Z" });
        await holdEvent("h3", "released", { releasedAt: "2026-12-02T11:00:00Z" });
        await placed("h3", "itm_b", "3");
        await holdEvent("h3", "expired", { expiredAt: "2026-12-03T09:30:00+02:00" });
        await externalSale("s1", "itm_a", {
          soldAt: "2026-12-01T12:00:00Z",
          shippingCollectedAmount: 1.5,
          channelFeeAmount: "0.30",
        });
        await externalSale("s2", "itm_unknown", { unitPriceAmount: null, currencyCode: undefined });
        await offlineSale("itm_b", {}, "acc_offline");
        await placed("h4", "itm_b");
        await adjusted("itm_b", -1, { reasonCode: "sale-consumed" });
        await holdEvent("h4", "consumed", { consumedAt: "2026-12-04T00:00:00Z" });
        await appendTo(item("itm_a"), "inventory.item.renamed", { itemId: "itm_a" });
        note("a", await probe());
        await ts("a");
        await parity();
        const a = await rows(native);
        expect(a.lots.map((l) => [l.inventory_item_id, l.event_stream_version, l.quantity, l.occurrence_kind])).toEqual(
          [
            ["itm_a", 1, 3, "occurred"],
            ["itm_a", 2, 2, "unknown"],
            ["itm_b", 1, 3, "unknown"],
            ["itm_c", 1, 2, "unknown"],
            ["itm_c", 2, 1, "occurred"],
          ],
        );
        expect(a.sales.map((s) => [s.seller_account_id, s.source, s.catalog_catalog_item_id])).toEqual([
          ["acc_1", "external-channel", "ci_itm_a"],
          ["acc_1", "external-channel", null],
          ["acc_offline", "offline", "ci_itm_b"],
        ]);
        console.info("a: inputs, lots, holds, sales and the stored audit account");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await adjusted("itm_b", 1);
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "pricing-inventory-input-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await holdEvent("h1", "released", { releasedAt: "2026-12-05T00:00:00Z" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "pricing-inventory-input-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. Replayed lots match their
        // stored source events, so they persist again.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // Economics' throws and PostgreSQL's rejections, each on its own
        // stream: a zero quantity after its input row (rolled back with it),
        // an adjustment of an item Pricing never saw (no account binding), an
        // occurrence later than the command, a lot that conflicts with an
        // earlier one for the same stream version, a sale key of null, an
        // offline channel and a hold quantity the table refuses, and an audit
        // account of blanks. A later fact on q1's stream is deferred. Each
        // quarantines its stream while itm_a keeps moving.
        await created("q1", { totalQuantity: 0 });
        await adjusted("q1", 1);
        await adjusted("q2", 1);
        await created("q3", occurred("2999-01-01T00:00:00Z"));
        await created("itm_a", { totalQuantity: 5 }, item("q4"));
        await externalSale("s3", "itm_a", { saleKey: null }, item("q5"));
        await offlineSale("itm_a", { channel: "flea-market" }, "acc_1", item("q6"));
        await placed("q7", "itm_a", -1);
        await offlineSale("itm_c", {}, " ", item("q8"));
        await adjusted("itm_a", 1);
        note("d", await probe());
        await ts("d");
        await parity();
        const d = await rows(native);
        expect(d.items.map((r) => r.item_id)).not.toContain("q1");
        // itm_a's later adjustment applied: its lot and quantity moved.
        expect(
          d.lots.filter((l) => l.inventory_item_id === "itm_a").map((l) => [l.event_stream_version, l.quantity]),
        ).toEqual([
          [1, 3],
          [2, 2],
          [6, 1],
        ]);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: item("q2") }));
        note("d-retry-none", await probe({ retry: item("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "pricing-inventory-input-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(item("q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: Economics' throws and PostgreSQL's rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type filter passes over one fact.
        "a=applied 21 20",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 23 1",
        "r=applied 23 22",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 23 0",
        "g-steps=reset,completed",
        "g-after=applied 23 0",
        // Eight throws and rejections, the adjustment q1 defers and itm_a's adjustment.
        "d=applied 33 10",
        'd-blocked=[["inventory.hold-q7",0],["inventory.item-q1",1],["inventory.item-q2",0],["inventory.item-q3",0],["inventory.item-q4",0],["inventory.item-q5",0],["inventory.item-q6",0],["inventory.item-q8",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'pricing.pricing-inventory-input-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

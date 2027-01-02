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
import { notificationOutboxSchemaSql } from "@chase-sets/notification-outbox";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as discovery } from "../../../../index";
import { discoveryMarketSchemaSql } from "../../../../support/market-support/schema";
import { fixtureCaPath } from "../../../search/read-model/native-suggestion-probe.test-support";
import { discoveryProductAlertSchemaSql } from "../../read-model/schema";

const name = "notify_runner_parity";
const identity = "discovery-product-alert-notification-projection";
const key = identity + ":marketplace:v2";
const leaseName = "projection-group:discovery." + identity;
const roles = ["notify_source_reader", "notify_target_writer", "notify_lease_writer"] as const;
const schemas = ["notify_events", "notify_native", "notify_control", "notify_incumbent", "incumbent_control"] as const;
const eventTypes = [
  "marketplace.seller-listing-availability.offers-disabled",
  "marketplace.seller-listing-availability.offers-enabled",
  "marketplace.listing.created",
  "marketplace.listing.price-updated",
  "marketplace.listing.quantity-cap-updated",
  "marketplace.listing.published",
  "marketplace.listing.paused",
  "marketplace.listing.auto-unlisted",
  "marketplace.listing.operator-unlisted",
  "marketplace.listing.withdrawn",
  "marketplace.offer.submitted",
  "marketplace.offer.price-updated",
  "marketplace.offer.paused",
  "marketplace.offer.resumed",
  "marketplace.offer.withdrawn",
  "marketplace.offer.accepted",
];

function configuration() {
  const url = process.env.DISCOVERY_NOTIFY_RUNNER_URL,
    marker = process.env.DISCOVERY_NOTIFY_RUNNER_MARKER,
    binary = process.env.DISCOVERY_NOTIFY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.DISCOVERY_NOTIFY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/notify_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/notify_runner_parity$/u.test(url)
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
    throw new Error("invalid notification runner fixture");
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
          [name, "notify-runner-parity:" + marker, roles, major],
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
  const targetSql = [notificationOutboxSchemaSql, discoveryMarketSchemaSql, discoveryProductAlertSchemaSql].join(
    "\n\n",
  );
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql({ schemaSql: targetSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO notify_source_reader",
  );
  // The replay-only group never deletes an owned row; it reads alerts and
  // accounts other groups own and appends to the shared notification outbox.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON discovery_product_alert_market_activity,discovery_product_alert_offer_suppression TO notify_target_writer;
        GRANT SELECT,INSERT ON discovery_product_alert_match_notifications TO notify_target_writer;
        GRANT SELECT ON discovery_product_alert_pages,discovery_market_accounts TO notify_target_writer;
        GRANT SELECT,INSERT,UPDATE ON notification_outbox TO notify_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO notify_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO notify_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO notify_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO notify_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The cross-context subscription the worker builds from the manifest, with the
// services' own notification outbox, reading Marketplace's store.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(target), {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (s) => s.projectionName === identity && s.sourceContextName === "marketplace",
  );
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  // The incumbent reads every stream of these types: no prefix filter.
  expect(subscription.streamPrefixes).toBeUndefined();
  expect([...(subscription.eventTypes ?? [])].sort()).toEqual([...eventTypes].sort());
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("discovery", target, source, subscription);
  expect(runner).toMatchObject({
    checkpointKey: key,
    subscriptionVersion: 2,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const groups = discovery.buildProjectionGroups(services).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "discovery",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...discovery,
          eventSubscriptions: discovery.eventSubscriptions?.filter((s) => s.projectionName === identity),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the notification lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=2`,
    [key, identity],
  );
  return rows[0];
}
// Owned rows with amounts and timestamps as the server renders them.
async function owned(db: PgQueryable) {
  const rows = async (sql: string) => (await db.query(sql)).rows;
  return {
    activity: await rows(
      `SELECT activity_id,market_side,owner_account_id,catalog_catalog_item_id,product_id,selected_options::text AS selected_options,
        item_title,item_subtitle,product_summary,price_amount::text AS price_amount,price_currency_code,source_stream_version,quantity,status,
        created_at::text AS created_at,updated_at::text AS updated_at FROM discovery_product_alert_market_activity ORDER BY activity_id`,
    ),
    suppression: await rows("SELECT * FROM discovery_product_alert_offer_suppression ORDER BY account_id"),
    matches: await rows(
      "SELECT alert_id,activity_id,match_key,source_global_position,notified_at::text AS notified_at FROM discovery_product_alert_match_notifications ORDER BY alert_id,activity_id,match_key",
    ),
  };
}
// Every outbox column in insertion order. The outbox stamps its own clock, so
// those three timestamps are checked for agreement, not equality across runs.
async function outbox(db: PgQueryable) {
  return (
    await db.query(
      `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position::text AS source_global_position,source_occurred_at::text AS source_occurred_at,projection_name,status,attempt_count,
        max_attempts,claim_owner_id,claimed_until,last_error,provider_name,provider_message_id,accepted_at,sent_at,
        (next_attempt_at=created_at AND created_at=updated_at AND created_at > now() - interval '10 minutes') AS stamped
        FROM notification_outbox ORDER BY outbox_id`,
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
// runner records a fixed rejection, the incumbent the thrown message.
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

// Alerts and accounts other groups own, seeded identically on both targets.
async function seed(db: PgQueryable) {
  const alert = (
    id: string,
    account: string,
    side: string,
    product: string,
    threshold: string | null,
    code: string | null,
    status = "active",
  ) =>
    db.query(
      `INSERT INTO discovery_product_alert_pages (alert_id,account_id,market_side,catalog_catalog_item_id,product_id,product_summary,threshold_amount,threshold_currency_code,status,created_at,updated_at)
        VALUES ($1,$2,$3,'cat_x',$4,NULL,$5,$6,$7,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`,
      [id, account, side, product, threshold, code, status],
    );
  await alert("pa_any", "acc_buyer", "listing", "prd_1", null, null);
  await alert("pa_under", "acc_cheap", "listing", "prd_1", "10.00", "USD");
  await alert("pa_own", "acc_seller", "listing", "prd_1", null, null);
  await alert("pa_paused", "acc_buyer", "listing", "prd_1", null, null, "paused");
  await alert("pa_eur", "acc_euro", "listing", "prd_3", "10.00", "EUR");
  await alert("pa_demand", "acc_seller", "offer", "prd_1", "5.00", "USD");
  await alert("pa_plain", "acc_buyer", "listing", "prd_2", null, null);
  for (const [account, status, availability] of [
    ["acc_seller", "active", "available"],
    ["acc_away", "active", "unavailable"],
    ["acc_gone", "suspended", "available"],
  ])
    await db.query(
      "INSERT INTO discovery_market_accounts (account_id,status,seller_listing_availability_status) VALUES ($1,$2,$3)",
      [account, status, availability],
    );
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "notify-runner-"));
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
      const probe = async (input: ProbeInput) => {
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
        if (!(await done)) throw new Error("notification runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({})).toBe("pass refused");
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
  "replays stored Marketplace facts natively with the incumbent's activity, matches, outbox, ledger, quarantine and recovery",
  async () => {
    if (!config) throw new Error("missing notification fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_notify_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(
        streamId: string,
        eventType: string,
        payload: JsonObject,
        extra: { traceId?: string; occurredAt?: string } = {},
      ) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: (extra.traceId ? { ...context, trace: { traceId: extra.traceId } } : context) as EventStoreContext,
          events: [{ eventType, payload, ...(extra.occurredAt ? { occurredAt: extra.occurredAt } : {}) }] as never,
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const listing = (id: string, type: string, payload: JsonObject = {}, extra = {}) =>
        appendTo("marketplace.listing-" + id, "marketplace.listing." + type, payload, extra);
      const offer = (id: string, type: string, payload: JsonObject = {}, extra = {}) =>
        appendTo("marketplace.offer-" + id, "marketplace.offer." + type, payload, extra);
      const created = (id: string, extra: JsonObject = {}): JsonObject => ({
        listingId: id,
        accountId: "acc_seller",
        catalogItemId: "cat_1",
        productId: "prd_1",
        selectedOptions: [{ dimension: "finish", value: "foil" }, { nested: { n: 0.30000000000000004 } }],
        itemTitle: "Bulbasaur",
        itemSubtitle: "Base Set",
        productSummary: "Holo",
        priceAmount: "12.00",
        priceCurrencyCode: "USD",
        quantityCap: 2,
        ...extra,
      });
      const submitted = (id: string, extra: JsonObject = {}): JsonObject => ({
        offerId: id,
        buyerAccountId: "acc_bidder",
        catalogItemId: "cat_1",
        productId: "prd_1",
        itemTitle: "Bulbasaur",
        productSummary: "Holo",
        priceAmount: "6.00",
        priceCurrencyCode: "USD",
        quantityRequested: 1,
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "notify-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const) {
        await seed(db);
        await leased(c, "notify-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      }
      async function parity() {
        expect(await owned(native)).toEqual(await owned(inc));
        const [n, i] = [await outbox(native), await outbox(inc)];
        expect(n).toEqual(i);
        expect(n.every((row) => row.stamped)).toBe(true);
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe({}));
        // A listing's lifecycle: a draft never notifies; publishing notifies the
        // open alert; a price crossing notifies the threshold alert; going out
        // of stock and back finds both matches already recorded. The owner, a
        // paused alert and another product never hear.
        await listing("lst_1", "created", created("lst_1"));
        await listing("lst_1", "published", {}, { traceId: "trc_publish", occurredAt: "2025-06-01T12:00:00.123Z" });
        await listing("lst_1", "price-updated", { priceAmount: "9.50", priceCurrencyCode: "USD" });
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 0 });
        await listing("lst_1", "quantity-cap-updated", {});
        await listing("lst_1", "quantity-cap-updated", { quantityCap: 3 });
        // An id from the stream, an unavailable seller and a suspended one.
        const fallback = created("lst_2", { accountId: "acc_away" });
        delete fallback.listingId;
        await listing("lst_2", "created", fallback);
        await listing("lst_2", "published");
        await listing("lst_3", "created", created("lst_3", { accountId: "acc_gone" }));
        await listing("lst_3", "published");
        // Updates to a listing never created return before reading any field,
        // including one this port would refuse.
        await listing("lst_ghost", "paused");
        await listing("lst_ghost", "price-updated", { priceAmount: 12 });
        // Default title and summary, a grouped amount PostgreSQL pads.
        await listing(
          "lst_4",
          "created",
          created("lst_4", { productId: "prd_2", itemTitle: null, productSummary: null, priceAmount: "1234567" }),
        );
        await listing("lst_4", "published");
        // Demand: an Offer notifies the seller's demand alert, Away silences a
        // second Offer, and lifecycle updates never notify.
        await offer("off_1", "submitted", submitted("off_1"), { traceId: "trc_offer" });
        await appendTo(
          "marketplace.seller-listing-availability-acc_bidder",
          "marketplace.seller-listing-availability.offers-disabled",
          { accountId: "acc_bidder" },
        );
        await offer("off_2", "submitted", submitted("off_2"));
        await appendTo(
          "marketplace.seller-listing-availability-acc_bidder",
          "marketplace.seller-listing-availability.offers-enabled",
          { accountId: "acc_bidder" },
        );
        await offer("off_1", "paused");
        await offer("off_1", "resumed");
        await offer("off_1", "price-updated", { priceAmount: "7.00" });
        await offer("off_1", "accepted");
        await listing("lst_1", "renamed");
        note("a", await probe({}));
        await ts();
        await parity();
        console.info(
          "outbox",
          JSON.stringify((await outbox(native)).map((r) => [r.delivery_id, r.correlation_id, r.message_json])),
        );
        console.info("a: lifecycle, thresholds, owners, accounts, Away, demand and defaults");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await listing("lst_4", "price-updated", { priceAmount: "1200000.00", priceCurrencyCode: "USD" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "notify-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "notify-incumbent" });
        await listing("lst_1", "withdrawn");
        const handedBack = await token(control);
        note("b-native", await probe({}));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "notify-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker after activity rows were lost: the native step
        // replays the group, restoring the rows without a second notification. An
        // alert made since hears nothing of the listings from before it. The
        // incumbent's rebuild over the same loss leaves the same.
        const settled = { owned: await owned(native), outbox: await outbox(native) };
        for (const db of [native, inc]) {
          await db.query("DELETE FROM discovery_product_alert_market_activity WHERE activity_id IN ('lst_1','lst_4')");
          await db.query(
            `INSERT INTO discovery_product_alert_pages (alert_id,account_id,market_side,catalog_catalog_item_id,product_id,status,created_at,updated_at)
              VALUES ('pa_later','acc_later','listing','cat_x','prd_2','active',now(),now())`,
          );
        }
        await leased(otherControl, "notify-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const steps: string[] = [];
        for (let i = 0; i < 8 && !["completed", "current", "recovery refused"].includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        note("c-steps", steps.join(","));
        expect({ owned: await owned(native), outbox: await outbox(native) }).toEqual(settled);
        note("c-current", await probe({ step: "recover" }));
        note("c-after", await probe({}));
        await parity();
        console.info(
          "c: lost marker reset and replay restores rows, sends nothing twice and nothing old to a new alert",
        );

        // Port-only refusals stall the native group without writing; the
        // incumbent applies the fact on handback and the native runner resumes.
        async function stallAndHandBack(label: string, write: () => Promise<number>) {
          const before = await ledger(native);
          const at = await write();
          note(label + "-native", await probe({}));
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, before.length)).toEqual(before);
          expect(stalled.slice(before.length)).toMatchObject([{ global_position: String(at), status: "transient" }]);
          expect((await quarantineDetail(native)).blocked).toEqual([]);
          note(label + "-incumbent", String((await ts(native, control, "notify-incumbent")).processed));
          note(label + "-resume", await probe({}));
          await ts();
          await parity();
        }
        // A numeric amount node-postgres sends as the number's text.
        await stallAndHandBack("d", () => listing("lst_5", "created", created("lst_5", { priceAmount: 12.5 })));
        // A currency this port has no symbol for, rendered on a match.
        await listing(
          "lst_6",
          "created",
          created("lst_6", { productId: "prd_3", priceAmount: "8.00", priceCurrencyCode: "EUR" }),
        );
        note("d2-created", await probe({}));
        await stallAndHandBack("d2", () => listing("lst_6", "published"));
        expect((await outbox(native)).some((r) => String(r.message_json).includes("€8.00"))).toBe(true);
        console.info("d: port-only refusals stall the native group; the incumbent applies them on handback");

        // A catalog item id the link builder refuses (after the match row is
        // written), an amount numeric rejects and a negative quantity the CHECK
        // rejects quarantine their streams on both sides; another moves on.
        await listing("lst_bad", "created", created("lst_bad", { productId: "prd_2", catalogItemId: "" }));
        await listing("lst_bad", "published");
        await listing("lst_amt", "created", created("lst_amt", { priceAmount: "lots" }));
        await listing("lst_neg", "created", created("lst_neg", { quantityCap: -1 }));
        await listing("lst_4", "paused");
        await listing("lst_bad", "paused");
        note("e", await probe({}));
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("e-retry", await probe({ retry: "marketplace.listing-lst_bad" }));
        note("e-retry-none", await probe({ retry: "marketplace.listing-none" }));
        note(
          "e-retry-incumbent",
          (
            await leased(otherControl, "notify-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream("marketplace.listing-lst_bad", ctx),
            )
          ).state,
        );
        await parity();
        console.info("e: rejections quarantine the same streams; retries match");
      });
      console.info("receipts", JSON.stringify(receipts), head);
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 23 22",
        "b-incumbent=1",
        "b-native=applied 25 1",
        "c-steps=reset,completed",
        "c-current=current",
        "c-after=applied 25 0",
        "d-native=page refused",
        "d-incumbent=1",
        "d-resume=applied 26 0",
        "d2-created=applied 27 1",
        "d2-native=page refused",
        "d2-incumbent=1",
        "d2-resume=applied 28 0",
        "e=applied 34 6",
        'e-blocked=[["marketplace.listing-lst_amt",0],["marketplace.listing-lst_bad",1],["marketplace.listing-lst_neg",0]]',
        "e-retry=still blocked",
        "e-retry-none=already resolved",
        "e-retry-incumbent=still-blocked",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

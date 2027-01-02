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

const name = "pricing_market_input_runner_parity";
const projection = "pricing-market-input-projection";
const key = projection + ":marketplace:v2";
const leaseName = "projection-group:pricing." + projection;
// The manifest subscription's order.
const eventTypes = [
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
const roles = [
  "pricing_market_input_source_reader",
  "pricing_market_input_target_writer",
  "pricing_market_input_lease_writer",
] as const;
const schemas = [
  "pricing_market_input_events",
  "pricing_market_input_native",
  "pricing_market_input_control",
  "pricing_market_input_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_MARKET_INPUT_RUNNER_URL,
    marker = process.env.PRICING_MARKET_INPUT_RUNNER_MARKER,
    binary = process.env.PRICING_MARKET_INPUT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_MARKET_INPUT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_market_input_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_market_input_runner_parity$/u.test(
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
    throw new Error("invalid pricing market input runner fixture");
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
          [name, "pricing-market-input-runner-parity:" + marker, roles, major],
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
  // Pricing's full schema: the market listing and offer inputs are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO pricing_market_input_source_reader",
  );
  // A pass upserts and updates listing and offer inputs; replay-only
  // recovery truncates nothing. The reset clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON pricing_market_listing_inputs,pricing_buyer_offer_inputs TO pricing_market_input_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO pricing_market_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO pricing_market_input_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO pricing_market_input_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO pricing_market_input_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Pricing's market input subscription from its manifest; the runner reads its source from a separate schema here so the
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
    subscriptionName: "pricing.market-input-projection",
    handlerKind: "projection",
    sourceContextName: "marketplace",
    subscriptionVersion: 2,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  // The handler map lists the offer status handlers first.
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
  if (!result.acquired) throw new Error("incumbent could not acquire the pricing market input lease");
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
// Every column, amounts and times as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT listing_id,seller_account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount::text AS price_amount,price_currency_code,
        quantity_cap,status,grading,created_at::text AS created_at,pause_reason,updated_at::text AS updated_at,last_stream_version
        FROM pricing_market_listing_inputs ORDER BY listing_id`,
    )
  ).rows;
}
async function offers(db: PgQueryable) {
  return (
    await db.query(
      `SELECT offer_id,buyer_account_id,seller_account_id,catalog_catalog_item_id,product_id,price_amount::text AS price_amount,price_currency_code,
        quantity_requested,status,accepted_at::text AS accepted_at,updated_at::text AS updated_at,last_stream_version
        FROM pricing_buyer_offer_inputs ORDER BY offer_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "pricing-market-input-runner-"));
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
        if (!(await done)) throw new Error("pricing market input runner exited without receipt");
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
  "replays stored Marketplace listing and offer facts into Pricing's market inputs natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing pricing market input fixture");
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
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_pricing_market_input_fixture",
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
      const listingStream = (id: string) => "marketplace.listing-" + id;
      const offerStream = (id: string) => "marketplace.offer-" + id;
      const at = (minute: number) => `2026-12-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
      const listing = (kind: string, id: string, data: Record<string, unknown> = {}, streamId = listingStream(id)) =>
        appendTo(streamId, "marketplace.listing." + kind, { listingId: id, ...data } as JsonObject);
      const created = (id: string, data: Record<string, unknown> = {}, streamId = listingStream(id)) =>
        listing(
          "created",
          id,
          {
            accountId: "acc_seller",
            catalogItemId: "cat_1",
            productId: "prd_1",
            priceAmount: "10.00",
            priceCurrencyCode: "USD",
            quantityCap: 3,
            ...data,
          },
          streamId,
        );
      const offer = (kind: string, id: string, data: Record<string, unknown> = {}, streamId = offerStream(id)) =>
        appendTo(streamId, "marketplace.offer." + kind, data as JsonObject);
      const offerFacts = (id: string, data: Record<string, unknown> = {}) => ({
        offerId: id,
        buyerAccountId: "acc_buyer",
        catalogItemId: "cat_1",
        productId: "prd_1",
        priceAmount: "8.00",
        quantityRequested: 1,
        ...data,
      });
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "pricing-market-input-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "pricing-market-input-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "pricing-market-input-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      const state = async (db: PgQueryable) => ({ listings: await rows(db), offers: await offers(db) });
      async function parity() {
        expect(await state(native)).toEqual(await state(inc));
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
        // lst_a is repriced (a number amount), capped (a text cap), published,
        // paused without a reason, published again and paused for a reason.
        // lst_b is graded and withdrawn. lst_c is repriced before it exists
        // (touching nothing), then created with an amount the column rounds.
        // A creation of lst_a on another stream carries an older version and
        // changes nothing. lst_d is removed after reports, and lst_e, paused
        // for a reason, is removed by an operator, whose reason is not a pause
        // reason. Offers: off_1 is repriced, paused, resumed and
        // accepted; off_2 withdrawn; off_3 accepted without a submission; a
        // status for a missing offer touches nothing, and a status reads the
        // payload's offer, not the stream's. Other types pass by.
        await created("lst_a", { inventoryItemId: "inv_1", gradedCard: null });
        await listing("price-updated", "lst_a", { priceAmount: 15.25, priceCurrencyCode: null });
        await listing("quantity-cap-updated", "lst_a", { quantityCap: "5" });
        await listing("published", "lst_a");
        await listing("paused", "lst_a");
        await listing("published", "lst_a");
        await listing("paused", "lst_a", { reason: "policy" });
        await created("lst_b", { gradedCard: { grader: "psa", grade: "10" }, priceCurrencyCode: undefined });
        await listing("withdrawn", "lst_b");
        await listing("price-updated", "lst_c", { priceAmount: "1.00" });
        await created("lst_c", { priceAmount: "12.345", gradedCard: "" });
        await created("lst_a", { priceAmount: "99.00" }, listingStream("lst_other"));
        await created("lst_d");
        await listing("published", "lst_d");
        await listing("auto-unlisted", "lst_d");
        await created("lst_e");
        await listing("published", "lst_e");
        await listing("paused", "lst_e", { reason: "policy" });
        await listing("operator-unlisted", "lst_e", { reason: "counterfeit" });
        await offer("submitted", "off_1", offerFacts("off_1", { priceCurrencyCode: "USD" }));
        await offer("price-updated", "off_1", { priceAmount: "9.00" });
        await offer("paused", "off_1", { offerId: "off_1" });
        await offer("resumed", "off_1", { offerId: "off_1" });
        await offer(
          "accepted",
          "off_1",
          offerFacts("off_1", { sellerAccountId: "acc_seller", priceAmount: "9.00", acceptedAt: at(9) }),
        );
        await offer("submitted", "off_2", offerFacts("off_2", { quantityRequested: "2" }));
        await offer("withdrawn", "off_2", { offerId: "off_2" });
        await offer("accepted", "off_3", offerFacts("off_3", { sellerAccountId: "acc_seller", acceptedAt: at(7) }));
        await offer("paused", "off_x", { offerId: "off_missing" });
        await offer("withdrawn", "off_x", { offerId: "off_3" });
        await appendTo(listingStream("lst_a"), "marketplace.listing.photos-added", { listingId: "lst_a" });
        await appendTo("marketplace.account-acc_1", "marketplace.account.created", { accountId: "acc_1" });
        note("a", await probe());
        await ts("a");
        await parity();
        expect(
          (await rows(native)).map((r) => [
            r.listing_id,
            r.price_amount,
            r.price_currency_code,
            r.quantity_cap,
            r.status,
            r.grading,
            r.pause_reason,
            r.last_stream_version,
          ]),
        ).toEqual([
          ["lst_a", "15.25", null, 5, "paused", "raw", "policy", 7],
          ["lst_b", "10.00", null, 3, "withdrawn", "graded", null, 2],
          ["lst_c", "12.35", "USD", 3, "draft", "raw", null, 2],
          ["lst_d", "10.00", "USD", 3, "paused", "raw", null, 3],
          ["lst_e", "10.00", "USD", 3, "paused", "raw", null, 4],
        ]);
        expect((await offers(native)).map((r) => [r.offer_id, r.price_amount, r.status, r.seller_account_id])).toEqual([
          ["off_1", "9.00", "accepted", "acc_seller"],
          ["off_2", "8.00", "withdrawn", null],
          ["off_3", "8.00", "withdrawn", "acc_seller"],
        ]);
        console.info("a: listing and offer lifecycles, version guards, grading, defaults and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await listing("quantity-cap-updated", "lst_c", { quantityCap: 1 });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "pricing-market-input-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await listing("published", "lst_c");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "pricing-market-input-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await state(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await state(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. Each statement's version
        // guard makes the replay change nothing.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await state(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await state(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await state(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: a creation without a product (deferring a later valid
        // creation), an amount that is not a number, a negative cap, an
        // amount beyond the column, a zero offer quantity, an unparseable
        // acceptance time, and updates on streams outside the listing or
        // offer prefix. Each quarantines its stream while lst_a keeps moving.
        await created("q1", { productId: null });
        await created("q1");
        await created("q2", { priceAmount: "abc" });
        await created("q3", { quantityCap: -1 });
        await created("q4", { priceAmount: "1e15" });
        await offer("submitted", "q5", offerFacts("q5", { quantityRequested: 0 }));
        await offer("accepted", "q6", offerFacts("q6", { sellerAccountId: "acc_seller", acceptedAt: "not a time" }));
        await listing("price-updated", "q7", { priceAmount: "1.00" }, "marketplace.listings-q7");
        await offer("price-updated", "q8", { priceAmount: "1.00" }, listingStream("q8"));
        await listing("paused", "q9", {}, "other.listing-q9");
        await listing("quantity-cap-updated", "lst_a", { quantityCap: 2 });
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: listingStream("q2") }));
        note("d-retry-none", await probe({ retry: listingStream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "pricing-market-input-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(listingStream("q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: the handler's throws and PostgreSQL's rejections quarantine the same streams; retries match");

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
        // The type filter passes over two facts.
        "a=applied 31 29",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 33 1",
        "r=applied 33 31",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 33 0",
        "g-steps=reset,completed",
        "g-after=applied 33 0",
        // Six rejections and three throws, the creation q1 defers and lst_a's cap.
        "d=applied 44 11",
        'd-blocked=[["marketplace.listing-q1",1],["marketplace.listing-q2",0],["marketplace.listing-q3",0],["marketplace.listing-q4",0],["marketplace.listing-q8",0],["marketplace.listings-q7",0],["marketplace.offer-q5",0],["marketplace.offer-q6",0],["other.listing-q9",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'pricing.pricing-market-input-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as checkout } from "../../../index";

const name = "sell_list_runner_parity";
const projection = "checkout.sell-list-projection";
const keys = [projection + ":checkout:v1", projection + ":marketplace:v3", projection + ":settlement:v1"] as const;
const leaseName = "projection-group:checkout." + projection;
// Checkout, Marketplace and Settlement facts live in separate source schemas, each with its own reader.
const roles = [
  "sell_checkout_reader",
  "sell_target_writer",
  "sell_lease_writer",
  "sell_market_reader",
  "sell_settlement_reader",
] as const;
const schemas = [
  "sell_checkout_events",
  "sell_native",
  "sell_control",
  "sell_market_events",
  "sell_settlement_events",
  "sell_incumbent",
  "incumbent_control",
] as const;
const owned = [
  "checkout_sell_list_line_pages",
  "checkout_sell_list_confirmation_pages",
  "checkout_sell_payout_readiness_pages",
  "checkout_sell_offer_pages",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.CHECKOUT_SELL_LIST_RUNNER_URL,
    marker = process.env.CHECKOUT_SELL_LIST_RUNNER_MARKER,
    binary = process.env.CHECKOUT_SELL_LIST_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHECKOUT_SELL_LIST_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/sell_list_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/sell_list_runner_parity$/u.test(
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
    throw new Error("invalid sell list runner fixture");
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
          [name, "sell-list-runner-parity:" + marker, roles, major],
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
  const [checkoutSource, native, control, marketSource, settlementSource, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [checkoutSource, marketSource, settlementSource])
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions start apart, so each checkpoint names the source its member read.
  await marketSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  await settlementSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 2001");
  // Checkout's full schema: the sell list tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(checkout));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, role] of [
    [checkoutSource, "sell_checkout_reader"],
    [marketSource, "sell_market_reader"],
    [settlementSource, "sell_settlement_reader"],
  ] as const)
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  // A pass upserts, updates and deletes the group's own rows; it truncates none.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON ${owned.join(",")} TO sell_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO sell_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO sell_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO sell_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO sell_lease_writer",
  );
  return { checkoutSource, marketSource, settlementSource, native, control, inc, otherControl, passwords };
}

type Sources = { checkout: PgTransactionalPool; marketplace: PgTransactionalPool; settlement: PgTransactionalPool };
// The worker builds Checkout's three subscriptions from its manifest; the
// runner reads each source from a separate schema here so the native side can
// hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = checkout.createServices(createProjectionAwarePool(target), {});
  const matches = checkout.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["checkout", "marketplace", "settlement"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("checkout", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = checkout.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "checkout",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...checkout,
          eventSubscriptions: checkout.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  // By manifest order: Checkout (1), Marketplace (23), then Settlement (24).
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
  ]);
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the sell list lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// Timestamps as the server renders them and jsonb as stored text.
async function rows(db: PgQueryable) {
  const all = async (sql: string) => (await db.query(sql)).rows;
  return {
    lines: await all(
      `SELECT seller_account_id,line_id,line_type,offer_id,listing_id,buyer_account_id,buyer_display_name,offer_price_amount,
        offer_price_currency_code,offer_stream_version,listing_price_amount,listing_price_currency_code,listing_stream_version,
        catalog_catalog_item_id,product_id,item_title,item_subtitle,selected_options::text AS selected_options,product_summary,
        quantity,fallback_mode,minimum_listing_price_amount,created_at::text AS created_at,updated_at::text AS updated_at
        FROM checkout_sell_list_line_pages ORDER BY seller_account_id,line_id`,
    ),
    confirmations: await all(
      `SELECT seller_account_id,confirmation_id,confirmed_at::text AS confirmed_at,readiness_evidence::text AS readiness_evidence,
        seller_evidence::text AS seller_evidence,handoff_summary::text AS handoff_summary,updated_at::text AS updated_at
        FROM checkout_sell_list_confirmation_pages ORDER BY seller_account_id,confirmation_id`,
    ),
    payout: await all(
      `SELECT account_id,status,missing_requirements::text AS missing_requirements,updated_at::text AS updated_at,last_stream_version
        FROM checkout_sell_payout_readiness_pages ORDER BY account_id`,
    ),
    offers: await all(
      `SELECT offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,item_subtitle,selected_options::text AS selected_options,
        product_summary,price_amount::text AS price_amount,price_currency_code,quantity_requested,status,accepted_seller_account_id,
        accepted_at::text AS accepted_at,created_at::text AS created_at,updated_at::text AS updated_at,last_stream_version
        FROM checkout_sell_offer_pages ORDER BY offer_id`,
    ),
  };
}

async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "sell-list-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [checkoutUrl, target, control, marketplace, settlement] = roles.map((role, i) => {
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
        proc.stdin.end(
          JSON.stringify({
            checkout: checkoutUrl,
            marketplace,
            settlement,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("sell list runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 64) throw new Error("invalid runner receipt");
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
  "replays all three stored subscriptions of the Checkout sell list group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing sell list fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { checkoutSource, marketSource, settlementSource, native, control, inc, otherControl } = fixture;
      const sources = { checkout: checkoutSource, marketplace: marketSource, settlement: settlementSource };
      const stores = {
        checkout: createPostgresEventStore({ pool: checkoutSource }),
        marketplace: createPostgresEventStore({ pool: marketSource }),
        settlement: createPostgresEventStore({ pool: settlementSource }),
      };
      const context = {
        tenantId: "tnt_sell_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(source: keyof Sources, streamId: string, type: string, payload: JsonObject) {
        const [fact] = await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const list = (seller: string, type: string, payload: JsonObject, stream = "checkout.sell-list-" + seller) =>
        append("checkout", stream, "checkout.sell-list." + type, payload);
      const added = (seller: string, lineId: string, extra: JsonObject = {}) =>
        list(seller, "line-added", {
          sellerAccountId: seller,
          lineId,
          lineType: "product",
          catalogItemId: "cat_a",
          productId: "prd_1",
          itemTitle: "Card",
          quantity: 1,
          ...extra,
        });
      const confirmed = (seller: string, confirmationId: string, extra: JsonObject = {}) =>
        list(seller, "checkout-confirmed", {
          sellerAccountId: seller,
          confirmationId,
          confirmedAt: "2026-12-01T10:00:00Z",
          completedLineIds: [],
          remainingLineQuantities: [],
          readinessEvidence: { ready: true },
          sellerEvidence: { seller },
          handoffSummary: { lines: 0 },
          ...extra,
        });
      const offer = (id: string, type: string, payload: JsonObject = {}, stream = "marketplace.offer-" + id) =>
        append("marketplace", stream, "marketplace.offer." + type, { offerId: id, ...payload });
      const submitted = (id: string, extra: JsonObject = {}) =>
        offer(id, "submitted", {
          buyerAccountId: "acc_b",
          catalogItemId: "cat_a",
          productId: "prd_1",
          itemTitle: "Card",
          priceAmount: "10.00",
          quantityRequested: 1,
          ...extra,
        });
      const payout = (stream: string, payload: JsonObject) =>
        append("settlement", "settlement.payout-readiness-" + stream, "settlement.payout-readiness.recorded", payload);
      const ts = (db = inc, c = otherControl, owner = "sell-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "sell-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "sell-incumbent", (ctx) => syncProjectionGroup(incumbent(inc, sources), ctx)).catch(
          (error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          },
        );
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Offers submitted (numeric and text prices, loose options), repriced,
        // paused, resumed, withdrawn and paused with no row; lines added with
        // and without an offer (a falsy one upserting on the line, a second
        // line for one offer replacing the first), quantities set and lines
        // removed by member, stream and line alone, two confirmations, payout
        // readiness with a stale redelivery, and acceptances that carry the
        // offer, update it, or find no row.
        await submitted("off_1", {
          itemSubtitle: "Holo",
          selectedOptions: [{ dimensionId: "condition", optionId: "nm" }],
          productSummary: "Card, NM",
          priceCurrencyCode: "USD",
          quantityRequested: 2,
        });
        await submitted("off_2", { priceAmount: 7, selectedOptions: "x", quantityRequested: "3" });
        await submitted("off_3");
        await offer("off_1", "price-updated", { priceAmount: "9.50", priceCurrencyCode: "USD" });
        await offer("off_2", "paused");
        await offer("off_2", "resumed");
        await offer("off_3", "withdrawn");
        await offer("off_none", "paused");
        await added("acc_s", "ln_1", {
          selectedOptions: [{ dimensionId: "condition", optionId: "nm" }],
          fallbackMode: "create-listing",
          minimumListingPriceAmount: "1.00",
          listingId: "lst_1",
          listingPriceAmount: "5.00",
          listingPriceCurrencyCode: "USD",
          listingStreamVersion: 4,
          quantity: 2,
        });
        await added("acc_s", "ln_2", {
          lineType: "selected-offer",
          offerId: "off_1",
          buyerAccountId: "acc_b",
          buyerDisplayName: "Bea",
          offerPriceAmount: 9.5,
          offerPriceCurrencyCode: "USD",
          offerStreamVersion: 2,
          selectedOptions: "loose",
          fallbackMode: "other",
        });
        await added("acc_s", "ln_4", { lineType: "selected-offer", offerId: "off_1", itemSubtitle: "Holo" });
        await added("acc_s", "ln_5", { lineType: "other", offerId: "off_2" });
        await added("acc_s", "ln_6", { lineType: "selected-offer", offerId: "off_9" });
        await added("acc_s", "ln_7", { quantity: "3" });
        await added("acc_s", "ln_8", { offerId: "" });
        await added("acc_t", "ln_1");
        await list("acc_s", "line-quantity-set", { sellerAccountId: "acc_s", lineId: "ln_1", quantity: 4 });
        await list("acc_s", "line-quantity-set", { lineId: "ln_7", quantity: 5 });
        await list(
          "x",
          "line-quantity-set",
          { sellerAccountId: "  ", lineId: "ln_1", quantity: 6 },
          "checkout.other-1",
        );
        await list("", "line-quantity-set", { lineId: "ln_7", quantity: 7 });
        await list("acc_t", "line-removed", { sellerAccountId: "acc_t", lineId: "ln_1" }, "checkout.other-2");
        await list("acc_s", "line-removed", { lineId: "ln_8" });
        await confirmed("acc_s", "cf_1", {
          completedLineIds: ["ln_7", 5, null],
          remainingLineQuantities: [{ lineId: "ln_1", quantity: 2 }, "skip", 3, { lineId: "ln_none", quantity: 1 }],
          readinessEvidence: { ready: true, checks: ["a", "b"], note: "Pok\u00e9mon" },
          sellerEvidence: [],
          handoffSummary: { lines: 1, total: "9.50" },
        });
        await confirmed("acc_s", "cf_2", {
          remainingLineQuantities: "ab",
          readinessEvidence: "text",
          sellerEvidence: 1.5,
          handoffSummary: null,
        });
        await payout("acc_s", {
          accountId: "acc_s",
          status: "ready",
          missingRequirements: [],
          recordedAt: "2026-12-01T09:00:00Z",
        });
        await payout("acc_s", { accountId: "acc_s", status: "blocked", missingRequirements: ["tax"] });
        await payout("acc_s-old", { accountId: "acc_s", status: "stale" });
        await payout("acc_t", { accountId: "acc_t", status: "pending", missingRequirements: "no" });
        await offer("off_1", "accepted", {
          sellerAccountId: "acc_s",
          buyerAccountId: "acc_b",
          catalogItemId: "cat_a",
          productId: "prd_1",
          itemTitle: "Card",
          priceAmount: "9.50",
          acceptedAt: "2026-12-01T11:00:00Z",
        });
        await offer("off_2", "accepted", { sellerAccountId: "acc_s" });
        await offer("off_9", "accepted", { sellerAccountId: "acc_s" });
        await offer("off_3", "accepted", { sellerAccountId: "acc_s" }, "marketplace.offer-off_3-copy");
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.lines.map((l) => [l.seller_account_id, l.line_id, l.quantity, l.line_type, l.offer_id])).toEqual([
          ["acc_s", "ln_1", 2, "product", null],
          ["acc_s", "ln_5", 1, "product", "off_2"],
          ["acc_s", "ln_6", 1, "selected-offer", "off_9"],
        ]);
        expect(a.offers.map((o) => [o.offer_id, o.status, o.price_amount, o.quantity_requested])).toEqual([
          ["off_1", "accepted", "9.50", 1],
          ["off_2", "accepted", "7.00", 3],
          ["off_3", "withdrawn", "10.00", 1],
        ]);
        expect(a.payout.map((p) => [p.account_id, p.status, p.missing_requirements])).toEqual([
          ["acc_s", "blocked", '["tax"]'],
          ["acc_t", "pending", "[]"],
        ]);
        expect(a.confirmations).toHaveLength(2);
        console.info("a: lines, confirmations, offers, acceptances and payout readiness");

        // A confirmation recorded again, an accepted offer repriced, resumed
        // and resubmitted, a line moved to another offer and a line id taken
        // over by a new offer.
        await confirmed("acc_s", "cf_1", { confirmedAt: "2026-12-02T10:00:00Z", handoffSummary: { lines: 2 } });
        await offer("off_2", "price-updated", { priceAmount: "6.00", priceCurrencyCode: null });
        await offer("off_2", "resumed");
        await submitted("off_1", { priceAmount: "8.00" });
        await added("acc_s", "ln_5b", { lineType: "selected-offer", offerId: "off_2" });
        await added("acc_s", "ln_6", { lineType: "selected-offer", offerId: "off_7" });
        await payout("acc_t", { accountId: "acc_t", status: "ready", missingRequirements: ["a", { b: 1 }] });
        note("b", await probe());
        await ts();
        await parity();
        expect((await rows(native)).lines.map((l) => [l.line_id, l.offer_id])).toEqual([
          ["ln_1", null],
          ["ln_5b", "off_2"],
          ["ln_6", "off_7"],
        ]);
        console.info("b: confirmations, offers and lines revised");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await list("acc_s", "line-quantity-set", { lineId: "ln_1", quantity: 3 });
        await offer("off_3", "resumed");
        await payout("acc_u", { accountId: "acc_u", status: "ready" });
        note("c-incumbent", String((await ts(native, control, "sell-incumbent")).processed));
        // The incumbent's own target takes the same batches: within one pass it
        // applies Checkout, Marketplace then Settlement, whatever their recorded order.
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "sell-incumbent",
          "sell-incumbent",
          "sell-incumbent",
        ]);
        await list("acc_s", "line-removed", { sellerAccountId: "acc_s", lineId: "ln_6" });
        await offer("off_1", "paused");
        await payout("acc_u", { accountId: "acc_u", status: "blocked", missingRequirements: ["id"] });
        note("c-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["sell-native", "sell-native", "sell-native"]);
        await ts();
        await parity();
        console.info("c: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step truncate the
        // group's tables and replay all three subscriptions to the incumbent's
        // rows, then settle revision 1, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[2]]);
        note("x-steps", await recoverUntilSettled(probe));
        note("x-incumbent", await incumbentSync());
        await parity();
        note("x-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("x-current", await probe({ step: "recover" }));
        note("x-after", await probe());
        console.info("x: one member's lost marker truncates and replays the whole group to the incumbent's rows");

        // An operator's rebuild truncates and replays even a current group, as the
        // incumbent's rebuild does.
        note("y-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "sell-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("y-after", await probe());
        console.info("y: an operator rebuild truncates and replays all three subscriptions");

        // An object bound as text, an array bound as text and an object inside
        // the completed line ids: the incumbent applies them; the native group
        // stalls without writing until a handback applies them.
        await added("acc_s", "ln_o", { buyerDisplayName: { b: 1, ab: 2 } });
        note("d-object", await probe());
        note("d-object-incumbent", String((await ts(native, control, "sell-incumbent")).processed));
        await ts();
        await offer("off_3", "price-updated", { priceAmount: "4.00", priceCurrencyCode: ["USD"] });
        note("d-array", await probe());
        note("d-array-incumbent", String((await ts(native, control, "sell-incumbent")).processed));
        await ts();
        await added("acc_u", "ln_u");
        await confirmed("acc_u", "cf_u", { completedLineIds: ["ln_u", { x: 1 }] });
        note("d-completed", await probe());
        note("d-completed-incumbent", String((await ts(native, control, "sell-incumbent")).processed));
        await ts();
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: unported binds stall the native group; the incumbent applies them on handback");

        // PostgreSQL rejections quarantine the same Settlement stream on both
        // sides, deferring its later fact.
        await payout("acc_q", { accountId: "acc_q" });
        await payout("acc_q", { accountId: "acc_q", status: "ready" });
        await payout("acc_r", { accountId: "acc_r", status: "ready" });
        note("e", await probe());
        await ts();
        await parity();

        // Marketplace rejections quarantine on both; the blocked order halts Settlement.
        await submitted("off_bad", { priceAmount: "abc" });
        await offer("off_bad", "price-updated", { priceAmount: "1.00" });
        await submitted("off_zero", { quantityRequested: 0 });
        await offer("off_1", "resumed");
        await payout("acc_r", { accountId: "acc_r", status: "blocked" });
        note("f", await probe());
        await ts();
        await parity();

        // Throws in the incumbent and PostgreSQL rejections quarantine the same
        // Checkout streams, a throw ahead of an unported bind; the blocked
        // order halts both later members.
        await list("acc_q1", "checkout-confirmed", {
          sellerAccountId: "acc_q1",
          confirmationId: "cf_q1",
          confirmedAt: "2026-12-01T10:00:00Z",
          readinessEvidence: {},
          sellerEvidence: {},
          handoffSummary: {},
        });
        await added("acc_q1", "ln_q1");
        await confirmed("acc_q2", "cf_q2", { remainingLineQuantities: [null], completedLineIds: [{}] });
        await list("acc_q3", "checkout-confirmed", {
          sellerAccountId: "acc_q3",
          confirmationId: "cf_q3",
          confirmedAt: "2026-12-01T10:00:00Z",
          remainingLineQuantities: [],
          readinessEvidence: {},
          sellerEvidence: {},
        });
        await added("acc_q4", "ln_q4", { quantity: 0 });
        await confirmed("acc_q5", "cf_q5", { completedLineIds: ["a", ["b"]] });
        await added("acc_s", "ln_9");
        await offer("off_2", "paused");
        note("g", await probe());
        await ts();
        await parity();
        note("g-resume", await probe());
        await ts();
        await parity();
        note(
          "g-blocked",
          JSON.stringify(
            (await quarantine(native)).blocked.map((b) => [
              String(b.projection_key).split(":")[1],
              b.stream_id,
              b.deferred_event_count,
            ]),
          ),
        );
        console.info("e, f, g: throws and rejections quarantine the same streams; blocked orders halt later members");

        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["checkout.sell-list-acc_q1", keys[0]],
          ["marketplace.offer-off_bad", keys[1]],
          ["settlement.payout-readiness-acc_q", keys[2]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: "settlement.payout-readiness-acc_r", checkpoint: keys[2] }));
        note("r-retry-foreign", await probe({ retry: "checkout.sell-list-acc_q1", checkpoint: "other:checkout:v1" }));
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "sell-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams, and binds only the incumbent
        // applies: both truncate and replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Checkout, Marketplace then Settlement.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0",
        "a=applied 16:16:0 1012:12:0 2004:4:0",
        "b=applied 19:3:0 1015:3:0 2005:1:0",
        "c-incumbent=3",
        "c-native=applied 21:1:0 1017:1:0 2007:1:0",
        // A lost marker truncates and replays all three members in one step and
        // settles, as the incumbent's sync does; an operator rebuild does the same.
        "x-steps=reset,completed 21:21:0 1017:17:0 2007:7:0",
        "x-incumbent=completed",
        'x-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "x-current=current",
        "x-after=applied 21:0:0 1017:0:0 2007:0:0",
        "y-steps=reset,completed 21:21:0 1017:17:0 2007:7:0",
        "y-after=applied 21:0:0 1017:0:0 2007:0:0",
        "d-object=page refused",
        "d-object-incumbent=1",
        "d-array=page refused",
        "d-array-incumbent=1",
        "d-completed=page refused",
        "d-completed-incumbent=1",
        "d-resume=applied 24:0:0 1018:0:0 2007:0:0",
        "e=applied 24:0:0 1018:0:0 2010:3:1",
        // A Marketplace quarantine halts Settlement, and a Checkout one both later members.
        "f=applied 24:0:0 1022:4:2",
        "g=applied 31:7:5",
        "g-resume=applied 31:0:5",
        'g-blocked=[["checkout","checkout.sell-list-acc_q1",1],["checkout","checkout.sell-list-acc_q2",0],["checkout","checkout.sell-list-acc_q3",0],["checkout","checkout.sell-list-acc_q4",0],["checkout","checkout.sell-list-acc_q5",0],["marketplace","marketplace.offer-off_bad",1],["marketplace","marketplace.offer-off_zero",0],["settlement","settlement.payout-readiness-acc_q",1]]',
        // Retrying a blocked stream on each member re-applies its fact, which still fails.
        "r-retry=still blocked",
        "r-retry=still blocked",
        "r-retry=still blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-retry-incumbent=still-blocked",
        "r-retry-incumbent=still-blocked",
        "r-retry-incumbent=still-blocked",
        // The native replay stops at the unported bind the incumbent applied on
        // handback; the incumbent at its blocked streams.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'checkout.checkout.sell-list-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

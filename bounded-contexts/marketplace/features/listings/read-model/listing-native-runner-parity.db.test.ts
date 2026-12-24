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
import { digestProductMeasures, type ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplaceModule } from "../../../index";

const name = "marketplace_listing_runner_parity";
const projection = "marketplace-listing-projection";
const keys = [projection + ":catalog:v1", projection + ":marketplace:v2"] as const;
const leaseName = "projection-group:marketplace." + projection;
// Catalog and Marketplace facts live in separate source schemas, each with its own reader.
const roles = [
  "listings_catalog_reader",
  "listings_target_writer",
  "listings_lease_writer",
  "listings_market_reader",
] as const;
const schemas = [
  "listings_catalog_events",
  "listings_native",
  "listings_control",
  "listings_market_events",
  "listings_incumbent",
  "incumbent_control",
] as const;
const owned = [
  "marketplace_listing_pages",
  "marketplace_seller_listing_availability_pages",
  "marketplace_seller_order_capacity_pages",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.MARKETPLACE_LISTING_RUNNER_URL,
    marker = process.env.MARKETPLACE_LISTING_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_LISTING_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_LISTING_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_listing_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_listing_runner_parity$/u.test(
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
    throw new Error("invalid marketplace listing runner fixture");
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
          [name, "marketplace-listing-runner-parity:" + marker, roles, major],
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
  const [catalogSource, native, control, marketSource, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [catalogSource, marketSource]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Marketplace positions start past any Catalog position, so each checkpoint names the source its member read.
  await marketSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(marketplaceModule));
    await target.query(realtimeOutboxSchemaSql);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await catalogSource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO listings_catalog_reader",
  );
  await marketSource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO listings_market_reader",
  );
  // A pass upserts, updates and on a reset truncates the group's own tables,
  // stages Product Measure parts, reads the offers and the pages, streams and
  // facts their patches come from, and records the patches.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON ${owned.join(",")} TO listings_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_projection_measure_publication_parts TO listings_target_writer;
        GRANT SELECT ON marketplace_offer_pages,marketplace_offer_seller_declines,marketplace_account_pages,marketplace_supply_items,marketplace_supply_holds,
          marketplace_buyer_offer_policy_pages,marketplace_buyer_offer_policy_memberships,marketplace_managed_offer_audit,event_store_events,event_store_streams TO listings_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO listings_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO listings_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO listings_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO listings_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO listings_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO listings_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO listings_lease_writer",
  );
  return { catalogSource, marketSource, native, control, inc, otherControl, passwords };
}

type Sources = { catalog: PgTransactionalPool; marketplace: PgTransactionalPool };
// The worker builds the group's two subscriptions from Marketplace's manifest; the runner
// reads each source from a separate schema here so the native side can hold
// read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["catalog", "marketplace"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("marketplace", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplaceModule,
          eventSubscriptions: marketplaceModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  // Catalog's order comes first.
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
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
  if (!result.acquired) throw new Error("incumbent could not acquire the listing lease");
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
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones, with the staged parts.
async function rows(db: PgQueryable) {
  const pages: string[] = [];
  for (const [table, id] of [
    ["marketplace_listing_pages", "listing_id"],
    ["marketplace_seller_listing_availability_pages", "account_id"],
    ["marketplace_seller_order_capacity_pages", "account_id"],
    ["event_projection_measure_publication_parts", "stream_id || ':' || p.stream_version"],
  ] as const)
    pages.push(
      ...(
        await db.query(`SELECT '${table} ' || p.${id} || ' ' || to_jsonb(p)::text AS page FROM ${table} p ORDER BY 1`)
      ).rows.map((row) => String(row.page)),
    );
  return pages;
}
// Outbox rows by their identity, not their sequence-assigned id. The payload
// text is compared as jsonb text (exact digits, normalized key order) and by
// its byte count: key order may differ.
async function outbox(db: PgQueryable) {
  return (
    await db.query(
      `SELECT o.source_global_position::text AS position,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb AS payload,o.payload_json::jsonb::text AS payload_text,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json) AS stored_bytes,o.recorded_at::text AS recorded_at,o.expires_at::text AS expires_at,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows
        FROM realtime_projection_outbox o ORDER BY o.source_global_position,o.patch_key`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT h.topic,o.source_global_position::text AS position,o.patch_key,h.updated_at::text AS updated_at
        FROM realtime_projection_topic_heads h JOIN realtime_projection_outbox o ON o.outbox_id=h.outbox_id ORDER BY h.topic`,
    )
  ).rows;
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
  const dir = await mkdtemp(join(tmpdir(), "marketplace-listing-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [catalog, target, control, marketplace] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ catalog, marketplace, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("listing runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 72) throw new Error("invalid runner receipt");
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

// Stored history can still carry legacy product kind flags, so fixtures accept them.
function measure(catalogItemId: string, productId: string, extra: Partial<ProductMeasureSnapshot> = {}) {
  return {
    catalogItemId,
    productId,
    measureVersion: "v1",
    unitLengthInches: 3.5,
    unitWidthInches: 2.5,
    unitHeightInches: 0.012,
    unitWeightOunces: 0.0625,
    selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
    physicalFlags: ["rigid"],
    stackBehavior: "stackable-thickness",
    source: "profile",
    confidence: "measured",
    ...extra,
  } as ProductMeasureSnapshot;
}

const product = "cat_1::d1:o1";
/**
 * The offers other groups own, whose patches an Offers change records: one
 * buyer's submitted, paused, withdrawn and accepted offers with two sellers
 * who can fill them, a buyer with more than one page of offers, and a buyer
 * whose stored options hold a null.
 */
async function seedOffers(db: PgQueryable) {
  const at = "timestamptz '2026-11-01 00:00:00+00'";
  // A Match shows only the offers of a buyer whose account is active.
  await db.query(
    "INSERT INTO marketplace_account_pages (account_id,display_name,status) VALUES ('acc_buyer','Buyer','active')",
  );
  await db.query(
    `INSERT INTO marketplace_supply_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
    VALUES ('inv_a','acc_seller_a','cat_1',$1,'loc_fixture',10),('inv_b','acc_seller_b','cat_1',$1,'loc_fixture',3)`,
    [product],
  );
  const offers = `INSERT INTO marketplace_offer_pages (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,selected_options,
      shipping_destination_snapshot,price_amount,price_currency_code,last_stream_version,quantity_requested,status,created_at,updated_at)`;
  const options = `'[{"dimensionId":"d1","optionId":"o1"}]'::jsonb,'{"line1":"1 Hidden St"}'::jsonb`;
  await db.query(
    `${offers} SELECT v.offer,v.buyer,'cat_1',v.product,'Item',${options},4.00,'USD',1,1,v.status,${at},${at} FROM (VALUES
      ('ofr_a','acc_buyer',$1,'submitted'),('ofr_alone','acc_buyer','cat_9::','submitted'),('ofr_paused','acc_buyer',$1,'paused'),
      ('ofr_withdrawn','acc_buyer',$1,'withdrawn'),('ofr_accepted','acc_buyer',$1,'accepted'),
      ('ofr_other','acc_other',$1,'submitted')) AS v(offer,buyer,product,status)`,
    [product],
  );
  await db.query(
    `${offers} SELECT 'ofr_many_' || lpad(n::text,3,'0'),'acc_many','cat_9','cat_9::','Item',${options},4.00,'USD',1,1,'submitted',${at},${at}
      FROM generate_series(1,101) AS n`,
  );
  await db.query(
    `${offers} VALUES ('ofr_null','acc_null','cat_1',$1,'Item','[null]'::jsonb,'{}'::jsonb,4.00,'USD',1,1,'submitted',${at},${at})`,
    [product],
  );
}

const config = configuration();
it.skipIf(!config)(
  "replays both stored subscriptions of the Marketplace listing group natively with the incumbent's rows, staged parts, patches, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing listing fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { catalogSource, marketSource, native, control, inc, otherControl } = fixture;
      const sources = { catalog: catalogSource, marketplace: marketSource };
      const stores = {
        catalog: createPostgresEventStore({ pool: catalogSource }),
        marketplace: createPostgresEventStore({ pool: marketSource }),
      };
      const context = {
        tenantId: "tnt_listings_fixture",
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
      const listingStream = (id: string) => "marketplace.listing-" + id;
      const listing = (id: string, type: string, payload: JsonObject = {}) =>
        append("marketplace", listingStream(id), "marketplace.listing." + type, payload);
      const sellerStream = (account: string) => "marketplace.seller-listing-availability-" + account;
      const availability = (account: string, type: string, payload: JsonObject = {}, stream = account) =>
        append("marketplace", sellerStream(stream), "marketplace.seller-listing-availability." + type, {
          accountId: account,
          ...payload,
        });
      const capacity = (account: string, type: "set" | "cleared", payload: JsonObject = {}) =>
        append(
          "marketplace",
          "marketplace.seller-order-capacity-" + account,
          "marketplace.seller-order-capacity." + type,
          { accountId: account, ...payload },
        );
      const measures = (item: string, type: string, payload: JsonObject) =>
        append("catalog", "catalog.product-measures-" + item, "catalog.catalog-item.product-measures-" + type, payload);
      const created = (id: string, extra: JsonObject = {}): JsonObject => ({
        listingId: id,
        accountId: "acc_s",
        inventoryItemId: "inv_" + id,
        catalogItemId: "cat_a",
        productId: "prd_1",
        itemTitle: "Card",
        itemSubtitle: null,
        selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
        productSummary: "Near mint",
        productMeasureSnapshot: null,
        gradedCard: null,
        storageLocationName: "Shelf",
        shipFromCode: "US-NY",
        shipFromAddress: { line1: "2 Fixture St", city: "New York" },
        priceAmount: "12.50",
        priceCurrencyCode: "USD",
        marketplaceSalesFeeUnitAmount: "1.25",
        sellerNetUnitAmount: "11.25",
        shippingAllowancePercentageBps: 250,
        termsScheduleId: "ts_1",
        termsAgreementId: null,
        termsResolvedAt: "2026-12-01T00:00:00Z",
        feeQuoteFingerprint: "fp",
        feeLocks: [{ lockId: "l1", rate: 1.5e-7 }],
        quantityCap: 3,
        purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: 2 },
        evidenceRequirements: { required: ["front"] },
        evidence: [
          { photoId: "ph_1", sortOrder: 0, altText: "old", slotId: "s0" },
          { photoId: "ph_2", sortOrder: 1, weight: 1e21 },
        ],
        ...extra,
      });
      const priced = (priceAmount: unknown, extra: JsonObject = {}) =>
        ({
          priceAmount,
          priceCurrencyCode: "USD",
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "9.00",
          termsScheduleId: null,
          termsAgreementId: "ta_1",
          termsResolvedAt: null,
          feeQuoteFingerprint: "fp2",
          feeLocks: [],
          ...extra,
        }) as JsonObject;
      const ts = (db = inc, c = otherControl, owner = "listings-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const db of [native, inc]) await seedOffers(db);
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "listings-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        const patches = await outbox(native);
        expect(patches).toEqual(await outbox(inc));
        for (const row of patches) expect(row.payload_bytes).toBe(row.stored_bytes);
        expect(await heads(native)).toEqual(await heads(inc));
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
        await leased(otherControl, "listings-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const page = async (id: string, table = "marketplace_listing_pages") => {
        const start = table + " " + id + " ";
        const row = (await rows(native)).find((p) => p.startsWith(start));
        return row === undefined ? undefined : (JSON.parse(row.slice(start.length)) as Record<string, unknown>);
      };
      const seller = (id: string) => page(id, "marketplace_seller_listing_availability_pages");
      const patchKeys = async (position: number) =>
        (await outbox(native)).filter((p) => p.position === String(position)).map((p) => String(p.patch_key));
      // The one change the native pass recorded for a patch key at a position.
      const change = async (position: number, patchKey: string) => {
        const row = (await outbox(native)).find((p) => p.position === String(position) && p.patch_key === patchKey);
        return (row?.payload as { changes: { op: string; value?: Record<string, unknown> }[] } | undefined)?.changes[0];
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Listings created with every member, with loose or missing ones, and
        // with a legacy currency; created again in their own stream; and a
        // creation behind the page's version, which patches without writing.
        const first = await listing(
          "lst_1",
          "created",
          created("lst_1", {
            itemLanguageCode: "en",
            productMeasureSnapshot: { productId: "prd_1", stale: true },
            gradedCard: { grader: "PSA", grade: 10, certificationNumber: "old" },
            followsStock: true,
          }),
        );
        await listing("lst_2", "created", {
          listingId: "lst_2",
          accountId: "acc_t",
          inventoryItemId: "inv_2",
          catalogItemId: "cat_b",
          productId: "prd_b1",
          itemTitle: 7,
          selectedOptions: {},
          productMeasureSnapshot: "text",
          gradedCard: 1,
          shipFromAddress: null,
          priceAmount: 3,
          priceCurrencyCode: 840,
          feeLocks: "x",
          quantityCap: 1,
          purchaseLimits: null,
          evidenceRequirements: [],
          evidence: "x",
        });
        await listing("lst_3", "created", created("lst_3", { accountId: "acc_t", catalogItemId: "cat_b" }));
        await listing(
          "lst_3",
          "created",
          created("lst_3", { accountId: "acc_t", itemTitle: "Again", evidence: [], followsStock: true }),
        );
        const behind = await append(
          "marketplace",
          listingStream("other"),
          "marketplace.listing.created",
          created("lst_1", { itemTitle: "Stale" }),
        );
        // Photos added, classified, replaced, removed and reordered, with ids
        // of either type, an omitted id and an omitted replacement.
        await listing("lst_2", "photos-added", {
          evidence: [{ photoId: 1, viewKind: "front" }, { photoId: "1" }, { url: "no id" }],
        });
        await listing("lst_3", "photos-added", { evidence: null });
        await listing("lst_1", "photo-classified", {
          photoId: "ph_1",
          slotId: "s1",
          viewKind: null,
          capturedAt: "2026-12-01T00:00:00Z",
        });
        await listing("lst_2", "photo-classified", { photoId: 1.0, slotId: "s2", altText: { text: "a" } });
        const replaced = await listing("lst_1", "photo-replaced", {
          replacedPhotoId: "ph_2",
          photo: { photoId: "ph_3", sortOrder: 2 },
        });
        await listing("lst_2", "photo-removed", {});
        await listing("lst_1", "photos-reordered", { orderedPhotoIds: ["ph_3", "ph_1", 7, "ph_3"] });
        // Requirements, prices (one behind the page's version), caps, purchase
        // limits and certification numbers, with and without a graded card.
        await listing("lst_1", "evidence-requirements-refreshed", { evidenceRequirements: { required: ["back"] } });
        await listing("lst_2", "evidence-requirements-refreshed", { evidenceRequirements: null });
        await listing("lst_3", "evidence-requirements-refreshed", {});
        await listing("lst_1", "price-updated", priced("11.005"));
        await listing("lst_2", "price-updated", priced(4, { priceCurrencyCode: null, feeLocks: {} }));
        for (let i = 0; i < 6; i++)
          await append(
            "marketplace",
            listingStream("ahead"),
            "marketplace.listing.created",
            created("lst_3", { accountId: "acc_t", catalogItemId: "cat_b", productId: "prd_b2" }),
          );
        const stale = await listing("lst_3", "price-updated", priced("1.00"));
        await listing("lst_1", "quantity-cap-updated", { ...priced(null), quantityCap: 5 });
        // A cap change that does not say keeps lst_1 offering everything in stock.
        await listing("lst_2", "quantity-cap-updated", {
          ...priced(null),
          quantityCap: 2,
          followsStock: true,
          purchaseLimits: null,
        });
        await listing("lst_3", "quantity-cap-updated", {
          ...priced(null, { shippingAllowancePercentageBps: 0 }),
          quantityCap: 9,
          followsStock: false,
          purchaseLimits: { maxUnitsPerOrder: 4 },
        });
        await listing("lst_2", "purchase-limits-updated", {
          purchaseLimits: { maxUnitsPerOrder: 1, maxUnitsPerDay: 2, maxUnitsPerCustomerAccount: null },
        });
        await listing("lst_1", "certification-number-set", { certificationNumber: 12345 });
        await listing("lst_2", "certification-number-set", { certificationNumber: "x" });
        // Every status, and why it was paused.
        for (const id of ["lst_1", "lst_2", "lst_3"]) await listing(id, "published");
        const paused = await listing("lst_1", "paused");
        await listing("lst_1", "published");
        await listing("lst_1", "paused", {
          reason: "inventory-capacity",
          inventoryCapacityRecoveryBlock: "evidence",
        });
        await listing("lst_2", "paused", { reason: "seller", inventoryCapacityRecoveryBlock: "ignored" });
        await listing("lst_2", "auto-unlisted", { reason: "ignored" });
        await listing("lst_3", "operator-unlisted");
        await listing("lst_3", "withdrawn");
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("lst_1")).toMatchObject({
          item_title: "Card",
          status: "paused",
          pause_reason: "inventory-capacity",
          inventory_capacity_recovery_block: "evidence",
          price_amount: 11.01,
          quantity_cap: 5,
          follows_stock: true,
          max_units_per_order: 1,
          max_units_per_customer_account: 2,
          graded_card: { certificationNumber: "12345", grade: 10 },
          evidence: [
            { photoId: "ph_1", slotId: "s1", sortOrder: 1 },
            { photoId: "ph_2", status: "replaced" },
            { photoId: "ph_3", sortOrder: 3 },
          ],
        });
        expect(await page("lst_2")).toMatchObject({
          status: "paused",
          pause_reason: null,
          graded_card: null,
          follows_stock: true,
        });
        expect(await page("lst_3")).toMatchObject({
          status: "withdrawn",
          price_amount: 12.5,
          max_units_per_order: 4,
          follows_stock: false,
        });
        // Each patch is the seller's page as it then stood, its amounts as text.
        expect(await change(first, "listing:lst_1")).toMatchObject({
          op: "upsert",
          value: { status: "draft", price_amount: "12.50", follows_stock: true, evidence: [{ altText: "old" }, {}] },
        });
        expect(await change(behind, "listing:lst_1")).toMatchObject({ value: { item_title: "Card" } });
        expect(await patchKeys(replaced)).toEqual(["listing:lst_1"]);
        expect(await patchKeys(stale)).toEqual([]);
        expect(await change(paused, "listing:lst_1")).toMatchObject({ value: { pause_reason: "seller" } });
        console.info("a: listings created, edited, priced, limited and moved through every status");

        // A seller's away state, its scheduled window under each scope, kept or
        // dropped when Listings alone go away, and order capacity.
        await availability("acc_s", "away-window-scheduled", {
          startsAt: "2026-12-20T00:00:00Z",
          endsAt: null,
          reasonCategory: "vacation",
        });
        await availability("acc_s", "disabled", {
          reasonCategory: "vacation",
          availableAgainOn: "2026-12-24",
          disabledAt: "2026-12-10T00:00:00Z",
        });
        await availability("acc_s", "enabled", { enabledAt: "2026-12-11T00:00:00Z" });
        await availability("acc_t", "away-window-scheduled", {
          startsAt: "2026-12-20T00:00:00Z",
          endsAt: "2026-12-30T00:00:00Z",
          reasonCategory: "other",
          scope: "both",
        });
        await availability("acc_t", "disabled", {
          reasonCategory: null,
          availableAgainOn: null,
          availableAgainAt: "2026-12-24T05:00:00Z",
          disabledAt: "2026-12-10T00:00:00Z",
          preserveOtherSide: true,
        });
        await availability("acc_u", "enabled", { enabledAt: "2026-12-11T00:00:00Z" });
        await availability("acc_u", "away-window-scheduled", {
          startsAt: "2026-12-20T00:00:00Z",
          endsAt: null,
          reasonCategory: "other",
          scope: "offers",
        });
        await availability("acc_u", "away-window-cancelled", { cancelledAt: "2026-12-12T00:00:00Z" });
        await capacity("acc_s", "set", { maxOpenOrders: 4 });
        await capacity("acc_s", "cleared");
        await capacity("acc_t", "set", { maxOpenOrders: 2 });
        // Offers going away remove the buyer's Matches and coming back return
        // them: only a change that moves them patches, over every page of the
        // buyer's submitted offers. A change behind the page writes nothing.
        const away = await availability("acc_buyer", "offers-disabled", {
          reasonCategory: "vacation",
          availableAgainAt: "2026-12-24T05:00:00Z",
        });
        const again = await availability("acc_buyer", "offers-disabled", {
          reasonCategory: "other",
          availableAgainAt: null,
        });
        const older = await availability("acc_buyer", "offers-enabled", {}, "elsewhere");
        const back = await availability("acc_buyer", "offers-enabled");
        const many = await availability("acc_many", "offers-disabled", {
          reasonCategory: null,
          availableAgainAt: null,
        });
        const none = await availability("acc_u", "offers-disabled", { reasonCategory: null, availableAgainAt: null });
        const never = await availability("acc_other", "offers-enabled");
        note("b", await probe());
        await ts();
        await parity();
        expect(await seller("acc_t")).toMatchObject({ status: "unavailable", away_window_scope: "offers" });
        expect(await seller("acc_s")).toMatchObject({ status: "available", away_window_starts_at: null });
        const matches = ["offer-match-away:ofr_a:acc_seller_a", "offer-match-away:ofr_a:acc_seller_b"];
        expect(await patchKeys(away)).toEqual(["offer-away:ofr_a", "offer-away:ofr_alone", ...matches]);
        for (const key of matches) {
          expect(await change(away, key)).toMatchObject({ op: "remove" });
          expect(await change(back, key)).toMatchObject({ op: "upsert" });
        }
        expect(await change(away, "offer-away:ofr_a")).toMatchObject({ value: { offers_away: true } });
        expect(await patchKeys(many)).toHaveLength(101);
        for (const position of [again, older, none, never]) expect(await patchKeys(position)).toEqual([]);
        // No subscriber sees where the buyer lives.
        expect(JSON.stringify(await outbox(native))).not.toContain("Hidden");
        console.info("b: availability, away windows, capacity, and offers going away and coming back");

        // Product Measures, now that the listings exist: a resolved item, a
        // two-part publication completed, an item with no products and a part
        // left staged.
        const resolved = await measures("cat_a", "resolved", {
          catalogItemId: "cat_a",
          products: [measure("cat_a", "prd_1"), measure("cat_a", "prd_9", { unitWeightOunces: 1e21 })],
        });
        const parts = [
          [measure("cat_b", "prd_b2")],
          [
            measure("cat_b", "prd_b1", {
              physicalFlags: ["slab"] as unknown as ProductMeasureSnapshot["physicalFlags"],
            }),
          ],
        ];
        for (const [partIndex, products] of parts.entries())
          await measures("cat_b", "publication-part-recorded", { catalogItemId: "cat_b", partIndex, products });
        const completed = await measures("cat_b", "publication-completed", {
          catalogItemId: "cat_b",
          partCount: 2,
          productCount: 2,
          productsDigest: await digestProductMeasures(parts.flat()),
        });
        await measures("cat_none", "resolved", { catalogItemId: "cat_none", products: {} });
        await measures("cat_p", "publication-part-recorded", {
          catalogItemId: "cat_p",
          partIndex: 0,
          products: [measure("cat_p", "prd_p")],
        });
        note("m", await probe());
        await ts();
        await parity();
        expect(await page("lst_1")).toMatchObject({ product_measure_snapshot: { productId: "prd_1" } });
        expect(await page("lst_2")).toMatchObject({ product_measure_snapshot: { productId: "prd_b1" } });
        expect(await patchKeys(resolved)).toEqual(["listing:lst_1"]);
        expect(await patchKeys(completed)).toEqual(["listing:lst_2", "listing:lst_3"]);
        expect((await rows(native)).filter((p) => p.startsWith("event_projection_measure_"))).toHaveLength(1);
        note("m-patches", String((await outbox(native)).length));
        console.info("m: Product Measures staged, assembled, replaced and patched");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await measures("cat_a", "resolved", { catalogItemId: "cat_a", products: [] });
        await listing("lst_2", "price-updated", priced("5.00"));
        note("c-incumbent", String((await ts(native, control, "listings-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["listings-incumbent", "listings-incumbent"]);
        await measures("cat_a", "resolved", { catalogItemId: "cat_a", products: [measure("cat_a", "prd_1")] });
        await listing("lst_2", "published");
        note("c-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["listings-native", "listings-native"]);
        await ts();
        await parity();
        console.info("c: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step clear the
        // staged parts, truncate the group's tables and replay both
        // subscriptions, then settle, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker truncates and replays the whole group to the incumbent's rows");

        // An operator's rebuild truncates and replays even a current group, as
        // the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "listings-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild truncates and replays both subscriptions");

        // An object bound into a key, an array bound into a text cast, a loose
        // stored photo an edit matches, and an array bound into a compare: the
        // incumbent applies them; the native group stalls without writing until
        // a handback applies them.
        for (const [label, record] of [
          ["object", () => listing("lst_o", "created", created("lst_o", { listingId: { b: 1, ab: 2 } }))],
          ["array", () => listing("lst_1", "certification-number-set", { certificationNumber: ["a", 1] })],
          [
            "spread",
            async () => {
              await listing("lst_2", "photos-added", { evidence: ["loose", { photoId: "p" }] });
              await listing("lst_2", "photo-removed", {});
            },
          ],
          [
            "measures",
            () => measures("cat_x", "resolved", { catalogItemId: ["cat_x"], products: [measure("cat_x", "prd_x")] }),
          ],
        ] as const) {
          await record();
          note("d-" + label, await probe());
          note("d-" + label + "-incumbent", String((await ts(native, control, "listings-incumbent")).processed));
          await ts();
        }
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: unported binds and spreads stall the native group; the incumbent applies them on handback");

        // Throws in the incumbent and PostgreSQL rejections quarantine the same
        // streams on both sides, deferring a stream's later facts, and roll
        // back what the fact wrote. No Catalog stream is blocked yet.
        await listing("lst_gone", "published");
        await listing("lst_gone_photo", "photo-removed", { photoId: "p" });
        await listing("lst_gone_price", "price-updated", priced("1.00"));
        await append("marketplace", "marketplace.listings-lst_1", "marketplace.listing.withdrawn", {});
        await listing("lst_2", "purchase-limits-updated", {});
        await listing("lst_2", "price-updated", priced("6.00"));
        await listing("lst_3", "photos-reordered", { orderedPhotoIds: "ph_1" });
        await listing("lst_1", "photos-added", { evidence: [{ photoId: "a" }, null] });
        await listing("lst_1", "photo-classified", { photoId: "a", slotId: "s" });
        await listing("lst_cap", "created", created("lst_cap", { quantityCap: 0 }));
        await listing("lst_price", "created", created("lst_price", { priceAmount: "abc" }));
        const homeless = created("lst_home");
        delete homeless.shipFromAddress;
        await listing("lst_home", "created", homeless);
        await capacity("acc_t", "set", { maxOpenOrders: 0 });
        const nulled = await availability("acc_null", "offers-disabled", {
          reasonCategory: null,
          availableAgainAt: null,
        });
        await listing("lst_new", "created", created("lst_new"));
        const blockedStreams = async () =>
          JSON.stringify(
            (await quarantine(native)).blocked.map((b) => [
              String(b.projection_key).split(":")[1],
              String(b.stream_id).replace(/^(?:marketplace|catalog)\./u, ""),
              b.deferred_event_count,
            ]),
          );
        note("e", await probe());
        await ts();
        await parity();
        note("e-blocked", await blockedStreams());
        expect(await seller("acc_null")).toBeUndefined();
        expect(await patchKeys(nulled)).toEqual([]);
        expect(await page("lst_new")).toMatchObject({ status: "draft" });

        // A publication whose digest does not match quarantines its Catalog
        // stream on both, which holds Marketplace at its checkpoint.
        await measures("cat_c", "publication-part-recorded", {
          catalogItemId: "cat_c",
          partIndex: 0,
          products: [measure("cat_c", "prd_c1")],
        });
        await measures("cat_c", "publication-completed", {
          catalogItemId: "cat_c",
          partCount: 1,
          productCount: 1,
          productsDigest: "0".repeat(64),
        });
        await listing("lst_new", "published");
        const marketPosition = async (db: PgQueryable) =>
          Number((await checkpoints(db)).find((c) => c.checkpoint_key === keys[1])!.pos);
        const held = await marketPosition(native);
        note("e-catalog", await probe());
        await ts();
        await parity();
        expect(await marketPosition(native)).toBe(held);
        expect(await page("lst_new")).toMatchObject({ status: "draft" });
        console.info(
          "e: throws and rejections quarantine the same streams; a blocked Catalog stream holds Marketplace",
        );

        // An operator's retry of a blocked stream on each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["catalog.product-measures-cat_c", keys[0]],
          [listingStream("lst_2"), keys[1]],
        ] as const;
        const incumbentRetry = async (stream: string, key: string) =>
          (
            await leased(otherControl, "listings-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === key)!
                .retryBlockedStream(stream, ctx),
            )
          ).state;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: listingStream("lst_new"), checkpoint: keys[1] }));
        note("r-retry-foreign", await probe({ retry: listingStream("lst_2"), checkpoint: "other:marketplace:v2" }));
        for (const [stream, key] of blocked) note("r-retry-incumbent", await incumbentRetry(stream, key));
        await parity();
        // Once the offer's options are readable, each side's retry writes the
        // seller's Offers and their patches.
        for (const db of [native, inc])
          await db.query("UPDATE marketplace_offer_pages SET selected_options='[]'::jsonb WHERE offer_id='ofr_null'");
        note("r-resolved", await probe({ retry: sellerStream("acc_null"), checkpoint: keys[1] }));
        note("r-resolved-incumbent", await incumbentRetry(sellerStream("acc_null"), keys[1]));
        await parity();
        expect(await seller("acc_null")).toMatchObject({ offers_status: "unavailable" });
        expect(await patchKeys(nulled)).toContain("offer-away:ofr_null");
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
      // Each member's receipt is checkpoint:processed:blocked, Catalog then Marketplace.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0",
  "a=applied 0:0:0 1040:40:0",
  "b=applied 0:0:0 1058:18:0",
  "m=applied 6:6:0 1058:0:0",
  "m-patches=151",
  "c-incumbent=2",
  "c-native=applied 8:1:0 1060:1:0",
  "f-steps=reset,completed 8:8:0 1060:60:0",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 8:0:0 1060:0:0",
  "g-steps=reset,completed 8:8:0 1060:60:0",
  "g-after=applied 8:0:0 1060:0:0",
  "d-object=page refused",
  "d-object-incumbent=1",
  "d-array=page refused",
  "d-array-incumbent=1",
  "d-spread=page refused",
  "d-spread-incumbent=1",
  "d-measures=page refused",
  "d-measures-incumbent=1",
  "d-resume=applied 9:0:0 1064:0:0",
  "e=applied 9:0:0 1079:15:12",
  'e-blocked=[["marketplace","listing-lst_1",0],["marketplace","listing-lst_2",1],["marketplace","listing-lst_3",0],["marketplace","listing-lst_cap",0],["marketplace","listing-lst_gone",0],["marketplace","listing-lst_gone_photo",0],["marketplace","listing-lst_gone_price",0],["marketplace","listing-lst_home",0],["marketplace","listing-lst_price",0],["marketplace","listings-lst_1",0],["marketplace","seller-listing-availability-acc_null",0],["marketplace","seller-order-capacity-acc_t",0]]',
  "e-catalog=applied 11:2:1",
  "r-retry=still blocked",
  "r-retry=still blocked",
  "r-retry-none=already resolved",
  "r-retry-foreign=retry refused",
  "r-retry-incumbent=still-blocked",
  "r-retry-incumbent=still-blocked",
  "r-resolved=resolved",
  "r-resolved-incumbent=resolved",
  "h-steps=reset,recovery database error",
  "h-incumbent=Projection group 'marketplace.marketplace-listing-projection' cannot complete rebuild with blocked streams.",
];

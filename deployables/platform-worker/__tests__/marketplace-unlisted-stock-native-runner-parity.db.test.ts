import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as channelsModule } from "@chase-sets/channels";
import { createEbayCardOriginAuthority } from "@chase-sets/channels/server";
import { module as commercialTermsModule } from "@chase-sets/commercial-terms";
import { createCommercialTermsHostResolver } from "@chase-sets/commercial-terms/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as identityModule } from "@chase-sets/identity";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY, readIdentityAccounts } from "@chase-sets/identity/server";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryChannelSkuNameReader } from "@chase-sets/inventory/server";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import type { MarketplaceServices } from "@chase-sets/marketplace/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "@chase-sets/pricing";
import { createOpeningPriceReader } from "@chase-sets/pricing/server";

const name = "marketplace_unlisted_stock_runner_parity";
const job = "marketplace.unlisted-stock-work";
const WORKER = "unlisted-stock-worker";
const channel = "platform_event_store_commits";
/** Every context the job reads or writes and the worker's leases, each with the native job's login. */
const contexts = [
  "marketplace",
  "pricing",
  "commercial-terms",
  "inventory",
  "identity",
  "channels",
  "control",
] as const;
type Context = (typeof contexts)[number];
const logins: Readonly<Record<Context, Readonly<{ role: string; schema: string; input: string }>>> = {
  marketplace: { role: "unlisted_stock_target_writer", schema: "unlisted_stock_native", input: "target" },
  pricing: { role: "unlisted_stock_price_reader", schema: "unlisted_stock_pricing", input: "pricing" },
  "commercial-terms": { role: "unlisted_stock_terms_reader", schema: "unlisted_stock_terms", input: "terms" },
  inventory: { role: "unlisted_stock_name_reader", schema: "unlisted_stock_inventory", input: "inventory" },
  identity: { role: "unlisted_stock_seller_reader", schema: "unlisted_stock_identity", input: "identity" },
  channels: { role: "unlisted_stock_origin_reader", schema: "unlisted_stock_channels", input: "channels" },
  control: { role: "unlisted_stock_lease_writer", schema: "unlisted_stock_control", input: "control" },
};
const incumbentSchema = (context: Context) => "incumbent_" + context.replace("-", "_");

/** One runtime's own copy of everything. */
type Side = Readonly<Record<Context, PgTransactionalPool>>;
type Data = Record<string, unknown>;
type Fact = readonly [string, Data];

function configuration() {
  const url = process.env.MARKETPLACE_UNLISTED_STOCK_RUNNER_URL,
    marker = process.env.MARKETPLACE_UNLISTED_STOCK_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_UNLISTED_STOCK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_UNLISTED_STOCK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_unlisted_stock_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_unlisted_stock_runner_parity$/u.test(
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
    throw new Error("invalid marketplace unlisted stock runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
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

async function setup(raw: Side, marker: string, major: number) {
  const passwords = contexts.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw.control, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [
            name,
            "marketplace-unlisted-stock-runner-parity:" + marker,
            contexts.map((context) => logins[context].role),
            major,
          ],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const [i, context] of contexts.entries()) {
      const { role, schema } = logins[context];
      for (const each of [schema, incumbentSchema(context)]) await db.query("CREATE SCHEMA " + each);
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      // A round has its policy's revision as text in the session's zone, so only the others may have another one.
      if (context !== "pricing")
        await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const side = (schemaOf: (context: Context) => string) =>
    Object.fromEntries(contexts.map((context) => [context, schemaPool(raw[context], schemaOf(context))])) as Side;
  const [native, inc] = [side((context) => logins[context].schema), side(incumbentSchema)];
  // Each context's whole deployed schema, its migrations included.
  for (const own of [native, inc]) {
    await bootstrapContextDatabase(marketplaceModule, own.marketplace);
    await bootstrapContextDatabase(pricingModule, own.pricing);
    await bootstrapContextDatabase(commercialTermsModule, own["commercial-terms"]);
    await bootstrapContextDatabase(inventoryModule, own.inventory);
    await bootstrapContextDatabase(identityModule, own.identity);
    await bootstrapContextDatabase(channelsModule, own.channels);
    await own.control.query(platformControlPlaneSchemaSql);
  }
  // What the job needs, and no more. Of the other contexts it only reads.
  await native.marketplace
    .query(`GRANT SELECT ON marketplace_supply_items,marketplace_supply_locations,marketplace_supply_holds,marketplace_catalog_items,
          marketplace_listing_pages,marketplace_account_pages,platform_policy_documents,platform_policy_document_history,
          event_projection_group_generations,event_subscription_checkpoints,event_projection_recovery_markers,
          event_subscription_applications,event_projection_blocked_streams,event_configuration_store_identity TO unlisted_stock_target_writer;
        GRANT SELECT,UPDATE ON marketplace_unlisted_stock_reviews,event_owner_stream_reservations,event_request_terminals TO unlisted_stock_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON marketplace_unlisted_stock_review_items TO unlisted_stock_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO unlisted_stock_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO unlisted_stock_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO unlisted_stock_target_writer`);
  await native.pricing
    .query(`GRANT SELECT ON platform_policy_documents,event_subscription_checkpoints,event_store_events,pricing_catalog_item_inputs,
          pricing_demand_curve_points,pricing_demand_curve_versions,pricing_external_weekly_sale_buckets,pricing_inventory_acquisition_lots,
          pricing_inventory_item_inputs,pricing_market_listing_inputs,pricing_market_price_estimates,pricing_market_trades,
          pricing_own_sale_observations,pricing_repricing_policies,pricing_repricing_policy_assignments,pricing_seller_market_asks,pricing_seller_market_captures,
          pricing_seller_market_sales,pricing_shipping_evidence TO unlisted_stock_price_reader`);
  await native["commercial-terms"].query(
    "GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO unlisted_stock_terms_reader",
  );
  await native.inventory.query("GRANT SELECT ON inventory_channel_sku_links TO unlisted_stock_name_reader");
  await native.identity.query("GRANT SELECT ON event_store_events TO unlisted_stock_seller_reader");
  await native.channels.query(
    "GRANT SELECT ON channels_ebay_card_origins,channels_ebay_sale_links TO unlisted_stock_origin_reader",
  );
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO unlisted_stock_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO unlisted_stock_lease_writer`);
  return { native, inc, passwords };
}

/** Marketplace as the worker mounts it, over one runtime's databases. It has read nothing yet. */
function marketplaceOf(side: Side) {
  const pool = (context: Context) => createProjectionAwarePool(side[context]);
  const identity = identityModule.createServices(pool("identity"), {
    capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
  });
  const inventory = inventoryModule.createServices(pool("inventory"), {});
  const commercialTermsResolver = createCommercialTermsHostResolver(pool("commercial-terms"), true, () =>
    readIdentityAccounts(identity),
  )!;
  const pricing = pricingModule.createServices(pool("pricing"), {
    commercialTermsResolver,
    channelConnectionIdentityReader: { resolve: async () => null },
    sellerMarketNames: createInventoryChannelSkuNameReader(() => inventory),
  });
  return marketplaceModule.createServices(pool("marketplace"), {
    commercialTermsResolver,
    openingPrices: createOpeningPriceReader(() => pricing),
    outsideListingAuthority: createEbayCardOriginAuthority(pool("channels")),
  }) as MarketplaceServices;
}

/** The worker's own runner of the job. */
function incumbent(side: Side, waited: (line: string) => void) {
  const runners = marketplaceModule.workerJobFactories.createMarketplaceUnlistedStockWorkRunners({
    services: { marketplace: marketplaceOf(side) },
    controlPlane: createPostgresPlatformControlPlane(side.control),
    logger: { error: (_: string, { item, errorCode }: Data) => waited(` ${String(item)}=${String(errorCode)}`) },
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

const all = async <Row extends Data = Data>(db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

/** A stored value whose own times are the run's. */
const masked = (text: unknown) =>
  String(text).replace(/"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[.]\d{3}Z)"/gu, (whole, time: string) =>
    Math.abs(Date.now() - Date.parse(time)) < 600_000 ? '"made"' : whole,
  );
// Every column of the facts by stream, but their positions and times. The id of what a command stored is its
// attempt's, and any other the store's own.
async function facts(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT stream_id,(to_jsonb(e)-ARRAY['global_position','event_id','occurred_at','recorded_at','payload'])::text AS kept,payload::text AS payload,
        CASE WHEN event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' THEN 'minted' ELSE event_id END AS id,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '20 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events e ORDER BY stream_id COLLATE "C",stream_version`,
  );
  return rows.map((row) => ({ ...row, payload: masked(row.payload) }));
}
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_fact FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version
        ORDER BY s.stream_id COLLATE "C"`,
  );
const predicates = (db: PgQueryable) =>
  all(
    db,
    "SELECT owner_stream_id,generation,status,affected_reservation_ids FROM event_owner_stream_invalidations ORDER BY 1",
  );
/** Every column of the reviews, with how long one that waits does. */
const reviews = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(r)-ARRAY['priced_at','available_at','updated_at'])::text AS kept,CASE WHEN priced_at IS NULL THEN 'never' END AS priced,priced_at<=updated_at AS moved_last,
        CASE WHEN available_at>updated_at THEN extract(epoch FROM available_at-updated_at)::float8 END AS waits
        FROM marketplace_unlisted_stock_reviews r ORDER BY account_id`,
  );
const items = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(i)-'updated_at')::text AS kept,updated_at>now()-interval '20 minutes' AS recent
        FROM marketplace_unlisted_stock_review_items i ORDER BY account_id,inventory_item_id COLLATE "C"`,
  );
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );
// The row count of every table: a job that wrote anywhere else would show. The incumbent also keeps aggregate
// snapshots, a cache the port does not write.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r'
        AND c.relname<>'event_store_aggregate_snapshots' ORDER BY 1`,
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}

type ProbeInput = Readonly<{ interval?: number; owner?: string; passes?: number }>;
type Pass = Readonly<{
  receipt: () => Promise<string>;
  /** Kills it, as when its machine is lost. */
  crash: () => Promise<void>;
}>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (start: (input?: ProbeInput) => Pass) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-unlisted-stock-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        contexts.map((context, i) => {
          const u = new URL(config.url);
          u.username = logins[context].role;
          u.password = passwords[i]!;
          u.hostname = "localhost";
          u.port = String(proxy.port);
          u.search = new URLSearchParams({
            sslmode: "verify-full",
            uselibpqcompat: "true",
            sslrootcert: fixtureCaPath(dir),
          }).toString();
          return [logins[context].input, u.href];
        }),
      );
      const start = (input: ProbeInput = {}): Pass => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 95_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 1024) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => {});
        proc.stdin.end(
          JSON.stringify({ ...urls, marker: config.marker, interval: 1_000, owner: WORKER, passes: 1, ...input }),
        );
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("marketplace unlisted stock runner exited without receipt");
            const receipts: unknown = JSON.parse(result);
            if (!Array.isArray(receipts) || !receipts.every((own) => /^[A-Za-z0-9 =_-]+$/u.test(String(own))))
              throw new Error("invalid runner receipt");
            return receipts.join(", ");
          },
          crash: async () => {
            proc.kill("SIGKILL");
            expect(await done).toBe(false);
          },
        };
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await start().receipt()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const absolute = (amount: string) => ({ mode: "absolute", amount }) as const;
/** A policy's only rule: a cent below the market's estimate. */
const rulesOf = (directive: Data = {}) => [
  {
    conditions: [],
    directive: {
      currencyCode: "USD",
      anchorChain: [{ source: "market-estimate" }],
      offset: absolute("-0.01"),
      floor: absolute("5.00"),
      ceiling: null,
      tolerance: absolute("0.25"),
      rounding: { mode: "none" },
      maxMovePercent: null,
      terminal: { kind: "hold" },
      ...directive,
    },
  },
];
const CREATED = "marketplace.listing.created";
const PUBLISHED = "marketplace.listing.published";
const IDLE = "ran 0 0 0";

const config = configuration();
it.skipIf(!config)(
  "prices a seller's unlisted stock and puts it on sale natively with the incumbent's reviews, facts, refusals, retries, wakes and handback",
  async () => {
    if (!config) throw new Error("missing marketplace unlisted stock fixture");
    const urls = Object.fromEntries(contexts.map((context) => [context, config.url.href])) as Record<Context, string>;
    const pools = createMultiContextTestPools(urls);
    const listener = (await pools.control.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc] as const;
      const SELLER = "acc_seller";
      const at = "2026-12-01T10:00:00.000Z";
      const since = "2026-01-02T00:00:00Z";
      const by = (accountId: string) =>
        ({
          tenantId: "tnt_shop",
          audit: { performedByUserId: "usr_shop", forAccountId: accountId },
          trace: { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331" },
        }) as EventStoreContext;

      const both = async (where: Context, sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side[where].query(sql, values);
      };
      /** A column that none of the rows names has its default. */
      const rows = async (where: Context, table: string, ...given: readonly Data[]) => {
        const columns = [...new Set(given.flatMap((row) => Object.keys(row)))].join(",");
        await both(
          where,
          `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::text::jsonb)`,
          [JSON.stringify(given)],
        );
      };
      /** The same facts on a stream of both runtimes. */
      const wrote = async (where: Context, streamId: string, facts: readonly Fact[], context = by(SELLER)) => {
        for (const side of sides)
          await createPostgresEventStore({ pool: side[where] }).appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events: facts.map(([eventType, payload]) => ({ eventType, payload: payload as never })),
          });
      };
      const document = (where: Context, id: string, key: string, value: unknown) =>
        rows(where, "platform_policy_documents", {
          document_id: id,
          policy_key: where + "." + key,
          context_name: where,
          schema_summary: "fixture",
          status: "active",
          value,
          effective_from: since,
          created_at: since,
          updated_at: since,
        });

      // What Marketplace has of the Catalog and of its sellers' shelves, and the evidence it asks for.
      const PSA = "cat_card::grader:psa";
      const measure = (catalogItemId: string, productId: string) => ({
        catalogItemId,
        productId,
        selectedOptions: [],
        measureVersion: "pm_1",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "measured",
      });
      const catalog = (key: string, products: readonly string[], blueprint = "bpt_1") =>
        rows("marketplace", "marketplace_catalog_items", {
          catalog_item_id: "cat_" + key,
          language_code: "en",
          title: " Card ",
          subtitle: key === "card" ? " Subtitle " : null,
          blueprint_id: blueprint,
          category_ids: ["ctg_1"],
          status: "published",
          product_measure_snapshots: products.map((product) => measure("cat_" + key, product)),
          product_schema: {
            dimensions: [
              {
                dimensionId: "grader",
                dimensionName: "Grader",
                allowedOptions: [{ optionId: "psa", code: "PSA", labels: [{ locale: "en", value: "PSA" }] }],
              },
            ],
          },
        });
      await catalog("card", ["cat_card::", PSA]);
      for (const key of ["ruled", "unruled", "snapped", "fading", "unknown"]) await catalog(key, [`cat_${key}::`]);
      await catalog("bare", []);
      await catalog("photo", ["cat_photo::"], "bpt_2");
      await rows("marketplace", "event_projection_group_generations", {
        target_context_name: "marketplace",
        projection_name: "marketplace-catalog-item-projection",
        state: "active",
        updated_at: since,
      });
      const shelf = (id: string, city: string) =>
        rows("marketplace", "marketplace_supply_locations", {
          storage_location_id: id,
          account_id: SELLER,
          name: " Shelf ",
          ship_from_code: " US-IL ",
          ship_from_address: {
            name: " Fixture Shop ",
            line1: "1 Test Way",
            line2: null,
            city,
            state: "IL",
            postalCode: "60601",
            country: "us",
          },
        });
      await shelf("loc_1", " Testville ");
      await shelf("loc_nowhere", " ");
      const rule = (ruleId: string, selector: Data, outcome: Data) => ({
        ruleId,
        explanationCode: "listing-evidence." + ruleId,
        priority: 1,
        selector: {
          catalogItemIds: [],
          productIds: [],
          blueprintIds: [],
          categoryIds: [],
          options: [],
          gradedItem: null,
          priceBand: null,
          seller: { minimumReviewCount: null, badgeKeys: [], riskLevels: [] },
          ...selector,
        },
        outcome: {
          minimumPhotoCount: 0,
          requiredSlots: [],
          sellerTrust: null,
          buyerAcknowledgment: "none",
          ...outcome,
        },
      });
      const evidence = {
        schemaVersion: 1,
        policyName: "Fixture",
        lifecycle: "active",
        sourcePolicyDocumentId: null,
        validation: null,
        rules: [
          rule("every", { blueprintIds: ["bpt_1"] }, {}),
          rule("photo", { blueprintIds: ["bpt_2"] }, { minimumPhotoCount: 1 }),
          rule(
            "psa",
            { options: [{ dimensionId: "grader", optionId: "psa" }] },
            { certificateNumber: { minimumDigits: 8, maximumDigits: 10 } },
          ),
        ],
      };
      await document("marketplace", "pol_now", "listing-evidence", evidence);
      await rows("marketplace", "platform_policy_document_history", {
        event_id: "pol_now_1",
        document_id: "pol_now",
        policy_key: "marketplace.listing-evidence",
        event_type: "written",
        actor_user_id: "usr_operator",
        status: "active",
        value: evidence,
        effective_from: since,
        recorded_at: since,
      });

      // What selling costs, and who has terms. One seller only Identity knows yet, and one nobody does.
      const account = (id: string) =>
        rows("commercial-terms", "commercial_terms_account_pages", {
          account_id: id,
          name: "Shop",
          display_name: "Shop",
          account_type: "business",
          status: "active",
          updated_at: since,
        });
      for (const id of [SELLER, "acc_second"]) await account(id);
      await document("commercial-terms", "cts_now", "marketplace-sales-fee-schedule", {
        label: "Standard",
        marketplaceSalesFeePercentageBps: 950,
        marketplaceSalesFeeFixedAmount: "0.30",
        marketplaceSalesFeeCapAmount: "50.00",
        shippingAllowancePercentageBps: 400,
      });
      await wrote("identity", "identity.account-acc_new", [
        [
          "identity.account.created",
          { accountId: "acc_new", name: "New", displayName: "New", accountType: "personal", ownerUserId: "usr_new" },
        ],
      ]);

      // What Pricing has of the market and of the sellers' rules.
      const seen = ["pricing-inventory-input-projection:inventory:v3", "pricing-market-trades-projection:ordering:v3"];
      await rows(
        "pricing",
        "event_subscription_checkpoints",
        ...seen.map((checkpoint_key) => ({
          checkpoint_key,
          projection_name: checkpoint_key,
          source_context_name: "fixture",
          subscription_version: 1,
          last_global_position: 40,
          updated_at: at,
        })),
      );
      const estimated = (key: string, amount: string, product = `cat_${key}::`) =>
        rows("pricing", "pricing_market_price_estimates", {
          catalog_catalog_item_id: "cat_" + key,
          product_id: product,
          estimate_version: 1,
          window_started_at: at,
          window_ended_at: at,
          amount,
          currency_code: "USD",
          confidence: "medium",
          platform_verified_trade_count: 3,
          platform_trade_count: 3,
          external_comp_count: 0,
          estimated_at: at,
          fresh_until: "2100-01-01",
          disclosure: "account",
          updated_at: at,
        });
      for (const key of ["card", "ruled", "snapped", "fading", "bare", "photo"]) await estimated(key, "9.00");
      await estimated("card", "19.00", PSA);
      await rows(
        "pricing",
        "pricing_catalog_item_inputs",
        ...["ruled", "unruled", "snapped"].map((key) => ({
          catalog_item_id: "cat_" + key,
          language_code: "en",
          title: "Card",
          status: "active",
          category_ids: ["ctg_" + key],
          updated_at: at,
        })),
      );
      const saved = (key: string, seller: string, directive?: Data) =>
        rows("pricing", "pricing_repricing_policies", {
          policy_id: `rpp_${key}_${seller}`,
          seller_account_id: seller,
          name: "Fixture",
          status: "active",
          scope_kind: "catalog-filter",
          scope_category_ids: ["ctg_" + key],
          scope_listing_ids: [],
          excluded_listing_ids: [],
          rules: rulesOf(directive),
          max_changes_per_day: 5,
          created_at: at,
          updated_at: at,
        });
      await saved("ruled", SELLER);
      await saved("unruled", SELLER);
      await saved("snapped", "acc_late", {
        guardrails: [
          {
            kind: "shipping-threshold-snap",
            thresholdsCents: "founder-usd",
            netCostCents: [0, 0, 0, 0],
            minimumSamples: 20,
            rangeBps: 500,
          },
        ],
      });

      const stock = (key: string, own: Data = {}) => ({
        item_id: "inv_" + key,
        account_id: SELLER,
        catalog_catalog_item_id: "cat_card",
        product_id: "cat_card::",
        storage_location_id: "loc_1",
        total_quantity: 4,
        acquisition_cost_amount: "1.50",
        acquisition_cost_currency_code: "USD",
        ...own,
      });
      const stocked = (key: string, own?: Data) => rows("marketplace", "marketplace_supply_items", stock(key, own));
      const of = (key: string) => ({ catalog_catalog_item_id: "cat_" + key, product_id: `cat_${key}::` });
      const slab = (certificationNumber: string | null) => ({
        product_id: PSA,
        selected_options: [{ dimensionId: "grader", optionId: "psa" }],
        graded_card: {
          gradingCompany: "PSA",
          grade: "10",
          certificationNumber,
          conditionDescriptors: ["Centered"],
          population: { populationAtGrade: 12, populationHigher: null, source: "PSA", asOf: "2026-12-01" },
        },
      });
      let holds = 0;
      const held = (key: string, quantity: number, status = "active") =>
        rows("marketplace", "marketplace_supply_holds", {
          hold_id: `hld_${++holds}`,
          account_id: SELLER,
          item_id: "inv_" + key,
          quantity,
          purpose: "order",
          status,
        });
      /** A listing of an item as Marketplace's pages show it. */
      const shown = (key: string, status: string) =>
        rows("marketplace", "marketplace_listing_pages", {
          listing_id: `lst_shown-${key}-${status}`,
          account_id: SELLER,
          inventory_item_id: "inv_" + key,
          catalog_catalog_item_id: "cat_card",
          product_id: "cat_card::",
          price_amount: "9.00",
          quantity_cap: 1,
          status,
        });
      const gone = () =>
        both(
          "marketplace",
          `TRUNCATE marketplace_unlisted_stock_reviews,marketplace_unlisted_stock_review_items,marketplace_supply_items,marketplace_supply_holds,
            marketplace_listing_pages,event_owner_stream_invalidations,event_store_aggregate_snapshots,event_store_streams CASCADE`,
        );
      /** The seller asks for prices, in both runtimes. */
      const start = async (seller = SELLER) => {
        for (const side of sides) await marketplaceOf(side).unlistedStock.start(seller);
        const sql = "SELECT pricing_id FROM marketplace_unlisted_stock_reviews WHERE account_id=$1";
        const [own] = await all(inc.marketplace, sql, [seller]);
        await native.marketplace.query(
          "UPDATE marketplace_unlisted_stock_reviews SET pricing_id=$2 WHERE account_id=$1",
          [seller, own!.pricing_id],
        );
        return String(own!.pricing_id);
      };
      const revision = async (side: Side, seller: string) =>
        (await marketplaceOf(side).unlistedStock.read(seller)).review!.revision;
      const answered = async (prices: Readonly<Record<string, string | null>>, seller = SELLER) => {
        for (const side of sides)
          await marketplaceOf(side).unlistedStock.setPrices({
            accountId: seller,
            revision: await revision(side, seller),
            prices: Object.entries(prices).map(([key, priceAmount]) => ({
              inventoryItemId: "inv_" + key,
              priceAmount,
            })),
          });
      };
      const confirm = async (seller = SELLER) => {
        for (const side of sides)
          await marketplaceOf(side).unlistedStock.confirm(
            { accountId: seller, revision: await revision(side, seller) },
            by(seller),
          );
      };

      // What the native job stored in Marketplace since this was last asked, by item.
      let last = 0;
      const news = async () => {
        const made = await all(
          native.marketplace,
          `SELECT stream_id,payload->>'inventoryItemId' AS item FROM event_store_events WHERE event_type='${CREATED}'`,
        );
        const itemOf = new Map(made.map(({ stream_id, item }) => [String(stream_id), String(item)]));
        const stored = await all(
          native.marketplace,
          "SELECT global_position::int AS at,stream_id,event_type,payload FROM event_store_events WHERE global_position>$1 ORDER BY 1",
          [last],
        );
        last = Math.max(last, ...stored.map((row) => Number(row.at)));
        const told = new Map<string, string[]>();
        for (const { stream_id, event_type, payload } of stored) {
          const stream = String(stream_id);
          const item = itemOf.get(stream) ?? stream.replace("marketplace.inventory-listing-capacity-", "");
          const { priceAmount, priceCurrencyCode, quantityCap, listingIds } = payload as Data;
          const what = String(event_type).replace(/^marketplace[.](?:listing[.])?/u, "");
          const more =
            event_type === CREATED
              ? ` ${String(priceAmount)} ${String(priceCurrencyCode)} x${String(quantityCap)}`
              : Array.isArray(listingIds)
                ? ` ${listingIds.length}`
                : "";
          told.set(item, [...(told.get(item) ?? []), what + more]);
        }
        return [...told].map(([item, facts]) => `${item.replace("inv_", "")}: ${facts.join(", ")}`).join("; ");
      };
      /** What the reviews say of their items. */
      const said = async (side: Side = native) => {
        const rows = await all(
          side.marketplace,
          `SELECT concat_ws(' ',replace(inventory_item_id,'inv_',''),'x'||quantity,coalesce(price_amount||' '||price_currency_code,'unpriced'),price_basis,
              CASE WHEN blocked THEN 'blocked' END,outcome,reason,CASE WHEN attempts>0 THEN 'after '||attempts END) AS line
            FROM marketplace_unlisted_stock_review_items ORDER BY account_id,inventory_item_id COLLATE "C"`,
        );
        return rows.map(({ line }) => String(line)).join("; ");
      };
      /** Where the reviews stand, and how long one waits if it does. */
      const state = async (side: Side = native) => {
        const rows = await all(
          side.marketplace,
          `SELECT concat_ws(' ',status,'revision',revision,CASE WHEN available_at>updated_at THEN 'for '||extract(epoch FROM available_at-updated_at)::int||'s' END) AS line
            FROM marketplace_unlisted_stock_reviews ORDER BY account_id`,
        );
        return rows.map(({ line }) => String(line)).join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...said: string[]) => {
        receipts.push(`${tag}=${said.join(" | ")}`);
        console.info(receipts.at(-1));
      };

      const none = (rows: readonly Data[]) => {
        for (const row of rows) expect(Object.values(row)).not.toContain(false);
        return rows;
      };
      /**
       * Equal. The `outcome` is so whenever the job ran, and the `rows` also where what a listing has to show was
       * stored though it did not go on sale.
       */
      const parity = async (what: "all" | "outcome" | "rows" = "all") => {
        const [ours, theirs] = [native.marketplace, inc.marketplace];
        expect(none(await reviews(ours))).toEqual(await reviews(theirs));
        expect(none(await items(ours))).toEqual(await items(theirs));
        expect(await predicates(ours)).toEqual(await predicates(theirs));
        for (const side of sides)
          expect(await all(side.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (what === "rows") return;
        expect(none(await facts(ours))).toEqual(await facts(theirs));
        expect(none(await heads(ours))).toEqual(await heads(theirs));
        for (const where of contexts)
          if (where !== "control") expect(await counts(native[where])).toEqual(await counts(inc[where]));
        if (what === "all") expect(await schedules(native.control)).toEqual(await schedules(inc.control));
      };
      /** How many items have a listing, each of them one that went on sale once. */
      const single = async (side: Side = native) => {
        const rows = await all(
          side.marketplace,
          `SELECT created.payload->>'inventoryItemId' AS item,count(sale.event_id)::int AS sales,count(DISTINCT created.stream_id)::int AS listings
              FROM event_store_events created
              LEFT JOIN event_store_events sale ON sale.stream_id=created.stream_id AND sale.event_type='${PUBLISHED}'
              WHERE created.event_type='${CREATED}' GROUP BY 1`,
        );
        expect(rows.filter(({ sales, listings }) => sales !== 1 || listings !== 1)).toEqual([]);
        return rows.length;
      };

      const until = async (what: string, met: () => Promise<boolean>) => {
        for (let tries = 0; !(await met()); tries++) {
          if (tries > 3_000) throw new Error("it never came to " + what);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };
      const busy = async (where: string) =>
        (await all(pools.control, `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${where}`))
          .length > 0;
      const asleep = () => busy("wait_event='PgSleep'");
      /** Each such fact does this first. */
      const hinder = (type: string, how: string, side: Side = native) =>
        side.marketplace
          .query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
            CREATE TRIGGER hinder BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.event_type='${type}') EXECUTE FUNCTION hinder()`);
      const slow = (type: string, seconds: number) => hinder(type, `PERFORM pg_sleep(${seconds})`);
      const unhinder = (side: Side = native) => side.marketplace.query("DROP FUNCTION hinder() CASCADE");
      const stored = (type: string, count: number) =>
        until(`${count} of ${type}`, async () => {
          const rows = await all(native.marketplace, "SELECT 1 FROM event_store_events WHERE event_type=$1", [type]);
          return rows.length >= count;
        });
      const comeDue = (side: Side) => side.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      /** No review waits any longer. */
      const lapse = () => both("marketplace", "UPDATE marketplace_unlisted_stock_reviews SET available_at=updated_at");

      await withProbe(config, passwords, async (begin) => {
        const probe = async (input?: ProbeInput) => {
          await comeDue(native);
          return begin(input).receipt();
        };
        /** One pass of the incumbent. */
        const ts = async (side: Side = inc, owner = WORKER) => {
          await comeDue(side);
          let waits = "";
          const runner = incumbent(side, (line) => (waits += line));
          try {
            const turn = await tryRunWithRenewedLease(
              createPostgresWorkerLeasePort(side.control),
              { leaseName: "job:" + job, ownerId: owner, ttlMs: 30_000, renewIntervalMs: 1_500 },
              () => runner.runOnce({} as never),
            );
            return turn.acquired ? `processed ${turn.result.processed}${waits}` : "contended";
          } catch (error) {
            return `threw "${error instanceof Error ? error.message : "?"}"`;
          }
        };
        /** A pass of each, and the same rows and facts after it. */
        const agree = async (tag: string, ...then: (() => Promise<string>)[]) => {
          await compared(tag, ...then);
          await parity();
        };
        const compared = async (tag: string, ...then: (() => Promise<string>)[]) => {
          const passes = [await probe(), await ts()];
          for (const one of then) passes.push(await one());
          note(tag, ...passes);
        };
        /** As many passes as leave nothing to do. */
        const drain = async (pass: () => Promise<string>, idle: string) => {
          for (const passes: string[] = []; ; ) {
            passes.push(await pass());
            if (passes.at(-1) === idle) return passes.slice(0, -1).join(", ");
            if (passes.length > 50) throw new Error("the job works without an end: " + passes.join(", "));
          }
        };
        const [ours, theirs] = [() => drain(probe, IDLE), () => drain(ts, "processed 0")];
        /** The prices of the seller's stock. */
        const priced = async (seller = SELLER) => {
          const pricing = await start(seller);
          expect(await ours()).toMatch(/^ran \d+ \d+ \d+(?:, ran \d+ \d+ \d+)*$/u);
          await theirs();
          await parity();
          return pricing;
        };
        /** Stock of these items, priced and confirmed. */
        const confirmed = async (keys: readonly string[], seller = SELLER) => {
          for (const key of keys) await stocked(key, { account_id: seller });
          const pricing = await priced(seller);
          await confirm(seller);
          return pricing;
        };

        // Each item is priced by its seller's rules or at the market's price, or has the reason why not.
        await agree("a-nothing");
        await stocked("plain");
        await stocked("partly", { total_quantity: 5 });
        await held("partly", 2);
        await held("partly", 1, "released");
        await stocked("all-held", { total_quantity: 2 });
        await held("all-held", 2);
        await stocked("drafted");
        await shown("drafted", "draft");
        await stocked("withdrawn");
        await shown("withdrawn", "withdrawn");
        await stocked("theirs", { account_id: "acc_second" });
        await stocked("bare", of("bare"));
        await stocked("bare-unknown", { ...of("bare"), product_id: "cat_bare::other" });
        await stocked("nameless", of("nameless"));
        await stocked("graded", slab("1234 5678"));
        await stocked("ruled", of("ruled"));
        await stocked("unruled", of("unruled"));
        await stocked("unknown", of("unknown"));
        await start();
        await agree("a-priced", state, said);
        await answered({ unknown: "12.5", partly: null, "bare-unknown": "3.00" });
        await confirm();
        await agree("a-listed", state, said, news);
        await agree("a-idle");
        for (const key of ["plain", "graded", "ruled", "unknown", "withdrawn"]) await shown(key, "active");
        await both("marketplace", "DELETE FROM marketplace_supply_items WHERE item_id='inv_unruled'");
        await start();
        await agree("a-again", state, said, news);
        await gone();
        console.info("a: the prices of unlisted stock");

        // More items than a page of prices, and of those with one more than a page of listings.
        await both(
          "marketplace",
          `INSERT INTO marketplace_supply_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
              SELECT 'inv_'||lpad(n::text,4,'0'),'${SELLER}',card,card||'::','loc_1',1
                FROM generate_series(1,501) AS n,LATERAL (SELECT CASE WHEN n>456 THEN 'cat_card' ELSE 'cat_unknown' END AS card) c`,
        );
        await start();
        note("b-prices", await ours(), await theirs(), await state());
        await parity();
        await confirm();
        note("b-listings", await ours(), await theirs(), await state(), String(await single()));
        await parity();
        await news();
        await gone();
        // Of several sellers the one that has waited longest is next.
        await stocked("first");
        await stocked("second", { account_id: "acc_second" });
        await start("acc_second");
        await start();
        await agree("b-turns", state);
        await agree("b-turns-then", state);
        await gone();
        console.info("b: pages and turns");
        // What happened to an item after it was priced keeps it from sale, and the review says why.
        for (const key of ["sold", "by-hand", "elder", "elder-withdrawn", "gone", "coin", "euro", "fine"])
          await stocked(key);
        await stocked("moved", { storage_location_id: "loc_nowhere" });
        await stocked("photo", of("photo"));
        await stocked("faded", of("fading"));
        await stocked("slab-short", slab("1234567"));
        await stocked("slab-uncertified", slab(null));
        await priced();
        await held("sold", 4);
        for (const side of sides)
          await marketplaceOf(side).listings.createListing(
            {
              accountId: SELLER as never,
              inventoryItemId: "inv_by-hand",
              priceAmount: "9.00",
              priceCurrencyCode: "USD",
              quantityCap: null,
              idempotencyKey: "fixture_drafted_by_hand_0001",
            },
            by(SELLER),
          );
        // From before Marketplace kept which listings an item has.
        const [draft] = await all(
          inc.marketplace,
          `SELECT payload::text AS payload FROM event_store_events WHERE event_type='${CREATED}'`,
        );
        const model = JSON.parse(
          String(draft!.payload).replaceAll(/\d{4}-\d\d-\d\dT[0-9:.]+Z/gu, "2026-12-01T09:00:00.000Z"),
        ) as Data;
        const withdrawal: Fact = ["marketplace.listing.withdrawn", {}];
        for (const [key, then] of [
          ["elder", []],
          ["elder-withdrawn", [withdrawal]],
        ] as const)
          await wrote("marketplace", "marketplace.listing-lst_" + key, [
            [CREATED, { ...model, listingId: "lst_" + key, inventoryItemId: "inv_" + key }],
            ...then,
          ]);
        await both("marketplace", "DELETE FROM marketplace_supply_items WHERE item_id='inv_gone'");
        await both(
          "marketplace",
          "UPDATE marketplace_catalog_items SET product_measure_snapshots='[]' WHERE catalog_item_id='cat_fading'",
        );
        for (const [key, currency] of [
          ["coin", "US"],
          ["euro", "eur"],
        ])
          await both(
            "marketplace",
            "UPDATE marketplace_unlisted_stock_review_items SET price_currency_code=$2 WHERE inventory_item_id=$1",
            ["inv_" + key, currency],
          );
        await confirm();
        await news();
        await agree("c-refused", state, said, news);
        await lapse();
        await agree("c-refused-then", state, said, news);
        await gone();
        console.info("c: what keeps an item from sale");

        // An item that was added from a seller's eBay listing stays off sale while that listing may still sell it.
        const added = (key: string, own: Data = {}) =>
          rows("channels", "channels_ebay_card_origins", {
            account_id: SELLER,
            item_id: "inv_" + key,
            binding_id: "bnd_1",
            external_listing_id: "110000000001",
            added_at: at,
            hold_ids: [],
            retry_at: at,
            attempts: 0,
            ...own,
          });
        const linked = (key: string, variation: string, account = SELLER) =>
          rows("channels", "channels_ebay_sale_links", {
            connection_id: "con_" + key,
            external_listing_id: "110000000001",
            variation,
            account_id: account,
            listing_id: "lst_" + key,
            inventory_item_id: "inv_" + key,
            counted_from: at,
            sales_from: at,
            sold_base: 0,
          });
        for (const key of ["lent", "answered", "managed", "recorded", "theirs-managed", "other"]) await stocked(key);
        await stocked("slab-lent", slab(null));
        for (const key of ["lent", "managed", "recorded", "theirs-managed", "slab-lent"]) await added(key);
        await added("answered", { confirmed_at: at });
        await added("other", { account_id: "acc_second" });
        await linked("managed", "");
        // One that only records the eBay listing's orders, and one of somebody else.
        await linked("recorded", "added");
        await linked("theirs-managed", "", "acc_second");
        await priced();
        await confirm();
        await news();
        await agree("c-elsewhere", state, said, news);
        await gone();
        // While nothing says whether it may, no item goes on sale. Each is tried again.
        const away = (from: string, to: string) => both("channels", `ALTER TABLE ${from} RENAME TO ${to}`);
        await confirmed(["lent", "plain"]);
        await away("channels_ebay_card_origins", "gone_origins");
        await agree("c-unasked", state, said, news);
        await away("gone_origins", "channels_ebay_card_origins");
        await lapse();
        await agree("c-unasked-then", state, said, news);
        for (const table of ["channels_ebay_card_origins", "channels_ebay_sale_links"]) {
          await both("channels", `DELETE FROM ${table}`);
        }
        await gone();

        // A failure that says nothing of an item makes the review wait half a minute. The item is tried five times.
        await confirmed(["one", "two"], "acc_nobody");
        for (const tag of ["d-nobody", "d-nobody-2", "d-nobody-3", "d-nobody-4", "d-nobody-5", "d-nobody-over"]) {
          await agree(tag, state, said);
          await agree(tag + "-waits");
          await lapse();
        }
        note("d-nobody-news", await news());
        await gone();
        await confirmed(["one"], "acc_new");
        await agree("d-new", state, said, news);
        await gone();
        // While what the Catalog says of the cards is loaded again, a rule for other cards may be for this one too.
        const copy = (state: string, rebuilding: number | null) =>
          both("marketplace", "UPDATE event_projection_group_generations SET state=$1,rebuilding_generation=$2", [
            state,
            rebuilding,
          ]);
        await copy("rebuilding", 2);
        await confirmed(["one"]);
        await agree("d-loading", state, said, news);
        await copy("active", null);
        await lapse();
        await agree("d-loaded", state, said, news);
        await gone();
        await stocked("cheap");
        await priced();
        await answered({ cheap: "0.10" });
        await confirm();
        await agree("d-cheap", state, said, news);
        await gone();
        for (const [tag, type, code] of [
          ["d-create", CREATED, "P0001"],
          ["d-publish", PUBLISHED, "P0001"],
          ["d-create-for-now", CREATED, "55P03"],
          ["d-publish-for-now", PUBLISHED, "55P03"],
        ] as const) {
          await confirmed(["a", "b", "c-barred", "d", "e", "f"]);
          const how = `IF NEW.payload->>'inventoryItemId'='inv_c-barred' OR EXISTS (SELECT 1 FROM event_store_events own
              WHERE own.stream_id=NEW.stream_id AND own.payload->>'inventoryItemId'='inv_c-barred')
              THEN RAISE EXCEPTION 'Refused here.' USING ERRCODE='${code}'; END IF`;
          for (const side of sides) await hinder(type, how, side);
          // The incumbent stores what the listing has to show before it puts it on sale, and the native job with that.
          const what = type === PUBLISHED ? "rows" : "all";
          await compared(tag, state, said, news);
          await parity(what);
          for (const side of sides) await unhinder(side);
          await lapse();
          await compared(tag + "-over", state, said, news);
          await parity(what);
          await gone();
        }
        // Without all that a seller's rules ask for, both wait with the prices, and say for what.
        await stocked("late", { ...of("snapped"), account_id: "acc_late" });
        await start("acc_late");
        await agree("d-prices", state, said);
        await account("acc_late");
        // A share that is no number, and one that no integer of PostgreSQL holds.
        const charged = (share: string) =>
          both(
            "commercial-terms",
            "UPDATE platform_policy_documents SET value=jsonb_set(value,'{marketplaceSalesFeePercentageBps}',$1::text::jsonb)",
            [share],
          );
        for (const [tag, share] of [
          ["d-prices-unread", '"none"'],
          ["d-prices-too-large", "2147483648"],
        ] as const) {
          await charged(share);
          await lapse();
          await agree(tag, state, said);
        }
        // Nothing waits for the terms of a seller who may not sell. The rules price without their fees.
        const stands = (status: string) =>
          both("commercial-terms", "UPDATE commercial_terms_account_pages SET status=$1 WHERE account_id='acc_late'", [
            status,
          ]);
        await stands("suspended");
        await lapse();
        await agree("d-prices-suspended", state, said);
        await stands("active");
        await charged("950");
        await start("acc_late");
        await agree("d-prices-over", state, said);
        await gone();
        // Nor does it list for a review that does not say who confirmed it.
        await confirmed(["one"]);
        await native.marketplace.query("UPDATE marketplace_unlisted_stock_reviews SET event_context='{}'");
        note("d-anonymous", await probe(), await state(), await said());
        await gone();
        console.info("d: failures");

        // An item goes on with the draft its first try made, whatever its seller did with that since.
        const keys = [
          "kept",
          "published",
          "paused",
          "capped",
          "overcapped",
          "fewer",
          "emptied",
          "withdrawn",
          "reserved",
        ];
        const pricing = await confirmed(keys);
        const drafts = new Map<string, string>();
        for (const side of sides) {
          const { listings } = marketplaceOf(side);
          for (const key of keys) {
            const idempotencyKey = createHash("sha256")
              .update(JSON.stringify(["unlisted-stock", pricing, "inv_" + key]))
              .digest("hex");
            const { listingId } = await listings.createListingForUnlistedStock(
              {
                accountId: SELLER as never,
                inventoryItemId: "inv_" + key,
                priceAmount: "9.00",
                priceCurrencyCode: "USD",
                idempotencyKey,
                earlierListingIds: [],
              },
              by(SELLER),
            );
            drafts.set(key, listingId);
          }
          const hand = (key: string, what: string) => ({
            accountId: SELLER,
            listingId: drafts.get(key)!,
            idempotencyKey: `fixture_${what}_by_hand_${key}`,
          });
          await listings.publishListing(hand("published", "published"), by(SELLER));
          await listings.publishListing(hand("paused", "published"), by(SELLER));
          await listings.pauseListing(hand("paused", "paused"), by(SELLER));
          await listings.updateListingQuantityCap({ ...hand("capped", "capped"), quantityCap: 2 }, by(SELLER));
          await listings.updateListingQuantityCap({ ...hand("overcapped", "capped"), quantityCap: 4 }, by(SELLER));
          await listings.withdrawListing(hand("withdrawn", "withdrawn"), by(SELLER));
        }
        for (const key of ["capped", "overcapped", "fewer"]) await held(key, 1);
        await held("emptied", 4);
        // Either settles a request that reserved the listing before it puts it on sale.
        const target = { listingId: drafts.get("reserved")!, priceAmount: "4.50" };
        const predicate = `predicate:["repricing-listing","${target.listingId}"]`;
        const reservation = {
          reservationId: "res_o",
          operationId: "op_o",
          ownerStreamId: predicate,
          purpose: "repricing-listing",
          resourceKey: predicate,
          consumer: { storeId: "marketplace", incarnation: "fixture", requestId: "o" },
          seal: { version: 2, storeIncarnation: "fixture" },
          target,
          commandFingerprint: "print_o",
        };
        await both("marketplace", "DELETE FROM event_configuration_store_identity");
        await both(
          "marketplace",
          "INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')",
        );
        await both(
          "marketplace",
          `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ('res_o','op_o',$1,'repricing-listing',$1,'marketplace','fixture','o',2,'fixture',$2::text::jsonb,'print_o','OPEN',now())`,
          [predicate, JSON.stringify(target)],
        );
        await both(
          "marketplace",
          "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace','o','OPEN',$1::text::jsonb,now(),now())",
          [
            JSON.stringify({
              consumerStoreId: "marketplace",
              consumerIncarnation: "fixture",
              requestId: "o",
              commandFingerprint: "print_o",
              target,
              reservations: [reservation],
              preparationDeadline: "2026-12-02T10:01:00.000Z",
            }),
          ],
        );
        await news();
        await agree("e-drafts", state, said, news);
        for (const side of sides) {
          const sql = `SELECT r.status,r.release_status,t.status AS request FROM event_owner_stream_reservations r
              JOIN event_request_terminals t ON t.request_id=r.request_id`;
          expect(await all(side.marketplace, sql)).toEqual([
            { status: "RELEASED", release_status: "ABORTED", request: "ABORTED" },
          ]);
        }
        await gone();
        console.info("e: drafts of an earlier try");
        // A worker that dies keeps its lease until it expires. No item it listed is listed again and none it put on
        // sale goes on sale again, and whoever goes on finds what it left.
        const five = ["a", "b", "c", "d", "e"];
        const revive = async () => {
          await until(
            "the end of its sessions",
            async () => !(await busy("usename LIKE 'unlisted!_stock!_%' ESCAPE '!'")),
          );
          await native.control.query("UPDATE platform_control_leases SET expires_at=now()");
        };
        /** One that dies while the second of these facts is under way. */
        const killed = async (tag: string, type: string) => {
          await confirmed(five);
          await slow(type, 0.6);
          await comeDue(native);
          const dying = begin();
          await stored(type, 1);
          await until("the next one under way", asleep);
          await dying.crash();
          await revive();
          await unhinder();
          note(tag, await state(), await said(), await news());
        };
        const over = async (tag: string, pass: () => Promise<string>, told: () => Promise<string> = news) => {
          note(tag, await pass(), await ts(), await state(), await said(), await told());
          expect(await single()).toBe(five.length);
          await parity("outcome");
          await gone();
        };
        await killed("f-killed-creating", CREATED);
        await over("f-killed-creating-over", probe);
        await killed("f-killed-publishing", PUBLISHED);
        await over("f-killed-publishing-over", probe);
        await killed("f-killed-handed-back", PUBLISHED);
        // The incumbent lists four at once, so the order of what it stored is its own.
        await over(
          "f-killed-handed-back-over",
          () => ts(native),
          async () => String(((await news()).match(/published/gu) ?? []).length),
        );
        console.info("f: a worker that died");

        // Another worker takes the lease while an item goes on sale. The job stores nothing more, and the item it was
        // at is put on sale by whoever goes on.
        await confirmed(five);
        await slow(PUBLISHED, 0.6);
        await comeDue(native);
        const deposed = begin();
        await stored(PUBLISHED, 1);
        await until("the next one under way", asleep);
        await native.control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
        await native.control.query(
          "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
        );
        note("g-deposed", await deposed.receipt(), await state(), await said(), await news());
        await native.control.query("DELETE FROM platform_control_leases");
        await unhinder();
        await over("g-deposed-over", probe);
        // A second worker waits its turn, whichever runtime it has.
        await confirmed(five);
        await slow(CREATED, 0.6);
        await comeDue(native);
        const first = begin();
        await until("an item under way", asleep);
        const [second, third] = [
          await begin({ owner: "another-worker" }).receipt(),
          await ts(native, "a-third-worker"),
        ];
        note("g-second", await first.receipt(), second, third, await ts(), await state(), await news());
        await unhinder();
        expect(await single()).toBe(five.length);
        await parity("outcome");
        await gone();
        // Even both at once, as when a lease is lost unseen, list no item twice.
        const twelve = Array.from({ length: 12 }, (_, i) => "of-" + String(i).padStart(2, "0"));
        await confirmed(twelve);
        await slow(CREATED, 0.05);
        await comeDue(native);
        const alone = begin();
        const beside = marketplaceOf(native)
          .unlistedStock.run()
          .catch(() => 0);
        await Promise.all([alone.receipt(), beside]);
        await unhinder();
        await lapse();
        await ours();
        note("g-together", await state(), String(await single()), await theirs());
        expect(await single(inc)).toBe(twelve.length);
        const outcomes = async (side: Side) => (await said(side)).replaceAll(/ after \d+/gu, "");
        expect(await outcomes(native)).toBe(await outcomes(inc));
        await news();
        await gone();
        // So does one whose draft the other makes after this one read that it has none.
        await confirmed(["met"]);
        await slow(CREATED, 1.5);
        await comeDue(native);
        const other = marketplaceOf(native)
          .unlistedStock.run()
          .catch(() => 0);
        await until("the other's draft under way", asleep);
        const terms = await pools.control.connect();
        try {
          await terms.query("BEGIN");
          await terms.query(
            `LOCK TABLE ${logins["commercial-terms"].schema}.commercial_terms_account_pages IN ACCESS EXCLUSIVE MODE`,
          );
          const meeting = begin();
          await until("the terms it waits for", () =>
            busy(`wait_event_type='Lock' AND usename='${logins["commercial-terms"].role}'`),
          );
          await stored(CREATED, 1);
          await terms.query("COMMIT");
          await other;
          note("g-met", await meeting.receipt(), await outcomes(native), String(await single()));
        } finally {
          terms.release();
        }
        await unhinder();
        await news();
        await gone();
        // An item its seller puts on sale between the job's read and its append is on sale.
        await confirmed(["moving"]);
        await slow(PUBLISHED, 1.5);
        await comeDue(native);
        const passing = begin();
        await until("a sale under way", asleep);
        const [moving] = await all(
          native.marketplace,
          `SELECT stream_id FROM event_store_events WHERE event_type='${CREATED}'`,
        );
        const byHand = marketplaceOf(native).listings.publishListing(
          {
            accountId: SELLER,
            listingId: String(moving!.stream_id).replace("marketplace.listing-", ""),
            idempotencyKey: "fixture_published_by_hand_moving",
          },
          by(SELLER),
        );
        await byHand.catch(() => undefined);
        note("g-moving", await passing.receipt(), await said(), String(await single()));
        await unhinder();
        await news();
        await gone();
        console.info("g: several workers");

        // A page that takes longer than half a minute is left where it is, and the next pass goes on with it.
        const many = Array.from({ length: 40 }, (_, i) => "of-" + String(i).padStart(2, "0"));
        await confirmed(many);
        await slow(CREATED, 1.1);
        const long = await probe();
        const [, listed] = /^ran 40 (\d+) \1$/u.exec(long) ?? [];
        expect(Number(listed), long).toBeGreaterThan(8);
        expect(Number(listed), long).toBeLessThan(40);
        await unhinder();
        note("h-long", await state());
        await ours();
        await theirs();
        note("h-long-over", await state(), String(await single()));
        await parity("outcome");
        await news();
        await gone();
        console.info("h: a page of several passes");

        // Those who follow Marketplace hear of each fact from either.
        const wakes: Data[] = [];
        let drained: () => void = () => {};
        listener.on("notification", ({ payload }) => {
          const wake = JSON.parse(payload ?? "null") as Data;
          if ("drain" in wake) return drained();
          wakes.push((wake.payload as Data | undefined) ?? wake);
        });
        await listener.query("LISTEN " + channel);
        const heard = async (side: Side) => {
          const seen = new Promise<void>((resolve) => (drained = resolve));
          await pools.control.query("SELECT pg_notify($1,'{\"drain\":true}')", [channel]);
          await seen;
          const spans = wakes
            .splice(0)
            .map((wake) => [Number(wake.firstGlobalPosition), Number(wake.lastGlobalPosition)] as const);
          const facts = await all(
            side.marketplace,
            "SELECT global_position::int AS at FROM event_store_events ORDER BY 1",
          );
          const told = facts.filter(({ at }) => spans.some(([from, to]) => from <= Number(at) && Number(at) <= to));
          expect(told).toEqual(facts);
          return `${facts.length} facts`;
        };
        await confirmed(["woken"]);
        wakes.splice(0);
        note("i-woken", await probe(), await heard(native), await ts(), await heard(inc));
        await parity();
        await gone();
        // It is not due again before its interval is over.
        note("i-interval", await probe({ interval: 3_600_000, passes: 2 }));
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release(true);
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What a pass of the native job took, was done with, priced or put on sale and could not do, what the incumbent
// processed or threw where it has the same review, how the review was left, what it says of its items, and what was
// stored in Marketplace of each.
const RECEIPTS: string[] = [
  "a-nothing=ran 0 0 0 | processed 0",
  "a-priced=ran 10 10 6 | processed 10 | ready revision 2 | bare x4 9.00 USD market blocked shipping-measure-missing; bare-unknown x4 unpriced blocked shipping-measure-missing; graded x4 19.00 USD market; nameless x4 unpriced blocked shipping-measure-missing; partly x3 9.00 USD market; plain x4 9.00 USD market; ruled x4 8.99 USD rules; unknown x4 unpriced no-market-price; unruled x4 unpriced rules-set-no-price; withdrawn x4 9.00 USD market",
  "a-listed=ran 5 5 5 | processed 5 | completed revision 5 | bare x4 9.00 USD market blocked shipping-measure-missing; bare-unknown x4 3.00 USD seller blocked shipping-measure-missing; graded x4 19.00 USD market listed; nameless x4 unpriced blocked shipping-measure-missing; partly x3 unpriced seller; plain x4 9.00 USD market listed; ruled x4 8.99 USD rules listed; unknown x4 12.50 USD seller listed; unruled x4 unpriced rules-set-no-price; withdrawn x4 9.00 USD market listed | graded: inventory-listings.registered 1, created 19.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; plain: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; ruled: inventory-listings.registered 1, created 8.99 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; unknown: inventory-listings.registered 1, created 12.50 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; withdrawn: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "a-idle=ran 0 0 0 | processed 0",
  "a-again=ran 4 4 2 | processed 4 | ready revision 7 | bare x4 9.00 USD market blocked shipping-measure-missing; bare-unknown x4 3.00 USD seller blocked shipping-measure-missing; nameless x4 unpriced blocked shipping-measure-missing; partly x3 unpriced seller | ",
  "b-prices=ran 500 500 44, ran 1 1 1 | processed 500, processed 1 | ready revision 2",
  "b-listings=ran 40 40 40, ran 5 5 5 | processed 40, processed 5 | completed revision 4 | 45",
  "b-turns=ran 1 1 1 | processed 1 | ready revision 2; pricing revision 1",
  "b-turns-then=ran 1 1 1 | processed 1 | ready revision 2; ready revision 2",
  'c-refused=ran 13 11 3 inv_moved=undecided | threw "Ship-from address city is required." | listing revision 3 for 30s | by-hand x4 9.00 USD market not-listed already-listed; coin x4 9.00 US market not-listed command-rejected; elder x4 9.00 USD market not-listed already-listed; elder-withdrawn x4 9.00 USD market listed; euro x4 9.00 eur market listed; faded x4 9.00 USD market not-listed shipping-measure-missing; fine x4 9.00 USD market listed; gone x4 9.00 USD market not-listed inventory-item-not-found; moved x4 9.00 USD market after 1; photo x4 9.00 USD market not-listed photos-required; slab-short x4 19.00 USD market not-listed certification-number-invalid; slab-uncertified x4 19.00 USD market not-listed certification-number-required; sold x4 9.00 USD market | elder-withdrawn: inventory-listings.registered 2, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; euro: inventory-listings.registered 1, created 9.00 EUR x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; fine: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; photo: inventory-listings.registered 1, created 9.00 USD x4, evidence-requirements-refreshed; slab-uncertified: inventory-listings.registered 1, created 19.00 USD x4',
  'c-refused-then=ran 2 1 0 inv_moved=undecided | threw "Ship-from address city is required." | listing revision 3 for 30s | by-hand x4 9.00 USD market not-listed already-listed; coin x4 9.00 US market not-listed command-rejected; elder x4 9.00 USD market not-listed already-listed; elder-withdrawn x4 9.00 USD market listed; euro x4 9.00 eur market listed; faded x4 9.00 USD market not-listed shipping-measure-missing; fine x4 9.00 USD market listed; gone x4 9.00 USD market not-listed inventory-item-not-found; moved x4 9.00 USD market after 2; photo x4 9.00 USD market not-listed photos-required; slab-short x4 19.00 USD market not-listed certification-number-invalid; slab-uncertified x4 19.00 USD market not-listed certification-number-required; sold x4 9.00 USD market not-listed out-of-stock | ',
  "c-elsewhere=ran 7 7 3 | processed 7 | completed revision 4 | answered x4 9.00 USD market listed; lent x4 9.00 USD market not-listed listed-elsewhere; managed x4 9.00 USD market listed; other x4 9.00 USD market listed; recorded x4 9.00 USD market not-listed listed-elsewhere; slab-lent x4 19.00 USD market not-listed listed-elsewhere; theirs-managed x4 9.00 USD market not-listed listed-elsewhere | answered: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; lent: inventory-listings.registered 1, created 9.00 USD x4; managed: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; other: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; recorded: inventory-listings.registered 1, created 9.00 USD x4; slab-lent: inventory-listings.registered 1, created 19.00 USD x4; theirs-managed: inventory-listings.registered 1, created 9.00 USD x4",
  'c-unasked=ran 2 0 0 inv_lent=record-unavailable inv_plain=record-unavailable | threw "Whether the item is listed elsewhere is unavailable." | listing revision 3 for 30s | lent x4 9.00 USD market after 1; plain x4 9.00 USD market after 1 | lent: inventory-listings.registered 1, created 9.00 USD x4; plain: inventory-listings.registered 1, created 9.00 USD x4',
  "c-unasked-then=ran 2 2 1 | processed 2 | completed revision 4 | lent x4 9.00 USD market not-listed listed-elsewhere after 1; plain x4 9.00 USD market listed after 1 | plain: inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  'd-nobody=ran 2 0 0 inv_one=undecided inv_two=undecided | threw "Account acc_nobody is not available for commercial terms." | listing revision 3 for 30s | one x4 9.00 USD market after 1; two x4 9.00 USD market after 1',
  "d-nobody-waits=ran 0 0 0 | processed 0",
  'd-nobody-2=ran 2 0 0 inv_one=undecided inv_two=undecided | threw "Account acc_nobody is not available for commercial terms." | listing revision 3 for 30s | one x4 9.00 USD market after 2; two x4 9.00 USD market after 2',
  "d-nobody-2-waits=ran 0 0 0 | processed 0",
  'd-nobody-3=ran 2 0 0 inv_one=undecided inv_two=undecided | threw "Account acc_nobody is not available for commercial terms." | listing revision 3 for 30s | one x4 9.00 USD market after 3; two x4 9.00 USD market after 3',
  "d-nobody-3-waits=ran 0 0 0 | processed 0",
  'd-nobody-4=ran 2 0 0 inv_one=undecided inv_two=undecided | threw "Account acc_nobody is not available for commercial terms." | listing revision 3 for 30s | one x4 9.00 USD market after 4; two x4 9.00 USD market after 4',
  "d-nobody-4-waits=ran 0 0 0 | processed 0",
  'd-nobody-5=ran 2 0 0 inv_one=undecided inv_two=undecided | threw "Account acc_nobody is not available for commercial terms." | listing revision 3 for 30s | one x4 9.00 USD market not-listed unexpected-error after 5; two x4 9.00 USD market not-listed unexpected-error after 5',
  "d-nobody-5-waits=ran 0 0 0 | processed 0",
  "d-nobody-over=ran 0 0 0 | processed 0 | completed revision 4 | one x4 9.00 USD market not-listed unexpected-error after 5; two x4 9.00 USD market not-listed unexpected-error after 5",
  "d-nobody-over-waits=ran 0 0 0 | processed 0",
  "d-nobody-news=",
  "d-new=ran 1 1 1 | processed 1 | completed revision 4 | one x4 9.00 USD market listed | one: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "d-loading=ran 1 0 0 inv_one=undecided | threw \"We're still loading this item's details. Nothing was changed. Try again in a few minutes.\" | listing revision 3 for 30s | one x4 9.00 USD market after 1 | one: inventory-listings.registered 1, created 9.00 USD x4",
  "d-loaded=ran 1 1 1 | processed 1 | completed revision 4 | one x4 9.00 USD market listed after 1 | one: inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  'd-cheap=ran 1 0 0 inv_cheap=sales-fee | threw "Marketplace sales fee cannot exceed the basis amount." | listing revision 4 for 30s | cheap x4 0.10 USD seller after 1 | ',
  'd-create=ran 6 3 3 inv_c-barred=record-refused | threw "Failed to append events to Postgres event store." | listing revision 3 for 30s | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market after 1; d x4 9.00 USD market listed; e x4 9.00 USD market; f x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published',
  "d-create-over=ran 3 3 3 | processed 3 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market listed after 1; d x4 9.00 USD market listed; e x4 9.00 USD market listed; f x4 9.00 USD market listed | e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; f: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c-barred: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  'd-publish=ran 6 3 3 inv_c-barred=record-refused | threw "Failed to append events to Postgres event store." | listing revision 3 for 30s | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market after 1; d x4 9.00 USD market listed; e x4 9.00 USD market; f x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c-barred: inventory-listings.registered 1, created 9.00 USD x4; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published',
  "d-publish-over=ran 3 3 3 | processed 3 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market listed after 1; d x4 9.00 USD market listed; e x4 9.00 USD market listed; f x4 9.00 USD market listed | e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; f: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c-barred: inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  'd-create-for-now=ran 6 3 3 inv_c-barred=record-unavailable | threw "Retryable Postgres conflict while appending events." | listing revision 3 for 30s | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market after 1; d x4 9.00 USD market listed; e x4 9.00 USD market; f x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published',
  "d-create-for-now-over=ran 3 3 3 | processed 3 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market listed after 1; d x4 9.00 USD market listed; e x4 9.00 USD market listed; f x4 9.00 USD market listed | e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; f: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c-barred: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  'd-publish-for-now=ran 6 3 3 inv_c-barred=record-unavailable | threw "Retryable Postgres conflict while appending events." | listing revision 3 for 30s | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market after 1; d x4 9.00 USD market listed; e x4 9.00 USD market; f x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c-barred: inventory-listings.registered 1, created 9.00 USD x4; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published',
  "d-publish-for-now-over=ran 3 3 3 | processed 3 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c-barred x4 9.00 USD market listed after 1; d x4 9.00 USD market listed; e x4 9.00 USD market listed; f x4 9.00 USD market listed | e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; f: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c-barred: inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "d-prices=ran 1 0 0 acc_late=prices-wait-account-terms | processed 0 acc_late=prices-wait-account-terms | pricing revision 1 for 30s | ",
  "d-prices-unread=ran 1 0 0 acc_late=prices-wait-fee-document | processed 0 acc_late=prices-wait-fee-document | pricing revision 1 for 30s | ",
  "d-prices-too-large=ran 1 0 0 acc_late=prices-wait-fee-document | processed 0 acc_late=prices-wait-fee-document | pricing revision 1 for 30s | ",
  "d-prices-suspended=ran 1 1 1 | processed 1 | ready revision 2 | late x4 8.99 USD rules",
  "d-prices-over=ran 1 1 1 | processed 1 | ready revision 4 | late x4 8.99 USD rules",
  "d-anonymous=ran 1 0 0 acc_seller=nobody-confirmed | listing revision 3 for 30s | one x4 9.00 USD market",
  "e-drafts=ran 9 9 6 | processed 9 | completed revision 4 | capped x4 9.00 USD market listed; emptied x4 9.00 USD market not-listed quantity-exceeds-stock; fewer x4 9.00 USD market listed; kept x4 9.00 USD market listed; overcapped x4 9.00 USD market not-listed quantity-exceeds-stock; paused x4 9.00 USD market listed; published x4 9.00 USD market listed; reserved x4 9.00 USD market listed; withdrawn x4 9.00 USD market not-listed command-rejected | capped: inventory-listing-capacity.committed, evidence-requirements-refreshed, published; emptied: evidence-requirements-refreshed; fewer: inventory-listing-capacity.committed, evidence-requirements-refreshed, published; kept: inventory-listing-capacity.committed, evidence-requirements-refreshed, published; overcapped: evidence-requirements-refreshed; reserved: inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "f-killed-creating=listing revision 3 | a x4 9.00 USD market listed; b x4 9.00 USD market; c x4 9.00 USD market; d x4 9.00 USD market; e x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "f-killed-creating-over=ran 4 4 4 | processed 5 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c x4 9.00 USD market listed; d x4 9.00 USD market listed; e x4 9.00 USD market listed | b: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "f-killed-publishing=listing revision 3 | a x4 9.00 USD market listed; b x4 9.00 USD market; c x4 9.00 USD market; d x4 9.00 USD market; e x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4",
  "f-killed-publishing-over=ran 4 4 4 | processed 5 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c x4 9.00 USD market listed; d x4 9.00 USD market listed; e x4 9.00 USD market listed | b: inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "f-killed-handed-back=listing revision 3 | a x4 9.00 USD market listed; b x4 9.00 USD market; c x4 9.00 USD market; d x4 9.00 USD market; e x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4",
  "f-killed-handed-back-over=processed 4 | processed 5 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c x4 9.00 USD market listed; d x4 9.00 USD market listed; e x4 9.00 USD market listed | 4",
  "g-deposed=lease lost | listing revision 3 | a x4 9.00 USD market listed; b x4 9.00 USD market; c x4 9.00 USD market; d x4 9.00 USD market; e x4 9.00 USD market | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4",
  "g-deposed-over=ran 4 4 4 | processed 5 | completed revision 4 | a x4 9.00 USD market listed; b x4 9.00 USD market listed; c x4 9.00 USD market listed; d x4 9.00 USD market listed; e x4 9.00 USD market listed | b: inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "g-second=ran 5 5 5 | contended | contended | processed 5 | completed revision 4 | a: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; b: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; c: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; d: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published; e: inventory-listings.registered 1, created 9.00 USD x4, inventory-listing-capacity.committed, evidence-requirements-refreshed, published",
  "g-together=completed revision 4 | 12 | processed 12",
  "g-met=ran 1 1 1 | met x4 9.00 USD market listed | 1",
  "g-moving=ran 1 1 1 | moving x4 9.00 USD market listed | 1",
  "h-long=listing revision 3",
  "h-long-over=completed revision 4 | 40",
  "i-woken=ran 1 1 1 | 5 facts | processed 1 | 5 facts",
  "i-interval=ran 0 0 0, not due",
];

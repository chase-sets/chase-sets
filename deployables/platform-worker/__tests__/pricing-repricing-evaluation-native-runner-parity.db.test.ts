import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as commercialTermsModule } from "@chase-sets/commercial-terms";
import { createCommercialTermsHostResolver } from "@chase-sets/commercial-terms/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryChannelSkuNameReader } from "@chase-sets/inventory/server";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { listingCommandInput } from "@chase-sets/marketplace/server";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "@chase-sets/pricing";
import { NATIVE_JOBS } from "../src/native-jobs";

const name = "pricing_repricing_evaluation_jobs_runner_parity";
const lane = "job:pricing.repricing-evaluation-jobs.lane-1";
/** Both runtimes claim jobs as this worker, unless a case says otherwise. */
const WORKER = "repricing-jobs-worker";
/** What the worker asks before it takes the host for the lane. */
const QUESTION = NATIVE_JOBS[lane].pendingSql;
const channels = ["platform_event_store_commits", "durable_job_events"] as const;
/** Every context a round reads or writes and the worker's leases, each with the native lane's login. */
const contexts = ["pricing", "marketplace", "commercial-terms", "inventory", "control"] as const;
type Context = (typeof contexts)[number];
const logins: Readonly<Record<Context, Readonly<{ role: string; schema: string; input: string }>>> = {
  pricing: { role: "repricing_jobs_target_writer", schema: "repricing_jobs_native", input: "target" },
  marketplace: { role: "repricing_jobs_listing_writer", schema: "repricing_jobs_marketplace", input: "marketplace" },
  "commercial-terms": { role: "repricing_jobs_terms_reader", schema: "repricing_jobs_terms", input: "terms" },
  inventory: { role: "repricing_jobs_stock_reader", schema: "repricing_jobs_inventory", input: "inventory" },
  control: { role: "repricing_jobs_lease_writer", schema: "repricing_jobs_control", input: "control" },
};
const incumbentSchema = (context: Context) => "incumbent_" + context.replace("-", "_");

/** One runtime's own copy of everything. */
type Side = Readonly<Record<Context, PgTransactionalPool>>;
type Data = Record<string, unknown>;

function configuration() {
  const url = process.env.PRICING_REPRICING_EVALUATION_JOBS_RUNNER_URL,
    marker = process.env.PRICING_REPRICING_EVALUATION_JOBS_RUNNER_MARKER,
    binary = process.env.PRICING_REPRICING_EVALUATION_JOBS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_REPRICING_EVALUATION_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_repricing_evaluation_jobs_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_repricing_evaluation_jobs_runner_parity$/u.test(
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
    throw new Error("invalid pricing repricing evaluation jobs runner fixture");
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

/** What a round needs of Pricing, and no more. */
const pricingGrants: Readonly<Record<string, readonly string[]>> = {
  SELECT: [
    "platform_policy_documents",
    "platform_policy_document_history",
    "event_subscription_checkpoints",
    "pricing_catalog_item_inputs",
    "pricing_demand_curve_points",
    "pricing_demand_curve_versions",
    "pricing_external_weekly_sale_buckets",
    "pricing_inventory_acquisition_lots",
    "pricing_inventory_item_inputs",
    "pricing_market_listing_inputs",
    "pricing_market_price_estimates",
    "pricing_market_trades",
    "pricing_own_sale_observations",
    "pricing_repricing_halts",
    "pricing_repricing_policies",
    "pricing_repricing_policy_assignments",
    "pricing_seller_market_asks",
    "pricing_seller_market_captures",
    "pricing_seller_market_sales",
    "pricing_shipping_evidence",
  ],
  "SELECT,UPDATE": ["pricing_repricing_evaluation_jobs", "event_owner_stream_reservations"],
  "SELECT,INSERT": ["pricing_repricing_evaluation_job_events", "event_store_events"],
  "SELECT,INSERT,UPDATE": [
    "event_store_streams",
    "event_owner_stream_invalidations",
    "pricing_repricing_product_round_cooldowns",
    "pricing_repricing_daily_change_budgets",
    "pricing_repricing_policy_listing_pauses",
  ],
  "SELECT,INSERT,UPDATE,DELETE": ["pricing_repricing_product_round_leases"],
};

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
            "pricing-repricing-evaluation-jobs-runner-parity:" + marker,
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
      // A round records its policy's revision as text in the session's zone, so only the others may have another one.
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
    await bootstrapContextDatabase(pricingModule, own.pricing);
    await bootstrapContextDatabase(marketplaceModule, own.marketplace);
    await bootstrapContextDatabase(commercialTermsModule, own["commercial-terms"]);
    await bootstrapContextDatabase(inventoryModule, own.inventory);
    await own.control.query(platformControlPlaneSchemaSql);
  }
  for (const [rights, tables] of Object.entries(pricingGrants))
    await native.pricing.query(`GRANT ${rights} ON ${tables.join(",")} TO repricing_jobs_target_writer`);
  await native.pricing.query(
    "GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO repricing_jobs_target_writer",
  );
  await native.marketplace
    .query(`GRANT SELECT ON marketplace_supply_items,marketplace_supply_locations,marketplace_supply_holds,marketplace_catalog_items,marketplace_account_pages,platform_policy_documents,platform_policy_document_history,event_projection_group_generations,event_subscription_checkpoints,event_projection_recovery_markers,event_subscription_applications,event_projection_blocked_streams,event_configuration_store_identity TO repricing_jobs_listing_writer;
        GRANT SELECT,INSERT ON event_store_events TO repricing_jobs_listing_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO repricing_jobs_listing_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO repricing_jobs_listing_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO repricing_jobs_listing_writer`);
  await native["commercial-terms"].query(
    "GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO repricing_jobs_terms_reader",
  );
  await native.inventory.query("GRANT SELECT ON inventory_channel_sku_links TO repricing_jobs_stock_reader");
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO repricing_jobs_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO repricing_jobs_lease_writer`);
  return { native, inc, passwords };
}

const termsOf = (side: Side) =>
  createCommercialTermsHostResolver(createProjectionAwarePool(side["commercial-terms"]), true, () => undefined)!;
const marketplaceOf = (side: Side) =>
  marketplaceModule.createServices(createProjectionAwarePool(side.marketplace), {
    commercialTermsResolver: termsOf(side),
    inventoryItemGradedCardAuthority: {
      resolve: async () => {
        throw new Error("no repricing round asks Inventory");
      },
    },
  });
const pricingOf = (side: Side) => {
  const inventory = inventoryModule.createServices(createProjectionAwarePool(side.inventory), {});
  return pricingModule.createServices(createProjectionAwarePool(side.pricing), {
    pricingPredicateConsumerPool: side.marketplace,
    commercialTermsResolver: termsOf(side),
    channelConnectionIdentityReader: { resolve: async () => null },
    sellerMarketNames: createInventoryChannelSkuNameReader(() => inventory),
  });
};

/** The worker's own runner of the lane over one runtime's databases, whose services have read nothing yet. */
function incumbent(side: Side, workerId: string) {
  const runners = pricingModule.workerJobFactories.createPricingJobRunners({
    services: { pricing: pricingOf(side), marketplace: marketplaceOf(side) },
    config: {
      workerId,
      leaseTtlMs: 30_000,
      pricingRepricingDryRunJobLaneCount: 1,
      pricingRecommendationJobLaneCount: 1,
      pricingRecommendationJobWorkflowMaxActiveClaims: 1,
      pricingRecommendationJobMaxActiveClaimsPerJob: 1,
      pricingRepricingEvaluationJobLaneCount: 1,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  const found = runners.filter((runner) => runner.name === lane);
  expect(found.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return found[0]!;
}

const all = async <Row extends Data = Data>(db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

const TIME = /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.]\d+)?(?:Z|[+]00(?::00)?)/gu;
/** A stored value whose times near the run's say how far from it they are, in steps of ten minutes. */
const masked = (text: unknown) =>
  String(text)
    .replace(TIME, (time) => {
      const iso = time
        .replace(" ", "T")
        .replace(/[+]00(?::00)?$/u, "Z")
        .replace(/([.]\d{3})\d+/u, "$1");
      const tens = Math.round((Date.parse(iso) - Date.now()) / 600_000) || 0;
      return Math.abs(tens) < 288 ? `now${tens < 0 ? "" : "+"}${tens}0m` : time;
    })
    .replace(/"signalToEvaluationLatencyMs": (\d+)/u, (whole, ms: string) =>
      Number(ms) < 600_000 ? '"signalToEvaluationLatencyMs": "short"' : whole,
    );

// Every column of a context's facts by stream, but their positions and times. The id of what a command of
// a listing stored is its attempt's, and any other the store's own.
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
  all<{ generation: number }>(
    db,
    "SELECT owner_stream_id,generation::int AS generation,status,affected_reservation_ids FROM event_owner_stream_invalidations ORDER BY 1",
  );
/** What the rounds keep beside their facts. */
async function ledgers(db: PgQueryable) {
  const kept: unknown[] = [];
  for (const table of [
    "daily_change_budgets",
    "product_round_cooldowns",
    "policy_listing_pauses",
    "product_round_leases",
  ]) {
    const rows = await all(db, `SELECT to_jsonb(t)::text AS row FROM pricing_repricing_${table} t`);
    kept.push([table, rows.map(({ row }) => masked(row)).sort()]);
  }
  return kept;
}
const jobs = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,job_kind,status,payload::text AS payload,progress::text AS progress,result::text AS result,error_message,
        event_context::text AS event_context,claim_owner_id,claimed_until IS NULL AS unclaimed,attempt_count,created_at::text AS created_at,
        started_at>=created_at AS started,completed_at>=started_at AS ended,updated_at=completed_at AS moved_last
        FROM pricing_repricing_evaluation_jobs ORDER BY pricing_repricing_evaluation_jobs.created_at,job_id`,
  ).then((rows) => rows.map((row) => ({ ...row, progress: masked(row.progress), result: masked(row.result) })));
/** What a job's readers were told. */
async function told(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT e.job_id,e.event_name,(e.snapshot-'updatedAt'-'startedAt'-'completedAt')::text AS snapshot,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once
        FROM pricing_repricing_evaluation_job_events e JOIN pricing_repricing_evaluation_jobs j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
  return rows.map((row) => ({ ...row, snapshot: masked(row.snapshot) }));
}
// The row count of every table: a lane that wrote anywhere else would show. The incumbent also keeps aggregate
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

type ProbeInput = { interval?: number; owner?: string };
type Pass = Readonly<{
  receipt: () => Promise<string>;
  /** Tells it that its worker is stopping. */
  stop: () => void;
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
  const dir = await mkdtemp(join(tmpdir(), "pricing-repricing-evaluation-runner-"));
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
          timeout: 70_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 64) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        // It may end before it reads all it is told.
        proc.stdin.on("error", () => {});
        proc.stdin.write(
          JSON.stringify({ ...urls, marker: config.marker, interval: 1, owner: WORKER, ...input }) + "\n",
        );
        return {
          receipt: async () => {
            if (!(await done)) throw new Error("pricing repricing evaluation jobs runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
            return receipt;
          },
          stop: () => void proc.stdin.write("stop\n"),
          crash: async () => {
            proc.kill("SIGKILL");
            expect(await done).toBe(false);
          },
        };
      };
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const CARD = { catalogItemId: "cat_card", productId: "cat_card::" } as const;
const SELLER = "acc_seller";
const OTHER = "acc_other";
const at = "2026-12-01T10:00:00.123456Z";
/** Too long ago for the time it took to fit its column, which either runtime then says is the most that fits. */
const LONG_AGO = "2026-10-01T10:00:00.000Z";
const PRICED = "marketplace.listing.price-updated";

const ESTIMATE = { source: "market-estimate" } as const;
const WAITS_FOR_INPUT = { anchorChain: [ESTIMATE], terminal: { kind: "pause", reason: "No price to go by." } } as const;
/** A policy's only rule: a cent below the lowest ask of others, or else the market's estimate. */
const rulesOf = (directive: Data = {}) => [
  {
    conditions: [],
    directive: {
      currencyCode: "USD",
      anchorChain: [{ source: "lowest-competing-ask" }, ESTIMATE],
      offset: { mode: "absolute", amount: "-0.01" },
      floor: { mode: "absolute", amount: "5.00" },
      ceiling: null,
      tolerance: { mode: "absolute", amount: "0.25" },
      rounding: { mode: "none" },
      maxMovePercent: null,
      terminal: { kind: "hold" },
      ...directive,
    },
  },
];
type CurvePoint = Readonly<Record<string, unknown>>;
const curve = (
  JSON.parse(
    readFileSync(
      new URL(
        "../../../bounded-contexts/pricing/features/repricing-policies/tests/fixtures/goal-parity-curve.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { curves: Readonly<Record<string, { points: readonly CurvePoint[] }>> }
).curves.observed!;

const config = configuration();
it.skipIf(!config)(
  "runs repricing rounds natively with the incumbent's prices, pauses, budgets, evaluations, freezes, saved progress and handback",
  async () => {
    if (!config) throw new Error("missing pricing repricing evaluation jobs fixture");
    const urls = Object.fromEntries(contexts.map((context) => [context, config.url.href])) as Record<Context, string>;
    const pools = createMultiContextTestPools(urls);
    const listener = (await pools.control.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc] as const;
      const asking = {
        tenantId: "tnt_identity",
        audit: { performedByUserId: "usr_identity_system", forAccountId: "acc_identity_system" },
      } as EventStoreContext;
      const by = (accountId: string) =>
        ({
          tenantId: "tnt_identity",
          audit: { performedByUserId: "usr_seller", forAccountId: accountId },
        }) as EventStoreContext;

      const both = async (where: Context, sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side[where].query(sql, values);
      };
      const row = (table: string, given: Data) => {
        const names = Object.keys(given);
        const holes = names.map((_, i) => "$" + (i + 1));
        return [`INSERT INTO ${table} (${names.join(",")}) VALUES (${holes.join(",")})`, Object.values(given)] as const;
      };
      const insert = (where: Context, table: string, given: Data) => both(where, ...row(table, given));
      /** What only the incumbent is given: `mirror` gives the native lane the same. */
      const seed = (where: "pricing" | "marketplace", table: string, given: Data) =>
        inc[where].query(...row(table, given));

      // What Marketplace has of the Catalog and of the evidence it asks for, and what selling costs.
      await insert("marketplace", "marketplace_catalog_items", {
        catalog_item_id: CARD.catalogItemId,
        language_code: "en",
        title: "Card",
        subtitle: "",
        blueprint_id: "bpt_1",
        category_ids: "[]",
        status: "published",
        product_measure_snapshots: JSON.stringify([
          {
            ...CARD,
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
          },
        ]),
        product_schema: '{"dimensions":[]}',
      });
      for (const accountId of [SELLER, OTHER])
        await insert("marketplace", "marketplace_supply_locations", {
          storage_location_id: "loc_" + accountId,
          account_id: accountId,
          name: "Shelf",
          ship_from_code: "US-IL",
          ship_from_address: JSON.stringify({
            name: "Fixture Shop",
            line1: "1 Test Way",
            line2: null,
            city: "Testville",
            state: "IL",
            postalCode: "60601",
            country: "US",
          }),
        });
      const evidence = JSON.stringify({
        schemaVersion: 1,
        policyName: "Fixture",
        lifecycle: "active",
        sourcePolicyDocumentId: null,
        validation: null,
        rules: [
          {
            ruleId: "every",
            explanationCode: "listing-evidence.every",
            priority: 1,
            selector: {
              catalogItemIds: [],
              productIds: [],
              blueprintIds: ["bpt_1"],
              categoryIds: [],
              options: [],
              gradedItem: null,
              priceBand: null,
              seller: { minimumReviewCount: null, badgeKeys: [], riskLevels: [] },
            },
            outcome: { minimumPhotoCount: 0, requiredSlots: [], sellerTrust: null, buyerAcknowledgment: "none" },
          },
        ],
      });
      const since = "2026-01-02T00:00:00Z";
      const document = (where: Context, id: string, key: string, value: string) =>
        insert(where, "platform_policy_documents", {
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
      await document("marketplace", "pol_now", "listing-evidence", evidence);
      await insert("marketplace", "platform_policy_document_history", {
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
      const account = (id: string) =>
        insert("commercial-terms", "commercial_terms_account_pages", {
          account_id: id,
          name: "Shop",
          display_name: "Shop",
          account_type: "business",
          status: "active",
          updated_at: at,
        });
      for (const id of [SELLER, OTHER]) await account(id);
      await document(
        "commercial-terms",
        "cts_now",
        "marketplace-sales-fee-schedule",
        JSON.stringify({
          label: "Standard",
          marketplaceSalesFeePercentageBps: 950,
          marketplaceSalesFeeFixedAmount: "0.30",
          marketplaceSalesFeeCapAmount: "50.00",
          shippingAllowancePercentageBps: 400,
        }),
      );

      /** Whose each listing is. */
      const owners = new Map<string, string>();
      /** Whose stock it sells. */
      const items = new Map<string, string>();
      /** Pricing's copy of a listing, as Marketplace has it now. */
      const fed = async (key: string) => {
        const accountId = owners.get(key)!;
        const listing = await marketplaceOf(inc).listings.loadOwnedListing({ listingId: "lst_" + key, accountId });
        const state = listing!.state as unknown as Data;
        await inc.pricing.query(
          `INSERT INTO pricing_market_listing_inputs (listing_id,seller_account_id,inventory_item_id,catalog_catalog_item_id,product_id,
              price_amount,price_currency_code,quantity_cap,status,grading,created_at,pause_reason,updated_at,last_stream_version)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'raw',$10,$11,$10,$12) ON CONFLICT (listing_id) DO UPDATE SET price_amount=EXCLUDED.price_amount,
              status=EXCLUDED.status,pause_reason=EXCLUDED.pause_reason,last_stream_version=EXCLUDED.last_stream_version`,
          [
            "lst_" + key,
            accountId,
            items.get(key),
            CARD.catalogItemId,
            CARD.productId,
            state.priceAmount,
            state.priceCurrencyCode,
            state.quantityCap,
            state.status,
            at,
            state.pauseReason ?? null,
            listing!.version,
          ],
        );
      };
      const refeed = async () => {
        for (const key of owners.keys()) await fed(key);
      };
      let changes = 0;
      /** A change of a listing by its seller, which Pricing has not heard of. */
      const changed = async (
        key: string,
        how: "price" | "quantity" | "publish" | "pause" | "wait" | "withdraw" | "sell",
        to: string | number = "",
      ) => {
        const accountId = owners.get(key)!;
        const own = { accountId, listingId: "lst_" + key, idempotencyKey: `fixture_listing_change_${++changes}` };
        const { listings } = marketplaceOf(inc);
        if (how === "price")
          await listings.updateListingPrice(
            listingCommandInput("listing.update-price", { ...own, priceAmount: String(to), priceCurrencyCode: "USD" }),
            by(accountId),
          );
        else if (how === "quantity") {
          const { state } = (await listings.loadOwnedListing({ listingId: own.listingId, accountId }))!;
          await listings.updateListingQuantityCap(
            listingCommandInput("listing.update-quantity", {
              ...own,
              quantityCap: Number(to),
              feeQuoteFingerprint: state.feeQuoteFingerprint,
            }),
            by(accountId),
          );
        } else if (how === "sell")
          await listings.sellListingQuantity({ listingId: own.listingId, orderId: "ord_" + key, units: 1 });
        else if (how === "publish")
          await listings.publishListing(listingCommandInput("listing.publish", own), by(accountId));
        else if (how === "withdraw")
          await listings.withdrawListing(listingCommandInput("listing.withdraw", own), by(accountId));
        else
          await listings.pauseListing(
            listingCommandInput("listing.pause", {
              ...own,
              reason: how === "pause" ? "seller" : "policy-input-missing",
            }),
            by(accountId),
          );
      };
      type Listing = Readonly<{
        price?: string;
        currency?: string;
        seller?: string;
        stock?: number;
        /** Another listing whose item it sells too. */
        beside?: string;
        then?: readonly ("publish" | "pause" | "wait" | "withdraw")[];
      }>;
      /** A listing in Marketplace and in Pricing. */
      const listed = async (
        key: string,
        { price = "10.00", currency = "USD", seller = SELLER, stock = 4, beside, then = ["publish"] }: Listing = {},
      ) => {
        if (!beside)
          await seed("marketplace", "marketplace_supply_items", {
            item_id: "inv_" + key,
            account_id: seller,
            catalog_catalog_item_id: CARD.catalogItemId,
            product_id: CARD.productId,
            storage_location_id: "loc_" + seller,
            total_quantity: stock,
          });
        await marketplaceOf(inc).listings.createListing(
          listingCommandInput("listing.create", {
            accountId: seller as never,
            inventoryItemId: "inv_" + (beside ?? key),
            priceAmount: price,
            priceCurrencyCode: currency,
            quantityCap: 1,
            listingIdOverride: ("lst_" + key) as never,
            idempotencyKey: `fixture_listing_change_${++changes}`,
          }),
          by(seller),
        );
        owners.set(key, seller);
        items.set(key, "inv_" + (beside ?? key));
        for (const how of then) await changed(key, how);
        await fed(key);
      };
      /** A listing only Pricing knows, of a seller without a policy unless one names it. */
      const heard = async (key: string, price: string, seller = "acc_rival") =>
        inc.pricing.query(
          `INSERT INTO pricing_market_listing_inputs (listing_id,seller_account_id,catalog_catalog_item_id,product_id,price_amount,
              price_currency_code,quantity_cap,status,grading,created_at,updated_at,last_stream_version)
            VALUES ($1,$2,$3,$4,$5,'USD',1,'active','raw',$6,$6,1) ON CONFLICT (listing_id) DO UPDATE SET price_amount=EXCLUDED.price_amount`,
          ["lst_" + key, seller, CARD.catalogItemId, CARD.productId, price, at],
        );
      const estimated = (amount: string) =>
        inc.pricing.query(
          `INSERT INTO pricing_market_price_estimates (catalog_catalog_item_id,product_id,estimate_version,window_started_at,window_ended_at,amount,
              currency_code,band_low_amount,band_high_amount,confidence,platform_verified_trade_count,platform_trade_count,external_comp_count,
              estimated_at,fresh_until,disclosure,updated_at)
            VALUES ($1,$2,1,$4,$4,$3,'USD',$3,$3,'medium',3,3,0,$4,'2100-01-01','account',$4)`,
          [CARD.catalogItemId, CARD.productId, amount, at],
        );
      type Policy = Readonly<{ seller?: string; rule?: Data; excluded?: readonly string[]; most?: number }>;
      const policy = (
        id: string,
        keys: readonly string[],
        { seller = SELLER, rule, excluded = [], most = 100 }: Policy = {},
      ) =>
        seed("pricing", "pricing_repricing_policies", {
          policy_id: id,
          seller_account_id: seller,
          name: "Fixture",
          status: "active",
          scope_kind: "listing-set",
          scope_listing_ids: keys.map((key) => "lst_" + key),
          excluded_listing_ids: excluded.map((key) => "lst_" + key),
          rules: JSON.stringify(rulesOf(rule)),
          max_changes_per_day: most,
          created_at: at,
          updated_at: at,
        });
      let signals = 0;
      /** The product's market moved, which asks for a round unless the product is frozen. */
      const signal = async (occurredAt = LONG_AGO) => {
        const eventId = `evt_signal_${++signals}`;
        const asked = await pricingOf(inc).repricingEngine.enqueueMarketPriceSignal({
          ...CARD,
          amount: "9.00",
          previousAmount: "8.00",
          trigger: { kind: "market-price-estimated", eventId, signalVersion: "1", occurredAt },
          context: asking,
        });
        return asked ? "repricing-evaluation:" + eventId : null;
      };
      const cooled = (given: string) =>
        inc.pricing.query(
          `INSERT INTO pricing_repricing_product_round_cooldowns (catalog_catalog_item_id,product_id,next_eligible_at,last_trigger_event_id,
              same_direction_rounds,last_direction,frozen_until,tripped_at,updated_at)
            VALUES ($1,$2,$3,'evt_before',2,'down',${given},$3,$3)`,
          [CARD.catalogItemId, CARD.productId, at],
        );
      const rested = (key: string, given: { input?: string; resumed?: string }) =>
        inc.pricing.query(
          `INSERT INTO pricing_repricing_policy_listing_pauses (listing_id,policy_id,paused_at,input_available_since,resumed_at,updated_at)
            VALUES ($1,'rpp_before',$2,${given.input ?? "NULL"},${given.resumed ?? "NULL"},$2)`,
          ["lst_" + key, at],
        );

      // What the native lane stored since it was last given what the incumbent has.
      const seen = { marketplace: 0, pricing: 0 };
      /** Gives the native lane all that the incumbent has of Pricing and Marketplace, as it is. */
      const mirror = async () => {
        for (const where of ["marketplace", "pricing"] as const) {
          const [ours, theirs] = [logins[where].schema, incumbentSchema(where)];
          await withPgTransaction(pools.control, async (db) => {
            await db.query("SET LOCAL session_replication_role=replica");
            const tables = await all(
              db,
              `SELECT quote_ident(c.relname) AS name,(SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
                  WHERE attrelid=c.oid AND attnum>0 AND NOT attisdropped AND attgenerated='') AS columns
                FROM pg_class c WHERE c.relnamespace=$1::regnamespace AND c.relkind='r'`,
              [theirs],
            );
            for (const { name: table, columns } of tables) {
              await db.query(`DELETE FROM ${ours}.${table}`);
              await db.query(
                `INSERT INTO ${ours}.${table} (${columns}) OVERRIDING SYSTEM VALUE SELECT ${columns} FROM ${theirs}.${table}`,
              );
            }
            await db.query(
              `SELECT setval(format('%I.%I',$1::text,sequencename)::regclass,last_value) FROM pg_sequences
                WHERE schemaname=$2 AND last_value IS NOT NULL`,
              [ours, theirs],
            );
          });
          const last = await all(
            native[where],
            "SELECT COALESCE(max(global_position),0)::int AS at FROM event_store_events",
          );
          seen[where] = Number(last[0]!.at);
        }
      };
      const gone = async () => {
        owners.clear();
        await inc.pricing.query(
          `TRUNCATE pricing_market_listing_inputs,pricing_repricing_policies,pricing_repricing_halts,pricing_market_price_estimates,
            pricing_demand_curve_versions,pricing_demand_curve_points,pricing_external_weekly_sale_buckets,pricing_repricing_evaluation_jobs,
            pricing_repricing_daily_change_budgets,pricing_repricing_product_round_cooldowns,pricing_repricing_policy_listing_pauses,
            pricing_repricing_product_round_leases,event_owner_stream_invalidations,event_store_streams CASCADE`,
        );
        await inc.marketplace.query(
          "TRUNCATE marketplace_supply_items,event_owner_stream_invalidations,event_store_aggregate_snapshots,event_store_streams CASCADE",
        );
      };

      // The incumbent runs until its lane is idle, as the worker keeps it running. It throws what fails a round.
      const ts = async (side: Side = inc) => {
        const runner = incumbent(side, WORKER);
        const said: string[] = [];
        for (let processed = 0; said.length < 10; ) {
          try {
            const turn = await tryRunWithRenewedLease(
              createPostgresWorkerLeasePort(side.control),
              { leaseName: "job:" + lane, ownerId: WORKER, ttlMs: 30_000, renewIntervalMs: 1_500 },
              (context) => runner.runOnce(context),
            );
            if (!turn.acquired) return "contended";
            if (turn.result.processed === 0) return [`processed ${processed}`, ...said].join(", ");
            processed += turn.result.processed;
          } catch (error) {
            said.push(`threw "${(error as Error).message}"`);
          }
        }
        throw new Error("the incumbent fails without an end");
      };
      /** Where a job of the native lane stands, how long it waits if it does, and what its asker reads. */
      const state = async (job: string) =>
        String(
          (
            await all(
              native.pricing,
              `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'policiesEvaluated')||'/'||(progress->>'listingsEvaluated')||'/'||(progress->>'listingsChanged'),
                'attempt '||attempt_count,'sent '||(progress->>'commandsSent'),
                CASE WHEN status='running' THEN CASE WHEN claim_owner_id LIKE 'parked:%' THEN 'parked' ELSE 'claimed' END END,
                CASE WHEN status='queued' THEN 'for '||extract(epoch FROM next_eligible_at-updated_at)::int||'s' END,
                error_message) AS line FROM pricing_repricing_evaluation_jobs WHERE job_id=$1`,
              [job],
            )
          )[0]?.line,
        );

      type Trace = Readonly<{
        listingId: string;
        outcome: string;
        skipReason: string | null;
        targetPriceAmount: string | null;
      }>;
      const words: Readonly<Record<string, (data: Data) => string>> = {
        [PRICED]: (data) => `priced ${String(data.priceAmount)} ${String(data.priceCurrencyCode)}`,
        "marketplace.listing.paused": (data) => `paused ${String(data.reason)}`,
        "marketplace.listing.published": () => "published",
        "marketplace.listing.evidence-requirements-refreshed": () => "evidence",
        "marketplace.inventory-listing-capacity.committed": (data) => `holds ${String(data.quantityCap)}`,
        "marketplace.inventory-listings.registered": (data) => `knows ${String(data.listingIds)}`,
        "pricing.repricing-policy.evaluated": (data) => {
          const listings = data.listings as readonly Trace[];
          const breaker = data.spiralBreaker as { tripped: boolean } | undefined;
          const lines = listings.map(
            ({ listingId, outcome, skipReason, targetPriceAmount }) =>
              `${listingId}${targetPriceAmount ? "@" + targetPriceAmount : ""} ${skipReason ?? outcome}`,
          );
          const all = lines.length > 10 ? `${lines.length} listings` : lines.join(", ");
          return `[${all}]${breaker ? (breaker.tripped ? " tripped" : " frozen") : ""}`;
        },
      };
      const news = async () => {
        const lines: string[] = [];
        for (const where of ["marketplace", "pricing"] as const) {
          const rows = await all(
            native[where],
            "SELECT global_position::int AS at,stream_id,event_type,payload FROM event_store_events WHERE global_position>$1 ORDER BY global_position",
            [seen[where]],
          );
          seen[where] = Math.max(seen[where], ...rows.map((each) => Number(each.at)));
          for (const each of rows) {
            const data = each.payload as Data;
            const of =
              where === "pricing"
                ? data.policyId
                : String(each.stream_id).replace(/^marketplace[.](?:inventory-listing-capacity|listing)-/u, "");
            lines.push(`${String(of)} ${words[String(each.event_type)]!(data)}`);
          }
        }
        return lines.join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...said: string[]) => {
        receipts.push(`${tag}=${said.join(" | ")}`);
        console.info(receipts.at(-1));
      };

      const none = <Row extends Data>(rows: readonly Row[]) => {
        for (const each of rows) expect(Object.values(each)).not.toContain(false);
        return rows;
      };
      /** Equal but, where a round took the native lane more than one pass, for the job's own history. */
      const parity = async (whole = true) => {
        for (const where of ["marketplace", "pricing"] as const) {
          expect(none(await facts(native[where]))).toEqual(await facts(inc[where]));
          expect(none(await heads(native[where]))).toEqual(await heads(inc[where]));
          const [ours, theirs] = [await predicates(native[where]), await predicates(inc[where])];
          // The incumbent closes a listing's predicate before its stream refuses the write; the native lane decides first.
          expect(ours).toEqual(
            theirs.map((each, i) => ({ ...each, generation: Math.min(each.generation, ours[i]?.generation ?? 0) })),
          );
        }
        expect(await ledgers(native.pricing)).toEqual(await ledgers(inc.pricing));
        expect(await all(native.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (!whole) return;
        expect(none(await jobs(native.pricing))).toEqual(await jobs(inc.pricing));
        expect(none(await told(native.pricing))).toEqual(await told(inc.pricing));
        for (const where of ["marketplace", "pricing", "commercial-terms", "inventory"] as const)
          expect(await counts(native[where])).toEqual(await counts(inc[where]));
      };

      const until = async (what: string, met: () => Promise<boolean>) => {
        for (let tries = 0; !(await met()); tries++) {
          if (tries > 2_000) throw new Error("it never came to " + what);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };
      const busy = async (where: string) =>
        (await all(pools.control, `SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${where}`))
          .length > 0;
      const asleep = () => busy("wait_event='PgSleep'");
      /** Each fact of such a type does this first. */
      const hinder = (like: string, how: string, db: PgQueryable) =>
        db.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
            CREATE TRIGGER hinder BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.event_type LIKE '${like}') EXECUTE FUNCTION hinder()`);
      const unhinder = (db: PgQueryable) => db.query("DROP FUNCTION hinder() CASCADE");
      /** The native lane's jobs wait no longer, and nobody holds them or their product. */
      const lapse = async () => {
        await native.pricing.query("UPDATE pricing_repricing_product_round_leases SET expires_at=now()");
        await native.pricing.query(
          "UPDATE pricing_repricing_evaluation_jobs SET next_eligible_at=now()-interval '1 second',claimed_until=claimed_until-interval '1 day' WHERE status IN ('queued','running')",
        );
      };
      const KEY = JSON.stringify(["pricing:product-round", CARD.catalogItemId, CARD.productId]);

      await withProbe(config, passwords, async (start) => {
        /** Whether the worker would take the host for the lane now. */
        const wanted = async () => (await all(native.pricing, QUESTION)).length > 0;
        /** A pass of the native lane, which has something to claim exactly when the worker would ask for it. */
        const probe = async (input?: ProbeInput) => {
          const want = await wanted();
          const receipt = await start(input).receipt();
          const [, due] = /^ran (\d+) /u.exec(receipt) ?? [];
          if (due !== undefined) expect(want, receipt).toBe(due !== "0");
          return receipt;
        };
        /** A pass of the native lane, and all the incumbent makes of the same jobs. */
        const agree = async (tag: string) => {
          await mirror();
          note(tag, await probe(), await ts(), await news());
          await parity();
        };

        // Each listing gets the price its policy's rule comes to, or the reason it does not.
        await heard("rival", "9.00");
        for (const key of ["over", "bare", "excluded", "told", "waits"]) await listed(key);
        await listed("near", { price: "9.10" });
        await listed("euro", { currency: "EUR" });
        await listed("draft", { then: [] });
        await listed("dear", { seller: OTHER });
        await inc.pricing.query(
          "UPDATE pricing_market_listing_inputs SET price_currency_code=NULL WHERE listing_id='lst_bare'",
        );
        await policy("rpp_main", ["over", "near", "euro", "bare", "excluded", "draft"], { excluded: ["excluded"] });
        await policy("rpp_other", ["dear"], { seller: OTHER, rule: { floor: { mode: "absolute", amount: "9.50" } } });
        const notifies = { anchorChain: [ESTIMATE], terminal: { kind: "notify-only" } };
        await policy("rpp_notifies", ["told"], { rule: notifies });
        await policy("rpp_waits", ["waits"], { rule: WAITS_FOR_INPUT });
        await signal();
        await agree("a-prices");
        await gone();
        await listed("late");
        await heard("rival", "9.00");
        await policy("rpp_main", ["late"]);
        await signal(new Date().toISOString());
        await agree("a-recent");
        await gone();
        console.info("a: prices");

        // A listing without a price to go by is paused, and goes on sale again once it had one for long enough.
        for (const key of ["on", "held", "cooling", "rested", "bought"]) await listed(key);
        await changed("held", "wait");
        for (const key of ["same", "bought-same"]) await listed(key, { price: "8.99" });
        await listed("short", { stock: 1 });
        await refeed();
        await rested("held", { input: "now()-interval '13 hours'" });
        await rested("cooling", { resumed: "now()-interval '30 minutes'" });
        await rested("rested", { resumed: "now()-interval '2 hours'" });
        await policy("rpp_main", ["on", "held", "cooling", "rested", "same", "short", "bought", "bought-same"], {
          rule: WAITS_FOR_INPUT,
        });
        await signal();
        await agree("b-paused");
        await estimated("9.00");
        for (const time of ["first", "still"]) {
          await refeed();
          await signal();
          await agree("b-waits-" + time);
        }
        // Another listing took the last one meanwhile.
        await listed("taker", { beside: "short" });
        await refeed();
        await inc.pricing.query(
          "UPDATE pricing_repricing_policy_listing_pauses SET input_available_since=now()-interval '13 hours' WHERE input_available_since IS NOT NULL",
        );
        // An order reserved while they were on sale takes all that these two offer.
        for (const key of ["bought", "bought-same"]) await changed(key, "sell");
        await signal();
        await agree("b-resumed");
        await gone();
        console.info("b: pauses");

        // A seller's prices change no more often in a day than its policies let them.
        await heard("rival", "9.00");
        for (const key of ["one", "two", "three"]) await listed(key);
        await policy("rpp_main", ["one", "two", "three"], { most: 2 });
        await seed("pricing", "pricing_repricing_daily_change_budgets", {
          seller_account_id: SELLER,
          budget_day: new Date().toISOString().slice(0, 10),
          changes_reserved: 1,
          updated_at: at,
        });
        for (const time of ["left", "spent"]) {
          await refeed();
          await signal();
          await agree("c-" + time);
        }
        await gone();
        console.info("c: the day's changes");

        // Listings that changed since Pricing heard of them. What a round planned on something else stays undone.
        await heard("rival", "9.00");
        for (const key of ["plain", "repriced", "paused", "counted", "withdrawn", "stopped", "dearer", "emptied"])
          await listed(key);
        await listed("theirs", { seller: OTHER });
        await inc.pricing.query(
          "UPDATE pricing_market_listing_inputs SET seller_account_id=$1 WHERE listing_id='lst_theirs'",
          [SELLER],
        );
        await heard("ghost", "10.00", SELLER);
        await policy("rpp_main", ["plain", "repriced", "paused", "counted", "withdrawn", "theirs", "ghost"]);
        await policy("rpp_waits", ["stopped", "dearer", "emptied"], { rule: WAITS_FOR_INPUT });
        await changed("repriced", "price", "9.50");
        await changed("paused", "pause");
        await changed("counted", "quantity", 2);
        await changed("withdrawn", "withdraw");
        await changed("stopped", "pause");
        await changed("dearer", "price", "11.00");
        await changed("emptied", "sell");
        await signal();
        await agree("d-moved");
        await gone();
        console.info("d: listings that moved on");

        // Rounds that take a product's prices one way again and again freeze it.
        await heard("rival", "9.00");
        await listed("fallen");
        await policy("rpp_main", ["fallen"]);
        await signal();
        await cooled("now()+interval '1 hour'");
        await agree("e-frozen");
        await inc.pricing.query("DELETE FROM pricing_repricing_product_round_cooldowns");
        await signal();
        await cooled("now()-interval '1 minute'");
        await agree("e-thawed");
        await gone();
        await listed("falling");
        await policy("rpp_main", ["falling"]);
        for (const [round, price] of ["9.00", "8.50", "8.00"].entries()) {
          await heard("rival", price);
          await refeed();
          await signal();
          // This one was asked for before the product froze.
          if (round === 2) await signal();
          await agree(`e-round-${round + 1}`);
        }
        expect(await signal()).toBeNull();
        await gone();
        console.info("e: the spiral breaker");

        // A policy that is paused, or whose seller stopped all of them, while the round reserves its changes.
        await both(
          "pricing",
          `CREATE FUNCTION meanwhile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $$BEGIN
              UPDATE pricing_repricing_policies SET status='paused' WHERE policy_id='rpp_main';
              INSERT INTO pricing_repricing_halts VALUES ('${OTHER}',true,'${at}',NULL,'${at}',1) ON CONFLICT DO NOTHING;
              RETURN NEW; END$$`,
        );
        await both(
          "pricing",
          "CREATE TRIGGER meanwhile AFTER UPDATE ON pricing_repricing_daily_change_budgets FOR EACH ROW EXECUTE FUNCTION meanwhile()",
        );
        await heard("rival", "9.00");
        await listed("paused");
        await listed("goes-on");
        await listed("halted", { seller: OTHER });
        await policy("rpp_main", ["paused"]);
        await policy("rpp_beside", ["goes-on"]);
        await policy("rpp_other", ["halted"], { seller: OTHER });
        await signal();
        await agree("f-stopped");
        await both("pricing", "DROP FUNCTION meanwhile() CASCADE");
        await gone();
        console.info("f: policies stopped meanwhile");

        // A goal's price comes from the product's Demand Curve, with what it forecasts.
        await listed("goal");
        const goal = {
          source: "curve-objective",
          goalId: "fixed-percentile",
          goalVersion: 1,
          parameters: { percentile: 65 },
        };
        const absolute = (amount: string) => ({ mode: "absolute", amount });
        await policy("rpp_goal", ["goal"], {
          rule: { anchorChain: [goal], offset: absolute("0"), floor: absolute("1.00"), tolerance: absolute("0.01") },
        });
        const card = { catalog_item_id: CARD.catalogItemId, product_id: CARD.productId, version: 1 };
        await seed("pricing", "pricing_demand_curve_versions", {
          ...card,
          provider_condition: "Near Mint",
          provider_variant: "Normal",
          provider_language: "English",
          fingerprint: "fixture",
          model_version: "fixture",
          policy_revision_id: "fixture",
          ladder_method: "fixture",
          anchor_condition: null,
          exposure_start_reason: "history-window",
          sales_coverage: "fixture",
          supply_status: "observed",
          own_seller_exclusion_applied: true,
          built_at: at,
          currency_code: "USD",
          fresh_until: "2100-01-01",
        });
        const snaked = (name: string) => name.replace(/[A-Z]/gu, (letter) => "_" + letter.toLowerCase());
        for (const point of curve.points) {
          const named = Object.entries(point).map(([field, value]) => [snaked(field), value] as const);
          await seed("pricing", "pricing_demand_curve_points", { ...card, ...Object.fromEntries(named) });
        }
        await seed("pricing", "pricing_external_market_captures", {
          capture_id: "cap_1",
          provider_key: "tcgplayer",
          catalog_item_id: CARD.catalogItemId,
          external_key: "ext_1",
          signal_pass_started_at: at,
          signal_policy_revision_id: "fixture",
          products_per_pass: 1,
          capture_started_at: at,
          capture_completed_at: at,
          authenticated_request: false,
          recorded_signal_count: 0,
          unresolved_signal_count: 0,
          outcome_kind: "recorded",
          rejected_row_count: 0,
        });
        for (const [weeks, sold] of [2, 5, 3, 7].entries()) {
          const week = new Date(Date.now() - (weeks + 1) * 604_800_000).toISOString().slice(0, 10);
          await seed("pricing", "pricing_external_weekly_sale_buckets", {
            provider_key: "tcgplayer",
            external_key: "ext_1",
            catalog_item_id: CARD.catalogItemId,
            catalog_product_key: CARD.productId,
            week_start: week,
            provider_condition: "Near Mint",
            provider_variant: "Normal",
            provider_language: "English",
            transaction_count: sold,
            quantity_sold: sold,
            last_capture_id: "cap_1",
            last_observed_at: at,
            updated_at: at,
          });
        }
        await signal();
        await agree("g-goal");
        expect(
          await all(
            native.pricing,
            "SELECT payload->'listings'->0 ? 'forecasts' AS forecasts,payload->'goalInputs'->>'curveVersion' AS version FROM event_store_events",
          ),
        ).toEqual([{ forecasts: true, version: "1" }]);
        await gone();
        console.info("g: a goal");

        // An evaluation of too many listings for one event is recorded in several.
        const many = Array.from({ length: 200 }, (_, i) => `many-${i + 100}`);
        for (const key of many) await heard(key, "10.00", SELLER);
        await policy("rpp_many", many, { rule: notifies });
        await signal();
        await agree("h-many");
        await gone();
        // One seller's terms are not known. The other's prices go on.
        await heard("rival", "9.00");
        await listed("plain");
        await listed("termless", { seller: OTHER });
        await policy("rpp_main", ["plain"]);
        await policy("rpp_other", ["termless"], { seller: OTHER });
        await both("commercial-terms", "DELETE FROM commercial_terms_account_pages WHERE account_id=$1", [OTHER]);
        await signal();
        await agree("h-termless");
        await account(OTHER);
        // A job that recorded its evaluations and was not ended does not record or price anything again.
        await inc.pricing.query(
          `UPDATE pricing_repricing_evaluation_jobs SET status='queued',next_eligible_at=now(),started_at=NULL,completed_at=NULL,result=NULL,
              progress='{"phase":"queued","policiesEvaluated":0,"listingsEvaluated":0,"listingsChanged":0}'`,
        );
        await agree("h-recorded");
        await gone();
        // A product no policy prices any more ends its run of rounds, if it had one.
        await signal();
        await agree("h-unpriced");
        await cooled("NULL");
        await signal();
        await agree("h-unpriced-now");
        await gone();
        console.info("h: long, partial, repeated and empty rounds");

        /** A round of a price for each listing, which only the native lane has begun when it is used. */
        const several = async (keys = ["one", "two", "three", "four"]) => {
          await heard("rival", "9.00");
          for (const key of keys) await listed(key);
          await policy("rpp_main", keys);
          const job = await signal();
          await mirror();
          return job!;
        };
        /** The pass that ends a round, after which all is as the incumbent leaves it. */
        const finish = async (tag: string, job: string, input?: ProbeInput) => {
          note(tag, await probe(input), await state(job), await ts(), await news());
          await parity(false);
          await gone();
        };

        // A policy that cannot be planned is left out. The others have their round, and the job says which it was.
        await heard("rival", "9.00");
        await listed("plain");
        await listed("odd");
        await policy("rpp_main", ["plain"]);
        await policy("rpp_odd", ["odd"], { rule: { anchorChain: [{ source: "tarot" }] } });
        const partly = (await signal())!;
        await mirror();
        note("i-withheld", await probe(), await state(partly), await news());
        await gone();
        console.info("i: a policy left out");

        // Another round of the product has its lease, or takes it. The job waits, and the next pass finds what was
        // done by its receipts.
        const holds = () =>
          native.pricing.query(
            `INSERT INTO pricing_repricing_product_round_leases VALUES ($1,'other-round',now()+interval '1 hour')
              ON CONFLICT (lease_key) DO UPDATE SET holder_id=EXCLUDED.holder_id,expires_at=EXCLUDED.expires_at`,
            [KEY],
          );
        const waiting = await several();
        await holds();
        note("j-held", await probe(), await state(waiting), await news());
        await lapse();
        await finish("j-held-over", waiting);
        const overtaken = await several();
        await hinder(PRICED, "PERFORM pg_sleep(0.5)", native.marketplace);
        const losing = start();
        await until("a price under way", asleep);
        await holds();
        note("j-taken", await losing.receipt(), await state(overtaken), await news());
        await lapse();
        await finish("j-taken-over", overtaken);
        console.info("j: the product's lease");

        // A worker told to stop gives the job back with its attempt refunded.
        const stopped = async (tag: string) => {
          const job = await several();
          const stopping = start();
          await until("a price under way", asleep);
          stopping.stop();
          note(tag, await stopping.receipt(), await state(job), await news());
          await lapse();
          return job;
        };
        await finish("k-finished", await stopped("k-stopped"));

        // A worker that dies keeps its leases and its claim until they expire.
        const revive = async () => {
          await until(
            "the end of its sessions",
            async () => !(await busy("usename LIKE 'repricing!_jobs!_%' ESCAPE '!'")),
          );
          await native.control.query("UPDATE platform_control_leases SET expires_at=now()");
          await lapse();
        };
        const orphan = await several();
        const dying = start();
        await until(
          "a first price",
          async () =>
            (await all(native.marketplace, "SELECT 1 FROM event_store_events WHERE event_type=$1", [PRICED])).length >
            0,
        );
        await until("a second one under way", asleep);
        await dying.crash();
        await revive();
        note("l-crashed", await state(orphan), await news());
        await finish("l-found", orphan);
        console.info("k, l: a worker that stops or dies");

        // Another worker takes the claim, and then the lane's lease, while Marketplace is asked.
        const robbed = await several();
        const robbing = start();
        await until("a price under way", asleep);
        await native.pricing.query(
          "UPDATE pricing_repricing_evaluation_jobs SET claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [robbed],
        );
        note("m-robbed", await robbing.receipt(), await state(robbed), await news());
        await lapse();
        await finish("m-robbed-over", robbed);
        const outlived = await several();
        const deposed = start();
        await until("a price under way", asleep);
        await native.control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
        await native.control.query(
          "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
        );
        note("m-deposed", await deposed.receipt(), await state(outlived), await news());
        await native.control.query("DELETE FROM platform_control_leases");
        await lapse();
        await finish("m-deposed-over", outlived);
        console.info("m: a claim and a lease taken over");

        // Both workers know the lane during a handover. Each goes on with what the other reserved and sent.
        const returned = await stopped("n-native-stopped");
        note("n-handed-back", await ts(native), await state(returned), await ts(), await news());
        await parity(false);
        await gone();
        await unhinder(native.marketplace);
        const handed = await several();
        // The incumbent dies with its prices sent and its round not counted: its job is put back as it was then.
        await native.pricing.query(
          `CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_sleep(1); RAISE EXCEPTION 'The machine was lost.'; END$$;
            CREATE TRIGGER hinder BEFORE INSERT OR UPDATE ON pricing_repricing_product_round_cooldowns FOR EACH ROW EXECUTE FUNCTION hinder()`,
        );
        const failing = ts(native);
        await until("the end of its round", asleep);
        const [left] = await all(
          native.pricing,
          "SELECT progress::text AS progress,claim_owner_id,attempt_count FROM pricing_repricing_evaluation_jobs",
        );
        const lost = await failing;
        await unhinder(native.pricing);
        await native.pricing.query(
          `UPDATE pricing_repricing_evaluation_jobs SET status='running',progress=$1::jsonb,claim_owner_id=$2,attempt_count=$3,
              claimed_until=now()+interval '1 minute',completed_at=NULL,error_message=NULL`,
          [left!.progress, left!.claim_owner_id, left!.attempt_count],
        );
        note("n-incumbent-lost", lost, await state(handed), await news());
        await lapse();
        await finish("n-taken-on", handed);
        console.info("n: handover and handback");

        // A round that outlasts its slice waits for the lane's next pass, whoever makes it, on the attempt it was
        // claimed with. The incumbent leaves it be.
        const long = await several(["one", "two", "three", "four", "five", "six", "seven"]);
        await hinder(PRICED, "PERFORM pg_sleep(4)", native.marketplace);
        note("o-parked", await probe(), await state(long), await ts(native), await news());
        await unhinder(native.marketplace);
        await finish("o-resumed", long, { owner: "another-worker" });
        console.info("o: a round of several passes");

        // What the database refuses, always or only for now.
        for (const [what, where, like, given] of [
          ["price", "marketplace", PRICED, "NEW.stream_id='marketplace.listing-lst_two'"],
          ["evaluation", "pricing", "pricing.repricing-policy.evaluated", "true"],
        ] as const)
          for (const [when, code] of [
            ["always", "P0001"],
            ["for-now", "55P03"],
          ] as const) {
            const job = await several();
            const refuse = `RAISE EXCEPTION 'Refused here.' USING ERRCODE='${code}'`;
            await hinder(like, `IF ${given} THEN ${refuse}; END IF`, native[where]);
            const pass = async (then: string) =>
              note(`p-${what}-${when}${then}`, await probe(), await state(job), await news());
            await pass("");
            await lapse();
            if (when === "for-now") await pass("-again");
            await unhinder(native[where]);
            await lapse();
            await pass("-over");
            await gone();
          }
        const unreadable = await several();
        await native.pricing.query("UPDATE pricing_repricing_evaluation_jobs SET payload='{}'");
        note("p-unreadable", await probe(), await state(unreadable), await news());
        await gone();
        console.info("p: what cannot be done");

        // Those who wait for a job hear of each step from either, and those who follow Marketplace of each price.
        type Wake = Data & { channel: string };
        const wakes: Wake[] = [];
        let drained: () => void = () => {};
        listener.on("notification", ({ channel, payload }) => {
          const { emittedAt, ...wake } = JSON.parse(payload ?? "null") as Data;
          if ("drain" in wake) return drained();
          wakes.push({ channel, ...wake, emitted: typeof emittedAt });
        });
        for (const channel of channels) await listener.query("LISTEN " + channel);
        // They arrive in the order of their commits, so once this one does so has every one before it.
        const woken = async () => {
          const seen = new Promise<void>((resolve) => (drained = resolve));
          await pools.control.query("SELECT pg_notify($1,'{\"drain\":true}')", [channels[0]]);
          await seen;
          return wakes.splice(0).map((wake) => {
            if (wake.channel !== channels[0]) return wake;
            const { firstGlobalPosition, lastGlobalPosition, ...payload } = wake.payload as Data;
            const span = Number(lastGlobalPosition) - Number(firstGlobalPosition);
            return { ...wake, correlationId: typeof wake.correlationId, payload: { ...payload, span } };
          });
        };
        await heard("rival", "9.00");
        await listed("plain");
        await policy("rpp_main", ["plain"]);
        await signal();
        await mirror();
        await woken();
        const woke = await probe();
        const ours = await woken();
        const processed = await ts();
        expect(ours).toEqual(await woken());
        const of = (channel: string) => `${ours.filter((wake) => wake.channel === channel).length}`;
        note("q-woken", woke, processed, ...channels.map(of), await news());
        await parity();
        await gone();
        console.info("q: wakes");

        // Whether the worker asks for a pass, and what the pass makes of it, however a job stands.
        const held = (owner: string, left: string, attempt = 1) =>
          `status='running',started_at=created_at,attempt_count=${attempt},claim_owner_id='${owner}',claimed_until=now()+interval '${left}'`;
        const [here, beside] = ["parked:" + lane, "parked:" + lane.replace("lane-1", "lane-2")];
        for (const [how, given] of [
          ["waits", "status='queued'"],
          ["waits-again", "attempt_count=1,next_eligible_at=now()+interval '1 minute'"],
          ["spent", "attempt_count=10"],
          ["claimed", held("other-worker", "1 minute")],
          ["lapsed", held("other-worker", "-1 second")],
          ["parked", held(here, "1 minute")],
          ["parked-last", held(here + "~last", "1 minute", 9)],
          ["parked-beside", held(beside, "1 minute")],
        ] as const) {
          const job = (await signal())!;
          await mirror();
          await native.pricing.query("UPDATE pricing_repricing_evaluation_jobs SET " + given);
          const want = (await wanted()) ? "wanted" : "idle";
          note("r-" + how, want, await start().receipt(), await state(job), await news());
          await gone();
        }
        console.info("r: what the worker asks");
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

// What a pass of the native lane took, worked through, changed and could not do, how it left the job where the case
// asks that, what the incumbent processed where it has the same job, and what the native lane stored.
const RECEIPTS: string[] = [
  "a-prices=ran 1 1 1 0 | processed 1 | lst_waits paused policy-input-missing; lst_over priced 8.99 USD; lst_dear priced 9.50 USD; rpp_main [lst_bare currency-input-incomplete-or-mismatched, lst_euro currency-input-incomplete-or-mismatched, lst_near@8.99 domain-no-op, lst_over@8.99 changed]; rpp_notifies [lst_told terminal-notify-only]; rpp_other [lst_dear@9.50 changed]; rpp_waits [lst_waits terminal-pause]",
  "a-recent=ran 1 1 1 0 | processed 1 | lst_late priced 8.99 USD; rpp_main [lst_late@8.99 changed]",
  "b-paused=ran 1 1 1 0 | processed 1 | lst_bought paused policy-input-missing; lst_bought-same paused policy-input-missing; lst_on paused policy-input-missing; lst_rested paused policy-input-missing; lst_same paused policy-input-missing; lst_short paused policy-input-missing; rpp_main [lst_bought terminal-pause, lst_bought-same terminal-pause, lst_cooling repause-cooldown, lst_held terminal-pause, lst_on terminal-pause, lst_rested terminal-pause, lst_same terminal-pause, lst_short terminal-pause]",
  "b-waits-first=ran 1 1 1 0 | processed 1 | lst_cooling priced 8.99 USD; rpp_main [lst_bought@8.99 resume-hysteresis, lst_bought-same@8.99 resume-hysteresis, lst_cooling@8.99 changed, lst_held@8.99 resume-hysteresis, lst_on@8.99 resume-hysteresis, lst_rested@8.99 resume-hysteresis, lst_same@8.99 resume-hysteresis, lst_short@8.99 resume-hysteresis]",
  "b-waits-still=ran 1 1 1 0 | processed 1 | rpp_main [lst_bought@8.99 resume-hysteresis, lst_bought-same@8.99 resume-hysteresis, lst_cooling@8.99 domain-no-op, lst_held@8.99 resume-hysteresis, lst_on@8.99 resume-hysteresis, lst_rested@8.99 resume-hysteresis, lst_same@8.99 resume-hysteresis, lst_short@8.99 resume-hysteresis]",
  "b-resumed=ran 1 1 1 0 | processed 1 | lst_held priced 8.99 USD; inv_held holds 1; lst_held evidence; lst_held published; lst_on priced 8.99 USD; inv_on holds 1; lst_on evidence; lst_on published; lst_rested priced 8.99 USD; inv_rested holds 1; lst_rested evidence; lst_rested published; inv_same holds 1; lst_same evidence; lst_same published; lst_short priced 8.99 USD; lst_short evidence; rpp_main [lst_bought@8.99 manual-edit-conflict, lst_bought-same@8.99 command-error, lst_cooling@8.99 domain-no-op, lst_held@8.99 changed, lst_on@8.99 changed, lst_rested@8.99 changed, lst_same@8.99 changed, lst_short@8.99 changed]",
  "c-left=ran 1 1 1 0 | processed 1 | lst_one priced 8.99 USD; rpp_main [lst_one@8.99 changed, lst_three@8.99 budget-exhausted, lst_two@8.99 budget-exhausted]",
  "c-spent=ran 1 1 1 0 | processed 1 | rpp_main [lst_one@8.99 budget-exhausted, lst_three@8.99 budget-exhausted, lst_two@8.99 budget-exhausted]",
  "d-moved=ran 1 1 1 0 | processed 1 | lst_dearer paused policy-input-missing; lst_counted priced 8.99 USD; lst_plain priced 8.99 USD; rpp_main [lst_counted@8.99 changed, lst_ghost@8.99 command-error, lst_paused@8.99 manual-edit-conflict, lst_plain@8.99 changed, lst_repriced@8.99 manual-edit-conflict, lst_theirs@8.99 command-error, lst_withdrawn@8.99 command-error]; rpp_waits [lst_dearer terminal-pause, lst_emptied manual-edit-conflict, lst_stopped manual-edit-conflict]",
  "e-frozen=ran 1 1 1 0 | processed 1 | rpp_main [lst_fallen@8.99 spiral-breaker-frozen] frozen",
  "e-thawed=ran 1 1 1 0 | processed 1 | lst_fallen priced 8.99 USD; rpp_main [lst_fallen@8.99 changed] tripped",
  "e-round-1=ran 1 1 1 0 | processed 1 | lst_falling priced 8.99 USD; rpp_main [lst_falling@8.99 changed]",
  "e-round-2=ran 1 1 1 0 | processed 1 | lst_falling priced 8.49 USD; rpp_main [lst_falling@8.49 changed]",
  "e-round-3=ran 2 2 2 0 | processed 2 | lst_falling priced 7.99 USD; rpp_main [lst_falling@7.99 changed] tripped; rpp_main [lst_falling@7.99 spiral-breaker-frozen] frozen",
  "f-stopped=ran 1 1 1 0 | processed 1 | lst_goes-on priced 8.99 USD; rpp_beside [lst_goes-on@8.99 changed]; rpp_main [lst_paused@8.99 policy-precondition-failed]; rpp_other [lst_halted@8.99 policy-precondition-failed]",
  "g-goal=ran 1 1 1 0 | processed 1 | lst_goal priced 8.75 USD; rpp_goal [lst_goal@8.75 changed]",
  "h-many=ran 1 1 1 0 | processed 1 | rpp_many [188 listings]; rpp_many [12 listings]",
  "h-termless=ran 1 1 1 0 | processed 1 | lst_plain priced 8.99 USD; rpp_main [lst_plain@8.99 changed]; rpp_other [lst_termless@8.99 command-error]",
  "h-recorded=ran 1 1 1 0 | processed 1 | ",
  "h-unpriced=ran 1 1 1 0 | processed 1 | ",
  "h-unpriced-now=ran 1 1 1 0 | processed 1 | ",
  "i-withheld=ran 1 1 1 0 | failed failed 0/0/0 attempt 1 Not every policy could be evaluated: rpp_odd (rules). | lst_plain priced 8.99 USD; rpp_main [lst_plain@8.99 changed]",
  "j-held=ran 1 1 1 0 | queued queued 0/0/0 attempt 1 sent 0 for 1s | ",
  "j-held-over=ran 1 1 1 0 | completed completed 1/4/4 attempt 2 | processed 1 | lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "j-taken=ran 1 1 1 0 | queued queued 0/0/0 attempt 1 sent 4 for 1s | lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD",
  "j-taken-over=ran 1 1 1 0 | completed completed 1/4/4 attempt 2 | processed 1 | rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "k-stopped=ran 1 1 1 0 | queued evaluating 0/0/0 attempt 0 sent 1 for 10s | lst_four priced 8.99 USD",
  "k-finished=ran 1 1 1 0 | completed completed 1/4/4 attempt 1 | processed 1 | lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "l-crashed=running evaluating 0/0/0 attempt 1 claimed | lst_four priced 8.99 USD",
  "l-found=ran 1 1 1 0 | completed completed 1/4/4 attempt 2 | processed 1 | lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "m-robbed=ran 1 0 0 0 | running evaluating 0/0/0 attempt 1 claimed | lst_four priced 8.99 USD",
  "m-robbed-over=ran 1 1 1 0 | completed completed 1/4/4 attempt 2 | processed 1 | lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "m-deposed=lease lost | running evaluating 0/0/0 attempt 1 claimed | lst_four priced 8.99 USD",
  "m-deposed-over=ran 1 1 1 0 | completed completed 1/4/4 attempt 2 | processed 1 | lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "n-native-stopped=ran 1 1 1 0 | queued evaluating 0/0/0 attempt 0 sent 1 for 10s | lst_four priced 8.99 USD",
  "n-handed-back=processed 1 | completed completed 1/4/4 attempt 1 | processed 1 | lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  'n-incumbent-lost=processed 0, threw "The machine was lost." | running evaluating 0/0/0 attempt 1 claimed | lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD',
  "n-taken-on=ran 1 1 1 0 | completed completed 1/4/4 attempt 2 | processed 1 | rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "o-parked=ran 1 1 1 0 | running evaluating 0/0/0 attempt 1 sent 5 parked | processed 0 | lst_five priced 8.99 USD; lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_seven priced 8.99 USD; lst_six priced 8.99 USD",
  "o-resumed=ran 1 1 1 0 | completed completed 1/7/7 attempt 1 | processed 1 | lst_three priced 8.99 USD; lst_two priced 8.99 USD; rpp_main [lst_five@8.99 changed, lst_four@8.99 changed, lst_one@8.99 changed, lst_seven@8.99 changed, lst_six@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "p-price-always=ran 1 1 1 0 | completed completed 1/4/3 attempt 1 | lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_three priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 command-error]",
  "p-price-always-over=ran 0 0 0 0 | completed completed 1/4/3 attempt 1 | ",
  "p-price-for-now=ran 1 0 0 1 | queued evaluating 0/0/0 attempt 1 for 1s | lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_three priced 8.99 USD",
  "p-price-for-now-again=ran 1 0 0 1 | queued evaluating 0/0/0 attempt 2 for 2s | ",
  "p-price-for-now-over=ran 1 1 1 0 | completed completed 1/4/4 attempt 3 | lst_two priced 8.99 USD; rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "p-evaluation-always=ran 1 0 0 1 | failed failed 0/0/0 attempt 1 This repricing round could not finish. | lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD",
  "p-evaluation-always-over=ran 0 0 0 0 | failed failed 0/0/0 attempt 1 This repricing round could not finish. | ",
  "p-evaluation-for-now=ran 1 0 0 1 | queued evaluating 0/0/0 attempt 1 for 1s | lst_four priced 8.99 USD; lst_one priced 8.99 USD; lst_three priced 8.99 USD; lst_two priced 8.99 USD",
  "p-evaluation-for-now-again=ran 1 0 0 1 | queued evaluating 0/0/0 attempt 2 for 2s | ",
  "p-evaluation-for-now-over=ran 1 1 1 0 | completed completed 1/4/4 attempt 3 | rpp_main [lst_four@8.99 changed, lst_one@8.99 changed, lst_three@8.99 changed, lst_two@8.99 changed]",
  "p-unreadable=ran 1 0 0 1 | failed failed 0/0/0 attempt 1 This repricing round could not finish. | ",
  "q-woken=ran 1 1 1 0 | processed 1 | 1 | 4 | lst_plain priced 8.99 USD; rpp_main [lst_plain@8.99 changed]",
  "r-waits=wanted | ran 1 1 1 0 | completed completed 0/0/0 attempt 1 | ",
  "r-waits-again=idle | ran 0 0 0 0 | queued queued 0/0/0 attempt 1 for 60s | ",
  "r-spent=wanted | ran 1 0 0 1 | failed queued 0/0/0 attempt 10 Durable job retry attempts exhausted. | ",
  "r-claimed=idle | ran 0 0 0 0 | running queued 0/0/0 attempt 1 claimed | ",
  "r-lapsed=wanted | ran 1 1 1 0 | completed completed 0/0/0 attempt 2 | ",
  "r-parked=wanted | ran 1 1 1 0 | completed completed 0/0/0 attempt 1 | ",
  "r-parked-last=wanted | ran 1 1 1 0 | completed completed 0/0/0 attempt 10 | ",
  "r-parked-beside=idle | ran 0 0 0 0 | running queued 0/0/0 attempt 1 parked | ",
];

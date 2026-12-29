import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryChannelSkuNameReader } from "@chase-sets/inventory/server";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "@chase-sets/pricing";
import type { EventId } from "@chase-sets/primitives/typed-ids";
import { NATIVE_JOBS } from "../src/native-jobs";

const name = "pricing_repricing_dry_run_jobs_runner_parity";
const lane = "job:pricing.repricing-dry-run-jobs.lane-1";
/** Both runtimes claim jobs as this worker, unless a case says otherwise. */
const WORKER = "dry-run-worker";
/** What the worker asks before it takes the host for the lane. */
const QUESTION = NATIVE_JOBS[lane].pendingSql;
/** The repricing engine's policy, and the Demand Curves', as documents. */
const ENGINE = {
  productRoundCooldownMinutes: 30,
  pauseResumeStableHours: 12,
  repauseCooldownHours: 1,
  lastSoldFreshForDays: 30,
  shippingBasketHistoryDays: 90,
  hardAskOutlierPriceRatio: 10,
  spiralBreakerRounds: 3,
  spiralBreakerFreezeMinutes: 120,
};
const CURVES = {
  conditionOrder: ["Near Mint", "Lightly Played"],
  decayHalfLifeDays: 7,
  historyDays: 90,
  salesLimit: 100,
  hopelessHorizonDays: 365,
  freshForHours: 48,
  minimumObservationsPerCondition: 2,
  percentiles: [25, 50, 75],
  siblingRatioReachLimit: 25,
  zipfExponentBounds: { minimum: 0, maximum: 2 },
};

/** Every context a dry run reads or writes and the worker's leases, each with the native lane's login. */
const given = ["pricing", "commercial-terms", "inventory", "control"] as const;
/** And Marketplace, of which that login is told nothing. */
const contexts = [...given, "marketplace"] as const;
type Context = (typeof contexts)[number];
const logins: Readonly<Record<(typeof given)[number], Readonly<{ role: string; input: string }>>> = {
  pricing: { role: "dry_run_jobs_target_writer", input: "target" },
  "commercial-terms": { role: "dry_run_jobs_terms_reader", input: "terms" },
  inventory: { role: "dry_run_jobs_stock_reader", input: "inventory" },
  control: { role: "dry_run_jobs_lease_writer", input: "control" },
};
const nativeSchemas: Readonly<Record<Context, string>> = {
  pricing: "dry_run_jobs_native",
  "commercial-terms": "dry_run_jobs_terms",
  inventory: "dry_run_jobs_inventory",
  control: "dry_run_jobs_control",
  marketplace: "dry_run_jobs_marketplace",
};
const incumbentSchema = (context: Context) => "incumbent_" + context.replace("-", "_");

/** One runtime's own copy of everything. */
type Side = Readonly<Record<Context, PgTransactionalPool>>;
type Data = Record<string, unknown>;

function configuration() {
  const url = process.env.PRICING_REPRICING_DRY_RUN_JOBS_RUNNER_URL,
    marker = process.env.PRICING_REPRICING_DRY_RUN_JOBS_RUNNER_MARKER,
    binary = process.env.PRICING_REPRICING_DRY_RUN_JOBS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_REPRICING_DRY_RUN_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_repricing_dry_run_jobs_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_repricing_dry_run_jobs_runner_parity$/u.test(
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
    throw new Error("invalid pricing repricing dry run jobs runner fixture");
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
  const passwords = given.map(() => randomBytes(32).toString("hex"));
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
            "pricing-repricing-dry-run-jobs-runner-parity:" + marker,
            given.map((context) => logins[context].role),
            major,
          ],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const context of contexts)
      for (const each of [nativeSchemas[context], incumbentSchema(context)]) await db.query("CREATE SCHEMA " + each);
    for (const [i, context] of given.entries()) {
      const [{ role }, schema] = [logins[context], nativeSchemas[context]];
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
  const [native, inc] = [side((context) => nativeSchemas[context]), side(incumbentSchema)];
  // Each context's whole deployed schema, its migrations included.
  for (const own of [native, inc]) {
    await bootstrapContextDatabase(pricingModule, own.pricing);
    await bootstrapContextDatabase(marketplaceModule, own.marketplace);
    await bootstrapContextDatabase(commercialTermsModule, own["commercial-terms"]);
    await bootstrapContextDatabase(inventoryModule, own.inventory);
    await own.control.query(platformControlPlaneSchemaSql);
  }
  // What a dry run needs, and no more. It can append no event, change no listing and queue no work.
  await native.pricing
    .query(`GRANT SELECT ON platform_policy_documents,event_subscription_checkpoints,event_store_events,pricing_catalog_item_inputs,
          pricing_demand_curve_points,pricing_demand_curve_versions,pricing_external_weekly_sale_buckets,pricing_inventory_acquisition_lots,
          pricing_inventory_item_inputs,pricing_market_listing_inputs,pricing_market_price_estimates,pricing_market_trades,
          pricing_own_sale_observations,pricing_repricing_policies,pricing_repricing_policy_assignments,pricing_seller_market_asks,pricing_seller_market_captures,
          pricing_seller_market_sales,pricing_shipping_evidence TO dry_run_jobs_target_writer;
        GRANT SELECT,UPDATE ON pricing_repricing_dry_run_jobs,pricing_repricing_dry_runs TO dry_run_jobs_target_writer;
        GRANT SELECT,INSERT ON pricing_repricing_dry_run_job_events,pricing_repricing_dry_run_traces TO dry_run_jobs_target_writer`);
  await native["commercial-terms"].query(
    "GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO dry_run_jobs_terms_reader",
  );
  await native.inventory.query("GRANT SELECT ON inventory_channel_sku_links TO dry_run_jobs_stock_reader");
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO dry_run_jobs_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO dry_run_jobs_lease_writer`);
  return { native, inc, passwords };
}

const pricingOf = (side: Side) => {
  const inventory = inventoryModule.createServices(createProjectionAwarePool(side.inventory), {});
  return pricingModule.createServices(createProjectionAwarePool(side.pricing), {
    pricingPredicateConsumerPool: side.marketplace,
    commercialTermsResolver: createCommercialTermsHostResolver(
      createProjectionAwarePool(side["commercial-terms"]),
      true,
      () => undefined,
    )!,
    channelConnectionIdentityReader: { resolve: async () => null },
    sellerMarketNames: createInventoryChannelSkuNameReader(() => inventory),
  });
};

/** The worker's own runner of a lane over one runtime's databases, whose services have read nothing yet. */
function incumbent(side: Side, workerId: string, of: string) {
  const runners = pricingModule.workerJobFactories.createPricingJobRunners({
    services: { pricing: pricingOf(side) },
    config: {
      workerId,
      leaseTtlMs: 30_000,
      pricingRepricingDryRunJobLaneCount: 2,
      pricingRecommendationJobLaneCount: 1,
      pricingRecommendationJobWorkflowMaxActiveClaims: 1,
      pricingRecommendationJobMaxActiveClaimsPerJob: 1,
      pricingRepricingEvaluationJobLaneCount: 1,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  const found = runners.filter((runner) => runner.name === of);
  expect(found.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return found[0]!;
}

const all = async <Row extends Data = Data>(db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Row>(sql, values)).rows;

/** Every column of the dry runs, with how their times stand to each other. */
const runs = (db: PgQueryable) =>
  all(
    db,
    `SELECT dry_run_id,seller_account_id,replacing_policy_id,body::text AS body,body_hash,status,requested_at::text AS requested_at,
        consumed_at,summary::text AS summary,health::text AS health,cursor::text AS cursor,completed_at>now()-interval '1 hour' AS ended,
        completed_at<=updated_at AS moved_last FROM pricing_repricing_dry_runs ORDER BY dry_run_id`,
  );
/** Every column of their traces. */
const traces = (db: PgQueryable) =>
  all(
    db,
    'SELECT to_jsonb(t)::text AS trace FROM pricing_repricing_dry_run_traces t ORDER BY dry_run_id,listing_id COLLATE "C"',
  );
const jobs = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,job_kind,status,payload::text AS payload,progress::text AS progress,result::text AS result,error_message,
        event_context::text AS event_context,claim_owner_id,claimed_until IS NULL AS unclaimed,attempt_count,created_at::text AS created_at,
        started_at>=created_at AS started,completed_at>=started_at AS ended,updated_at>=completed_at AS moved_last
        FROM pricing_repricing_dry_run_jobs ORDER BY pricing_repricing_dry_run_jobs.created_at,job_id`,
  );
/** What a job's readers were told. */
const told = (db: PgQueryable) =>
  all(
    db,
    `SELECT e.job_id,e.event_name,(e.snapshot-'updatedAt'-'startedAt'-'completedAt')::text AS snapshot,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once
        FROM pricing_repricing_dry_run_job_events e JOIN pricing_repricing_dry_run_jobs j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
/** Every stream's head and the last position of a context's events. */
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,current_version::int AS head FROM event_store_streams
      UNION ALL SELECT 'every stream',coalesce(max(global_position),0)::int FROM event_store_events ORDER BY 1`,
  );
// The row count of every table: a lane that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT relname AS name FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind='r' ORDER BY 1",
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
  const dir = await mkdtemp(join(tmpdir(), "pricing-repricing-dry-run-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        given.map((context, i) => {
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
          timeout: 90_000,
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
            if (!(await done)) throw new Error("pricing repricing dry run jobs runner exited without receipt");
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

const ESTIMATE = { source: "market-estimate" } as const;
const absolute = (amount: string) => ({ mode: "absolute", amount }) as const;
/** A candidate's only rule: a cent below the market's estimate. */
const rulesOf = (directive: Data = {}) => [
  {
    conditions: [],
    directive: {
      currencyCode: "USD",
      anchorChain: [ESTIMATE],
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
const config = configuration();
it.skipIf(!config)(
  "tries a repricing policy natively with the incumbent's traces, Pricing Health, summaries, refusals, wakes and handback, and changes nothing",
  async () => {
    if (!config) throw new Error("missing pricing repricing dry run jobs fixture");
    const urls = Object.fromEntries(contexts.map((context) => [context, config.url.href])) as Record<Context, string>;
    const pools = createMultiContextTestPools(urls);
    const listener = (await pools.control.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc] as const;
      const [SELLER, OTHER] = ["acc_seller", "acc_second"];
      const at = "2026-12-01T10:00:00.000Z";
      const since = "2026-01-02T00:00:00Z";
      const by = (accountId: string) =>
        ({
          tenantId: "tnt_dry_run_fixture",
          audit: { performedByUserId: "usr_asker", forAccountId: accountId },
        }) as EventStoreContext;

      const both = async (where: Context, sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side[where].query(sql, values);
      };
      /** A column that none of the rows names has its default. */
      const rows = async (where: Context, table: string, given: readonly Data[]) => {
        if (given.length === 0) return;
        const columns = [...new Set(given.flatMap((row) => Object.keys(row)))].join(",");
        await both(
          where,
          `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::text::jsonb) ON CONFLICT DO NOTHING`,
          [JSON.stringify(given)],
        );
      };
      const document = (where: Context, id: string, key: string, value: unknown, from = since) =>
        rows(where, "platform_policy_documents", [
          {
            document_id: id,
            policy_key: where + "." + key,
            context_name: where,
            schema_summary: "fixture",
            status: "active",
            value,
            effective_from: from,
            created_at: from,
            updated_at: from,
          },
        ]);

      // What there is of listings and of prices before any dry run, and has to be there after each.
      for (const where of ["marketplace", "pricing"] as const)
        for (const side of sides)
          await createPostgresEventStore({ pool: side[where] }).appendToStream({
            streamId: where + ".fixture-1",
            expectedVersion: "any",
            context: by(SELLER),
            events: [
              {
                eventId: ("evt_before_" + where) as EventId,
                eventType: where + ".fixture.stored",
                payload: {} as never,
              },
            ],
          });
      const stores = async (side: Side) => [await heads(side.marketplace), await heads(side.pricing)];
      const before = await stores(native);
      expect(before.flat().map(({ head }) => head)).toEqual([1, 1, 1, 1]);
      const allowed = await all(
        pools.control,
        "SELECT role FROM unnest($1::text[]) AS role WHERE has_schema_privilege(role,$2,'USAGE') OR has_schema_privilege(role,$3,'USAGE')",
        [given.map((context) => logins[context].role), nativeSchemas.marketplace, incumbentSchema("marketplace")],
      );
      expect(allowed).toEqual([]);

      // What selling costs, and who has terms.
      const terms = {
        label: "Standard",
        marketplaceSalesFeePercentageBps: 950,
        marketplaceSalesFeeFixedAmount: "0.30",
        marketplaceSalesFeeCapAmount: "50.00",
        shippingAllowancePercentageBps: 400,
      };
      await document("commercial-terms", "cts_now", "marketplace-sales-fee-schedule", terms);
      await rows(
        "commercial-terms",
        "commercial_terms_account_pages",
        [SELLER, OTHER, "acc_a", "acc_b", "acc_c"].map((account_id) => ({
          account_id,
          name: "Shop",
          display_name: "Shop",
          account_type: "business",
          status: "active",
          updated_at: since,
        })),
      );
      const seen = ["pricing-inventory-input-projection:inventory:v3", "pricing-market-trades-projection:ordering:v3"];
      await rows(
        "pricing",
        "event_subscription_checkpoints",
        seen.map((checkpoint_key) => ({
          checkpoint_key,
          projection_name: checkpoint_key,
          source_context_name: "fixture",
          subscription_version: 1,
          last_global_position: 40,
          updated_at: at,
        })),
      );

      const product = (key: string) => ({ catalog_catalog_item_id: "cat_" + key, product_id: `cat_${key}::` });
      const listed = (key: string, own: Data = {}, of = "card") =>
        rows("pricing", "pricing_market_listing_inputs", [
          {
            listing_id: "lst_" + key,
            seller_account_id: SELLER,
            inventory_item_id: "inv_" + key,
            ...product(of),
            price_amount: "10.00",
            price_currency_code: "USD",
            quantity_cap: 1,
            status: "active",
            updated_at: at,
            last_stream_version: 1,
            ...own,
          },
        ]);
      const estimated = (amount: string, of = "card") =>
        rows("pricing", "pricing_market_price_estimates", [
          {
            ...product(of),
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
          },
        ]);
      const saved = (id: string, scope: Data, own: Data = {}) =>
        rows("pricing", "pricing_repricing_policies", [
          {
            policy_id: id,
            seller_account_id: SELLER,
            name: "Fixture",
            status: "active",
            scope_kind: "all-listings",
            scope_category_ids: [],
            scope_listing_ids: [],
            excluded_listing_ids: [],
            rules: rulesOf(),
            max_changes_per_day: 5,
            created_at: at,
            updated_at: at,
            ...scope,
            ...own,
          },
        ]);
      /** A Demand Curve of one point, by which a price of 10.00 or more sells in `days`. */
      const curved = async (days: number, supply = "observed", of = "card") => {
        const key = { catalog_item_id: "cat_" + of, product_id: `cat_${of}::`, version: 1 };
        await rows("pricing", "pricing_demand_curve_versions", [
          {
            ...key,
            provider_condition: "Near Mint",
            provider_variant: "Normal",
            provider_language: "English",
            fingerprint: "fixture",
            model_version: "fixture",
            policy_revision_id: "launch",
            ladder_method: "fixture",
            anchor_condition: null,
            exposure_start_reason: "history-window",
            sales_coverage: "fixture",
            supply_status: "observed",
            own_seller_exclusion_applied: true,
            built_at: since,
            currency_code: "USD",
            fresh_until: "2100-01-01",
          },
        ]);
        await rows("pricing", "pricing_demand_curve_points", [
          {
            ...key,
            percentile: 50,
            price_amount: "10.00",
            median_sell_days: days,
            qualifying_sale_count: 10,
            history_capped: false,
            hopeless: false,
            supply_status: supply,
          },
        ]);
      };
      /** As many listings, each of a product of its own, as take three transactions. */
      const paged = (count = 1_100) =>
        both(
          "pricing",
          `INSERT INTO pricing_market_listing_inputs (listing_id,seller_account_id,catalog_catalog_item_id,product_id,price_amount,
              price_currency_code,quantity_cap,status,updated_at,last_stream_version)
            SELECT 'lst_'||key,$1,'cat_'||key,'prod_'||key,20,'USD',1,'active','${at}',1
              FROM generate_series(1,$2::int) AS n,lpad(n::text,5,'0') AS key`,
          [SELLER, count],
        );
      const PAGED = { rules: rulesOf({ terminal: { kind: "fallback-price", amount: "15.00" } }) };
      const gone = async () => {
        await both(
          "pricing",
          `TRUNCATE pricing_repricing_dry_run_traces,pricing_repricing_dry_run_job_events,pricing_repricing_dry_run_jobs,pricing_repricing_dry_runs,
            pricing_inventory_acquisition_lots,pricing_catalog_item_inputs,pricing_inventory_item_inputs,pricing_market_listing_inputs,
            pricing_repricing_policies,pricing_market_price_estimates,pricing_demand_curve_versions,pricing_demand_curve_points,pricing_market_trades`,
        );
        await both("pricing", "DELETE FROM platform_policy_documents WHERE document_id LIKE 'pol!_%' ESCAPE '!'");
      };
      await gone();

      type Asked = Readonly<{ seller?: string; replacing?: string; at?: string; as?: Data }>;
      /** The same dry run, asked for through the incumbent, in both runtimes. `as` is a body nobody may ask for. */
      const ask = async (body: Data = {}, { seller = SELLER, replacing, at: asked, as }: Asked = {}) => {
        const whole = {
          scope: { kind: "all-listings" },
          excludedListingIds: [],
          rules: rulesOf(),
          maxChangesPerDay: 100,
          ...body,
        };
        const run = await pricingOf(inc).repricingEngine.enqueueDryRun(
          { sellerAccountId: seller, body: whole as never, ...(replacing ? { replacingPolicyId: replacing } : {}) },
          by(seller),
        );
        const id = run!.dryRunId;
        await inc.pricing.query(
          "UPDATE pricing_repricing_dry_runs SET requested_at=coalesce($2::timestamptz,requested_at),body=body||coalesce($3::text::jsonb,'{}') WHERE dry_run_id=$1",
          [id, asked ?? null, as ? JSON.stringify(as) : null],
        );
        for (const [table, key] of [
          ["pricing_repricing_dry_runs", "dry_run_id"],
          ["pricing_repricing_dry_run_jobs", "job_id"],
          ["pricing_repricing_dry_run_job_events", "job_id"],
        ] as const)
          await pools.control.query(
            `INSERT INTO ${nativeSchemas.pricing}.${table} SELECT * FROM ${incumbentSchema("pricing")}.${table} WHERE ${key}=$1`,
            [id],
          );
        return id;
      };

      type Turn = Readonly<{ worker?: string; signal?: AbortSignal; of?: string }>;
      // The incumbent runs until its lane is idle, as the worker keeps it running. It throws what fails a dry run.
      const ts = async (side: Side = inc, { worker = WORKER, signal, of = lane }: Turn = {}) => {
        const runner = incumbent(side, worker, of);
        const said: string[] = [];
        for (let processed = 0; said.length < 200; ) {
          try {
            const turn = await tryRunWithRenewedLease(
              createPostgresWorkerLeasePort(side.control),
              { leaseName: "job:" + of, ownerId: worker, ttlMs: 30_000, renewIntervalMs: 1_500, signal },
              (context) => runner.runOnce(context),
            );
            if (!turn.acquired) return "contended";
            if (turn.result.processed === 0) return [`processed ${processed}`, ...said].join(", ");
            processed += turn.result.processed;
          } catch (error) {
            said.push(`threw "${error instanceof Error ? error.message : "?"}"`);
            if (signal?.aborted) return said.join(", ");
          }
        }
        throw new Error("the incumbent fails without an end");
      };
      /** Where a dry run and its job stand, how long it waits if it does, and what its asker reads. */
      const state = async (id: string, side: Side = native) => {
        const rows = await all(
          side.pricing,
          `SELECT concat_ws(' ','run',coalesce(run.status,'missing'),'job',job.status,job.progress->>'phase','attempt',job.attempt_count,
              CASE WHEN job.status='running' THEN CASE WHEN claim_owner_id LIKE 'parked:%' THEN 'parked' ELSE 'claimed' END END,
              CASE WHEN job.status='queued' THEN 'for '||extract(epoch FROM next_eligible_at-job.updated_at)::int||'s' END,error_message,
              (SELECT count(*) FROM pricing_repricing_dry_run_traces WHERE dry_run_id=job_id)||' traces','to '||(run.cursor->>'productId')) AS line
            FROM pricing_repricing_dry_run_jobs job LEFT JOIN pricing_repricing_dry_runs run ON run.dry_run_id=job_id WHERE job_id=$1`,
          [id],
        );
        return String(rows[0]?.line);
      };
      /** What a dry run says of its listings. */
      const said = async (id: string, side: Side = native) => {
        const rows = await all(
          side.pricing,
          `SELECT concat_ws(' ',listing_id,outcome,skip_reason,trace->>'targetPriceAmount',delta_cents,array_to_string(flags,'+')) AS line
            FROM pricing_repricing_dry_run_traces WHERE dry_run_id=$1 ORDER BY listing_id COLLATE "C"`,
          [id],
        );
        return rows.map(({ line }) => String(line)).join("; ");
      };
      /** What it says of a currency in Pricing Health. */
      const health = async (id: string, currency = "USD") => {
        const [row] = await all(
          native.pricing,
          `SELECT coalesce(health->'currencies'->$2,health)::text AS health FROM pricing_repricing_dry_runs WHERE dry_run_id=$1`,
          [id, currency],
        );
        return String(row!.health).replaceAll('"', "");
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
      /** Jobs without the attempts they took and the worker that ended them. */
      const steady = (rows: readonly Data[]) => rows.map(({ attempt_count: _, claim_owner_id: __, ...row }) => row);
      /** Equal. The `outcome` is so but for the attempts a job took and what its readers heard meanwhile. */
      const parity = async (what: "all" | "outcome" = "all") => {
        expect(await traces(native.pricing)).toEqual(await traces(inc.pricing));
        expect(none(await runs(native.pricing))).toEqual(await runs(inc.pricing));
        // Nothing of a listing, of a price or of anything else that is recorded has moved.
        for (const side of sides) expect(await stores(side)).toEqual(before);
        expect(await all(native.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (what === "outcome")
          return expect(steady(none(await jobs(native.pricing)))).toEqual(steady(await jobs(inc.pricing)));
        expect(none(await jobs(native.pricing))).toEqual(await jobs(inc.pricing));
        expect(none(await told(native.pricing))).toEqual(await told(inc.pricing));
        for (const where of ["marketplace", "pricing", "commercial-terms", "inventory"] as const)
          expect(await counts(native[where])).toEqual(await counts(inc[where]));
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
      /** No statement or transaction of anyone else for a while. */
      const quiet = async () => {
        let still = 0;
        await until("rest", async () => {
          still = (await busy("pid<>pg_backend_pid() AND state<>'idle'")) ? 0 : still + 1;
          return still > 25;
        });
      };
      /** Each transaction's traces do this first. */
      const hinder = (how: string, side: Side = native) =>
        side.pricing
          .query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NULL; END$$;
            CREATE TRIGGER hinder BEFORE INSERT ON pricing_repricing_dry_run_traces FOR EACH STATEMENT EXECUTE FUNCTION hinder()`);
      const slow = (seconds: number, side: Side = native) => hinder(`PERFORM pg_sleep(${seconds})`, side);
      const unhinder = (side: Side = native) => side.pricing.query("DROP FUNCTION hinder() CASCADE");
      /** A runtime's jobs wait no longer, and nobody holds them. */
      const lapse = (side: Side = native) =>
        side.pricing.query(
          "UPDATE pricing_repricing_dry_run_jobs SET next_eligible_at=now()-interval '1 second',claimed_until=claimed_until-interval '1 day' WHERE status IN ('queued','running')",
        );
      const stored = (count: number, side: Side = native) =>
        until(
          `${count} traces`,
          async () =>
            Number((await all(side.pricing, "SELECT count(*) AS n FROM pricing_repricing_dry_run_traces"))[0]!.n) >=
            count,
        );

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
        /** As many passes as all that is asked for takes. */
        const drain = async () => {
          for (let passes = 1; ; passes++) {
            expect(await probe()).toMatch(/^ran /u);
            if (!(await wanted())) return passes;
            if (passes > 100) throw new Error("the lane works without an end");
          }
        };
        /** A pass of the native lane, and all the incumbent makes of the same dry runs. */
        const agree = async (tag: string, ...ids: string[]) => {
          note(tag, await probe(), await ts(), await said(ids[0]!));
          for (const id of ids.slice(1)) note(tag + "-then", await said(id));
          await parity();
        };

        // Which listings a candidate would price, beside the seller's saved policies and in place of one.
        await rows("pricing", "pricing_catalog_item_inputs", [
          ...["card", "other", "third"].map((key) => ({
            catalog_item_id: "cat_" + key,
            language_code: "en",
            title: "Card",
            status: "active",
            category_ids: key === "third" ? ["ctg_b"] : ["ctg_a", "ctg_" + key],
            updated_at: at,
          })),
        ]);
        for (const key of ["card", "other", "third"]) await estimated("9.00", key);
        for (const key of ["over", "excluded", "in-set", "of-older", "of-newer"]) await listed(key);
        await listed("near", { price_amount: "9.10" });
        await listed("cheap", { price_amount: "4.00" });
        await listed("euro", { price_currency_code: "EUR" });
        await listed("bare", { price_currency_code: null });
        await listed("waits", { status: "paused", pause_reason: "policy-input-missing" });
        await listed("paused", { status: "paused", pause_reason: "seller" });
        await listed("draft", { status: "draft" });
        await listed("withdrawn", { status: "withdrawn" });
        await listed("theirs", { seller_account_id: OTHER });
        await listed("other", {}, "other");
        await listed("third", {}, "third");
        const set = (...keys: string[]) => ({
          scope_kind: "listing-set",
          scope_listing_ids: keys.map((key) => "lst_" + key),
        });
        await saved("rpp_set", set("in-set"));
        await saved("rpp_off", set("over"), { status: "paused" });
        await saved("rpp_older", { scope_kind: "catalog-filter", scope_category_ids: ["ctg_other"] });
        const everything = await ask({ excludedListingIds: ["lst_excluded"] });
        const filtered = await ask({ scope: { kind: "catalog-filter", categoryIds: ["ctg_a"] } });
        const chosen = await ask({
          scope: { kind: "listing-set", listingIds: ["lst_in-set", "lst_near", "lst_theirs"] },
        });
        const instead = await ask(
          { scope: { kind: "all-listings" }, rules: rulesOf({ floor: absolute("9.50") }) },
          { replacing: "rpp_set" },
        );
        await agree("a-scopes", everything, filtered, chosen, instead);
        await gone();
        for (const [how, terminal, tie] of [
          ["pause", { kind: "pause", reason: "No price to go by." }, undefined],
          ["notify", { kind: "notify-only" }, undefined],
          ["floor", { kind: "price-at-floor" }, undefined],
          ["beaten", { kind: "hold" }, "2100-01-01"],
        ] as const) {
          await listed("one");
          await listed("two", { price_amount: "5.00" });
          // Of two policies alike the one that changed last counts, which a candidate has.
          await saved("rpp_beside", {}, tie ? { updated_at: tie } : {});
          await agree("a-" + how, await ask({ rules: rulesOf({ terminal }) }));
          await gone();
        }
        await agree("a-nothing", await ask());
        await gone();
        console.info("a: what a candidate would price");

        // Pricing Health of listings on two pages, in two currencies, whose waits, costs and curves differ.
        const LISTED = 504;
        const CAPTURED = "2026-10-16T00:00:00.000Z";
        const healthy = async () => {
          await paged(LISTED);
          const own = (n: number) => `'lst_${String(n).padStart(5, "0")}'`;
          await both(
            "pricing",
            `UPDATE pricing_market_listing_inputs SET inventory_item_id=CASE WHEN listing_id<>${own(3)} THEN replace(listing_id,'lst_','inv_') END,
                price_currency_code=CASE listing_id WHEN ${own(496)} THEN 'EUR' WHEN ${own(504)} THEN NULL ELSE 'USD' END,
                quantity_cap=CASE listing_id WHEN ${own(496)} THEN 2 WHEN ${own(497)} THEN 2 WHEN ${own(498)} THEN 3 WHEN ${own(503)} THEN 0 ELSE 1 END;
              INSERT INTO pricing_inventory_item_inputs (item_id,catalog_catalog_item_id,product_id,seller_account_id,total_quantity,acquisition_cost_amount,
                  acquisition_cost_currency_code,updated_at,last_stream_version)
                SELECT inventory_item_id,catalog_catalog_item_id,product_id,seller_account_id,1,5+right(listing_id,1)::int,'USD','${since}',1
                  FROM pricing_market_listing_inputs WHERE inventory_item_id IS NOT NULL AND right(listing_id,1)<>'7';
              INSERT INTO pricing_demand_curve_versions (catalog_item_id,product_id,version,provider_condition,provider_variant,provider_language,fingerprint,
                  model_version,policy_revision_id,ladder_method,anchor_condition,exposure_start_reason,sales_coverage,supply_status,
                  own_seller_exclusion_applied,built_at,currency_code,fresh_until)
                SELECT catalog_catalog_item_id,product_id,1,'Near Mint','Normal','English','fixture','fixture',
                    CASE WHEN listing_id=${own(499)} THEN 'pol_curve:2026-09-01T00:00:00.000Z' ELSE 'pol_curve:2026-10-01T00:00:00.000Z' END,
                    'fixture',NULL,'history-window','fixture','observed',true,
                    CASE WHEN listing_id IN (${own(497)},${own(498)}) THEN '2026-10-14'::timestamptz ELSE '2026-10-15' END,
                    CASE WHEN listing_id IN (${own(496)},${own(501)}) THEN 'EUR' ELSE 'USD' END,
                    CASE WHEN listing_id=${own(500)} THEN '${CAPTURED}'::timestamptz ELSE '2100-01-01' END
                  FROM pricing_market_listing_inputs WHERE listing_id<>${own(4)};
              INSERT INTO pricing_demand_curve_points (catalog_item_id,product_id,version,percentile,price_amount,median_sell_days,qualifying_sale_count,
                  history_capped,hopeless,supply_status)
                SELECT catalog_catalog_item_id,product_id,1,50,CASE WHEN listing_id=${own(495)} THEN 10 ELSE 15 END,
                    CASE listing_id WHEN ${own(497)} THEN 100 WHEN ${own(498)} THEN 400 WHEN ${own(496)} THEN 8 ELSE 4+right(listing_id,2)::int/7.0 END,
                    10,false,listing_id=${own(498)},CASE WHEN listing_id=${own(502)} THEN 'unavailable' ELSE 'observed' END
                  FROM pricing_market_listing_inputs WHERE listing_id<>${own(4)}`,
          );
          await document("pricing", "pol_curve", "demand-curve", CURVES, "2026-10-01T00:00:00Z");
          return ask(PAGED, { at: CAPTURED });
        };
        const well = await healthy();
        note("b-health", await probe(), await ts(), await state(well));
        note("b-health-usd", await health(well));
        note("b-health-eur", await health(well, "EUR"));
        await parity();
        await gone();
        // The Economics of a seller without terms are not there, and neither waits for them.
        await both("commercial-terms", "DELETE FROM commercial_terms_account_pages WHERE account_id=$1", [SELLER]);
        await listed("termless");
        await curved(4);
        const termless = await ask(PAGED, { at: CAPTURED });
        await agree("b-termless", termless);
        note("b-termless-health", await health(termless));
        await rows("commercial-terms", "commercial_terms_account_pages", [
          {
            account_id: SELLER,
            name: "Shop",
            display_name: "Shop",
            account_type: "business",
            status: "active",
            updated_at: since,
          },
        ]);
        await gone();
        // A dry run that traced a listing before listings had their part in Pricing Health has none.
        await listed("old");
        await listed("new");
        const partial = await ask(PAGED);
        await both(
          "pricing",
          `INSERT INTO pricing_repricing_dry_run_traces (dry_run_id,seller_account_id,listing_id,outcome,skip_reason,flags,delta_cents,trace)
              VALUES ($1,$2,'lst_old','skipped','terminal-hold','{}',NULL,'{"listingId":"lst_old","currentPriceAmount":"10.00"}')`,
          [partial, SELLER],
        );
        await agree("b-partial", partial);
        note("b-partial-health", await health(partial));
        await gone();
        console.info("b: Pricing Health");

        // More products than the lane reads at a time, several listings of each.
        await both(
          "pricing",
          `INSERT INTO pricing_market_listing_inputs (listing_id,seller_account_id,catalog_catalog_item_id,product_id,price_amount,
              price_currency_code,quantity_cap,status,updated_at,last_stream_version)
            SELECT 'lst_'||lpad(n::text,5,'0'),$1,'cat_'||key,'prod_'||key,20,'USD',1,'active','${at}',1
              FROM generate_series(1,10000) AS n,lpad((n%1200)::text,5,'0') AS key`,
          [SELLER],
        );
        await both("pricing", "ANALYZE pricing_market_listing_inputs");
        const many = await ask(PAGED);
        const began = performance.now();
        const passes = await drain();
        const took = performance.now() - began;
        console.info(`10,000 listings: ${passes} passes, ${Math.round(took)} ms`);
        note("d-many", await state(many), await ts());
        await parity("outcome");
        await gone();
        // One that takes longer than a pass is parked, and the next goes on after the page it stored.
        await paged();
        await slow(3);
        const long = await ask(PAGED);
        note("d-parked", await probe(), await state(long));
        await unhinder();
        note("d-parked-over", String(await drain()), await ts(), await state(long));
        await parity("outcome");
        await gone();
        console.info("d: many listings");

        // A worker told to stop gives the dry run back with its attempt refunded, and the next goes on after the
        // page it stored.
        await paged();
        await slow(1);
        const halted = await ask(PAGED);
        const stopping = start();
        await until("the traces of a page under way", asleep);
        stopping.stop();
        note("e-stopped", await stopping.receipt(), await state(halted));
        await unhinder();
        await lapse();
        note("e-finished", String(await drain()), await ts(), await state(halted));
        await parity("outcome");
        console.info("e: a worker that stops");

        // A worker that dies keeps its lease and its claim until they expire. What it stored stays.
        const revive = async () => {
          await until("the end of its sessions", async () => !(await busy("usename LIKE 'dry!_run!_%' ESCAPE '!'")));
          await native.control.query("UPDATE platform_control_leases SET expires_at=now()");
          await lapse();
        };
        const again = async () => {
          await both(
            "pricing",
            "TRUNCATE pricing_repricing_dry_run_traces,pricing_repricing_dry_run_job_events,pricing_repricing_dry_run_jobs,pricing_repricing_dry_runs",
          );
          await slow(1);
          return ask(PAGED);
        };
        const orphan = await again();
        const dying = start();
        await stored(500);
        await until("the next page under way", asleep);
        await dying.crash();
        await revive();
        await unhinder();
        note("f-crashed", await state(orphan));
        note("f-found", String(await drain()), await ts(), await state(orphan));
        await parity("outcome");
        console.info("f: a worker that died");

        // Another worker takes the claim, and then the lease, while a page is under way. The lane stores nothing after.
        const stolen = await again();
        const robbed = start();
        await stored(500);
        await until("the next page under way", asleep);
        await native.pricing.query(
          "UPDATE pricing_repricing_dry_run_jobs SET claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [stolen],
        );
        note("g-robbed", await robbed.receipt(), await state(stolen));
        await unhinder();
        await lapse();
        note("g-robbed-over", String(await drain()), await ts(), await state(stolen));
        await parity("outcome");
        const outlived = await again();
        const deposed = start();
        await stored(500);
        await until("the next page under way", asleep);
        await native.control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
        await native.control.query(
          "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
        );
        note("g-deposed", await deposed.receipt(), await state(outlived));
        await native.control.query("DELETE FROM platform_control_leases");
        await unhinder();
        await lapse();
        note("g-deposed-over", String(await drain()), await ts(), await state(outlived));
        await parity("outcome");
        console.info("g: a claim and a lease taken over");

        // A lane beside this one, which only the incumbent has, takes another seller's dry run meanwhile. A second
        // worker with this lane waits its turn.
        await listed("beside", { seller_account_id: OTHER });
        const mine = await again();
        const theirs = await ask(PAGED, { seller: OTHER });
        const first = start();
        await until("the traces of a page under way", asleep);
        const [second, other] = await Promise.all([
          probe({ owner: "another-worker" }),
          ts(native, { worker: "another-worker", of: lane.replace("lane-1", "lane-2") }),
        ]);
        note("h-lanes", await first.receipt(), second, other, await state(mine), await state(theirs));
        await unhinder();
        note("h-lanes-incumbent", await ts());
        await parity("outcome");
        console.info("h: two lanes at once");

        // Both workers know the lane during a handover. Each goes on with a dry run the other began.
        const handed = await again();
        const stop = new AbortController();
        const partly = ts(native, { signal: stop.signal });
        await stored(500);
        await until("the next page under way", asleep);
        stop.abort();
        const gave = await partly;
        await quiet();
        await unhinder();
        note("i-incumbent-stopped", gave, await state(handed));
        await lapse();
        note("i-native-finished", String(await drain()), await ts(), await state(handed));
        await parity("outcome");
        const returned = await again();
        const giving = start();
        await until("the traces of a page under way", asleep);
        giving.stop();
        note("i-native-stopped", await giving.receipt(), await state(returned));
        await unhinder();
        await lapse();
        note("i-handed-back", await ts(native), await ts(), await state(returned));
        await parity("outcome");
        await gone();
        // One the lane goes on with keeps the policies in force when it first began.
        await paged();
        await both(
          "pricing",
          `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,catalog_catalog_item_id,product_id,quantity,sale_channel,
              verified,excluded,unit_price_amount,currency_code,sold_at,updated_at)
            SELECT 'ord_'||listing_id,'line_1','acc_rival','acc_buyer',catalog_catalog_item_id,product_id,1,'listing',false,false,12,'USD',now()-interval '10 days',now()
              FROM pricing_market_listing_inputs`,
        );
        const LAST_SOLD = { rules: rulesOf({ anchorChain: [{ source: "last-sold" }] }) };
        const lasting = await ask(LAST_SOLD);
        const processed = await ts();
        await slow(1);
        const pausing = start();
        await until("the traces of a page under way", asleep);
        pausing.stop();
        note("i-policy-before", await pausing.receipt(), processed, await state(lasting));
        await unhinder();
        await document(
          "pricing",
          "pol_later",
          "repricing-engine",
          { ...ENGINE, lastSoldFreshForDays: 1 },
          new Date().toISOString(),
        );
        await lapse();
        note("i-policy-after", String(await drain()), await state(lasting));
        await parity("outcome");
        const later = await ask(LAST_SOLD);
        await drain();
        await ts();
        const [held] = await all(
          native.pricing,
          "SELECT summary->'outcomes' AS outcomes FROM pricing_repricing_dry_runs WHERE dry_run_id=$1",
          [later],
        );
        note("i-policy-later", JSON.stringify(held!.outcomes));
        await parity("outcome");
        await gone();
        console.info("i: handover, handback and policies that change");

        // What the database refuses for now is asked again later, after the last page that was stored. What it always
        // refuses fails the dry run and its job together.
        for (const [when, code, page] of [
          ["always", "P0001", 1],
          ["for-now", "55P03", 1],
          ["always-midway", "P0001", 2],
          ["for-now-midway", "55P03", 2],
        ] as const) {
          if (page === 1) await listed("one");
          else await paged();
          const job = await ask(PAGED);
          const before = "(SELECT count(*) FROM pricing_repricing_dry_run_traces)>=" + String((page - 1) * 500);
          for (const side of sides) {
            const tag = `j-${when}${side === native ? "" : "-incumbent"}`;
            const pass = async (then: string) =>
              note(tag + then, side === native ? await probe() : await ts(), await state(job, side));
            await hinder(`IF ${before} THEN RAISE EXCEPTION 'Refused here.' USING ERRCODE='${code}'; END IF`, side);
            await pass("");
            await lapse(side);
            if (code === "55P03") await pass("-again");
            await unhinder(side);
            await lapse(side);
            await pass("-over");
          }
          await parity("outcome");
          await gone();
        }
        console.info("j: what the database refuses");

        // What cannot be tried fails the dry run and its job, in the same words.
        const failing = async (tag: string, id: string, what: "same" | "apart" = "same") => {
          note(tag, await probe(), await state(id));
          note(tag + "-incumbent", await ts(), await state(id, inc));
          if (what === "same") await parity();
          await gone();
        };
        const one = async (body: Data = PAGED, asked: Asked = {}) => {
          await listed("one");
          return ask(body, asked);
        };
        await document("pricing", "pol_bad", "repricing-engine", { ...ENGINE, productRoundCooldownMinutes: 1 });
        await failing("k-policy", await one());
        await failing("k-no-rules", await one({}, { as: { rules: [] } }));
        await curved(4);
        await failing("k-before-economics", await one(PAGED, { at: "2026-08-01T00:00:00Z" }));
        const spent = await one();
        await both("pricing", "UPDATE pricing_repricing_dry_run_jobs SET attempt_count=10");
        await failing("k-spent", spent);
        const orphaned = await one();
        await both("pricing", "UPDATE pricing_repricing_dry_runs SET status='running'");
        await both(
          "pricing",
          "UPDATE pricing_repricing_dry_run_jobs SET status='running',started_at=created_at,attempt_count=10,claim_owner_id='dead-worker',claimed_until=now()-interval '1 minute'",
        );
        await failing("k-spent-running", orphaned);
        // A rise from nothing has no percentage, and counts with the largest.
        await listed("one");
        await listed("two", { price_amount: "0.00" });
        const free = await ask(PAGED);
        await agree("k-from-zero", free);
        const [counted] = await all(
          native.pricing,
          "SELECT summary->'deltaBuckets' AS buckets FROM pricing_repricing_dry_runs WHERE dry_run_id=$1",
          [free],
        );
        note("k-from-zero-buckets", JSON.stringify(counted!.buckets));
        await gone();
        const ended = await one();
        await both(
          "pricing",
          `UPDATE pricing_repricing_dry_runs SET status='completed',completed_at=clock_timestamp(),summary='{"listingsEvaluated":7}',updated_at=clock_timestamp()`,
        );
        await failing("k-ended", ended);
        const failed = await one();
        await both("pricing", "UPDATE pricing_repricing_dry_runs SET status='failed'");
        await failing("k-failed-before", failed);
        const missing = await one();
        await both("pricing", "DELETE FROM pricing_repricing_dry_runs");
        await failing("k-missing", missing);
        const unknown = rulesOf({ anchorChain: [{ source: "unknown" }, ESTIMATE] });
        await failing("k-unknown-rule", await one({}, { as: { rules: unknown } }), "apart");
        await curved(4, "unknown");
        await failing("k-unknown-supply", await one(), "apart");
        const fee = (share: number) =>
          both(
            "commercial-terms",
            "UPDATE platform_policy_documents SET value=jsonb_set(value,'{marketplaceSalesFeePercentageBps}',$1::text::jsonb)",
            [String(share)],
          );
        await fee(950.5);
        await curved(4);
        await failing("k-odd-fee", await one(), "apart");
        await fee(950);
        // Terms that cannot be read are asked for again.
        await curved(4);
        const waiting = await one();
        await both("commercial-terms", "ALTER TABLE commercial_terms_account_pages RENAME TO gone");
        note("k-unread-terms", await probe(), await state(waiting));
        await both("commercial-terms", "ALTER TABLE gone RENAME TO commercial_terms_account_pages");
        await lapse();
        note("k-unread-terms-over", await probe(), await state(waiting));
        await gone();
        console.info("k: what ends a dry run");

        // Those who wait for a dry run hear of each step from either.
        const wakes: Data[] = [];
        let drained: () => void = () => {};
        listener.on("notification", ({ channel, payload }) => {
          const { emittedAt, ...wake } = JSON.parse(payload ?? "null") as Data;
          if ("drain" in wake) return drained();
          wakes.push({ channel, ...wake, emitted: typeof emittedAt });
        });
        for (const channel of ["platform_event_store_commits", "durable_job_events"])
          await listener.query("LISTEN " + channel);
        // They arrive in the order of their commits, so once this one does so has every one before it.
        const heard = async () => {
          const seen = new Promise<void>((resolve) => (drained = resolve));
          await pools.control.query("SELECT pg_notify('durable_job_events','{\"drain\":true}')");
          await seen;
          return wakes.splice(0);
        };
        await one();
        await heard();
        const woke = await probe();
        const ours = await heard();
        const theirsToo = await ts();
        expect(ours).toEqual(await heard());
        note("l-woken", woke, theirsToo, ours.map(({ channel }) => String(channel)).join(", "));
        await parity();
        await gone();
        console.info("l: wakes");

        // Whether the worker asks for a pass, and what the pass makes of it, however a job stands.
        const claimed = (owner: string, left: string, attempt = 1) =>
          `status='running',started_at=created_at,attempt_count=${attempt},claim_owner_id='${owner}',claimed_until=now()+interval '${left}'`;
        const here = "parked:" + lane;
        for (const [how, job] of [
          ["waits", "status='queued'"],
          ["waits-again", "attempt_count=1,next_eligible_at=now()+interval '1 minute'"],
          ["spent", "attempt_count=10"],
          ["claimed", claimed("other-worker", "1 minute")],
          ["lapsed", claimed("other-worker", "-1 second")],
          ["parked", claimed(here, "1 minute")],
          ["parked-last", claimed(here + "~last", "1 minute", 9)],
          ["parked-beside", claimed(here.replace("lane-1", "lane-2"), "1 minute")],
        ] as const) {
          const id = await one();
          await native.pricing.query("UPDATE pricing_repricing_dry_run_jobs SET " + job);
          const want = (await wanted()) ? "wanted" : "idle";
          note("m-" + how, want, await start().receipt(), await state(id));
          await gone();
        }
        console.info("m: what the worker asks");
        for (const side of sides) expect(await stores(side)).toEqual(before);
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release(true);
      await closeMultiContextTestPools(pools);
    }
  },
  1_800_000,
);

// What a pass of the native lane took, worked through, changed and could not do, or how many passes it took, what the
// incumbent processed where it has the same dry run, how the dry run and its job were left, and what it says.
const RECEIPTS: string[] = [
  "a-scopes=ran 4 4 4 0 | processed 4 | lst_bare skipped currency-input-incomplete-or-mismatched ; lst_cheap changed 8.99 499 ; lst_euro skipped currency-input-incomplete-or-mismatched ; lst_near skipped within-tolerance 8.99 -11 ; lst_of-newer changed 8.99 -101 ; lst_of-older changed 8.99 -101 ; lst_over changed 8.99 -101 ; lst_third changed 8.99 -101 ; lst_waits changed 8.99 -101 ",
  "a-scopes-then=lst_bare skipped currency-input-incomplete-or-mismatched ; lst_cheap changed 8.99 499 ; lst_euro skipped currency-input-incomplete-or-mismatched ; lst_excluded changed 8.99 -101 ; lst_near skipped within-tolerance 8.99 -11 ; lst_of-newer changed 8.99 -101 ; lst_of-older changed 8.99 -101 ; lst_other changed 8.99 -101 ; lst_over changed 8.99 -101 ; lst_waits changed 8.99 -101 ",
  "a-scopes-then=lst_in-set changed 8.99 -101 ; lst_near skipped within-tolerance 8.99 -11 ",
  "a-scopes-then=lst_bare skipped currency-input-incomplete-or-mismatched ; lst_cheap changed 9.50 550 floor-binding; lst_euro skipped currency-input-incomplete-or-mismatched ; lst_excluded changed 9.50 -50 floor-binding; lst_in-set changed 9.50 -50 floor-binding; lst_near changed 9.50 40 floor-binding; lst_of-newer changed 9.50 -50 floor-binding; lst_of-older changed 9.50 -50 floor-binding; lst_over changed 9.50 -50 floor-binding; lst_third changed 9.50 -50 floor-binding; lst_waits changed 9.50 -50 floor-binding",
  "a-pause=ran 1 1 1 0 | processed 1 | lst_one pause-requested terminal-pause ; lst_two pause-requested terminal-pause ",
  "a-notify=ran 1 1 1 0 | processed 1 | lst_one notify-only terminal-notify-only ; lst_two notify-only terminal-notify-only ",
  "a-floor=ran 1 1 1 0 | processed 1 | lst_one changed 5.00 -500 floor-binding; lst_two skipped within-tolerance 5.00 0 floor-binding",
  "a-beaten=ran 1 1 1 0 | processed 1 | ",
  "a-nothing=ran 1 1 1 0 | processed 1 | ",
  "b-health=ran 1 1 1 0 | processed 1 | run completed job completed completed attempt 1 504 traces to prod_00504",
  "b-health-usd={coverage: {unitCount: 500, unitRatio: 0.9920634920634921, unitTotal: 504, listingCount: 497, listingRatio: 0.9900398406374502, listingTotal: 502, missingReasons: {no-curve: 1, stale-curve: 1, zero-quantity: 1, currency-mismatch: 1, supply-unavailable: 1}, boundStatusCount: 497}, curveAge: {staleCount: 1, newestAgeDays: 1, oldestAgeDays: 2}, capitalTurn: {value: 0.008023200443965749, cycleDays: 39.142857140000004, dailyReturnHurdle: 0.005, unavailableReason: null, dailyReturnHurdleSourceKinds: {policy-default: 496}}, valueAtRisk: {slow: {unitCount: 2, valueAmount: 29.98, listingCount: 1}, hopeless: {unitCount: 3, valueAmount: 44.97, listingCount: 1}, unknownPolicyListingCount: 1}, expectedWait: {p90Days: 16.85714286, medianDays: 11.14285714}, profitPerDay: {value: 44.56317518573453, cycleDays: 39.142857140000004, unavailableReason: null, costBasisSourceKinds: {policy-owned: 496, policy-default: 50, inventory-observation: 446}, economicsListingCount: 496, economicsUnavailableReasons: {inventory-item-missing: 1}}, expectedSales: {valueAmount: 2894.82, listingCount: 193.11650516650354}, listedValueAmount: 10080.00, modeledValueAmount: 7554.96, modeledValueDeltaAmount: -2525.04}",
  "b-health-eur={coverage: {unitCount: 2, unitRatio: 1, unitTotal: 2, listingCount: 1, listingRatio: 1, listingTotal: 1, missingReasons: {}, boundStatusCount: 1}, curveAge: {staleCount: 0, newestAgeDays: 1, oldestAgeDays: 1}, capitalTurn: {value: 0.006000724542926275, cycleDays: 36, dailyReturnHurdle: 0.005, unavailableReason: null, dailyReturnHurdleSourceKinds: {policy-default: 1}}, valueAtRisk: {slow: {unitCount: 0, valueAmount: 0.00, listingCount: 0}, hopeless: {unitCount: 0, valueAmount: 0.00, listingCount: 0}, unknownPolicyListingCount: 0}, expectedWait: {p90Days: 8, medianDays: 8}, profitPerDay: {value: 0.1888888888888889, cycleDays: 36, unavailableReason: null, costBasisSourceKinds: {policy-owned: 1, policy-default: 1}, economicsListingCount: 1, economicsUnavailableReasons: {}}, expectedSales: {valueAmount: 9.09, listingCount: 0.45474613366737116}, listedValueAmount: 40.00, modeledValueAmount: 40.00, modeledValueDeltaAmount: 0.00}",
  "b-termless=ran 1 1 1 0 | processed 1 | lst_termless changed 14.99 499 ",
  "b-termless-health={coverage: {unitCount: 1, unitRatio: 1, unitTotal: 1, listingCount: 1, listingRatio: 1, listingTotal: 1, missingReasons: {}, boundStatusCount: 1}, curveAge: {staleCount: 0, newestAgeDays: 287, oldestAgeDays: 287}, capitalTurn: {value: null, cycleDays: null, dailyReturnHurdle: null, unavailableReason: no-economics, dailyReturnHurdleSourceKinds: {}}, valueAtRisk: {slow: {unitCount: 0, valueAmount: 0.00, listingCount: 0}, hopeless: {unitCount: 0, valueAmount: 0.00, listingCount: 0}, unknownPolicyListingCount: 1}, expectedWait: {p90Days: 4, medianDays: 4}, profitPerDay: {value: null, cycleDays: null, unavailableReason: no-economics, costBasisSourceKinds: {}, economicsListingCount: 0, economicsUnavailableReasons: {terms-unavailable: 1}}, expectedSales: {valueAmount: 10.53, listingCount: 0.7026982212493198}, listedValueAmount: 10.00, modeledValueAmount: 14.99, modeledValueDeltaAmount: 4.99}",
  "b-partial=ran 1 1 1 0 | processed 1 | lst_new changed 14.99 499 ; lst_old skipped terminal-hold ",
  "b-partial-health=null",
  "d-many=run completed job completed completed attempt 1 10000 traces to prod_01199 | processed 1",
  "d-parked=ran 1 1 1 0 | run running job running queued attempt 1 parked 1000 traces to prod_01000",
  "d-parked-over=1 | processed 1 | run completed job completed completed attempt 1 1100 traces to prod_01100",
  "e-stopped=ran 1 1 1 0 | run running job queued queued attempt 0 for 10s 500 traces to prod_00500",
  "e-finished=1 | processed 1 | run completed job completed completed attempt 1 1100 traces to prod_01100",
  "f-crashed=run running job running queued attempt 1 claimed 500 traces to prod_00500",
  "f-found=1 | processed 1 | run completed job completed completed attempt 2 1100 traces to prod_01100",
  "g-robbed=ran 1 0 0 0 | run running job running queued attempt 1 claimed 1000 traces to prod_01000",
  "g-robbed-over=1 | processed 1 | run completed job completed completed attempt 2 1100 traces to prod_01100",
  "g-deposed=lease lost | run running job running queued attempt 1 claimed 500 traces to prod_00500",
  "g-deposed-over=1 | processed 1 | run completed job completed completed attempt 2 1100 traces to prod_01100",
  "h-lanes=ran 1 1 1 0 | contended | processed 1 | run completed job completed completed attempt 1 1100 traces to prod_01100 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "h-lanes-incumbent=processed 2",
  "i-incumbent-stopped=threw \"Lost lease 'job:job:pricing.repricing-dry-run-jobs.lane-1'.\" | run running job running queued attempt 1 claimed 1000 traces to prod_00500",
  "i-native-finished=1 | processed 1 | run completed job completed completed attempt 2 1100 traces to prod_01100",
  "i-native-stopped=ran 1 1 1 0 | run running job queued queued attempt 0 for 10s 500 traces to prod_00500",
  "i-handed-back=processed 1 | processed 1 | run completed job completed completed attempt 1 1100 traces to prod_01100",
  "i-policy-before=ran 1 1 1 0 | processed 1 | run running job queued queued attempt 0 for 10s 500 traces to prod_00500",
  "i-policy-after=1 | run completed job completed completed attempt 1 1100 traces to prod_01100",
  'i-policy-later={"skipped":1100}',
  "j-always=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  "j-always-over=ran 0 0 0 0 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  'j-always-incumbent=processed 0, threw "Refused here." | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces',
  "j-always-incumbent-over=processed 0 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  "j-for-now=ran 1 0 0 1 | run running job queued queued attempt 1 for 1s 0 traces",
  "j-for-now-again=ran 1 0 0 1 | run running job queued queued attempt 2 for 2s 0 traces",
  "j-for-now-over=ran 1 1 1 0 | run completed job completed completed attempt 3 1 traces to cat_card::",
  'j-for-now-incumbent=processed 0, threw "Refused here." | run running job queued queued attempt 1 for 1s 0 traces',
  'j-for-now-incumbent-again=processed 0, threw "Refused here." | run running job queued queued attempt 2 for 2s 0 traces',
  "j-for-now-incumbent-over=processed 1 | run completed job completed completed attempt 3 1 traces to cat_card::",
  "j-always-midway=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 500 traces to prod_00500",
  "j-always-midway-over=ran 0 0 0 0 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 500 traces to prod_00500",
  'j-always-midway-incumbent=processed 0, threw "Refused here." | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 500 traces to prod_00500',
  "j-always-midway-incumbent-over=processed 0 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 500 traces to prod_00500",
  "j-for-now-midway=ran 1 0 0 1 | run running job queued queued attempt 1 for 1s 500 traces to prod_00500",
  "j-for-now-midway-again=ran 1 0 0 1 | run running job queued queued attempt 2 for 2s 500 traces to prod_00500",
  "j-for-now-midway-over=ran 1 1 1 0 | run completed job completed completed attempt 3 1100 traces to prod_01100",
  'j-for-now-midway-incumbent=processed 0, threw "Refused here." | run running job queued queued attempt 1 for 1s 500 traces to prod_00500',
  'j-for-now-midway-incumbent-again=processed 0, threw "Refused here." | run running job queued queued attempt 2 for 2s 500 traces to prod_00500',
  "j-for-now-midway-incumbent-over=processed 1 | run completed job completed completed attempt 3 1100 traces to prod_01100",
  "k-policy=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  'k-policy-incumbent=processed 0, threw "productRoundCooldownMinutes must be between 15 and 60." | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces',
  "k-no-rules=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  'k-no-rules-incumbent=processed 0, threw "Repricing policy must include an unconditional default rule." | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces',
  "k-before-economics=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  'k-before-economics-incumbent=processed 0, threw "Repricing round could not resolve Economics for listing lst_one." | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces',
  "k-spent=ran 1 0 0 1 | run failed job failed failed attempt 10 This preview failed. Run it again before you activate the policy. 0 traces",
  "k-spent-incumbent=processed 0 | run failed job failed failed attempt 10 This preview failed. Run it again before you activate the policy. 0 traces",
  "k-spent-running=ran 1 0 0 1 | run failed job failed failed attempt 10 This preview failed. Run it again before you activate the policy. 0 traces",
  "k-spent-running-incumbent=processed 0 | run failed job failed failed attempt 10 This preview failed. Run it again before you activate the policy. 0 traces",
  "k-from-zero=ran 1 1 1 0 | processed 1 | lst_one changed 14.99 499 ; lst_two changed 14.99 1499 ",
  'k-from-zero-buckets={"8":2}',
  "k-ended=ran 1 1 1 0 | run completed job completed completed attempt 1 0 traces",
  "k-ended-incumbent=processed 1 | run completed job completed completed attempt 1 0 traces",
  "k-failed-before=ran 1 1 1 0 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "k-failed-before-incumbent=processed 1 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "k-missing=ran 1 1 1 1 | run missing job failed failed attempt 1 Repricing dry run not found. 0 traces",
  'k-missing-incumbent=processed 0, threw "Repricing dry run not found." | run missing job failed failed attempt 1 Repricing dry run not found. 0 traces',
  "k-unknown-rule=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  "k-unknown-rule-incumbent=processed 1 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "k-unknown-supply=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  "k-unknown-supply-incumbent=processed 1 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "k-odd-fee=ran 1 0 0 1 | run failed job failed failed attempt 1 This preview failed. Run it again before you activate the policy. 0 traces",
  "k-odd-fee-incumbent=processed 1 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "k-unread-terms=ran 1 0 0 1 | run running job queued queued attempt 1 for 1s 0 traces",
  "k-unread-terms-over=ran 1 1 1 0 | run completed job completed completed attempt 2 1 traces to cat_card::",
  "l-woken=ran 1 1 1 0 | processed 1 | durable_job_events, durable_job_events",
  "m-waits=wanted | ran 1 1 1 0 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "m-waits-again=idle | ran 0 0 0 0 | run queued job queued queued attempt 1 for 60s 0 traces",
  "m-spent=wanted | ran 1 0 0 1 | run failed job failed failed attempt 10 This preview failed. Run it again before you activate the policy. 0 traces",
  "m-claimed=idle | ran 0 0 0 0 | run queued job running queued attempt 1 claimed 0 traces",
  "m-lapsed=wanted | ran 1 1 1 0 | run completed job completed completed attempt 2 1 traces to cat_card::",
  "m-parked=wanted | ran 1 1 1 0 | run completed job completed completed attempt 1 1 traces to cat_card::",
  "m-parked-last=wanted | ran 1 1 1 0 | run completed job completed completed attempt 10 1 traces to cat_card::",
  "m-parked-beside=idle | ran 0 0 0 0 | run queued job running queued attempt 1 parked 0 traces",
];

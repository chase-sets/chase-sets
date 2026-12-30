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
import {
  createCommercialTermsHostResolver,
  createNoopCommercialTermsResolver,
} from "@chase-sets/commercial-terms/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "@chase-sets/pricing";
import type { EventId } from "@chase-sets/primitives/typed-ids";
import { NATIVE_JOBS } from "../src/native-jobs";

// The lane's other jobs, and all it does whatever the job, have a spec beside the runner. Both run the same probe.
const name = "pricing_recommendation_jobs_runner_parity";
const lane = "job:pricing.recommendation-jobs.lane-1";
/** Both runtimes claim jobs as this worker, unless a case says otherwise. */
const WORKER = "recommendation-jobs-worker";
/** What the worker asks before it takes the host for the lane. */
const QUESTION = NATIVE_JOBS[lane].pendingSql;
const channels = ["platform_event_store_commits", "durable_job_events"] as const;
/** Every context an apply reads or writes and the worker's leases, each with the native lane's login. */
const contexts = ["pricing", "marketplace", "commercial-terms", "control"] as const;
type Context = (typeof contexts)[number];
const logins: Readonly<Record<Context, Readonly<{ role: string; schema: string; input: string }>>> = {
  pricing: { role: "recommendation_jobs_target_writer", schema: "recommendation_jobs_native", input: "target" },
  marketplace: {
    role: "recommendation_jobs_listing_writer",
    schema: "recommendation_jobs_marketplace",
    input: "marketplace",
  },
  "commercial-terms": { role: "recommendation_jobs_terms_reader", schema: "recommendation_jobs_terms", input: "terms" },
  control: { role: "recommendation_jobs_lease_writer", schema: "recommendation_jobs_control", input: "control" },
};
const incumbentSchema = (context: Context) => "incumbent_" + context.replace("-", "_");

/** One runtime's own copy of everything. */
type Side = Readonly<Record<Context, PgTransactionalPool>>;
type Data = Record<string, unknown>;
type Fact = readonly [string, Data];
/** What a seller saw of a recommendation, and agrees to. */
type Shown = Readonly<{
  recommendationId: string;
  priceAmount: string;
  priceCurrencyCode: string;
  currentPriceAmount: string | null;
}>;

function configuration() {
  const url = process.env.PRICING_RECOMMENDATION_JOBS_RUNNER_URL,
    marker = process.env.PRICING_RECOMMENDATION_JOBS_RUNNER_MARKER,
    binary = process.env.PRICING_RECOMMENDATION_JOBS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_RECOMMENDATION_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_recommendation_jobs_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_recommendation_jobs_runner_parity$/u.test(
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
    throw new Error("invalid pricing recommendation jobs runner fixture");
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
            "pricing-recommendation-jobs-runner-parity:" + marker,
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
      // No statement may read a time in the session's zone.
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
    await own.control.query(platformControlPlaneSchemaSql);
  }
  // What an apply needs, and no more. A dismissal takes less.
  await native.pricing
    .query(`GRANT SELECT ON pricing_recommendation_pages,pricing_market_listing_inputs TO recommendation_jobs_target_writer;
        GRANT SELECT,UPDATE ON pricing_recommendation_jobs,pricing_recommendation_work_units TO recommendation_jobs_target_writer;
        GRANT SELECT,INSERT ON pricing_recommendation_job_events,event_store_events TO recommendation_jobs_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO recommendation_jobs_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO recommendation_jobs_target_writer`);
  await native.marketplace
    .query(`GRANT SELECT ON marketplace_supply_items,marketplace_supply_locations,marketplace_catalog_items,marketplace_account_pages,platform_policy_documents,platform_policy_document_history,event_configuration_store_identity TO recommendation_jobs_listing_writer;
        GRANT SELECT,INSERT ON event_store_events TO recommendation_jobs_listing_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO recommendation_jobs_listing_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO recommendation_jobs_listing_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO recommendation_jobs_listing_writer`);
  await native["commercial-terms"].query(
    "GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO recommendation_jobs_terms_reader",
  );
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO recommendation_jobs_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO recommendation_jobs_lease_writer`);
  return { native, inc, passwords };
}

const pricingOf = (side: Side) =>
  pricingModule.createServices(createProjectionAwarePool(side.pricing), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });

/** The worker's own runner of the lane over one runtime's databases, whose services have read nothing yet. */
function incumbent(side: Side, workerId: string) {
  const pool = (context: Context) => createProjectionAwarePool(side[context]);
  const marketplace = marketplaceModule.createServices(pool("marketplace"), {
    commercialTermsResolver: createCommercialTermsHostResolver(pool("commercial-terms"), true, () => undefined)!,
    inventoryItemGradedCardAuthority: {
      resolve: async () => {
        throw new Error("no recommendation asks Inventory");
      },
    },
  });
  const runners = pricingModule.workerJobFactories.createPricingJobRunners({
    services: { pricing: pricingOf(side), marketplace },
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

const made = /"(termsResolvedAt|evaluatedAt|appliedAt|failedAt)": "(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[.]\d{3}Z)"/gu;
/** A stored value whose own times are the run's. */
const masked = (text: unknown) =>
  String(text).replace(made, (whole, field: string, time: string) =>
    Math.abs(Date.now() - Date.parse(time)) < 600_000 ? `"${field}": "made"` : whole,
  );

// Every column of a context's facts by stream, but their positions and times. The id of what a command of
// a listing stored is its attempt's, and any other the store's own.
async function facts(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT stream_id,(to_jsonb(e)-ARRAY['global_position','event_id','occurred_at','recorded_at','payload'])::text AS kept,payload::text AS payload,
        CASE WHEN event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' THEN 'minted' ELSE event_id END AS id,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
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
const jobs = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,job_kind,status,payload::text AS payload,progress::text AS progress,result::text AS result,error_message,
        event_context::text AS event_context,claim_owner_id,claimed_until IS NULL AS unclaimed,attempt_count,created_at::text AS created_at,
        (next_eligible_at-started_at)::text AS waits,started_at>=created_at AS started,completed_at>=started_at AS ended,
        updated_at=completed_at AS moved_last FROM pricing_recommendation_jobs ORDER BY pricing_recommendation_jobs.created_at,job_id`,
  );
type Snapshot = Data & { progress: { phase: string; completed: number; total: number } };
// What a job's readers were told. How often a long one says how far it has come is each runtime's own.
async function told(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT e.job_id,e.event_name,e.snapshot-'updatedAt'-'startedAt'-'completedAt' AS snapshot,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once
        FROM pricing_recommendation_job_events e JOIN pricing_recommendation_jobs j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
  return rows.filter((row) => {
    const { phase, completed, total } = (row.snapshot as Snapshot).progress;
    return phase !== "processing" || completed < 2 || total === 1;
  });
}
// The row count of every table: a lane that wrote anywhere else would show. The incumbent also keeps aggregate
// snapshots, a cache the port does not write.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r'
        AND c.relname NOT IN ('pricing_recommendation_job_events','event_store_aggregate_snapshots') ORDER BY 1`,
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
  const dir = await mkdtemp(join(tmpdir(), "pricing-recommendation-apply-runner-"));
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
          timeout: 55_000,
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
            if (!(await done)) throw new Error("pricing recommendation jobs runner exited without receipt");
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

const config = configuration();
it.skipIf(!config)(
  "applies recommendations natively with the incumbent's listings, prices, marks, saved progress, refusals, wakes and handback",
  async () => {
    if (!config) throw new Error("missing pricing recommendation jobs fixture");
    const urls = Object.fromEntries(contexts.map((context) => [context, config.url.href])) as Record<Context, string>;
    const pools = createMultiContextTestPools(urls);
    const listener = (await pools.control.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc] as const;
      const SELLER = "acc_seller";
      const at = "2026-12-01T10:00:00.000Z";
      // What becomes of a recommendation is told in the context its job was asked in.
      const asked = {
        tenantId: "tnt_recommendation_jobs_fixture",
        audit: { performedByUserId: "usr_asker", forAccountId: SELLER },
        trace: {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "53995c3f42cd8ad8",
          traceState: "fixture=1",
        },
      } as EventStoreContext;
      const others = {
        tenantId: "tnt_other",
        audit: { performedByUserId: "usr_other", forAccountId: "acc_other" },
      } as EventStoreContext;

      const both = async (where: Context, sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side[where].query(sql, values);
      };
      const insert = (where: Context, table: string, row: Data) => {
        const names = Object.keys(row);
        const holes = names.map((_, i) => "$" + (i + 1));
        return both(where, `INSERT INTO ${table} (${names.join(",")}) VALUES (${holes.join(",")})`, Object.values(row));
      };
      // The same facts, ids included, on a stream of both runtimes.
      let seeds = 0;
      const wrote = async (where: Context, streamId: string, said: readonly Fact[]) => {
        const events = said.map(([eventType, payload]) => ({
          eventId: `evt_seed_${++seeds}` as EventId,
          eventType,
          payload: payload as never,
        }));
        for (const side of sides)
          await createPostgresEventStore({ pool: side[where] }).appendToStream({
            streamId,
            expectedVersion: "any",
            context: others,
            events,
          });
      };

      // What Marketplace has of the Catalog, of its sellers' shelves and of the evidence it asks for.
      const PSA = "cat_card::grader:psa";
      const catalog = (id: string, products: readonly string[]) =>
        insert("marketplace", "marketplace_catalog_items", {
          catalog_item_id: id,
          language_code: "en",
          title: " Card ",
          subtitle: " Subtitle ",
          blueprint_id: "bpt_1",
          category_ids: '["ctg_1"]',
          status: "published",
          product_measure_snapshots: JSON.stringify(
            products.map((productId) => ({
              catalogItemId: id,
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
            })),
          ),
          product_schema: JSON.stringify({
            dimensions: [
              {
                dimensionId: "grader",
                dimensionName: "Grader",
                allowedOptions: [{ optionId: "psa", code: "PSA", labels: [{ locale: "en", value: "PSA" }] }],
              },
            ],
          }),
        });
      await catalog("cat_card", ["cat_card::", PSA]);
      await catalog("cat_bare", []);
      const shelf = (id: string, city: string) =>
        insert("marketplace", "marketplace_supply_locations", {
          storage_location_id: id,
          account_id: SELLER,
          name: " Shelf ",
          ship_from_code: " US-IL ",
          ship_from_address: JSON.stringify({
            name: " Fixture Shop ",
            line1: "1 Test Way",
            line2: null,
            city,
            state: "IL",
            postalCode: "60601",
            country: "us",
          }),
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
      const evidence = JSON.stringify({
        schemaVersion: 1,
        policyName: "Fixture",
        lifecycle: "active",
        sourcePolicyDocumentId: null,
        validation: null,
        rules: [
          rule(
            "every",
            { blueprintIds: ["bpt_1"], priceBand: { minimumAmount: "5.00", maximumAmount: "20.00" } },
            { minimumPhotoCount: 3, buyerAcknowledgment: "required" },
          ),
          rule(
            "psa",
            { options: [{ dimensionId: "grader", optionId: "psa" }] },
            { certificateNumber: { minimumDigits: 8, maximumDigits: 10 } },
          ),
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
      // What selling costs. One seller agreed on nothing, and another has no account there yet.
      for (const id of [SELLER, "acc_free"])
        await insert("commercial-terms", "commercial_terms_account_pages", {
          account_id: id,
          name: "Shop",
          display_name: "Shop",
          account_type: "business",
          status: "active",
          updated_at: at,
        });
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
      await document(
        "commercial-terms",
        "cta_free",
        "agreement.acc-free",
        JSON.stringify({ marketplaceSalesFeePercentageBps: 0, marketplaceSalesFeeFixedAmount: "0.00" }),
      );

      const pagesOf = (side: Side) => pricingOf(side).recommendations.projectors[0]!.handlers;
      // A recommendation on its seller's feed, below those made before it.
      let fed = 0;
      const proposed = async (id: string, given: Data = {}) => {
        const data = {
          recommendationId: id,
          catalogItemId: "cat_card",
          sellerAccountId: SELLER,
          actionType: "active-listing-price-update",
          listingId: null,
          inventoryItemId: null,
          marketPriceAmount: 5,
          marketCurrency: "USD",
          marketSignalType: "competition",
          currentPriceAmount: null,
          recommendedListAmount: 4.99,
          reason: "Priced a while ago.",
          quantityCap: null,
          observedAt: new Date(Date.parse(at) - ++fed * 1000).toISOString(),
          ...given,
        };
        await wrote("pricing", "pricing.recommendation-" + id, [["pricing.recommendation.proposed", data]]);
        for (const side of sides) await pagesOf(side)["pricing.recommendation.proposed"]!({ data } as never);
      };
      /** A recommendation to list an item of its own, and the item. */
      const stocked = async (key: string, given: Data = {}, item: Data | null = {}) => {
        if (item)
          await insert("marketplace", "marketplace_supply_items", {
            item_id: "inv_" + key,
            account_id: SELLER,
            catalog_catalog_item_id: "cat_card",
            product_id: "cat_card::",
            storage_location_id: "loc_1",
            total_quantity: 4,
            ...item,
          });
        await proposed("rec_" + key, {
          actionType: "draft-listing-create",
          inventoryItemId: "inv_" + key,
          recommendedListAmount: 10,
          quantityCap: 2,
          ...given,
        });
      };
      // Every listing there is to price is the first one either runtime created, at terms resolved long ago.
      let model: Data = {};
      const listed = (id: string, given: Data = {}, then: readonly Fact[] = []) =>
        wrote("marketplace", "marketplace.listing-" + id, [
          ["marketplace.listing.created", { ...model, listingId: id, inventoryItemId: "inv_of_" + id, ...given }],
          ...then,
        ]);
      type Listing = Readonly<{ created?: Data | null; then?: readonly Fact[]; input?: Data }>;
      /** A recommendation to give a listing of its own another price, and the listing. */
      const priced = async (key: string, given: Data = {}, { created = {}, then, input }: Listing = {}) => {
        if (created) await listed("lst_" + key, created, then);
        await insert("pricing", "pricing_market_listing_inputs", {
          listing_id: "lst_" + key,
          seller_account_id: SELLER,
          catalog_catalog_item_id: "cat_card",
          product_id: "cat_card::",
          price_amount: "10.00",
          price_currency_code: "USD",
          quantity_cap: 2,
          status: "active",
          updated_at: at,
          last_stream_version: 1,
          ...input,
        });
        await proposed("rec_" + key, { listingId: "lst_" + key, currentPriceAmount: 10, ...given });
      };
      /** What became of a recommendation some time ago. */
      const became = async (id: string, how: "applied" | "failed" | "dismissed", given: Data) => {
        const [type, data] = ["pricing.recommendation." + how, { recommendationId: id, ...given }];
        await wrote("pricing", "pricing.recommendation-" + id, [[type, data]]);
        for (const side of sides) await pagesOf(side)[type]!({ data } as never);
      };
      /** The feeds as each runtime's own facts leave them, in the order of their recommendations. */
      const project = async () => {
        for (const side of sides) {
          const pages = pagesOf(side);
          const said = await all(
            side.pricing,
            "SELECT event_type,payload FROM event_store_events ORDER BY global_position",
          );
          for (const { event_type, payload } of said) await pages[String(event_type)]!({ data: payload } as never);
          await side.pricing.query(
            `UPDATE pricing_recommendation_pages p SET updated_at=$1::timestamptz-o.at*interval '1 second'
                FROM (SELECT recommendation_id,row_number() OVER (ORDER BY recommendation_id COLLATE "C") AS at FROM pricing_recommendation_pages) o
                WHERE o.recommendation_id=p.recommendation_id`,
            [at],
          );
        }
      };
      const gone = async () => {
        await both(
          "pricing",
          "TRUNCATE pricing_market_listing_inputs,pricing_recommendation_pages,pricing_recommendation_jobs,event_store_streams CASCADE",
        );
        await both(
          "marketplace",
          "TRUNCATE marketplace_supply_items,event_owner_stream_invalidations,event_store_aggregate_snapshots,event_store_streams CASCADE",
        );
      };

      /** What the feed shows of those that recommend a price. */
      const shown = (recommendationIds: readonly string[]) =>
        all<Shown>(
          inc.pricing,
          `SELECT recommendation_id AS "recommendationId",recommended_list_amount::text AS "priceAmount",
                market_currency AS "priceCurrencyCode",current_price_amount::text AS "currentPriceAmount"
                FROM pricing_recommendation_pages WHERE recommendation_id=ANY($1) AND recommended_list_amount IS NOT NULL`,
          [recommendationIds],
        );
      /** The same job, asked for through the incumbent, in both runtimes: to apply what the feed shows. */
      const ask = async (
        recommendationIds: readonly string[],
        accountId = SELLER,
        action: "apply" | "dismiss" = "apply",
        approve: (shown: readonly Shown[]) => readonly Shown[] = (prices) => prices,
      ) => {
        const approvedPrices = approve(await shown(recommendationIds));
        const { jobId } = await pricingOf(inc).recommendations.enqueueRecommendationJob(
          { action, accountId, recommendationIds: [...recommendationIds], approvedPrices },
          asked,
        );
        const [ours, theirs] = [logins.pricing.schema, incumbentSchema("pricing")];
        for (const table of ["jobs", "job_events", "work_units"].map((of) => "pricing_recommendation_" + of))
          await pools.control.query(`INSERT INTO ${ours}.${table} SELECT * FROM ${theirs}.${table} WHERE job_id=$1`, [
            jobId,
          ]);
        return jobId;
      };
      // The incumbent runs until its lane is idle, as the worker keeps it running.
      const ts = async (
        side: Side = inc,
        { worker = WORKER, signal }: Readonly<{ worker?: string; signal?: AbortSignal }> = {},
      ) => {
        const runner = incumbent(side, worker);
        for (let processed = 0; ; ) {
          const turn = await tryRunWithRenewedLease(
            createPostgresWorkerLeasePort(side.control),
            { leaseName: "job:" + lane, ownerId: worker, ttlMs: 30_000, renewIntervalMs: 1_500, signal },
            (context) => runner.runOnce(context),
          );
          if (!turn.acquired) return "contended";
          if (turn.result.processed === 0) return `processed ${processed}`;
          processed += turn.result.processed;
        }
      };
      /** Where a job of the native lane stands, how long it waits if it does, and what its asker reads. */
      const state = async (job: string) =>
        String(
          (
            await all(
              native.pricing,
              `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),'attempt '||attempt_count,
                CASE WHEN status='running' THEN CASE WHEN claim_owner_id LIKE 'parked:%' THEN 'parked' ELSE 'claimed' END END,
                CASE WHEN status='queued' THEN 'for '||extract(epoch FROM next_eligible_at-updated_at)::int||'s' END,
                error_message,result::text) AS line FROM pricing_recommendation_jobs WHERE job_id=$1`,
              [job],
            )
          )[0]?.line,
        );

      // What the native lane stored since this was last asked: Marketplace's facts, and then Pricing's.
      const seen = { marketplace: 0, pricing: 0 };
      const words: Readonly<Record<string, (data: Data) => string>> = {
        "marketplace.listing.created": (data) =>
          `drafted ${String(data.priceAmount)} ${String(data.priceCurrencyCode)} x${String(data.quantityCap)}`,
        "marketplace.listing.price-updated": (data) =>
          `priced ${String(data.priceAmount)} ${String(data.priceCurrencyCode)}`,
        "marketplace.inventory-listings.registered": (data) => `has ${(data.listingIds as string[]).join(" ")}`,

        "pricing.recommendation.applied": (data) => `applied ${String(data.appliedListingId)}`,
        "pricing.recommendation.failed": (data) => `failed: ${String(data.errorMessage)}`,
        "pricing.recommendation.dismissed": () => "dismissed",
      };
      const news = async () => {
        const lines: string[] = [];
        for (const where of ["marketplace", "pricing"] as const) {
          const rows = await all(
            native[where],
            `SELECT global_position::int AS at,stream_id,event_type,payload FROM event_store_events
                WHERE performed_by_user_id<>'usr_other' AND global_position>$1 ORDER BY global_position`,
            [seen[where]],
          );
          seen[where] = Math.max(seen[where], ...rows.map((row) => Number(row.at)));
          for (const row of rows) {
            const of = String(row.stream_id).replace(
              /^(?:marketplace\.inventory-listing-capacity|marketplace\.listing|pricing\.recommendation)-/u,
              "",
            );
            lines.push(`${of} ${words[String(row.event_type)]!(row.payload as Data)}`);
          }
        }
        return lines.join("; ");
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
      /** Equal but, where the native lane's slices or its order show, for the jobs' own history. */
      const parity = async (whole = true) => {
        for (const where of ["marketplace", "pricing"] as const) {
          expect(none(await facts(native[where]))).toEqual(await facts(inc[where]));
          expect(none(await heads(native[where]))).toEqual(await heads(inc[where]));
        }
        expect(await predicates(native.marketplace)).toEqual(await predicates(inc.marketplace));
        expect(await all(native.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (!whole) return;
        for (const where of ["marketplace", "pricing", "commercial-terms"] as const)
          expect(await counts(native[where])).toEqual(await counts(inc[where]));
        expect(none(await jobs(native.pricing))).toEqual(await jobs(inc.pricing));
        expect(none(await told(native.pricing))).toEqual(await told(inc.pricing));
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
      /** No statement or transaction of anyone else for a while. */
      const quiet = async () => {
        let still = 0;
        await until("rest", async () => {
          still = (await busy("pid<>pg_backend_pid() AND state<>'idle'")) ? 0 : still + 1;
          return still > 25;
        });
      };
      /** Each fact of such a type does this first. */
      const hinder = (like: string, how: string, db: PgQueryable) =>
        db.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
            CREATE TRIGGER hinder BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.event_type LIKE '${like}') EXECUTE FUNCTION hinder()`);
      const unhinder = (db: PgQueryable) => db.query("DROP FUNCTION hinder() CASCADE");
      /** The native lane's jobs wait no longer, and nobody holds them. */
      const lapse = () =>
        native.pricing.query(
          "UPDATE pricing_recommendation_jobs SET next_eligible_at=now()-interval '1 second',claimed_until=claimed_until-interval '1 day' WHERE status IN ('queued','running')",
        );
      const saved = (job: string, completed: number) =>
        until("saved progress", async () => {
          const sql = "SELECT (progress->>'completed')::int AS n FROM pricing_recommendation_jobs WHERE job_id=$1";
          return Number((await all(native.pricing, sql, [job]))[0]?.n) >= completed;
        });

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
          note(tag, await probe(), await ts(), await news());
          await parity();
        };

        await stocked("first");
        await ask(["rec_first"]);
        await agree("a-first");
        const [first] = await all(
          native.marketplace,
          "SELECT payload::text AS payload FROM event_store_events WHERE stream_id='marketplace.listing-lst_pricing_rec_first'",
        );
        model = JSON.parse(
          String(first!.payload).replaceAll(/\d{4}-\d\d-\d\dT[0-9:.]+Z/gu, "2026-12-01T09:00:00.000Z"),
        ) as Data;
        await gone();

        // Each item becomes a draft at the terms in force, or fails in Marketplace's words.
        const slab = (certificationNumber: string | null) => ({
          product_id: PSA,
          selected_options: '[{"dimensionId":"grader","optionId":"psa"}]',
          graded_card: JSON.stringify({
            gradingCompany: "PSA",
            grade: "10",
            certificationNumber,
            conditionDescriptors: ["Centered"],
            population: { populationAtGrade: 12, populationHigher: null, source: "PSA", asOf: "2026-12-01" },
          }),
        });
        const channelOnly = {
          schemaVersion: 2,
          publicationScope: "channel-only",
          nativeVisibility: "disabled",
          nativeFeeState: "not-enrolled",
          shippingAllowancePercentageBps: 0,
          feeLocks: [],
          ...Object.fromEntries(
            [
              "marketplaceSalesFeeUnitAmount",
              "sellerNetUnitAmount",
              "termsScheduleId",
              "termsAgreementId",
              "termsResolvedAt",
              "feeQuoteFingerprint",
              "evidenceRequirements",
            ].map((name) => [name, null]),
          ),
        };
        const withdrawn = ["marketplace.listing.withdrawn", {}] as const;
        const creates: string[] = [];
        const create = async (key: string, given?: Data, item?: Data | null) => {
          await stocked(key, given, item);
          creates.push("rec_" + key);
        };
        await create("plain");
        await create("odd--id.2");
        await create("second", { inventoryItemId: "inv_plain" }, null);
        await listed("lst_older", { inventoryItemId: "inv_older" });
        await create("older");
        await create("euro", { marketCurrency: " eur " });
        await create("graded", {}, slab("1234 5678"));
        await create("short", {}, slab("1234567"));
        await create("unnumbered", {}, slab(null));
        await create("gone", {}, null);
        await create("theirs", {}, { account_id: "acc_other" });
        await create("bare", {}, { catalog_catalog_item_id: "cat_bare", product_id: "cat_bare::" });
        await create("cheap", { recommendedListAmount: 0.1 });
        await create("nowhere", {}, { storage_location_id: "loc_nowhere" });
        await create("coin", { marketCurrency: "US" });
        await create("priceless", { recommendedListAmount: null });
        await create("itemless", { inventoryItemId: null }, null);
        await create("capless", { quantityCap: null });
        await create("none", { quantityCap: 0 });
        // A listing that has the recommendation's id already.
        for (const [key, given] of [
          ["there", {}],
          ["channel", channelOnly],
          ["taken", { accountId: "acc_other" }],
        ] as const) {
          await create(key);
          await listed("lst_pricing_rec_" + key, given);
        }
        await ask(creates);
        await agree("a-creates");
        await gone();
        // Where nothing is charged, nothing but the price itself is wrong with a price of nothing.
        const free = { sellerAccountId: "acc_free" };
        await stocked("gift", free, { account_id: "acc_free" });
        await stocked("nothing", { ...free, recommendedListAmount: 0 }, { account_id: "acc_free" });
        await ask(["rec_gift", "rec_nothing"], "acc_free");
        await agree("a-free");
        await gone();
        console.info("a: drafts");

        // Each listing gets its price at the terms every unit was listed at, or the reason it does not.
        const quoted = Object.fromEntries(
          [
            "marketplaceSalesFeeUnitAmount",
            "sellerNetUnitAmount",
            "shippingAllowancePercentageBps",
            "termsScheduleId",
            "termsAgreementId",
            "termsResolvedAt",
            "feeQuoteFingerprint",
          ].map((name) => [name, model[name]]),
        );
        const units = (unitCount: number, terms: Data = {}) => {
          const [lock] = model.feeLocks as (Data & { terms: Data })[];
          return { ...lock!, unitCount, terms: { ...lock!.terms, ...terms } };
        };
        const costs = (priceAmount: string): Fact => [
          "marketplace.listing.price-updated",
          { ...quoted, priceAmount, priceCurrencyCode: "USD", feeLocks: [units(2)] },
        ];
        const active = ["marketplace.listing.published", {}] as const;
        const prices: string[] = [];
        const price = async (key: string, given?: Data, listing?: Listing) => {
          await priced(key, given, listing);
          prices.push("rec_" + key);
        };
        await price("active", {}, { then: [active] });
        await price("draft", { actionType: "draft-listing-price-update" });
        await price("same", { recommendedListAmount: 10 });
        const older = units(1, { marketplaceSalesFeePercentageBps: 500, termsScheduleId: "cts_older" });
        await price(
          "locks",
          {},
          {
            then: [
              active,
              [
                "marketplace.listing.quantity-cap-updated",
                { ...quoted, quantityCap: 3, purchaseLimits: model.purchaseLimits, feeLocks: [older, units(2)] },
              ],
            ],
          },
        );
        await price("paused", {}, { then: [active, ["marketplace.listing.paused", { reason: "seller" }]] });
        await price("tried");
        await became("rec_tried", "failed", { errorMessage: "Listing not found.", failedAt: at });
        await price("withdrawn", {}, { then: [withdrawn] });
        await price("channel", {}, { created: channelOnly });
        await price("theirs", {}, { created: { accountId: "acc_other" } });
        await price("nowhere", {}, { created: null });
        await price("cheap", { recommendedListAmount: 0.1 });
        await price("unreadable", {}, { created: { feeLocks: [{ unitCount: 2 }] } });
        await price("uncovered", {}, { created: { quantityCap: 3 } });
        await price("euro", { marketCurrency: "EUR" }, { created: { priceCurrencyCode: "EUR" } });
        await price("coin", { marketCurrency: "US" }, { created: { priceCurrencyCode: "US" } });
        // The feed's own copy of a listing's currency only has to be there.
        await price("feed-euro", {}, { input: { price_currency_code: "EUR" } });
        await price("coinless", {}, { input: { price_currency_code: null } });
        await price("targetless", { listingId: null });
        await price("priceless", { recommendedListAmount: null });
        // Nobody may apply these for the seller.
        await price("dismissed");
        await became("rec_dismissed", "dismissed", { dismissedAt: at });
        await price("applied");
        await became("rec_applied", "applied", { appliedListingId: "lst_applied", appliedAt: at });
        await price("others", { sellerAccountId: "acc_other" });
        await ask([...prices, "rec_unknown"]);
        await agree("b-prices");
        console.info("b: prices");

        // The same set, applied again.
        for (const time of ["again", "once-more"]) {
          await project();
          await ask(prices);
          await agree("c-" + time);
        }
        await gone();
        console.info("c: the same set again");

        // One made again is applied like any other: over the price its listing has by now, and as another
        // listing where the first one was withdrawn.
        await priced("dearer", {}, { then: [active] });
        await priced("moved", {}, { then: [active] });
        await stocked("lost");
        const again = ["rec_dearer", "rec_moved", "rec_lost"];
        await ask(again);
        await agree("d-first");
        await wrote("marketplace", "marketplace.listing-lst_moved", [costs("8.00")]);
        await wrote("marketplace", "marketplace.listing-lst_pricing_rec_lost", [withdrawn]);
        const remade = async (dearer: Data, moved: Data) => {
          await proposed("rec_dearer", { listingId: "lst_dearer", ...dearer });
          await proposed("rec_moved", { listingId: "lst_moved", ...moved });
          const item = { inventoryItemId: "inv_lost", recommendedListAmount: 10, quantityCap: 2 };
          await proposed("rec_lost", { actionType: "draft-listing-create", ...item });
        };
        await remade({ currentPriceAmount: 4.99, recommendedListAmount: 6 }, { currentPriceAmount: 8 });
        await ask(again);
        await agree("d-again");
        await remade({ currentPriceAmount: 6 }, { currentPriceAmount: 4.99, recommendedListAmount: 5.5 });
        for (const id of again) await ask([id]);
        await agree("d-alone");
        await gone();
        console.info("d: recommendations made again");

        // A price goes out only as its seller saw it, and only over the one the seller agreed to replace.
        type Approve = (shown: Shown) => Shown | null;
        const approvals: Record<string, Approve> = {};
        const approved = async (key: string, approve: Approve, given?: Data, listing: Listing = { then: [active] }) => {
          await priced(key, given, listing);
          approvals["rec_" + key] = approve;
        };
        const drafted = async (key: string, approve: Approve, has?: Data, then?: readonly Fact[]) => {
          await stocked(key);
          if (has) await listed("lst_pricing_rec_" + key.replaceAll("-", "_"), has, then);
          approvals["rec_" + key] = approve;
        };
        const [as, never]: Approve[] = [(price) => price, () => null];
        const than =
          (other: Partial<Shown>): Approve =>
          (price) => ({ ...price, ...other });
        await approved("seen", as!);
        await approved("written-otherwise", than({ priceAmount: "4.990", currentPriceAmount: "10" }));
        await approved("unseen", never!);
        await approved("other-price", than({ priceAmount: "5.99" }));
        await approved("other-currency", than({ priceCurrencyCode: "EUR" }));
        await approved("lower-currency", than({ priceCurrencyCode: "usd" }));
        await approved("over-another", than({ currentPriceAmount: "9.00" }));
        await approved("over-none", than({ currentPriceAmount: null }));
        await approved("cheaper-by-now", as!, {}, { then: [active, costs("8.00")] });
        await approved("shown-cheaper", than({ currentPriceAmount: "8.00" }), {}, { then: [active, costs("8.00")] });
        await approved("there-unseen", never!, {}, { then: [active, costs("4.99")] });
        await approved("gone-unseen", never!, {}, { created: null });
        await drafted("draft-unseen", never!);
        await drafted("draft-other-price", than({ priceAmount: "9.00" }));
        await drafted("draft-there-unseen", never!, {});
        await drafted("draft-dearer", as!, { priceAmount: "11.00" });
        await drafted("draft-larger", as!, { quantityCap: 3 });
        await drafted("draft-withdrawn", as!, {}, [withdrawn]);
        const approve = (prices: readonly Shown[]) =>
          prices.flatMap((price) => approvals[price.recommendationId]!(price) ?? []);
        await ask(Object.keys(approvals), SELLER, "apply", approve);
        await agree("g-approvals");
        await gone();
        // An earlier release queued a job of another kind, and without what its seller saw.
        await priced("earlier", {}, { then: [active] });
        await priced("earlier-there", {}, { then: [active, costs("4.99")] });
        const earlier = await ask(["rec_earlier", "rec_earlier-there"]);
        await both(
          "pricing",
          "UPDATE pricing_recommendation_jobs SET job_kind='apply',payload=payload-'approvedPrices' WHERE job_id=$1",
          [earlier],
        );
        await agree("g-earlier");
        await gone();
        console.info("g: what the seller saw");

        // A job asked for before the feed knows of the last one goes by what that one did.
        await priced("twice", {}, { then: [active] });
        await priced("refused", {}, { then: [withdrawn] });
        await stocked("twice-listed");
        for (let job = 1; job <= 2; job++) await ask(["rec_twice", "rec_refused", "rec_twice-listed"]);
        await agree("e-two-jobs");
        await gone();
        console.info("e: two jobs for one set");

        // One the feed has and no stream does stays as it is, and the others are applied.
        for (const key of ["before", "streamless", "after"]) await priced(key, {}, { then: [active] });
        for (const table of ["event_store_events", "event_store_streams"])
          await both("pricing", `DELETE FROM ${table} WHERE stream_id='pricing.recommendation-rec_streamless'`);
        await ask(["rec_before", "rec_streamless", "rec_after"]);
        await agree("f-streamless");
        await gone();
        console.info("f: a recommendation without a stream");

        // One that outlasts its slice tells what Marketplace decided and waits for the lane's next pass, whoever
        // makes it, on the attempt it was claimed with. The incumbent leaves it be.
        const several = async () => {
          const keys = ["one", "cheap", "gone", "two", "three", "four", "five"];
          for (const key of keys)
            await priced(key, key === "cheap" ? { recommendedListAmount: 0.1 } : {}, {
              then: [key === "gone" ? withdrawn : active],
            });
          return ask(keys.map((key) => "rec_" + key));
        };
        const PRICED = "marketplace.listing.price-updated";
        const long = await several();
        await hinder(PRICED, "PERFORM pg_sleep(2.1)", native.marketplace);
        note("h-parked", await probe(), await state(long), await ts(native), await news());
        // One that was not asked for yet is proposed again meanwhile, which puts it first.
        await proposed("rec_five", { listingId: "lst_five", currentPriceAmount: 10, observedAt: at });
        note("h-resumed", await probe({ owner: "another-worker" }), await state(long), await ts(), await news());
        await unhinder(native.marketplace);
        await parity(false);
        await gone();
        console.info("h: an apply of several passes");

        // A worker told to stop tells what was decided, and gives the job back with its attempt refunded.
        await hinder(PRICED, "PERFORM pg_sleep(0.5)", native.marketplace);
        const halted = async (tag: string) => {
          const job = await several();
          const stopping = start();
          await until("a price under way", asleep);
          stopping.stop();
          note(tag, await stopping.receipt(), await state(job), await news());
          await lapse();
          return job;
        };
        const stopped = await halted("i-stopped");
        note("i-finished", await probe(), await state(stopped), await ts(), await news());
        await parity(false);
        await gone();
        // One that is proposed again once it was told of the first is left to another job.
        const renewed = await halted("i-stopped-again");
        await proposed("rec_one", { listingId: "lst_one", currentPriceAmount: 4.99, recommendedListAmount: 6 });
        note("i-renewed", await probe(), await state(renewed), await news());
        await unhinder(native.marketplace);
        await gone();
        console.info("i: a worker that stops");

        // A worker that dies keeps its lease and its claim until they expire. The next one finds what Marketplace
        // did by its receipts, and what was told by the streams and by what the job had saved.
        const revive = async () => {
          await until(
            "the end of its sessions",
            async () => !(await busy("usename LIKE 'recommendation!_jobs!_%' ESCAPE '!'")),
          );
          await native.control.query("UPDATE platform_control_leases SET expires_at=now()");
          await lapse();
        };
        await hinder(PRICED, "PERFORM pg_sleep(0.5)", native.marketplace);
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
        note("j-crashed-untold", await state(orphan), await news());
        note("j-untold-found", await probe(), await state(orphan), await ts(), await news());
        await parity(false);
        await unhinder(native.marketplace);
        await gone();
        /** A worker that dies once the first recommendation was told, while it tells the others. */
        const halfway = async (tag: string, job: string) => {
          await hinder("pricing.recommendation.%", "PERFORM pg_sleep(0.3)", native.pricing);
          const telling = start();
          await saved(job, 1);
          await until("the marks after the first", asleep);
          await telling.crash();
          await revive();
          await unhinder(native.pricing);
          note(tag, await state(job), await news());
          return job;
        };
        const half = await halfway("j-crashed-telling", await several());
        note("j-told", await probe(), await state(half), await ts(), await news());
        await parity(false);
        await gone();
        console.info("j: a worker that died");

        // Another worker takes the claim, and then the lease, while Marketplace is asked. The lane tells nothing
        // more, and whoever goes on finds what it did.
        await hinder(PRICED, "PERFORM pg_sleep(0.5)", native.marketplace);
        const stolen = await several();
        const robbed = start();
        await until("a price under way", asleep);
        await native.pricing.query(
          "UPDATE pricing_recommendation_jobs SET claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [stolen],
        );
        note("k-robbed", await robbed.receipt(), await state(stolen), await news());
        await lapse();
        note("k-finished", await probe(), await state(stolen), await ts(), await news());
        await parity(false);
        await gone();
        const outlived = await several();
        const deposed = start();
        await until("a price under way", asleep);
        await native.control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
        await native.control.query(
          "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
        );
        note("l-deposed", await deposed.receipt(), await state(outlived), await news());
        await native.control.query("DELETE FROM platform_control_leases");
        await lapse();
        note("l-finished", await probe(), await state(outlived), await ts(), await news());
        await parity(false);
        await unhinder(native.marketplace);
        await gone();
        console.info("k, l: a claim and a lease taken over");

        // Both workers know the lane during a handover. Each starts over with a job the other began, and finds
        // what that one did.
        const handed = await several();
        await hinder("pricing.recommendation.%", "PERFORM pg_sleep(0.3)", native.pricing);
        const stop = new AbortController();
        const partial = ts(native, { signal: stop.signal });
        await saved(handed, 1);
        await until("its next mark", asleep);
        stop.abort();
        const left = await partial;
        await quiet();
        await unhinder(native.pricing);
        note("m-incumbent-stopped", left, await state(handed), await news());
        await lapse();
        note("m-native-finished", await probe(), await state(handed), await news());
        await gone();
        const returned = await several();
        await hinder(PRICED, "PERFORM pg_sleep(2.1)", native.marketplace);
        note("m-native-parked", await probe(), await state(returned), await news());
        await unhinder(native.marketplace);
        await lapse();
        note("m-handed-back", await ts(native), await state(returned), await probe(), await news());
        await gone();
        console.info("m: handover and handback");

        // What the database refuses for now is asked again later, behind what is left beside it. What it always
        // refuses, a mark too, leaves its recommendation as it was.
        const repriced = (key: string) => priced(key, {}, { then: [active] });
        const LISTED = "marketplace.listing.created";
        for (const [what, where, like, stream, make] of [
          ["price", "marketplace", PRICED, "marketplace.listing-lst_barred", repriced],
          ["create", "marketplace", LISTED, "marketplace.listing-lst_pricing_rec_barred", stocked],
          ["mark", "pricing", "pricing.recommendation.%", "pricing.recommendation-rec_barred", repriced],
        ] as const)
          for (const [when, code] of [
            ["always", "P0001"],
            ["for-now", "55P03"],
          ] as const) {
            const keys = ["before", "barred", "after"];
            for (const key of keys) await make(key);
            const job = await ask(keys.map((key) => "rec_" + key));
            const refuse = `RAISE EXCEPTION 'Refused here.' USING ERRCODE='${code}'`;
            await hinder(like, `IF NEW.stream_id='${stream}' THEN ${refuse}; END IF`, native[where]);
            const pass = async (then: string) =>
              note(`n-${what}-${when}${then}`, await probe(), await state(job), await news());
            await pass("");
            await lapse();
            if (when === "for-now") await pass("-again");
            await unhinder(native[where]);
            await lapse();
            await pass("-over");
            await gone();
          }
        console.info("n: what the database refuses");

        // A listing that changes between a command's read and its append is decided again.
        const raced = async () => {
          const other = await native.marketplace.connect();
          try {
            await other.query("BEGIN");
            await other.query(
              `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT 'evt_moved_1',$1,moved.current_version,'tnt_other',e.stream_context_name,e.stream_category,'marketplace.listing.paused','{"reason":"seller"}'::jsonb,e.recorded_at,e.recorded_at,'usr_other','acc_other'
                  FROM moved JOIN event_store_events e ON e.stream_id=$1 AND e.stream_version=moved.current_version-1`,
              ["marketplace.listing-lst_moving"],
            );
            const receipt = probe();
            await until("an append that waits", () => busy("wait_event_type='Lock'"));
            await other.query("COMMIT");
            return await receipt;
          } catch (error) {
            await other.query("ROLLBACK");
            throw error;
          } finally {
            other.release();
          }
        };
        await priced("moving", {}, { then: [active] });
        const moving = await ask(["rec_moving"]);
        note("o-moving", await raced(), await state(moving), await news());
        await gone();
        // Of two for one listing the one proposed last is applied and the other refused: whichever the feed has
        // first, in whichever pass its turn comes, and after a pass that died before it was told.
        const pair = async (given: Data = {}, beside: readonly string[] = []) => {
          await priced("pair", {}, { then: [active] });
          const later = { actionType: "draft-listing-price-update", recommendedListAmount: 6 };
          await proposed("rec_pair-2", { ...later, listingId: "lst_pair", currentPriceAmount: 10, ...given });
          return ask([...beside, "rec_pair", "rec_pair-2"]);
        };
        const twins = await pair();
        await became("rec_pair", "failed", {
          errorMessage: "Listing not found.",
          failedAt: "2026-12-01T11:00:00.000Z",
        });
        note("o-pair", await probe(), await state(twins), await news());
        await gone();
        await priced("between", {}, { then: [active] });
        const split = await pair({ observedAt: at }, ["rec_between"]);
        await hinder(PRICED, "PERFORM pg_sleep(2.6)", native.marketplace);
        note("o-pair-parked", await probe(), await state(split), await news());
        await unhinder(native.marketplace);
        await project();
        note("o-pair-resumed", await probe(), await state(split), await news());
        await gone();
        const cut = await halfway("o-pair-crashed", await pair({ observedAt: at }));
        await project();
        note("o-pair-told", await probe(), await state(cut), await news());
        await gone();
        // Nothing is said to a seller whose terms are not known yet.
        const termless = { sellerAccountId: "acc_termless" };
        await priced("termless", termless, { created: { accountId: "acc_termless" }, then: [active] });
        await stocked("termless-draft", termless, { account_id: "acc_termless" });
        const unsaid = await ask(["rec_termless", "rec_termless-draft"], "acc_termless");
        note("o-termless", await probe(), await state(unsaid), await news());
        await gone();
        // Either settles a request that reserved the listing before it gives it another price.
        const predicate = 'predicate:["repricing-listing","lst_reserved"]';
        const reservation = {
          reservationId: "res_o",
          operationId: "op_o",
          ownerStreamId: predicate,
          purpose: "repricing-listing",
          resourceKey: predicate,
          consumer: { storeId: "marketplace", incarnation: "fixture", requestId: "o" },
          seal: { version: 2, storeIncarnation: "fixture" },
          target: { listingId: "lst_reserved", priceAmount: "4.50" },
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
          [predicate, JSON.stringify(reservation.target)],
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
              target: reservation.target,
              reservations: [reservation],
              preparationDeadline: "2026-12-02T10:01:00.000Z",
            }),
          ],
        );
        await priced("reserved", {}, { then: [active] });
        await ask(["rec_reserved"]);
        await agree("o-reserved");
        for (const side of sides) {
          const sql = `SELECT r.status,r.release_status,t.status AS request FROM event_owner_stream_reservations r
              JOIN event_request_terminals t ON t.request_id=r.request_id`;
          expect(await all(side.marketplace, sql)).toEqual([
            { status: "RELEASED", release_status: "ABORTED", request: "ABORTED" },
          ]);
        }
        await gone();
        console.info("o: listings that others change");

        // Those who wait for a job hear of each step from either, and those who follow Marketplace of each fact
        // there. Nobody hears of what a recommendation is told: Pricing is no wake context.
        type Wake = Data & { channel: string };
        const wakes: Wake[] = [];
        let drained: () => void = () => {};
        listener.on("notification", ({ channel, payload }) => {
          const { emittedAt, ...wake } = JSON.parse(payload ?? "null") as Data;
          if ("drain" in wake) return drained();
          wakes.push({ channel, ...wake, emitted: typeof emittedAt });
        });
        for (const channel of channels) await listener.query("LISTEN " + channel);
        // They arrive in the order of their commits, so once this one does so has every one before it. An
        // incumbent's prices come before its new listings, and the native lane's in the order of the feed.
        const heard = async () => {
          const seen = new Promise<void>((resolve) => (drained = resolve));
          await pools.control.query("SELECT pg_notify($1,'{\"drain\":true}')", [channels[0]]);
          await seen;
          const known = wakes.splice(0).map((wake) => {
            if (wake.channel !== channels[0]) return wake;
            const { firstGlobalPosition, lastGlobalPosition, ...payload } = wake.payload as Data;
            const span = Number(lastGlobalPosition) - Number(firstGlobalPosition);
            return { ...wake, correlationId: typeof wake.correlationId, payload: { ...payload, span } };
          });
          const order = ({ channel, payload }: Data) =>
            JSON.stringify([channel, (payload as Data | undefined)?.eventTypes]);
          return known.sort((a, b) => order(a).localeCompare(order(b)));
        };
        await priced("woken", {}, { then: [active] });
        await stocked("woken-draft");
        for (const id of ["rec_woken", "rec_woken-draft"]) await ask([id]);
        await heard();
        const woke = await probe();
        const ours = await heard();
        const processed = await ts();
        expect(ours).toEqual(await heard());
        const of = (channel: string) => `${ours.filter((wake) => wake.channel === channel).length}`;
        note("p-woken", woke, processed, ...channels.map(of), await news());
        await parity();
        await gone();
        console.info("p: wakes");

        // Whether the worker asks for a pass, and what the pass makes of it, however a job or a unit stands.
        const by = (owner: string, left: string, attempt = 1) =>
          `attempt_count=${attempt},claim_owner_id='${owner}',claimed_until=now()+interval '${left}'`;
        const [here, beside] = ["parked:" + lane, "parked:" + lane.replace("lane-1", "lane-2")];
        const [waits, runs] = ["status='queued'", "status='running',started_at=created_at"];
        const taken = "state='running',claim_token='durable-job-claim_fixture'";
        const stands: readonly (readonly [how: string, job: string, unit?: string])[] = [
          ["job-waits", waits],
          ["job-waits-again", "attempt_count=1,next_eligible_at=now()+interval '1 minute'"],
          ["job-spent", "attempt_count=10"],
          ["job-claimed", `${runs},${by("other-worker", "1 minute")}`],
          ["job-lapsed", `${runs},${by("other-worker", "-1 second")}`],
          ["job-parked", `${runs},${by(here, "1 minute")}`],
          ["job-parked-last", `${runs},${by(here + "~last", "1 minute", 9)}`],
          ["job-parked-beside", `${runs},${by(beside, "1 minute")}`],
          ["unit-waits", waits, "state='queued'"],
          ["unit-handed-back", waits, "attempt_count=1,updated_at=now()"],
          // The worker asks for a pass each second until such a wait is over, and each finds nothing.
          ["unit-waits-again", runs, "attempt_count=7,updated_at=now()"],
          ["unit-claimed", runs, `${taken},${by("other-worker", "1 minute")}`],
          ["unit-lapsed", runs, `${taken},${by("other-worker", "-1 second")}`],
          ["unit-parked", runs, `${taken},${by(here, "1 minute")}`],
          ["unit-parked-beside", runs, `${taken},${by(beside, "1 minute")}`],
        ];
        for (const [how, job, unit] of stands) {
          await proposed("rec_asked", { listingId: null });
          const id = await ask(["rec_asked"], SELLER, unit ? "dismiss" : "apply");
          await native.pricing.query("UPDATE pricing_recommendation_jobs SET " + job);
          if (unit) await native.pricing.query("UPDATE pricing_recommendation_work_units SET " + unit);
          const want = (await wanted()) ? "wanted" : "idle";
          note("q-" + how, want, await start().receipt(), await state(id), await news());
          await gone();
        }
        console.info("q: what the worker asks");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release(true);
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What a pass of the native lane took, worked through, changed and could not do, how it left the job where the case
// asks that, what the incumbent processed where it has the same job, and what the native lane stored.
const RECEIPTS: string[] = [
  "a-first=ran 1 1 1 0 | processed 1 | inv_first has lst_pricing_rec_first; lst_pricing_rec_first drafted 10.00 USD x2; rec_first applied lst_pricing_rec_first",
  "a-creates=ran 1 1 1 0 | processed 1 | inv_plain has lst_pricing_rec_plain; lst_pricing_rec_plain drafted 10.00 USD x2; inv_odd--id.2 has lst_pricing_rec_odd_id_2; lst_pricing_rec_odd_id_2 drafted 10.00 USD x2; inv_plain has lst_pricing_rec_second; lst_pricing_rec_second drafted 10.00 USD x2; inv_older has lst_older lst_pricing_rec_older; lst_pricing_rec_older drafted 10.00 USD x2; inv_euro has lst_pricing_rec_euro; lst_pricing_rec_euro drafted 10.00 EUR x2; inv_graded has lst_pricing_rec_graded; lst_pricing_rec_graded drafted 10.00 USD x2; inv_unnumbered has lst_pricing_rec_unnumbered; lst_pricing_rec_unnumbered drafted 10.00 USD x2; rec_plain applied lst_pricing_rec_plain; rec_odd--id.2 applied lst_pricing_rec_odd_id_2; rec_second applied lst_pricing_rec_second; rec_older applied lst_pricing_rec_older; rec_euro failed: This item already has a listing with a different price or quantity. Change that listing instead.; rec_graded applied lst_pricing_rec_graded; rec_short failed: PSA certification numbers must use 8 to 10 digits.; rec_unnumbered applied lst_pricing_rec_unnumbered; rec_gone failed: Inventory item not found.; rec_theirs failed: Inventory item not found.; rec_bare failed: Listings require a resolved shipping measure before creation.; rec_cheap failed: We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_coin failed: Price currency code must be a three-letter ISO-4217 code.; rec_priceless failed: Recommendation is missing a recommended price.; rec_itemless failed: Recommendation is missing an inventory target.; rec_capless failed: Recommendation is missing a draft quantity cap.; rec_none failed: Recommendation is missing a draft quantity cap.; rec_there applied lst_pricing_rec_there; rec_channel applied lst_pricing_rec_channel; rec_taken failed: Listing not found.",
  "a-free=ran 1 1 1 0 | processed 1 | inv_gift has lst_pricing_rec_gift; lst_pricing_rec_gift drafted 10.00 USD x2; rec_gift applied lst_pricing_rec_gift; rec_nothing failed: Listing price must be greater than zero.",
  "b-prices=ran 1 1 1 0 | processed 1 | lst_tried priced 4.99 USD; lst_active priced 4.99 USD; lst_draft priced 4.99 USD; lst_locks priced 4.99 USD; lst_paused priced 4.99 USD; lst_euro priced 4.99 EUR; lst_feed-euro priced 4.99 USD; rec_tried applied lst_tried; rec_active applied lst_active; rec_draft applied lst_draft; rec_same applied lst_same; rec_locks applied lst_locks; rec_paused applied lst_paused; rec_withdrawn failed: Withdrawn listings cannot be updated.; rec_channel failed: Native commands are not allowed for a channel-only Listing.; rec_theirs failed: Listing not found.; rec_nowhere failed: Listing not found.; rec_cheap failed: We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_uncovered failed: Price edit fee locks must cover listed quantity.; rec_euro applied lst_euro; rec_coin failed: Price currency code must be a three-letter ISO-4217 code.; rec_feed-euro applied lst_feed-euro; rec_coinless failed: Listing price is incomplete. A seller-authored currency is required.; rec_targetless failed: Recommendation is missing a listing target.; rec_priceless failed: Recommendation is missing a recommended price.",
  "c-again=ran 1 1 1 0 | processed 1 | rec_channel failed: Native commands are not allowed for a channel-only Listing.; rec_cheap failed: We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_coin failed: Price currency code must be a three-letter ISO-4217 code.; rec_coinless failed: Listing price is incomplete. A seller-authored currency is required.; rec_nowhere failed: Listing not found.; rec_priceless failed: Recommendation is missing a recommended price.; rec_targetless failed: Recommendation is missing a listing target.; rec_theirs failed: Listing not found.; rec_uncovered failed: Price edit fee locks must cover listed quantity.; rec_withdrawn failed: Withdrawn listings cannot be updated.",
  "c-once-more=ran 1 1 1 0 | processed 1 | rec_channel failed: Native commands are not allowed for a channel-only Listing.; rec_cheap failed: We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_coin failed: Price currency code must be a three-letter ISO-4217 code.; rec_coinless failed: Listing price is incomplete. A seller-authored currency is required.; rec_nowhere failed: Listing not found.; rec_priceless failed: Recommendation is missing a recommended price.; rec_targetless failed: Recommendation is missing a listing target.; rec_theirs failed: Listing not found.; rec_uncovered failed: Price edit fee locks must cover listed quantity.; rec_withdrawn failed: Withdrawn listings cannot be updated.",
  "d-first=ran 1 1 1 0 | processed 1 | lst_dearer priced 4.99 USD; lst_moved priced 4.99 USD; inv_lost has lst_pricing_rec_lost; lst_pricing_rec_lost drafted 10.00 USD x2; rec_dearer applied lst_dearer; rec_moved applied lst_moved; rec_lost applied lst_pricing_rec_lost",
  "d-again=ran 1 1 1 0 | processed 1 | lst_dearer priced 6.00 USD; lst_moved priced 4.99 USD; inv_lost has lst_pricing_rec_lost_2; lst_pricing_rec_lost_2 drafted 10.00 USD x2; rec_dearer applied lst_dearer; rec_moved applied lst_moved; rec_lost applied lst_pricing_rec_lost_2",
  "d-alone=ran 3 3 3 0 | processed 3 | lst_dearer priced 4.99 USD; lst_moved priced 5.50 USD; inv_lost has lst_pricing_rec_lost_3; lst_pricing_rec_lost_3 drafted 10.00 USD x2; rec_dearer applied lst_dearer; rec_moved applied lst_moved; rec_lost applied lst_pricing_rec_lost_3",
  "g-approvals=ran 1 1 1 0 | processed 1 | lst_seen priced 4.99 USD; lst_written-otherwise priced 4.99 USD; rec_seen applied lst_seen; rec_written-otherwise applied lst_written-otherwise; rec_unseen failed: Check the suggested price, then apply it again.; rec_other-price failed: The suggested price has changed. Check it, then apply it again.; rec_other-currency failed: The suggested price has changed. Check it, then apply it again.; rec_lower-currency failed: The suggested price has changed. Check it, then apply it again.; rec_over-another failed: The listing's price has changed since this was recommended. Choose Refresh to update the suggestions, then choose again.; rec_over-none failed: The listing's price has changed since this was recommended. Choose Refresh to update the suggestions, then choose again.; rec_cheaper-by-now failed: The listing's price has changed since this was recommended. Choose Refresh to update the suggestions, then choose again.; rec_shown-cheaper failed: The listing's price has changed since this was recommended. Choose Refresh to update the suggestions, then choose again.; rec_there-unseen applied lst_there-unseen; rec_gone-unseen failed: Listing not found.; rec_draft-unseen failed: Check the suggested price, then apply it again.; rec_draft-other-price failed: The suggested price has changed. Check it, then apply it again.; rec_draft-there-unseen applied lst_pricing_rec_draft_there_unseen; rec_draft-dearer failed: This item already has a listing with a different price or quantity. Change that listing instead.; rec_draft-larger failed: This item already has a listing with a different price or quantity. Change that listing instead.; rec_draft-withdrawn failed: The listing made from this recommendation was withdrawn. To sell this item, create a new listing.",
  "g-earlier=ran 1 1 1 0 | processed 1 | rec_earlier failed: Check the suggested price, then apply it again.; rec_earlier-there applied lst_earlier-there",
  "e-two-jobs=ran 2 2 2 0 | processed 2 | lst_twice priced 4.99 USD; inv_twice-listed has lst_pricing_rec_twice_listed; lst_pricing_rec_twice_listed drafted 10.00 USD x2; rec_twice applied lst_twice; rec_refused failed: Withdrawn listings cannot be updated.; rec_twice-listed applied lst_pricing_rec_twice_listed; rec_refused failed: Withdrawn listings cannot be updated.",
  "f-streamless=ran 1 1 1 0 | processed 1 | lst_before priced 4.99 USD; lst_after priced 4.99 USD; rec_before applied lst_before; rec_after applied lst_after",
  'h-parked=ran 1 1 1 0 | running processing 5/7 attempt 1 parked {"failedCount": 2, "appliedCount": 3} | processed 0 | lst_one priced 4.99 USD; lst_two priced 4.99 USD; lst_three priced 4.99 USD; rec_one applied lst_one; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three',
  'h-resumed=ran 1 1 1 0 | completed completed 7/7 attempt 1 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}, {"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}]} | processed 1 | lst_five priced 4.99 USD; lst_four priced 4.99 USD; rec_five applied lst_five; rec_four applied lst_four',
  'i-stopped=ran 1 1 1 0 | queued processing 1/7 attempt 0 for 10s {"failedCount": 0, "appliedCount": 1} | lst_one priced 4.99 USD; rec_one applied lst_one',
  'i-finished=ran 1 1 1 0 | completed completed 7/7 attempt 1 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}, {"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}]} | processed 1 | lst_two priced 4.99 USD; lst_three priced 4.99 USD; lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three; rec_four applied lst_four; rec_five applied lst_five',
  'i-stopped-again=ran 1 1 1 0 | queued processing 1/7 attempt 0 for 10s {"failedCount": 0, "appliedCount": 1} | lst_one priced 4.99 USD; rec_one applied lst_one',
  'i-renewed=ran 1 1 1 0 | completed completed 7/7 attempt 1 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}, {"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}]} | lst_two priced 4.99 USD; lst_three priced 4.99 USD; lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three; rec_four applied lst_four; rec_five applied lst_five',
  "j-crashed-untold=running processing 0/7 attempt 1 claimed | lst_one priced 4.99 USD",
  'j-untold-found=ran 1 1 1 0 | completed completed 7/7 attempt 2 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}, {"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}]} | processed 1 | lst_two priced 4.99 USD; lst_three priced 4.99 USD; lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three; rec_four applied lst_four; rec_five applied lst_five; rec_one applied lst_one',
  'j-crashed-telling=running processing 1/7 attempt 1 claimed {"failedCount": 0, "appliedCount": 1} | lst_one priced 4.99 USD; lst_two priced 4.99 USD; lst_three priced 4.99 USD; lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_one applied lst_one',
  'j-told=ran 1 1 1 0 | completed completed 7/7 attempt 2 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}, {"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}]} | processed 1 | rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three; rec_four applied lst_four; rec_five applied lst_five; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.',
  "k-robbed=ran 1 0 0 0 | running processing 0/7 attempt 1 claimed | lst_one priced 4.99 USD",
  'k-finished=ran 1 1 1 0 | completed completed 7/7 attempt 2 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}, {"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}]} | processed 1 | lst_two priced 4.99 USD; lst_three priced 4.99 USD; lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three; rec_four applied lst_four; rec_five applied lst_five; rec_one applied lst_one',
  "l-deposed=lease lost | running processing 0/7 attempt 1 claimed | lst_one priced 4.99 USD",
  'l-finished=ran 1 1 1 0 | completed completed 7/7 attempt 2 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}, {"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}]} | processed 1 | lst_two priced 4.99 USD; lst_three priced 4.99 USD; lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three; rec_four applied lst_four; rec_five applied lst_five; rec_one applied lst_one',
  'm-incumbent-stopped=processed 0 | running processing 1/7 attempt 1 claimed {"failedCount": 0, "appliedCount": 1} | lst_one priced 4.99 USD; lst_two priced 4.99 USD; lst_three priced 4.99 USD; lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_one applied lst_one; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.',
  'm-native-finished=ran 1 1 1 0 | completed completed 7/7 attempt 2 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}, {"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}]} | rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three; rec_four applied lst_four; rec_five applied lst_five; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.',
  'm-native-parked=ran 1 1 1 0 | running processing 5/7 attempt 1 parked {"failedCount": 2, "appliedCount": 3} | lst_one priced 4.99 USD; lst_two priced 4.99 USD; lst_three priced 4.99 USD; rec_one applied lst_one; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_two applied lst_two; rec_three applied lst_three',
  'm-handed-back=processed 1 | completed completed 7/7 attempt 2 {"failedCount": 2, "appliedCount": 5, "refusedRecommendations": [{"reason": "We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.", "recommendationId": "rec_cheap"}, {"reason": "Withdrawn listings cannot be updated.", "recommendationId": "rec_gone"}]} | ran 0 0 0 0 | lst_four priced 4.99 USD; lst_five priced 4.99 USD; rec_cheap failed: We couldn\'t work out the sales fee for this price, so nothing was changed. Check the price or contact support.; rec_gone failed: Withdrawn listings cannot be updated.; rec_four applied lst_four; rec_five applied lst_five',
  'n-price-always=ran 1 1 1 0 | completed completed 3/3 attempt 1 {"failedCount": 0, "appliedCount": 2, "unconfirmedRecommendationIds": ["rec_barred"]} | lst_before priced 4.99 USD; lst_after priced 4.99 USD; rec_before applied lst_before; rec_after applied lst_after',
  'n-price-always-over=ran 0 0 0 0 | completed completed 3/3 attempt 1 {"failedCount": 0, "appliedCount": 2, "unconfirmedRecommendationIds": ["rec_barred"]} | ',
  'n-price-for-now=ran 1 0 0 1 | queued processing 1/3 attempt 1 for 1s {"failedCount": 0, "appliedCount": 1} | lst_before priced 4.99 USD; rec_before applied lst_before',
  'n-price-for-now-again=ran 1 0 0 1 | queued processing 2/3 attempt 2 for 2s {"failedCount": 0, "appliedCount": 2} | lst_after priced 4.99 USD; rec_after applied lst_after',
  'n-price-for-now-over=ran 1 1 1 0 | completed completed 3/3 attempt 3 {"failedCount": 0, "appliedCount": 3} | lst_barred priced 4.99 USD; rec_barred applied lst_barred',
  'n-create-always=ran 1 1 1 0 | completed completed 3/3 attempt 1 {"failedCount": 0, "appliedCount": 2, "unconfirmedRecommendationIds": ["rec_barred"]} | inv_before has lst_pricing_rec_before; lst_pricing_rec_before drafted 10.00 USD x2; inv_after has lst_pricing_rec_after; lst_pricing_rec_after drafted 10.00 USD x2; rec_before applied lst_pricing_rec_before; rec_after applied lst_pricing_rec_after',
  'n-create-always-over=ran 0 0 0 0 | completed completed 3/3 attempt 1 {"failedCount": 0, "appliedCount": 2, "unconfirmedRecommendationIds": ["rec_barred"]} | ',
  'n-create-for-now=ran 1 0 0 1 | queued processing 1/3 attempt 1 for 1s {"failedCount": 0, "appliedCount": 1} | inv_before has lst_pricing_rec_before; lst_pricing_rec_before drafted 10.00 USD x2; rec_before applied lst_pricing_rec_before',
  'n-create-for-now-again=ran 1 0 0 1 | queued processing 2/3 attempt 2 for 2s {"failedCount": 0, "appliedCount": 2} | inv_after has lst_pricing_rec_after; lst_pricing_rec_after drafted 10.00 USD x2; rec_after applied lst_pricing_rec_after',
  'n-create-for-now-over=ran 1 1 1 0 | completed completed 3/3 attempt 3 {"failedCount": 0, "appliedCount": 3} | inv_barred has lst_pricing_rec_barred; lst_pricing_rec_barred drafted 10.00 USD x2; rec_barred applied lst_pricing_rec_barred',
  'n-mark-always=ran 1 1 1 0 | completed completed 3/3 attempt 1 {"failedCount": 0, "appliedCount": 2, "unconfirmedRecommendationIds": ["rec_barred"]} | lst_before priced 4.99 USD; lst_barred priced 4.99 USD; lst_after priced 4.99 USD; rec_before applied lst_before; rec_after applied lst_after',
  'n-mark-always-over=ran 0 0 0 0 | completed completed 3/3 attempt 1 {"failedCount": 0, "appliedCount": 2, "unconfirmedRecommendationIds": ["rec_barred"]} | ',
  'n-mark-for-now=ran 1 0 0 1 | queued processing 1/3 attempt 1 for 1s {"failedCount": 0, "appliedCount": 1} | lst_before priced 4.99 USD; lst_barred priced 4.99 USD; lst_after priced 4.99 USD; rec_before applied lst_before',
  'n-mark-for-now-again=ran 1 0 0 1 | queued processing 2/3 attempt 2 for 2s {"failedCount": 0, "appliedCount": 2} | rec_after applied lst_after',
  'n-mark-for-now-over=ran 1 1 1 0 | completed completed 3/3 attempt 3 {"failedCount": 0, "appliedCount": 3} | rec_barred applied lst_barred',
  'o-moving=ran 1 1 1 0 | completed completed 1/1 attempt 1 {"failedCount": 0, "appliedCount": 1} | lst_moving priced 4.99 USD; rec_moving applied lst_moving',
  'o-pair=ran 1 1 1 0 | completed completed 2/2 attempt 1 {"failedCount": 1, "appliedCount": 1, "refusedRecommendations": [{"reason": "Another recommendation for this listing is newer, so this one was not used.", "recommendationId": "rec_pair"}]} | lst_pair priced 6.00 USD; rec_pair failed: Another recommendation for this listing is newer, so this one was not used.; rec_pair-2 applied lst_pair',
  'o-pair-parked=ran 1 1 1 0 | running processing 2/3 attempt 1 parked {"failedCount": 0, "appliedCount": 2} | lst_pair priced 6.00 USD; lst_between priced 4.99 USD; rec_pair-2 applied lst_pair; rec_between applied lst_between',
  'o-pair-resumed=ran 1 1 1 0 | completed completed 3/3 attempt 1 {"failedCount": 1, "appliedCount": 2, "refusedRecommendations": [{"reason": "Another recommendation for this listing is newer, so this one was not used.", "recommendationId": "rec_pair"}]} | rec_pair failed: Another recommendation for this listing is newer, so this one was not used.',
  'o-pair-crashed=running processing 1/2 attempt 1 claimed {"failedCount": 0, "appliedCount": 1} | lst_pair priced 6.00 USD; rec_pair-2 applied lst_pair',
  'o-pair-told=ran 1 1 1 0 | completed completed 2/2 attempt 2 {"failedCount": 1, "appliedCount": 1, "refusedRecommendations": [{"reason": "Another recommendation for this listing is newer, so this one was not used.", "recommendationId": "rec_pair"}]} | rec_pair failed: Another recommendation for this listing is newer, so this one was not used.',
  'o-termless=ran 1 1 1 0 | completed completed 2/2 attempt 1 {"failedCount": 0, "appliedCount": 0, "unconfirmedRecommendationIds": ["rec_termless", "rec_termless-draft"]} | ',
  "o-reserved=ran 1 1 1 0 | processed 1 | lst_reserved priced 4.99 USD; rec_reserved applied lst_reserved",
  "p-woken=ran 2 2 2 0 | processed 2 | 3 | 8 | lst_woken priced 4.99 USD; inv_woken-draft has lst_pricing_rec_woken_draft; lst_pricing_rec_woken_draft drafted 10.00 USD x2; rec_woken applied lst_woken; rec_woken-draft applied lst_pricing_rec_woken_draft",
  'q-job-waits=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 1 {"failedCount": 1, "appliedCount": 0, "refusedRecommendations": [{"reason": "Recommendation is missing a listing target.", "recommendationId": "rec_asked"}]} | rec_asked failed: Recommendation is missing a listing target.',
  "q-job-waits-again=idle | ran 0 0 0 0 | queued queued 0/1 attempt 1 for 60s | ",
  "q-job-spent=wanted | ran 1 0 0 1 | failed queued 0/1 attempt 10 Durable job retry attempts exhausted. | ",
  "q-job-claimed=idle | ran 0 0 0 0 | running queued 0/1 attempt 1 claimed | ",
  'q-job-lapsed=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 2 {"failedCount": 1, "appliedCount": 0, "refusedRecommendations": [{"reason": "Recommendation is missing a listing target.", "recommendationId": "rec_asked"}]} | rec_asked failed: Recommendation is missing a listing target.',
  'q-job-parked=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 1 {"failedCount": 1, "appliedCount": 0, "refusedRecommendations": [{"reason": "Recommendation is missing a listing target.", "recommendationId": "rec_asked"}]} | rec_asked failed: Recommendation is missing a listing target.',
  'q-job-parked-last=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 10 {"failedCount": 1, "appliedCount": 0, "refusedRecommendations": [{"reason": "Recommendation is missing a listing target.", "recommendationId": "rec_asked"}]} | rec_asked failed: Recommendation is missing a listing target.',
  "q-job-parked-beside=idle | ran 0 0 0 0 | running queued 0/1 attempt 1 parked | ",
  'q-unit-waits=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 0 {"dismissedCount": 1} | rec_asked dismissed',
  'q-unit-handed-back=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 0 {"dismissedCount": 1} | rec_asked dismissed',
  "q-unit-waits-again=wanted | ran 0 0 0 0 | running queued 0/1 attempt 0 claimed | ",
  "q-unit-claimed=idle | ran 0 0 0 0 | running queued 0/1 attempt 0 claimed | ",
  'q-unit-lapsed=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 0 {"dismissedCount": 1} | rec_asked dismissed',
  'q-unit-parked=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 0 {"dismissedCount": 1} | rec_asked dismissed',
  "q-unit-parked-beside=idle | ran 0 0 0 0 | running queued 0/1 attempt 0 claimed | ",
];

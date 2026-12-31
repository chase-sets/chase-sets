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
import { module as inventoryModule } from "@chase-sets/inventory";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { listingCommandInput } from "@chase-sets/marketplace/server";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "@chase-sets/pricing";
import type { EventId } from "@chase-sets/primitives/typed-ids";
import { NATIVE_JOBS } from "../src/native-jobs";

const name = "pricing_bulk_reprice_jobs_runner_parity";
const lane = "job:pricing.bulk-reprice-jobs.lane-1";
/** Both runtimes claim jobs as this worker, unless a case says otherwise. */
const WORKER = "bulk-reprice-worker";
/** What the worker asks before it takes the host for the lane. */
const QUESTION = NATIVE_JOBS[lane].pendingSql;
const channels = ["platform_event_store_commits", "durable_job_events"] as const;
/** Every context an upload reads or writes and the worker's leases, each with the native lane's login. */
const contexts = ["pricing", "marketplace", "commercial-terms", "inventory", "control"] as const;
type Context = (typeof contexts)[number];
const logins: Readonly<Record<Context, Readonly<{ role: string; schema: string; input: string }>>> = {
  pricing: { role: "bulk_reprice_target_writer", schema: "bulk_reprice_native", input: "target" },
  marketplace: { role: "bulk_reprice_listing_writer", schema: "bulk_reprice_marketplace", input: "marketplace" },
  "commercial-terms": { role: "bulk_reprice_terms_reader", schema: "bulk_reprice_terms", input: "terms" },
  inventory: { role: "bulk_reprice_stock_reader", schema: "bulk_reprice_inventory", input: "inventory" },
  control: { role: "bulk_reprice_lease_writer", schema: "bulk_reprice_control", input: "control" },
};
const incumbentSchema = (context: Context) => "incumbent_" + context.replace("-", "_");

/** One runtime's own copy of everything. */
type Side = Readonly<Record<Context, PgTransactionalPool>>;
type Data = Record<string, unknown>;
type Fact = readonly [string, Data];

function configuration() {
  const url = process.env.PRICING_BULK_REPRICE_JOBS_RUNNER_URL,
    marker = process.env.PRICING_BULK_REPRICE_JOBS_RUNNER_MARKER,
    binary = process.env.PRICING_BULK_REPRICE_JOBS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_BULK_REPRICE_JOBS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_bulk_reprice_jobs_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_bulk_reprice_jobs_runner_parity$/u.test(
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
    throw new Error("invalid pricing bulk reprice jobs runner fixture");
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
            "pricing-bulk-reprice-jobs-runner-parity:" + marker,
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
    await bootstrapContextDatabase(inventoryModule, own.inventory);
    await own.control.query(platformControlPlaneSchemaSql);
  }
  // What an upload needs, and no more.
  await native.pricing
    .query(`GRANT SELECT ON pricing_market_listing_inputs,pricing_bulk_reprice_job_inputs,platform_policy_documents TO bulk_reprice_target_writer;
        GRANT SELECT,UPDATE ON pricing_bulk_reprice_jobs TO bulk_reprice_target_writer;
        GRANT SELECT,INSERT ON pricing_bulk_reprice_job_events TO bulk_reprice_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_bulk_reprice_rows TO bulk_reprice_target_writer`);
  await native.marketplace
    .query(`GRANT SELECT ON platform_policy_documents,event_configuration_store_identity TO bulk_reprice_listing_writer;
        GRANT SELECT,INSERT ON event_store_events TO bulk_reprice_listing_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO bulk_reprice_listing_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO bulk_reprice_listing_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO bulk_reprice_listing_writer`);
  await native["commercial-terms"].query(
    "GRANT SELECT ON commercial_terms_account_pages,platform_policy_documents TO bulk_reprice_terms_reader",
  );
  await native.inventory.query(
    "GRANT SELECT ON inventory_import_account_sku_mappings,inventory_items TO bulk_reprice_stock_reader",
  );
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO bulk_reprice_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO bulk_reprice_lease_writer`);
  return { native, inc, passwords };
}

const pricingOf = (side: Side) =>
  pricingModule.createServices(createProjectionAwarePool(side.pricing), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
const marketplaceOf = (side: Side) =>
  marketplaceModule.createServices(createProjectionAwarePool(side.marketplace), {
    commercialTermsResolver: createCommercialTermsHostResolver(
      createProjectionAwarePool(side["commercial-terms"]),
      true,
      () => undefined,
    )!,
    inventoryItemGradedCardAuthority: {
      resolve: async () => {
        throw new Error("no price asks for a graded card");
      },
    },
  });

/** The worker's own runner of a lane over one runtime's databases, whose services have read nothing yet. */
function incumbent(side: Side, workerId: string, of: string) {
  const inventory = inventoryModule.createServices(createProjectionAwarePool(side.inventory), {});
  const runners = pricingModule.workerJobFactories.createBulkRepriceIngestionJobRunners({
    services: { pricing: pricingOf(side), marketplace: marketplaceOf(side), inventory },
    config: {
      workerId,
      leaseTtlMs: 30_000,
      pricingBulkRepriceJobLaneCount: 2,
      pricingBulkRepriceJobWorkflowMaxActiveClaims: 1,
      pricingBulkRepriceJobMaxActiveClaimsPerJob: 1,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  const found = runners.filter((runner) => runner.name === of);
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
        updated_at>=completed_at AS moved_last FROM pricing_bulk_reprice_jobs j ORDER BY j.created_at,job_id`,
  );
const outcomes = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,row_number,seller_sku,listing_id,requested_price_amount::text AS requested,resolved_listing_id,
        previous_price_amount::text AS previous,outcome,error_message FROM pricing_bulk_reprice_rows ORDER BY job_id,row_number`,
  );
type Snapshot = Data & { progress: { phase: string } };
// What a job's readers were told. How often they hear how far a job has come is each runtime's own, but for the
// first time.
async function told(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT e.job_id,e.event_name,e.snapshot-'updatedAt'-'startedAt'-'completedAt' AS snapshot,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once
        FROM pricing_bulk_reprice_job_events e JOIN pricing_bulk_reprice_jobs j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
  const heard = new Set<unknown>();
  return rows.filter((row) => {
    if ((row.snapshot as Snapshot).progress.phase !== "processing") return true;
    const first = !heard.has(row.job_id);
    heard.add(row.job_id);
    return first;
  });
}
const PRICED = "marketplace.listing.price-updated";
const BATCH = "marketplace.listing-batch.recorded";
/** What each batch says of its listings in the end, in however many facts. */
async function batches(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT stream_id,entry->>'targetId' AS target,entry::text AS entry FROM event_store_events e,
        jsonb_array_elements(payload->'entries') WITH ORDINALITY AS said(entry,at)
        WHERE event_type=$1 ORDER BY stream_id COLLATE "C",stream_version,at`,
    [BATCH],
  );
  return Object.fromEntries(
    rows.map(({ stream_id, target, entry }) => [`${String(stream_id)} ${String(target)}`, entry]),
  );
}

// The row count of every table: a lane that wrote anywhere else would show. The incumbent also keeps aggregate
// snapshots, a cache the port does not write.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r'
        AND c.relname NOT IN ('pricing_bulk_reprice_job_events','event_store_aggregate_snapshots') ORDER BY 1`,
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}

type ProbeInput = { interval?: number; owner?: string; twice?: boolean };
type Pass = Readonly<{
  receipt: () => Promise<string>;
  /** Tells it that its worker is stopping. */
  stop: () => void;
  /** Lets one that runs `twice` make its second pass. */
  again: () => void;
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
  const dir = await mkdtemp(join(tmpdir(), "pricing-bulk-reprice-runner-"));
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
            if (!(await done)) throw new Error("pricing bulk reprice jobs runner exited without receipt");
            const receipt: unknown = JSON.parse(result);
            if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
            return receipt;
          },
          stop: () => void proc.stdin.write("stop\n"),
          again: () => void proc.stdin.write("again\n"),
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
  "gives listings the prices of an upload natively with the incumbent's outcomes, facts, progress, refusals, wakes and handback",
  async () => {
    if (!config) throw new Error("missing pricing bulk reprice jobs fixture");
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
      const by = (accountId: string) =>
        ({
          tenantId: "tnt_bulk_reprice_fixture",
          audit: { performedByUserId: "usr_asker", forAccountId: accountId },
        }) as EventStoreContext;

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
        const context = {
          tenantId: "tnt_other",
          audit: { performedByUserId: "usr_other", forAccountId: "acc_other" },
        } as EventStoreContext;
        for (const side of sides)
          await createPostgresEventStore({ pool: side[where] }).appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events,
          });
      };

      // What Marketplace has of the Catalog and of the evidence it asks for, what selling costs, and how an upload
      // is worked through.
      await insert("marketplace", "marketplace_catalog_items", {
        catalog_item_id: "cat_card",
        language_code: "en",
        title: "Card",
        subtitle: "",
        blueprint_id: "bpt_1",
        category_ids: "[]",
        status: "published",
        product_measure_snapshots: JSON.stringify([
          {
            catalogItemId: "cat_card",
            productId: "cat_card::",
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
      await insert("marketplace", "marketplace_supply_locations", {
        storage_location_id: "loc_1",
        account_id: SELLER,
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
      const since = "2026-01-02T00:00:00Z";
      const document = (where: Context, id: string, key: string, value: unknown) =>
        insert(where, "platform_policy_documents", {
          document_id: id,
          policy_key: where + "." + key,
          context_name: where,
          schema_summary: "fixture",
          status: "active",
          value: JSON.stringify(value),
          effective_from: since,
          created_at: since,
          updated_at: since,
        });
      const evidence = {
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
      };
      await document("marketplace", "pol_now", "listing-evidence", evidence);
      await insert("marketplace", "platform_policy_document_history", {
        event_id: "pol_now_1",
        document_id: "pol_now",
        policy_key: "marketplace.listing-evidence",
        event_type: "written",
        actor_user_id: "usr_operator",
        status: "active",
        value: JSON.stringify(evidence),
        effective_from: since,
        recorded_at: since,
      });
      for (const id of [SELLER, "acc_second"])
        await insert("commercial-terms", "commercial_terms_account_pages", {
          account_id: id,
          name: "Shop",
          display_name: "Shop",
          account_type: "business",
          status: "active",
          updated_at: at,
        });
      await document("commercial-terms", "cts_now", "marketplace-sales-fee-schedule", {
        label: "Standard",
        marketplaceSalesFeePercentageBps: 950,
        marketplaceSalesFeeFixedAmount: "0.30",
        marketplaceSalesFeeCapAmount: "50.00",
        shippingAllowancePercentageBps: 400,
      });
      await document("pricing", "pol_uploads", "bulk-reprice-ingestion", {
        enabled: true,
        chunkSize: 200,
        yieldIntervalMs: 0,
        maxActiveJobsPerAccount: 1,
        maxRowsPerUpload: 1_000,
        createJobRateLimitMax: 1_000,
        createJobRateLimitWindowMs: 60_000,
      });
      await document("marketplace", "pol_prices", "listing-bulk-price-update", { chunkSize: 50, yieldIntervalMs: 0 });
      const dial = (where: "pricing" | "marketplace", chunkSize: number) =>
        both(
          where,
          "UPDATE platform_policy_documents SET value=jsonb_set(value,'{chunkSize}',$1::text::jsonb) WHERE document_id=ANY('{pol_uploads,pol_prices}')",
          [String(chunkSize)],
        );
      /** How many rows make a wave, and how many prices a transaction. */
      const sized = async (wave = 200, prices = 50) => {
        await dial("pricing", wave);
        await dial("marketplace", prices);
      };

      // Every listing is the one the incumbent creates here, at terms resolved long ago.
      await inc.marketplace.query(
        `INSERT INTO marketplace_supply_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
            VALUES ('inv_model',$1,'cat_card','cat_card::','loc_1',4)`,
        [SELLER],
      );
      await marketplaceOf(inc).listings.createListing(
        listingCommandInput("listing.create", {
          accountId: SELLER as never,
          inventoryItemId: "inv_model",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 2,
          listingIdOverride: "lst_model" as never,
          idempotencyKey: "fixture_listing_model_0001",
        }),
        by(SELLER),
      );
      const [created] = await all(
        inc.marketplace,
        "SELECT payload::text AS payload FROM event_store_events WHERE event_type='marketplace.listing.created'",
      );
      const model = JSON.parse(
        String(created!.payload).replaceAll(/\d{4}-\d\d-\d\dT[0-9:.]+Z/gu, "2026-12-01T09:00:00.000Z"),
      ) as Data;
      type Listing = Readonly<{
        seller?: string;
        /** What it says in Marketplace beside the model. One that is null was never created there. */
        created?: Data | null;
        then?: readonly Fact[];
        /** What Pricing has of it beside that. */
        input?: Data;
      }>;
      const active = ["marketplace.listing.published", {}] as const;
      const listed = async (key: string, { seller = SELLER, created = {}, then = [active], input }: Listing = {}) => {
        const [id, item] = ["lst_" + key, "inv_" + key];
        const own = { listingId: id, inventoryItemId: item, accountId: seller };
        if (created)
          await wrote("marketplace", "marketplace.listing-" + id, [
            ["marketplace.listing.created", { ...model, ...own, ...created }],
            ...then,
          ]);
        await insert("pricing", "pricing_market_listing_inputs", {
          listing_id: id,
          seller_account_id: seller,
          inventory_item_id: item,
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
      };
      await insert("inventory", "inventory_storage_locations", {
        storage_location_id: "loc_1",
        account_id: SELLER,
        name: "Shelf",
        ship_from_code: "US-IL",
      });
      /** A SKU of the seller's and the products it is mapped to. */
      const mapped = async (sku: string, products: readonly (readonly [item: string, options: unknown])[]) => {
        for (const [i, [item, options]] of products.entries())
          await insert("inventory", "inventory_import_account_sku_mappings", {
            mapping_id: `map_${sku}_${i}`,
            account_id: SELLER,
            seller_sku: sku,
            normalized_seller_sku: sku.toLowerCase(),
            catalog_item_id: item,
            selected_options: JSON.stringify(options),
            created_at: at,
            updated_at: at,
          });
      };
      const stocked = (id: string, item: string, options: unknown = [], account = SELLER) =>
        insert("inventory", "inventory_items", {
          item_id: id,
          account_id: account,
          catalog_catalog_item_id: item,
          product_id: item + "::",
          selected_options: JSON.stringify(options),
          storage_location_id: "loc_1",
          total_quantity: 1,
        });
      const gone = async () => {
        await both(
          "pricing",
          "TRUNCATE pricing_market_listing_inputs,pricing_bulk_reprice_jobs,pricing_bulk_reprice_job_events,pricing_bulk_reprice_job_inputs,pricing_bulk_reprice_rows",
        );
        await both(
          "marketplace",
          "TRUNCATE marketplace_supply_items,event_owner_stream_invalidations,event_store_aggregate_snapshots,event_store_streams CASCADE",
        );
        await both("inventory", "TRUNCATE inventory_import_account_sku_mappings,inventory_items CASCADE");
      };
      await gone();

      type Upload = readonly Readonly<{ sellerSku?: string; listingId?: string; newPriceAmount?: string }>[];
      /** The same upload, sent through the incumbent, in both runtimes. */
      const ask = async (upload: string | Upload, accountId = SELLER) => {
        const { jobId } = await pricingOf(inc).bulkRepriceIngestion.enqueueJob(
          { accountId, ...(typeof upload === "string" ? { csvText: upload } : { rows: upload }) },
          by(accountId),
        );
        const [ours, theirs] = [logins.pricing.schema, incumbentSchema("pricing")];
        const own = `(SELECT payload->>'inputId' FROM ${theirs}.pricing_bulk_reprice_jobs WHERE job_id=$1)`;
        for (const [table, which] of [
          ["pricing_bulk_reprice_jobs", "job_id=$1"],
          ["pricing_bulk_reprice_job_events", "job_id=$1"],
          ["pricing_bulk_reprice_job_inputs", "input_id=" + own],
        ] as const)
          await pools.control.query(`INSERT INTO ${ours}.${table} SELECT * FROM ${theirs}.${table} WHERE ${which}`, [
            jobId,
          ]);
        return jobId;
      };
      const each = (keys: readonly string[], newPriceAmount = "12.00"): Upload =>
        keys.map((key) => ({ listingId: "lst_" + key, newPriceAmount }));
      /** An upload for listings of its own. */
      const upload = async (keys: readonly string[], listing: Listing = {}) => {
        for (const key of keys) await listed(key, listing);
        return ask(each(keys), listing.seller);
      };

      type Turn = Readonly<{ worker?: string; signal?: AbortSignal; of?: string }>;
      // The incumbent runs until its lane is idle, as the worker keeps it running.
      const ts = async (side: Side = inc, { worker = WORKER, signal, of = lane }: Turn = {}) => {
        const runner = incumbent(side, worker, of);
        for (let processed = 0; ; ) {
          const turn = await tryRunWithRenewedLease(
            createPostgresWorkerLeasePort(side.control),
            { leaseName: "job:" + of, ownerId: worker, ttlMs: 30_000, renewIntervalMs: 1_500, signal },
            (context) => runner.runOnce(context),
          );
          if (!turn.acquired) return "contended";
          if (turn.result.processed === 0) return `processed ${processed}`;
          processed += turn.result.processed;
        }
      };
      /** Where a job stands, how long it waits if it does, and what its asker reads. */
      const state = async (job: string, side: Side = native) => {
        const rows = await all(
          side.pricing,
          `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),'attempt '||attempt_count,
              CASE WHEN status='running' THEN CASE WHEN claim_owner_id LIKE 'parked:%' THEN 'parked' ELSE 'claimed' END END,
              CASE WHEN status='queued' THEN 'for '||extract(epoch FROM next_eligible_at-updated_at)::int||'s' END,error_message,
              '('||concat_ws(' ',result->>'applied',result->>'unchanged',result->>'failed',result->>'unconfirmed','of',result->>'total')||')',
              'reached '||(progress->'reached'->>'row'),'given back '||(progress->>'returnedAttempts')) AS line FROM pricing_bulk_reprice_jobs WHERE job_id=$1`,
          [job],
        );
        return String(rows[0]?.line);
      };
      /** What a job's rows say. */
      const said = async (job: string, side: Side = native) => {
        const rows = await all(
          side.pricing,
          `SELECT row_number||' '||outcome||coalesce(' '||resolved_listing_id,'')||coalesce(': '||error_message,'') AS line
            FROM pricing_bulk_reprice_rows WHERE job_id=$1 ORDER BY row_number`,
          [job],
        );
        return rows.map(({ line }) => String(line)).join("; ");
      };

      // What a runtime stored in Marketplace since this was last asked.
      const seen = new Map<Side, number>();
      const news = async (side: Side = native) => {
        const rows = await all(
          side.marketplace,
          `SELECT global_position::int AS at,stream_id,event_type,payload FROM event_store_events
              WHERE performed_by_user_id<>'usr_other' AND global_position>$1 ORDER BY global_position`,
          [seen.get(side) ?? 0],
        );
        seen.set(side, Math.max(seen.get(side) ?? 0, ...rows.map((row) => Number(row.at))));
        const lines = rows.map(({ stream_id, event_type, payload }) => {
          const data = payload as Data;
          if (event_type === PRICED)
            return `${String(stream_id).replace("marketplace.listing-", "")} ${String(data.priceAmount)} ${String(data.priceCurrencyCode)}`;
          expect(event_type).toBe(BATCH);
          const counts = new Map<string, number>();
          for (const { outcome } of data.entries as { outcome: string }[])
            counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
          return `[${[...counts].map(([outcome, count]) => `${count} ${outcome}`).join(", ")}]`;
        });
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
      /** The streams of listings, without those of batches. */
      const listings = (rows: readonly Data[]) => rows.filter((row) => !/listing-batch/u.test(String(row.stream_id)));
      /** Jobs without the attempts they took and the worker that ended them. */
      const steady = (rows: readonly Data[]) =>
        rows.map(({ waits: _, attempt_count: __, claim_owner_id: ___, ...row }) => row);
      /**
       * Equal. The `outcome` is so but for the attempts a job took and what its readers heard, and for how many
       * transactions gave the prices, each with a fact of its batch.
       */
      const parity = async (what: "all" | "outcome" = "all") => {
        expect(await batches(native.marketplace)).toEqual(await batches(inc.marketplace));
        expect(await predicates(native.marketplace)).toEqual(await predicates(inc.marketplace));
        expect(await outcomes(native.pricing)).toEqual(await outcomes(inc.pricing));
        expect(await all(native.control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (what === "outcome") {
          expect(listings(none(await facts(native.marketplace)))).toEqual(listings(await facts(inc.marketplace)));
          expect(listings(none(await heads(native.marketplace)))).toEqual(listings(await heads(inc.marketplace)));
          expect(steady(none(await jobs(native.pricing)))).toEqual(steady(await jobs(inc.pricing)));
          return;
        }
        expect(none(await facts(native.marketplace))).toEqual(await facts(inc.marketplace));
        expect(none(await heads(native.marketplace))).toEqual(await heads(inc.marketplace));
        for (const where of ["marketplace", "pricing", "commercial-terms", "inventory"] as const)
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
      /** Each fact of a price, or each result of a row that is stored, does this first. */
      const hinder = (table: "event_store_events" | "pricing_bulk_reprice_rows", how: string, db: PgQueryable) =>
        db.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
            CREATE TRIGGER hinder BEFORE INSERT ON ${table} FOR EACH ROW ${
              table === "event_store_events" ? `WHEN (NEW.event_type='${PRICED}')` : "WHEN (NEW.outcome<>'unconfirmed')"
            } EXECUTE FUNCTION hinder()`);
      const slow = (seconds: number, side: Side = native) =>
        hinder("event_store_events", `PERFORM pg_sleep(${seconds})`, side.marketplace);
      const unhinder = (db: PgQueryable) => db.query("DROP FUNCTION hinder() CASCADE");
      /** A runtime's jobs wait no longer, and nobody holds them. */
      const lapse = (side: Side = native) =>
        side.pricing.query(
          "UPDATE pricing_bulk_reprice_jobs SET next_eligible_at=now()-interval '1 second',claimed_until=claimed_until-interval '1 day' WHERE status IN ('queued','running')",
        );
      const rows = async (count: number, db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
        until(`${count} of what it stores`, async () => (await all(db, sql, values)).length >= count);
      const prices = (count: number, side: Side = native) =>
        rows(count, side.marketplace, "SELECT 1 FROM event_store_events WHERE event_type=$1", [PRICED]);
      const stored = (count: number, side: Side = native) =>
        rows(count, side.pricing, "SELECT 1 FROM pricing_bulk_reprice_rows WHERE outcome<>'unconfirmed'");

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
        const agree = async (tag: string, what?: "all" | "outcome") => {
          note(tag, await probe(), await ts(), await news());
          await parity(what);
        };

        // Every row says what became of it, whether Marketplace gave the price, refused it or was not asked.
        await listed("active");
        await listed("draft", { then: [], input: { status: "draft" } });
        await listed("same", { input: { price_amount: "11.00" } });
        await listed("gone", { then: [active, ["marketplace.listing.withdrawn", {}]] });
        await listed("nowhere", { created: null });
        await listed("taken", { created: { accountId: "acc_other" } });
        await listed("others", { seller: "acc_other" });
        await listed("cheap");
        await listed("uncovered", { created: { quantityCap: 3 } });
        await listed("euro", { created: { priceCurrencyCode: "EUR" }, input: { price_currency_code: "EUR" } });
        await listed("coin", { input: { price_currency_code: "US" } });
        await listed("paused", { then: [active, ["marketplace.listing.paused", { reason: "seller" }]] });
        await listed("shown-paused", { input: { status: "paused" } });
        await listed("priceless", { input: { price_currency_code: null } });
        await listed("un named");
        await listed("by-sku");
        await listed("by-option");
        await mapped("Card-1", [["cat_card", []]]);
        await mapped("card-1-foil", [["cat_card", [{ dimensionId: "dim_1", optionId: "opt_1" }]]]);
        await mapped("twice", [
          ["cat_card", []],
          ["cat_other", []],
        ]);
        await mapped("unstocked", [["cat_nothing", []]]);
        await mapped("theirs", [["cat_theirs", []]]);
        await mapped("unlisted", [["cat_other", []]]);
        await stocked("inv_by-sku", "cat_card");
        await stocked("inv_by-option", "cat_card", [{ optionId: "opt_1", dimensionId: "dim_1" }]);
        await stocked("inv_other", "cat_other");
        await stocked("inv_theirs", "cat_theirs", [], "acc_other");
        const every = await ask(
          [
            "sellerSku,listingId,newPrice",
            ",lst_active,12",
            ",lst_draft,12.5",
            ",lst_same,10.00",
            ",lst_gone,12.00",
            ",lst_nowhere,12.00",
            ",lst_taken,12.00",
            ",lst_others,12.00",
            ",lst_unknown,12.00",
            ",lst_cheap,0.10",
            ",lst_uncovered,12.00",
            ",lst_euro,12.00",
            ",lst_coin,12.00",
            ",lst_paused,12.00",
            ",lst_shown-paused,12.00",
            ",lst_priceless,12.00",
            "CARD-1,,012.00",
            " card-1-FOIL ,,12.00",
            "twice,,12.00",
            "unstocked,,12.00",
            "theirs,,12.00",
            "unlisted,,12.00",
            "unknown,,12.00",
            ",lst_active,13.00",
            "card-1,,13.00",
            "unknown,lst_by-sku,14.00",
            ",,12.00",
            ",lst_active,",
            ",lst_active,1.234",
            "card-1,lst_active,0",
            ",lst_active,99999999999.00",
            '"quo""ted",,-1',
            ",lst_un named,12.00",
          ].join("\n"),
        );
        await agree("a-every");
        note("a-every-rows", await said(every));
        await gone();
        await listed("one");
        const inputless = await ask(each(["one"]));
        await both("pricing", "TRUNCATE pricing_bulk_reprice_job_inputs");
        await agree("a-inputless");
        note("a-inputless-job", await state(inputless), await state(inputless, inc));
        await gone();
        console.info("a: every row");

        // A wave is a batch of its own, and a listing gets one price of each.
        await sized(3);
        for (const key of ["one", "two", "three", "four"]) await listed(key);
        const waves = await ask([
          ...each(["one", "two", "one"]),
          ...each(["one", "unknown", "three"], "13.00"),
          ...each(["four"]),
        ]);
        await agree("b-waves");
        note("b-waves-rows", await state(waves), await said(waves));
        await gone();
        await sized();
        const many = await upload(Array.from({ length: 60 }, (_, i) => "of-" + String(i).padStart(2, "0")));
        note("b-many", await probe(), await ts(), await state(many));
        const recorded = async (side: Side) => (await news(side)).split("; ").filter((line) => line.startsWith("["));
        await news(inc);
        note("b-many-facts", ...(await recorded(native)));
        await parity("outcome");
        await gone();
        await listed("again");
        await ask(each(["again"]));
        await agree("b-first");
        await ask(each(["again"]));
        await agree("b-again");
        await gone();
        console.info("b: waves and batches");

        // One that outlasts its slice goes on in the lane's next pass, whoever makes it, on the attempt it was
        // claimed with and from the row it reached. The incumbent leaves it be.
        await sized(200, 1);
        const five = ["one", "two", "three", "four", "five"];
        const several = async () => {
          for (const key of five) await listed(key);
          return ask([...each(five), ...each(["one"], "13.00")]);
        };
        const long = await several();
        await slow(2.1);
        note("c-parked", await probe(), await state(long), await ts(native), await said(long), await news());
        note("c-resumed", await probe({ owner: "another-worker" }), await state(long), await said(long), await news());
        await unhinder(native.marketplace);
        note("c-incumbent", await ts());
        await parity("outcome");
        await gone();
        console.info("c: an upload of several passes");

        // A worker told to stop gives the job back with its attempt refunded, and the next goes on from there.
        await slow(0.5);
        const halted = await several();
        const stopping = start();
        await until("a price under way", asleep);
        stopping.stop();
        note("d-stopped", await stopping.receipt(), await state(halted), await said(halted), await news());
        await lapse();
        note("d-finished", await probe(), await ts(), await state(halted), await said(halted), await news());
        await parity("outcome");
        await gone();
        console.info("d: a worker that stops");

        // A worker that dies keeps its lease and its claim until they expire. No price it gave is given again,
        // whether it had stored what became of the row or not, and whoever goes on finds it.
        const revive = async () => {
          await until(
            "the end of its sessions",
            async () => !(await busy("usename LIKE 'bulk!_reprice!_%' ESCAPE '!'")),
          );
          await native.control.query("UPDATE platform_control_leases SET expires_at=now()");
          await lapse();
        };
        const orphan = await several();
        const dying = start();
        await stored(1);
        await until("the next price under way", asleep);
        await dying.crash();
        await revive();
        note("e-crashed", await state(orphan), await said(orphan), await news());
        await unhinder(native.marketplace);
        note("e-found", await probe(), await ts(), await state(orphan), await said(orphan), await news());
        await parity("outcome");
        await gone();
        /** One that dies after Marketplace gave the prices of a wave, before that was stored. */
        const unheard = async (tag: string) => {
          const job = await several();
          await hinder("pricing_bulk_reprice_rows", "PERFORM pg_sleep(0.5)", native.pricing);
          const dying = start();
          await prices(5);
          await until("a row being stored", asleep);
          await dying.crash();
          await revive();
          await unhinder(native.pricing);
          note(tag, await state(job), await said(job), await news());
          return job;
        };
        await sized();
        const lost = await unheard("e-answer-lost");
        note("e-answer-found", await probe(), await ts(), await state(lost), await said(lost), await news());
        await parity("outcome");
        await gone();
        const left = await unheard("e-answer-left");
        note("e-answer-found-by-incumbent", await ts(native), await ts(), await state(left), await news());
        await parity("outcome");
        await gone();
        // Where nobody stored the answer, a later attempt asks for the same listing again, whatever its row stands for
        // by then. What it cannot ask for again stays unconfirmed.
        /** An attempt before this one sent a row's price to a listing. */
        const sent = (job: string, number: number, listing: string) =>
          insert("pricing", "pricing_bulk_reprice_rows", {
            job_id: job,
            row_number: number,
            resolved_listing_id: listing,
            previous_price_amount: "9.00",
            requested_price_amount: "12.00",
            outcome: "unconfirmed",
            error_message: "We couldn't confirm this price. Check the listing before you upload it again.",
            updated_at: at,
          });
        const LATER = "UPDATE pricing_bulk_reprice_jobs SET attempt_count=1,started_at=created_at";
        for (const key of ["one", "two", "three"]) await listed(key);
        await listed("bare", { input: { price_currency_code: null } });
        await listed("still", {
          then: [active, ["marketplace.listing.paused", { reason: "seller" }]],
          input: { status: "paused" },
        });
        await mapped("moved", [["cat_card", []]]);
        await stocked("inv_three", "cat_card");
        const again = await ask([
          ...each(["one"]),
          { sellerSku: "moved", newPriceAmount: "12.00" },
          ...each(["vanished", "bare", "still"]),
          ...each(["one", "two"], "13.00"),
          { sellerSku: "moved", newPriceAmount: "14.00" },
        ]);
        for (const [number, listing] of [
          [1, "lst_one"],
          [2, "lst_two"],
          [3, "lst_vanished"],
          [4, "lst_bare"],
          [5, "lst_still"],
          [7, "lst_two"],
        ] as const)
          await sent(again, number, listing);
        await both("pricing", LATER);
        await agree("e-again", "outcome");
        note("e-again-job", await state(again), await said(again));
        await gone();
        // A listing that changed its currency since cannot be asked for the same price.
        await listed("one");
        const changed = await ask(each(["one"]));
        await agree("e-given");
        await both("pricing", "UPDATE pricing_market_listing_inputs SET price_currency_code='EUR'");
        await both("pricing", "UPDATE pricing_bulk_reprice_rows SET outcome='unconfirmed'");
        await both(
          "pricing",
          LATER + ",status='queued',completed_at=NULL,result=NULL,next_eligible_at=now()-interval '1 second'",
        );
        await agree("e-changed", "outcome");
        note("e-changed-job", await state(changed), await said(changed));
        await gone();
        console.info("e: a worker that died");

        // Another worker takes the claim, and then the lease, while a price is under way. The lane stores nothing
        // more of the job, and whoever goes on finds that price.
        await sized(200, 1);
        await slow(0.5);
        const stolen = await several();
        const robbed = start();
        await until("a price under way", asleep);
        await native.pricing.query(
          "UPDATE pricing_bulk_reprice_jobs SET claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [stolen],
        );
        note("f-robbed", await robbed.receipt(), await state(stolen), await said(stolen), await news());
        await lapse();
        note("f-robbed-over", await probe(), await ts(), await state(stolen), await said(stolen), await news());
        await parity("outcome");
        await gone();
        const outlived = await several();
        const deposed = start();
        await until("a price under way", asleep);
        await native.control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
        await native.control.query(
          "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
        );
        note("f-deposed", await deposed.receipt(), await state(outlived), await said(outlived), await news());
        await native.control.query("DELETE FROM platform_control_leases");
        await lapse();
        note("f-deposed-over", await probe(), await ts(), await state(outlived), await said(outlived), await news());
        await parity("outcome");
        await gone();
        console.info("f: a claim and a lease taken over");

        // A lane beside this one, which only the incumbent has, takes another seller's upload meanwhile. A second
        // worker with this lane waits its turn.
        const mine = await upload(["one", "two"]);
        const beside = await upload(["three", "four"], { seller: "acc_second" });
        const first = start();
        await until("a price under way", asleep);
        const [second, other] = await Promise.all([
          probe({ owner: "another-worker" }),
          ts(native, { worker: "another-worker", of: lane.replace("lane-1", "lane-2") }),
        ]);
        note("g-lanes", await first.receipt(), second, other, await state(mine), await state(beside), await ts());
        note("g-lanes-prices", (await news()).split("; ").sort().join("; "));
        await parity("outcome");
        await gone();
        console.info("g: two lanes at once");

        // Both workers know the lane during a handover. Each goes on with an upload the other began.
        await sized(1, 1);
        const handed = await several();
        const stop = new AbortController();
        const partial = ts(native, { signal: stop.signal });
        await stored(1);
        await until("the next price under way", asleep);
        stop.abort();
        const gave = await partial.catch((error: unknown) => `threw ${error instanceof Error ? error.name : "?"}`);
        await quiet();
        note("h-incumbent-stopped", gave, await state(handed), await said(handed), await news());
        await lapse();
        note("h-native-finished", await probe(), await ts(), await state(handed), await said(handed), await news());
        await parity("outcome");
        await unhinder(native.marketplace);
        await gone();
        const returned = await several();
        await slow(2.1);
        note("h-native-parked", await probe(), await state(returned), await said(returned), await news());
        await unhinder(native.marketplace);
        await lapse();
        note("h-handed-back", await ts(native), await ts(), await state(returned), await said(returned), await news());
        await parity("outcome");
        await gone();
        console.info("h: handover and handback");

        // Its seller cancels while a price is under way. That one is given and stored, and none after it.
        let cancelled = await several();
        const cancelling = async (side: Side, turn: () => Promise<string>) => {
          await slow(0.5, side);
          const running = turn();
          await stored(1, side);
          await until("the next price under way", asleep);
          await pricingOf(side).bulkRepriceIngestion.cancelJob(cancelled, SELLER);
          const receipt = await running;
          await unhinder(side.marketplace);
          return [receipt, await state(cancelled, side), await said(cancelled, side), await news(side)];
        };
        note("i-cancelled", ...(await cancelling(native, probe)));
        await news(inc);
        note("i-cancelled-incumbent", ...(await cancelling(inc, ts)));
        await parity("outcome");
        await gone();
        const early = await several();
        for (const side of sides) await pricingOf(side).bulkRepriceIngestion.cancelJob(early, SELLER);
        await agree("i-cancelled-early", "outcome");
        note("i-cancelled-early-job", await state(early), await said(early));
        await gone();
        // Nobody knows what a worker before this one asked for.
        cancelled = await several();
        await both("pricing", "UPDATE pricing_bulk_reprice_jobs SET attempt_count=1,started_at=created_at");
        note("i-cancelled-later", ...(await cancelling(native, probe)));
        await news(inc);
        note("i-cancelled-later-incumbent", ...(await cancelling(inc, ts)));
        await parity("outcome");
        await gone();
        // While it is parked, its worker finds that out in its next pass.
        const parked = await several();
        await slow(2.1);
        const pausing = start({ twice: true });
        await until("a job that is parked", async () => (await state(parked)).includes(" parked "));
        await pricingOf(native).bulkRepriceIngestion.cancelJob(parked, SELLER);
        note("i-cancelled-parked", await state(parked), await said(parked));
        pausing.again();
        note("i-cancelled-parked-over", await pausing.receipt(), await state(parked), await said(parked), await news());
        await unhinder(native.marketplace);
        await gone();
        console.info("i: an upload its seller cancels");

        // What the database refuses for now is asked again later. A price it always refuses stays unknown, which the
        // seller is told, and where it cannot store what became of a row that is all the row says. No price is asked for
        // before it is stored what to: where that is always refused the native lane ends the job, and the incumbent
        // keeps it until its claim ends.
        await sized();
        for (const what of ["price", "row", "sending"] as const)
          for (const [when, code] of [
            ["always", "P0001"],
            ["for-now", "55P03"],
          ] as const) {
            const where = what === "price" ? "marketplace" : "pricing";
            const refusing = async (db: PgQueryable) => {
              const refuse = (barred: string) =>
                `IF ${barred} THEN RAISE EXCEPTION 'Refused here.' USING ERRCODE='${code}'; END IF`;
              if (what === "price")
                await hinder("event_store_events", refuse("NEW.stream_id='marketplace.listing-lst_barred'"), db);
              else await hinder("pricing_bulk_reprice_rows", refuse("NEW.resolved_listing_id='lst_barred'"), db);
              if (what === "sending")
                await db.query(`DROP TRIGGER hinder ON pricing_bulk_reprice_rows;
                  CREATE TRIGGER hinder BEFORE INSERT ON pricing_bulk_reprice_rows FOR EACH ROW EXECUTE FUNCTION hinder()`);
            };
            const job = await upload(["one", "two", "barred", "three"]);
            const turn = (side: Side) =>
              side === native
                ? probe()
                : ts().catch((error: unknown) => `threw ${error instanceof Error ? error.name : "?"}`);
            for (const side of sides) {
              const tag = `j-${what}-${when}${side === native ? "" : "-incumbent"}`;
              const pass = async (then: string) =>
                note(tag + then, await turn(side), await state(job, side), await said(job, side), await news(side));
              await refusing(side[where]);
              await news(side);
              await pass("");
              await lapse(side);
              await unhinder(side[where]);
              await pass("-over");
            }
            if (what === "row" || (what === "sending" && when === "for-now")) await parity("outcome");
            await gone();
          }
        console.info("j: what the database refuses");

        // What cannot be worked with fails the job, in the same words.
        const failing = async (tag: string, spoil: () => Promise<unknown>) => {
          const job = await upload(["one"]);
          await spoil();
          note(tag, await probe(), await ts(), await state(job), await said(job), await news());
          await parity("outcome");
          await sized();
          await gone();
        };
        await failing("k-contextless", () =>
          both("pricing", "UPDATE pricing_bulk_reprice_jobs SET event_context=NULL"),
        );
        await failing("k-upload-policy", () => dial("pricing", 0));
        await failing("k-spent", () => both("pricing", "UPDATE pricing_bulk_reprice_jobs SET attempt_count=10"));
        // One that stops midway says of the wave under way that it is not known, and of the rows after it that they
        // were left, unless another worker may have come to those. A result that was stored stays.
        await sized(2);
        for (const [tag, spoil] of [
          ["k-midway", ""],
          ["k-midway-later", "attempt_count=1,started_at=created_at"],
          ["k-midway-spent", "attempt_count=10,started_at=created_at"],
        ] as const) {
          for (const key of five) await listed(key);
          await listed("odd", { input: { price_amount: "NaN" } });
          const midway = await ask([
            ...each(["one", "two", "three", "odd", "four"]),
            { listingId: "lst_five", newPriceAmount: "1.234" },
            ...each(["five"]),
          ]);
          if (spoil) await both("pricing", "UPDATE pricing_bulk_reprice_jobs SET " + spoil);
          if (tag === "k-midway-spent")
            await insert("pricing", "pricing_bulk_reprice_rows", {
              job_id: midway,
              row_number: 1,
              listing_id: "lst_one",
              requested_price_amount: "12.00",
              resolved_listing_id: "lst_one",
              previous_price_amount: "10.00",
              outcome: "applied",
              updated_at: at,
            });
          await agree(tag, "outcome");
          note(tag + "-job", await state(midway), await said(midway));
          await gone();
        }
        // Where every attempt gave the job back, a row that is not stored as sent was never sent. A worker that died may
        // have sent any.
        for (const [tag, returned] of [
          ["k-given-back", 10],
          ["k-given-back-but-once", 9],
        ] as const) {
          const spent = await upload(["one", "two"]);
          await sent(spent, 1, "lst_one");
          await both(
            "pricing",
            `${LATER.replace("attempt_count=1", "attempt_count=10")},progress=progress||'{"returnedAttempts":${returned}}'`,
          );
          await agree(tag, "outcome");
          note(tag + "-job", await state(spent), await said(spent));
          await gone();
        }
        await sized();
        const odd = await upload(["one"]);
        await both("pricing", `UPDATE pricing_bulk_reprice_job_inputs SET rows='[{"rowNumber":"1"}]'`);
        note("k-odd-row", await probe(), await state(odd), await said(odd), await news());
        await gone();
        // Without a policy for its batches Marketplace is asked for no price. The native lane ends the job there, and
        // the incumbent says of each price that it is unknown.
        const unruled = await upload(["one"]);
        await dial("marketplace", 0);
        note("k-price-policy", await probe(), await state(unruled), await said(unruled), await news());
        await news(inc);
        note(
          "k-price-policy-incumbent",
          await ts(),
          await state(unruled, inc),
          await said(unruled, inc),
          await news(inc),
        );
        await sized();
        await gone();
        // A seller that Commercial Terms does not have yet gets no price, and reads why.
        const termless = await upload(["one", "two"], { seller: "acc_termless" });
        await agree("k-termless");
        note("k-termless-job", await state(termless), await said(termless));
        await gone();
        console.info("k: what ends a job");

        // A SKU is for the one listing of its product's items that can have a price. Several have to be told apart by the
        // seller, and where there is none the row is refused for one that can still be brought back.
        for (const [sku, listings] of [
          [
            "split",
            [
              ["split-a", "active"],
              ["split-b", "draft"],
            ],
          ],
          [
            "left",
            [
              ["left-a", "withdrawn"],
              ["left-b", "active"],
              ["left-c", "paused"],
            ],
          ],
          [
            "paused",
            [
              ["paused-a", "withdrawn"],
              ["paused-b", "paused"],
              ["paused-c", "withdrawn"],
            ],
          ],
          [
            "over",
            [
              ["over-a", "withdrawn"],
              ["over-b", "withdrawn"],
            ],
          ],
        ] as const) {
          await mapped(sku, [["cat_" + sku, []]]);
          for (const [key, status] of listings) {
            await listed(key, { input: { status } });
            await stocked("inv_" + key, "cat_" + sku);
          }
        }
        await listed("beside", { input: { inventory_item_id: "inv_left-b", status: "withdrawn" } });
        const shared = await ask(
          ["split", "left", "paused", "over"].map((sellerSku) => ({ sellerSku, newPriceAmount: "12.00" })),
        );
        await agree("l-shared");
        note("l-shared-job", await state(shared), await said(shared));
        await gone();

        // A listing that changes between a command's read and its append is decided again.
        const moving = await upload(["moving"]);
        const elsewhere = await native.marketplace.connect();
        try {
          await elsewhere.query("BEGIN");
          await elsewhere.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_moved_1',$1,moved.current_version,'tnt_other',e.stream_context_name,e.stream_category,'marketplace.listing.paused','{"reason":"seller"}'::jsonb,e.recorded_at,e.recorded_at,'usr_other','acc_other'
                FROM moved JOIN event_store_events e ON e.stream_id=$1 AND e.stream_version=moved.current_version-1`,
            ["marketplace.listing-lst_moving"],
          );
          const receipt = probe();
          await until("an append that waits", () => busy("wait_event_type='Lock'"));
          await elsewhere.query("COMMIT");
          note("l-moving", await receipt, await state(moving), await said(moving), await news());
        } catch (error) {
          await elsewhere.query("ROLLBACK");
          throw error;
        } finally {
          elsewhere.release();
        }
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
        await upload(["before", "reserved"]);
        await agree("l-reserved");
        for (const side of sides) {
          const sql = `SELECT r.status,r.release_status,t.status AS request FROM event_owner_stream_reservations r
              JOIN event_request_terminals t ON t.request_id=r.request_id`;
          expect(await all(side.marketplace, sql)).toEqual([
            { status: "RELEASED", release_status: "ABORTED", request: "ABORTED" },
          ]);
        }
        await gone();
        console.info("l: listings that others change");

        // Those who wait for a job hear of each step from either, and those who follow Marketplace of each fact there.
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
        await upload(["woken"]);
        await heard();
        const woke = await probe();
        const ours = await heard();
        const processed = await ts();
        expect(ours).toEqual(await heard());
        const of = (channel: string) => `${ours.filter((wake) => wake.channel === channel).length}`;
        note("m-woken", woke, processed, ...channels.map(of), await news());
        await parity();
        await gone();
        console.info("m: wakes");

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
          const id = await upload(["asked"]);
          await native.pricing.query("UPDATE pricing_bulk_reprice_jobs SET " + job);
          const want = (await wanted()) ? "wanted" : "idle";
          note("n-" + how, want, await start().receipt(), await state(id), await news());
          await gone();
        }
        console.info("n: what the worker asks");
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

// What a pass of the native lane took, worked through, changed and could not do, what the incumbent processed where it
// has the same job, how the job was left, what its rows say, and what was stored in Marketplace: each price, and in
// brackets what a batch recorded of its listings.
const RECEIPTS: string[] = [
  "a-every=ran 1 1 1 0 | processed 1 | lst_active 12.00 USD; lst_draft 12.50 USD; lst_euro 12.00 EUR; lst_paused 12.00 USD; lst_by-sku 12.00 USD; lst_by-option 12.00 USD; [7 succeeded, 6 error]",
  "a-every-rows=2 applied lst_active; 3 applied lst_draft; 4 unchanged lst_same; 5 failed lst_gone: Withdrawn listings cannot be updated.; 6 failed lst_nowhere: Listing not found.; 7 failed lst_taken: Listing not found.; 8 failed: Listing 'lst_others' was not found for this account.; 9 failed: Listing 'lst_unknown' was not found for this account.; 10 failed lst_cheap: We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.; 11 failed lst_uncovered: Price edit fee locks must cover listed quantity.; 12 applied lst_euro; 13 failed lst_coin: Price currency code must be a three-letter ISO-4217 code.; 14 applied lst_paused; 15 failed lst_shown-paused: Listing 'lst_shown-paused' is 'paused' and not eligible for repricing.; 16 failed lst_priceless: Listing 'lst_priceless' has an incomplete price and needs seller-authored currency.; 17 applied lst_by-sku; 18 applied lst_by-option; 19 failed: Seller SKU 'twice' maps to more than one item for this account.; 20 failed: Seller SKU 'unstocked' is registered but has no matching inventory item.; 21 failed: Seller SKU 'theirs' is registered but has no matching inventory item.; 22 failed: Seller SKU 'unlisted' has no active listing to reprice.; 23 failed: Seller SKU 'unknown' is not registered for this account.; 24 failed lst_active: Listing 'lst_active' already has a price update from an earlier row in this upload.; 25 failed lst_by-sku: Listing 'lst_by-sku' already has a price update from an earlier row in this upload.; 26 failed lst_by-sku: Listing 'lst_by-sku' already has a price update from an earlier row in this upload.; 27 failed: Row must include a sellerSku or a listingId.; 28 failed: Row is missing a new price.; 29 failed: New price '1.234' is not a valid positive money amount at or below 9999999999.99.; 30 failed: New price '0' is not a valid positive money amount at or below 9999999999.99.; 31 failed: New price '99999999999.00' is not a valid positive money amount at or below 9999999999.99.; 32 failed: New price '-1' is not a valid positive money amount at or below 9999999999.99.; 33 failed lst_un named: This ID is invalid. Check it and try again.",
  "a-inputless=ran 1 1 1 0 | processed 1 | ",
  "a-inputless-job=completed completed 0/0 attempt 1 (0 0 0 0 of 0) | completed completed 0/0 attempt 1 (0 0 0 0 of 0)",
  "b-waves=ran 1 1 1 0 | processed 1 | lst_one 12.00 USD; lst_two 12.00 USD; [2 succeeded]; lst_one 13.00 USD; lst_three 13.00 USD; [2 succeeded]; lst_four 12.00 USD; [1 succeeded]",
  "b-waves-rows=completed completed 7/7 attempt 1 (5 0 2 0 of 7) | 1 applied lst_one; 2 applied lst_two; 3 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload.; 4 applied lst_one; 5 failed: Listing 'lst_unknown' was not found for this account.; 6 applied lst_three; 7 applied lst_four",
  "b-many=ran 1 1 1 0 | processed 1 | completed completed 60/60 attempt 1 (60 0 0 0 of 60)",
  "b-many-facts=[50 succeeded] | [10 succeeded]",
  "b-first=ran 1 1 1 0 | processed 1 | lst_again 12.00 USD; [1 succeeded]",
  "b-again=ran 1 1 1 0 | processed 1 | [1 succeeded]",
  "c-parked=ran 1 1 1 0 | running processing 4/6 attempt 1 parked (3 0 1 0 of 6) reached 3 | processed 0 | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]; lst_three 12.00 USD; [1 succeeded]",
  "c-resumed=ran 1 1 1 0 | completed completed 6/6 attempt 1 (5 0 1 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_four 12.00 USD; [1 succeeded]; lst_five 12.00 USD; [1 succeeded]",
  "c-incumbent=processed 1",
  "d-stopped=ran 1 1 1 0 | queued processing 2/6 attempt 0 for 10s (1 0 1 0 of 6) reached 1 | 1 applied lst_one; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_one 12.00 USD; [1 succeeded]",
  "d-finished=ran 1 1 1 0 | processed 1 | completed completed 6/6 attempt 1 (5 0 1 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_two 12.00 USD; [1 succeeded]; lst_three 12.00 USD; [1 succeeded]; lst_four 12.00 USD; [1 succeeded]; lst_five 12.00 USD; [1 succeeded]",
  "e-crashed=running queued 0/6 attempt 1 claimed (of) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | ",
  "e-found=ran 1 1 1 0 | processed 1 | completed completed 6/6 attempt 2 (5 0 1 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]; lst_three 12.00 USD; [1 succeeded]; lst_four 12.00 USD; [1 succeeded]; lst_five 12.00 USD; [1 succeeded]",
  "e-answer-lost=running queued 0/6 attempt 1 claimed (of) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_four: We couldn't confirm this price. Check the listing before you upload it again.; 5 unconfirmed lst_five: We couldn't confirm this price. Check the listing before you upload it again.; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_one 12.00 USD; lst_two 12.00 USD; lst_three 12.00 USD; lst_four 12.00 USD; lst_five 12.00 USD; [5 succeeded]",
  "e-answer-found=ran 1 1 1 0 | processed 1 | completed completed 6/6 attempt 2 (5 0 1 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | ",
  "e-answer-left=running queued 0/6 attempt 1 claimed (of) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_four: We couldn't confirm this price. Check the listing before you upload it again.; 5 unconfirmed lst_five: We couldn't confirm this price. Check the listing before you upload it again.; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_one 12.00 USD; lst_two 12.00 USD; lst_three 12.00 USD; lst_four 12.00 USD; lst_five 12.00 USD; [5 succeeded]",
  "e-answer-found-by-incumbent=processed 1 | processed 1 | completed completed 6/6 attempt 2 (5 0 1 0 of 6) | ",
  "e-again=ran 1 1 1 0 | processed 1 | lst_one 12.00 USD; lst_two 12.00 USD; lst_still 12.00 USD; lst_three 14.00 USD; [4 succeeded]",
  "e-again-job=failed failed 5/8 attempt 2 We couldn't confirm every price. Download the results to see which listings to check. (4 0 1 3 of 8) | 1 applied lst_one; 2 applied lst_two; 3 unconfirmed lst_vanished: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_bare: We couldn't confirm this price. Check the listing before you upload it again.; 5 applied lst_still; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload.; 7 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 8 applied lst_three",
  "e-given=ran 1 1 1 0 | processed 1 | lst_one 12.00 USD; [1 succeeded]",
  "e-changed=ran 1 1 1 0 | processed 1 | ",
  "e-changed-job=failed failed 0/1 attempt 2 We couldn't confirm every price. Download the results to see which listings to check. (0 0 0 1 of 1) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.",
  "f-robbed=ran 1 0 0 0 | running queued 0/6 attempt 1 claimed (of) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_one 12.00 USD; [1 succeeded]",
  "f-robbed-over=ran 1 1 1 0 | processed 1 | completed completed 6/6 attempt 2 (5 0 1 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_two 12.00 USD; [1 succeeded]; lst_three 12.00 USD; [1 succeeded]; lst_four 12.00 USD; [1 succeeded]; lst_five 12.00 USD; [1 succeeded]",
  "f-deposed=lease lost | running queued 0/6 attempt 1 claimed (of) | 1 applied lst_one; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_one 12.00 USD; [1 succeeded]",
  "f-deposed-over=ran 1 1 1 0 | processed 1 | completed completed 6/6 attempt 2 (5 0 1 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 failed lst_one: Listing 'lst_one' already has a price update from an earlier row in this upload. | lst_two 12.00 USD; [1 succeeded]; lst_three 12.00 USD; [1 succeeded]; lst_four 12.00 USD; [1 succeeded]; lst_five 12.00 USD; [1 succeeded]",
  "g-lanes=ran 1 1 1 0 | contended | processed 1 | completed completed 2/2 attempt 1 (2 0 0 0 of 2) | completed completed 2/2 attempt 1 (2 0 0 0 of 2) | processed 2",
  "g-lanes-prices=[1 succeeded]; [1 succeeded]; [2 succeeded]; lst_four 12.00 USD; lst_one 12.00 USD; lst_three 12.00 USD; lst_two 12.00 USD",
  "h-incumbent-stopped=processed 0 | running processing 1/6 attempt 1 claimed (1 0 0 0 of 6) | 1 applied lst_one; 2 applied lst_two | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]",
  "h-native-finished=ran 1 1 1 0 | processed 1 | completed completed 6/6 attempt 2 (6 0 0 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 applied lst_one | lst_three 12.00 USD; [1 succeeded]; lst_four 12.00 USD; [1 succeeded]; lst_five 12.00 USD; [1 succeeded]; lst_one 13.00 USD; [1 succeeded]",
  "h-native-parked=ran 1 1 1 0 | running processing 3/6 attempt 1 parked (3 0 0 0 of 6) reached 3 | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]; lst_three 12.00 USD; [1 succeeded]",
  "h-handed-back=processed 1 | processed 1 | completed completed 6/6 attempt 2 (6 0 0 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 applied lst_four; 5 applied lst_five; 6 applied lst_one | lst_four 12.00 USD; [1 succeeded]; lst_five 12.00 USD; [1 succeeded]; lst_one 13.00 USD; [1 succeeded]",
  "i-cancelled=ran 1 0 0 0 | failed failed 6/6 attempt 1 Bulk reprice job was cancelled by the seller. (2 0 4 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 failed: Row was not processed because the bulk reprice job was cancelled.; 4 failed: Row was not processed because the bulk reprice job was cancelled.; 5 failed: Row was not processed because the bulk reprice job was cancelled.; 6 failed: Row was not processed because the bulk reprice job was cancelled. | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]",
  "i-cancelled-incumbent=processed 0 | failed failed 6/6 attempt 1 Bulk reprice job was cancelled by the seller. (2 0 4 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 failed: Row was not processed because the bulk reprice job was cancelled.; 4 failed: Row was not processed because the bulk reprice job was cancelled.; 5 failed: Row was not processed because the bulk reprice job was cancelled.; 6 failed: Row was not processed because the bulk reprice job was cancelled. | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]",
  "i-cancelled-early=ran 0 0 0 0 | processed 0 | ",
  "i-cancelled-early-job=failed failed 6/6 attempt 0 Bulk reprice job was cancelled by the seller. (0 0 6 0 of 6) | 1 failed: Row was not processed because the bulk reprice job was cancelled.; 2 failed: Row was not processed because the bulk reprice job was cancelled.; 3 failed: Row was not processed because the bulk reprice job was cancelled.; 4 failed: Row was not processed because the bulk reprice job was cancelled.; 5 failed: Row was not processed because the bulk reprice job was cancelled.; 6 failed: Row was not processed because the bulk reprice job was cancelled.",
  "i-cancelled-later=ran 1 0 0 0 | failed failed 2/6 attempt 2 Bulk reprice job was cancelled by the seller. (2 0 0 4 of 6) | 1 applied lst_one; 2 applied lst_two; 3 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 5 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 6 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again. | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]",
  "i-cancelled-later-incumbent=processed 0 | failed failed 2/6 attempt 2 Bulk reprice job was cancelled by the seller. (2 0 0 4 of 6) | 1 applied lst_one; 2 applied lst_two; 3 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 5 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 6 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again. | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]",
  "i-cancelled-parked=failed failed 3/6 attempt 1 Bulk reprice job was cancelled by the seller. (3 0 0 3 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 5 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 6 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.",
  "i-cancelled-parked-over=ran 1 1 1 0, ran 0 0 0 0 | failed failed 6/6 attempt 1 Bulk reprice job was cancelled by the seller. (3 0 3 0 of 6) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_three; 4 failed: Row was not processed because the bulk reprice job was cancelled.; 5 failed: Row was not processed because the bulk reprice job was cancelled.; 6 failed: Row was not processed because the bulk reprice job was cancelled. | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]; lst_three 12.00 USD; [1 succeeded]",
  "j-price-always=ran 1 1 1 0 | failed failed 3/4 attempt 1 We couldn't confirm every price. Download the results to see which listings to check. (3 0 0 1 of 4) | 1 applied lst_one; 2 applied lst_two; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 applied lst_three | lst_one 12.00 USD; [1 succeeded]; lst_two 12.00 USD; [1 succeeded]; [1 unknown]; lst_three 12.00 USD; [1 succeeded]",
  "j-price-always-over=ran 0 0 0 0 | failed failed 3/4 attempt 1 We couldn't confirm every price. Download the results to see which listings to check. (3 0 0 1 of 4) | 1 applied lst_one; 2 applied lst_two; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 applied lst_three | ",
  "j-price-always-incumbent=processed 1 | failed failed 0/4 attempt 1 We couldn't confirm every price. Download the results to see which listings to check. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | [4 unknown]",
  "j-price-always-incumbent-over=processed 0 | failed failed 0/4 attempt 1 We couldn't confirm every price. Download the results to see which listings to check. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "j-price-for-now=ran 1 0 0 1 | queued queued 0/4 attempt 1 for 1s (of) given back 1 | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "j-price-for-now-over=ran 1 1 1 0 | completed completed 4/4 attempt 2 (4 0 0 0 of 4) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_barred; 4 applied lst_three | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "j-price-for-now-incumbent=processed 1 | failed failed 0/4 attempt 1 We couldn't confirm every price. Download the results to see which listings to check. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | [4 unknown]",
  "j-price-for-now-incumbent-over=processed 0 | failed failed 0/4 attempt 1 We couldn't confirm every price. Download the results to see which listings to check. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "j-row-always=ran 1 0 0 1 | failed failed 0/4 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "j-row-always-over=ran 0 0 0 0 | failed failed 0/4 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "j-row-always-incumbent=processed 1 | failed failed 0/4 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "j-row-always-incumbent-over=processed 0 | failed failed 0/4 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 4 of 4) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "j-row-for-now=ran 1 0 0 1 | queued queued 0/4 attempt 1 for 1s (of) given back 1 | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "j-row-for-now-over=ran 1 1 1 0 | completed completed 4/4 attempt 2 (4 0 0 0 of 4) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_barred; 4 applied lst_three | ",
  "j-row-for-now-incumbent=processed 1 | queued queued 0/4 attempt 1 for 1s (of) given back 1 | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed lst_two: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed lst_barred: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed lst_three: We couldn't confirm this price. Check the listing before you upload it again. | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "j-row-for-now-incumbent-over=processed 1 | completed completed 4/4 attempt 2 (4 0 0 0 of 4) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_barred; 4 applied lst_three | ",
  "j-sending-always=ran 1 0 0 1 | failed failed 0/4 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 4 of 4) | 1 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "j-sending-always-over=ran 0 0 0 0 | failed failed 0/4 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 4 of 4) | 1 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "j-sending-always-incumbent=threw error | running queued 0/4 attempt 1 claimed (of) |  | ",
  "j-sending-always-incumbent-over=processed 1 | completed completed 4/4 attempt 2 (4 0 0 0 of 4) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_barred; 4 applied lst_three | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "j-sending-for-now=ran 1 0 0 1 | queued queued 0/4 attempt 1 for 1s (of) given back 1 |  | ",
  "j-sending-for-now-over=ran 1 1 1 0 | completed completed 4/4 attempt 2 (4 0 0 0 of 4) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_barred; 4 applied lst_three | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "j-sending-for-now-incumbent=processed 1 | queued queued 0/4 attempt 1 for 1s (of) given back 1 |  | ",
  "j-sending-for-now-incumbent-over=processed 1 | completed completed 4/4 attempt 2 (4 0 0 0 of 4) | 1 applied lst_one; 2 applied lst_two; 3 applied lst_barred; 4 applied lst_three | lst_one 12.00 USD; lst_two 12.00 USD; lst_barred 12.00 USD; lst_three 12.00 USD; [4 succeeded]",
  "k-contextless=ran 1 0 0 1 | processed 1 | failed failed 1/1 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 1 0 of 1) | 1 failed: We stopped before this row and didn't change its price. You can upload it again. | ",
  "k-upload-policy=ran 1 0 0 1 | processed 1 | failed failed 1/1 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 1 0 of 1) | 1 failed: We stopped before this row and didn't change its price. You can upload it again. | ",
  "k-spent=ran 1 0 0 1 | processed 0 | failed failed 0/1 attempt 10 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 1 of 1) | 1 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "k-midway=ran 1 0 0 1 | processed 1 | lst_one 12.00 USD; lst_two 12.00 USD; [2 succeeded]",
  "k-midway-job=failed failed 5/7 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (2 0 3 2 of 7) | 1 applied lst_one; 2 applied lst_two; 3 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 5 failed: We stopped before this row and didn't change its price. You can upload it again.; 6 failed: New price '1.234' is not a valid positive money amount at or below 9999999999.99.; 7 failed: We stopped before this row and didn't change its price. You can upload it again.",
  "k-midway-later=ran 1 0 0 1 | processed 1 | lst_one 12.00 USD; lst_two 12.00 USD; [2 succeeded]",
  "k-midway-later-job=failed failed 3/7 attempt 2 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (2 0 1 4 of 7) | 1 applied lst_one; 2 applied lst_two; 3 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 5 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 6 failed: New price '1.234' is not a valid positive money amount at or below 9999999999.99.; 7 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.",
  "k-midway-spent=ran 1 0 0 1 | processed 0 | ",
  "k-midway-spent-job=failed failed 2/7 attempt 10 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (1 0 1 5 of 7) | 1 applied lst_one; 2 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 3 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 4 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 5 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.; 6 failed: New price '1.234' is not a valid positive money amount at or below 9999999999.99.; 7 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.",
  "k-given-back=ran 1 0 0 1 | processed 0 | ",
  "k-given-back-job=failed failed 1/2 attempt 10 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 1 1 of 2) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 failed: We stopped before this row and didn't change its price. You can upload it again.",
  "k-given-back-but-once=ran 1 0 0 1 | processed 0 | ",
  "k-given-back-but-once-job=failed failed 0/2 attempt 10 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 2 of 2) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again.; 2 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again.",
  "k-odd-row=ran 1 0 0 1 | failed failed 0/1 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 1 of 1) |  | ",
  "k-price-policy=ran 1 0 0 1 | failed failed 0/1 attempt 1 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 1 of 1) | 1 unconfirmed: We couldn't confirm this price. Check the listing before you upload it again. | ",
  "k-price-policy-incumbent=processed 1 | failed failed 0/1 attempt 1 We couldn't confirm every price. Download the results to see which listings to check. (0 0 0 1 of 1) | 1 unconfirmed lst_one: We couldn't confirm this price. Check the listing before you upload it again. | [1 unknown]",
  "k-termless=ran 1 1 1 0 | processed 1 | [2 error]",
  "k-termless-job=completed completed 2/2 attempt 1 (0 0 2 0 of 2) | 1 failed lst_one: We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.; 2 failed lst_two: We couldn't work out the sales fee for this price, so nothing was changed. Check the price or contact support.",
  "l-shared=ran 1 1 1 0 | processed 1 | lst_left-b 12.00 USD; [1 succeeded]",
  "l-shared-job=completed completed 4/4 attempt 1 (1 0 3 0 of 4) | 1 failed: Seller SKU 'split' has 2 listings you can reprice. Use the listing ID instead: lst_split-a, lst_split-b.; 2 applied lst_left-b; 3 failed lst_paused-b: Listing 'lst_paused-b' is 'paused' and not eligible for repricing.; 4 failed lst_over-b: Listing 'lst_over-b' is 'withdrawn' and not eligible for repricing.",
  "l-moving=ran 1 1 1 0 | completed completed 1/1 attempt 1 (1 0 0 0 of 1) | 1 applied lst_moving | lst_moving 12.00 USD; [1 succeeded]",
  "l-reserved=ran 1 1 1 0 | processed 1 | lst_before 12.00 USD; lst_reserved 12.00 USD; [2 succeeded]",
  "m-woken=ran 1 1 1 0 | processed 1 | 2 | 3 | lst_woken 12.00 USD; [1 succeeded]",
  "n-waits=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 1 (1 0 0 0 of 1) | lst_asked 12.00 USD; [1 succeeded]",
  "n-waits-again=idle | ran 0 0 0 0 | queued queued 0/1 attempt 1 for 60s (of) | ",
  "n-spent=wanted | ran 1 0 0 1 | failed failed 0/1 attempt 10 We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again. (0 0 0 1 of 1) | ",
  "n-claimed=idle | ran 0 0 0 0 | running queued 0/1 attempt 1 claimed (of) | ",
  "n-lapsed=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 2 (1 0 0 0 of 1) | lst_asked 12.00 USD; [1 succeeded]",
  "n-parked=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 1 (1 0 0 0 of 1) | lst_asked 12.00 USD; [1 succeeded]",
  "n-parked-last=wanted | ran 1 1 1 0 | completed completed 1/1 attempt 10 (1 0 0 0 of 1) | lst_asked 12.00 USD; [1 succeeded]",
  "n-parked-beside=idle | ran 0 0 0 0 | running queued 0/1 attempt 1 parked (of) | ",
];

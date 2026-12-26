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
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { EventId } from "@chase-sets/primitives/typed-ids";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "../../../index";
import { buildPricingRecommendationProjectionHandlers } from "../read-model/projection";
import type { PricingRecommendationJobAction } from "./runtime";

const name = "pricing_recommendation_jobs_runner_parity";
const lane = "job:pricing.recommendation-jobs.lane-1";
/** Both runtimes claim jobs as this worker, unless a case says otherwise. */
const WORKER = "recommendation-jobs-worker";
const channels = ["platform_event_store_commits", "durable_job_events"] as const;
const roles = ["recommendation_jobs_target_writer", "recommendation_jobs_lease_writer"] as const;
const schemas = [
  "recommendation_jobs_native",
  "recommendation_jobs_control",
  "recommendation_jobs_incumbent",
  "incumbent_control",
] as const;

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
          [name, "pricing-recommendation-jobs-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      // No statement may read a time in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Pricing's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(pricingModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The lane reads what its candidates go by and which recommendations are
  // open, keeps its jobs and units, and appends to the recommendations' streams.
  await native.query(`GRANT SELECT ON pricing_market_listing_inputs,pricing_market_price_estimates,pricing_buyer_offer_inputs,pricing_inventory_item_inputs,pricing_inventory_hold_inputs,pricing_recommendation_pages TO recommendation_jobs_target_writer;
        GRANT SELECT,UPDATE ON pricing_recommendation_jobs,pricing_recommendation_work_units TO recommendation_jobs_target_writer;
        GRANT SELECT,INSERT ON pricing_recommendation_job_events,event_store_events TO recommendation_jobs_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO recommendation_jobs_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO recommendation_jobs_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO recommendation_jobs_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO recommendation_jobs_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

const servicesOf = (target: PgTransactionalPool) =>
  pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });

/** The worker's own runner of the lane, over these services. */
function incumbent(pricing: ReturnType<typeof servicesOf>, workerId: string) {
  const refuse = () => {
    throw new Error("no case here writes a listing");
  };
  const runners = pricingModule.workerJobFactories.createPricingJobRunners({
    services: { pricing, marketplace: { listings: { applyBulkListingPriceUpdates: refuse, createListing: refuse } } },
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

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the target's events but their ids and times. What the lane
// appends is stamped with the time of its pass, which must be recent.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN performed_by_user_id<>'usr_asker' THEN payload ELSE payload-'observedAt'-'dismissedAt' END)::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_\\d+|moved_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        performed_by_user_id<>'usr_asker' OR (stamp ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND stamp::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at) AS stamped,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events
        CROSS JOIN LATERAL (SELECT COALESCE(payload->>'observedAt',payload->>'dismissedAt') AS stamp) own
        ORDER BY stream_id,stream_version`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
const jobs = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,job_kind,status,payload::text AS payload,progress::text AS progress,result::text AS result,error_message,
        event_context::text AS event_context,claim_owner_id,claimed_until IS NULL AS unclaimed,attempt_count,created_at::text AS created_at,
        CASE WHEN next_eligible_at=created_at THEN 'at once' WHEN attempt_count=1 THEN (next_eligible_at-started_at)::text
          ELSE 'beyond the claim '||(next_eligible_at>started_at+interval '121 seconds')::text END AS waits,
        started_at>=created_at AS started,completed_at>=COALESCE(started_at,created_at) AS ended,
        updated_at=COALESCE(completed_at,updated_at) AS moved_last,updated_at>now()-interval '10 minutes' AS recent
        FROM pricing_recommendation_jobs ORDER BY pricing_recommendation_jobs.created_at,job_id`,
  );
const units = (db: PgQueryable) =>
  all(
    db,
    `SELECT job_id,unit_id,unit_kind,state,payload::text AS payload,result::text AS result,error_message,claim_owner_id,
        claim_token IS NULL AS untaken,claimed_until IS NULL AS unclaimed,attempt_count,created_at::text AS created_at,
        completed_at>=created_at AS ended,updated_at=COALESCE(completed_at,updated_at) AS moved_last
        FROM pricing_recommendation_work_units ORDER BY job_id,unit_id`,
  );
type Snapshot = Record<string, unknown> & {
  jobKind: string;
  progress: { phase: string; completed: number; total: number; message: string | null };
};
// What a job's readers were told. How often a refresh says how far it has come
// is each runtime's own, and which candidate it served first the incumbent
// leaves to the database.
async function told(db: PgQueryable) {
  const rows = await all(
    db,
    `SELECT e.job_id,e.event_name,e.snapshot-'updatedAt'-'startedAt'-'completedAt' AS snapshot,
        row_number() OVER (PARTITION BY e.job_id ORDER BY e.sequence)=e.sequence AS in_order,
        (e.snapshot->>'updatedAt')::timestamptz=date_trunc('milliseconds',e.created_at) AS at_once,
        (e.snapshot->>'startedAt')::timestamptz=date_trunc('milliseconds',j.started_at) AS started,
        (e.snapshot->>'completedAt')::timestamptz=date_trunc('milliseconds',j.completed_at) AS ended
        FROM pricing_recommendation_job_events e JOIN pricing_recommendation_jobs j USING (job_id) ORDER BY j.created_at,e.job_id,e.sequence`,
  );
  return rows.flatMap((row) => {
    const snapshot = row.snapshot as Snapshot;
    const { phase, completed, total } = snapshot.progress;
    if (snapshot.jobKind !== "refresh" || phase !== "processing" || completed === 0 || total === 1) return [row];
    if (completed > 1) return [];
    const progress = { ...snapshot.progress, message: "whichever was first" };
    return [{ ...row, snapshot: { ...snapshot, progress, result: "whichever was first" } }];
  });
}
// The row count of every table but the job events': a lane that wrote anywhere
// else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' AND c.relname<>'pricing_recommendation_job_events' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
        FROM platform_scheduled_runners ORDER BY 1`,
  );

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
  const dir = await mkdtemp(join(tmpdir(), "pricing-recommendation-jobs-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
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
        const told = { target, control, marker: config.marker, interval: 1, owner: WORKER, ...input };
        proc.stdin.write(JSON.stringify(told) + "\n");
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

const config = configuration();
it.skipIf(!config)(
  "refreshes and dismisses recommendations natively with the incumbent's claims, candidates, prices, appended events, saved progress, refusals, attempts, wakes and handback",
  async () => {
    if (!config) throw new Error("missing pricing recommendation jobs fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      type Wake = Record<string, unknown> & { channel: string };
      const wakes: Wake[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", ({ channel, payload }) => {
        const { emittedAt, ...rest } = JSON.parse(payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ channel, ...rest, emitted: typeof emittedAt });
      });
      for (const channel of channels) await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channels[0], JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const targets = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const services = new Map([native, inc].map((db) => [db, servicesOf(db)] as const));
      const SELLER = "acc_seller";
      // What the lane appends carries the context its job was asked in.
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
      const stream = (recommendation: string) => "pricing.recommendation-" + recommendation;
      // The same stored fact, id included, on a stream of both targets.
      let seeds = 0;
      const stored = async (recommendation: string, eventType: string, payload: JsonObject) => {
        const eventId = `evt_seed_${++seeds}` as EventId;
        for (const store of targets)
          await store.appendToStream({
            streamId: stream(recommendation),
            expectedVersion: "any",
            context: others,
            events: [{ eventId, eventType, payload: { recommendationId: recommendation, ...payload } }],
          });
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const insert = (table: string, row: Record<string, unknown>) => {
        const names = Object.keys(row);
        return onBoth(
          `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")})`,
          Object.values(row),
        );
      };
      const at = "2026-12-01T10:00:00.000Z";
      const later = "2999-01-01T00:00:00.000Z";

      type Given = Record<string, unknown>;
      const EUR = { price_currency_code: "EUR" };
      const of = (key: string) => ({ catalog_catalog_item_id: "cat_" + key, product_id: "prod_" + key });
      let made = 0;
      const listing = (id: string, key: string, price: string, given: Given = {}) =>
        insert("pricing_market_listing_inputs", {
          listing_id: id,
          seller_account_id: SELLER,
          ...of(key),
          price_amount: price,
          price_currency_code: "USD",
          quantity_cap: 1,
          status: "active",
          updated_at: at,
          last_stream_version: 3,
          ...given,
        });
      const rival = (key: string, price: string, given: Given = {}) =>
        listing(`lst_rival_${++made}`, key, price, { seller_account_id: "acc_rival", ...given });
      const offer = (key: string, price: string, given: Given = {}) =>
        insert("pricing_buyer_offer_inputs", {
          offer_id: `off_${++made}`,
          buyer_account_id: "acc_buyer",
          ...of(key),
          price_amount: price,
          price_currency_code: "USD",
          quantity_requested: 1,
          status: "submitted",
          updated_at: at,
          last_stream_version: 1,
          ...given,
        });
      const estimate = (key: string, amount: string, given: Given = {}) =>
        insert("pricing_market_price_estimates", {
          ...of(key),
          estimate_version: 1,
          window_started_at: at,
          window_ended_at: at,
          amount,
          currency_code: "USD",
          confidence: "high",
          estimated_at: at,
          fresh_until: later,
          disclosure: "public",
          updated_at: at,
          ...given,
        });
      const stock = (id: string, key: string, total: number) =>
        insert("pricing_inventory_item_inputs", {
          item_id: id,
          seller_account_id: SELLER,
          ...of(key),
          total_quantity: total,
          updated_at: at,
          last_stream_version: 1,
        });
      const hold = (item: string, quantity: number, status = "active") =>
        insert("pricing_inventory_hold_inputs", {
          hold_id: `hold_${++made}`,
          item_id: item,
          seller_account_id: SELLER,
          quantity,
          status,
          updated_at: at,
          last_stream_version: 1,
        });
      // Listings of one product, each worth 4.99.
      const batch = async (count: number) => {
        await rival("batch", "5.00");
        for (let i = 1; i <= count; i++) await listing(`lst_${String(i).padStart(2, "0")}`, "batch", "10.00");
      };
      // A recommendation's row as the projection may have left it a while ago.
      const page = (id: string, status = "proposed", seller = SELLER) =>
        insert("pricing_recommendation_pages", {
          recommendation_id: id,
          catalog_catalog_item_id: "cat_" + id,
          seller_account_id: seller,
          status,
          market_price_amount: "5.00",
          market_currency: "USD",
          market_observed_at: at,
          updated_at: at,
        });
      const proposed = (id: string, seller = SELLER) =>
        stored(id, "pricing.recommendation.proposed", {
          catalogItemId: "cat_" + id,
          sellerAccountId: seller,
          actionType: "active-listing-price-update",
          listingId: "lst_" + id,
          inventoryItemId: null,
          marketPriceAmount: 5,
          marketCurrency: "USD",
          marketSignalType: "competition",
          currentPriceAmount: 10,
          recommendedListAmount: 4.99,
          reason: "Priced a while ago.",
          quantityCap: 1,
          observedAt: at,
        });
      const failed = (id: string) =>
        stored(id, "pricing.recommendation.failed", { errorMessage: "The listing was withdrawn.", failedAt: at });
      const dismissed = (id: string) => stored(id, "pricing.recommendation.dismissed", { dismissedAt: at });
      const open = async (id: string) => {
        await proposed(id);
        await page(id);
      };
      /** The pages as each target's own events leave them. */
      const project = async () => {
        for (const db of [native, inc]) {
          const handlers = buildPricingRecommendationProjectionHandlers(db);
          const facts = await all(db, "SELECT event_type,payload FROM event_store_events ORDER BY global_position");
          for (const fact of facts) await handlers[String(fact.event_type)]!({ data: fact.payload } as never);
        }
      };
      const gone = () =>
        onBoth(
          "TRUNCATE pricing_market_listing_inputs,pricing_market_price_estimates,pricing_buyer_offer_inputs,pricing_inventory_item_inputs,pricing_inventory_hold_inputs,pricing_recommendation_pages,pricing_recommendation_jobs,event_store_streams CASCADE",
        );

      /** The same job, asked for through the incumbent, in both targets. */
      const ask = async (action: PricingRecommendationJobAction, recommendationIds: string[] = [], seller = SELLER) => {
        const { jobId } = await services
          .get(inc)!
          .recommendations.enqueueRecommendationJob({ action, accountId: seller, recommendationIds }, asked);
        for (const table of ["jobs", "job_events", "work_units"])
          await pools.admin.query(
            `INSERT INTO ${schemas[0]}.pricing_recommendation_${table} SELECT * FROM ${schemas[2]}.pricing_recommendation_${table} WHERE job_id=$1`,
            [jobId],
          );
        return jobId;
      };
      /** Every wait and claim of the open jobs and units is over. */
      const lapse = async (dbs: readonly PgQueryable[] = [native, inc]) => {
        for (const db of dbs) {
          await db.query(
            "UPDATE pricing_recommendation_jobs SET next_eligible_at=now()-interval '1 second',claimed_until=claimed_until-interval '1 day' WHERE status IN ('queued','running')",
          );
          await db.query(
            "UPDATE pricing_recommendation_work_units SET claimed_until=claimed_until-interval '1 day',updated_at=updated_at-interval '1 day' WHERE state IN ('queued','running')",
          );
        }
      };
      // The incumbent runs until its lane is idle, as the worker keeps it running.
      const ts = async (
        db = inc,
        plane = otherControl,
        { worker = WORKER, signal }: { worker?: string; signal?: AbortSignal } = {},
      ) => {
        const runner = incumbent(services.get(db)!, worker);
        for (let processed = 0; ; ) {
          const turn = await tryRunWithRenewedLease(
            createPostgresWorkerLeasePort(plane),
            { leaseName: "job:" + lane, ownerId: worker, ttlMs: 30_000, renewIntervalMs: 1_500, signal },
            (context) => runner.runOnce(context),
          );
          if (!turn.acquired) return "contended";
          if (turn.result.processed === 0) return `processed ${processed}`;
          processed += turn.result.processed;
        }
      };
      /** Where a job stands, how long it waits if it does, and what its asker reads. */
      const state = async (db: PgQueryable, job: string) =>
        String(
          (
            await all(
              db,
              `SELECT concat_ws(' ',status,progress->>'phase',(progress->>'completed')||'/'||(progress->>'total'),'attempt '||attempt_count,
                CASE WHEN status='running' THEN CASE WHEN claim_owner_id LIKE 'parked:%' THEN 'parked' ELSE 'claimed' END END,
                CASE WHEN status='queued' THEN 'for '||extract(epoch FROM next_eligible_at-updated_at)::int||'s' END,
                error_message,result::text) AS line FROM pricing_recommendation_jobs WHERE job_id=$1`,
              [job],
            )
          )[0]?.line,
        );
      const unitStates = async (db: PgQueryable, job: string) =>
        (
          await all(
            db,
            `SELECT concat_ws(' ',unit_id,state,'attempt '||attempt_count,result->>'status',error_message) AS line
              FROM pricing_recommendation_work_units WHERE job_id=$1 ORDER BY unit_id`,
            [job],
          )
        )
          .map((unit) => String(unit.line))
          .join("; ");
      const facts = async (db: PgQueryable) =>
        String(
          (
            await all(
              db,
              "SELECT count(*)||' facts on '||count(DISTINCT stream_id)||' streams' AS line FROM event_store_events",
            )
          )[0]?.line,
        );
      // What the native lane appended since this was last asked.
      let read = 0;
      const news = async () => {
        const rows = await all(
          native,
          "SELECT global_position::int AS at,stream_id,event_type,payload FROM event_store_events WHERE performed_by_user_id='usr_asker' AND global_position>$1 ORDER BY stream_id COLLATE \"C\",global_position",
          [read],
        );
        read = Math.max(read, ...rows.map((row) => Number(row.at)));
        return rows
          .map((row) => {
            const of = String(row.stream_id)
              .replace(/^pricing\.recommendation-(rec_acc_seller_)?/u, "")
              .replace("_listing_price_update_", " ")
              .replace("_listing_create_", " create ");
            const { recommendedListAmount: list, quantityCap: cap } = row.payload as Record<string, unknown>;
            return [of, String(row.event_type).split(".").at(-1), list, cap === 1 ? undefined : cap && `x${cap}`]
              .filter((part) => part !== undefined)
              .join(" ");
          })
          .join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...said: string[]) => receipts.push(`${tag}=${said.join(" | ")}`);
      const none = (rows: readonly Record<string, unknown>[]) => {
        for (const row of rows) expect(Object.values(row)).not.toContain(false);
        return rows;
      };
      /** Equal but for the jobs where the native lane's own history differs. */
      async function parity(whole = true) {
        expect(none(await events(native))).toEqual(await events(inc));
        expect(none(await heads(native))).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await all(control, "SELECT lease_name FROM platform_control_leases")).toEqual([]);
        if (!whole) return;
        expect(none(await jobs(native))).toEqual(await jobs(inc));
        expect(none(await units(native))).toEqual(await units(inc));
        expect(none(await told(native))).toEqual(await told(inc));
      }
      const until = async (what: string, met: () => Promise<boolean>) => {
        for (let tries = 0; !(await met()); tries++) {
          if (tries > 2_000) throw new Error("it never came to " + what);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };
      const busy = async (where: string) =>
        (await pools.admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND ${where}`)).rows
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
      const saved = (job: string, completed: number) =>
        until("saved progress", async () => {
          const sql = "SELECT (progress->>'completed')::int AS n FROM pricing_recommendation_jobs WHERE job_id=$1";
          return Number((await all(native, sql, [job]))[0]?.n) >= completed;
        });
      /** Each fact an own statement stores does this first. */
      const hinder = async (how: string, dbs: readonly PgQueryable[] = [native]) => {
        for (const db of dbs)
          await db.query(`CREATE FUNCTION hinder() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN ${how}; RETURN NEW; END$$;
            CREATE TRIGGER hinder BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION hinder()`);
      };
      const unhinder = async (dbs: readonly PgQueryable[] = [native]) => {
        for (const db of dbs) await db.query("DROP FUNCTION hinder() CASCADE");
      };
      /** A pass whose recommendation another dismisses between its read and its append. */
      const raced = async (db: PgTransactionalPool, recommendation: string, pass: () => Promise<string>) => {
        const other = await db.connect();
        try {
          await other.query("BEGIN");
          await other.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_moved_1',$1,moved.current_version,'tnt_other',e.stream_context_name,e.stream_category,'pricing.recommendation.dismissed',$2::jsonb,e.recorded_at,e.recorded_at,'usr_other','acc_other'
                FROM moved JOIN event_store_events e ON e.stream_id=$1 AND e.stream_version=moved.current_version-1`,
            [stream(recommendation), JSON.stringify({ recommendationId: recommendation, dismissedAt: at })],
          );
          const receipt = pass();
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

      await withProbe(config, passwords, async (start) => {
        const probe = (input?: ProbeInput) => start(input).receipt();
        const both = async (tag: string) => {
          const receipt = await probe();
          note(tag, receipt, await ts(), await news());
          await parity();
        };
        const comeDue = () => control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");

        const elsewhere = { leaseName: "job:" + lane, ownerId: "other-worker", ttlMs: 30_000, renewIntervalMs: 1_500 };
        await tryRunWithRenewedLease(createPostgresWorkerLeasePort(control), elsewhere, async () =>
          note("a-contended", await probe(), await ts(native, control)),
        );
        await both("a-idle");
        note("a-interval", await probe({ interval: 300_000 }), await probe({ interval: 300_000 }), await probe());
        await comeDue();
        await both("a-due-again");
        console.info("a: contended, idle and not due");

        // A cent below a fresh estimate, or else the cheapest rival, or else the
        // best offer itself.
        const priced = async (id: string, given: Given = {}, price = "10.00") => {
          await listing("lst_" + id, id, price, given);
        };
        await priced("estimate");
        await estimate("estimate", "12.00");
        await rival("estimate", "9.00");
        await priced("stale");
        await estimate("stale", "12.00", { fresh_until: at });
        await rival("stale", "9.00");
        await priced("lower_case");
        await estimate("lower_case", "12.00", { currency_code: "usd" });
        await priced("foreign");
        await estimate("foreign", "12.00", { currency_code: "EUR" });
        await offer("foreign", "7.00");
        await priced("rivals");
        await listing("lst_rivals_own", "rivals", "1.00");
        await rival("rivals", "21.00");
        await rival("rivals", "20.00");
        await rival("rivals", "6.00", { last_stream_version: 0 });
        await rival("rivals", "5.00", { status: "paused" });
        await rival("rivals", "4.00", EUR);
        await rival("rivals", "3.00", { price_currency_code: null });
        await priced("offers");
        await offer("offers", "7.50");
        await offer("offers", "8.00");
        await offer("offers", "9.00", { status: "withdrawn" });
        await offer("offers", "9.50", { last_stream_version: 0 });
        await offer("offers", "99.00", EUR);
        for (const [id, price] of [
          ["floor", "0.01"],
          ["float", "1.13"],
          ["whole", "8.01"],
          ["largest", "9999999999.99"],
          ["B-16.x", "5.00"],
        ] as const) {
          await priced(id);
          await rival(id, price);
        }
        await priced("draft", { status: "draft" });
        await rival("draft", "5.00");
        // It is at that price already, or there is none to go by.
        await priced("priced", {}, "4.99");
        await rival("priced", "5.00");
        await priced("nothing");
        await priced("uncoded", { price_currency_code: null });
        await rival("uncoded", "5.00");
        await priced("odd_code", { price_currency_code: "usd" });
        await rival("odd_code", "5.00", { price_currency_code: "usd" });
        await priced("unversioned", { last_stream_version: 0 });
        await rival("unversioned", "5.00");
        await priced("paused", { status: "paused" });
        await rival("paused", "5.00");
        // Stock that is neither held nor listed is to be listed.
        await stock("inv_left", "left", 5);
        await estimate("left", "30.00");
        await hold("inv_left", 1);
        await hold("inv_left", 3, "released");
        await rival("elsewhere", "1.00", { inventory_item_id: "inv_left" });
        await rival("elsewhere", "1.00", { inventory_item_id: "inv_left", status: "draft" });
        await rival("elsewhere", "1.00", { inventory_item_id: "inv_left", status: "paused", quantity_cap: 9 });
        await stock("inv_mixed", "mixed", 1);
        await rival("mixed", "15.00");
        await rival("mixed", "14.00", EUR);
        await offer("mixed", "6.00");
        await stock("inv_euro", "euro", 1);
        await rival("euro", "15.00", EUR);
        await stock("inv_stale", "stale_stock", 1);
        await estimate("stale_stock", "12.00", { currency_code: "EUR", fresh_until: at });
        await rival("stale_stock", "11.00");
        await stock("inv_mixed_offers", "mixed_offers", 1);
        await offer("mixed_offers", "6.00");
        await offer("mixed_offers", "7.00", EUR);
        await stock("inv_disagree", "disagree", 1);
        await estimate("disagree", "12.00", { currency_code: "EUR" });
        await rival("disagree", "11.00");
        await stock("inv_odd_code", "odd_stock", 1);
        await rival("odd_stock", "5.00", { price_currency_code: "usd" });
        await stock("inv_oversold", "oversold", 1);
        await estimate("oversold", "30.00");
        await hold("inv_oversold", 3);
        await stock("inv_listed", "listed", 1);
        await estimate("listed", "30.00");
        await rival("elsewhere", "1.00", { inventory_item_id: "inv_listed" });
        const refreshed = await ask("refresh");
        await ask("refresh", ["rec_named", "rec_too"], "acc_idle");
        await both("b-candidates");
        note("b-result", await state(native, refreshed));
        // How often the lane says how far it has come.
        const progress = await all(
          native,
          `SELECT concat_ws(' ',snapshot->'progress'->>'phase',snapshot->'progress'->>'completed',snapshot->'result'->>'proposedCount',snapshot->'result'->>'noRecommendationCount') AS line
            FROM pricing_recommendation_job_events WHERE job_id=$1 ORDER BY sequence`,
          [refreshed],
        );
        note("b-told", progress.map((row) => String(row.line)).join("; "));
        await gone();
        console.info("b: candidates and their prices");

        // What a recommendation's stream says already decides whether it is
        // proposed again.
        const round = "rec_acc_seller_active_listing_price_update_lst_round";
        const refresh = async (tag: string) => {
          await ask("refresh");
          await both("c-" + tag);
        };
        await priced("round");
        await rival("round", "5.00");
        await refresh("first");
        await refresh("again");
        await project();
        await ask("dismiss", [round]);
        await both("c-dismissed");
        await refresh("dismissed-stays");
        await estimate("round", "12.00");
        await refresh("another-price");
        await stored(round, "pricing.recommendation.applied", { appliedListingId: "lst_round", appliedAt: at });
        await refresh("applied-stays");
        await failed(round);
        await refresh("failed");
        await stored(round, "pricing.recommendation.published", {
          recommendedListAmount: 7,
          reason: "Another's.",
          publishedAt: at,
        });
        await dismissed(round);
        await refresh("published-otherwise");
        await stored(round, "pricing.market-price-snapshot.recorded", {
          catalogItemId: "cat_round",
          sellerAccountId: SELLER,
          marketPriceAmount: 7,
          marketCurrency: "USD",
          observedAt: at,
        });
        await dismissed(round);
        await refresh("market-moved");
        await onBoth("UPDATE pricing_market_listing_inputs SET status='draft' WHERE listing_id='lst_round'");
        await refresh("now-a-draft");
        await gone();
        console.info("c: what a stream says already");

        // A proposal its stream refuses ends the job. Those before it stand.
        await priced("d_1");
        await rival("d_1", "5.00");
        await priced("d_2", { quantity_cap: 0 });
        await rival("d_2", "5.00");
        const uncapped = await ask("refresh");
        await both("d-no-cap");
        note("d-no-cap-says", await state(native, uncapped));
        await gone();
        await priced("d_3", {}, "0.00");
        await rival("d_3", "5.00");
        const free = await ask("refresh", ["rec_named"]);
        await both("d-free");
        note("d-free-says", await state(native, free));
        await open("rec_d");
        const contextless = [await ask("refresh"), await ask("dismiss", ["rec_d"])];
        await onBoth("UPDATE pricing_recommendation_jobs SET event_context=NULL WHERE job_id=ANY($1)", [contextless]);
        await both("d-contextless");
        for (const job of contextless) note("d-contextless-says", await state(native, job));
        note("d-contextless-unit", await unitStates(native, contextless[1]!));
        await gone();
        console.info("d: refusals");

        for (const id of ["rec_open", "rec_tried", "rec_behind", "rec_closed"]) await proposed(id);
        await failed("rec_tried");
        await dismissed("rec_behind");
        await dismissed("rec_closed");
        await proposed("rec_theirs", "acc_rival");
        await page("rec_open");
        await page("rec_tried", "failed");
        await page("rec_behind");
        await page("rec_closed", "dismissed");
        await page("rec_theirs", "proposed", "acc_rival");
        await page("rec_streamless");
        const chosen = ["open", "tried", "behind", "closed", "theirs", "streamless", "unknown"].map(
          (id) => "rec_" + id,
        );
        const dismissal = await ask("dismiss", chosen);
        await both("e-units");
        note("e-states", await unitStates(native, dismissal));
        note("e-says", await state(native, dismissal));
        await gone();
        console.info("e: dismissals");

        // A job is tried ten times.
        const [spent, abandoned, last] = [await ask("refresh"), await ask("refresh"), await ask("refresh")];
        await onBoth("UPDATE pricing_recommendation_jobs SET attempt_count=10 WHERE job_id=$1", [spent]);
        await onBoth(
          "UPDATE pricing_recommendation_jobs SET attempt_count=10,status='running',started_at=created_at,claim_owner_id='lost-worker',claimed_until=created_at WHERE job_id=$1",
          [abandoned],
        );
        await onBoth("UPDATE pricing_recommendation_jobs SET attempt_count=9 WHERE job_id=$1", [last]);
        await both("f-attempts");
        for (const job of [spent, abandoned, last]) note("f-says", await state(native, job));
        // A unit is tried until it ends.
        await open("rec_worn");
        const worn = await ask("dismiss", ["rec_worn"]);
        await onBoth("UPDATE pricing_recommendation_work_units SET attempt_count=10 WHERE job_id=$1", [worn]);
        await both("f-worn-unit");
        note("f-worn-unit-says", await unitStates(native, worn), await state(native, worn));
        // The native lane counts the claims of one that were lost in a row, and ends it at the tenth.
        const lost = ["rec_lost_8", "rec_lost_9"];
        for (const id of lost) await open(id);
        const poisoned = await ask("dismiss", lost);
        await native.query(
          "UPDATE pricing_recommendation_work_units SET state='running',attempt_count=9,claim_owner_id='lost-worker',claim_token='durable-job-claim_lost~'||right(unit_id,1),claimed_until=now()-interval '1 second' WHERE job_id=$1",
          [poisoned],
        );
        note("f-lost-claims", await probe(), await unitStates(native, poisoned), await state(native, poisoned));
        await gone();
        console.info("f: attempts");

        // Another worker's claim is left alone for as long as it lasts, and one
        // unit claimed is as many as the workflow may have.
        await priced("taken");
        await rival("taken", "5.00");
        for (const id of ["rec_first", "rec_second"]) await open(id);
        const taken = await ask("refresh");
        const first = await ask("dismiss", ["rec_first"]);
        await ask("dismiss", ["rec_second"]);
        await onBoth(
          "UPDATE pricing_recommendation_jobs SET status='running',started_at=created_at,attempt_count=1,claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [taken],
        );
        await onBoth("UPDATE pricing_recommendation_jobs SET status='running',started_at=created_at WHERE job_id=$1", [
          first,
        ]);
        await onBoth(
          "UPDATE pricing_recommendation_work_units SET state='running',attempt_count=1,claim_owner_id='other-worker',claim_token='durable-job-claim_other',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
          [first],
        );
        note("g-claimed", await probe(), await ts(), await news());
        await lapse();
        await both("g-lapsed");
        note("g-says", await state(native, taken), await unitStates(native, first));
        await gone();
        console.info("g: claims of another worker");

        // One that finds nothing to apply asks Marketplace for nothing. What it asks otherwise has a spec of
        // its own among the worker's.
        await ask("apply", ["rec_unknown"]);
        await both("h-apply");
        await gone();
        console.info("h: nothing to apply");

        // A stream that moved meanwhile costs an attempt, and the next one decides on
        // what the stream says now.
        await priced("round");
        await rival("round", "5.00");
        await ask("refresh");
        await both("i-first");
        const moved = await ask("refresh");
        note("i-raced", await raced(native, round, () => probe()), await state(native, moved));
        await raced(inc, round, () => ts());
        await lapse([native]);
        note("i-again", await probe(), await state(native, moved), await facts(native));
        await parity(false);
        await gone();
        console.info("i: a stream that moved meanwhile");

        // A refresh that outlasts its slice waits for the lane's next pass, whoever
        // makes it, on the attempt it was claimed with. The incumbent leaves it to it.
        await batch(25);
        const long = await ask("refresh");
        await hinder("PERFORM pg_sleep(0.6)");
        note("k-parked", await probe(), await state(native, long), await facts(native), await ts(native, control));
        note("k-resumed", await probe({ owner: "another-worker" }), await state(native, long));
        note("k-done", await probe(), await state(native, long), await facts(native), await ts());
        await unhinder();
        await parity();
        await gone();
        console.info("k: a refresh of several passes");

        // A worker told to stop gives its job back with the attempt refunded, once
        // what it had begun is saved, and takes no other unit.
        await batch(12);
        await hinder("PERFORM pg_sleep(0.2)");
        const halted = await ask("refresh");
        const stopping = start();
        await saved(halted, 1);
        stopping.stop();
        note("l-stopped", await stopping.receipt(), await state(native, halted), await facts(native));
        note("l-waits", await probe());
        await lapse([native]);
        note("l-finished", await probe(), await state(native, halted), await facts(native), await ts());
        await parity(false);
        await gone();
        await unhinder();
        for (const id of ["rec_one", "rec_two"]) await open(id);
        const pair = await ask("dismiss", ["rec_one", "rec_two"]);
        await hinder("PERFORM pg_sleep(1)");
        const between = start();
        await until("a unit under way", asleep);
        between.stop();
        note("l-stopped-between", await between.receipt(), await unitStates(native, pair));
        note("l-units-finished", await probe(), await unitStates(native, pair), await ts());
        await unhinder();
        await parity();
        await gone();
        console.info("l: a worker that stops");

        // A worker that dies keeps the lease and its claim until they expire, and
        // the next goes on from what it saved, on another attempt.
        await batch(12);
        await hinder("PERFORM pg_sleep(0.2)");
        const orphan = await ask("refresh");
        const dying = start();
        await saved(orphan, 1);
        await dying.crash();
        await until("the end of its session", async () => !(await busy(`usename='${roles[0]}'`)));
        note("m-crashed", await state(native, orphan), await facts(native), await probe({ owner: "another-worker" }));
        await control.query("UPDATE platform_control_leases SET expires_at=now()");
        note("m-still-claimed", await probe(), await ts(native, control));
        await lapse([native]);
        note("m-finished", await probe(), await state(native, orphan), await facts(native), await ts());
        await parity(false);
        await gone();
        console.info("m: a worker that died");

        // Another worker takes the claim while the lane is at its second
        // transaction. That one stands and the lane writes nothing more.
        await batch(12);
        const stolen = await ask("refresh");
        const robbed = start();
        await saved(stolen, 1);
        await until("its second transaction", asleep);
        const thief = await native.connect();
        try {
          await thief.query("BEGIN");
          await thief.query("LOCK TABLE pricing_recommendation_jobs IN EXCLUSIVE MODE");
          await thief.query(
            "UPDATE pricing_recommendation_jobs SET claim_owner_id='other-worker',claimed_until=now()+interval '1 hour' WHERE job_id=$1",
            [stolen],
          );
          await thief.query("COMMIT");
        } finally {
          thief.release();
        }
        note("n-robbed", await robbed.receipt(), await state(native, stolen), await facts(native));
        await lapse([native]);
        note("n-finished", await probe(), await state(native, stolen), await facts(native), await ts());
        await parity(false);
        await gone();
        await unhinder();
        console.info("n: a claim taken over");

        // Another worker takes the lane's lease. What was under way is undone.
        await batch(12);
        await hinder("PERFORM pg_sleep(0.3)");
        const outlived = await ask("refresh");
        const deposed = start();
        await saved(outlived, 1);
        await control.query("UPDATE platform_control_lease_fencing_tokens SET fencing_token=fencing_token+1");
        await control.query(
          "UPDATE platform_control_leases SET owner_id='other-worker',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
        );
        note("o-deposed", await deposed.receipt(), await state(native, outlived), await facts(native));
        await control.query("DELETE FROM platform_control_leases");
        await lapse([native]);
        note("o-finished", await probe(), await state(native, outlived), await facts(native), await ts());
        await parity(false);
        await gone();
        await unhinder();
        console.info("o: a lease taken over");

        // What passes is tried again after a wait, and other work goes on meanwhile. What the
        // database refuses for good fails in the lane's own words.
        await priced("round");
        await rival("round", "5.00");
        await open("rec_p");
        const hinderedUnit = await ask("dismiss", ["rec_p"]);
        await hinder("RAISE EXCEPTION 'out of the way' USING ERRCODE='55P03'");
        note("p-passing-unit", await probe(), await unitStates(native, hinderedUnit));
        await native.query("UPDATE pricing_recommendation_work_units SET updated_at=now()+interval '1 hour'");
        const hindered = await ask("refresh");
        note("p-passing-job", await probe(), await state(native, hindered), await unitStates(native, hinderedUnit));
        await native.query(
          "UPDATE pricing_recommendation_jobs SET next_eligible_at=now()+interval '1 hour' WHERE status='queued'",
        );
        note("p-waiting", await probe());
        await lapse([native]);
        note("p-passing-again", await probe(), await state(native, hindered), await unitStates(native, hinderedUnit));
        await unhinder();
        await lapse([native]);
        note("p-passed", await probe(), await state(native, hindered), await unitStates(native, hinderedUnit));
        await gone();
        await priced("round");
        await rival("round", "5.00");
        await open("rec_p");
        const refused = await ask("refresh");
        const refusedUnit = await ask("dismiss", ["rec_p"]);
        await hinder("RAISE EXCEPTION 'never'", [native, inc]);
        note(
          "p-refused",
          await probe(),
          await state(native, refused),
          await unitStates(native, refusedUnit),
          await state(native, refusedUnit),
        );
        await ts();
        await unhinder([native, inc]);
        await parity(false);
        await gone();
        const sellerless = await ask("refresh");
        await onBoth("UPDATE pricing_recommendation_jobs SET payload=payload-'accountId' WHERE job_id=$1", [
          sellerless,
        ]);
        note("p-no-seller", await probe(), await state(native, sellerless));
        await ts();
        await parity(false);
        await gone();
        // Nor is a stored fact that cannot be read ever read, so neither waits for that.
        const unread = "rec_acc_seller_active_listing_price_update_lst_unread";
        await priced("unread");
        await rival("unread", "5.00");
        await open(unread);
        const unreadUnit = await ask("dismiss", [unread]);
        const unreadable = await ask("refresh");
        await native.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{marketPriceAmount}','1e400') WHERE stream_id=$1",
          [stream(unread)],
        );
        note("p-unreadable", await probe(), await state(native, unreadable), await unitStates(native, unreadUnit));
        await gone();
        console.info("p: what the database refuses");

        // Those who wait for a job hear of each step from either. Nobody hears of
        // the commits: Pricing is no wake context.
        await priced("round");
        await rival("round", "5.00");
        await open("rec_q");
        await ask("refresh");
        await ask("dismiss", ["rec_q"]);
        await drainWakes();
        note("q-woke", await probe());
        const woken = await drainWakes();
        note("q-incumbent", await ts());
        expect(woken).toEqual(await drainWakes());
        note("q-wakes", ...channels.map((channel) => `${woken.filter((wake) => wake.channel === channel).length}`));
        await parity();
        await gone();
        console.info("q: wakes");

        // Both workers know the lane during a handover, and one has it at a time.
        await batch(12);
        await hinder("PERFORM pg_sleep(0.3)");
        await ask("refresh");
        const turn = start();
        await until("its turn", asleep);
        note(
          "r-meanwhile",
          await probe({ owner: "another-worker" }),
          await ts(native, control, { worker: "another-worker" }),
        );
        note("r-turn", await turn.receipt(), await ts());
        await parity();
        await gone();
        // What a stopped incumbent had proposed is not proposed again.
        await batch(12);
        const handed = await ask("refresh");
        const stop = new AbortController();
        const partial = ts(native, control, { signal: stop.signal });
        await saved(handed, 1);
        stop.abort();
        note("r-incumbent-stopped", await partial);
        await quiet();
        await lapse([native]);
        note("r-native-finished", await probe(), await state(native, handed), await facts(native), await ts());
        await parity(false);
        await gone();
        await unhinder();
        // A claim the native lane left is the incumbent's once it expired.
        await batch(25);
        const returned = await ask("refresh");
        await hinder("PERFORM pg_sleep(0.6)");
        note("r-parked", await probe(), await state(native, returned));
        await unhinder();
        await lapse([native]);
        note("r-handed-back", await ts(native, control), await state(native, returned), await probe());
        await gone();
        console.info("r: handover and handback");

        expect(await schedules(control)).toEqual([{ runner_name: lane, interval_ms: 1, on_interval: true }]);
        expect(await schedules(otherControl)).toEqual([]);
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native pass took, worked through, changed and could not do; what the
// incumbent processed; what the native lane appended.
const RECEIPTS: string[] = [
  "a-contended=contended | contended",
  "a-idle=ran 0 0 0 0 | processed 0 | ",
  "a-interval=ran 0 0 0 0 | not due | not due",
  "a-due-again=ran 0 0 0 0 | processed 0 | ",
  "b-candidates=ran 2 2 2 0 | processed 2 | active lst_b_16_x proposed 4.99; active lst_estimate proposed 11.99; active lst_float proposed 1.12; active lst_floor proposed 0.01; active lst_foreign proposed 7; active lst_largest proposed 9999999999.98; active lst_lower_case proposed 11.99; active lst_offers proposed 8; active lst_rivals proposed 19.99; active lst_rivals_own proposed 19.99; active lst_stale proposed 8.99; active lst_whole proposed 8; draft create inv_euro proposed 14.99; draft create inv_left proposed 29.99 x2; draft create inv_mixed proposed 6; draft create inv_stale proposed 10.99; draft lst_draft proposed 4.99",
  'b-result=completed completed 0/0 attempt 1 {"proposedCount": 17, "noRecommendationCount": 7}',
  "b-told=queued 0; queued 0; processing 0; processing 1 1 0; processing 11 9 2; processing 21 15 5; completed 0 17 7",
  "c-first=ran 1 1 1 0 | processed 1 | active lst_round proposed 4.99",
  "c-again=ran 1 1 1 0 | processed 1 | active lst_round proposed 4.99",
  "c-dismissed=ran 1 1 1 0 | processed 1 | active lst_round dismissed",
  "c-dismissed-stays=ran 1 1 1 0 | processed 1 | ",
  "c-another-price=ran 1 1 1 0 | processed 1 | active lst_round proposed 11.99",
  "c-applied-stays=ran 1 1 1 0 | processed 1 | ",
  "c-failed=ran 1 1 1 0 | processed 1 | active lst_round proposed 11.99",
  "c-published-otherwise=ran 1 1 1 0 | processed 1 | active lst_round proposed 11.99",
  "c-market-moved=ran 1 1 1 0 | processed 1 | active lst_round proposed 11.99",
  "c-now-a-draft=ran 1 1 1 0 | processed 1 | draft lst_round proposed 11.99",
  "d-no-cap=ran 1 0 0 1 | processed 1 | active lst_d_1 proposed 4.99",
  'd-no-cap-says=failed failed 0/0 attempt 1 We couldn\'t finish refreshing these. Try again. {"proposedCount": 1, "noRecommendationCount": 0}',
  "d-free=ran 1 0 0 1 | processed 1 | ",
  "d-free-says=failed failed 0/1 attempt 1 We couldn't finish refreshing these. Try again.",
  "d-contextless=ran 2 0 0 2 | processed 2 | ",
  "d-contextless-says=failed failed 0/0 attempt 1 We couldn't finish refreshing these. Try again.",
  'd-contextless-says=completed completed 1/1 attempt 0 {"failedCount": 1, "dismissedCount": 0}',
  "d-contextless-unit=rec_d failed attempt 1 failed We couldn't dismiss this one. Try again.",
  "e-units=ran 7 6 3 1 | processed 7 | rec_open dismissed; rec_tried dismissed",
  "e-states=rec_behind completed attempt 1 dismissed; rec_closed skipped attempt 1 skipped; rec_open completed attempt 1 dismissed; rec_streamless failed attempt 1 failed We couldn't dismiss this one. Try again.; rec_theirs skipped attempt 1 skipped; rec_tried completed attempt 1 dismissed; rec_unknown skipped attempt 1 skipped",
  'e-says=completed completed 7/7 attempt 0 {"failedCount": 1, "dismissedCount": 3, "alreadyHandledCount": 3}',
  "f-attempts=ran 3 1 1 2 | processed 1 | ",
  "f-says=failed queued 0/0 attempt 10 Durable job retry attempts exhausted.",
  "f-says=failed queued 0/0 attempt 10 Durable job retry attempts exhausted.",
  'f-says=completed completed 0/0 attempt 10 {"proposedCount": 0, "noRecommendationCount": 0}',
  "f-worn-unit=ran 1 1 1 0 | processed 1 | rec_worn dismissed",
  'f-worn-unit-says=rec_worn completed attempt 11 dismissed | completed completed 1/1 attempt 0 {"dismissedCount": 1}',
  'f-lost-claims=ran 2 1 1 1 | rec_lost_8 completed attempt 10 dismissed; rec_lost_9 failed attempt 10 failed We couldn\'t dismiss this one. Try again. | completed completed 2/2 attempt 0 {"failedCount": 1, "dismissedCount": 1}',
  "g-claimed=ran 0 0 0 0 | processed 0 | ",
  "g-lapsed=ran 3 3 3 0 | processed 3 | active lst_taken proposed 4.99; rec_first dismissed; rec_second dismissed",
  'g-says=completed completed 0/0 attempt 2 {"proposedCount": 1, "noRecommendationCount": 0} | rec_first completed attempt 2 dismissed',
  "h-apply=ran 1 1 1 0 | processed 1 | ",
  "i-first=ran 1 1 1 0 | processed 1 | active lst_round proposed 4.99",
  "i-raced=ran 1 0 0 1 | queued processing 0/0 attempt 1 for 1s",
  'i-again=ran 1 1 1 0 | completed completed 0/0 attempt 2 {"proposedCount": 1, "noRecommendationCount": 0} | 2 facts on 1 streams',
  'k-parked=ran 1 1 1 0 | running processing 11/25 attempt 1 parked {"proposedCount": 11, "noRecommendationCount": 0} | 11 facts on 11 streams | processed 0',
  'k-resumed=ran 1 1 1 0 | running processing 21/25 attempt 1 parked {"proposedCount": 21, "noRecommendationCount": 0}',
  'k-done=ran 1 1 1 0 | completed completed 0/0 attempt 1 {"proposedCount": 25, "noRecommendationCount": 0} | 25 facts on 25 streams | processed 1',
  'l-stopped=ran 1 1 1 0 | queued processing 11/12 attempt 0 for 10s {"proposedCount": 11, "noRecommendationCount": 0} | 11 facts on 11 streams',
  "l-waits=ran 0 0 0 0",
  'l-finished=ran 1 1 1 0 | completed completed 0/0 attempt 1 {"proposedCount": 12, "noRecommendationCount": 0} | 12 facts on 12 streams | processed 1',
  "l-stopped-between=ran 1 1 1 0 | rec_one completed attempt 1 dismissed; rec_two queued attempt 0",
  "l-units-finished=ran 1 1 1 0 | rec_one completed attempt 1 dismissed; rec_two completed attempt 1 dismissed | processed 2",
  'm-crashed=running processing 1/12 attempt 1 claimed {"proposedCount": 1, "noRecommendationCount": 0} | 1 facts on 1 streams | contended',
  "m-still-claimed=ran 0 0 0 0 | processed 0",
  'm-finished=ran 1 1 1 0 | completed completed 0/0 attempt 2 {"proposedCount": 12, "noRecommendationCount": 0} | 12 facts on 12 streams | processed 1',
  'n-robbed=ran 1 0 0 0 | running processing 11/12 attempt 1 claimed {"proposedCount": 11, "noRecommendationCount": 0} | 11 facts on 11 streams',
  'n-finished=ran 1 1 1 0 | completed completed 0/0 attempt 2 {"proposedCount": 12, "noRecommendationCount": 0} | 12 facts on 12 streams | processed 1',
  'o-deposed=lease lost | running processing 1/12 attempt 1 claimed {"proposedCount": 1, "noRecommendationCount": 0} | 1 facts on 1 streams',
  'o-finished=ran 1 1 1 0 | completed completed 0/0 attempt 2 {"proposedCount": 12, "noRecommendationCount": 0} | 12 facts on 12 streams | processed 1',
  "p-passing-unit=ran 1 0 0 1 | rec_p queued attempt 1",
  "p-passing-job=ran 1 0 0 1 | queued processing 0/0 attempt 1 for 1s | rec_p queued attempt 1",
  "p-waiting=ran 0 0 0 0",
  "p-passing-again=ran 2 0 0 2 | queued processing 0/0 attempt 2 for 2s | rec_p queued attempt 2",
  'p-passed=ran 2 2 2 0 | completed completed 0/0 attempt 3 {"proposedCount": 1, "noRecommendationCount": 0} | rec_p completed attempt 3 dismissed',
  'p-refused=ran 2 0 0 2 | failed failed 0/0 attempt 1 We couldn\'t finish refreshing these. Try again. | rec_p failed attempt 1 failed We couldn\'t dismiss this one. Try again. | completed completed 1/1 attempt 0 {"failedCount": 1, "dismissedCount": 0}',
  "p-no-seller=ran 1 0 0 1 | failed failed 0/0 attempt 1 We couldn't finish refreshing these. Try again.",
  "p-unreadable=ran 2 0 0 2 | failed failed 0/0 attempt 1 We couldn't finish refreshing these. Try again. | rec_acc_seller_active_listing_price_update_lst_unread failed attempt 1 failed We couldn't dismiss this one. Try again.",
  "q-woke=ran 2 2 2 0",
  "q-incumbent=processed 2",
  "q-wakes=0 | 6",
  "r-meanwhile=contended | contended",
  "r-turn=ran 1 1 1 0 | processed 1",
  "r-incumbent-stopped=processed 0",
  'r-native-finished=ran 1 1 1 0 | completed completed 0/0 attempt 2 {"proposedCount": 12, "noRecommendationCount": 0} | 12 facts on 12 streams | processed 1',
  'r-parked=ran 1 1 1 0 | running processing 11/25 attempt 1 parked {"proposedCount": 11, "noRecommendationCount": 0}',
  'r-handed-back=processed 1 | completed completed 0/0 attempt 2 {"proposedCount": 25, "noRecommendationCount": 0} | ran 0 0 0 0',
];

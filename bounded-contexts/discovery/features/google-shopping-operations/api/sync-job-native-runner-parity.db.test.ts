import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPostgresPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import { module as discoveryModule } from "../../../index";
import { createGoogleShoppingScheduledRunners } from "../../../support/runtime-support/google-shopping-worker-jobs";
import {
  all,
  counts,
  jobConfiguration,
  leased,
  schedules,
  setUpJob,
  withNativeJob,
  type JobFixture,
} from "../../../tests/test-support/native-job-parity.test-support";
import type { GoogleShoppingSyncMerchantClient } from "./sync-job";

const names = {
  maintenance: "discovery.google-shopping-maintenance",
  diagnostics: "discovery.google-shopping-diagnostics",
} as const;
type Job = keyof typeof names;
const channel = "discovery_google_shopping_sync_job_events";
const target = "google_shopping_sync_target_writer";
const fixture: JobFixture = {
  name: "discovery_google_shopping_sync_runner_parity",
  comment: "google-shopping-sync-runner-parity",
  variables: "GOOGLE_SHOPPING_SYNC_RUNNER",
  target,
  lease: "google_shopping_sync_lease_writer",
  schemas: {
    control: "google_shopping_sync_control",
    incumbent: "google_shopping_sync_incumbent",
    incumbentControl: "incumbent_control",
  },
  grants: `GRANT SELECT ON discovery_google_shopping_feed_rows TO ${target};
    GRANT SELECT,INSERT ON discovery_google_shopping_sync_jobs TO ${target};
    GRANT INSERT ON discovery_google_shopping_sync_job_events TO ${target}`,
};

const settings = {
  mode: "dry-run" as "dry-run" | "live",
  maintenanceBatchSize: 100,
  refreshWindowDays: 25,
  diagnosticsBatchSize: 100,
  interval: 86_400_000,
};
type Settings = typeof settings;

/** The worker's own scheduled runner of the job, over these tables and control plane. */
function incumbent(job: Job, tables: PgTransactionalPool, control: PgTransactionalPool, given: Settings) {
  const runners = createGoogleShoppingScheduledRunners({
    services: { discovery: discoveryModule.createServices(createProjectionAwarePool(tables), {}) },
    config: {
      googleMerchant: { syncEnabled: true, dryRun: given.mode === "dry-run" },
      googleShoppingMaintenanceIntervalMs: given.interval,
      googleShoppingMaintenanceBatchSize: given.maintenanceBatchSize,
      googleShoppingRefreshWindowDays: given.refreshWindowDays,
      googleShoppingDiagnosticsIntervalMs: given.interval,
      googleShoppingDiagnosticsBatchSize: given.diagnosticsBatchSize,
      googleShoppingDiagnosticsPreviousIssueChunkSize: 100,
      workerId: "google-shopping-sync-incumbent",
      leaseTtlMs: 20_000,
    },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual(
    Object.values(names).map((name) => ({ name, kind: "job", leaseName: undefined })),
  );
  return runners.find(({ name }) => name === names[job])!;
}

/** A row Google was sent thirty days ago and accepted then, but for what a test says of it. Times are days ago. */
type Row = Readonly<{
  id: string;
  listing?: string;
  eligibility?: string;
  tombstone?: string;
  hash?: string | null;
  sent?: string | null;
  submitted?: number | null;
  accepted?: number | null;
  deleted?: number | null;
  updated?: number;
}>;
const gone = { tombstone: "tombstoned" };
const barred = { eligibility: "excluded" };
const minute = 1 / 1_440;

async function put(db: PgQueryable, rows: readonly Row[], now: number) {
  await db.query("DELETE FROM discovery_google_shopping_sync_jobs");
  await db.query("DELETE FROM discovery_google_shopping_feed_rows");
  const at = (days: number | null) => (days === null ? null : new Date(now - days * 86_400_000).toISOString());
  await db.query(
    `INSERT INTO discovery_google_shopping_feed_rows (row_id,listing_id,account_id,catalog_catalog_item_id,product_id,merchant_offer_id,external_seller_id,canonical_url,
        target_country,content_language,payload,payload_hash,eligibility_status,tombstone_status,last_submitted_payload_hash,last_submitted_at,last_accepted_at,delete_submitted_at,updated_at)
      SELECT id,listing,'acc_1','item_1','product_1','offer-'||id,'seller_1','https://marketplace.chasesets.test/listings/'||id,
        'US','en',jsonb_build_object('offerId','offer-'||id),hash,eligibility,tombstone,sent,submitted,accepted,deleted,updated
      FROM jsonb_to_recordset($1::jsonb) AS given (id text,listing text,hash text,eligibility text,tombstone text,sent text,
        submitted timestamptz,accepted timestamptz,deleted timestamptz,updated timestamptz)`,
    [
      JSON.stringify(
        rows.map((row) => ({
          id: row.id,
          listing: row.listing ?? row.id,
          hash: row.hash === undefined ? "hash" : row.hash,
          eligibility: row.eligibility ?? "eligible",
          tombstone: row.tombstone ?? "live",
          sent: row.sent === undefined ? "hash" : row.sent,
          submitted: at(row.submitted === undefined ? 30 : row.submitted),
          accepted: at(row.accepted === undefined ? 30 : row.accepted),
          deleted: at(row.deleted ?? null),
          updated: at(row.updated ?? 1),
        })),
      ),
    ],
  );
}

// Every column of each job and of its events. A name or a time differs, so it is judged in its own runtime.
const jobsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(job)-ARRAY['job_id','claimed_until','next_eligible_at','created_at','started_at','completed_at','updated_at'] AS job,
        job_id~'^job_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' AS named,
        created_at BETWEEN now()-interval '10 minutes' AND now() AS recent,next_eligible_at=created_at AS eligible_at_once,
        updated_at=created_at AS untouched,claimed_until IS NULL AS unclaimed,started_at IS NULL AS unstarted,completed_at IS NULL AS uncompleted
        FROM discovery_google_shopping_sync_jobs AS job ORDER BY created_at,job_id`,
  );
const eventsOf = (db: PgQueryable) =>
  all(
    db,
    `SELECT event.sequence,event.event_name,event.snapshot-ARRAY['jobId','createdAt','startedAt','completedAt','updatedAt'] AS snapshot,
        event.snapshot->>'jobId'=job.job_id AS own,
        event.snapshot->>'createdAt'=to_char(job.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
        event.snapshot->>'updatedAt'=event.snapshot->>'createdAt' AS untouched,event.created_at=job.created_at AS together,
        event.snapshot->'startedAt'='null' AS unstarted,event.snapshot->'completedAt'='null' AS uncompleted
        FROM discovery_google_shopping_sync_job_events AS event JOIN discovery_google_shopping_sync_jobs AS job USING (job_id)
        ORDER BY job.created_at,job_id,event.sequence`,
  );
const feedOf = (db: PgQueryable) =>
  all(
    db,
    "SELECT to_jsonb(feed)-'created_at' AS feed FROM discovery_google_shopping_feed_rows AS feed ORDER BY row_id",
  );

/** Each job there is, with - behind a listing to clean up and + behind one to refresh. */
async function state(db: PgQueryable) {
  const jobs = await all(
    db,
    "SELECT job_kind,status,payload,progress FROM discovery_google_shopping_sync_jobs ORDER BY created_at,job_id",
  );
  return jobs
    .map(({ job_kind, status, payload, progress }) => {
      const { mode, batchSize, listingIds, reasonsByListingId } = payload as {
        mode: string;
        batchSize: number;
        listingIds?: string[];
        reasonsByListingId?: Record<string, string[]>;
      };
      const { completed, total } = progress as { completed: number; total: number };
      const marks: Record<string, string> = { "stale-cleanup": "-", "scheduled-refresh": "+" };
      const named = listingIds?.map((id) => id + reasonsByListingId![id]!.map((reason) => marks[reason]).join(""));
      const shown = named && named.length > 20 ? [named[0], "...", named.at(-1)] : (named ?? []);
      return [job_kind, mode, status, `${completed}/${total} by ${batchSize}`, ...shown].join(" ");
    })
    .join("; ");
}

const config = jobConfiguration(fixture);
it.skipIf(!config)(
  "queues Google Shopping maintenance and diagnostics natively with the incumbent's jobs, events, notifications, refusals and handback",
  async () => {
    if (!config) throw new Error("missing Google Shopping sync fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, logins } = await setUpJob(pools.admin, fixture, config);
      const sides = [native, inc];
      const rows = async (...given: Row[]) => {
        const now = Date.now();
        for (const db of sides) await put(db, given, now);
      };
      const onBoth = async (sql: string) => {
        for (const db of sides) await db.query(sql);
      };

      // Notifications arrive in the order of their commits, so those before this one have arrived with it.
      const heard: { payload?: { jobId: string }; drain?: number; emittedAt?: string }[] = [];
      let wake = () => {};
      listener.on("notification", (message) => {
        heard.push(JSON.parse(message.payload ?? "null") as (typeof heard)[number]);
        wake();
      });
      await listener.query("LISTEN " + channel);
      let drains = 0;
      /** What the runtime of these tables notified since the last look, its jobs by their place. */
      const signals = async (db: PgQueryable) => {
        const drain = ++drains;
        await native.query("SELECT pg_notify($1,$2)", [channel, JSON.stringify({ drain })]);
        while (!heard.some((message) => message.drain === drain))
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        const ids = await all(db, "SELECT job_id FROM discovery_google_shopping_sync_jobs ORDER BY created_at,job_id");
        return heard
          .splice(0)
          .filter((message) => message.drain === undefined)
          .map(({ emittedAt, payload, ...message }) => ({
            ...message,
            payload: { ...payload, jobId: ids.findIndex(({ job_id }) => job_id === payload?.jobId) },
            iso: new Date(String(emittedAt)).toISOString() === emittedAt,
          }));
      };

      const ts = async (job: Job, given: Partial<Settings> = {}, db = inc, c = otherControl) => {
        const runner = incumbent(job, db, c, { ...settings, ...given });
        try {
          const ran = await leased(c, "job:" + names[job], "google-shopping-sync-incumbent", () =>
            runner.runOnce({} as never),
          );
          return ran ? `processed ${ran.done.processed}` : "contended";
        } catch {
          return "failed";
        }
      };
      async function parity() {
        for (const read of [jobsOf, eventsOf, feedOf, counts]) expect(await read(native)).toEqual(await read(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      const receipts: string[] = [];
      const note = (tag: string, ...parts: unknown[]) => {
        receipts.push(`${tag}=${parts.join(" | ")}`.trim());
        console.info(receipts.at(-1));
      };
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      const sample = { ...settings, job: "maintenance" };
      await withNativeJob(fixture, config, logins, { input: sample, secrets: [] }, async (probe) => {
        const run = (job: Job, given: Partial<Settings> = {}) => probe.run({ ...settings, ...given, job });
        // The native job and the incumbent's over the same rows, each telling the same.
        const both = async (tag: string, job: Job, given: Partial<Settings> = {}) => {
          const ran = await run(job, given);
          const told = await signals(native);
          const processed = await ts(job, given);
          expect(told, tag).toEqual(await signals(inc));
          note(tag, ran, processed, told.length, await state(native));
          await parity();
        };
        const again = async (tag: string, job: Job, given?: Partial<Settings>) => {
          await comeDue();
          await both(tag, job, given);
        };
        /** Where they differ, only the native job runs. */
        const alone = async (tag: string, job: Job = "maintenance", given?: Partial<Settings>) =>
          note(tag, await run(job, given), (await signals(native)).length, await state(native));

        // One worker runs each job at a time, at most once in its interval. No row is nothing to queue.
        const other = await leased(control, "job:" + names.maintenance, "another-worker", () => run("maintenance"));
        note("a-contended", other!.done);
        for (const job of ["maintenance", "diagnostics"] as const) {
          await both(`a-${job}-empty`, job);
          await both(`a-${job}-again`, job);
        }
        note("a-shorter", await run("maintenance", { interval: 60_000 }));
        await parity();
        console.info("a: schedule");

        // Which rows are due, by what Google was last told of each and when.
        await rows(
          { id: "refresh-accepted" },
          { id: "refresh-submitted", accepted: null },
          { id: "refresh-accepted-before", submitted: 1 },
          { id: "refresh-changed", hash: "newer" },
          { id: "fresh-accepted", accepted: 1 },
          { id: "fresh-both", accepted: 1, submitted: 1 },
          { id: "fresh-submitted", accepted: null, submitted: 1 },
          { id: "without-times", accepted: null, submitted: null },
          { id: "without-hash", hash: null },
          { id: "never-sent", sent: null },
          { id: "cleanup-gone", ...gone },
          { id: "cleanup-barred", ...barred },
          { id: "cleanup-barred-fresh", ...barred, accepted: 1, submitted: 1, hash: null },
          { id: "cleanup-both", ...gone, ...barred, accepted: null, submitted: null },
          { id: "gone-never-sent", ...gone, sent: null },
          { id: "gone-deleted", ...gone, deleted: 2 },
          { id: "barred-deleted", ...barred, deleted: 2 },
          { id: "live-deleted", deleted: 2 },
        );
        await again("b-which", "maintenance");
        // Queued again: neither runtime looks for a job that still waits.
        await again("b-which-again", "maintenance", { mode: "live" });
        await rows(
          { id: "r3", accepted: 40 },
          { id: "r1", accepted: 40 },
          { id: "r2", accepted: 50 },
          { id: "r4", accepted: null, submitted: 45 },
          { id: "c3", ...gone, updated: 5 },
          { id: "c1", ...barred, updated: 5 },
          { id: "c2", ...gone, updated: 9 },
        );
        await again("b-order", "maintenance");
        console.info("b: due rows");

        // Clean-up first, then refreshes for what is left of the limit.
        for (const [tag, maintenanceBatchSize] of [
          ["c-five", 5],
          ["c-three", 3],
          ["c-two-and-most", 2.9],
          ["c-part", 0.4],
          ["c-thousand", 1_000],
        ] as const) {
          await onBoth("DELETE FROM discovery_google_shopping_sync_jobs");
          await again(tag, "maintenance", { maintenanceBatchSize });
        }
        await rows(
          { id: "w1", accepted: 1 + minute },
          { id: "w2", accepted: 2 - minute },
          { id: "w24", accepted: 25 - minute },
          { id: "w25", accepted: 25 + minute },
          { id: "w60", accepted: 60 + minute },
        );
        for (const [tag, refreshWindowDays] of [
          ["c-window", 25],
          ["c-window-sixty", 60],
          ["c-window-part", 0.9],
          ["c-window-one-and-most", 1.9],
          ["c-window-long", 20_000],
        ] as const) {
          await onBoth("DELETE FROM discovery_google_shopping_sync_jobs");
          await again(tag, "maintenance", { refreshWindowDays });
        }
        // Names that JavaScript or JSON could treat differently.
        await rows(
          ...["__proto__", "constructor", "10", "9", 'a "quoted" \\ name', "ピカチュウ 😀", "\u0001\u2028"].map(
            (listing, i) => ({ id: `n${i}`, listing, ...(i % 2 ? gone : {}) }),
          ),
        );
        await again("c-names", "maintenance", { mode: "live" });
        const [{ job }] = (await jobsOf(native)) as [{ job: { payload: { listingIds: string[] } } }];
        expect([...job.payload.listingIds].sort()).toEqual(
          (await all(native, "SELECT listing_id FROM discovery_google_shopping_feed_rows"))
            .map(({ listing_id }) => listing_id)
            .sort(),
        );
        console.info("c: limits, windows and names");

        // Every row Google was sent and still has, whatever became of it.
        await rows({ id: "d1", sent: null }, { id: "d2", ...gone, deleted: 1 });
        await again("d-none", "diagnostics");
        await rows(
          { id: "d1", sent: null },
          { id: "d2", ...gone, deleted: 1 },
          { id: "d3" },
          { id: "d4", ...gone },
          { id: "d5", ...barred, submitted: null, accepted: null },
        );
        await again("d-some", "diagnostics");
        for (const [tag, given] of [
          ["d-live", { mode: "live" }],
          ["d-part", { diagnosticsBatchSize: 0.4 }],
          ["d-thousand", { diagnosticsBatchSize: 1_000 }],
          ["d-seven-and-most", { diagnosticsBatchSize: 7.9 }],
        ] as [string, Partial<Settings>][]) {
          await onBoth("DELETE FROM discovery_google_shopping_sync_jobs");
          await again(tag, "diagnostics", given);
        }
        console.info("d: diagnostics");

        // Rows that cannot be read, and a job or an event the database refuses, queue and tell nothing.
        await rows({ id: "e1" }, { id: "e2", ...gone });
        await onBoth("ALTER TABLE discovery_google_shopping_feed_rows RENAME TO away");
        for (const job of ["maintenance", "diagnostics"] as const) {
          await comeDue();
          note(`e-unreadable-${job}`, await run(job), await ts(job), await state(native));
        }
        await onBoth("ALTER TABLE away RENAME TO discovery_google_shopping_feed_rows");
        for (const table of ["discovery_google_shopping_sync_jobs", "discovery_google_shopping_sync_job_events"]) {
          await onBoth(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
            CREATE TRIGGER refuse BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`);
          await again(`e-refused-${table.endsWith("jobs") ? "job" : "event"}`, "maintenance");
          await onBoth("DROP FUNCTION refuse() CASCADE");
        }
        await again("e-accepted", "maintenance");
        await again("e-accepted-diagnostics", "diagnostics");
        console.info("e: refusals");

        /** Runs `work` while the native job waits to store what it found. */
        const whileStoring = async (work: () => Promise<unknown> | void) => {
          const holder = await native.connect();
          await holder.query("BEGIN");
          await holder.query("LOCK TABLE discovery_google_shopping_sync_jobs IN SHARE MODE");
          await comeDue();
          const ran = run("maintenance");
          try {
            const waiting = "SELECT FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'";
            while (!(await all(native, waiting, [target])).length) await delay(20);
            await work();
          } finally {
            await holder.query("ROLLBACK");
            holder.release();
          }
          return ran;
        };
        const left = async (tag: string, ran: string) => {
          // The server notices a process that died only when it answers it.
          while ((await all(native, "SELECT FROM pg_stat_activity WHERE usename=$1", [target])).length) await delay(20);
          note(tag, ran, (await signals(native)).length, await state(native));
        };
        // Another worker takes the lease, or the process dies, before the job is stored: nothing is, and
        // the next interval queues it.
        await rows({ id: "f1" }, { id: "f2", ...gone });
        await left(
          "f-taken",
          await whileStoring(async () => {
            await control.query("UPDATE platform_control_leases SET owner_id='another-worker'");
            // Longer than it takes to find out.
            await delay(2_500);
          }),
        );
        await control.query("DELETE FROM platform_control_leases");
        await alone("f-taken-same-interval");
        await comeDue();
        await alone("f-taken-next");
        await rows({ id: "f1" }, { id: "f2", ...gone });
        await left("f-crashed", await whileStoring(probe.crash));
        await alone("f-still-leased");
        await control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'");
        await alone("f-crashed-same-interval");
        await comeDue();
        await alone("f-crashed-next");
        // The incumbent waits for a lock without end; a native statement does so for ten seconds.
        await rows({ id: "f1" }, { id: "f2", ...gone });
        await left("f-held", await whileStoring(() => delay(11_000)));
        await comeDue();
        await alone("f-held-next");
        console.info("f: lost leases");

        // Two at once, and one of each on the same tables, queue one job.
        for (const [tag, second] of [
          ["g-native", () => run("maintenance")],
          ["g-incumbent", () => ts("maintenance", {}, native, control)],
        ] as const) {
          await rows({ id: "g1" }, { id: "g2", ...gone });
          await comeDue();
          const outcomes = await Promise.all([run("maintenance"), second()]);
          expect(outcomes.filter((outcome) => /^(?:contended|not due|processed 0)$/u.test(outcome))).toHaveLength(1);
          expect(outcomes.filter((outcome) => /^(?:ran 1 1 1|processed 1)$/u.test(outcome))).toHaveLength(1);
          note(tag, (await signals(native)).length, await state(native));
        }
        // Both workers know the jobs during a handover, and one runs each interval.
        for (const job of ["maintenance", "diagnostics"] as const) {
          await rows({ id: "g3" });
          await comeDue();
          note(`g-${job}-hands-over`, await run(job), await ts(job, {}, native, control), await state(native));
          await comeDue();
          note(`g-${job}-hands-back`, await ts(job, {}, native, control), await run(job), await state(native));
          await signals(native);
        }
        console.info("g: concurrent runs, handover and handback");

        // The incumbent's lanes finish what the native jobs queued as they finish their own.
        await rows({ id: "h1" }, { id: "h2", ...gone }, { id: "h3", ...barred });
        await again("h-maintenance", "maintenance");
        await again("h-diagnostics", "diagnostics");
        const asked: string[] = [];
        const answers =
          (operation: "insert-product-input" | "delete-product-input" | "get-processed-product") =>
          async (about: string | { offerId: string }) => {
            asked.push(`${operation} ${typeof about === "string" ? about : about.offerId}`);
            return { status: "dry-run", operation, attempts: 0 } as const;
          };
        const merchant: GoogleShoppingSyncMerchantClient = {
          insertOrUpdateProductInput: answers("insert-product-input"),
          deleteProductInput: answers("delete-product-input"),
          getProcessedProductStatus: answers("get-processed-product"),
        };
        for (const db of sides) {
          const { googleShoppingSync } = discoveryModule.createServices(createProjectionAwarePool(db), {});
          const lane = {
            claimOwnerId: "lane",
            claimTtlMs: 60_000,
            mode: "dry-run" as const,
            merchantClientForMode: () => merchant,
          };
          expect(await googleShoppingSync.processNextIncrementalSyncJob(lane)).toBe(1);
          expect(await googleShoppingSync.processNextDiagnosticsRefreshJob(lane)).toBe(1);
          await signals(db);
        }
        const [ours, theirs] = [asked.splice(0, asked.length / 2), asked];
        expect(ours).toEqual(theirs);
        note("h-finished", ours.join(", "), await state(native));
        await parity();

        // More rows than one job takes.
        await rows(
          ...Array.from({ length: 700 }, (_, i) => ({
            id: `i${1_000 + i}`,
            accepted: 90 - i / 100,
            ...(i < 200 ? gone : {}),
          })),
        );
        const began = performance.now();
        await again("i-many", "maintenance", { maintenanceBatchSize: 500 });
        console.info(`i: a whole job, by both, in ${Math.round(performance.now() - began)} ms`);
        await again("i-many-diagnostics", "diagnostics", { diagnosticsBatchSize: 500 });
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job found due, ran and queued; what the incumbent counted; how many notifications each
// sent; and the jobs there are afterwards: their kind, mode and status, how far they are and by how many
// rows they go, with - behind a listing to clean up and + behind one to refresh.
const RECEIPTS = `
a-contended=contended
a-maintenance-empty=ran 0 0 0 | processed 0 | 0 |
a-maintenance-again=not due | processed 0 | 0 |
a-diagnostics-empty=ran 0 0 0 | processed 0 | 0 |
a-diagnostics-again=not due | processed 0 | 0 |
a-shorter=not due
b-which=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/8 by 8 cleanup-barred- cleanup-barred-fresh- cleanup-both- cleanup-gone- refresh-accepted+ refresh-accepted-before+ refresh-changed+ refresh-submitted+
b-which-again=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/8 by 8 cleanup-barred- cleanup-barred-fresh- cleanup-both- cleanup-gone- refresh-accepted+ refresh-accepted-before+ refresh-changed+ refresh-submitted+; incremental-sync live queued 0/8 by 8 cleanup-barred- cleanup-barred-fresh- cleanup-both- cleanup-gone- refresh-accepted+ refresh-accepted-before+ refresh-changed+ refresh-submitted+
b-order=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/7 by 7 c2- c1- c3- r2+ r4+ r1+ r3+
c-five=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/5 by 5 c2- c1- c3- r2+ r4+
c-three=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/3 by 3 c2- c1- c3-
c-two-and-most=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/2 by 2 c2- c1-
c-part=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/1 by 1 c2-
c-thousand=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/7 by 7 c2- c1- c3- r2+ r4+ r1+ r3+
c-window=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/2 by 2 w60+ w25+
c-window-sixty=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/1 by 1 w60+
c-window-part=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/2 by 2 w60+ w25+
c-window-one-and-most=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/5 by 5 w60+ w25+ w24+ w2+ w1+
c-window-long=ran 0 0 0 | processed 0 | 0 |
c-names=ran 1 1 1 | processed 1 | 1 | incremental-sync live queued 0/7 by 7 constructor- 9- ピカチュウ 😀- __proto__+ 10+ a "quoted" \\ name+ \u0001\u2028+
d-none=ran 0 0 0 | processed 0 | 0 |
d-some=ran 1 1 1 | processed 1 | 1 | diagnostics-refresh dry-run queued 0/3 by 100
d-live=ran 1 1 1 | processed 1 | 1 | diagnostics-refresh live queued 0/3 by 100
d-part=ran 1 1 1 | processed 1 | 1 | diagnostics-refresh dry-run queued 0/3 by 1
d-thousand=ran 1 1 1 | processed 1 | 1 | diagnostics-refresh dry-run queued 0/3 by 500
d-seven-and-most=ran 1 1 1 | processed 1 | 1 | diagnostics-refresh dry-run queued 0/3 by 7
e-unreadable-maintenance=database refused | failed |
e-unreadable-diagnostics=database refused | failed |
e-refused-job=job refused | failed | 0 |
e-refused-event=job refused | failed | 0 |
e-accepted=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/2 by 2 e2- e1+
e-accepted-diagnostics=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/2 by 2 e2- e1+; diagnostics-refresh dry-run queued 0/2 by 100
f-taken=lease lost | 0 |
f-taken-same-interval=not due | 0 |
f-taken-next=ran 1 1 1 | 1 | incremental-sync dry-run queued 0/2 by 2 f2- f1+
f-crashed=gone | 0 |
f-still-leased=contended | 0 |
f-crashed-same-interval=not due | 0 |
f-crashed-next=ran 1 1 1 | 1 | incremental-sync dry-run queued 0/2 by 2 f2- f1+
f-held=database refused | 0 |
f-held-next=ran 1 1 1 | 1 | incremental-sync dry-run queued 0/2 by 2 f2- f1+
g-native=1 | incremental-sync dry-run queued 0/2 by 2 g2- g1+
g-incumbent=1 | incremental-sync dry-run queued 0/2 by 2 g2- g1+
g-maintenance-hands-over=ran 1 1 1 | processed 0 | incremental-sync dry-run queued 0/1 by 1 g3+
g-maintenance-hands-back=processed 1 | not due | incremental-sync dry-run queued 0/1 by 1 g3+; incremental-sync dry-run queued 0/1 by 1 g3+
g-diagnostics-hands-over=ran 1 1 1 | processed 0 | diagnostics-refresh dry-run queued 0/1 by 100
g-diagnostics-hands-back=processed 1 | not due | diagnostics-refresh dry-run queued 0/1 by 100; diagnostics-refresh dry-run queued 0/1 by 100
h-maintenance=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/3 by 3 h2- h3- h1+
h-diagnostics=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/3 by 3 h2- h3- h1+; diagnostics-refresh dry-run queued 0/3 by 100
h-finished=delete-product-input offer-h2, delete-product-input offer-h3, insert-product-input offer-h1, get-processed-product offer-h1, get-processed-product offer-h2, get-processed-product offer-h3 | incremental-sync dry-run completed 3/3 by 3 h2- h3- h1+; diagnostics-refresh dry-run completed 3/3 by 100
i-many=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/500 by 500 i1000- ... i1499+
i-many-diagnostics=ran 1 1 1 | processed 1 | 1 | incremental-sync dry-run queued 0/500 by 500 i1000- ... i1499+; diagnostics-refresh dry-run queued 0/700 by 500
`
  .trim()
  .split("\n");

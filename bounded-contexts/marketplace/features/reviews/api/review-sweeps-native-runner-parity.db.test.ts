import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { composeModuleSchemaSql, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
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
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplaceModule } from "../../../index";
import {
  createMarketplaceReviewOpportunityReminderSweepRunners,
  createMarketplaceReviewWindowSweepRunners,
} from "../../../support/runtime-support/worker-jobs";

const name = "marketplace_review_sweeps_runner_parity";
const jobs = {
  window: "marketplace.review-window-sweep",
  reminder: "marketplace.review-opportunity-reminder-sweep",
} as const;
type Job = keyof typeof jobs;
const channel = "platform_event_store_commits";
const intervalMs = 300_000;
const roles = ["review_sweeps_target_writer", "review_sweeps_lease_writer"] as const;
const schemas = [
  "review_sweeps_native",
  "review_sweeps_control",
  "review_sweeps_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_SWEEPS_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_SWEEPS_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_SWEEPS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_SWEEPS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_review_sweeps_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_review_sweeps_runner_parity$/u.test(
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
    throw new Error("invalid marketplace review sweeps runner fixture");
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
          [name, "marketplace-review-sweeps-runner-parity:" + marker, roles, major],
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
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplaceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The window sweep reads the review pages and appends to the reviews' streams.
  // The reminder sweep reads the review sources, writes the outbox and marks the
  // eligibility row, whose trigger marks the order's opportunity work.
  await native.query(`GRANT SELECT ON marketplace_review_pages,marketplace_review_account_sources,marketplace_review_order_sources TO review_sweeps_target_writer;
        GRANT SELECT,UPDATE ON marketplace_review_eligibility_pages TO review_sweeps_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_review_opportunity_work TO review_sweeps_target_writer;
        GRANT SELECT,INSERT,UPDATE ON notification_outbox TO review_sweeps_target_writer;
        GRANT USAGE ON SEQUENCE notification_outbox_outbox_id_seq TO review_sweeps_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO review_sweeps_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO review_sweeps_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO review_sweeps_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO review_sweeps_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO review_sweeps_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of a job, over this target and control plane. */
function incumbent(job: Job, target: PgTransactionalPool, control: PgTransactionalPool) {
  const input = {
    services: { marketplace: marketplaceModule.createServices(createProjectionAwarePool(target), {}) },
    config: { reviewWindowSweepIntervalMs: intervalMs, reviewOpportunityReminderSweepIntervalMs: intervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
  const runners =
    job === "window"
      ? createMarketplaceReviewWindowSweepRunners(input)
      : createMarketplaceReviewOpportunityReminderSweepRunners(input);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: jobs[job], kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

/** Work under the job's lease, as the worker takes it for a runner without a lease name of its own. */
async function leased<T>(control: PgQueryable, job: Job, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + jobs[job], ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the sweep's lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the target's events but their ids and times. A review is
// revealed at the sweep's own time, which must be recent.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN event_id LIKE 'evt_seed_%' THEN payload ELSE payload-'revealedAt' END)::text AS payload,metadata::text AS metadata,
        performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_\\d+|moved|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        performed_by_user_id<>'usr_identity_system' OR (payload->>'revealedAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND (payload->>'revealedAt')::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at) AS stamped,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
// Every column of what a reminder writes but the outbox row's id and the times
// each side's clock stamps, which must be recent.
const reminders = async (db: PgQueryable) => [
  ...(await all(
    db,
    `SELECT (to_jsonb(t)-'outbox_id'-'created_at'-'updated_at'-'next_attempt_at'-'source_occurred_at')::text AS row,
        LEAST(created_at,updated_at,next_attempt_at,source_occurred_at)>now()-interval '10 minutes' AS recent
        FROM notification_outbox t ORDER BY outbox_id`,
  )),
  ...(await all(
    db,
    `SELECT (to_jsonb(t)-'reminder_notified_at')::text AS row,
        reminder_notified_at IS NULL OR reminder_notified_at='2026-11-20T00:00:00Z' OR reminder_notified_at>now()-interval '10 minutes' AS recent,
        reminder_notified_at IS NOT NULL AS reminded
        FROM marketplace_review_eligibility_pages t ORDER BY order_id,author_account_id`,
  )),
  ...(await all(
    db,
    "SELECT (to_jsonb(t)-'updated_at')::text AS row,true AS recent FROM marketplace_review_opportunity_work t ORDER BY order_id",
  )),
];
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// The row count of every table: a sweep that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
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
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type ProbeInput = { interval?: number; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (job: Job, input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-review-sweeps-runner-"));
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
      const probe = async (job: Job, input: ProbeInput = {}) => {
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
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, job, interval: intervalMs, ...input }));
        if (!(await done)) throw new Error("marketplace review runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("window")).toBe("pass refused");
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
  "reveals reviews and reminds their authors natively with the incumbent's claims, due rows, appended events, stream heads, notifications, failures, wakes and handback",
  async () => {
    if (!config) throw new Error("missing marketplace review fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ ...rest, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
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
      const context = {
        tenantId: "tnt_review_sweeps_fixture",
        audit: { performedByUserId: "usr_party", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stream = (id: string) => "marketplace.review-" + id;
      // The same stored fact, id included, on a stream of both targets.
      let seeds = 0;
      const stored = async (streamId: string, eventType: string, payload: JsonObject) => {
        const eventId = `evt_seed_${++seeds}` as EventId;
        for (const store of targets)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events: [{ eventId, eventType, payload }],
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
      const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
      const later = "2999-01-01T00:00:00.000Z";
      type Party = "buyer" | "seller";
      const account = (party: Party) => (party === "buyer" ? "acc_b" : "acc_s");
      // A party's hidden review of an order, and its row as the projection may
      // have left it a while ago.
      const page = (order: string, party: Party, expires: string | null, id = `${order}-${party}`) =>
        insert("marketplace_review_pages", {
          review_id: id,
          order_id: order,
          author_account_id: account(party),
          subject_account_id: account(party === "buyer" ? "seller" : "buyer"),
          author_role: party,
          rating: 4,
          status: "active",
          submitted_at: at(0),
          updated_at: at(0),
          review_window_expires_at: expires,
        });
      const review = async (order: string, party: Party, expires: string, changes: JsonObject = {}) => {
        const id = `${order}-${party}`;
        await stored(stream(id), "marketplace.review.submitted", {
          reviewId: id,
          orderId: order,
          authorAccountId: account(party),
          subjectAccountId: account(party === "buyer" ? "seller" : "buyer"),
          authorRole: party,
          rating: 4,
          feedback: null,
          submittedAt: at(0),
          reviewWindowExpiresAt: expires,
          ...changes,
        });
        await page(order, party, expires);
      };
      const pair = async (order: string, expires: string) => {
        await review(order, "buyer", expires);
        await review(order, "seller", expires);
      };
      const hold = (order: string, status: "open" | "resolved", directions: string[], request = "sup_1") =>
        stored("marketplace.review-hold-" + order, "marketplace.review-hold.placed", {
          orderId: order,
          supportRequestId: request,
          requestStatus: status,
          requestDirections: directions,
          lifecycleAt: at(1),
          activeSupportRequestIds: status === "open" ? [request] : [],
          heldDirections: status === "open" ? directions : [],
          holdStartedAt: status === "open" ? at(1) : null,
        });
      const gone = () => onBoth("DELETE FROM marketplace_review_pages");
      const eligibility = (order: string, party: Party, armed: string, row: Record<string, unknown> = {}) =>
        insert("marketplace_review_eligibility_pages", {
          order_id: order,
          author_account_id: account(party),
          subject_account_id: account(party === "buyer" ? "seller" : "buyer"),
          author_role: party,
          eligible_at: "2026-11-01T09:30:00.250Z",
          effective_deadline_at: later,
          submission_state: "allowed",
          reminder_armed_at: armed,
          updated_at: armed,
          ...row,
        });
      const buyerEmail = (order: string, email: string | null) =>
        insert("marketplace_review_order_sources", {
          order_id: order,
          buyer_account_id: "acc_b",
          seller_account_id: "acc_s",
          status: "completed",
          created_at: at(0),
          updated_at: at(0),
          buyer_email: email,
        });

      const ts = async (job: Job, db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, job, "review-sweeps-incumbent", () => incumbent(job, db, c).runOnce({} as never))).processed}`;
        } catch {
          return "failed";
        }
      };
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended)
          expect(event).toMatchObject({ minted: true, one_time: true, stamped: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        const reminded = await reminders(native);
        expect(reminded).toEqual(await reminders(inc));
        for (const row of reminded) expect(row).toMatchObject({ recent: true });
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // What a sweep appended, or filed for sending, since the last look.
      let seen = 0;
      let sent = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen).filter((event) => event.performed_by_user_id === "usr_identity_system");
        seen = rows.length;
        const outbox = await all(
          native,
          "SELECT source_event_id||' '||channel AS row FROM notification_outbox ORDER BY outbox_id",
        );
        const filed = outbox.slice(sent).map(({ row }) => String(row).split(":").slice(1).join(":"));
        sent = outbox.length;
        return [
          ...fresh.map((event) => {
            const { reason } = JSON.parse(String(event.payload)) as { reason: string };
            return String(event.stream_id).slice(stream("").length) + " " + reason;
          }),
          ...filed,
        ].join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native sweep and the incumbent's over the same facts.
        const both = async (tag: string, job: Job) => {
          const receipt = await probe(job);
          note(tag, [receipt, await ts(job), await news()].join(" | "));
          await parity();
        };

        // One worker runs a sweep at a time, at most once in its interval.
        note("a-contended", await leased(control, "window", "another-worker", () => probe("window")));
        for (const job of ["window", "reminder"] as const) {
          await both("a-first-" + job, job);
          await both("a-again-" + job, job);
        }
        note("a-shorter", await probe("reminder", { interval: 1 }));
        await parity();
        console.info("a: claims");

        // Reviews both parties have written, whatever their window, unless
        // either direction is held; one side withdrawn since the row was read.
        await pair("pair", later);
        await pair("pair-held", later);
        await hold("pair-held", "open", ["seller-to-buyer"]);
        await pair("pair-released", later);
        await hold("pair-released", "open", ["buyer-to-seller", "seller-to-buyer"]);
        await hold("pair-released", "resolved", ["buyer-to-seller", "seller-to-buyer"]);
        await pair("pair-withdrawn", later);
        await stored(stream("pair-withdrawn-buyer"), "marketplace.review.withdrawn", {
          reviewId: "pair-withdrawn-buyer",
          withdrawnAt: at(2),
        });
        await comeDue();
        await both("b-pairs", "window");
        const instants = `SELECT count(DISTINCT payload->>'revealedAt')::int AS n FROM event_store_events
          WHERE performed_by_user_id='usr_identity_system' AND stream_id LIKE 'marketplace.review-pair-buyer'
            OR stream_id LIKE 'marketplace.review-pair-seller' AND performed_by_user_id='usr_identity_system'`;
        expect([await all(native, instants), await all(inc, instants)]).toEqual([[{ n: 1 }], [{ n: 1 }]]);
        await comeDue();
        await both("b-stale-rows", "window");
        await gone();
        console.info("b: pairs");

        // Reviews whose window has passed, in the order it did, unless their own
        // direction is held; revealed since; from before the window existed; an
        // unknown role, which counts as the buyer's; and one still open.
        await review("alone-seller", "seller", at(4));
        await review("alone-buyer", "buyer", at(3));
        await pair("half-held", at(5));
        await hold("half-held", "open", ["buyer-to-seller"]);
        await review("seen", "buyer", at(6));
        await stored(stream("seen-buyer"), "marketplace.review.revealed", {
          reviewId: "seen-buyer",
          revealedAt: at(6),
          reason: "window-expired",
        });
        await review("legacy", "buyer", at(7), { reviewWindowExpiresAt: null });
        await review("unknown-role", "seller", at(8));
        await onBoth("UPDATE marketplace_review_pages SET author_role='other' WHERE order_id='unknown-role'");
        await hold("unknown-role", "open", ["buyer-to-seller"]);
        await review("open", "buyer", later);
        await comeDue();
        await both("c-expired", "window");
        await gone();
        await hold("many", "open", ["buyer-to-seller", "seller-to-buyer"]);
        await onBoth(
          `INSERT INTO marketplace_review_pages (review_id,order_id,author_account_id,subject_account_id,author_role,rating,status,submitted_at,updated_at,review_window_expires_at)
            SELECT 'many-'||n,'many','acc_'||n,'acc_s','buyer',4,'active',$1,$1,$1 FROM generate_series(1,101) n`,
          [at(1)],
        );
        await comeDue();
        await both("c-hundred", "window");
        await gone();
        console.info("c: passed windows");

        // A sweep stops at the first review it cannot serve. Those before it
        // stand, those after it wait, and it is not recorded as completed.
        await review("d-first", "buyer", at(1));
        await page("d-no-stream", "buyer", at(2));
        await review("d-last", "buyer", at(3));
        await comeDue();
        await both("d-refused", "window");
        await both("d-waits", "window");
        await onBoth("DELETE FROM marketplace_review_pages WHERE order_id<>'d-last'");
        await comeDue();
        await both("d-mended", "window");
        await gone();
        console.info("d: a review a sweep cannot serve");

        // A pair the database half refuses is kept whole here. The incumbent
        // has revealed the first by then, and both end the same once mended.
        await pair("e", later);
        await onBoth(`CREATE FUNCTION refuse_second() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN IF NEW.stream_id LIKE '%-seller' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
        await onBoth(
          "CREATE TRIGGER refuse_second BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION refuse_second()",
        );
        await comeDue();
        const half = [await probe("window"), await ts("window"), await news()];
        const revealed =
          "SELECT count(*)::int AS n FROM event_store_events WHERE stream_id LIKE 'marketplace.review-e-%'";
        expect([await all(native, revealed), await all(inc, revealed)]).toEqual([[{ n: 2 }], [{ n: 3 }]]);
        note("e-refused", half.join(" | "));
        await onBoth("DROP TRIGGER refuse_second ON event_store_events; DROP FUNCTION refuse_second()");
        await comeDue();
        await both("e-mended", "window");
        await gone();
        console.info("e: one pair, one transaction");

        // The author withdraws between the sweep's read and its append.
        await review("g", "buyer", at(1));
        const raced = async (db: PgTransactionalPool, sweep: () => Promise<string>) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            await held.query(
              `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT 'evt_moved',$1,moved.current_version,'tnt_other','marketplace','marketplace.review',$2,$3::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
              [stream("g-buyer"), "marketplace.review.withdrawn", JSON.stringify({ reviewId: "g-buyer" })],
            );
            const pass = sweep();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the append never waited for the review's stream");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await held.query("COMMIT");
            return await pass;
          } catch (error) {
            await held.query("ROLLBACK");
            throw error;
          } finally {
            held.release();
          }
        };
        await comeDue();
        const lost = await raced(native, () => probe("window"));
        note("g-raced", [lost, await raced(inc, () => ts("window")), await news()].join(" | "));
        await parity();
        await comeDue();
        await both("g-again", "window");
        await gone();
        console.info("g: an author who withdrew meanwhile stays withdrawn");

        // Reminders: longest waiting first, by email and in the app for a buyer,
        // in the app alone for a seller; not for one who has written, may not
        // yet or no longer, or has been reminded.
        await insert("marketplace_review_account_sources", {
          account_id: "acc_s",
          display_name: 'Seller "S" {orderReference}',
          status: "active",
          updated_at: at(0),
        });
        await buyerEmail("r-named", " b@example.com ");
        await eligibility("r-named", "buyer", at(2));
        await eligibility("r-named", "seller", at(1));
        await buyerEmail("r-blank", " \u00a0 ");
        await eligibility("r-blank", "buyer", at(3));
        await eligibility("ord_01JABCDEFGHJKMNPQRSTVWXYZ0", "buyer", at(4), { author_role: " buyer " });
        await eligibility("r-written", "buyer", at(1));
        await review("r-written", "buyer", later);
        await eligibility("r-held", "buyer", at(1), { submission_state: "held" });
        await eligibility("r-closed", "buyer", at(1), { effective_deadline_at: at(5) });
        await eligibility("r-reminded", "buyer", at(1), { reminder_notified_at: "2026-11-20T00:00:00Z" });
        await eligibility("r-recent", "buyer", new Date(Date.now() - 6 * 86_400_000).toISOString());
        await comeDue();
        await both("r-reminded", "reminder");
        await comeDue();
        await both("r-again", "reminder");
        // A reminder whose mark was lost is marked again and not sent again.
        await onBoth(
          "UPDATE marketplace_review_eligibility_pages SET reminder_notified_at=NULL WHERE order_id='r-named'",
        );
        await comeDue();
        await both("r-lost-mark", "reminder");
        // One the sweep cannot serve holds back those behind it.
        await eligibility("s-first", "buyer", at(1));
        await eligibility("s/unsafe", "buyer", at(2));
        await eligibility("s-last", "seller", at(3));
        await comeDue();
        await both("s-link-refused", "reminder");
        await onBoth(
          "UPDATE marketplace_review_eligibility_pages SET order_id='s-role',author_role='operator' WHERE order_id='s/unsafe'",
        );
        await comeDue();
        await both("s-role-refused", "reminder");
        await onBoth("DELETE FROM marketplace_review_eligibility_pages WHERE order_id='s-role'");
        await comeDue();
        await both("s-mended", "reminder");
        // A mark the database refuses takes its notification with it here. The
        // incumbent has filed it by then, and does not file it again.
        await eligibility("t", "buyer", at(1));
        await onBoth(
          `CREATE FUNCTION refuse_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
        );
        await onBoth(
          "CREATE TRIGGER refuse_mark BEFORE UPDATE ON marketplace_review_eligibility_pages FOR EACH ROW EXECUTE FUNCTION refuse_mark()",
        );
        await comeDue();
        note("t-refused", [await probe("reminder"), await ts("reminder"), await news()].join(" | "));
        await onBoth("DROP TRIGGER refuse_mark ON marketplace_review_eligibility_pages; DROP FUNCTION refuse_mark()");
        await comeDue();
        await both("t-mended", "reminder");
        await gone();
        console.info("r, s, t: reminders");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await review("h", "buyer", at(1));
        await comeDue();
        await drainWakes();
        note("h-woke", await probe("window", { wakes: true }));
        const nativeWakes = await drainWakes();
        await ts("window");
        // Each names its own database's position: a refused pair took two of
        // the native sweep's and one of the incumbent's.
        const placed = async (db: PgQueryable, heard: unknown[]) => {
          const [event] = await all(
            db,
            "SELECT global_position::text AS n FROM event_store_events WHERE stream_id='marketplace.review-h-buyer' AND event_type='marketplace.review.revealed'",
          );
          return heard.map((wake) => {
            const { payload, ...rest } = wake as { payload: Record<string, unknown> };
            const { firstGlobalPosition, lastGlobalPosition, ...named } = payload;
            expect([firstGlobalPosition, lastGlobalPosition]).toEqual([event?.n, event?.n]);
            return { ...rest, payload: named, correlationId: "own" };
          });
        };
        expect(await placed(native, nativeWakes)).toEqual(await placed(inc, await drainWakes()));
        expect(nativeWakes).toHaveLength(1);
        await news();
        await parity();
        await gone();
        console.info("h: commit wakes");

        // Both workers know the job during a handover, and one runs each interval.
        await review("i", "buyer", at(1));
        await comeDue();
        note("i-native", await probe("window"));
        note("i-incumbent-waits", await ts("window", native, control));
        await comeDue();
        note("i-incumbent", await ts("window", native, control));
        note("i-native-waits", await probe("window"));
        for (let pass = 0; pass < 2; pass++) {
          await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
          await ts("window");
        }
        await parity();
        console.info("i: handover and handback");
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

// What the native sweep read as due, ran and changed; what the incumbent's changed; what the native one appended or filed.
const RECEIPTS = [
  "a-contended=contended",
  "a-first-window=ran 0 0 0 | processed 0 | ",
  "a-again-window=not due | processed 0 | ",
  "a-first-reminder=ran 0 0 0 | processed 0 | ",
  "a-again-reminder=not due | processed 0 | ",
  "a-shorter=not due",
  "b-pairs=ran 4 4 3 | processed 3 | pair-withdrawn-seller counterpart-submitted; pair-released-buyer counterpart-submitted; pair-released-seller counterpart-submitted; pair-buyer counterpart-submitted; pair-seller counterpart-submitted",
  "b-stale-rows=ran 4 4 0 | processed 0 | ",
  "c-expired=ran 8 8 3 | processed 3 | alone-buyer-buyer window-expired; alone-seller-seller window-expired; half-held-seller window-expired",
  "c-hundred=ran 100 100 0 | processed 0 | ",
  "d-refused=item refused | failed | d-first-buyer window-expired",
  "d-waits=not due | processed 0 | ",
  "d-mended=ran 1 1 1 | processed 1 | d-last-buyer window-expired",
  "e-refused=item refused | failed | ",
  "e-mended=ran 1 1 1 | processed 1 | e-buyer counterpart-submitted; e-seller counterpart-submitted",
  "g-raced=database refused | failed | ",
  "g-again=ran 1 1 0 | processed 0 | ",
  "r-reminded=ran 4 4 4 | processed 4 | r-named:acc_s web; r-named:acc_b email; r-named:acc_b web; r-blank:acc_b web; ord_01JABCDEFGHJKMNPQRSTVWXYZ0:acc_b web",
  "r-again=ran 0 0 0 | processed 0 | ",
  "r-lost-mark=ran 2 2 2 | processed 2 | ",
  "s-link-refused=item refused | failed | s-first:acc_b web",
  "s-role-refused=item refused | failed | ",
  "s-mended=ran 1 1 1 | processed 1 | s-last:acc_s web",
  "t-refused=item refused | failed | ",
  "t-mended=ran 1 1 1 | processed 1 | t:acc_b web",
  "h-woke=ran 1 1 1",
  "i-native=ran 1 1 1",
  "i-incumbent-waits=processed 0",
  "i-incumbent=processed 0",
  "i-native-waits=not due",
];

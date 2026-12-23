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
import { module as marketplaceModule } from "../../../../index";
import { createMarketplaceReviewOpportunityPublicationRunners } from "../../../../support/runtime-support/worker-jobs";
import { opportunitySourceProjections } from "./source-proof";

const name = "marketplace_review_opportunity_runner_parity";
const jobs = {
  publication: { name: "marketplace.review-opportunity-publication", intervalMs: 1_000 },
  backfill: { name: "marketplace.review-opportunity-backfill", intervalMs: 60_000 },
} as const;
type Job = keyof typeof jobs;
const channel = "platform_event_store_commits";
const roles = ["review_opportunity_target_writer", "review_opportunity_lease_writer"] as const;
const schemas = [
  "review_opportunity_native",
  "review_opportunity_control",
  "review_opportunity_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_OPPORTUNITY_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_OPPORTUNITY_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_OPPORTUNITY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_OPPORTUNITY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_review_opportunity_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_review_opportunity_runner_parity$/u.test(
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
    throw new Error("invalid marketplace review opportunity runner fixture");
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
          [name, "marketplace-review-opportunity-runner-parity:" + marker, roles, major],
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
  // Both jobs read the proof's tables and mark orders; the publication also reads
  // the snapshot, whose tables it locks, and appends to the order's stream.
  await native.query(`GRANT SELECT ON event_subscription_checkpoints,event_projection_recovery_markers,event_projection_group_generations,event_projection_group_revisions,event_projection_blocked_streams TO review_opportunity_target_writer;
        GRANT SELECT ON marketplace_review_order_sources,marketplace_review_eligibility_pages,marketplace_review_pages TO review_opportunity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_review_opportunity_work,marketplace_review_opportunity_backfill TO review_opportunity_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO review_opportunity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO review_opportunity_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO review_opportunity_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO review_opportunity_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO review_opportunity_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of a job, over this target and control plane. */
function incumbent(job: Job, target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = createMarketplaceReviewOpportunityPublicationRunners({
    services: { marketplace: marketplaceModule.createServices(createProjectionAwarePool(target), {}) },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual(
    Object.values(jobs).map(({ name }) => ({ name, kind: "job", leaseName: undefined })),
  );
  return runners.find((runner) => runner.name === jobs[job].name)!;
}

/** Work under the job's lease, as the worker takes it for a runner without a lease name of its own. */
async function leased<T>(control: PgQueryable, job: Job, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + jobs[job].name, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the job's lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the target's events but their ids and times. A fact names the
// time it was generated at, which must be recent.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN event_id LIKE 'evt_seed_%' THEN payload ELSE payload-'generatedAt' END)::text AS payload,metadata::text AS metadata,
        performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        performed_by_user_id<>'usr_identity_system' OR (payload->>'generatedAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND (payload->>'generatedAt')::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at) AS stamped,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
// The work each side tracks, whose last fact is the one its stream ends with,
// and the backfill's place.
const work = async (db: PgQueryable) => [
  ...(await all(
    db,
    `SELECT ((to_jsonb(t)-'updated_at')#-'{last_fact,generatedAt}')::text AS row,
        CASE WHEN published_stream_version=0 THEN last_fact IS NULL
          ELSE last_fact=(SELECT payload FROM event_store_events e WHERE e.stream_id='marketplace.review-opportunity-'||t.order_id
            ORDER BY stream_version DESC LIMIT 1) END AS acknowledged
        FROM marketplace_review_opportunity_work t ORDER BY order_id`,
  )),
  ...(await all(
    db,
    "SELECT to_jsonb(t)::text AS row,true AS acknowledged FROM marketplace_review_opportunity_backfill t",
  )),
];
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// The row count of every table: a job that wrote anywhere else would show.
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
  const dir = await mkdtemp(join(tmpdir(), "marketplace-review-opportunity-runner-"));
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
        proc.stdin.end(
          JSON.stringify({ target, control, marker: config.marker, job, interval: jobs[job].intervalMs, ...input }),
        );
        if (!(await done)) throw new Error("marketplace review opportunity runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("publication")).toBe("pass refused");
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
  "publishes and backfills review opportunities natively with the incumbent's claims, proof, facts, acknowledgements, stream heads, failures, wakes and handback",
  async () => {
    if (!config) throw new Error("missing marketplace review opportunity fixture");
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
        tenantId: "tnt_review_opportunity_fixture",
        audit: { performedByUserId: "usr_party", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stream = (order: string) => "marketplace.review-opportunity-" + order;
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
      const other = { buyer: "seller", seller: "buyer" } as const;
      const account = (party: Party) => (party === "buyer" ? "acc_b" : "acc_s");
      const order = (id: string) =>
        insert("marketplace_review_order_sources", {
          order_id: id,
          buyer_account_id: "acc_b",
          seller_account_id: "acc_s",
          status: "completed",
          created_at: at(0),
          updated_at: at(0),
        });
      const eligibility = (id: string, party: Party, row: Record<string, unknown> = {}) =>
        insert("marketplace_review_eligibility_pages", {
          order_id: id,
          author_account_id: account(party),
          subject_account_id: account(other[party]),
          author_role: party,
          eligible_at: "2026-11-01T09:30:00.250Z",
          effective_deadline_at: "2026-12-31T09:30:00.123456Z",
          submission_state: "allowed",
          reminder_armed_at: at(0),
          updated_at: at(0),
          ...row,
        });
      const review = (id: string, party: Party, row: Record<string, unknown> = {}) =>
        insert("marketplace_review_pages", {
          review_id: `${id}-${party}`,
          order_id: id,
          author_account_id: account(party),
          subject_account_id: account(other[party]),
          author_role: party,
          rating: 4,
          status: "active",
          submitted_at: at(1),
          updated_at: at(1),
          ...row,
        });
      const key = (place: number) => {
        const [name, source, version] = opportunitySourceProjections[place]!;
        return `${name}:${source}:v${version}`;
      };
      // Every source projection caught up, active and unblocked.
      const certify = async () => {
        for (const [place, [name, source, version]] of opportunitySourceProjections.entries()) {
          const position = place < 6 ? 50 + place : 100_000 + place;
          await onBoth(
            `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,last_global_position,updated_at)
              VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
            [key(place), name, source, version, position],
          );
          await onBoth(
            `INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at)
              VALUES ('subscription',$1,$2,now()) ON CONFLICT (projection_kind,projection_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
            [key(place), position],
          );
          await onBoth(
            `INSERT INTO event_projection_group_generations (target_context_name,projection_name,active_generation,state,updated_at)
              VALUES ('marketplace',$1,$2,'active',now()) ON CONFLICT (target_context_name,projection_name) DO UPDATE SET state='active'`,
            [name, place + 1],
          );
          await onBoth(
            `INSERT INTO event_projection_group_revisions (target_context_name,projection_name,projection_revision,updated_at)
              VALUES ('marketplace',$1,$2,now()) ON CONFLICT (target_context_name,projection_name) DO UPDATE SET projection_revision=EXCLUDED.projection_revision`,
            [name, name === "marketplace-review-projection" ? 2 : 1],
          );
        }
        await onBoth("DELETE FROM event_projection_blocked_streams");
      };

      const ts = async (job: Job, db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, job, "review-opportunity-incumbent", () => incumbent(job, db, c).runOnce({} as never))).processed}`;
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
        const tracked = await work(native);
        expect(tracked).toEqual(await work(inc));
        for (const row of tracked) expect(row).toMatchObject({ acknowledged: true });
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // What a pass published since the last look: each order at its generation, and
      // what its buyer and then its seller may do.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen).filter((event) => event.performed_by_user_id === "usr_identity_system");
        seen = rows.length;
        type Slot = Readonly<Record<string, unknown>> | null;
        const slot = (side: Slot) =>
          side === null
            ? "none"
            : [
                side.submissionState,
                ...(side.held ? ["on hold"] : []),
                ...(side.activeReviewId === null ? [] : [side.activeReviewRevealedAt === null ? "written" : "seen"]),
              ].join(" ");
        if (fresh.length > 9) return `${fresh.length} orders`;
        return fresh
          .map((event) => {
            const fact = JSON.parse(String(event.payload)) as Record<"orderId" | "generation", string> &
              Record<"buyerToSeller" | "sellerToBuyer", Slot>;
            return `${fact.orderId}@${fact.generation} ${slot(fact.buyerToSeller)}, ${slot(fact.sellerToBuyer)}`;
          })
          .join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native job and the incumbent's over the same rows.
        const both = async (tag: string, job: Job) => {
          await comeDue();
          note(tag, [await probe(job), await ts(job), await news()].join(" | "));
          await parity();
        };

        // One worker runs a job at a time, at most once in its interval. Without a
        // proof of its sources neither job does anything.
        await order("a");
        note("a-contended", await leased(control, "backfill", "another-worker", () => probe("backfill")));
        for (const job of ["backfill", "publication"] as const) await both("a-unproven-" + job, job);
        note("a-again", [await probe("backfill"), await ts("backfill")].join(" | "));
        note("a-shorter", await probe("backfill", { interval: 1 }));
        await parity();
        console.info("a: claims");

        // Orders as they stand: what each party may do, what it has written and
        // whether that is visible. A row between other accounts, or in an unknown
        // role, is no direction of the order.
        await certify();
        await order("b-plain");
        await eligibility("b-plain", "buyer");
        await eligibility("b-plain", "seller", { submission_state: "expired" });
        await order("b-held");
        await eligibility("b-held", "buyer", { submission_state: "held", hold_started_at: at(1) });
        await order("b-written");
        await eligibility("b-written", "buyer");
        await review("b-written", "buyer", { held: true });
        await eligibility("b-written", "seller");
        await review("b-written", "seller", { revealed_at: "2026-12-02T00:00:00.123456Z" });
        await order("b-withdrawn");
        await eligibility("b-withdrawn", "buyer");
        await review("b-withdrawn", "buyer", { status: "withdrawn" });
        await eligibility("b-withdrawn", "seller", { subject_account_id: "acc_other" });
        await order("b-role");
        await eligibility("b-role", "buyer", { author_role: "seller" });
        await both("b-orders", "publication");
        await both("b-again", "publication");
        console.info("b: snapshots");

        // Each change is published once, at the next version of the order's stream.
        // An order whose source is gone keeps its parties; one never published is
        // left alone.
        await onBoth(
          "UPDATE marketplace_review_eligibility_pages SET submission_state='held' WHERE order_id='b-plain'",
        );
        await onBoth(
          "UPDATE marketplace_review_pages SET revealed_at=$1,held=false WHERE review_id='b-written-buyer'",
          [at(5)],
        );
        await onBoth("UPDATE marketplace_review_pages SET rating=5 WHERE review_id='b-written-seller'");
        await onBoth("DELETE FROM marketplace_review_order_sources WHERE order_id='b-held'");
        await onBoth("INSERT INTO marketplace_review_opportunity_work (order_id) VALUES ('b-unknown')");
        await both("b-changed", "publication");
        await both("b-settled", "publication");
        await onBoth("DELETE FROM marketplace_review_opportunity_work WHERE order_id='b-unknown'");
        console.info("b: changes");

        // Nothing is published while a source projection cannot be trusted. The
        // facts themselves do not move the review head.
        await onBoth(
          "UPDATE marketplace_review_eligibility_pages SET submission_state='allowed' WHERE order_id='b-plain'",
        );
        await stored("marketplace.review-rev_c", "marketplace.review.submitted", { reviewId: "rev_c" });
        const [head] = await all(
          native,
          "SELECT global_position::int AS n FROM event_store_events WHERE stream_id='marketplace.review-rev_c'",
        );
        const move = (place: number, position: number) =>
          onBoth("UPDATE event_subscription_checkpoints SET last_global_position=$2 WHERE checkpoint_key=$1", [
            key(place),
            position,
          ]);
        const named = (place: number) => opportunitySourceProjections[place]![0];
        const doubts: Readonly<Record<string, () => Promise<void>>> = {
          "reaction-behind": () => move(4, 51),
          "reviews-behind": () => move(6, Number(head!.n) - 1),
          "holds-behind": () => move(7, Number(head!.n) - 1),
          "marker-behind": () =>
            onBoth("UPDATE event_projection_recovery_markers SET last_global_position=1 WHERE projection_key=$1", [
              key(0),
            ]),
          "marker-missing": () =>
            onBoth("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key(1)]),
          rebuilding: () =>
            onBoth("UPDATE event_projection_group_generations SET state='rebuilding' WHERE projection_name=$1", [
              named(2),
            ]),
          "older-revision": () =>
            onBoth("UPDATE event_projection_group_revisions SET projection_revision=1 WHERE projection_name=$1", [
              named(6),
            ]),
          blocked: () =>
            onBoth(
              `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,state,updated_at)
                VALUES ($1,'ordering.order-x',1,1,1,'blocked',now())`,
              [key(0)],
            ),
        };
        for (const [doubt, raise] of Object.entries(doubts)) {
          await raise();
          for (const job of ["publication", "backfill"] as const) await both(`c-${doubt}-${job}`, job);
          await certify();
        }
        await move(6, Number(head!.n));
        await move(7, Number(head!.n));
        await onBoth(
          `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,state,updated_at)
            VALUES ($1,'ordering.order-x',1,1,1,'resolved',now())`,
          [key(0)],
        );
        await both("c-trusted", "publication");
        await certify();
        console.info("c: proof");

        // A pass publishes a hundred orders. One it cannot publish holds back those
        // behind it, and those before it stand.
        await onBoth(
          `INSERT INTO marketplace_review_order_sources (order_id,buyer_account_id,seller_account_id,status,created_at,updated_at)
            SELECT 'd-'||lpad(n::text,3,'0'),'acc_b','acc_s','paid',$1,$1 FROM generate_series(1,101) n`,
          [at(0)],
        );
        await both("d-hundred", "publication");
        await both("d-rest", "publication");
        for (const id of ["e-1", "e-2", "e-3"]) {
          await order(id);
          await eligibility(id, "seller");
        }
        await onBoth(
          "UPDATE marketplace_review_eligibility_pages SET effective_deadline_at='infinity' WHERE order_id='e-2'",
        );
        await both("e-no-time", "publication");
        await onBoth(
          "UPDATE marketplace_review_eligibility_pages SET effective_deadline_at=$1,submission_state='closed' WHERE order_id='e-2'",
          [at(9)],
        );
        await both("e-no-state", "publication");
        await onBoth("UPDATE marketplace_review_eligibility_pages SET submission_state='expired' WHERE order_id='e-2'");
        await both("e-mended", "publication");
        console.info("d, e: a hundred, and one that fails");

        // The fact and its acknowledgement commit together, at the version that was
        // last acknowledged.
        await onBoth("UPDATE marketplace_review_eligibility_pages SET submission_state='held' WHERE order_id='e-1'");
        await onBoth(`CREATE FUNCTION refuse_mark() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN IF NEW.published_generation<>OLD.published_generation THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
        await onBoth(
          "CREATE TRIGGER refuse_mark BEFORE UPDATE ON marketplace_review_opportunity_work FOR EACH ROW EXECUTE FUNCTION refuse_mark()",
        );
        await both("f-refused", "publication");
        await onBoth("DROP TRIGGER refuse_mark ON marketplace_review_opportunity_work; DROP FUNCTION refuse_mark()");
        await onBoth("UPDATE marketplace_review_opportunity_work SET published_stream_version=5 WHERE order_id='e-1'");
        await both("f-stale-version", "publication");
        await onBoth("UPDATE marketplace_review_opportunity_work SET published_stream_version=1 WHERE order_id='e-1'");
        await both("f-mended", "publication");
        console.info("f: one order, one transaction");

        // An order that changes after a turn has taken its snapshot is left for a
        // later one. The page lock lets the turn's proof start only once the event
        // store is held, which keeps the turn between its snapshot and its pick.
        await onBoth("UPDATE marketplace_review_eligibility_pages SET submission_state='allowed' WHERE order_id='e-1'");
        const waitsFor = async (schema: string, table: string) => {
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_locks WHERE NOT granted AND relation=$1::text::regclass",
              [`${schema}.${table}`],
            );
            if (rows.length > 0) return;
            if (waited > 400) throw new Error("the pass never waited for " + table);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const overtaken = async (db: PgTransactionalPool, schema: string, pass: () => Promise<string>) => {
          const pages = await db.connect();
          const store = await db.connect();
          try {
            await pages.query("BEGIN; LOCK TABLE marketplace_review_pages IN ACCESS EXCLUSIVE MODE");
            const running = pass();
            await waitsFor(schema, "marketplace_review_pages");
            await store.query("BEGIN; LOCK TABLE event_store_events IN ACCESS EXCLUSIVE MODE");
            await pages.query("COMMIT");
            await waitsFor(schema, "event_store_events");
            await db.query(
              "UPDATE marketplace_review_eligibility_pages SET submission_state='expired' WHERE order_id='e-1'",
            );
            await store.query("COMMIT");
            return await running;
          } finally {
            await pages.query("ROLLBACK");
            await store.query("ROLLBACK");
            pages.release();
            store.release();
          }
        };
        await comeDue();
        note(
          "g-overtaken",
          [
            await overtaken(native, "review_opportunity_native", () => probe("publication")),
            await overtaken(inc, "review_opportunity_incumbent", () => ts("publication")),
            await news(),
          ].join(" | "),
        );
        await parity();
        await both("g-again", "publication");
        // One that is changing right now is passed over.
        await onBoth(
          "UPDATE marketplace_review_eligibility_pages SET submission_state='held' WHERE order_id IN ('e-1','e-3')",
        );
        const changing = async (db: PgTransactionalPool, pass: () => Promise<string>) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            await held.query("UPDATE marketplace_review_opportunity_work SET updated_at=now() WHERE order_id='e-1'");
            return await pass();
          } finally {
            await held.query("ROLLBACK");
            held.release();
          }
        };
        await comeDue();
        note(
          "g-changing",
          [
            await changing(native, () => probe("publication")),
            await changing(inc, () => ts("publication")),
            await news(),
          ].join(" | "),
        );
        await parity();
        await both("g-changed", "publication");
        console.info("g: orders that move");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await order("h");
        await comeDue();
        await drainWakes();
        note("h-woke", await probe("publication", { wakes: true }));
        const nativeWakes = await drainWakes();
        await ts("publication");
        const placed = async (db: PgQueryable, heard: unknown[]) => {
          const [event] = await all(
            db,
            "SELECT global_position::text AS n FROM event_store_events WHERE stream_id='marketplace.review-opportunity-h'",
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
        console.info("h: commit wakes");

        // A new source generation marks every known order again, a hundred at a
        // time, those without a source too. Exactly a hundred takes a second, empty
        // page.
        await onBoth("DELETE FROM marketplace_review_order_sources WHERE order_id NOT LIKE 'd-%' OR order_id='d-101'");
        await onBoth(
          "DELETE FROM marketplace_review_opportunity_work WHERE order_id NOT LIKE 'd-%' OR order_id='d-101'",
        );
        await both("i-first", "backfill");
        await both("i-empty", "backfill");
        await both("i-done", "backfill");
        await both("i-republished", "publication");
        await onBoth("DELETE FROM marketplace_review_order_sources WHERE order_id='d-050'");
        await order("d-101");
        await onBoth(
          "UPDATE event_projection_group_generations SET active_generation=active_generation+1 WHERE projection_name=$1",
          [named(0)],
        );
        await both("i-new-generation", "backfill");
        // A generation that moves on midway starts over, and so does its cursor.
        await onBoth(
          "UPDATE event_projection_group_generations SET active_generation=active_generation+1 WHERE projection_name=$1",
          [named(7)],
        );
        await both("i-moved-on", "backfill");
        await both("i-last-page", "backfill");
        await both("i-finished", "backfill");
        note("i-not-due", await probe("backfill"));
        console.info("i: backfill");

        // Both workers know the job during a handover, and one runs each interval.
        await comeDue();
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("j-native", await probe("backfill"));
        note("j-incumbent-waits", await ts("backfill", native, control));
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("j-incumbent", await ts("backfill", native, control));
        note("j-native-waits", await probe("backfill"));
        await comeDue();
        await both("j-handed-back", "publication");
        console.info("j: handover and handback");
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

// What the native job read as due, ran and changed; what the incumbent's did; what the native one published.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-unproven-backfill=ran 0 0 0 | processed 0 | ",
  "a-unproven-publication=ran 0 0 0 | processed 0 | ",
  "a-again=ran 0 0 0 | processed 0",
  "a-shorter=not due",
  "b-orders=ran 6 6 6 | processed 6 | a@1 none, none; b-held@2 held on hold, none; b-plain@3 allowed, expired; b-role@2 none, none; b-withdrawn@4 allowed, none; b-written@5 allowed on hold written, allowed seen",
  "b-again=ran 0 0 0 | processed 0 | ",
  "b-changed=ran 3 3 3 | processed 3 | b-held@3 none, none; b-plain@5 held on hold, held on hold; b-written@7 allowed seen, allowed seen",
  "b-settled=ran 0 0 0 | processed 0 | ",
  "c-reaction-behind-publication=ran 0 0 0 | processed 0 | ",
  "c-reaction-behind-backfill=ran 0 0 0 | processed 0 | ",
  "c-reviews-behind-publication=ran 0 0 0 | processed 0 | ",
  "c-reviews-behind-backfill=ran 1 1 0 | processed 0 | ",
  "c-holds-behind-publication=ran 0 0 0 | processed 0 | ",
  "c-holds-behind-backfill=ran 1 1 0 | processed 0 | ",
  "c-marker-behind-publication=ran 0 0 0 | processed 0 | ",
  "c-marker-behind-backfill=ran 0 0 0 | processed 0 | ",
  "c-marker-missing-publication=ran 0 0 0 | processed 0 | ",
  "c-marker-missing-backfill=ran 0 0 0 | processed 0 | ",
  "c-rebuilding-publication=ran 0 0 0 | processed 0 | ",
  "c-rebuilding-backfill=ran 0 0 0 | processed 0 | ",
  "c-older-revision-publication=ran 0 0 0 | processed 0 | ",
  "c-older-revision-backfill=ran 0 0 0 | processed 0 | ",
  "c-blocked-publication=ran 0 0 0 | processed 0 | ",
  "c-blocked-backfill=ran 0 0 0 | processed 0 | ",
  "c-trusted=ran 1 1 1 | processed 1 | b-plain@7 allowed, allowed",
  "d-hundred=ran 100 100 100 | processed 100 | 100 orders",
  "d-rest=ran 1 1 1 | processed 1 | d-101@1 none, none",
  "e-no-time=item refused | failed | e-1@2 none, allowed",
  "e-no-state=item refused | failed | ",
  "e-mended=ran 2 2 2 | processed 2 | e-2@5 none, expired; e-3@2 none, allowed",
  "f-refused=item refused | failed | ",
  "f-stale-version=database refused | failed | ",
  "f-mended=ran 1 1 1 | processed 1 | e-1@3 none, held on hold",
  "g-overtaken=ran 1 1 0 | processed 0 | ",
  "g-again=ran 1 1 1 | processed 1 | e-1@5 none, expired",
  "g-changing=ran 2 2 1 | processed 1 | e-3@3 none, held on hold",
  "g-changed=ran 1 1 1 | processed 1 | e-1@6 none, held on hold",
  "h-woke=ran 1 1 1",
  "i-first=ran 1 1 1 | processed 100 | ",
  "i-empty=ran 1 1 1 | processed 0 | ",
  "i-done=ran 0 0 0 | processed 0 | ",
  "i-republished=ran 100 100 100 | processed 100 | 100 orders",
  "i-new-generation=ran 1 1 1 | processed 100 | ",
  "i-moved-on=ran 1 1 1 | processed 100 | ",
  "i-last-page=ran 1 1 1 | processed 1 | ",
  "i-finished=ran 0 0 0 | processed 0 | ",
  "i-not-due=not due",
  "j-native=ran 0 0 0",
  "j-incumbent-waits=processed 0",
  "j-incumbent=processed 0",
  "j-native-waits=not due",
  "j-handed-back=ran 100 100 100 | processed 100 | 100 orders",
];

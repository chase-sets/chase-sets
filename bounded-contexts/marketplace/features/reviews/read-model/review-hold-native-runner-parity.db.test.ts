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
  localProjectionCheckpointKey,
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
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplace } from "../../../index";

const name = "marketplace_review_hold_runner_parity";
const identity = "marketplace-review-hold-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = [
  "marketplace.review-hold.extended",
  "marketplace.review-hold.placed",
  "marketplace.review-hold.reduced",
  "marketplace.review-hold.released",
  "marketplace.review-hold.terminal-recorded",
];

const roles = ["review_hold_source_reader", "review_hold_target_writer", "review_hold_lease_writer"] as const;
const schemas = [
  "review_hold_events",
  "review_hold_native",
  "review_hold_control",
  "review_hold_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_HOLD_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_HOLD_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_HOLD_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_HOLD_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_review_hold_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_review_hold_runner_parity$/u.test(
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
    throw new Error("invalid review hold runner fixture");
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
          [name, "marketplace-review-hold-runner-parity:" + marker, roles, major],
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
  const [source, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplace));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO review_hold_source_reader",
  );
  // A pass upserts hold pages and updates the order's reviews and their
  // subjects' summaries, which the review group owns; the reset truncates the
  // hold pages. The reset clears the subscription's ledger, checkpoint and
  // marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON marketplace_review_hold_pages TO review_hold_target_writer;
        GRANT SELECT,UPDATE ON marketplace_review_pages TO review_hold_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_review_summary_pages TO review_hold_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_review_opportunity_work TO review_hold_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO review_hold_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO review_hold_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO review_hold_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO review_hold_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's own review hold subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const sets = marketplace.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect(set.streamPrefixes).toEqual(["marketplace.review-hold-"]);
  const runner = createSubscriptionRunner("marketplace", target, source, {
    subscriptionName: "marketplace." + identity,
    handlerKind: "projection",
    sourceContextName: "marketplace",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: set.streamPrefixes,
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("marketplace", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = marketplace.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...marketplace, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the review hold lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every column the handler writes, in key order: the hold pages, the reviews'
// held flags and rating contribution, the subjects' summaries and the orders
// the opportunity trigger marks. `generations` also compares how many writes
// the trigger counted, which holds while both sides replay the same facts.
async function rows(db: PgQueryable, generations = false) {
  return {
    holds: (
      await db.query(
        `SELECT order_id,active_support_request_ids,held_directions,held_at::text AS held_at,released_at::text AS released_at,
          last_stream_version::text AS last_stream_version,updated_at::text AS updated_at FROM marketplace_review_hold_pages ORDER BY order_id`,
      )
    ).rows,
    reviews: (
      await db.query(
        `SELECT review_id,held,rating_contribution_status,rating_contribution_version::text AS rating_contribution_version,updated_at::text AS updated_at
          FROM marketplace_review_pages ORDER BY review_id`,
      )
    ).rows,
    summaries: (
      await db.query(
        `SELECT account_id,average_rating_as_seller::text AS seller_average,review_count_as_seller,rating_count_as_seller,rating_1_count_as_seller,
          rating_2_count_as_seller,rating_3_count_as_seller,rating_4_count_as_seller,rating_5_count_as_seller,average_rating_as_buyer::text AS buyer_average,
          review_count_as_buyer,rating_count_as_buyer,rating_1_count_as_buyer,rating_2_count_as_buyer,rating_3_count_as_buyer,rating_4_count_as_buyer,
          rating_5_count_as_buyer,updated_at::text AS updated_at FROM marketplace_review_summary_pages ORDER BY account_id`,
      )
    ).rows,
    // The opportunity trigger on the hold and review pages marks each changed
    // order in the same transaction. Nothing publishes here, so every marked
    // order is pending.
    opportunities: (
      await db.query(
        generations
          ? "SELECT order_id,generation::text AS generation FROM marketplace_review_opportunity_work ORDER BY order_id"
          : "SELECT order_id FROM marketplace_review_opportunity_work ORDER BY order_id",
      )
    ).rows,
  };
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [identity],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "review-hold-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("review hold runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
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

const config = configuration();
it.skipIf(!config)(
  "replays stored review holds natively into the hold, review and summary pages with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing review hold fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_review_hold_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (orderId: string) => "marketplace.review-hold-" + orderId;
      const [placed, extended, reduced, released, terminal] = [
        "marketplace.review-hold.placed",
        "marketplace.review-hold.extended",
        "marketplace.review-hold.reduced",
        "marketplace.review-hold.released",
        "marketplace.review-hold.terminal-recorded",
      ];
      const hold = (type: string, orderId: string, payload: Record<string, unknown>, streamId = stream(orderId)) =>
        appendTo(streamId, type, { orderId, ...payload } as JsonObject);
      const [t1, t2, t3] = ["2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z", "2026-12-03T00:00:00.000Z"];
      // The order's reviews, which the review group writes: each order's
      // buyer-authored review is about the seller and the seller-authored one
      // about the buyer; one is not yet revealed.
      for (const db of [native, inc])
        await db.query(
          `INSERT INTO marketplace_review_pages (review_id,order_id,author_account_id,subject_account_id,author_role,rating,status,submitted_at,updated_at,revealed_at)
            VALUES ('rv_1','ord_1','acc_b','acc_s','buyer',5,'active','2026-11-01Z','2026-11-01Z','2026-11-02Z'),
                   ('rv_2','ord_1','acc_s','acc_b','seller',4,'active','2026-11-01Z','2026-11-01Z','2026-11-02Z'),
                   ('rv_3','ord_2','acc_c','acc_s','buyer',1,'active','2026-11-01Z','2026-11-01Z','2026-11-02Z'),
                   ('rv_4','ord_2','acc_s','acc_c','seller',5,'active','2026-11-01Z','2026-11-01Z',NULL),
                   ('rv_5','ord_5','acc_b','acc_s','buyer',4,'active','2026-11-01Z','2026-12-09Z','2026-11-02Z')`,
        );
      const ts = (db = inc, c = otherControl, owner = "review-hold-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "review-hold-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      const receipts: string[] = [];
      // Each comparison names the receipts so far, so a mismatch shows what
      // the native runner reported.
      // Until the native-only rebuild in g, both sides apply the same facts
      // the same number of times, so the trigger's write counts match too.
      let sameWrites = true;
      async function parity() {
        const seen = receipts.join(" ");
        // The quarantine first: it names a refused statement, which the rows
        // would only show as missing.
        expect(await quarantineDetail(native), seen).toEqual(await quarantineDetail(inc));
        expect(await ledger(native), seen).toEqual(await ledger(inc));
        expect(await rows(native, sameWrites), seen).toEqual(await rows(inc, sameWrites));
      }
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A hold placed, reduced and released on one order, re-scoring both
        // reviews and both subjects' summaries; a hold extended over two
        // directions with ids that need array escaping, a null and a number;
        // a terminal record with no start on an order with no reviews, which
        // holds nothing and releases nothing. Another type on a hold stream and
        // a hold outside the prefix are passed over.
        await hold(placed, "ord_1", {
          activeSupportRequestIds: ["sr_1"],
          heldDirections: ["buyer-to-seller"],
          holdStartedAt: t1,
          lifecycleAt: t1,
        });
        await hold(extended, "ord_2", {
          activeSupportRequestIds: ['sr "q"', "c\\d", null, 7, ""],
          heldDirections: ["buyer-to-seller", "seller-to-buyer"],
          holdStartedAt: t1,
          lifecycleAt: t2,
        });
        await hold(reduced, "ord_1", {
          activeSupportRequestIds: [],
          heldDirections: ["seller-to-buyer"],
          holdStartedAt: t1,
          lifecycleAt: t2,
        });
        await hold(released, "ord_1", {
          activeSupportRequestIds: [],
          heldDirections: [],
          holdStartedAt: null,
          lifecycleAt: t3,
        });
        await hold(terminal, "ord_3", { activeSupportRequestIds: [], heldDirections: [], lifecycleAt: t3 });
        await appendTo(stream("ord_1"), "marketplace.review.submitted", { orderId: "ord_1" });
        await hold(
          placed,
          "ord_9",
          { heldDirections: ["buyer-to-seller"], lifecycleAt: t1 },
          "marketplace.review-ord_9",
        );
        note("a", await probe());
        await ts();
        await parity();
        note(
          "a-holds",
          JSON.stringify((await rows(native)).holds.map((h) => [h.order_id, h.active_support_request_ids])),
        );
        note(
          "a-held",
          JSON.stringify((await rows(native)).reviews.map((r) => [r.review_id, r.held, r.rating_contribution_status])),
        );
        note("a-summaries", String((await rows(native)).summaries.length));
        console.info("a: holds, reviews, summaries, array rendering and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await hold(placed, "ord_5", {
          activeSupportRequestIds: ["sr_5"],
          heldDirections: ["buyer-to-seller"],
          holdStartedAt: t2,
          lifecycleAt: t2,
        });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "review-hold-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "review-hold-incumbent" });
        await hold(released, "ord_5", {
          activeSupportRequestIds: [],
          heldDirections: [],
          holdStartedAt: null,
          lifecycleAt: t3,
        });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "review-hold-native" });
        await ts();
        await parity();
        // The later review time is kept: updated_at only moves forward.
        expect((await rows(native)).reviews.find((r) => r.review_id === "rv_5")).toMatchObject({
          held: false,
          updated_at: "2026-12-09 00:00:00+00",
        });
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker truncates the hold pages and replays every
        // transition over the kept reviews and summaries, settling revision 1.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "review-hold-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 over the kept reviews");

        // An operator's rebuild replays even a current group.
        sameWrites = false;
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL rejects a missing order id, a time it cannot parse, a
        // scalar that is not an array literal and nested arrays of different
        // depths, each quarantining its stream (and a later transition on the
        // first stream is deferred) while another stream keeps moving.
        await appendTo(stream("ord_q1"), placed, { heldDirections: [], lifecycleAt: t1 });
        await hold(released, "ord_q1", { heldDirections: [], holdStartedAt: null, lifecycleAt: t2 });
        await hold(placed, "ord_q2", { heldDirections: [], lifecycleAt: "not a time" });
        await hold(placed, "ord_q3", { heldDirections: "buyer-to-seller", lifecycleAt: t1 });
        await hold(placed, "ord_q4", { activeSupportRequestIds: [["a"], "b"], heldDirections: [], lifecycleAt: t1 });
        await hold(extended, "ord_2", {
          activeSupportRequestIds: ["sr_2"],
          heldDirections: ["seller-to-buyer"],
          holdStartedAt: t1,
          lifecycleAt: t3,
        });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("ord_q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "review-hold-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("ord_q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: rejections quarantine the same streams; retries match");

        // An object element bound into the request ids: the native runner
        // stalls the group without writing, and the incumbent applies it on
        // handback with its JSON text as the element.
        const ledgerBefore = await ledger(native);
        const blockedBefore = (await quarantineDetail(native)).blocked;
        const rowsBefore = await rows(native);
        const at = await hold(placed, "ord_o", {
          activeSupportRequestIds: [{ b: 1, a: 2 }],
          heldDirections: [],
          lifecycleAt: t1,
        });
        note("o-native", await probe());
        expect((await checkpoint(native)).pos).toBe(String(at - 1));
        const stalled = await ledger(native);
        expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
        expect(stalled.slice(ledgerBefore.length)).toMatchObject([
          { global_position: String(at), status: "transient" },
        ]);
        expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
        expect(await rows(native)).toEqual(rowsBefore);
        note("o-incumbent", String((await ts(native, control, "review-hold-incumbent")).processed));
        note("o-resume", await probe());
        await ts();
        await parity();
        note(
          "o-row",
          JSON.stringify((await rows(native)).holds.find((h) => h.order_id === "ord_o")?.active_support_request_ids),
        );
        console.info("o: an object element stalls the native group; the incumbent applies it on handback");

        // A lost recovery marker with blocked streams and the stalled fact in
        // the history: both replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "review-hold-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        // The native replay stops again at the stalled fact, which needs the
        // same handback; the incumbent's replay applies it. Every earlier
        // entry matches.
        const [nl, il] = [await ledger(native), await ledger(inc)];
        expect(nl.slice(0, -1)).toEqual(il.slice(0, nl.length - 1));
        note("e-ledger", JSON.stringify([nl.length, il.length, nl.at(-1)?.stream_id, nl.at(-1)?.status]));
        console.info("e: replay with blocked streams settles the same on both; the stall stops the native replay");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 7 5",
  'a-holds=[["ord_1",[]],["ord_2",["sr \\"q\\"","c\\\\d",null,"7",""]],["ord_3",[]]]',
  'a-held=[["rv_1",false,true],["rv_2",false,true],["rv_3",true,false],["rv_4",true,false],["rv_5",false,false]]',
  "a-summaries=3",
  "b-incumbent=1",
  "b-native=applied 9 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 9 0",
  "g-steps=reset,completed",
  "g-after=applied 9 0",
  "d=applied 15 6",
  'd-blocked=[["marketplace.review-hold-ord_q1",1],["marketplace.review-hold-ord_q2",0],["marketplace.review-hold-ord_q3",0],["marketplace.review-hold-ord_q4",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 16 0",
  'o-row=["{\\"a\\":2,\\"b\\":1}"]',
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'marketplace.marketplace-review-hold-projection' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
  'e-ledger=[13,13,"marketplace.review-hold-ord_o","transient"]',
];

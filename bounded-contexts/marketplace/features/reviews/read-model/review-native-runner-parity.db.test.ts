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

const name = "marketplace_review_runner_parity";
const identity = "marketplace-review-projection";
const key = identity + ":marketplace:v1";
const leaseName = "projection-group:marketplace." + identity;
const eventTypes = [
  "marketplace.review-scoring.disposition-projected.v1",
  "marketplace.review.feedback-redacted",
  "marketplace.review.reply-submitted",
  "marketplace.review.reply-withdrawn",
  "marketplace.review.revealed",
  "marketplace.review.submitted",
  "marketplace.review.updated",
  "marketplace.review.withdrawn",
];

const roles = ["review_source_reader", "review_target_writer", "review_lease_writer"] as const;
const schemas = ["review_events", "review_native", "review_control", "review_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_review_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_review_runner_parity$/u.test(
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
    throw new Error("invalid review runner fixture");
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
          [name, "marketplace-review-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO review_source_reader",
  );
  // A pass writes the review, scoring and summary pages, which the reset
  // truncates, and reads the hold pages. The review pages' trigger marks each
  // changed order's opportunity work. The reset clears the subscription's
  // ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON marketplace_review_pages,marketplace_review_scoring_pages,marketplace_review_summary_pages TO review_target_writer;
        GRANT SELECT ON marketplace_review_hold_pages TO review_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_review_opportunity_work TO review_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO review_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO review_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO review_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO review_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Marketplace's own review subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const sets = marketplace.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect(set.streamPrefixes).toEqual(["marketplace.review-"]);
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
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 2 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the review lease");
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
// Every column of the group's three tables, in key order, and the orders the
// opportunity trigger marks. `generations` also compares how many writes the
// trigger counted, which holds while both sides replay the same facts.
async function rows(db: PgQueryable, generations = false) {
  const table = async (name: string, keyColumn: string) =>
    (await db.query<{ row: string }>(`SELECT p::text AS row FROM ${name} AS p ORDER BY ${keyColumn}`)).rows.map(
      (r) => r.row,
    );
  return {
    reviews: await table("marketplace_review_pages", "review_id"),
    scoring: await table("marketplace_review_scoring_pages", "order_id"),
    summaries: await table("marketplace_review_summary_pages", "account_id"),
    // Nothing publishes here, so every marked order is pending.
    opportunities: (
      await db.query(
        generations
          ? "SELECT order_id,generation::text AS generation FROM marketplace_review_opportunity_work ORDER BY order_id"
          : "SELECT order_id FROM marketplace_review_opportunity_work ORDER BY order_id",
      )
    ).rows,
  };
}
async function review(db: PgQueryable, id: string) {
  return (await db.query<Record<string, unknown>>("SELECT * FROM marketplace_review_pages WHERE review_id=$1", [id]))
    .rows[0];
}
async function summary(db: PgQueryable, id: string) {
  return (
    await db.query<Record<string, unknown>>("SELECT * FROM marketplace_review_summary_pages WHERE account_id=$1", [id])
  ).rows[0];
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
  const dir = await mkdtemp(join(tmpdir(), "review-runner-"));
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
        if (!(await done)) throw new Error("review runner exited without receipt");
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
  "replays stored review facts natively into the review, scoring and summary pages with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing review fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_review_fixture",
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
      const stream = (id: string) => "marketplace.review-" + id;
      const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
      const fact = (type: string, reviewId: string, payload: Record<string, unknown>, streamId = stream(reviewId)) =>
        appendTo(streamId, "marketplace.review." + type, { reviewId, ...payload } as JsonObject);
      // A review of the seller by the order's buyer, or by default the reverse
      // for `seller`. Without a window it is revealed at once.
      const submitted = (
        reviewId: string,
        orderId: string,
        authorRole: "buyer" | "seller",
        rating: unknown,
        payload: Record<string, unknown> = {},
      ) =>
        fact("submitted", reviewId, {
          orderId,
          authorAccountId: authorRole === "buyer" ? "acc_b" : "acc_s",
          subjectAccountId: authorRole === "buyer" ? "acc_s" : "acc_b",
          authorRole,
          rating,
          feedback: "Feedback " + reviewId,
          submittedAt: at(1),
          ...payload,
        });
      const policy = "resolution-aware-v1";
      const scored = (orderId: string, payload: Record<string, unknown> = {}, streamId = "scoring-" + orderId) =>
        appendTo(stream(streamId), "marketplace.review-scoring.disposition-projected.v1", {
          factSchemaVersion: 1,
          orderId,
          policyVersion: policy,
          supportFacts: [],
          sourceFactVersions: [
            { supportRequestId: "sr_1", sourceStreamVersion: 3, status: "resolved", extra: true },
            { supportRequestId: "sr_2", sourceStreamVersion: 1.5, status: "open" },
          ],
          buyerToSeller: { scoringDisposition: "context-only", reasonCode: "reviewer-responsible" },
          sellerToBuyer: { scoringDisposition: "included", reasonCode: "subject-responsible" },
          operationalSignal: null,
          projectedAt: at(6),
          ...payload,
        } as JsonObject);
      // The hold pages, which the review hold group writes: ord_h holds what
      // its buyer says about the seller, not the reverse.
      for (const db of [native, inc])
        await db.query(
          `INSERT INTO marketplace_review_hold_pages (order_id,active_support_request_ids,held_directions,held_at,last_stream_version,updated_at)
            VALUES ('ord_h','{sr_h}','{buyer-to-seller}','2026-11-30Z',1,'2026-11-30Z')`,
        );
      const ts = (db = inc, c = otherControl, owner = "review-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "review-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
        // Submissions: revealed at once or hidden until the reveal; held in one
        // direction by the order's hold; scored, unscored, unattributed and
        // under an unknown policy; and submitted again under the same id.
        await submitted("rv_1", "ord_1", "buyer", 5);
        await submitted("rv_2", "ord_1", "seller", "4", { feedback: null, reviewWindowExpiresAt: at(20) });
        await submitted("rv_3", "ord_h", "buyer", 1);
        await submitted("rv_4", "ord_h", "seller", 3, { reviewWindowExpiresAt: null });
        await submitted("rv_5", "ord_5", "buyer", 2, {
          scoringDisposition: "context-only",
          scoringReasonCode: "reviewer-responsible",
          scoringPolicyVersion: policy,
          scoringSourceFactVersions: [
            { status: "open", sourceStreamVersion: 2, supportRequestId: 'sr "5"' },
            { supportRequestId: "sr_6", sourceStreamVersion: "2", status: "open" },
          ],
          scoringOperationalSignal: "responsibility-missing",
        });
        await submitted("rv_6", "ord_6", "buyer", 2, { scoringPolicyVersion: "v0" });
        await submitted("rv_7", "ord_7", "buyer", 2, { resolutionContext: { outcome: "refund" } });
        await submitted("rv_8", "ord_8", "buyer", 1);
        await submitted("rv_8", "ord_8", "buyer", 4, { submittedAt: at(2) });
        // An edit, two withdrawals, a redaction, a reply and its withdrawal,
        // and a reveal that only the first of two takes.
        await fact("updated", "rv_1", { rating: 3, feedback: null, updatedAt: at(3) });
        await fact("withdrawn", "rv_5", { withdrawnAt: at(3) });
        await fact("withdrawn", "rv_6", {
          withdrawnAt: at(4),
          actorType: "operator",
          operatorUserId: "usr_operator",
          reason: "abuse",
        });
        await fact("feedback-redacted", "rv_7", {
          redactedAt: at(4),
          operatorUserId: "usr_operator",
          reason: "personal data",
        });
        await fact("reply-submitted", "rv_7", { replyId: "rr_7", feedback: "Thanks", submittedAt: at(5) });
        await fact("reply-submitted", "rv_8", { replyId: "rr_8", feedback: "Sorry", submittedAt: at(5) });
        await fact("reply-withdrawn", "rv_8", { withdrawnAt: at(6) });
        await fact("revealed", "rv_2", { revealedAt: at(5), reason: "counterpart-submitted" });
        await fact("revealed", "rv_2", { revealedAt: at(9), reason: "window-expired" });
        // None of these finds a review, so no summary is refreshed either.
        for (const [type, when] of [
          ["updated", "updatedAt"],
          ["withdrawn", "withdrawnAt"],
          ["revealed", "revealedAt"],
        ] as const)
          await fact(type, "rv_none", { rating: 1, feedback: null, reason: "x", [when]: at(9) });
        // An empty subject is refreshed by its submission but not by the edit,
        // whose returned subject is falsy.
        await submitted("rv_9", "ord_9", "buyer", 5, { subjectAccountId: "" });
        await fact("updated", "rv_9", { rating: 1, feedback: "edited", updatedAt: at(8) });
        // Both of ord_10's reviews are about one account.
        await submitted("rv_10", "ord_10", "buyer", 5, { subjectAccountId: "acc_x" });
        await submitted("rv_11", "ord_10", "seller", 2, { subjectAccountId: "acc_x" });
        // Scoring: both directions of an order, one under an unknown policy, one
        // with malformed directions, one with no reviews, and one a newer fact
        // already superseded, which leaves the order's reviews alone.
        await scored("ord_1");
        await scored("ord_10", { policyVersion: "v0" });
        await scored("ord_8", { buyerToSeller: null, sellerToBuyer: ["included"], operationalSignal: "other" });
        await scored("ord_none", { operationalSignal: "responsibility-unrecognized" });
        await scored("ord_7", {
          buyerToSeller: { scoringDisposition: "included", reasonCode: "normal-completion" },
          operationalSignal: "responsibility-missing",
          projectedAt: at(2),
        });
        await scored("ord_7", { projectedAt: at(3) });
        await scored("ord_7", { projectedAt: at(30), operationalSignal: "responsibility-missing" }, "scoring-late");
        // Another type on a review stream, a hold on the shared prefix and a
        // review outside it are passed over.
        await appendTo(stream("rv_1"), "marketplace.review.noted", { reviewId: "rv_1" });
        await appendTo(stream("hold-ord_1"), "marketplace.review-hold.placed", { orderId: "ord_1" });
        await fact("updated", "rv_1", { rating: 1, feedback: "x", updatedAt: at(9) }, "marketplace.reviews-rv_1");
        note("a", await probe());
        await ts();
        await parity();
        expect(await review(native, "rv_1")).toMatchObject({
          rating: 3,
          feedback: null,
          scoring_disposition: "context-only",
          scoring_source_fact_versions: [{ supportRequestId: "sr_1", sourceStreamVersion: 3, status: "resolved" }],
          rating_contribution_status: false,
          withdrawn_by_actor_type: null,
        });
        expect(await review(native, "rv_2")).toMatchObject({
          rating: 4,
          reveal_reason: "counterpart-submitted",
          scoring_reason_code: "subject-responsible",
          rating_contribution_status: true,
        });
        expect(await review(native, "rv_3")).toMatchObject({ held: true, rating_contribution_status: false });
        expect(await review(native, "rv_4")).toMatchObject({ held: false, rating_contribution_status: true });
        expect(await review(native, "rv_5")).toMatchObject({
          status: "withdrawn",
          withdrawn_by_actor_type: "author",
          scoring_source_fact_versions: [{ supportRequestId: 'sr "5"', sourceStreamVersion: 2, status: "open" }],
        });
        expect(await review(native, "rv_6")).toMatchObject({
          withdrawn_by_actor_type: "operator",
          moderation_reason: "abuse",
          scoring_policy_version: "unrecognized",
        });
        expect(await review(native, "rv_7")).toMatchObject({
          feedback: null,
          reply_status: "active",
          scoring_reason_code: "reviewer-responsible",
          scoring_operational_signal: null,
        });
        expect(await review(native, "rv_8")).toMatchObject({ rating: 4, reply_status: "withdrawn" });
        expect(await review(native, "rv_none")).toBeUndefined();
        expect(await summary(native, "acc_b")).toMatchObject({
          average_rating_as_buyer: "3.50",
          review_count_as_buyer: 2,
          review_count_as_seller: 0,
        });
        expect(await summary(native, "")).toMatchObject({ rating_5_count_as_seller: 1, rating_1_count_as_seller: 0 });
        expect(await summary(native, "acc_x")).toMatchObject({
          review_count_as_seller: 1,
          review_count_as_buyer: 1,
          rating_count_as_seller: 0,
        });
        console.info("a: every statement, the hold read, the scoring normalizers, the version guard and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await submitted("rv_20", "ord_20", "buyer", 5);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "review-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "review-incumbent" });
        await fact("updated", "rv_20", { rating: 2, feedback: "changed", updatedAt: at(10) });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "review-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker truncates the three pages and replays every
        // fact, settling revision 2. A stray row in each shows the truncate ran.
        const kept = await rows(native);
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(`INSERT INTO marketplace_review_summary_pages (account_id,updated_at) VALUES ('stray',now());
            INSERT INTO marketplace_review_scoring_pages VALUES ('stray','included','x','included','x','x','[]',NULL,1,now())`);
        }
        // The scoring table's trigger marked the stray order, and a truncate leaves that mark.
        const replayed = { ...kept, opportunities: [...kept.opportunities, { order_id: "stray" }] };
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "review-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await rows(native)).toEqual(replayed);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 2 with the incumbent's rows");

        // An operator's rebuild replays even a current group.
        sameWrites = false;
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(replayed);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL rejects a rating that is not whole, a missing subject or
        // time, a time it cannot parse and a second active review in one
        // direction, and the scoring normalizer throws without an order or a
        // time. Each quarantines its stream (and a later fact on the first is
        // deferred) while another stream keeps moving.
        await submitted("rv_q1", "ord_q1", "buyer", 4.5);
        await fact("updated", "rv_q1", { rating: 4, feedback: null, updatedAt: at(11) });
        await submitted("rv_q2", "ord_q2", "buyer", 5, { subjectAccountId: null });
        await submitted("rv_q3", "ord_q3", "buyer", 5, { submittedAt: "not a time" });
        await submitted("rv_q4", "ord_20", "buyer", 5);
        await submitted("rv_q5", "ord_q5", "buyer", 5, { submittedAt: undefined });
        await scored("ord_q6", { orderId: 6 });
        await scored("ord_q7", { projectedAt: null });
        await scored("ord_q8", { projectedAt: "not a time" });
        await fact("updated", "rv_4", { rating: 5, feedback: "better", updatedAt: at(12) });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("rv_q3") }));
        note("d-retry-thrown", await probe({ retry: stream("scoring-ord_q6") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        for (const id of ["rv_q3", "scoring-ord_q6"]) {
          const retried = await leased(otherControl, "review-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(stream(id), ctx),
          );
          note("d-retry-incumbent", String(retried.state));
        }
        await parity();
        console.info("d: rejections and normalizer throws quarantine the same streams; retries match");

        // An object bound as feedback: the native runner stalls the group
        // without writing, and the incumbent applies it on handback with its
        // JSON text.
        const ledgerBefore = await ledger(native);
        const blockedBefore = (await quarantineDetail(native)).blocked;
        const rowsBefore = await rows(native);
        const stalledAt = await submitted("rv_o", "ord_o", "buyer", 5, { feedback: { b: 1, a: 2 } });
        note("o-native", await probe());
        expect((await checkpoint(native)).pos).toBe(String(stalledAt - 1));
        const stalled = await ledger(native);
        expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
        expect(stalled.slice(ledgerBefore.length)).toMatchObject([
          { global_position: String(stalledAt), status: "transient" },
        ]);
        expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
        expect(await rows(native)).toEqual(rowsBefore);
        note("o-incumbent", String((await ts(native, control, "review-incumbent")).processed));
        note("o-resume", await probe());
        await ts();
        await parity();
        note("o-row", String((await review(native, "rv_o"))?.feedback));
        console.info("o: an object value stalls the native group; the incumbent applies it on handback");

        // A lost recovery marker with blocked streams and the stalled fact in
        // the history: both replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "review-incumbent", (ctx) =>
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

const RECEIPTS = ["empty=applied 0 0",
        "a=applied 35 32",
        "b-incumbent=1",
        "b-native=applied 37 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        "f-generation={\"state\":\"active\",\"rebuilding\":false,\"projection_revision\":2}",
        "f-current=current",
        "f-after=applied 37 0",
        "g-steps=reset,completed",
        "g-after=applied 37 0",
        "d=applied 47 10",
        "d-blocked=[[\"marketplace.review-rv_q1\",1],[\"marketplace.review-rv_q2\",0],[\"marketplace.review-rv_q3\",0],[\"marketplace.review-rv_q4\",0],[\"marketplace.review-rv_q5\",0],[\"marketplace.review-scoring-ord_q6\",0],[\"marketplace.review-scoring-ord_q7\",0],[\"marketplace.review-scoring-ord_q8\",0]]",
        "d-retry=still blocked",
        "d-retry-thrown=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "d-retry-incumbent=still-blocked",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 48 0",
        "o-row={\"a\":2,\"b\":1}",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'marketplace.marketplace-review-projection' cannot complete rebuild with blocked streams.",
        "e-generation={\"state\":\"rebuilding\",\"rebuilding\":true,\"projection_revision\":2}",
        "e-ledger=[44,44,\"marketplace.review-rv_o\",\"transient\"]"];

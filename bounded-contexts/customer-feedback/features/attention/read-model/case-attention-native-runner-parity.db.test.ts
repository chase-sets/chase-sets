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
import { module as customerFeedback } from "../../../index";

const name = "customer_feedback_attention_runner_parity";
const identity = "customer-feedback-case-attention-projection";
const key = identity + ":customer-feedback:v1";
const leaseName = "projection-group:customer-feedback." + identity;
const eventTypes = [
  "customer-feedback.attention.digest-delivery-outcome-recorded",
  "customer-feedback.attention.digest-requested",
  "customer-feedback.case.assigned",
  "customer-feedback.case.attention-delivery-outcome-recorded",
  "customer-feedback.case.attention-requested",
  "customer-feedback.case.closed",
  "customer-feedback.case.disposition-set",
  "customer-feedback.case.due-date-set",
  "customer-feedback.case.follow-up-consent-withdrawn",
  "customer-feedback.case.follow-up-delivery-outcome-recorded",
  "customer-feedback.case.follow-up-outcome-recorded",
  "customer-feedback.case.follow-up-requested",
  "customer-feedback.case.follow-up-sent",
  "customer-feedback.case.opened",
  "customer-feedback.case.priority-set",
  "customer-feedback.case.reopened",
  "customer-feedback.case.response-redacted",
  "customer-feedback.case.triaged",
  "customer-feedback.case.unassigned",
  "customer-feedback.case.work-item-linked",
  "customer-feedback.case.work-item-unlinked",
];
const roles = ["attention_source_reader", "attention_target_writer", "attention_lease_writer"] as const;
const schemas = [
  "attention_events",
  "attention_native",
  "attention_control",
  "attention_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CUSTOMER_FEEDBACK_ATTENTION_RUNNER_URL,
    marker = process.env.CUSTOMER_FEEDBACK_ATTENTION_RUNNER_MARKER,
    binary = process.env.CUSTOMER_FEEDBACK_ATTENTION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CUSTOMER_FEEDBACK_ATTENTION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/customer_feedback_attention_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/customer_feedback_attention_runner_parity$/u.test(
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
    throw new Error("invalid customer feedback attention runner fixture");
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
          [name, "customer-feedback-attention-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(customerFeedback));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO attention_source_reader",
  );
  // A pass inserts and updates attention and digest rows; the reset truncates them.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON customer_feedback_case_attention,customer_feedback_attention_digest_runs TO attention_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO attention_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO attention_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO attention_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO attention_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Customer Feedback's own case attention subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = customerFeedback.createServices(createProjectionAwarePool(target), {});
  const sets = customerFeedback.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("customer-feedback", target, source, {
    subscriptionName: "customer-feedback." + identity,
    handlerKind: "projection",
    sourceContextName: "customer-feedback",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["customer-feedback."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("customer-feedback", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (customerFeedback.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "customer-feedback",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...customerFeedback, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the attention lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='customer-feedback' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every column of both tables as text, so timestamptz normalization is the
// stored one; the times come from the facts.
async function rows(db: PgQueryable) {
  const attention = (
    await db.query<Record<string, string | null>>(
      `SELECT attention_id,case_id,state,reason,rule_version,rating::text AS rating,priority,owner_id,opened_at::text AS opened_at,
        triaged_at::text AS triaged_at,due_at::text AS due_at,triage_due_at::text AS triage_due_at,closed_at::text AS closed_at,
        delivery_status,delivery_reference,delivery_reported_at::text AS delivery_reported_at,created_at::text AS created_at,
        updated_at::text AS updated_at,last_stream_version::text AS last_stream_version
        FROM customer_feedback_case_attention ORDER BY attention_id`,
    )
  ).rows;
  const digests = (
    await db.query<Record<string, string | null>>(
      `SELECT digest_id,window_start::text AS window_start,window_end::text AS window_end,group_key,recipient_user_id,
        item_count::text AS item_count,capped::text AS capped,status,delivery_reference,requested_at::text AS requested_at,
        reported_at::text AS reported_at,updated_at::text AS updated_at
        FROM customer_feedback_attention_digest_runs ORDER BY digest_id`,
    )
  ).rows;
  return { attention, digests };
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
  const dir = await mkdtemp(join(tmpdir(), "case-attention-runner-"));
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
        if (!(await done)) throw new Error("case attention runner exited without receipt");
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
  "replays stored case attention facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing case attention fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_case_attention_fixture",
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
      const at = "2026-12-01T00:00:00.000Z";
      const acted = "2026-11-30T12:00:00.000Z";
      const stream = (id: string) => "customer-feedback.feedback-case-" + id;
      const digestStream = (id: string) => "customer-feedback.attention-digest-" + id;
      const fact = (type: string, id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "customer-feedback.case." + type, {
          caseId: id,
          actorId: "usr_1",
          actedAt: acted,
          ...data,
        } as JsonObject);
      const requested = (id: string, extra: Record<string, unknown> = {}, streamId = stream(id)) =>
        fact(
          "attention-requested",
          id,
          {
            attentionId: "att_" + id,
            reason: "low-score",
            ruleVersion: "low-score-v1",
            rating: 2,
            priority: "high",
            ownerId: "usr_2",
            dueAt: null,
            ...extra,
          },
          streamId,
        );
      const digest = (id: string, extra: Record<string, unknown> = {}) =>
        appendTo(digestStream(id), "customer-feedback.attention.digest-requested", {
          eventSchemaVersion: 1,
          digestId: id,
          windowStart: acted,
          windowEnd: at,
          groupKey: "team:support",
          teamKey: "support",
          recipientUserId: "usr_3",
          items: [
            { attentionId: "att_fbc_a", caseId: "fbc_a", priority: "high", reason: "low-score", adminHref: "/a" },
          ],
          capped: false,
          requestedAt: at,
          ...extra,
        } as JsonObject);
      const digestOutcome = (id: string, extra: Record<string, unknown> = {}) =>
        appendTo(digestStream(id), "customer-feedback.attention.digest-delivery-outcome-recorded", {
          eventSchemaVersion: 1,
          digestId: id,
          deliveryReference: "dr_" + id,
          outcome: "sent",
          reportedAt: at,
          ...extra,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "attention-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "attention-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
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
      const attentionRow = async (caseId: string) => (await rows(native)).attention.find((a) => a.case_id === caseId);
      const digestRow = async (digestId: string) => (await rows(native)).digests.find((d) => d.digest_id === digestId);

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // An attention row through every case fact it follows: triage,
        // ownership, priority, due date, delivery, closure, a repeated request
        // that reactivates it, reopening and unassignment. The case facts it
        // does not follow write nothing.
        await fact("opened", "fbc_a");
        await requested("fbc_a");
        await fact("triaged", "fbc_a");
        await fact("assigned", "fbc_a", { ownerId: "usr_3" });
        await fact("priority-set", "fbc_a", { priority: "urgent" });
        await fact("due-date-set", "fbc_a", { dueAt: at });
        await fact("attention-delivery-outcome-recorded", "fbc_a", {
          attentionId: "att_fbc_a",
          outcome: "sent",
          deliveryReference: "ad_1",
          actedAt: at,
        });
        await fact("work-item-linked", "fbc_a", { workItem: { kind: "issue", reference: "I-1" } });
        await fact("disposition-set", "fbc_a", { disposition: "duplicate" });
        await fact("follow-up-requested", "fbc_a", { recipientAccountId: "acc_1" });
        await fact("closed", "fbc_a");
        await requested("fbc_a", { priority: "low", reason: "reopened", ownerId: null });
        await fact("reopened", "fbc_a");
        await fact("unassigned", "fbc_a");
        // Each priority's triage time, an offset time, falsy and truthy owners
        // and a numeric rating and case id.
        await requested("fbc_b", { priority: "urgent", ownerId: "" });
        await requested("fbc_c", { priority: "low", actedAt: "2026-11-30T06:00:00-06:00", ownerId: 0 });
        await requested("fbc_d", { priority: "normal", ownerId: "usr_4", rating: "1", dueAt: at });
        await requested("fbc_e", { caseId: 7, ownerId: 1 });
        await fact("triaged", "fbc_e", { caseId: 7 });
        // A case fact for a case with no attention row, then digests: one
        // delivered, one repeated, one with no recipient, a capped string and
        // an object item list.
        await fact("triaged", "fbc_none");
        // A stale fact (a lower stream version for fbc_a's case) is skipped by
        // the version guard, and the case facts the attention row does not
        // follow write nothing.
        await fact("assigned", "fbc_a", { ownerId: "usr_stale" }, stream("fbc_a_old"));
        await fact("follow-up-sent", "fbc_n", { deliveryReference: "d_1" });
        await fact("follow-up-delivery-outcome-recorded", "fbc_n", { outcome: "sent" });
        await fact("follow-up-outcome-recorded", "fbc_n", { outcome: "resolved" });
        await fact("follow-up-consent-withdrawn", "fbc_n");
        await fact("response-redacted", "fbc_n", { scope: "all" });
        await fact("work-item-unlinked", "fbc_n", { workItem: null });
        await digest("dig_1");
        await digest("dig_1", { windowStart: at, items: [] });
        await digestOutcome("dig_1", { outcome: "failed", deliveryReference: null });
        await digest("dig_2", { recipientUserId: null, capped: true, items: "ab" });
        await digest("dig_3", { recipientUserId: "", items: { length: 4 } });
        await digestOutcome("dig_none");
        // A fact outside the prefix and another type are passed over.
        await requested("fbc_z", {}, "customer-feedbackx.feedback-case-fbc_z");
        await appendTo(stream("fbc_a"), "customer-feedback.survey.submitted", { at } as JsonObject);
        note("a", await probe());
        await ts();
        await parity();
        expect(await attentionRow("fbc_a")).toMatchObject({
          state: "active",
          reason: "reopened",
          priority: "low",
          owner_id: null,
          closed_at: null,
          delivery_status: "sent",
          delivery_reference: "ad_1",
          last_stream_version: "14",
        });
        expect((await attentionRow("fbc_a"))?.triaged_at).not.toBeNull();
        expect(await attentionRow("fbc_b")).toMatchObject({ delivery_status: "no-recipient" });
        expect(await attentionRow("fbc_c")).toMatchObject({ delivery_status: "no-recipient" });
        expect(await attentionRow("fbc_d")).toMatchObject({ delivery_status: "pending", rating: "1" });
        expect(await attentionRow("7")).toMatchObject({ delivery_status: "pending" });
        expect(await attentionRow("fbc_none")).toBeUndefined();
        expect(await attentionRow("fbc_z")).toBeUndefined();
        expect(await digestRow("dig_1")).toMatchObject({ item_count: "1", status: "failed", delivery_reference: null });
        expect(await digestRow("dig_2")).toMatchObject({ item_count: "2", capped: "true", status: "no-recipient" });
        expect(await digestRow("dig_3")).toMatchObject({ item_count: "4", status: "no-recipient" });
        expect(await digestRow("dig_none")).toBeUndefined();
        console.info("a: every fact type, triage times, truthiness, digests and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await fact("closed", "fbc_c");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "attention-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "attention-incumbent" });
        await fact("reopened", "fbc_c");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "attention-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, as the incumbent's own sync does on its
        // target. Stray rows show the truncate ran on both tables.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `INSERT INTO customer_feedback_case_attention (attention_id,case_id,state,reason,rule_version,rating,priority,opened_at,triage_due_at)
              VALUES ('att_stray','fbc_stray','active','low-score','r',1,'low',now(),now())`,
          );
          await db.query(
            `INSERT INTO customer_feedback_attention_digest_runs (digest_id,window_start,window_end,group_key,item_count,capped,status,requested_at)
              VALUES ('dig_stray',now(),now(),'g',0,false,'pending',now())`,
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "attention-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await rows(native)).attention.map((a) => a.case_id)).not.toContain("fbc_stray");
        expect((await rows(native)).digests.map((d) => d.digest_id)).not.toContain("dig_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate, and the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE attention_dependent (attention_id text REFERENCES customer_feedback_case_attention (attention_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE attention_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The handler's throws quarantine the stream on both sides: a
        // priority with no rule entry, an inherited one, a time V8 reads as
        // NaN and a digest with no items. So do PostgreSQL's rejections: a
        // rating out of range, an unknown reason, a due date that does not
        // parse, a missing attention id and an unknown digest outcome. Later
        // facts on those streams are deferred while another stream moves.
        await requested("fbc_q1", { priority: "critical" });
        await fact("triaged", "fbc_q1");
        await requested("fbc_q2", { priority: "constructor" });
        await requested("fbc_q3", { actedAt: "" });
        await digest("dig_q4", { items: null });
        await requested("fbc_q5", { rating: 9 });
        await requested("fbc_q6", { reason: "other" });
        await requested("fbc_q7", { dueAt: "not-a-time" });
        await requested("fbc_q8", { attentionId: null });
        await digest("dig_q9");
        await digestOutcome("dig_q9", { outcome: "weird" });
        await fact("priority-set", "fbc_b", { priority: "low" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("fbc_q5") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "attention-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("fbc_q5"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: handler throws and PostgreSQL rejections quarantine the same streams; retries match");

        // Binds and times this port does not build stall the native group
        // without writing: an array owner (a PostgreSQL array literal), an
        // object delivery reference (JSON text) and a date-only time (V8's
        // legacy parser). The incumbent applies each on handback.
        const stalls: [string, () => Promise<number>][] = [
          ["c", () => fact("assigned", "fbc_s1", { ownerId: ["a", "b"] })],
          ["o", () => digestOutcome("dig_s2", { deliveryReference: { id: "x" } })],
          ["r", () => requested("fbc_s3", { actedAt: "2026-11-30" })],
        ];
        await requested("fbc_s1");
        await digest("dig_s2");
        note("s-setup", await probe());
        await ts();
        await parity();
        const stalledAt: Record<string, number> = {};
        for (const [label, append] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const before = await rows(native);
          const position = await append();
          stalledAt[label] = position;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          // The stall quarantines no stream and writes nothing.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(before);
          note(label + "-incumbent", String((await ts(native, control, "attention-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await attentionRow("fbc_s1")).toMatchObject({ owner_id: '{"a","b"}' });
        expect(await digestRow("dig_s2")).toMatchObject({ delivery_reference: '{"id":"x"}' });
        expect(await attentionRow("fbc_s3")).toMatchObject({ triage_due_at: expect.any(String) });
        console.info(
          "c, o, r: unported binds and times stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        // The native replay stops at the first unported fact, not at the
        // blocked streams: its ledger and checkpoint show where.
        const atC = (await ledger(native)).find((r) => Number(r.global_position) === stalledAt.c);
        note("e-native-c", atC ? String(atC.status) : "none");
        note("e-native-checkpoint", String(Number((await checkpoint(native))?.pos ?? Number.NaN) - stalledAt.c!));
        let incumbentRebuild = "completed";
        await leased(otherControl, "attention-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const unported = ["fbc_s1", "fbc_s3", "dig_s2"];
        const keep = ({ attention, digests }: Awaited<ReturnType<typeof rows>>) => ({
          attention: attention.filter((a) => !unported.includes(String(a.case_id))),
          digests: digests.filter((d) => !unported.includes(String(d.digest_id))),
        });
        expect(keep(await rows(native))).toEqual(keep(await rows(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  // 33 handled facts under the prefix, including a stale assignment and
  // six no-op types; one outside it and another type are passed over.
  "a=applied 35 33",
  "b-incumbent=1",
  "b-native=applied 37 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 37 0",
  "g-steps=reset,completed",
  "g-after=applied 37 0",
  "h-rebuild=recovery stalled",
  // Throws, PostgreSQL rejections and a moving stream; fbc_q1's triage is
  // deferred behind its refusal.
  "d=applied 49 12",
  'd-blocked=[["customer-feedback.attention-digest-dig_q4",0],["customer-feedback.attention-digest-dig_q9",0],["customer-feedback.feedback-case-fbc_q1",1],["customer-feedback.feedback-case-fbc_q2",0],["customer-feedback.feedback-case-fbc_q3",0],["customer-feedback.feedback-case-fbc_q5",0],["customer-feedback.feedback-case-fbc_q6",0],["customer-feedback.feedback-case-fbc_q7",0],["customer-feedback.feedback-case-fbc_q8",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "s-setup=applied 51 2",
  // Each stall is a refused page on the native side.
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 52 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 53 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 54 0",
  "e-steps=reset,recovery database error",
  // The native replay stops at fbc_s1's unported owner, one past its checkpoint.
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'customer-feedback.customer-feedback-case-attention-projection' cannot complete rebuild with blocked streams.",
];

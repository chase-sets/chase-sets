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
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as platformOperations } from "../../../index";
import { platformFeedbackSchemaSql } from "./schema";

const name = "platform_feedback_runner_parity";
const projection = "experience-platform-feedback-projection";
const key = projection + ":platform-operations:v1";
const leaseName = "projection-group:platform-operations." + projection;
// The worker graph's order: the handler set's sorted names.
const eventTypes = [
  "experience.platform-feedback.archived",
  "experience.platform-feedback.operator-note-recorded",
  "experience.platform-feedback.prompt-dismissed",
  "experience.platform-feedback.reviewed",
  "experience.platform-feedback.submitted",
];
const roles = ["feedback_source_reader", "feedback_target_writer", "feedback_lease_writer"] as const;
const schemas = [
  "feedback_events",
  "feedback_native",
  "feedback_control",
  "feedback_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PLATFORM_FEEDBACK_RUNNER_URL,
    marker = process.env.PLATFORM_FEEDBACK_RUNNER_MARKER,
    binary = process.env.PLATFORM_FEEDBACK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PLATFORM_FEEDBACK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/platform_feedback_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/platform_feedback_runner_parity$/u.test(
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
    throw new Error("invalid platform feedback runner fixture");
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
          [name, "platform-feedback-runner-parity:" + marker, roles, major],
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
  // The pages and the realtime outbox the attention invalidation writes.
  for (const target of [native, inc])
    await target.query(
      composeModuleSchemaSql({ schemaSql: [platformFeedbackSchemaSql, realtimeOutboxSchemaSql].join("\n\n") }),
    );
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO feedback_source_reader",
  );
  // A pass upserts and updates both pages and writes the realtime outbox;
  // replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON experience_platform_feedback_pages,experience_platform_feedback_prompt_pages TO feedback_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO feedback_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO feedback_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO feedback_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO feedback_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO feedback_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO feedback_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO feedback_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Platform Operations' own feedback subscription from the
// feedback runtime's handler set; the runner reads its source from a separate
// schema here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const sets = platformOperations.projectionHandlerSets!(services).filter((s) => s.projectionName === projection);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toEqual(["platform-operations."]);
  const runner = createSubscriptionRunner("platform-operations", target, source, {
    subscriptionName: "platform-operations." + projection,
    handlerKind: "projection",
    sourceContextName: "platform-operations",
    projectionName: projection,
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
    checkpointKey: localProjectionCheckpointKey("platform-operations", projection),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...platformOperations, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the platform feedback lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='platform-operations' AND subscription_version=1`,
    [key, projection],
  );
  return rows[0];
}
// Every column of both pages, times as stored text.
async function rows(db: PgQueryable) {
  return {
    feedback: (
      await db.query(
        `SELECT feedback_id,user_id,account_id,rating,topic,comment,follow_up_consent,workflow,source_route_path,
          related_entities,related_entity_key,status,submitted_at::text AS submitted_at,updated_at::text AS updated_at,
          reviewed_by_user_id,reviewed_at::text AS reviewed_at,archived_by_user_id,archived_at::text AS archived_at,operator_notes
          FROM experience_platform_feedback_pages ORDER BY feedback_id`,
      )
    ).rows,
    prompts: (
      await db.query(
        `SELECT prompt_id,user_id,account_id,workflow,source_route_path,related_entities,related_entity_key,
          dismissed_at::text AS dismissed_at,snoozed_until::text AS snoozed_until,updated_at::text AS updated_at
          FROM experience_platform_feedback_prompt_pages ORDER BY prompt_id`,
      )
    ).rows,
  };
}

// Outbox rows by their identity, not their sequence-assigned id. The payload
// text is compared as jsonb text (exact digits, normalized key order) and by
// its byte count: key order may differ.
async function outbox(db: PgQueryable) {
  return (
    await db.query(
      `SELECT o.source_global_position::text AS position,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb AS payload,o.payload_json::jsonb::text AS payload_text,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json) AS stored_bytes,o.recorded_at::text AS recorded_at,o.expires_at::text AS expires_at,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows
        FROM realtime_projection_outbox o ORDER BY o.source_global_position,o.patch_key`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT h.topic,o.source_global_position::text AS position,o.patch_key,h.updated_at::text AS updated_at
        FROM realtime_projection_topic_heads h JOIN realtime_projection_outbox o ON o.outbox_id=h.outbox_id ORDER BY h.topic`,
    )
  ).rows;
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
      [projection],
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
  const dir = await mkdtemp(join(tmpdir(), "platform-feedback-runner-"));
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
        if (!(await done)) throw new Error("platform feedback runner exited without receipt");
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
  "replays stored platform feedback facts into Platform Operations' feedback and prompt pages natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing platform feedback fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_platform_feedback_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: Record<string, unknown>) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const at = "2026-12-01T10:00:00.000Z";
      const later = "2026-12-02T11:30:00.000Z";
      const stream = (id: string) => "platform-operations.platform-feedback-" + id;
      const promptStream = (id: string) => "platform-operations.platform-feedback-prompt-" + id;
      const type = (name: string) => "experience.platform-feedback." + name;
      const submit = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, type("submitted"), {
          feedbackId: id,
          userId: "usr_" + id,
          accountId: "acc_" + id,
          rating: 4,
          topic: "listing",
          comment: "About " + id,
          followUpConsent: false,
          workflow: "seller-listing",
          sourceRoutePath: "/account/listings",
          relatedEntities: [{ type: "listing", id: "lst_" + id }],
          relatedEntityKey: "listing:lst_" + id,
          submittedAt: at,
          ...data,
        });
      const dismiss = (id: string, data: Record<string, unknown> = {}) =>
        appendTo(promptStream(id), type("prompt-dismissed"), {
          promptId: id,
          userId: "usr_" + id,
          accountId: "acc_" + id,
          workflow: "checkout",
          sourceRoutePath: "/checkout",
          relatedEntities: [],
          relatedEntityKey: null,
          dismissedAt: at,
          snoozedUntil: later,
          ...data,
        });
      const review = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, type("reviewed"), {
          feedbackId: id,
          reviewedByUserId: "usr_op",
          reviewedAt: later,
          ...data,
        });
      const archive = (id: string, data: Record<string, unknown> = {}) =>
        appendTo(stream(id), type("archived"), {
          feedbackId: id,
          archivedByUserId: "usr_op",
          archivedAt: later,
          ...data,
        });
      const noteOn = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, type("operator-note-recorded"), {
          feedbackId: id,
          noteId: "note_1",
          body: "Called back",
          recordedByUserId: "usr_op",
          recordedAt: later,
          ...data,
        });
      const ts = (db = inc, c = otherControl, owner = "feedback-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "feedback-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await outbox(native)).toEqual(await outbox(inc));
        expect(await heads(native)).toEqual(await heads(inc));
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
      const feedbackRow = async (id: string) => (await rows(native)).feedback.find((f) => f.feedback_id === id);
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // pfb_a is submitted, reviewed, noted twice under one id (the second a
        // no-op), noted with a null body and no operator, and archived.
        await submit("pfb_a");
        await review("pfb_a");
        await noteOn("pfb_a");
        await noteOn("pfb_a", { body: "Again" });
        await noteOn("pfb_a", { noteId: "note_2", body: null, recordedByUserId: undefined });
        await archive("pfb_a");
        // pfb_b binds text, number and boolean members as node-postgres does,
        // with nested related entities and no comment; it is reviewed and then
        // resubmitted, which resets its status and keeps the review.
        await submit("pfb_b", {
          comment: undefined,
          followUpConsent: "yes",
          rating: "5",
          relatedEntities: [{ z: 1, a: { c: 2.5e-7, b: [1.0] } }],
          relatedEntityKey: null,
        });
        await review("pfb_b");
        await submit("pfb_b", { topic: "checkout", rating: 2, relatedEntityKey: null });
        // pfb_c has null related entities (JSON null, not SQL NULL) and two
        // notes without an id: the first appends, the second matches it.
        await submit("pfb_c", { relatedEntities: null, relatedEntityKey: null });
        await noteOn("pfb_c", { noteId: undefined });
        await noteOn("pfb_c", { noteId: undefined, body: "Ignored" });
        // A review of feedback the group never stored updates nothing.
        await review("pfb_none");
        // A prompt dismissed twice moves its snooze; a numeric user binds as text.
        await dismiss("pfp_a");
        await dismiss("pfp_a", { snoozedUntil: "2026-12-09T00:00:00.000Z", relatedEntityKey: "order:o_1" });
        await dismiss("pfp_b", { userId: 7 });
        // A fact outside the prefix and another type are passed over.
        await submit("pfb_o", {}, "other.platform-feedback-pfb_o");
        await appendTo(stream("pfb_a"), type("noted"), {});
        note("a", await probe());
        await ts();
        await parity();
        expect(
          (await rows(native)).feedback.map((r) => [
            r.feedback_id,
            r.status,
            r.rating,
            r.topic,
            r.follow_up_consent,
            r.reviewed_by_user_id,
            (r.operator_notes as unknown[]).length,
          ]),
        ).toEqual([
          ["pfb_a", "archived", 4, "listing", false, "usr_op", 2],
          ["pfb_b", "new", 2, "checkout", false, "usr_op", 0],
          ["pfb_c", "new", 4, "listing", false, null, 1],
        ]);
        expect((await feedbackRow("pfb_c"))?.related_entities).toBeNull();
        // Every handled fact, the review of absent feedback included, records
        // the queue invalidation under its own position; the head is the last.
        const patches = await outbox(native);
        expect(patches).toHaveLength(16);
        expect(new Set(patches.map((o) => o.patch_key))).toEqual(new Set(["platform-feedback-unreviewed"]));
        expect(await heads(native)).toMatchObject([
          { topic: "platform-operations:admin:operations-attention", position: patches.at(-1)!.position },
        ]);
        console.info("a: every fact type, resubmission, repeated and id-less notes and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await noteOn("pfb_b", { noteId: "note_3" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "feedback-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "feedback-incumbent" });
        await submit("pfb_e");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "feedback-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. A repeated note is a no-op,
        // so a replay leaves updated_at at the last fact that changed the row,
        // on both sides; every other column is kept.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const settledColumns = async () => {
          const { feedback, prompts } = await rows(native);
          return { feedback: feedback.map((row) => ({ ...row, updated_at: undefined })), prompts };
        };
        const kept = await settledColumns();
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "feedback-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await settledColumns()).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        const replayed = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(replayed);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL's rejections, each on its own stream: missing related
        // entities (deferring a later review), a fractional rating, an
        // unparsable time, a second submission for one entity, a prompt with
        // no snooze, a note with an unparsable time and a review with one.
        // Each quarantines its stream while pfb_e keeps moving.
        await submit("q1", { relatedEntities: undefined });
        await review("q1");
        await submit("q2", { rating: 4.5 });
        await submit("q3", { submittedAt: "soon" });
        await submit("q4", { accountId: "acc_pfb_a", relatedEntityKey: "listing:lst_pfb_a" });
        await dismiss("q5", { snoozedUntil: undefined });
        await noteOn("pfb_b", { recordedAt: "later" }, stream("q6"));
        await review("pfb_b", { reviewedAt: "nope" }, stream("q7"));
        await review("pfb_e");
        note("d", await probe());
        await ts();
        await parity();
        expect((await rows(native)).feedback.map((r) => r.feedback_id)).not.toContain("q4");
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "feedback-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // Binds this port does not build stall the native group without
        // writing: an array topic (a PostgreSQL array literal), an object
        // reviewer (JSON text) and an array entity key on a prompt. The
        // incumbent applies each on handback.
        await submit("pfb_s1");
        await submit("pfb_s2");
        await dismiss("pfp_s3");
        note("s-setup", await probe());
        await ts();
        await parity();
        const stalls: [string, () => Promise<number>][] = [
          ["c", () => submit("pfb_s1", { topic: ["a", "b"] })],
          ["o", () => review("pfb_s2", { reviewedByUserId: { id: "usr" } })],
          ["r", () => dismiss("pfp_s3", { relatedEntityKey: ["k"] })],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, append] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const rowsBefore = await rows(native);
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
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "feedback-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await feedbackRow("pfb_s1")).toMatchObject({ topic: '{"a","b"}' });
        expect(await feedbackRow("pfb_s2")).toMatchObject({ reviewed_by_user_id: '{"id":"usr"}' });
        expect((await rows(native)).prompts.find((p) => p.prompt_id === "pfp_s3")).toMatchObject({
          related_entity_key: '{"k"}',
        });
        console.info("c, o, r: unported binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay over the kept rows and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        // The native replay stops at the first unported fact, not at the
        // blocked streams: its ledger and checkpoint show where.
        const atC = (await ledger(native)).find((r) => Number(r.global_position) === stalledAt.c);
        note("e-native-c", atC ? String(atC.status) : "none");
        note("e-native-checkpoint", String(Number((await checkpoint(native))?.pos ?? Number.NaN) - stalledAt.c!));
        let incumbentRebuild = "completed";
        await leased(otherControl, "feedback-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The native replay re-applied the stalled pages' earlier facts but
        // not their later ones; every other row matches.
        const unported = ["pfb_s1", "pfb_s2", "pfp_s3"];
        const keep = ({ feedback, prompts }: Awaited<ReturnType<typeof rows>>) => ({
          feedback: feedback.filter((f) => !unported.includes(String(f.feedback_id))),
          prompts: prompts.filter((p) => !unported.includes(String(p.prompt_id))),
        });
        expect(keep(await rows(native))).toEqual(keep(await rows(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams and stalled facts completes no rebuild on either side");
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
  // 16 handled facts under the prefix; one outside it and another type
  // are passed over.
  "a=applied 18 16",
  "b-incumbent=1",
  "b-native=applied 20 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 20 0",
  "g-steps=reset,completed",
  "g-after=applied 20 0",
  // Seven PostgreSQL rejections and a moving stream; q1's review is
  // deferred behind its refusal.
  "d=applied 29 9",
  'd-blocked=[["platform-operations.platform-feedback-prompt-q5",0],["platform-operations.platform-feedback-q1",1],["platform-operations.platform-feedback-q2",0],["platform-operations.platform-feedback-q3",0],["platform-operations.platform-feedback-q4",0],["platform-operations.platform-feedback-q6",0],["platform-operations.platform-feedback-q7",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "s-setup=applied 32 3",
  // Each stall is a refused page on the native side.
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 33 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 34 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 35 0",
  "e-steps=reset,recovery database error",
  // The native replay stops at pfb_s1's unported fact, one past its checkpoint.
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'platform-operations.experience-platform-feedback-projection' cannot complete rebuild with blocked streams.",
];

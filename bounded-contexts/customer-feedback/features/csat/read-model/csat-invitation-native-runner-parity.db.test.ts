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

const name = "customer_feedback_csat_invitation_runner_parity";
const identity = "customer-feedback-csat-invitation-projection";
const key = identity + ":customer-feedback:v1";
const leaseName = "projection-group:customer-feedback." + identity;
const eventTypes = [
  "customer-feedback.invitation.dismissed",
  "customer-feedback.invitation.eligible",
  "customer-feedback.invitation.expired",
  "customer-feedback.invitation.issued",
  "customer-feedback.invitation.presented",
  "customer-feedback.invitation.revoked",
  "customer-feedback.invitation.suppressed",
  "customer-feedback.response.privacy-hold-placed",
  "customer-feedback.response.privacy-hold-released",
  "customer-feedback.response.redacted",
  "customer-feedback.survey.submitted",
];
const roles = ["csat_source_reader", "csat_target_writer", "csat_lease_writer"] as const;
const schemas = ["csat_events", "csat_native", "csat_control", "csat_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.CUSTOMER_FEEDBACK_CSAT_INVITATION_RUNNER_URL,
    marker = process.env.CUSTOMER_FEEDBACK_CSAT_INVITATION_RUNNER_MARKER,
    binary = process.env.CUSTOMER_FEEDBACK_CSAT_INVITATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CUSTOMER_FEEDBACK_CSAT_INVITATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/customer_feedback_csat_invitation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/customer_feedback_csat_invitation_runner_parity$/u.test(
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
    throw new Error("invalid csat invitation runner fixture");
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
          [name, "customer-feedback-csat-invitation-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO csat_source_reader",
  );
  // A pass inserts and updates invitation rows, inserts audit rows and reads
  // the retention policy's documents; the reset truncates both tables.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON customer_feedback_csat_invitations,customer_feedback_response_privacy_audit TO csat_target_writer;
        GRANT SELECT ON platform_policy_documents TO csat_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO csat_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO csat_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO csat_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO csat_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Customer Feedback's own invitation subscription from its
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
  if (!result.acquired) throw new Error("incumbent could not acquire the csat invitation lease");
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
// Every column of both tables, as each row's jsonb, so stored jsonb and
// timestamptz renderings are compared; the times come from the facts.
async function rows(db: PgQueryable) {
  const all = async (table: string, order: string) =>
    (await db.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY ${order}`)).rows.map(
      (r) => JSON.parse(r.row) as Record<string, unknown>,
    );
  return {
    invitations: await all("customer_feedback_csat_invitations", "invitation_id"),
    audit: await all("customer_feedback_response_privacy_audit", "audit_id"),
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
  const dir = await mkdtemp(join(tmpdir(), "csat-invitation-runner-"));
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
        if (!(await done)) throw new Error("csat invitation runner exited without receipt");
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
  "replays stored CSAT invitation facts natively with the incumbent's rows, audit, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing csat invitation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_csat_invitation_fixture",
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
      // Times relative to today, so the audit cutoffs below hold on any run
      // date: `at` is inside the default seven-year structural audit window
      // and `old` is outside it but inside the 10000-day window.
      const day = 86_400_000;
      const midnight = Math.floor(Date.now() / day) * day;
      const iso = (ms: number) => new Date(ms).toISOString();
      const at = iso(midnight - day);
      const acted = iso(midnight - day - day / 2);
      const old = iso(midnight - 3000 * day);
      // A stored time read back through to_jsonb renders in the session's time
      // zone, so compare instants.
      const sameInstant = (value: unknown) => expect(Date.parse(String(value))).toBe(Date.parse(at));
      const stream = (id: string) => "customer-feedback.csat-invitation-" + id;
      const fact = (type: string, id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "customer-feedback." + type, { invitationId: id, ...data } as JsonObject);
      const eligible = (id: string, extra: Record<string, unknown> = {}, streamId = stream(id)) =>
        fact(
          "invitation.eligible",
          id,
          {
            surveyVersion: { surveyKind: "transactional", surveyVersion: "v2", questionVersion: "q3" },
            provenance: {
              outcomeCode: "order-delivered",
              sourceContext: "fulfillment",
              subject: { entityType: "order", entityId: "ord_" + id },
              outcomeOccurredAt: acted,
              outcomeIdempotencyKey: "out_" + id,
              correlationId: "cor_" + id,
            },
            subjectAccountId: "acc_1",
            subjectKind: "buyer",
            eligibleAt: acted,
            ...extra,
          },
          streamId,
        );
      const hold = (id: string, extra: Record<string, unknown> = {}) =>
        fact("response.privacy-hold-placed", id, {
          holdId: "h_" + id,
          reason: "legal",
          actorId: "usr_1",
          placedAt: at,
          ...extra,
        });
      const redact = (id: string, extra: Record<string, unknown> = {}) =>
        fact("response.redacted", id, { reason: "request", actorId: "usr_3", redactedAt: at, ...extra });
      const retention = {
        responseContentDays: 365,
        directIdentifiersDays: 365,
        invitationDiagnosticsDays: 90,
        operatorNotesDays: 365,
        deliveryArtifactDays: 30,
        exportArtifactHours: 24,
        structuralAuditDays: 2555,
      };
      async function policy(id: string, value: unknown, from: string, until: string | null = null) {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
             VALUES ($1,'customer-feedback.retention-schedule','customer-feedback','fixture','active',$2::jsonb,$3,$4,now(),now())`,
            [id, JSON.stringify(value), from, until],
          );
      }
      async function retire(...ids: string[]) {
        for (const db of [native, inc])
          await db.query("UPDATE platform_policy_documents SET status='retired' WHERE document_id=ANY($1::text[])", [
            ids,
          ]);
      }
      const ts = (db = inc, c = otherControl, owner = "csat-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "csat-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
      const invitation = async (id: string) => (await rows(native)).invitations.find((r) => r.invitation_id === id);
      const auditIds = async () => (await rows(native)).audit.map((r) => String(r.audit_id));

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // inv_a through issue, a repeated presentation that keeps the first
        // time, dismissal, a submission with consent, a hold placed and
        // released and a content-only redaction.
        await eligible("inv_a");
        await fact("invitation.issued", "inv_a", {
          publicReference: "pub_a",
          samplingDecision: { sampled: true, rate: 0.25, policySchemaVersion: 2 },
          samplingPolicySchemaVersion: 2,
          issuedAt: at,
          expiresAt: iso(midnight + 30 * day),
        });
        await fact("invitation.presented", "inv_a", { presentedAt: at });
        await fact("invitation.presented", "inv_a", { presentedAt: acted });
        await fact("invitation.dismissed", "inv_a", { dismissedAt: at });
        await fact("survey.submitted", "inv_a", {
          rating: 2,
          comment: "late",
          followUpConsent: true,
          followUpConsentVersion: "c1",
          followUpConsentStatement: "You may contact me",
          followUpConsentAt: at,
          followUpConsentSubjectAccountId: "acc_1",
          followUpConsentPurpose: "follow-up",
          followUpConsentApplicability: "this-response",
          submissionIdempotencyKey: "sub_a",
          submittedAt: at,
        });
        await hold("inv_a");
        await fact("response.privacy-hold-released", "inv_a", { reason: "cleared", actorId: "usr_2", releasedAt: at });
        await redact("inv_a", { scope: "response-content" });
        // A null decision and missing members, a suppression, a revocation
        // and an identifier-only redaction.
        await eligible("inv_b", {
          provenance: {
            outcomeCode: "payment-captured",
            sourceContext: "payments",
            subject: { entityType: "payment", entityId: "pay_b" },
            outcomeOccurredAt: acted,
            outcomeIdempotencyKey: "out_b",
          },
        });
        await fact("invitation.issued", "inv_b", { samplingDecision: null, issuedAt: at });
        await fact("invitation.suppressed", "inv_b", {
          samplingDecision: { policySchemaVersion: 3, sampled: false },
          diagnostic: { reason: "cooldown" },
          suppressedAt: at,
        });
        await fact("invitation.revoked", "inv_b", { revokedAt: at, reason: "abuse" });
        await redact("inv_b", { scope: "direct-identifiers" });
        // Expiry, a redaction of everything, a hold with no time (no audit
        // row) and one placed before the default cutoff (no audit row).
        await eligible("inv_c");
        await fact("invitation.expired", "inv_c", { expiredAt: at });
        await redact("inv_c", { scope: "all" });
        await fact("response.privacy-hold-placed", "inv_c", { reason: "sparse" });
        await hold("inv_c", { holdId: "h_old_c", placedAt: old });
        // A repeated eligibility updates in place; a redaction with no scope
        // redacts both.
        await eligible("inv_d");
        await eligible("inv_d", { subjectKind: "seller" });
        await redact("inv_d");
        // A numeric invitation id, a fact for an invitation the group never
        // saw, one outside the prefix and another type are handled as the
        // incumbent handles them.
        await eligible("inv_e", { invitationId: 7 });
        await fact("invitation.presented", "inv_e", { invitationId: 7, presentedAt: at });
        await hold("inv_e", { invitationId: 7 });
        await fact("invitation.presented", "inv_none", { presentedAt: at });
        await eligible("inv_z", {}, "customer-feedbackx.csat-invitation-inv_z");
        await appendTo(stream("inv_a"), "customer-feedback.case.opened", { at } as JsonObject);
        note("a", await probe());
        await ts();
        await parity();
        expect(await invitation("inv_a")).toMatchObject({
          state: "submitted",
          public_reference: "pub_a",
          comment: null,
          rating: 2,
          follow_up_consent: true,
          sampling_decision: { sampled: true, rate: 0.25, policySchemaVersion: 2 },
          privacy_hold: { holdId: "h_inv_a", reason: "legal", actorId: "usr_1", placedAt: at, releasedAt: at },
          subject_account_id: "acc_1",
          last_stream_version: 9,
        });
        sameInstant((await invitation("inv_a"))?.presented_at);
        expect(await invitation("inv_b")).toMatchObject({
          state: "revoked",
          public_reference: null,
          sampling_decision: { policySchemaVersion: 3, sampled: false },
          sampling_policy_schema_version: 3,
          suppression_diagnostic: { reason: "cooldown" },
          source_entity_id: "[redacted]",
          outcome_idempotency_key: "redacted:inv_b",
          subject_account_id: "redacted:inv_b",
          correlation_id: null,
          follow_up_consent: false,
        });
        expect(await invitation("inv_c")).toMatchObject({ state: "expired", source_entity_id: "[redacted]" });
        expect(await invitation("inv_d")).toMatchObject({
          state: "eligible",
          subject_kind: "buyer",
          last_stream_version: 3,
        });
        expect(await invitation("7")).toMatchObject({ state: "presented" });
        expect(await invitation("inv_none")).toBeUndefined();
        expect(await invitation("inv_z")).toBeUndefined();
        expect(await auditIds()).toEqual([
          "7:hold-placed:" + at,
          "inv_a:hold-placed:" + at,
          "inv_a:hold-released:" + at,
          "inv_a:redacted:" + at,
          "inv_b:redacted:" + at,
          "inv_c:redacted:" + at,
          "inv_d:redacted:" + at,
        ]);
        console.info("a: every fact type, redaction scopes, holds, the default audit cutoff and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await fact("invitation.presented", "inv_c", { presentedAt: at });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "csat-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "csat-incumbent" });
        await fact("invitation.dismissed", "inv_c", { dismissedAt: at });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "csat-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, as the incumbent's own sync does on its
        // target. A stray audit row shows the truncate ran on both tables.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `INSERT INTO customer_feedback_response_privacy_audit (audit_id,invitation_id,action,actor_id,capability,reason,outcome,occurred_at)
              VALUES ('stray','inv_stray','x','usr_1','x','x','succeeded',now())`,
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "csat-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await auditIds()).not.toContain("stray");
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
          "CREATE TABLE csat_dependent (invitation_id text REFERENCES customer_feedback_csat_invitations (invitation_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE csat_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // An active policy with a longer structural audit window keeps older
        // holds' audit rows on both sides; a later window that does not yet
        // cover now is passed over.
        await policy("pol_long", { ...retention, structuralAuditDays: 10000 }, "2020-01-01T00:00:00.000Z");
        await policy("pol_future", { ...retention, structuralAuditDays: 1 }, "2099-01-01T00:00:00.000Z");
        await hold("inv_d", { holdId: "h_old_d", placedAt: old });
        await hold("inv_b", { holdId: "h_old_b", placedAt: old });
        note("p", await probe());
        await ts();
        await parity();
        expect(await auditIds()).toEqual(
          expect.arrayContaining(["inv_b:hold-placed:" + old, "inv_d:hold-placed:" + old]),
        );
        expect(await auditIds()).not.toContain("inv_c:hold-placed:" + old);
        await retire("pol_long", "pol_future");
        console.info("p: the active retention policy's structural audit window");

        // The handler's throws quarantine the stream on both sides: no survey
        // version, no provenance subject, a suppression with no decision and
        // a hold under a policy the incumbent refuses. So do PostgreSQL's
        // rejections: a rating out of range, a time and a schema version that
        // do not parse. Later facts on those streams are deferred while
        // another stream moves.
        await policy("pol_bad", { ...retention, structuralAuditDays: 0 }, "2020-01-01T00:00:00.000Z");
        await eligible("inv_q1", { surveyVersion: undefined });
        await fact("invitation.presented", "inv_q1", { presentedAt: at });
        await eligible("inv_q2", { provenance: { outcomeCode: "x" } });
        await eligible("inv_q3");
        await fact("invitation.suppressed", "inv_q3", { suppressedAt: at });
        await eligible("inv_q4");
        await fact("survey.submitted", "inv_q4", { rating: 99999, submittedAt: at });
        await eligible("inv_q5");
        await fact("invitation.presented", "inv_q5", { presentedAt: "not-a-time" });
        await eligible("inv_q6");
        await hold("inv_q6");
        await eligible("inv_q7");
        await fact("invitation.issued", "inv_q7", { samplingPolicySchemaVersion: 1.5 });
        await fact("invitation.dismissed", "inv_a", { dismissedAt: acted });
        note("d", await probe());
        await ts();
        await parity();
        // The refused hold's audit takes its update with it.
        expect(await invitation("inv_q6")).toMatchObject({ privacy_hold: null });
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("inv_q6") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "csat-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("inv_q6"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        await retire("pol_bad");
        console.info("d: handler throws, policy refusals and PostgreSQL rejections quarantine the same streams");

        // Binds and coercions this port does not build stall the native group
        // without writing: an array time (a PostgreSQL array literal), an
        // object actor (JSON text) and a policy number written as a string.
        // The incumbent applies each on handback.
        await eligible("inv_s1");
        await eligible("inv_s2");
        await hold("inv_s2");
        await eligible("inv_s3");
        note("s-setup", await probe());
        await ts();
        await parity();
        const stalls: [string, () => Promise<number>, string[]][] = [
          ["c", () => fact("invitation.presented", "inv_s1", { presentedAt: [at] }), []],
          [
            "o",
            () =>
              fact("response.privacy-hold-released", "inv_s2", {
                reason: "cleared",
                actorId: { id: "usr" },
                releasedAt: at,
              }),
            [],
          ],
          ["u", () => hold("inv_s3"), ["pol_text"]],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, append, policies] of stalls) {
          if (policies.length)
            await policy("pol_text", { ...retention, structuralAuditDays: "7" }, "2020-01-01T00:00:00.000Z");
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
          note(label + "-incumbent", String((await ts(native, control, "csat-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          if (policies.length) await retire(...policies);
        }
        sameInstant((await invitation("inv_s1"))?.presented_at);
        expect((await rows(native)).audit.find((a) => a.audit_id === "inv_s2:hold-released:" + at)).toMatchObject({
          actor_id: '{"id":"usr"}',
        });
        expect(await invitation("inv_s3")).toMatchObject({ privacy_hold: { holdId: "h_inv_s3" } });
        console.info("c, o, u: unported binds and policy coercions stall the native group; the incumbent applies them");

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
        await leased(otherControl, "csat-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const unported = ["inv_s1", "inv_s2", "inv_s3"];
        const keep = ({ invitations, audit }: Awaited<ReturnType<typeof rows>>) => ({
          invitations: invitations.filter((r) => !unported.includes(String(r.invitation_id))),
          audit: audit.filter((r) => !unported.includes(String(r.invitation_id))),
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

// Identical on PostgreSQL 18 and 16.
const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 28 26",
  "b-incumbent=1",
  "b-native=applied 30 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 30 0",
  "g-steps=reset,completed",
  "g-after=applied 30 0",
  "h-rebuild=recovery stalled",
  "p=applied 32 2",
  "d=applied 46 14",
  'd-blocked=[["customer-feedback.csat-invitation-inv_q1",1],["customer-feedback.csat-invitation-inv_q2",0],["customer-feedback.csat-invitation-inv_q3",0],["customer-feedback.csat-invitation-inv_q4",0],["customer-feedback.csat-invitation-inv_q5",0],["customer-feedback.csat-invitation-inv_q6",0],["customer-feedback.csat-invitation-inv_q7",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "s-setup=applied 50 4",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 51 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 52 0",
  "u-native=page refused",
  "u-incumbent=1",
  "u-resume=applied 53 0",
  "e-steps=reset,recovery database error",
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'customer-feedback.customer-feedback-csat-invitation-projection' cannot complete rebuild with blocked streams.",
];

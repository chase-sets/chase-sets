import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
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

const name = "customer_feedback_case_reaction_runner_parity";
type GroupName = "opening" | "delivery";
/** In the order each side runs them. */
const groupNames = ["opening", "delivery"] as const;
const reaction = (projection: string, subscription: string, sourceContextName: string, eventTypes: string[]) => ({
  projectionName: "customer-feedback-" + projection,
  subscriptionName: "customer-feedback." + subscription,
  sourceContextName,
  eventTypes,
  key: `customer-feedback-${projection}:${sourceContextName}:v1`,
  leaseName: "projection-group:customer-feedback.customer-feedback-" + projection,
});
const reactions = {
  opening: reaction("feedback-case-opening", "feedback-case-opening", "customer-feedback", [
    "customer-feedback.survey.submitted",
    "customer-feedback.response.redacted",
  ]),
  delivery: reaction("notification-delivery-recording", "notification-delivery-recording", "notifications", [
    "notifications.customer-feedback.delivery-reported",
  ]),
};
const channel = "platform_event_store_commits";
const roles = [
  "customer_feedback_case_reaction_source_reader",
  "customer_feedback_case_reaction_target_writer",
  "customer_feedback_case_reaction_lease_writer",
] as const;
const schemas = [
  "customer_feedback_case_reaction_events",
  "customer_feedback_case_reaction_native",
  "customer_feedback_case_reaction_control",
  "customer_feedback_case_reaction_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CUSTOMER_FEEDBACK_CASE_REACTION_RUNNER_URL,
    marker = process.env.CUSTOMER_FEEDBACK_CASE_REACTION_RUNNER_MARKER,
    binary = process.env.CUSTOMER_FEEDBACK_CASE_REACTION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CUSTOMER_FEEDBACK_CASE_REACTION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/customer_feedback_case_reaction_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/customer_feedback_case_reaction_runner_parity$/u.test(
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
    throw new Error("invalid customer feedback case reaction runner fixture");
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
          [name, "customer-feedback-case-reaction-runner-parity:" + marker, roles, major],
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
  // Customer Feedback's full schema, its event store among it: the commands read
  // and append to case and digest streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(customerFeedback));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO customer_feedback_case_reaction_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO customer_feedback_case_reaction_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO customer_feedback_case_reaction_target_writer;
        GRANT SELECT ON customer_feedback_feedback_cases TO customer_feedback_case_reaction_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO customer_feedback_case_reaction_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO customer_feedback_case_reaction_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO customer_feedback_case_reaction_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO customer_feedback_case_reaction_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO customer_feedback_case_reaction_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each reaction from Customer Feedback's manifest and its case
// services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, name: GroupName) {
  const { projectionName, subscriptionName, sourceContextName, eventTypes, key } = reactions[name];
  const services = customerFeedback.createServices(createProjectionAwarePool(target), {});
  const matches = customerFeedback.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
    handlerKind: "reaction",
    sourceContextName,
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("customer-feedback", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = (customerFeedback.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "customer-feedback",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...customerFeedback,
          eventSubscriptions: [],
          eventReactions: customerFeedback.eventReactions?.filter((r) => r.reactionName === projectionName),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  group: GroupName,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: reactions[group].leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the customer feedback case reaction lease");
  return result.result;
}
async function token(db: PgQueryable, group: GroupName) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [reactions[group].leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, group: GroupName) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=1`,
    [reactions[group].key, reactions[group].projectionName, reactions[group].sourceContextName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape. A time the event names for
// itself is kept. Each case id is numbered by its first use, because each side
// mints its own.
const caseId = /fbcase_[0-9A-HJKMNP-TV-Z]{26}/gu;
async function events(db: PgQueryable) {
  const { rows } = await db.query<{
    global_position: string;
    stream_id: string;
    event_type: string;
    payload: string;
    trace_id: string | null;
    occurred: string | null;
  }>(
    `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        CASE WHEN occurred_at<>recorded_at THEN to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US') END AS occurred,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
  const ids: string[] = [];
  return rows.map((row) => ({
    ...row,
    payload: row.payload.replace(caseId, (id) => {
      if (!ids.includes(id)) ids.push(id);
      return "case" + ids.indexOf(id);
    }),
  }));
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// The row count of every table: a command that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const { rows: counted } = await db.query(
    rows.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
  return counted;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable, group: GroupName) {
  const { key } = reactions[group];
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

async function generation(db: PgQueryable, group: GroupName) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [reactions[group].projectionName],
    )
  ).rows[0];
}

type ProbeInput = { group: GroupName; step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "customer-feedback-case-reaction-runner-"));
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
      const probe = async (input: ProbeInput) => {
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
        if (!(await done)) throw new Error("customer feedback case reaction runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "opening" })).toBe("pass refused");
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
  "opens, protects and reports on feedback cases natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing customer feedback case reaction fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;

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
        // An untraced append's correlation is its first event's id.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        wakes.push({ ...rest, correlationId: minted ? "event" : rest.correlationId, emitted: typeof emittedAt });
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

      const facts = createPostgresEventStore({ pool: source });
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_case_reaction_fixture",
          audit: { performedByUserId: "usr_buyer", forAccountId: "acc_audit" },
          ...extra,
        }) as EventStoreContext;
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;
      const append = async (streamId: string, eventType: string, payload: object, extra?: object) => {
        await facts.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          // A member given as undefined is one the fact does not have.
          events: [{ eventType, payload: JSON.parse(JSON.stringify(payload)) as JsonObject }],
        });
      };
      const survey = (id: string) => "customer-feedback.csat-invitation-" + id;
      const submission = (id: string, rating: unknown, data: object = {}) => ({
        eventSchemaVersion: 1,
        invitationId: "inv_" + id,
        subjectAccountId: "acc_" + id,
        surveyVersion: { surveyKind: "post-purchase", surveyVersion: "2", questionVersion: "3" },
        rating,
        comment: "what the buyer wrote",
        followUpConsent: true,
        followUpConsentVersion: "consent-v1",
        followUpConsentStatement: "You may write to me about this.",
        followUpConsentAt: day(1),
        followUpConsentSubjectAccountId: "acc_" + id,
        followUpConsentPurpose: "case-specific-follow-up",
        followUpConsentApplicability: "this-response-only",
        submissionIdempotencyKey: "key_" + id,
        submittedAt: day(1),
        ...data,
      });
      const submitted = (id: string, rating: unknown, data?: object, extra?: object) =>
        append(survey(id), "customer-feedback.survey.submitted", submission(id, rating, data), extra);
      const redacted = (id: string, data: object = {}) =>
        append(survey(id), "customer-feedback.response.redacted", {
          eventSchemaVersion: 1,
          invitationId: "inv_" + id,
          scope: "all-sensitive",
          reason: " asked to ",
          actorId: " usr_privacy ",
          redactedAt: day(2),
          ...data,
        });
      const report = (id: string) => "notifications.customer-feedback-delivery-" + id;
      const reported = (id: string, purpose: string, data: object, extra?: object) =>
        append(
          report(id),
          "notifications.customer-feedback.delivery-reported",
          {
            purpose,
            caseId: null,
            attentionId: null,
            digestId: null,
            deliveryReference: "ref_" + id,
            outcome: "sent",
            channel: "email",
            templateVersion: 2,
            reportedAt: day(4),
            ...data,
          },
          extra,
        );
      // Both sides know these cases by the same id: each has the case's stream
      // and the row of the case page that names it.
      const seeded = (n: number) => "fbcase_01ARYZ6S41" + String(n).padStart(16, "0");
      const caseStream = (invitationId: string) =>
        "customer-feedback.feedback-case-" + createHash("sha256").update(invitationId).digest("hex");
      const page = async (n: number, invitationId: string) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO customer_feedback_feedback_cases (case_id,stream_id,invitation_id,survey_kind,survey_version,question_version,rating,
              submission_idempotency_key,submitted_at,open_reason,status,priority,consent_status,consent_version,follow_up_status,opened_at)
              VALUES ($1,$2,$3,'post-purchase','2','3',2,'key',now(),'low-score','new','high','granted','consent-v1','not-requested',now())`,
            [seeded(n), caseStream(invitationId), invitationId],
          );
      };
      const seed = async (n: number, name: string, history: [string, object][] = [], held = "inv_" + name) => {
        const opened = {
          eventSchemaVersion: 1,
          caseId: seeded(n),
          sourceResponse: { invitationId: held, subjectAccountId: "acc_" + name, rating: 2 },
          openReason: "low-score",
          priority: "high",
          consent: {
            status: "granted",
            version: "consent-v1",
            statement: "You may write to me about this.",
            subjectAccountId: "acc_" + name,
            purpose: "case-specific-follow-up",
            applicability: "this-response-only",
            grantedAt: day(1),
            withdrawnAt: null,
          },
          actorId: "customer-feedback.case-opening-policy",
          actedAt: day(1),
        };
        for (const db of [native, inc])
          await createPostgresEventStore({ pool: db }).appendToStream({
            streamId: caseStream("inv_" + name),
            expectedVersion: "no_stream",
            context: context(),
            events: [["opened", opened] as [string, object], ...history].map(([type, payload]) => ({
              eventType: "customer-feedback.case." + type,
              payload: { eventSchemaVersion: 1, caseId: seeded(n), actorId: "usr_agent", actedAt: day(2), ...payload },
            })) as never,
          });
      };
      const requested: [string, object] = [
        "follow-up-requested",
        { consentVersion: "consent-v1", recipientAccountId: "acc_x", channel: "sms", templateVersion: 1 },
      ];
      // Each side runs the opening reaction and then the delivery one, so the
      // events both append to the one store take the same positions.
      const ts = async (db = inc, c = otherControl, owner = "customer-feedback-case-reaction-incumbent") => {
        const processed: number[] = [];
        for (const group of groupNames) {
          const result = await leased(c, group, owner, (ctx) =>
            incumbent(db, source, group).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          );
          processed.push(result.processed);
        }
        return processed;
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        for (const group of groupNames)
          await leased(c, group, "customer-feedback-case-reaction-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, group).group, ctx),
          );
      const unlisted = [
        "customer-feedback.case.opened",
        "customer-feedback.case.attention-requested",
        "customer-feedback.attention.digest-delivery-outcome-recorded",
      ];
      const position = (event: { global_position: string }) => event.global_position;
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        // The incumbent opens a case and records a digest straight on its event
        // store, which leaves their positions out of its ledger.
        const direct = new Set(appended.filter(({ event_type: type }) => unlisted.includes(type)).map(position));
        expect(
          (await ledger(native)).map(({ output_global_positions: output, ...row }) => ({
            ...row,
            output_global_positions: (output as string[] | null)?.filter((at) => !direct.has(at)) ?? null,
          })),
        ).toEqual(await ledger(inc));
        for (const group of groupNames) {
          expect(await quarantineDetail(native, group)).toEqual(await quarantineDetail(inc, group));
          expect((await checkpoint(native, group))?.pos).toEqual((await checkpoint(inc, group))?.pos);
        }
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // The events of one stream after its seeded history: each one's type after
      // its aggregate's name, and its payload.
      const stream = async (streamId: string, after = 0) =>
        (await events(native))
          .filter((event) => event.stream_id === streamId)
          .slice(after)
          .map((event) => ({
            type: event.event_type.slice("customer-feedback.".length),
            data: JSON.parse(event.payload) as Record<string, unknown>,
          }));
      const cases = (id: string, after?: number) => stream(caseStream("inv_" + id), after);
      const digests = async () =>
        (await events(native)).filter((event) =>
          event.stream_id.startsWith("customer-feedback.attention-digest-outcome-"),
        );
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      await withProbe(config, fixture.passwords, async (probe) => {
        // One native pass of each reaction, in the incumbent's order.
        const pass = async (input: Omit<ProbeInput, "group"> = {}) => {
          const seen: string[] = [];
          for (const group of groupNames) seen.push(await probe({ group, ...input }));
          return seen.join("; ");
        };
        // A pass whose ledger rows list every event it appended, in order.
        const listedPass = async (input?: Omit<ProbeInput, "group">) => {
          const before = (await events(native)).length;
          const seen = await pass(input);
          const appended = (await events(native)).slice(before).map(position);
          const outputs = (await ledger(native)).flatMap(
            (row) => (row.output_global_positions as string[] | null) ?? [],
          );
          expect(outputs.filter((at) => appended.includes(at))).toEqual(appended);
          return seen;
        };
        // Recovery steps of each reaction until one settles or refuses.
        const recoverUntilSettled = async (step: "recover" | "rebuild") => {
          const seen: string[] = [];
          for (const group of groupNames) {
            const steps = [await probe({ group, step })];
            for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
              steps.push(await probe({ group, step: "recover" }));
            seen.push(steps.join(","));
          }
          return seen.join("; ");
        };
        const dropMarkers = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=ANY($1::text[])", [
              groupNames.map((group) => reactions[group].key),
            ]);
        };
        const syncIncumbent = async () => {
          const seen: string[] = [];
          for (const group of groupNames) {
            let settled = "completed";
            await leased(otherControl, group, "customer-feedback-case-reaction-incumbent", (ctx) =>
              syncProjectionGroup(incumbent(inc, source, group).group, ctx),
            ).catch((error: unknown) => {
              settled = error instanceof Error ? error.message : "rejected";
            });
            seen.push(settled);
          }
          return seen.join("; ");
        };
        const generations = async () => {
          for (const group of groupNames) expect(await generation(native, group)).toEqual(await generation(inc, group));
          return JSON.stringify(await Promise.all(groupNames.map((group) => generation(native, group))));
        };

        note("empty", await pass());
        // Each score, a repeated submission, consent in part, in full and
        // without its time, an account taken from the audit, a traced fact, and
        // a redaction before its case is open and after.
        await submitted("a1", 1, {
          subjectAccountId: "\u00a0acc_a1\n",
          followUpConsentStatement: " You may write. ",
          submissionIdempotencyKey: " key ",
          submittedAt: "2026-12-01T12:00:00+02:00",
        });
        await submitted("a1", 2);
        await submitted("a2", 2, {
          subjectAccountId: undefined,
          surveyVersion: undefined,
          followUpConsentStatement: null,
          followUpConsentSubjectAccountId: " ",
        });
        await submitted("a3", 3, { followUpConsent: false, followUpConsentAt: null });
        await submitted("a4", 4, { invitationId: null });
        await submitted(
          "a5",
          2.5,
          { followUpConsentAt: undefined },
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        await redacted("a6");
        await submitted("a6", 1);
        await redacted("a1");
        await redacted("a1", { scope: undefined, reason: "" });
        await append(survey("a1"), "customer-feedback.survey.opened", {});
        await drainWakes();
        note("a", await listedPass());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        note("a-incumbent", String(await ts()));
        await parity();
        const opening = ["case.opened", "case.attention-requested"];
        expect((await cases("a1")).map(({ type }) => type)).toEqual([...opening, "case.response-redacted"]);
        expect((await cases("a1"))[0]?.data).toMatchObject({
          priority: "urgent",
          sourceResponse: { subjectAccountId: "acc_a1", submissionIdempotencyKey: " key " },
          consent: { status: "granted", statement: "You may write." },
          actedAt: "2026-12-01T10:00:00.000Z",
        });
        expect((await cases("a2"))[0]?.data).toMatchObject({
          priority: "high",
          sourceResponse: { subjectAccountId: "acc_audit" },
          consent: { status: "not-granted", subjectAccountId: "[unavailable]", grantedAt: null },
        });
        expect((await cases("a3")).map(({ type }) => type)).toEqual(["case.opened"]);
        expect(await cases("a4")).toEqual([]);
        expect((await cases("a5"))[0]?.data.consent).not.toHaveProperty("grantedAt");
        expect((await cases("a6")).map(({ type }) => type)).toEqual(opening);
        // Every opened case has an id of its own.
        const minted = await native.query<{ id: string }>(
          "SELECT DISTINCT payload->>'caseId' AS id FROM event_store_events WHERE event_type='customer-feedback.case.opened'",
        );
        expect(minted.rows).toHaveLength(5);
        for (const { id } of minted.rows) expect(id).toMatch(/^fbcase_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: caseStream("inv_a5"), trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" },
        ]);
        console.info("a: cases opened, kept and protected");

        // Both deliveries of a case reported, reported again and taken back; a
        // withdrawn follow-up that failed; and reports that ask for nothing.
        await seed(1, "r1", [requested]);
        await page(1, "inv_r1");
        await seed(2, "r2", [requested, ["follow-up-consent-withdrawn", { consentVersion: "consent-v1" }]]);
        await page(2, "inv_r2");
        const follow = (id: string, n: number, data: object = {}, extra?: object) =>
          reported(id, "follow-up", { caseId: seeded(n), ...data }, extra);
        const attend = (id: string, n: number, data: object = {}, extra?: object) =>
          reported(id, "attention", { caseId: seeded(n), attentionId: seeded(n) + ":opened", ...data }, extra);
        await follow("r1", 1, {
          outcome: "failed",
          channel: null,
          templateVersion: null,
          deliveryReference: undefined,
        });
        await follow("r1", 1);
        await follow("r1", 1);
        await follow("r1", 1, { outcome: "retry-exhausted" });
        await follow("r1", 1, { deliveryReference: "ref_again", reportedAt: "2026-12-05T10:00:00-05:00" });
        await attend("r1", 1, { outcome: "failed", deliveryReference: null });
        await attend("r1", 1, { deliveryReference: " ref_att " });
        await attend("r1", 1, { deliveryReference: "ref_att" });
        await attend("r1", 1, { outcome: "suppressed" });
        await follow("r2", 2, { outcome: "suppressed" });
        for (const [purpose, data] of [
          ["follow-up", {}],
          ["attention", { caseId: seeded(1) }],
          ["attention", { attentionId: "att" }],
          ["digest", {}],
          ["receipt", { caseId: seeded(1), attentionId: "att", digestId: "dig" }],
        ] as const)
          await reported("r3", purpose, data);
        // A digest's outcome keeps the time it was reported.
        await reported("g1", "digest", { digestId: "dig_1", reportedAt: "2026-12-05T10:00:00.123456+02:00" });
        await reported("g1", "digest", { digestId: "dig_1", outcome: "failed", deliveryReference: undefined });
        await reported("g2", "digest", { digestId: "dig_2", reportedAt: null });
        await reported("g2", "digest", { digestId: "dig_2", reportedAt: undefined });
        note("r", await listedPass());
        await ts();
        await parity();
        const outcome = (type: string) => `case.${type}-delivery-outcome-recorded`;
        expect((await cases("r1", 2)).map(({ type, data }) => [type, data.outcome, data.deliveryReference])).toEqual([
          [outcome("follow-up"), "failed", null],
          [outcome("follow-up"), "sent", "ref_r1"],
          [outcome("follow-up"), "sent", "ref_again"],
          [outcome("attention"), "failed", null],
          [outcome("attention"), "sent", "ref_att"],
        ]);
        expect((await cases("r1", 2))[0]?.data).toMatchObject({ channel: "sms", templateVersion: 1 });
        expect(await cases("r2", 3)).toHaveLength(1);
        const recorded = await digests();
        expect(recorded.map((event) => event.occurred)).toEqual([
          "2026-12-05T08:00:00.123456",
          "2026-12-04T10:00:00.000000",
          null,
          null,
        ]);
        expect(new Set(recorded.map((event) => event.stream_id)).size).toBe(4);
        console.info("r: follow-up, attention and digest outcomes");

        // Hand the leased checkpoints to the incumbent on the native target and
        // back; each decides over the events the other left.
        await seed(3, "b1", [requested]);
        await page(3, "inv_b1");
        await submitted("b2", 3);
        await follow("b1", 3, { outcome: "failed" });
        const before = await Promise.all(groupNames.map((group) => token(control, group)));
        note("b-incumbent", String(await ts(native, control)));
        await ts();
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(before[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "customer-feedback-case-reaction-incumbent" });
        }
        await redacted("b2");
        await follow("b1", 3, { outcome: "failed" });
        await follow("b1", 3);
        const handedBack = await Promise.all(groupNames.map((group) => token(control, group)));
        note("b-native", await listedPass());
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(handedBack[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "customer-feedback-case-reaction-native" });
        }
        await ts();
        await parity();
        expect((await cases("b2")).map(({ type }) => type)).toEqual(["case.opened", "case.response-redacted"]);
        expect(await cases("b1", 2)).toHaveLength(2);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // The wake registry has not enabled Customer Feedback, so its own event
        // store notifies nobody and the worker tells the host not to. A host
        // told otherwise notifies once for each append.
        await seed(4, "w1");
        await page(4, "inv_w1");
        await submitted("w2", 2);
        await redacted("w2");
        await attend("w1", 4, {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await reported("w3", "digest", { digestId: "dig_w" });
        await drainWakes();
        note("w", await listedPass({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(await drainWakes()).toEqual([]);
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: { eventCount: 2, eventTypes: opening.map((type) => "customer-feedback." + type) },
          },
          { payload: { eventTypes: ["customer-feedback.case.response-redacted"] } },
          {
            correlationId: "0af7651916cd43dd8448eb211c80319c",
            payload: { sourceContextName: "customer-feedback", streamCategory: "customer-feedback.feedback-case" },
          },
          { payload: { streamCategory: "customer-feedback.attention-digest-outcome" } },
        ]);
        await parity();
        console.info("w: commit wakes");

        // Lost recovery markers replay every fact. On both sides a replay finds
        // a case that opened after its redaction and protects it, and records a
        // follow-up's two sendings again: a repeat is judged against the latest
        // sending alone. It ends where it began.
        await dropMarkers();
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled("recover"));
        note("f-incumbent", await syncIncumbent());
        await parity();
        const replayed = await events(native);
        expect(replayed.slice(0, kept.length)).toEqual(kept);
        const followed = [
          [caseStream("inv_r1"), "ref_r1"],
          [caseStream("inv_r1"), "ref_again"],
        ];
        const added = (from: typeof kept, to: typeof kept) =>
          to
            .slice(from.length)
            .map((event) => [
              event.stream_id,
              (JSON.parse(event.payload) as { deliveryReference?: string }).deliveryReference ?? event.event_type,
            ]);
        expect(added(kept, replayed)).toEqual([
          [caseStream("inv_a6"), "customer-feedback.case.response-redacted"],
          ...followed,
        ]);
        note("f-generation", await generations());
        note("f-current", await pass({ step: "recover" }));
        note("f-after", await pass());
        console.info("f: replay appends the redaction its case had missed and a follow-up's outcomes");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled("rebuild"));
        for (const group of groupNames)
          await leased(otherControl, group, "customer-feedback-case-reaction-incumbent", (ctx) =>
            rebuildProjectionGroup(incumbent(inc, source, group).group, ctx),
          );
        await parity();
        const rebuilt = await events(native);
        expect(rebuilt.slice(0, replayed.length)).toEqual(replayed);
        expect(added(replayed, rebuilt)).toEqual(followed);
        note("g-after", await pass());
        console.info("g: operator rebuild");

        // A time this port does not evaluate stops the native groups and
        // quarantines nothing. Once the fact holds one it does, both go on.
        await seed(5, "t2");
        await page(5, "inv_t2");
        const settled = await events(native);
        await submitted("t1", 3, { submittedAt: "3 December 2026" });
        await attend("t2", 5, { reportedAt: "3 December 2026" });
        note("t-stalled", await pass());
        for (const group of groupNames) expect((await quarantineDetail(native, group)).poison).toEqual([]);
        expect(await events(native)).toEqual(settled);
        const correct = (streamId: string, payload: object) =>
          source.query(
            "UPDATE event_store_events SET payload=payload||$2::jsonb WHERE stream_id=$1 AND stream_version=1",
            [streamId, JSON.stringify(payload)],
          );
        await correct(survey("t1"), { submittedAt: day(3) });
        await correct(report("t2"), { reportedAt: day(3) });
        note("t-corrected", await pass());
        await ts();
        await parity();
        console.info("t: an unevaluated time stalls without a quarantine");

        // What the commands throw on, each on its own stream: an invitation id
        // that is not text (deferring a later fact), a blank key, affirmative
        // consent without its time, a stream that holds another response's case
        // and one that holds a list. For a delivery: a case its page does not
        // have, no requested follow-up, a sending after the consent was
        // withdrawn and a blank attention id. The k streams keep moving.
        await seed(6, "q4", [], "inv_other");
        await seed(7, "q5");
        await seed(8, "p1");
        await seed(9, "p2");
        await seed(10, "p3", [requested, ["follow-up-consent-withdrawn", { consentVersion: "consent-v1" }]]);
        for (const n of [9, 10]) await page(n, "inv_p" + (n - 7));
        for (const db of [native, inc])
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [caseStream("inv_q5")]);
        await submitted("q1", 2, { invitationId: 5 });
        await redacted("q1");
        await submitted("q2", 2, { submissionIdempotencyKey: " " });
        await submitted("q3", 2, { followUpConsentAt: null });
        await submitted("q4", 2);
        await redacted("q5");
        await submitted("k1", 3);
        await attend("p1", 8);
        await attend("p1", 8, { deliveryReference: "ref_later" });
        await follow("p2", 9, { outcome: "failed" });
        await follow("p3", 10);
        await attend("p4", 9, { attentionId: " " });
        await attend("k2", 9);
        note("d", await pass());
        await ts();
        await parity();
        for (const group of groupNames)
          note(
            "d-blocked-" + group,
            JSON.stringify(
              (await quarantineDetail(native, group)).blocked.map((b) => [b.stream_id, b.deferred_event_count]),
            ),
          );
        const retryIncumbent = async (group: GroupName, streamId: string) =>
          String(
            (
              await leased(otherControl, group, "customer-feedback-case-reaction-incumbent", (ctx) =>
                incumbent(inc, source, group).runner.retryBlockedStream(streamId, ctx),
              )
            ).state,
          );
        const retry = async (label: string, group: GroupName, streamId: string) => {
          note(label, await probe({ group, retry: streamId }));
          note(label + "-incumbent", await retryIncumbent(group, streamId));
          await parity();
        };
        await retry("d-retry-opening", "opening", survey("q2"));
        await retry("d-retry-delivery", "delivery", report("p2"));
        note("d-retry-none", await pass({ retry: survey("none_blocked") }));
        // The fact is corrected, or the page catches up: a retry appends for it
        // and for the fact it had deferred.
        await correct(survey("q1"), { invitationId: "inv_q1" });
        await retry("d-late-opening", "opening", survey("q1"));
        expect((await cases("q1")).map(({ type }) => type)).toEqual([...opening, "case.response-redacted"]);
        await page(8, "inv_p1");
        await retry("d-late-delivery", "delivery", report("p1"));
        expect((await cases("p1", 1)).map(({ data }) => data.deliveryReference)).toEqual(["ref_p1", "ref_later"]);
        console.info("d: the commands' throws quarantine the same streams; a retry appends");

        // A digest reported at no time PostgreSQL stores stalls both sides and
        // quarantines nothing.
        await reported("z1", "digest", { digestId: "dig_z", reportedAt: "never" });
        note("z", await probe({ group: "delivery" }));
        const refused = await ts().then(
          () => "applied",
          () => "stalled",
        );
        note("z-incumbent", refused);
        for (const db of [native, inc])
          expect((await quarantineDetail(db, "delivery")).poison.map((p) => p.stream_id)).not.toContain(report("z1"));
        await correct(report("z1"), { reportedAt: day(4) });
        note("z-corrected", await pass());
        await ts();
        await parity();
        console.info("z: a digest without a time stalls both");

        // Lost recovery markers with blocked streams: both replay and complete
        // no rebuild.
        await dropMarkers();
        note("e-steps", await recoverUntilSettled("recover"));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", await generations());
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each pass receipt is checkpoint and processed count, opening then delivery.
      expect(receipts).toEqual([
        "empty=applied 0 0; applied 0 0",
        "a=applied 11 10; applied 11 0",
        "a-incumbent=10,0",
        "r=applied 30 0; applied 30 19",
        "b-incumbent=1,1",
        "b-native=applied 35 1; applied 35 2",
        "w=applied 39 2; applied 39 2",
        "f-steps=reset,completed; reset,completed",
        "f-incumbent=completed; completed",
        'f-generation=[{"state":"active","rebuilding":false,"projection_revision":1},{"state":"active","rebuilding":false,"projection_revision":1}]',
        "f-current=current; current",
        "f-after=applied 39 0; applied 39 0",
        "g-steps=reset,completed; reset,completed",
        "g-after=applied 39 0; applied 39 0",
        "t-stalled=page refused; page refused",
        "t-corrected=applied 41 1; applied 41 1",
        "d=applied 54 7; applied 54 6",
        'd-blocked-opening=[["customer-feedback.csat-invitation-q1",1],["customer-feedback.csat-invitation-q2",0],["customer-feedback.csat-invitation-q3",0],["customer-feedback.csat-invitation-q4",0],["customer-feedback.csat-invitation-q5",0]]',
        'd-blocked-delivery=[["notifications.customer-feedback-delivery-p1",1],["notifications.customer-feedback-delivery-p2",0],["notifications.customer-feedback-delivery-p3",0],["notifications.customer-feedback-delivery-p4",0]]',
        "d-retry-opening=still blocked",
        "d-retry-opening-incumbent=still-blocked",
        "d-retry-delivery=still blocked",
        "d-retry-delivery-incumbent=still-blocked",
        "d-retry-none=already resolved; already resolved",
        "d-late-opening=resolved",
        "d-late-opening-incumbent=resolved",
        "d-late-delivery=resolved",
        "d-late-delivery-incumbent=resolved",
        "z=page refused",
        "z-incumbent=stalled",
        "z-corrected=applied 55 0; applied 55 1",
        "e-steps=reset,recovery stalled; reset,recovery stalled",
        "e-incumbent=Projection group 'customer-feedback.customer-feedback-feedback-case-opening' cannot complete rebuild with blocked streams.; Projection group 'customer-feedback.customer-feedback-notification-delivery-recording' cannot complete rebuild with blocked streams.",
        'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

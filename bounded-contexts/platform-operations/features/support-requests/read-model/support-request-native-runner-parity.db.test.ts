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
import { platformRemedyCapabilities } from "../domain/platform-remedy-policy";
import {
  decideSupportRequest,
  evolveSupportRequest,
  initialSupportRequestState,
  type SupportRequestCommand,
  type SupportRequestState,
} from "../domain/domain";
import { normalizeRemedyAuthorization, remedyEffectKinds } from "../domain/remedy";
import { createRemedyApprovalWorkflow } from "../domain/remedy-approval";
import { supportRequestSchemaMigrations, supportRequestSchemaSql } from "./schema";

const name = "support_request_page_runner_parity";
const projection = "support-request-projection";
const key = projection + ":platform-operations:v1";
const leaseName = "projection-group:platform-operations." + projection;
// The worker graph's order: the handler set's sorted names.
const eventTypes = [
  "support.support-request.affected-line-items-recorded",
  "support.support-request.cancelled",
  "support.support-request.closed",
  "support.support-request.escalated",
  "support.support-request.evidence-submitted",
  "support.support-request.offer-accepted",
  "support.support-request.offer-declined",
  "support.support-request.opened",
  "support.support-request.platform-coverage-requested.v1",
  "support.support-request.refund-released.v1",
  "support.support-request.remedy-approved",
  "support.support-request.remedy-authorized.v1",
  "support.support-request.remedy-completed.v1",
  "support.support-request.remedy-correction-requested",
  "support.support-request.remedy-effect-recorded",
  "support.support-request.remedy-effect-retry-requested",
  "support.support-request.remedy-effect-waived",
  "support.support-request.remedy-proposed",
  "support.support-request.resolved",
  "support.support-request.response-recorded",
  "support.support-request.response-reminder-emitted",
  "support.support-request.return-condition-disputed",
  "support.support-request.return-decided",
  "support.support-request.return-delivered",
  "support.support-request.return-refund-released",
  "support.support-request.review-reminder-emitted",
];
const roles = ["support_page_source_reader", "support_page_target_writer", "support_page_lease_writer"] as const;
const schemas = [
  "support_page_events",
  "support_page_native",
  "support_page_control",
  "support_page_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SUPPORT_REQUEST_PAGE_RUNNER_URL,
    marker = process.env.SUPPORT_REQUEST_PAGE_RUNNER_MARKER,
    binary = process.env.SUPPORT_REQUEST_PAGE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_REQUEST_PAGE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_request_page_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_request_page_runner_parity$/u.test(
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
    throw new Error("invalid support request page runner fixture");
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
          [name, "support-request-page-runner-parity:" + marker, roles, major],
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
  // The page with its unique display reference, and the realtime outbox the
  // attention invalidation writes.
  for (const target of [native, inc]) {
    await target.query(
      composeModuleSchemaSql({ schemaSql: [supportRequestSchemaSql, realtimeOutboxSchemaSql].join("\n\n") }),
    );
    for (const { statements } of supportRequestSchemaMigrations)
      for (const statement of statements) await target.query(statement);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO support_page_source_reader",
  );
  // A pass reads, upserts and updates the page and writes the realtime outbox;
  // replay-only recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON support_request_pages TO support_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON realtime_projection_outbox TO support_page_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO support_page_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO support_page_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO support_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO support_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO support_page_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO support_page_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Platform Operations' own support subscription from the
// support runtime's handler set; the runner reads its source from a separate
// schema here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const sets = platformOperations.projectionHandlerSets!(services).filter((s) => s.projectionName === projection);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toEqual(["support."]);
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
  if (!result.acquired) throw new Error("incumbent could not acquire the support request lease");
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
// Every column of every page, as PostgreSQL renders the row.
async function rows(db: PgQueryable) {
  return (
    await db.query<{ id: string; page: string }>(
      "SELECT support_request_id AS id,to_jsonb(p)::text AS page FROM support_request_pages p ORDER BY support_request_id",
    )
  ).rows;
}
type Page = Record<string, unknown>;
async function page(db: PgQueryable, id: string) {
  const row = (await rows(db)).find((r) => r.id === id);
  return row && (JSON.parse(row.page) as Page);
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
  const dir = await mkdtemp(join(tmpdir(), "support-request-page-runner-"));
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
        if (!(await done)) throw new Error("support request page runner exited without receipt");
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

type Facts = Record<string, unknown>;
const at = "2026-07-01T00:00:00.000Z";
const day = (n: number, time = "00:00:00.000Z") => "2026-07-" + String(n).padStart(2, "0") + "T" + time;
const fact = (name: string) => "support.support-request." + name;
const stream = (id: string) => "support.support-request-" + id;

/** Every choice below comes from here, so a run is the same each time. */
function seeded(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  return { next, pick };
}

function terms(id: string, changes: Facts = {}) {
  return normalizeRemedyAuthorization(
    id as never,
    {
      type: "AuthorizeSupportRemedy",
      remedyId: "rmd_1",
      coverageId: "cov_1",
      remedy: { kind: "partial-refund", amount: "6.00", currencyCode: "usd" },
      allocation: {
        sellerFundedAmount: "0.00",
        platformFundedAmount: "6.00",
        currencyCode: "usd",
        fundingKind: "platform-funded",
      },
      returnDirective: "no-return",
      refundTrigger: "immediate",
      policyVersion: "coverage-2026-07",
      reasonCode: "goodwill",
      idempotencyKey: "authorize-1",
      authorizedAt: day(4),
      ...changes,
    } as never,
  );
}

function proposal(id: string, changes: Facts = {}, terming: Facts = {}) {
  return {
    type: "ProposeSupportRemedy",
    terms: terms(id, terming),
    proposedByAccountId: "acc_op",
    permissionUsed: platformRemedyCapabilities.propose,
    rationale: "The evidence supports it.",
    evidenceReferences: ["ev_1"],
    reservationExpiresAt: day(20),
    requiredApprovalCount: 1,
    requiresElevatedApproval: false,
    returnOverrideUsed: false,
    returnExceptionReasonCode: null,
    ...changes,
  } as never;
}

const sellerFunded = {
  sellerFundedAmount: "6.00",
  platformFundedAmount: "0.00",
  currencyCode: "usd",
  fundingKind: "seller-funded",
};

/** A well-formed payload of each type, drawn from small pools so ids, keys and times collide. */
function drawn(random: ReturnType<typeof seeded>, type: string, id: string): Facts {
  const { pick } = random;
  const time = () =>
    pick([day(4), day(5), day(5, "00:00:00Z"), day(6, "10:00:00.000Z"), day(6, "10:00:00.000+02:00"), day(8)]);
  const remedyId = pick(["rmd_1", "rmd_1", "rmd_1", "rmd_2"]);
  const coverageId = pick(["cov_1", "cov_1", "cov_2", null]);
  const key = pick(["k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9", "authorize-1"]);
  const audited = {
    permissionUsed: pick([platformRemedyCapabilities.approve, platformRemedyCapabilities.approveElevated]),
    reasonCode: pick(["reason-a", "reason-b"]),
    rationale: pick(["Checked", null]),
    evidenceReferences: pick([[], ["ev_1", "ev_2"]]),
    idempotencyKey: key,
  };
  const authorization = () => {
    const [allocation, covered] = pick([
      [terms(id).allocation, coverageId ?? "cov_1"],
      [sellerFunded, null],
    ] as const);
    return terms(id, {
      remedyId,
      coverageId: covered,
      allocation,
      returnDirective: pick(["no-return", "return-to-seller", "return-to-platform"]),
      refundTrigger: "immediate",
      authorizedAt: time(),
    });
  };
  const own = { supportRequestId: id, remedyId };
  const offer = { offerId: pick(["of_1", "of_2"]), decidedAt: time(), status: "accepted", refundAmount: "6.00" };
  switch (type.slice(fact("").length)) {
    case "opened":
      return {
        supportRequestId: id,
        orderId: "ord_1",
        buyerAccountId: "acc_b",
        sellerAccountId: "acc_s",
        flowType: "product-damaged",
        status: "waiting-on-seller",
        priority: "normal",
        openedByAccountId: "acc_b",
        openedByRole: "buyer",
        openedAt: time(),
        sellerResponseDueAt: day(10),
        supportReviewDueAt: null,
        sellerConditionAttestationDueAt: null,
        orderReturnContext: pick([null, [{ lineId: "li_1", quantity: 1 }]]),
        returnInvestigation: pick([null, { status: "open" }]),
        checklist: [{ key: "photo", satisfiedAt: null }],
      };
    case "evidence-submitted":
      return {
        supportRequestId: id,
        evidence: { evidenceId: "ev_" + key, submittedAt: time(), attachments: [] },
        status: "waiting-on-seller",
        priority: "urgent",
        sellerConditionAttestationDueAt: null,
        returnInvestigation: null,
        updatedChecklist: [],
      };
    case "affected-line-items-recorded":
      return { supportRequestId: id, affectedLineItems: [{ lineId: "li_1", amount: "6.00", currencyCode: "usd" }] };
    case "response-recorded":
      return {
        supportRequestId: id,
        response: { responseId: "re_" + key, submittedAt: time() },
        offer: pick([null, { offerId: "of_1" }, { offerId: "of_2" }]),
        status: "waiting-on-buyer",
      };
    case "offer-accepted":
      return { supportRequestId: id, offer };
    case "offer-declined":
      return { supportRequestId: id, offer, status: "ready-for-support" };
    case "escalated":
      return {
        supportRequestId: id,
        escalatedAt: time(),
        reason: "No agreement",
        escalatedByAccountId: null,
        escalatedByRole: "buyer",
      };
    case "resolved":
      return {
        supportRequestId: id,
        flowType: "product-damaged",
        resolution: {
          resolutionType: pick(["partial-refund", "return-for-refund"]),
          summary: "Decided",
          refundAmount: "6.00",
          resolvedAt: time(),
          ...pick([
            {},
            {
              responsibility: "seller",
              evidenceBasis: { type: "operator-finding", reference: " review-1 " },
              responsibilityReasonCode: "product-damaged.seller-inadequate-packaging",
            },
          ]),
        },
        autoCloseDueAt: day(15),
      };
    case "closed":
      return { supportRequestId: id, closedAt: time() };
    case "cancelled":
      return { supportRequestId: id, cancelledAt: time(), reason: "Changed mind" };
    case "response-reminder-emitted":
    case "review-reminder-emitted":
      return { supportRequestId: id, remindedAt: time() };
    case "return-delivered":
      return { supportRequestId: id, deliveredAt: time(), returnRefundReleaseDueAt: day(12) };
    case "return-condition-disputed":
      return { supportRequestId: id, disputedAt: time(), reason: "Damaged" };
    case "return-decided":
      return {
        supportRequestId: id,
        orderId: "ord_1",
        outcome: pick(["full", "part", "none", "half"]),
        refundAmount: pick([null, "4.00"]),
        reason: "Seen on the pictures",
        decidedAt: time(),
        decidedByAccountId: "acc_op",
      };
    case "return-refund-released":
      return { supportRequestId: id };
    case "platform-coverage-requested.v1":
      return { ...own, coverageId };
    case "remedy-proposed":
      return {
        supportRequestId: id,
        workflow: createRemedyApprovalWorkflow({
          ...(proposal(id, {
            requiredApprovalCount: pick([1, 2]),
            requiresElevatedApproval: pick([true, false]),
            ...pick([{}, { returnOverrideUsed: true, returnExceptionReasonCode: "documented" }]),
          }) as Parameters<typeof createRemedyApprovalWorkflow>[0]),
          terms: authorization(),
        }),
      };
    case "remedy-approved":
      return { ...own, approval: { approvedByAccountId: pick(["acc_1", "acc_2"]), approvedAt: time(), ...audited } };
    case "remedy-effect-retry-requested":
      return { ...own, effect: "refund-completion", requestedByAccountId: "acc_1", requestedAt: time(), ...audited };
    case "remedy-correction-requested":
      return { ...own, requestedByAccountId: "acc_1", requestedAt: time(), ...audited };
    case "remedy-authorized.v1":
      return authorization();
    case "remedy-effect-recorded":
      return {
        ...own,
        coverageId,
        fact: {
          effect: pick(remedyEffectKinds),
          outcome: pick(["satisfied", "failed-retryable", "failed-terminal"]),
          sourceFactType: "test.effect.v1",
          sourceFactId: pick(["evt_a", "evt_A", "evt_B", "evt-1", "evt_1", "evt 10", "evt_2"]),
          idempotencyKey: key,
          occurredAt: time(),
          reasonCode: pick(["reason-a", "reason-b"]),
          refundId: pick([null, "rfd_1", "rfd_2"]),
          amount: null,
          currencyCode: null,
          allocation: null,
        },
      };
    case "remedy-effect-waived":
      return {
        ...own,
        effect: pick(remedyEffectKinds),
        waiver: { actorAccountId: "acc_1", waivedAt: time(), ...audited },
      };
    case "refund-released.v1":
      return { ...own, occurredAt: time() };
    case "remedy-completed.v1":
      return { ...own, completedAt: time(), refundId: pick([null, "rfd_1"]) };
    default:
      throw new Error("no payload for " + type);
  }
}

const remedyTypes = eventTypes.filter((type) => /\.(remedy|refund)-/u.test(type));

/** One member of a payload, at any depth, removed or replaced by another kind of value. */
function malformed(random: ReturnType<typeof seeded>, payload: Facts): Facts {
  const copy = structuredClone(payload);
  const places: [Record<string, unknown>, string][] = [];
  const walk = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    for (const key of Object.keys(value)) {
      places.push([value as Record<string, unknown>, key]);
      walk((value as Record<string, unknown>)[key]);
    }
  };
  walk(copy);
  const [parent, key] = random.pick(places);
  const junk = random.pick([
    undefined,
    null,
    0,
    5,
    2.5,
    "",
    "x",
    "\u00e9",
    day(7),
    true,
    false,
    [],
    ["a"],
    {},
    { a: 1 },
  ]);
  if (junk === undefined && !Array.isArray(parent)) delete parent[key];
  else parent[key] = junk ?? null;
  return copy;
}

const config = configuration();
it.skipIf(!config)(
  "replays stored support facts into Platform Operations' support request page natively with the incumbent's rows, invalidations, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing support request page fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_support_request_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const appended: { type: string; id: string; position: number }[] = [];
      async function appendTo(streamId: string, type: string, payload: object) {
        const [stored] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        const position = Number(stored!.globalPosition);
        appended.push({ type, id: String((payload as Facts).supportRequestId), position });
        return position;
      }
      // A case the domain decides: each command's events, stored as it emits them.
      const cases = new Map<string, SupportRequestState>();
      async function act(id: string, command: Facts) {
        const state = cases.get(id) ?? initialSupportRequestState;
        const events = decideSupportRequest(state, command as unknown as SupportRequestCommand);
        expect(events.length, String(command.type)).toBeGreaterThan(0);
        for (const event of events) await appendTo(stream(id), event.type, event.data);
        cases.set(id, events.reduce(evolveSupportRequest, state));
      }
      const open = (id: string, data: Facts = {}) =>
        act(id, {
          type: "OpenSupportRequest",
          supportRequestId: id,
          orderId: "ord_" + id,
          orderTotalAmount: "25.00",
          buyerAccountId: "acc_b",
          sellerAccountId: "acc_s",
          flowType: "product-not-as-described",
          openedByAccountId: "acc_b",
          openedByRole: "buyer",
          openedAt: at,
          affectedLineItems: [
            { lineId: "line_1", amount: "10.10", currencyCode: "usd" },
            { lineId: "line_2", amount: "5.05", currencyCode: "usd" },
          ],
          ...data,
        });
      const evidence = (id: string, evidenceType: string, role = "buyer") =>
        act(id, {
          type: "SubmitSupportEvidence",
          evidenceId: "ev_" + evidenceType,
          submittedByAccountId: "acc_" + role[0],
          submittedByRole: role,
          evidenceType,
          summary: "About " + evidenceType,
          submittedAt: day(1, "01:00:00.000Z"),
        });
      const respond = (id: string, responseId: string, responseType: string, data: Facts = {}) =>
        act(id, {
          type: "RecordSupportResponse",
          responseId,
          submittedByAccountId: "acc_s",
          submittedByRole: "seller",
          responseType,
          summary: "Response " + responseId,
          submittedAt: day(1, "02:00:00.000Z"),
          ...data,
        });
      const partial = { offerId: "of_1", offerResolutionType: "partial-refund", refundAmount: "6.00" };
      const resolve = (id: string) =>
        act(id, {
          type: "ResolveSupportRequest",
          resolutionType: "partial-refund",
          refundAmount: "6.00",
          summary: "Support found for the buyer.",
          responsibility: "undetermined",
          evidenceBasis: { type: "insufficient-evidence", reference: "review-1" },
          responsibilityReasonCode: "product-not-as-described.conflicting-evidence",
          resolvedByAccountId: "acc_op",
          resolvedByRole: "support",
          resolvedAt: day(3),
        });
      // What the domain requires each satisfied financial effect to state.
      const money = { amount: "6.00", currencyCode: "usd" };
      const stated: Record<string, Facts> = {
        "coverage-reservation": money,
        "refund-completion": money,
        "settlement-reconciliation": { allocation: terms("sup_any").allocation },
      };
      const recordEffect = (id: string, effect: string, when: string, data: Facts = {}) =>
        act(id, {
          type: "RecordSupportRemedyEffect",
          remedyId: "rmd_1",
          coverageId: "cov_1",
          effect,
          outcome: "satisfied",
          sourceFactType: "test." + effect,
          sourceFactId: "evt_" + effect,
          idempotencyKey: effect,
          occurredAt: when,
          reasonCode: effect + "-confirmed",
          ...stated[effect],
          ...data,
        });
      const approve = (id: string, by: string, permissionUsed: string = platformRemedyCapabilities.approve) =>
        act(id, {
          type: "ApproveSupportRemedy",
          approvedByAccountId: by,
          permissionUsed,
          reasonCode: "policy-approved",
          rationale: "Within policy.",
          evidenceReferences: ["ev_1"],
          idempotencyKey: "approve:" + by,
          approvedAt: day(4, "12:00:00.000Z"),
        });

      const ts = async (db = inc, c = otherControl, owner = "support-page-incumbent") => {
        let processed = 0;
        for (;;) {
          const pass = await leased(c, owner, (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          );
          if (pass.processed === 0) return processed;
          processed += pass.processed;
        }
      };
      const rebuildIncumbent = (db: PgTransactionalPool, c: PgQueryable, owner: string) =>
        leased(c, owner, (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await rebuildIncumbent(db, c, "support-page-setup");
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
      type Probe = (input?: ProbeInput) => Promise<string>;
      // A pass applies one page of facts; these are passes until nothing is left.
      const drain = async (probe: Probe) => {
        let total = 0;
        for (;;) {
          const receipt = await probe();
          const applied = /^applied (\d+) (\d+)$/u.exec(receipt);
          if (!applied) return receipt;
          total += Number(applied[2]);
          if (applied[2] === "0") return "applied " + applied[1] + " " + String(total);
        }
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 30 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return [...new Set(steps)].join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A case from its offers through support's decision, a covered remedy
        // that fails once and is retried, to completion and closure.
        const full = "sup_01ARZ3NDEKTSV4RRFFQ69G5FAV";
        await open(full);
        await evidence(full, "condition-notes");
        await act(full, { type: "EmitSupportResponseReminder", remindedAt: day(2) });
        await respond(full, "re_1", "offer-partial-refund", partial);
        await act(full, {
          type: "DeclineSupportOffer",
          offerId: "of_1",
          declinedByAccountId: "acc_b",
          declinedByRole: "buyer",
          declinedAt: day(2),
        });
        await act(full, { type: "EmitSupportReviewReminder", remindedAt: day(2, "12:00:00.000Z") });
        await resolve(full);
        await act(full, proposal(full, { requiredApprovalCount: 2, requiresElevatedApproval: true }));
        await recordEffect(full, "coverage-reservation", day(4, "06:00:00.000Z"));
        await approve(full, "acc_1");
        await approve(full, "acc_2", platformRemedyCapabilities.approveElevated);
        await recordEffect(full, "refund-completion", day(5), {
          outcome: "failed-retryable",
          idempotencyKey: "refund-timeout",
          reasonCode: "provider-timeout",
        });
        await act(full, {
          type: "RetrySupportRemedyEffect",
          remedyId: "rmd_1",
          effect: "refund-completion",
          requestedByAccountId: "acc_1",
          permissionUsed: platformRemedyCapabilities.retry,
          reasonCode: "provider-timeout",
          rationale: "Again.",
          idempotencyKey: "retry-1",
          requestedAt: day(5, "01:00:00.000Z"),
        });
        await recordEffect(full, "refund-completion", day(6), { refundId: "rfd_1" });
        await recordEffect(full, "settlement-reconciliation", day(7), { refundId: "rfd_1" });
        await act(full, { type: "CloseSupportRequest", closedAt: day(14) });
        // A return: its offer accepted, delivered, disputed and released.
        await open("sup_return", {
          flowType: "return-request",
          affectedLineItems: null,
          orderReturnContext: [
            { lineId: "line_1", listingId: "lst_1", itemTitle: "Charizard", productSummary: "Base Set", quantity: 1 },
          ],
        });
        await evidence("sup_return", "return-reason");
        await evidence("sup_return", "condition-notes");
        await respond("sup_return", "re_1", "accept-return", {
          offerId: "of_1",
          offerResolutionType: "return-for-refund",
        });
        await act("sup_return", {
          type: "AcceptSupportOffer",
          offerId: "of_1",
          acceptedByAccountId: "acc_b",
          acceptedByRole: "buyer",
          acceptedAt: day(2),
        });
        await act("sup_return", {
          type: "RecordReturnDelivery",
          deliveredAt: day(5),
          recordedByAccountId: "acc_s",
          recordedByRole: "seller",
        });
        await act("sup_return", {
          type: "DisputeReturnCondition",
          disputedAt: day(6),
          reason: "Creased",
          disputedByAccountId: "acc_s",
        });
        await act("sup_return", {
          type: "ReleaseReturnRefund",
          releasedAt: day(7),
          releasedByAccountId: "acc_op",
          releasedByRole: "support",
        });
        // An escalated case whose seller-funded remedy waits on a return, has
        // its label waived and is sent back for correction.
        await open("sup_waived");
        await act("sup_waived", { type: "EscalateSupportRequest", escalatedAt: day(2), reason: "No answer" });
        await resolve("sup_waived");
        await act(
          "sup_waived",
          proposal(
            "sup_waived",
            { reservationExpiresAt: null },
            {
              coverageId: null,
              allocation: sellerFunded,
              returnDirective: "return-to-platform",
              refundTrigger: "facility-intake",
            },
          ),
        );
        await approve("sup_waived", "acc_1");
        await act("sup_waived", {
          type: "OverrideSupportRemedyEffect",
          remedyId: "rmd_1",
          effect: "return-label-available",
          actorAccountId: "acc_op",
          permissionUsed: platformRemedyCapabilities.waive,
          reasonCode: "dropped-off",
          rationale: "No label was needed.",
          evidenceReferences: ["ev_2"],
          idempotencyKey: "waive-1",
          overriddenAt: day(5),
        });
        await act("sup_waived", {
          type: "RequestSupportRemedyCorrection",
          requestedByAccountId: "acc_2",
          permissionUsed: platformRemedyCapabilities.correct,
          reasonCode: "wrong-funding",
          rationale: "The carrier should pay.",
          evidenceReferences: ["ev_3"],
          idempotencyKey: "correct-1",
          requestedAt: day(6),
        });
        // A covered remedy whose effects all arrive before it is proposed.
        await open("sup_early");
        await resolve("sup_early");
        await recordEffect("sup_early", "settlement-reconciliation", day(6), { refundId: "rfd_2" });
        await recordEffect("sup_early", "refund-completion", day(5), { refundId: "rfd_2" });
        await recordEffect("sup_early", "coverage-reservation", day(4));
        await act("sup_early", proposal("sup_early"));
        await approve("sup_early", "acc_1");
        // Returns that support decided: a decision nobody knows counts as a
        // refund, the last decision counts, and one stays with support.
        const returned = {
          sup_none: ["none"],
          sup_part: ["part"],
          sup_whole: ["full"],
          sup_half: ["half"],
          sup_twice: ["part", "none"],
          sup_undecided: [],
        };
        for (const [id, outcomes] of Object.entries(returned)) {
          await open(id);
          await resolve(id);
          await appendTo(stream(id), fact("return-condition-disputed"), { supportRequestId: id, disputedAt: day(5) });
          for (const outcome of outcomes)
            await appendTo(stream(id), fact("return-decided"), {
              supportRequestId: id,
              orderId: "ord_" + id,
              outcome,
              refundAmount: outcome === "part" ? "4.00" : null,
              reason: "Seen on the pictures",
              decidedAt: day(6),
              decidedByAccountId: "acc_op",
            });
        }
        // A cancelled one, one outside the prefix, and another type.
        await open("sup_cancelled");
        await act("sup_cancelled", { type: "CancelSupportRequest", cancelledAt: day(2), reason: "Found it" });
        await appendTo("other.support-request-sup_other", fact("opened"), {});
        await appendTo(stream(full), fact("noted"), {});
        const seen = new Set(appended.map((entry) => entry.type));
        expect(eventTypes.filter((type) => !seen.has(type))).toEqual([]);
        note("a", await drain(probe));
        await ts();
        await parity();
        expect(await page(native, full)).toMatchObject({
          display_reference: "SUP-Q69G5FAV",
          status: "closed",
          case_presentation: "closed",
          closure_blocking_reasons: [],
          next_remedy_action: null,
          remedy: { status: "completed", refundId: "rfd_1", completedAt: day(7) },
          remedy_approval: { status: "authorized" },
        });
        expect(await page(native, "sup_waived")).toMatchObject({
          case_presentation: "remedy-in-progress",
          next_remedy_action: "await:facility-intake",
          remedy_approval: { status: "correction-requested" },
        });
        expect(await page(native, "sup_early")).toMatchObject({
          case_presentation: "remedy-completed",
          closure_eligible: true,
        });
        for (const [id, gate] of [
          ["sup_none", "return-refund-declined"],
          ["sup_part", "return-refund-released"],
          ["sup_whole", "return-refund-released"],
          ["sup_half", "return-refund-released"],
          ["sup_twice", "return-refund-declined"],
          ["sup_undecided", "return-condition-disputed"],
        ] as const)
          expect(await page(native, id)).toMatchObject({ return_refund_gate_status: gate });
        // Every handled fact records the queue invalidation under its own
        // position, the coverage request that writes no page included.
        const handled = appended.filter((e) => eventTypes.includes(e.type) && e.id !== "undefined");
        const patches = await outbox(native);
        expect(patches.map((o) => Number(o.position))).toEqual(handled.map((e) => e.position));
        expect(new Set(patches.map((o) => o.patch_key))).toEqual(new Set(["support-request-deadline"]));
        expect(await heads(native)).toMatchObject([
          { topic: "platform-operations:admin:operations-attention", position: String(handled.at(-1)!.position) },
        ]);
        console.info("a: every fact type, as the domain emits them");

        // Random well-formed facts over a few cases: the remedy ones in every
        // order, with equal times, ids that differ only in case and repeated keys.
        const random = seeded(20261222);
        for (let i = 0; i < 12; i++) {
          const id = "sup_random_" + String(i);
          await appendTo(stream(id), fact("opened"), drawn(random, fact("opened"), id));
          if (i % 4 !== 0) await appendTo(stream(id), fact("resolved"), drawn(random, fact("resolved"), id));
          for (let n = 0; n < 40; n++) {
            const type = random.next() < 0.85 ? random.pick(remedyTypes) : random.pick(eventTypes);
            await appendTo(stream(id), type, drawn(random, type, id));
          }
        }
        note("r", await drain(probe));
        await ts();
        await parity();
        const pages = (await rows(native)).map((row) => JSON.parse(row.page) as Page);
        for (const [column, values] of [
          ["case_presentation", ["action-required", "decision-pending", "remedy-completed", "remedy-in-progress"]],
        ] as const)
          expect(pages.map((p) => p[column])).toEqual(expect.arrayContaining([...values]));
        console.info("r: random well-formed facts");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await appendTo(stream("sup_random_1"), fact("resolved"), drawn(random, fact("resolved"), "sup_random_1"));
        const before = await token(control);
        note("b-incumbent", String(await ts(native, control)));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-page-incumbent" });
        await appendTo(stream("sup_random_1"), fact("closed"), drawn(random, fact("closed"), "sup_random_1"));
        const handedBack = await token(control);
        note("b-native", await drain(probe));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-page-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. A replay appends evidence,
        // responses and offers to the kept ones again, on both sides.
        const items = async () => ((await page(native, full))?.evidence as unknown[]).length;
        expect(await items()).toBe(1);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "support-page-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await items()).toBe(2);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await drain(probe));
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group, on each side.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await rebuildIncumbent(inc, otherControl, "support-page-incumbent");
        await parity();
        note("g-after", await drain(probe));
        console.info("g: operator rebuild");

        // Refusals, each on its own stream: PostgreSQL's (no order, deferring a
        // later fact; an unparsable time; a display reference another case
        // holds) and the handlers' own throws (no evidence, a finding for the
        // wrong party, an approval without its record, a proposal without its
        // workflow). Each quarantines its stream while sup_early keeps moving.
        const opening = (id: string, data: Facts = {}) => ({ ...drawn(random, fact("opened"), id), ...data });
        await appendTo(stream("q1"), fact("opened"), opening("q1", { orderId: undefined }));
        await appendTo(stream("q1"), fact("closed"), { supportRequestId: "q1", closedAt: at });
        await appendTo(stream("q2"), fact("opened"), opening("q2", { openedAt: "soon" }));
        const twin = "sup_01BRZ3NDEKTSV4RRFFQ69G5FAV";
        await appendTo(stream("q3"), fact("opened"), opening(twin));
        await appendTo(stream("q4"), fact("evidence-submitted"), { supportRequestId: full });
        await appendTo(stream("q5"), fact("resolved"), {
          supportRequestId: full,
          flowType: "product-damaged",
          resolution: {
            responsibility: "buyer",
            evidenceBasis: { type: "operator-finding", reference: "review-1" },
            responsibilityReasonCode: "product-damaged.seller-inadequate-packaging",
          },
        });
        await appendTo(stream("q6"), fact("remedy-approved"), { supportRequestId: full, remedyId: "rmd_1" });
        await appendTo(stream("q7"), fact("remedy-proposed"), { supportRequestId: full });
        await appendTo(stream("sup_early"), fact("closed"), { supportRequestId: "sup_early", closedAt: day(9) });
        note("d", await drain(probe));
        await ts();
        await parity();
        expect((await rows(native)).map((r) => r.id)).not.toContain(twin);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q3") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "support-page-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q3"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: refusals quarantine the same streams; retries match");

        // What this port does not build stalls the native group without
        // writing: an array reason (a PostgreSQL array literal), facts tied on
        // an id beyond ASCII, a numeric id tied with a later text one, and a
        // completion on a date without a time. The incumbent applies each on
        // handback.
        const remedied = async (id: string) => {
          await appendTo(stream(id), fact("opened"), opening(id));
          await appendTo(stream(id), fact("resolved"), drawn(random, fact("resolved"), id));
          await appendTo(stream(id), fact("remedy-authorized.v1"), terms(id));
        };
        const settling = (id: string, sourceFactId: unknown, idempotencyKey: string) =>
          appendTo(stream(id), fact("remedy-effect-recorded"), {
            supportRequestId: id,
            remedyId: "rmd_1",
            coverageId: "cov_1",
            fact: {
              effect: "refund-completion",
              outcome: "satisfied",
              sourceFactId,
              idempotencyKey,
              occurredAt: day(5),
              reasonCode: "settled",
              refundId: "rfd_1",
            },
          });
        for (const id of ["sup_s1", "sup_s2", "sup_s3", "sup_s4"]) await remedied(id);
        await settling("sup_s2", "evt_e", "k1");
        await settling("sup_s3", 5, "k1");
        note("s-setup", await drain(probe));
        await ts();
        await parity();
        const stalls: [string, () => Promise<number>][] = [
          [
            "c",
            () =>
              appendTo(stream("sup_s1"), fact("cancelled"), {
                supportRequestId: "sup_s1",
                cancelledAt: day(6),
                reason: ["a", "b"],
              }),
          ],
          ["t", () => settling("sup_s2", "evt_\u00e9", "k2")],
          ["o", () => settling("sup_s3", "abc", "k2")],
          [
            "z",
            () =>
              appendTo(stream("sup_s4"), fact("remedy-completed.v1"), {
                supportRequestId: "sup_s4",
                remedyId: "rmd_1",
                completedAt: "2026-07-08",
                refundId: null,
              }),
          ],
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
          note(label + "-incumbent", String(await ts(native, control)));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page(native, "sup_s1")).toMatchObject({ cancellation_reason: '{"a","b"}' });
        const factIds = async (id: string) =>
          (
            (await page(native, id))?.remedy as { effects: { effect: string; facts: { sourceFactId: unknown }[] }[] }
          ).effects
            .find((effect) => effect.effect === "refund-completion")!
            .facts.map((entry) => entry.sourceFactId);
        expect(await factIds("sup_s2")).toEqual(["evt_e", "evt_\u00e9"]);
        expect(await factIds("sup_s3")).toEqual([5, "abc"]);
        expect(await page(native, "sup_s4")).toMatchObject({
          case_presentation: "remedy-completed",
          auto_close_due_at: expect.stringContaining("2026-07-15T"),
        });
        console.info("c, t, o, z: unported values stall the native group; the incumbent applies them on handback");

        // One member of a payload at a time removed or made another kind of
        // value, over pages earlier ones may have left malformed. The native
        // pass applies the fact, quarantines it or stalls; after a stall the
        // incumbent takes the fact, and both targets must always agree.
        const outcomes = { applied: 0, stalled: 0 };
        for (let i = 0; i < 24; i++) {
          const id = "sup_malformed_" + String(i);
          await remedied(id);
          const workflow = fact("remedy-proposed");
          if (i % 2 === 0) await appendTo(stream(id), workflow, drawn(random, workflow, id));
          await drain(probe);
          for (let n = 0; n < 8; n++) {
            const type = random.next() < 0.75 ? random.pick(remedyTypes) : random.pick(eventTypes);
            const payload = malformed(random, drawn(random, type, id));
            await appendTo(stream(id + "-" + String(n)), type, payload);
            const receipt = await probe();
            if (receipt.startsWith("applied ")) outcomes.applied += 1;
            else {
              expect(receipt).toBe("page refused");
              outcomes.stalled += 1;
              await ts(native, control);
            }
          }
          await ts();
          expect(await rows(native)).toEqual(await rows(inc));
        }
        await parity();
        note("m", JSON.stringify(outcomes));
        note("m-blocked", String((await quarantineDetail(native)).blocked.length));
        console.info("m: malformed facts apply, quarantine or stall, never differ");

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
        await leased(otherControl, "support-page-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The native replay re-applied every fact before that one, so each
        // case with no later fact matches.
        const unfinished = new Set(appended.filter((e) => e.position >= stalledAt.c!).map((e) => e.id));
        const finished = (all: Awaited<ReturnType<typeof rows>>) => all.filter((row) => !unfinished.has(row.id));
        expect(finished(await rows(native)).length).toBeGreaterThan(15);
        expect(finished(await rows(native))).toEqual(finished(await rows(inc)));
        console.info("e: replay with blocked streams and stalled facts completes no rebuild on either side");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 56 54",
  "r=applied 557 501",
  "b-incumbent=1",
  "b-native=applied 559 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 559 0",
  "g-steps=reset,completed",
  "g-after=applied 559 0",
  "d=applied 568 9",
  'd-blocked=[["support.support-request-q1",1],["support.support-request-q2",0],["support.support-request-q3",0],["support.support-request-q4",0],["support.support-request-q5",0],["support.support-request-q6",0],["support.support-request-q7",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "s-setup=applied 582 14",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 583 0",
  "t-native=page refused",
  "t-incumbent=1",
  "t-resume=applied 584 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 585 0",
  "z-native=page refused",
  "z-incumbent=1",
  "z-resume=applied 586 0",
  'm={"applied":177,"stalled":15}',
  "m-blocked=24",
  "e-steps=reset,recovery database error",
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'platform-operations.support-request-projection' cannot complete rebuild with blocked streams.",
];

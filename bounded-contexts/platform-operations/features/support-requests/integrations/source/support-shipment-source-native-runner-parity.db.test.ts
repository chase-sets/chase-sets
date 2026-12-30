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
import { module as platformOperations } from "../../../../index";
import { platformRemedyCapabilities } from "../../domain/platform-remedy-policy";
import { normalizeRemedyAuthorization, remedyEffectKinds } from "../../domain/remedy";
import { createRemedyApprovalWorkflow } from "../../domain/remedy-approval";

const name = "support_shipment_source_runner_parity";
const projectionName = "support-shipment-source-projection";
const key = projectionName + ":fulfillment:v2";
const leaseName = "projection-group:platform-operations." + projectionName;
const eventTypes = [
  "fulfillment.shipment.created",
  "fulfillment.shipment.dispatched",
  "fulfillment.shipment.delivered",
  "fulfillment.shipment.returned",
  "fulfillment.shipment.exception-raised",
  "fulfillment.return-shipment.facility-intake-completed.v1",
  "fulfillment.return-shipment.carrier-accepted.v1",
  "fulfillment.return-shipment.delivered.v1",
];
const channel = "platform_event_store_commits";
const roles = [
  "support_shipment_source_source_reader",
  "support_shipment_source_target_writer",
  "support_shipment_source_lease_writer",
] as const;
const schemas = [
  "support_shipment_source_events",
  "support_shipment_source_native",
  "support_shipment_source_control",
  "support_shipment_source_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SUPPORT_SHIPMENT_SOURCE_RUNNER_URL,
    marker = process.env.SUPPORT_SHIPMENT_SOURCE_RUNNER_MARKER,
    binary = process.env.SUPPORT_SHIPMENT_SOURCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_SHIPMENT_SOURCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_shipment_source_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_shipment_source_runner_parity$/u.test(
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
    throw new Error("invalid support shipment source runner fixture");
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
          [name, "support-shipment-source-runner-parity:" + marker, roles, major],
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
  // Platform Operations' full schema, its event store among it: the commands
  // read and append to support request streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(platformOperations));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO support_shipment_source_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON support_request_pages TO support_shipment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON support_shipment_sources TO support_shipment_source_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO support_shipment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO support_shipment_source_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO support_shipment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO support_shipment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO support_shipment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO support_shipment_source_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO support_shipment_source_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the projection from Platform Operations' manifest and its
// support request runtime; the runner reads its source from a separate schema
// here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "support.shipment-source-projection",
    handlerKind: "projection",
    sourceContextName: "fulfillment",
    subscriptionVersion: 2,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("platform-operations", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...platformOperations,
          eventSubscriptions: platformOperations.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only" });
  expect(group?.handlerKind).not.toBe("reaction");
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the support shipment source lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='fulfillment' AND subscription_version=2`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{
      stream_id: string;
      event_type: string;
      payload: string;
      trace_id: string | null;
      for_account_id: string;
    }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
// Every column of the shipments the projection keeps, as text.
async function shipments(db: PgQueryable) {
  return (await db.query("SELECT s::text AS row FROM support_shipment_sources s ORDER BY shipment_id")).rows;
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
      [projectionName],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "support-shipment-source-runner-"));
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
        if (!(await done)) throw new Error("support shipment source runner exited without receipt");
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
const day = (n: number, time = "00:00:00.000Z") => "2026-07-" + String(n).padStart(2, "0") + "T" + time;
const request = (id: string) => "support.support-request-" + id;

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
      refundTrigger: pick(["immediate", "carrier-accepted", "delivered", "facility-intake", "operator-release"]),
      authorizedAt: time(),
    });
  };
  const own = { supportRequestId: id, remedyId };
  const offer = { offerId: pick(["of_1", "of_2"]), decidedAt: time(), status: "accepted", refundAmount: "6.00" };
  switch (type) {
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

/** What a case's stream can hold beside the event that opens it. */
const caseTypes = [
  "affected-line-items-recorded",
  "evidence-submitted",
  "response-recorded",
  "offer-accepted",
  "offer-declined",
  "escalated",
  "resolved",
  "closed",
  "cancelled",
  "response-reminder-emitted",
  "review-reminder-emitted",
  "return-delivered",
  "return-condition-disputed",
  "return-decided",
  "return-refund-released",
  "platform-coverage-requested.v1",
];
const remedyTypes = [
  "remedy-proposed",
  "remedy-approved",
  "remedy-effect-retry-requested",
  "remedy-correction-requested",
  "remedy-authorized.v1",
  "remedy-authorized.v1",
  "remedy-effect-recorded",
  "remedy-effect-recorded",
  "remedy-effect-recorded",
  "remedy-effect-recorded",
  "remedy-effect-waived",
  "refund-released.v1",
  "remedy-completed.v1",
];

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
  "keeps support's shipments and records return milestones on its cases natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing support shipment source fixture");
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

      const fulfillment = createPostgresEventStore({ pool: source });
      const targets = [native, inc];
      const cases = targets.map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_support_shipment_source_fixture",
          audit: { performedByUserId: "usr_agent", forAccountId: "acc_s" },
          ...extra,
        }) as EventStoreContext;
      const shipment = (label: string) => "fulfillment.shipment-" + label;
      const parcel = (label: string) => "fulfillment.return-shipment-" + label;
      const appendFact = async (streamId: string, eventType: string, payload: Facts, extra?: object) => {
        await fulfillment.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType, payload: payload as JsonObject }],
        });
      };
      const shipped = (label: string, type: string, payload: Facts = {}) =>
        appendFact(shipment(label), "fulfillment.shipment." + type, { shipmentId: label, ...payload });
      const created = (label: string, payload: Facts = {}) =>
        shipped(label, "created", {
          orderId: "ord_" + label,
          buyerAccountId: "acc_b",
          sellerAccountId: "acc_s",
          createdAt: day(1),
          ...payload,
        });
      // What a return shipment reports about the case it was made for, sup_<label>.
      const own = (label: string) => ({ remedyId: "rmd_1", supportRequestId: "sup_" + label });
      const intake = (label: string, data: Facts = {}, taken: Facts = {}, extra?: object) =>
        appendFact(
          parcel(label),
          "fulfillment.return-shipment.facility-intake-completed.v1",
          {
            ...own(label),
            intake: { receivedAt: day(9), idempotencyKey: "intake:" + label, facilityId: "fac_1", ...taken },
            ...data,
          },
          extra,
        );
      const accepted = (label: string, data: Facts = {}, extra?: object) =>
        appendFact(
          parcel(label),
          "fulfillment.return-shipment.carrier-accepted.v1",
          { ...own(label), metadata: { idempotencyKey: "accepted:" + label }, occurredAt: day(7), ...data },
          extra,
        );
      const delivered = (label: string, data: Facts = {}, extra?: object) =>
        appendFact(
          parcel(label),
          "fulfillment.return-shipment.delivered.v1",
          { ...own(label), metadata: { idempotencyKey: "delivered:" + label }, deliveredAt: day(8), ...data },
          extra,
        );
      // A support case event, on both targets.
      const caseFact = async (label: string, type: string, payload: Facts) => {
        for (const store of cases)
          await store.appendToStream({
            streamId: request("sup_" + label),
            expectedVersion: "any",
            context: context(),
            events: [{ eventType: "support.support-request." + type, payload: payload as JsonObject }],
          });
      };
      const opened = (label: string) => caseFact(label, "opened", drawn(seeded(1), "opened", "sup_" + label));
      // The case's page, of which only the remedy's trigger is read.
      const page = async (label: string, refundTrigger: unknown, remedyId: unknown = "rmd_1") => {
        for (const db of targets)
          await db.query(
            `INSERT INTO support_request_pages (support_request_id,order_id,buyer_account_id,seller_account_id,flow_type,status,priority,opened_by_account_id,opened_by_role,opened_at,updated_at,remedy)
              VALUES ($1,'ord_1','acc_b','acc_s','product-damaged','resolved','normal','acc_b','buyer',$2,$2,$3::text::jsonb)
              ON CONFLICT (support_request_id) DO UPDATE SET remedy=EXCLUDED.remedy`,
            ["sup_" + label, day(4), JSON.stringify({ remedyId, refundTrigger })],
          );
      };
      // A case support opened and authorized a remedy on, with its page.
      const seller = { coverageId: null, allocation: sellerFunded };
      const authorized = async (label: string, refundTrigger: string, terming: Facts = {}) => {
        await opened(label);
        await caseFact(label, "remedy-authorized.v1", { ...terms("sup_" + label, { refundTrigger, ...terming }) });
        await page(label, refundTrigger);
      };
      const recorded = (label: string, effect: string, changes: Facts = {}) =>
        caseFact(label, "remedy-effect-recorded", {
          ...own(label),
          coverageId: null,
          fact: {
            effect,
            outcome: "satisfied",
            sourceFactType: "test." + effect,
            sourceFactId: "evt_" + effect,
            idempotencyKey: effect + ":" + label,
            occurredAt: day(5),
            reasonCode: "confirmed",
            refundId: null,
            amount: null,
            currencyCode: null,
            allocation: null,
            ...changes,
          },
        });
      const ts = (db = inc, c = otherControl, owner = "support-shipment-source-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "support-shipment-source-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        const expected = await events(inc);
        // The first event apart, which a diff of thousands would not show.
        const apart = appended.findIndex((event, i) => JSON.stringify(event) !== JSON.stringify(expected[i]));
        expect(appended[apart]).toEqual(expected[apart]);
        expect(appended).toEqual(expected);
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await shipments(native)).toEqual(await shipments(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // A case's events, by the name after their prefix.
      const history = async (label: string) =>
        (await events(native))
          .filter((event) => event.stream_id === request("sup_" + label))
          .map((event) => ({
            type: event.event_type.slice("support.support-request.".length),
            data: JSON.parse(event.payload) as Facts,
          }));
      const steps = async (label: string) => (await history(label)).map(({ type }) => type);
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const taken = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(taken.at(-1) ?? ""); i++)
          taken.push(await probe({ step: "recover" }));
        return taken.join(",");
      };
      const dropMarkers = async () => {
        for (const db of targets)
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      };
      // The events still quarantined: a retry keeps the ones it settled.
      const quarantined = async () => (await quarantineDetail(native)).poison.filter((row) => row.state !== "resolved");
      const syncIncumbent = () =>
        leased(otherControl, "support-shipment-source-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Shipments through every step, one before it was created, one created
        // again, and the steps this projection does not follow.
        await created("s1");
        await created("s2", { createdAt: "2026-07-01T09:30:00.25+02:00" });
        await shipped("s1", "dispatched", { dispatchedAt: day(2) });
        await shipped("s1", "delivered", { trackingIdentifier: "1Z1", deliveredAt: day(3) });
        await shipped("s1", "delivered", { trackingIdentifier: null, deliveredAt: day(4) });
        await shipped("s2", "exception-raised", { exceptionType: "lost", notes: "Not found", raisedAt: day(3) });
        await shipped("s2", "returned", { reason: null, returnedAt: day(5) });
        await shipped("s3", "dispatched", { dispatchedAt: day(2) });
        await created("s3");
        await created("s3", { orderId: "ord_other", createdAt: day(6) });
        await shipped("s3", "returned", { reason: "Refused", returnedAt: day(7) });
        await created("s4");
        await shipped("s4", "exception-raised", { exceptionType: 7, raisedAt: day(3) });
        await shipped("s4", "packed", { packedAt: day(3) });
        note("a", await probe());
        await ts();
        await parity();
        expect(await shipments(native)).toHaveLength(4);
        expect(await quarantined()).toEqual([]);
        console.info("a: shipments");

        // An intake releases the refund it was awaited for, and is recorded
        // whatever its page says. A milestone is recorded only where its page
        // names it: c is not awaited for its delivery, and d has no page.
        await authorized("b", "facility-intake", { ...seller, returnDirective: "return-to-platform" });
        await page("b", "carrier-accepted");
        await authorized("c", "carrier-accepted", { ...seller, returnDirective: "return-to-seller" });
        await opened("d");
        await intake(
          "b",
          {},
          {},
          {
            trace: {
              traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
              spanId: "00f067aa0ba902b7",
              parentSpanId: "b7ad6b7169203331",
              traceState: "vendor=1",
            },
          },
        );
        await accepted("c");
        await delivered("c");
        await accepted("d");
        await delivered("d");
        // Again under its own key, and under others, which release nothing more.
        await intake("b");
        await intake("b", {}, { idempotencyKey: " again ", receivedAt: " " + day(6) + " " });
        await appendFact(parcel("c"), "fulfillment.return-shipment.in-transit-recorded.v1", own("c"));
        // e's coverage is not reserved, so its delivery releases nothing yet.
        // f's was, and its intake completes the remedy too.
        await authorized("e", "delivered", { returnDirective: "return-to-seller" });
        await delivered("e");
        await authorized("f", "facility-intake", { returnDirective: "no-return" });
        await recorded("f", "coverage-reservation");
        await recorded("f", "refund-completion", { refundId: "rfd_1" });
        await recorded("f", "settlement-reconciliation", { refundId: "rfd_1" });
        await intake("f");
        // g has no remedy yet: the intake is kept for it, once.
        await opened("g");
        await intake("g");
        await intake("g");
        // h's effect was waived and its refund released before the milestone.
        await authorized("h", "carrier-accepted", seller);
        await caseFact("h", "remedy-effect-waived", {
          ...own("h"),
          effect: "carrier-accepted",
          waiver: { idempotencyKey: "waive", actorAccountId: "acc_op", waivedAt: day(5) },
        });
        await caseFact("h", "refund-released.v1", { ...own("h"), occurredAt: day(5) });
        await accepted("h");
        // Support decided i0's return, which changes nothing about its remedy.
        await authorized("i0", "delivered", { ...seller, returnDirective: "return-to-seller" });
        await caseFact("i0", "return-decided", {
          supportRequestId: "sup_i0",
          orderId: "ord_1",
          outcome: "none",
          refundAmount: null,
          reason: "Seen on the pictures",
          decidedAt: day(5),
          decidedByAccountId: "acc_op",
        });
        await delivered("i0");
        await drainWakes();
        note("b", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        const recordedOnce = "remedy-effect-recorded";
        const begun = ["opened", "remedy-authorized.v1"];
        expect(await steps("b")).toEqual([...begun, recordedOnce, "refund-released.v1", recordedOnce]);
        expect(await steps("c")).toEqual([...begun, recordedOnce, "refund-released.v1"]);
        expect(await steps("d")).toEqual(["opened"]);
        expect(await steps("e")).toEqual([...begun, recordedOnce]);
        expect((await steps("f")).slice(5)).toEqual([recordedOnce, "refund-released.v1", "remedy-completed.v1"]);
        expect(await steps("g")).toEqual(["opened", recordedOnce]);
        expect((await steps("h")).slice(4)).toEqual([recordedOnce]);
        expect(await steps("i0")).toEqual([...begun, "return-decided", recordedOnce, "refund-released.v1"]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toHaveLength(2);
        expect(await quarantined()).toEqual([]);
        console.info("b: effects, the refunds they release and the remedies they complete");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each records the next effect and finds the other's.
        await authorized("i", "delivered", { ...seller, returnDirective: "return-to-seller" });
        await authorized("j", "delivered", { ...seller, returnDirective: "return-to-seller" });
        await delivered("i");
        await intake("b");
        await created("s5");
        const before = await token(control);
        note("h-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-shipment-source-incumbent" });
        await delivered("j");
        await delivered("i");
        await shipped("s5", "dispatched", { dispatchedAt: day(6) });
        const handedBack = await token(control);
        note("h-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "support-shipment-source-native" });
        await ts();
        await parity();
        console.info("h: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Platform Operations as a wake context notifies as the
        // incumbent does: once for each case an effect was recorded on.
        await authorized("w1", "delivered", { ...seller, returnDirective: "return-to-seller" });
        await opened("w2");
        await delivered("w1");
        await intake("w2", {}, {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await intake("w2");
        await created("s6");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        const wake = (correlationId: string, ...types: string[]) => ({
          correlationId,
          emitted: "string",
          payload: {
            sourceContextName: "platform-operations",
            eventTypes: types.map((type) => "support.support-request." + type),
          },
        });
        expect(nativeWakes).toMatchObject([
          wake("event", recordedOnce, "refund-released.v1"),
          wake("0af7651916cd43dd8448eb211c80319c", recordedOnce),
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every fact. Each case holds what its
        // facts recorded, so neither side appends anything again.
        await dropMarkers();
        const kept = await events(native);
        note("r-steps", await recoverUntilSettled(probe));
        note("r-incumbent", await syncIncumbent());
        await parity();
        expect(await events(native)).toEqual(kept);
        expect(await generation(native)).toEqual(await generation(inc));
        note("r-generation", JSON.stringify(await generation(native)));
        note("r-current", await probe({ step: "recover" }));
        note("r-rebuild", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note(
          "r-rebuild-incumbent",
          String(
            (await leased(otherControl, "support-shipment-source-incumbent", (ctx) =>
              rebuildProjectionGroup(incumbent(inc, source).group, ctx),
            )) !== undefined,
          ),
        );
        expect(await events(native)).toEqual(kept);
        await parity();
        note("r-after", await probe());
        console.info("r: a replay and an operator's rebuild append nothing again");

        // The case's stream moves between the read and the append. That page
        // rolls back and quarantines nothing, and the same pass applies the
        // fact again by itself, at the stream's new version.
        await authorized("m", "facility-intake", { ...seller, returnDirective: "return-to-platform" });
        await intake("m");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','support','support.support-request','support.support-request.participant-attempt-recorded','{}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [request("sup_m")],
          );
        const held = await native.connect();
        let raced: Promise<string>;
        try {
          await held.query("BEGIN");
          await move(held);
          raced = probe();
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the case's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await held.query("COMMIT");
        } catch (error) {
          await held.query("ROLLBACK");
          throw error;
        } finally {
          held.release();
        }
        note("m-raced", await raced);
        expect(await quarantined()).toEqual([]);
        note("m-again", await probe());
        await move(inc);
        await ts();
        await parity();
        expect(await steps("m")).toEqual([
          ...begun,
          "participant-attempt-recorded",
          recordedOnce,
          "refund-released.v1",
        ]);
        console.info("m: a stream that moved under the command is decided again");

        // The ledger write after the append fails: the events, the head, the
        // shipment in the same page and the checkpoint roll back with it.
        await authorized("k", "delivered", { ...seller, returnDirective: "return-to-seller" });
        await created("s7");
        await delivered("k");
        const unapplied = {
          events: await events(native),
          heads: await heads(native),
          rows: await shipments(native),
          at: await checkpoint(native),
        };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW
          WHEN (NEW.stream_id='${parcel("k")}') EXECUTE FUNCTION refuse_completion()`);
        note("k-refused", await probe());
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect(await shipments(native)).toEqual(unapplied.rows);
        expect((await checkpoint(native))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused append spent positions, which the incumbent did not.
        await native.query(
          "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
        );
        note("k-again", await probe());
        await ts();
        await parity();
        console.info("k: the append commits only with its ledger row");

        // A value this port does not render or evaluate stops it and
        // quarantines nothing.
        const correct = (streamId: string, change: Facts) =>
          source.query("UPDATE event_store_events SET payload=payload||$2::text::jsonb WHERE stream_id=$1", [
            streamId,
            JSON.stringify(change),
          ]);
        await created("t1", { buyerAccountId: ["acc_b"] });
        note("t-bind", await probe());
        await correct(shipment("t1"), { buyerAccountId: "acc_b" });
        await authorized("t2", "delivered", { ...seller, returnDirective: "return-to-seller" });
        await delivered("t2", { deliveredAt: "8 July 2026" });
        note("t-time", await probe());
        await correct(parcel("t2"), { deliveredAt: day(8) });
        note("t-timed", await probe());
        await ts();
        await parity();
        await opened("t3");
        await intake("t3", { remedyId: 7 });
        note("t-remedy", await probe());
        await correct(parcel("t3"), { remedyId: "rmd_1" });
        note("t-corrected", await probe());
        expect(await quarantined()).toEqual([]);
        await ts();
        await parity();
        console.info("t: what this port does not decide stalls without a quarantine");

        // What the handlers, the command and PostgreSQL throw on, each on its
        // own stream: a shipment without its order (deferring its next fact), a
        // time PostgreSQL does not read, a case that is not there, another
        // remedy, an effect the remedy does not need, a blank key, no time, a
        // time that is none, an intake and a milestone without their parts, and
        // a stored case event no fold can read. s8 keeps moving.
        await shipped("q1", "created", { buyerAccountId: "acc_b", sellerAccountId: "acc_s", createdAt: day(1) });
        await shipped("q1", "dispatched", { dispatchedAt: day(2) });
        await created("q2", { createdAt: "yesterday-ish" });
        await intake("q3");
        await authorized("q4", "facility-intake", { ...seller, returnDirective: "return-to-platform" });
        await intake("q4", { remedyId: "rmd_2" });
        await authorized("q5", "immediate", seller);
        await intake("q5");
        for (const label of ["q6", "q7", "q8", "q11"])
          await authorized(label, "delivered", { ...seller, returnDirective: "return-to-seller" });
        await delivered("q6", { metadata: { idempotencyKey: "  " } });
        await delivered("q7", { deliveredAt: null });
        await delivered("q8", { deliveredAt: "infinity" });
        await intake("q9", { intake: null });
        await accepted("q10", { metadata: null });
        await caseFact("q11", "evidence-submitted", {});
        await delivered("q11");
        await created("s8");
        note("q", await probe());
        await ts();
        await parity();
        note(
          "q-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice("fulfillment.".length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retry = async (streamId: string) => {
          const label = streamId.slice("fulfillment.".length);
          note(label + "-retry", await probe({ retry: streamId }));
          const incumbents = await leased(otherControl, "support-shipment-source-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(streamId, ctx),
          );
          note(label + "-retry-incumbent", String(incumbents.state));
        };
        await retry(parcel("q4"));
        await opened("q3");
        await retry(parcel("q3"));
        await correct(shipment("q1"), { orderId: "ord_q1" });
        await retry(shipment("q1"));
        note("q-retry-none", await probe({ retry: parcel("none_blocked") }));
        await parity();
        expect(await steps("q3")).toEqual(["opened", recordedOnce]);
        console.info("q: throws quarantine the same streams; a retry records the effect");

        // Generated cases: every event a case's stream can hold, in any order,
        // and then a return shipment fact about it. Whatever this port applies
        // or quarantines, the incumbent does too; what it stalls on is counted
        // and taken away.
        const random = seeded(20261222);
        const facts = [
          [intake, "facility-intake"],
          [accepted, "carrier-accepted"],
          [delivered, "delivered"],
        ] as const;
        const generated = async (label: string, broken: boolean) => {
          const { next, pick } = random;
          if (next() < 0.95) await opened(label);
          const id = "sup_" + label;
          const total = 2 + Math.floor(next() * 12);
          const damaged = broken ? Math.floor(next() * total) : -1;
          const [fact, trigger] = pick(facts);
          // Most cases authorize, somewhere in their history, a remedy that
          // waits for the fact to come, so that some of them release a refund.
          const waits = next() < 0.7 ? Math.floor(next() * total) : -1;
          for (let i = 0; i < total; i++) {
            const type = i === waits ? "remedy-authorized.v1" : next() < 0.25 ? pick(caseTypes) : pick(remedyTypes);
            const payload: Facts =
              i === waits
                ? {
                    ...terms(id, {
                      ...pick([{}, seller, seller]),
                      returnDirective: pick(["no-return", "return-to-seller", "return-to-platform"]),
                      refundTrigger: trigger,
                    }),
                  }
                : drawn(random, type, id);
            await caseFact(label, type, i === damaged ? malformed(random, payload) : payload);
          }
          await page(
            label,
            waits < 0 ? pick(["carrier-accepted", "delivered"]) : trigger,
            pick(["rmd_1", "rmd_1", "rmd_1", "rmd_2"]),
          );
          const change = {
            remedyId: pick(["rmd_1", "rmd_1", "rmd_1", "rmd_2"]),
            metadata: { idempotencyKey: pick(["k1", "k2", "new", "newer"]) },
          };
          if (fact === intake) await intake(label, change, change.metadata);
          else await fact(label, change);
        };
        for (let i = 0; i < 150; i++) await generated("u" + i, false);
        note("u", await probe());
        note("u-again", await probe());
        await ts();
        await ts();
        await parity();
        // The three events a generated fact can append, by what caused them.
        const caused = async (of: RegExp) => {
          const found: Record<string, number> = {};
          for (const { stream_id: stream, event_type: type, payload } of await events(native))
            if (of.test(stream) && /"(?:sourceFactType": "fulfillment\.|causationId": "evt_)/u.test(payload)) {
              const step = type.slice("support.support-request.".length);
              found[step] = (found[step] ?? 0) + 1;
            }
          return JSON.stringify(found);
        };
        note("u-appended", await caused(/-sup_u\d/u));
        note(
          "u-blocked",
          String((await quarantineDetail(native)).blocked.filter((b) => /-u\d/u.test(String(b.stream_id))).length),
        );
        let stalled = 0;
        for (let i = 0; i < 150; i++) {
          await generated("v" + i, true);
          if ((await probe()) === "page refused") {
            stalled++;
            await source.query("DELETE FROM event_store_events WHERE stream_id=$1", [parcel("v" + i)]);
            // With what the refusal left in the ledger: the incumbent never sees the fact.
            await native.query(
              "DELETE FROM event_subscription_applications WHERE stream_id=$1 AND status='transient'",
              [parcel("v" + i)],
            );
          }
          // Side by side, so both append at the same positions: one that is
          // rolled back spends its own.
          await ts();
          for (const db of targets)
            await db.query(
              "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
            );
        }
        note("v", String(stalled));
        note("v-again", await probe());
        await ts();
        await ts();
        await parity();
        note("v-appended", await caused(/-sup_v\d/u));
        note(
          "v-blocked",
          String((await quarantineDetail(native)).blocked.filter((b) => /-v\d/u.test(String(b.stream_id))).length),
        );
        console.info("u, v: generated cases");

        // A page without the remedy's trigger decides nothing: the case is asked. p1
        // has no page, p2's has no remedy, p3's no trigger and p4's another remedy.
        // p5's case waits for something else, p6's page does, p7 has no case, p8's
        // has no remedy yet and p9's another one. A case no fold can read throws,
        // and so does a milestone without its remedy's id on a case without one.
        const waiting = async (label: string, refundTrigger = "delivered") => {
          await opened(label);
          await caseFact(label, "remedy-authorized.v1", {
            ...terms("sup_" + label, { refundTrigger, ...seller, returnDirective: "return-to-seller" }),
          });
        };
        for (const label of ["p1", "p2", "p3", "p4", "p6", "p9", "p10"]) await waiting(label);
        await waiting("p5", "carrier-accepted");
        for (const label of ["p8", "p11"]) await opened(label);
        await page("p2", null);
        for (const db of targets)
          await db.query("UPDATE support_request_pages SET remedy=NULL WHERE support_request_id='sup_p2'");
        await page("p3", null);
        await page("p4", "delivered", "rmd_2");
        await page("p6", "carrier-accepted");
        await caseFact("p10", "evidence-submitted", {});
        for (const label of ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p10"]) await delivered(label);
        await delivered("p9", { remedyId: "rmd_2" });
        await delivered("p11", { remedyId: undefined });
        note("p", await probe());
        await ts();
        await parity();
        for (const label of ["p1", "p2", "p3", "p4"])
          expect(await steps(label), label).toEqual([...begun, recordedOnce, "refund-released.v1"]);
        for (const label of ["p5", "p6", "p9"]) expect(await steps(label), label).toEqual(begun);
        expect(await steps("p7")).toEqual([]);
        expect(await steps("p8")).toEqual(["opened"]);
        note(
          "p-blocked",
          (await quarantineDetail(native)).blocked
            .map((b) => String(b.stream_id))
            .filter((id) => /-p\d/u.test(id))
            .join(","),
        );
        console.info("p: a case whose page is behind is asked itself");
      });
      console.info("receipts", JSON.stringify(receipts));
      // An applied receipt is the checkpoint and the count of facts processed.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 14 13",
        "b=applied 28 13",
        "h-incumbent=3",
        "h-native=applied 34 3",
        "w=applied 38 4",
        "r-steps=reset,completed",
        "r-incumbent=completed",
        'r-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "r-current=current",
        "r-rebuild=reset,completed",
        "r-rebuild-incumbent=false",
        "r-after=applied 38 0",
        "m-raced=applied 39 1",
        "m-again=applied 39 0",
        "k-refused=page refused",
        "k-again=applied 41 2",
        "t-bind=page refused",
        "t-time=page refused",
        "t-timed=applied 43 1",
        "t-remedy=page refused",
        "t-corrected=applied 44 1",
        "q=applied 57 13",
        'q-blocked=[["return-shipment-q10",0],["return-shipment-q11",0],["return-shipment-q3",0],["return-shipment-q4",0],["return-shipment-q5",0],["return-shipment-q6",0],["return-shipment-q7",0],["return-shipment-q8",0],["return-shipment-q9",0],["shipment-q1",1],["shipment-q2",0]]',
        "return-shipment-q4-retry=still blocked",
        "return-shipment-q4-retry-incumbent=still-blocked",
        "return-shipment-q3-retry=resolved",
        "return-shipment-q3-retry-incumbent=resolved",
        "shipment-q1-retry=resolved",
        "shipment-q1-retry-incumbent=resolved",
        "q-retry-none=already resolved",
        "u=applied 157 100",
        "u-again=applied 207 50",
        'u-appended={"remedy-effect-recorded":65,"refund-released.v1":35}',
        "u-blocked=45",
        "v=1",
        "v-again=applied 357 0",
        'v-appended={"remedy-effect-recorded":77,"refund-released.v1":39}',
        "v-blocked=39",
        "p=applied 368 11",
        "p-blocked=fulfillment.return-shipment-p10,fulfillment.return-shipment-p11",
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

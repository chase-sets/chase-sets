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
import { createPostgresNotificationOutbox, REPLAYED_AFTER_RETENTION_LAST_ERROR } from "@chase-sets/notification-outbox";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as notifications } from "../../../../index";

const name = "notification_source_facts_runner_parity";
const projection = "notifications-source-facts-outbox-projection";
// The group's members in the order it runs them, each with its own source
// schema and reader.
const members = [
  "ordering",
  "fulfillment",
  "inventory",
  "settlement",
  "marketplace",
  "customer-feedback",
  "platform-operations",
  "pricing",
] as const;
type Source = (typeof members)[number];
const keys = members.map((source) => `${projection}:${source}:v${source === "fulfillment" ? 2 : 1}`);
// The group that tells of payment disputes: one subscription, under a lease of its own.
const disputes = "notifications-payment-dispute-outbox-projection";
const sourced = [...members, "payments"] as const;
type Sourced = (typeof sourced)[number];
const field = (source: Sourced) => source.replaceAll("-", "_");
const readers = sourced.map((source) => `facts_${field(source)}_reader`);
const roles = [...readers, "facts_target_writer", "facts_lease_writer"];
const events = sourced.map((source) => `facts_${field(source)}_events`);
const schemas = [...events, "facts_native", "facts_control", "facts_incumbent", "incumbent_control"];
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.NOTIFICATION_FACTS_RUNNER_URL,
    marker = process.env.NOTIFICATION_FACTS_RUNNER_MARKER,
    binary = process.env.NOTIFICATION_FACTS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.NOTIFICATION_FACTS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/notification_source_facts_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/notification_source_facts_runner_parity$/u.test(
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
    throw new Error("invalid notification source facts runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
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

type Sources = Record<Sourced, PgTransactionalPool>;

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
          [name, "notification-source-facts-runner-parity:" + marker, roles, major],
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
  const pool = (schema: string) => schemaPool(raw, schema);
  const sources = Object.fromEntries(sourced.map((source, i) => [source, pool(events[i]!)])) as Sources;
  for (const [i, source] of sourced.entries()) {
    await sources[source].query(composeModuleSchemaSql({ schemaSql: "" }));
    // Each source's positions start in their own thousand, so a checkpoint names the source its member read.
    await sources[source].query(
      `ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH ${(i + 1) * 1000 + 1}`,
    );
    await sources[source].query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${readers[i]}`,
    );
  }
  const [native, control, inc, otherControl] = [
    pool("facts_native"),
    pool("facts_control"),
    pool("facts_incumbent"),
    pool("incumbent_control"),
  ];
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(notifications));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass upserts notifications and opened cases, and reads the cases back;
  // recovery truncates neither table. The reset clears the subscriptions'
  // ledger, checkpoints and markers.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON notification_outbox,notification_support_cases TO facts_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO facts_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO facts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO facts_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO facts_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO facts_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

// The worker builds the subscriptions and the group from Notifications' manifest.
function incumbent(target: PgTransactionalPool, sources: Sources, named = projection) {
  const services = notifications.createServices(createProjectionAwarePool(target), {});
  const runners = notifications.buildSubscriptions!(services)
    .filter((s) => s.projectionName === named)
    .map((s) => createSubscriptionRunner("notifications", target, sources[s.sourceContextName as Sourced], s));
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "notifications",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...notifications,
          eventSubscriptions: notifications.eventSubscriptions?.filter((s) => s.projectionName === named),
          projectionGroups: notifications.projectionGroups?.filter((g) => g.projectionName === named),
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === named);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(
    named === disputes ? [disputes + ":payments:v1"] : keys,
  );
  expect(group).toMatchObject({
    resetStrategy: named === disputes ? "replay-only" : "append-only-no-reset",
    projectionRevision: 1,
  });
  return group!;
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  named = projection,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "projection-group:notifications." + named, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the notification source facts lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// Every outbox column, by delivery. The outbox stamps created_at, updated_at
// and the schedule from its own clock, so those are checked for agreement.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position::text AS source_global_position,source_occurred_at::text AS source_occurred_at,projection_name,status,attempt_count,
        max_attempts,claim_owner_id,claimed_until,last_error,provider_name,provider_message_id,accepted_at,sent_at::text AS sent_at,
        CASE WHEN next_attempt_at=created_at THEN 'created'
          WHEN next_attempt_at BETWEEN created_at AND updated_at THEN 'rescheduled'
          ELSE next_attempt_at::text END AS next_attempt_at,
        (created_at<=updated_at AND created_at > now() - interval '10 minutes') AS stamped
        FROM notification_outbox ORDER BY delivery_id`,
    )
  ).rows;
}
// What the notification dispatcher finds to send, which it then marks as sent.
async function send(db: PgTransactionalPool, now: string) {
  const outbox = createPostgresNotificationOutbox({ db });
  const claimed = await outbox.claimPendingNotificationDeliveries({
    limit: 500,
    claimOwnerId: "dispatcher",
    claimTtlMs: 60_000,
    now,
  });
  for (const { deliveryId, channel, attemptCount } of claimed)
    await outbox.markNotificationDeliverySent({
      deliveryId,
      receipt: {
        channel: channel.channel,
        providerName: "stand-in",
        providerMessageId: deliveryId,
        acceptedAt: now,
        attemptCount,
      },
      now,
    });
  return claimed.map((delivery) => delivery.deliveryId).sort();
}
async function cases(db: PgQueryable) {
  return (await db.query("SELECT to_jsonb(c) AS stored FROM notification_support_cases c ORDER BY support_request_id"))
    .rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
      )
    ).rows,
  };
}

async function generation(db: PgQueryable, named = projection) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [named],
    )
  ).rows[0];
}

type ProbeInput = { group?: "disputes"; step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };
type Probe = (input?: ProbeInput) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "notification-source-facts-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const names = [...sourced.map(field), "target", "control"];
      const logins = Object.fromEntries(
        roles.map((role, i) => {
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
          return [names[i]!, u.href];
        }),
      );
      const probe: Probe = async (input = {}) => {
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
          if (result.length > 512) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ ...logins, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("notification source facts runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 256) throw new Error("invalid runner receipt");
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

const at = "2026-12-01T10:00:00.000Z";
const order = "ord_01JABCDEFGHJKMNPQRSTVWXYZ0";
const shipment = "shp_01jabcdefghjkmnpqrstvwxyz1";
const kase = "sup_01JABCDEFGHJKMNPQRSTVWXYZ2";
const queue = "/support/customer-feedback/attention";
const resolutions = [
  "full-refund",
  "partial-refund",
  "return-for-refund",
  "replacement",
  "cancel-order",
  "no-action",
  "support-reviewed",
  "swap",
];
type Fact = readonly [type: string, payload: Record<string, unknown>, stream?: string, traceId?: string];

const created = (payload: Record<string, unknown>, ...rest: [string?, string?]): Fact => [
  "ordering.order.created",
  { orderId: order, buyerAccountId: "acc_b", totalAmount: "12.50", shippingDestinationSnapshot: {}, ...payload },
  ...rest,
];
const line = (sellerAccountId: unknown, quantity: unknown, more: Record<string, unknown> = {}) => ({
  sellerAccountId,
  quantity,
  ...more,
});
const cancelled = (payload: Record<string, unknown>): Fact => [
  "ordering.order.cancelled",
  { orderId: order, buyerAccountId: "acc_b", statusBeforeCancellation: "pending-payment", ...payload },
];
const delivered = (payload: Record<string, unknown>): Fact => [
  "fulfillment.shipment.delivered",
  { shipmentId: shipment, orderId: order, buyerAccountId: "acc_b", shippingDestinationSnapshot: {}, ...payload },
];
const dispatched = (payload: Record<string, unknown>): Fact => [
  "fulfillment.shipment.dispatched",
  {
    shipmentId: shipment,
    orderId: order,
    buyerAccountId: "acc_b",
    sellerAccountId: "acc_s",
    trackingIdentifier: "1Z",
    ...payload,
  },
];
const consumed = (payload: Record<string, unknown>): Fact => ["inventory.hold.consumed", payload];
const restock = (payload: Record<string, unknown>): Fact => [
  "inventory.restock-decision.pending",
  { sellerAccountId: "acc_s", orderId: order, itemId: "inv_1", ...payload },
];
const readiness = (payload: Record<string, unknown>): Fact => [
  "settlement.payout-readiness.recorded",
  { accountId: "acc_s", previousStatus: "ready", status: "restricted", ...payload },
];
const enabled = (payload: Record<string, unknown>): Fact => [
  "marketplace.seller-listing-availability.enabled",
  { accountId: "acc_s", enabledAt: at, enabledBy: "scheduled", ...payload },
];
const attention = (payload: Record<string, unknown>): Fact => [
  "customer-feedback.case.attention-requested",
  {
    caseId: "case_1",
    attentionId: "att_1",
    reason: "low-score",
    ruleVersion: "v1",
    rating: 1,
    priority: "high",
    ownerId: "usr_1",
    dueAt: null,
    adminHref: queue + "?caseId=case_1",
    ...payload,
  },
];
const followUp = (payload: Record<string, unknown>): Fact => [
  "customer-feedback.case.follow-up-requested",
  { caseId: "case_1", consentVersion: "c1", recipientAccountId: "acc_b", ...payload },
];
const digest = (payload: Record<string, unknown>): Fact => [
  "customer-feedback.attention.digest-requested",
  {
    digestId: "dig_1",
    windowStart: at,
    windowEnd: "2026-12-02T10:00:00.000Z",
    groupKey: "g",
    recipientUserId: "usr_1",
    items: [{ caseId: "case_1" }, 1],
    capped: false,
    ...payload,
  },
];
const support = (kind: string, payload: Record<string, unknown>, id = kase): Fact => [
  "support.support-request." + kind,
  { supportRequestId: id, ...payload },
  "support.support-request-" + id,
];
const opened = (payload: Record<string, unknown>, id = kase) =>
  support(
    "opened",
    {
      orderId: order,
      buyerAccountId: "acc_b",
      sellerAccountId: "acc_s",
      flowType: "order-issue",
      sellerResponseDueAt: at,
      ...payload,
    },
    id,
  );
const resolved = (resolution: unknown, payload: Record<string, unknown> = {}, id = kase) =>
  support(
    "resolved",
    { orderId: order, buyerAccountId: "acc_b", sellerAccountId: "acc_s", resolution, ...payload },
    id,
  );
const repricing = (payload: Record<string, unknown>): Fact => [
  "pricing.repricing-activity.digest-requested",
  {
    digestId: "rep_1",
    sellerAccountId: "acc_s",
    day: "2026-12-01",
    policiesEvaluated: 1,
    listingsChanged: 2,
    floorClamped: 3,
    ceilingClamped: 4,
    maxMoveClamped: 5,
    budgetExhausted: 6,
    pausedForMissingInput: 7,
    withinTolerance: 8,
    spiralBreakerTrips: 9,
    ...payload,
  },
];

// Every branch of each mapper, over the values its members can hold.
const facts: Record<Source, readonly Fact[]> = {
  ordering: [
    created({ shippingDestinationSnapshot: { email: ' "q"\\é@x.test\n' } }, undefined, "trc é"),
    created({ orderId: "ord_seed", totalAmount: undefined, buyerAccountId: undefined }),
    created({ orderId: "ord:a&b", totalAmount: 12.5, buyerAccountId: null, reservationRequests: null }),
    created({ orderId: "ord_s", shippingDestinationSnapshot: "none", reservationRequests: "" }),
    created({
      orderId: "ord_lines",
      shippingDestinationSnapshot: { email: " " },
      reservationRequests: [
        line(" acc_s2 ", 1, { inventoryItemId: null }),
        line("acc_s1", 2, { inventoryItemId: "inv_1" }),
        line("acc_s2", 0.1, { inventoryItemId: "inv-é" }),
        line("acc_s2", 0.2, { inventoryItemId: "inv_3" }),
        line("acc_s3", 0),
        line("acc_s4", -1),
        line("acc_s5", null),
        line(" ", 1),
        line("acc_s6", undefined, { inventoryItemId: "" }),
      ],
    }),
    // A second creation of one order rewrites its messages under one delivery.
    created({ totalAmount: "13.00", shippingDestinationSnapshot: { email: "second@x.test" } }),
    ...["buyer-cancelled", "payment-deadline", "seller-cancelled", undefined].map((reason, i) =>
      cancelled({
        orderId: "ord_c" + i,
        reason,
        buyerEmail: " b@x.test ",
        reservationRequests: [
          line("acc_s1", 1, { holdId: "hld_1", inventoryItemId: "inv_1" }),
          line("acc_s2", 1, { status: "requested" }),
          line("acc_s3", 1, { status: "confirmed" }),
          line("acc_s4", 2, { status: "released", holdId: "" }),
        ],
      }),
    ),
    ...["pending-reservation", "ready-for-fulfillment", "shipped", "", null, 7].map((status, i) =>
      cancelled({ orderId: "ord_t" + i, statusBeforeCancellation: status, buyerEmail: i ? 7 : null }),
    ),
    cancelled({ buyerAccountId: " ", orderId: null }),
    ["ordering.order.paid", { orderId: order }],
  ],
  fulfillment: [
    delivered({ shippingDestinationSnapshot: { email: "b@x.test" }, trackingIdentifier: "1Z" }),
    delivered({ shipmentId: "shp_2", orderId: undefined, trackingIdentifier: null }),
    delivered({ shipmentId: "shp_3", trackingIdentifier: "", shippingDestinationSnapshot: 1 }),
    dispatched({}),
    dispatched({ trackingIdentifier: null }),
    dispatched({ trackingIdentifier: " 1Z\t" }),
    dispatched({ trackingIdentifier: "  " }),
    dispatched({ trackingIdentifier: 7 }),
    dispatched({ sellerAccountId: "" }),
    dispatched({ orderId: null }),
    dispatched({ buyerAccountId: " " }),
    ["fulfillment.shipment.dispatched", { shipmentId: shipment }],
  ],
  inventory: [
    consumed({ accountId: "acc_a", sellerAccountId: "acc_s", orderId: order, itemId: "inv_1", quantity: 3 }),
    consumed({ accountId: "acc_a", sellerAccountId: null, sourceRef: { orderId: "ord_ref" }, shipmentId: "shp_1" }),
    consumed({ accountId: "acc_a", orderId: "ord_zero", itemId: "", quantity: 0 }),
    consumed({ accountId: "acc_a", sellerAccountId: "", orderId: order }),
    consumed({ accountId: "acc_a", sourceRef: "ref" }),
    consumed({ orderId: order }),
    restock({ decisionId: "rsd_1", quantity: 2 }),
    restock({}),
    restock({ decisionId: "", quantity: null }),
    restock({ itemId: "" }),
    restock({ orderId: undefined }),
  ],
  settlement: [
    readiness({ missingRequirements: ["tax", "", null, 7, true], contactEmail: " s@x.test " }),
    readiness({ missingRequirements: [], disabledReason: " rejected ", requirementsDeadline: at }),
    readiness({ missingRequirements: null, disabledReason: "rejected", requirementsDeadline: "", contactEmail: "" }),
    readiness({}),
    readiness({ missingRequirements: [""] }),
    readiness({ missingRequirements: ["tax"], status: "ready" }),
    readiness({ missingRequirements: ["tax"], previousStatus: undefined }),
  ],
  marketplace: [
    enabled({}),
    enabled({ enabledAt: undefined }),
    enabled({ accountId: null }),
    enabled({ enabledBy: "seller" }),
    enabled({ enabledBy: undefined }),
  ],
  "customer-feedback": [
    attention({}),
    attention({ attentionId: "att_2", adminHref: queue, rating: null, priority: undefined }),
    attention({ attentionId: "att_3", adminHref: queue + "?&caseId=a:b'(é)*~!&", reason: null }),
    attention({ attentionId: "att_5", adminHref: queue + "?caseId=case_5#" }),
    attention({ attentionId: "att_4", adminHref: queue + "?", ownerId: 7, ruleVersion: 1e21 }),
    attention({ ownerId: null, adminHref: null }),
    followUp({}),
    followUp({ caseId: "case_2", recipientAccountId: " acc_b ", templateVersion: 3 }),
    followUp({ caseId: undefined, consentVersion: null, templateVersion: null }),
    followUp({ recipientAccountId: " " }),
    followUp({ recipientAccountId: undefined }),
    digest({}),
    digest({
      digestId: "dig_2",
      windowStart: "2026-12-01T00:00:00Z",
      windowEnd: "2026-12-01T23:30:00-05:00",
      capped: null,
    }),
    digest({ items: [] }),
    digest({ recipientUserId: null, items: null }),
  ],
  "platform-operations": [
    // A case nobody stored: its later facts tell no one, a resolution does.
    support("escalated", { escalatedAt: at }, "sup_unknown"),
    resolved({ resolutionType: "full-refund", evidenceBasis: { type: "operator-finding" } }, {}, "sup_unknown"),
    opened({}),
    // Its later opening replaces the stored parties.
    opened({ buyerAccountId: "acc_b2", flowType: "return-request", sellerResponseDueAt: null }),
    opened({ sellerResponseDueAt: undefined, orderId: "ord_other" }, "sup_other"),
    ...resolutions.flatMap((resolutionType, i) => [
      support("response-recorded", {
        response: null,
        offer: {
          offerId: "off_" + i,
          offeredByRole: ["buyer", "seller", "support"][i % 3],
          pendingWithRole: ["seller", "buyer", "support", "buyer"][i % 4],
          resolutionType,
          refundAmount: i % 2 ? "5.00" : null,
        },
      }),
      support("response-reminder-emitted", {
        actingRole: i % 2 ? "buyer" : "seller",
        dueAt: at + i,
        deadlineOutcome: { type: "automatic-resolution", resolutionType },
      }),
      resolved({
        resolutionType,
        refundAmount: i % 2 ? "5.00" : undefined,
        resolvedAt: at + i,
        evidenceBasis: {
          type: ["operator-finding", "party-accepted-resolution", "deterministic-policy", "other"][i % 4],
        },
      }),
    ]),
    support("response-recorded", { response: { responseId: "rsp_1", submittedByRole: "buyer" }, offer: null }),
    support("response-recorded", { response: { responseId: "rsp_2", submittedByRole: "seller" } }),
    support("response-recorded", { response: { responseId: "rsp_3", submittedByRole: "support" }, offer: "" }),
    support("offer-declined", { offer: { offerId: "off_1", offeredByRole: "buyer", resolutionType: "replacement" } }),
    support("offer-declined", { offer: { offerId: "off_2", offeredByRole: "seller" } }),
    support("offer-declined", { offer: { offeredByRole: "support" } }),
    support("escalated", { escalatedAt: at }),
    support("cancelled", { cancelledAt: null }),
    support("response-reminder-emitted", { actingRole: "seller", dueAt: null, remindedAt: at }),
    support("response-reminder-emitted", {
      actingRole: "buyer",
      dueAt: at,
      deadlineOutcome: { type: "support-review" },
    }),
    support("response-reminder-emitted", { actingRole: "support", dueAt: at }),
    support("return-delivered", { deliveredAt: at, returnRefundReleaseDueAt: "2026-12-04T00:00:00.000Z" }),
    support("return-delivered", { deliveredAt: at + "2" }),
    support("return-condition-disputed", { disputedAt: at }),
    ...["full", "part", "none", "half"].map((outcome, i) =>
      support("return-decided", {
        orderId: "ord_1",
        outcome,
        refundAmount: outcome === "part" ? "4.00" : null,
        reason: "Seen on the pictures",
        decidedAt: at + i,
        decidedByAccountId: "acc_op",
      }),
    ),
    support("return-decided", { outcome: "none", decidedAt: at }, "sup_other"),
    support("return-refund-released", { releasedAt: at }),
    support("evidence-submitted", { submittedAt: at }),
    support("escalated", { escalatedAt: at }, "sup_other"),
    // Neither carries an id a stored case has.
    ["support.support-request.escalated", { supportRequestId: null }],
    ["support.support-request.escalated", { supportRequestId: 7 }],
  ],
  pricing: [
    repricing({}),
    repricing({ digestId: "rep_2", floorClamped: undefined, budgetExhausted: null, day: "" }),
    repricing({ digestId: undefined, sellerAccountId: undefined, withinTolerance: 0.1 }),
  ],
};

// Values the native runner does not evaluate, in the group's order. The
// incumbent renders each.
const unread: readonly (readonly [label: string, source: Source, fact: Fact])[] = [
  ["total", "ordering", created({ orderId: "ord_u1", totalAmount: ["1.00"] })],
  ["quantity", "ordering", created({ orderId: "ord_u2", reservationRequests: [line("acc_s", "2")] })],
  ["tracking", "fulfillment", delivered({ orderId: "ord_u3", trackingIdentifier: { carrier: "usps" } })],
  ["sale", "inventory", consumed({ accountId: ["acc_s"], orderId: "ord_u4" })],
  ["requirement", "settlement", readiness({ missingRequirements: [["tax", "id"]] })],
  ["restored", "marketplace", enabled({ enabledAt: [at] })],
  ["encoded", "customer-feedback", attention({ attentionId: "att_u1", adminHref: queue + "?caseId=a%3Ab" })],
  ["items", "customer-feedback", digest({ digestId: "dig_u1", items: {} })],
  ["window", "customer-feedback", digest({ digestId: "dig_u2", windowStart: "Dec 1, 2026 10:00 UTC" })],
  ["day", "customer-feedback", digest({ digestId: "dig_u3", windowEnd: "2026-12-02" })],
  ["flow", "platform-operations", opened({ flowType: ["order-issue"] }, "sup_u1")],
  ["counts", "pricing", repricing({ digestId: "rep_u1", floorClamped: [3] })],
];

// Facts whose handler throws, from the group's last member that has one to its
// first, since a blocked member halts those after it.
const thrown: readonly (readonly [source: Source, facts: readonly Fact[]])[] = [
  [
    "platform-operations",
    [
      support("response-recorded", { response: null }),
      support("escalated", { escalatedAt: at + "3" }),
      opened({}, "sup/1"),
      // The case table refuses a case without its buyer.
      opened({ buyerAccountId: null }, "sup_t3"),
      resolved(null, {}, "sup_t1"),
      resolved({ resolutionType: "replacement" }, {}, "sup_t2"),
      support("offer-declined", {}, "sup_other"),
    ],
  ],
  [
    "customer-feedback",
    [
      attention({ adminHref: undefined }),
      attention({ adminHref: queue + "?caseId=a&caseId=b" }),
      attention({ adminHref: queue + "/case_1" }),
      attention({ adminHref: queue + "#" }),
      attention({ adminHref: queue + "?caseId=a##" }),
      // The admin host serves the page under its section.
      attention({ adminHref: "/customer-feedback/attention" }),
      attention({ adminHref: "https://admin.example.test" + queue }),
      followUp({ recipientAccountId: 7 }),
      digest({ items: null }),
      digest({ windowStart: "" }),
      digest({ windowEnd: undefined }),
    ],
  ],
  [
    "settlement",
    [
      readiness({ missingRequirements: "tax" }),
      readiness({ missingRequirements: ["tax"], disabledReason: 7 }),
      readiness({ missingRequirements: ["tax"], contactEmail: 7 }),
      // The list is read before the status decides that nobody is told.
      readiness({ missingRequirements: {}, status: "ready" }),
    ],
  ],
  [
    "inventory",
    [
      consumed({ accountId: "acc_s", orderId: "a/b" }),
      consumed({ accountId: "acc_s", orderId: order, itemId: "a b" }),
      restock({ itemId: { id: "inv_1" } }),
    ],
  ],
  [
    "fulfillment",
    [
      delivered({ shippingDestinationSnapshot: null }),
      delivered({ shipmentId: undefined }),
      delivered({ shippingDestinationSnapshot: { email: 7 } }),
      dispatched({ shipmentId: ".." }),
    ],
  ],
  [
    "ordering",
    [
      created({ shippingDestinationSnapshot: undefined }),
      created({ orderId: "x".repeat(257) }),
      created({ reservationRequests: {} }),
      created({ reservationRequests: [null] }),
      created({ reservationRequests: [{}] }),
      created({ reservationRequests: [line("acc_s", 1, { inventoryItemId: ["inv_1"] })] }),
      cancelled({ reservationRequests: "x" }),
      cancelled({ orderId: null }),
    ],
  ],
];

const config = configuration();
it.skipIf(!config)(
  "replays eight contexts' stored facts natively into the notification outbox with the incumbent's messages, stored cases, checkpoints, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing notification source facts fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { sources, native, control, inc, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const context = {
        tenantId: "tnt_facts_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stores = Object.fromEntries(
        sourced.map((source) => [source, createPostgresEventStore({ pool: sources[source] })]),
      ) as Record<Sourced, ReturnType<typeof createPostgresEventStore>>;
      let streams = 0;
      // Appends a fact, to its own stream unless it names one.
      async function append(source: Sourced, [eventType, payload, streamId, traceId]: Fact) {
        const [fact] = await stores[source].appendToStream({
          streamId: streamId ?? `${source}.notified-${++streams}`,
          expectedVersion: "any",
          context: (traceId === undefined ? context : { ...context, trace: { traceId } }) as EventStoreContext,
          events: [{ eventType, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const ts = (db = inc, c = otherControl, owner = "facts-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "facts-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        const [n, i] = [await rows(native), await rows(inc)];
        expect(n.every((r) => r.stamped)).toBe(true);
        expect(n).toEqual(i);
        expect(await cases(native)).toEqual(await cases(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "facts-incumbent", (ctx) => syncProjectionGroup(incumbent(inc, sources), ctx)).catch(
          (error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          },
        );
        return settled;
      };

      await withProbe(config, passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        for (const source of members) for (const fact of facts[source]) await append(source, fact);
        note("a", await probe());
        await ts();
        await parity();
        const deliveries = new Map<string, number>();
        for (const row of await rows(native)) {
          const type = `${String(row.message_type)}:${String(row.channel)}`;
          deliveries.set(type, (deliveries.get(type) ?? 0) + 1);
        }
        for (const [type, count] of [...deliveries].sort()) note("a-" + type, String(count));
        note("a-cases", String((await cases(native)).length));
        console.info("a: every branch of the eight subscriptions' mappers");

        // Hand every leased checkpoint to the incumbent on the native target and back.
        await append("ordering", created({ orderId: "ord_b1" }));
        await append("pricing", repricing({ digestId: "rep_b1" }));
        note("b-incumbent", String((await ts(native, control)).processed));
        // Each side stamps the checkpoints of the members it had facts for.
        const owned = async (by: string) =>
          (await checkpoints(native)).filter((c) => c.owner === by).map((c) => String(c.checkpoint_key).split(":")[1]);
        note("b-incumbent-owns", (await owned("facts-incumbent")).join());
        await append("fulfillment", dispatched({}));
        await append("platform-operations", support("escalated", { escalatedAt: at + "1" }));
        note("b-native", await probe());
        note("b-native-owns", (await owned("facts-native")).join());
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step replay
        // all eight subscriptions over the kept rows and settle revision 1, as
        // the incumbent's own sync does. A delivery already sent keeps its
        // message and schedule, another writer's row survives, a pending
        // delivery another writer altered is rewritten, and a lost case returns.
        const delivery = (key: string, channel: string, index: number) =>
          `notification-delivery:v1:${encodeURIComponent(key)}:${channel}:${index}`;
        const sent = delivery("notifications:ordering:order_created:" + order, "email", 1);
        const altered = [
          delivery("notifications:pricing:repricing-digest:rep_1", "web", 1),
          delivery("notifications:ordering:order_created:ord_b1", "web", 1),
        ];
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[4]]);
          const marked = await db.query(
            `UPDATE notification_outbox SET status='sent',attempt_count=1,message_json='{"sent":true}',channel_json='{"sent":true}',
              next_attempt_at='2026-12-09T00:00:00Z',sent_at='2026-12-09T00:00:00Z' WHERE delivery_id=$1 RETURNING delivery_id`,
            [sent],
          );
          expect(marked.rows).toHaveLength(1);
          await db.query(
            `INSERT INTO notification_outbox (delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
              source_global_position,source_occurred_at,projection_name,status,attempt_count,max_attempts,next_attempt_at,created_at,updated_at)
              VALUES ('stray','stray','web','other','operational','c','{}','{}','evt_s',1,'2026-12-01T00:00:00Z','other-projection','pending',0,5,now(),now(),now())`,
          );
        }
        const kept = await rows(native);
        const keptCases = await cases(native);
        const restored = kept.map((r) =>
          altered.includes(String(r.delivery_id)) ? { ...r, next_attempt_at: "rescheduled" } : r,
        );
        const alter = async (targets: readonly PgQueryable[]) => {
          for (const db of targets) {
            await db.query(
              `UPDATE notification_outbox SET message_json='{"altered":true}',channel_json='{}',correlation_id='altered',max_attempts=3,
                next_attempt_at='2027-06-01T00:00:00Z' WHERE delivery_id=ANY($1::text[])`,
              [altered],
            );
            await db.query("DELETE FROM notification_support_cases WHERE support_request_id=$1", [kase]);
          }
          expect((await rows(native)).filter((r) => r.correlation_id === "altered")).toHaveLength(2);
        };
        await alter([native, inc]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await rows(native)).toEqual(restored);
        expect(await cases(native)).toEqual(keptCases);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker replays the whole group over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        await alter([native, inc]);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "facts-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await rows(native)).toEqual(restored);
        note("g-after", await probe());
        console.info("g: an operator rebuild replays every subscription");

        // Whatever was sent stays sent when its fact comes again, whichever runtime queued it and whichever meets it then.
        const targets = [native, inc] as const;
        const sendAll = async () => {
          const now = new Date(Date.now() + 1000).toISOString();
          const [fromNative, fromIncumbent] = [await send(native, now), await send(inc, now)];
          expect(fromNative).toEqual(fromIncumbent);
          return fromNative;
        };
        note("t-first", String((await sendAll()).length));
        // The deliveries of an order's two notices, in the app and by email.
        const noticesOf = async (id: string) =>
          (
            await native.query<{ delivery_id: string }>(
              "SELECT delivery_id FROM notification_outbox WHERE idempotency_key=$1",
              ["notifications:ordering:order_created:" + id],
            )
          ).rows
            .map((row) => row.delivery_id)
            .sort();
        const byNative = async () => void (await probe());
        const byIncumbent = async () => void (await ts(native, control));
        const positions: number[] = [];
        for (const [id, first, second] of [
          ["ord_told_by_incumbent", byIncumbent, byNative],
          ["ord_told_by_native", byNative, byIncumbent],
        ] as const) {
          const position = await append(
            "ordering",
            created({ orderId: id, shippingDestinationSnapshot: { email: "b@x.test" } }),
          );
          positions.push(position);
          await first();
          await ts();
          const notices = await noticesOf(id);
          expect(notices).toHaveLength(2);
          expect(await sendAll(), id).toEqual(notices);
          const before = await rows(native);
          // As if the pass that applied it had not been recorded.
          for (const db of targets) {
            const taken = await db.query(
              "DELETE FROM event_subscription_applications WHERE projection_key=$1 AND global_position=$2 RETURNING event_id",
              [keys[0], position],
            );
            expect(taken.rows).toHaveLength(1);
            for (const [table, column] of [
              ["event_subscription_checkpoints", "checkpoint_key"],
              ["event_projection_recovery_markers", "projection_key"],
            ])
              await db.query(`UPDATE ${table} SET last_global_position=$2 WHERE ${column}=$1`, [keys[0], position - 1]);
          }
          await second();
          await ts();
          expect((await ledger(native)).filter((l) => l.global_position === String(position))).toHaveLength(1);
          expect(await sendAll(), id).toEqual([]);
          expect(await rows(native)).toEqual(before);
          await parity();
        }
        // A rebuild finds the row of everything sent in the last 30 days. Older rows are swept, so it queues those
        // notices once more, and the dispatcher ends them without sending.
        await sources.ordering.query(
          "UPDATE event_store_events SET occurred_at=occurred_at-interval '31 days' WHERE global_position=$1",
          [positions[0]],
        );
        const old = await noticesOf("ord_told_by_incumbent");
        for (const db of targets)
          await db.query("DELETE FROM notification_outbox WHERE delivery_id=ANY($1::text[])", [old]);
        const others = await rows(native);
        note("t-rebuild", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "facts-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await sendAll()).toEqual([]);
        await parity();
        const isOld = (row: Record<string, unknown>) => old.includes(String(row.delivery_id));
        const rebuilt = await rows(native);
        expect(rebuilt.filter((row) => !isOld(row))).toEqual(others);
        expect(rebuilt.filter(isOld)).toMatchObject(
          old.map((delivery_id) => ({
            delivery_id,
            status: "failed",
            attempt_count: 0,
            sent_at: null,
            last_error: REPLAYED_AFTER_RETENTION_LAST_ERROR,
          })),
        );
        console.info("t: what was sent is not sent again");

        // Values the native runner does not evaluate stall their member
        // without writing, and the incumbent applies each on handback.
        for (const [label, source, fact] of unread) {
          const key = keys[members.indexOf(source)];
          const before = { rows: await rows(native), cases: await cases(native), quarantine: await quarantine(native) };
          const stalledAt = await append(source, fact);
          note("s-" + label, await probe());
          expect((await checkpoints(native)).find((c) => c.checkpoint_key === key)?.pos).toBe(String(stalledAt - 1));
          expect((await ledger(native)).filter((l) => l.status === "transient")).toMatchObject([
            { projection_key: key, global_position: String(stalledAt) },
          ]);
          expect({
            rows: await rows(native),
            cases: await cases(native),
            quarantine: await quarantine(native),
          }).toEqual(before);
          note("s-" + label + "-incumbent", String((await ts(native, control)).processed));
          expect(await rows(native), label).not.toEqual(before.rows);
          expect((await probe()).startsWith("applied ")).toBe(true);
          await ts();
          await parity();
        }
        console.info("s: each value the native runner does not evaluate stalls it and hands back");

        // Facts whose handler throws quarantine their streams while others
        // keep moving, and halt the members after their own.
        for (const [source, bad] of thrown) {
          for (const fact of bad) await append(source, fact);
          const last = facts[source].at(0)!;
          await append(source, last);
          note("d-" + source, await probe());
          await ts();
          await parity();
          const blocked = (await quarantine(native)).blocked.filter(
            (b) => b.projection_key === keys[members.indexOf(source)],
          );
          note("d-" + source + "-blocked", blocked.map((b) => b.deferred_event_count).join());
        }
        console.info("d: throws quarantine the same streams of each member");

        // An operator's retry on each side re-applies the first fact: one
        // still throws, and one whose stored case has since gone tells nobody
        // and its deferred fact applies.
        const supportKey = keys[members.indexOf("platform-operations")]!;
        const retry = async (stream: string) =>
          (
            await leased(otherControl, "facts-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === supportKey)!
                .retryBlockedStream(stream, ctx),
            )
          ).state;
        for (const db of [native, inc])
          await db.query("DELETE FROM notification_support_cases WHERE support_request_id=$1", [kase]);
        for (const id of ["sup_other", kase]) {
          const stream = "support.support-request-" + id;
          note("r-" + id, await probe({ retry: stream, checkpoint: supportKey }));
          note("r-incumbent-" + id, await retry(stream));
        }
        note("r-foreign", await probe({ retry: "support.support-request-sup_other", checkpoint: "other:ordering:v1" }));
        await parity();
        console.info("r: retries match");

        // Payments' reports of a dispute, told to the seller of each of its orders by a group of their own.
        const group = "disputes" as const;
        const tsDisputes = <T>(
          work: (group: ReturnType<typeof incumbent>, context: ProjectionRunContext) => Promise<T>,
          db = inc,
          c = otherControl,
        ) => leased(c, "facts-incumbent", (ctx) => work(incumbent(db, sources, disputes), ctx), disputes);
        const applied = (db = inc, c = otherControl) =>
          tsDisputes(
            async (g, ctx) =>
              (await g.subscriptionRunners[0]!.runOnce({ ...ctx, settleIdleCheckpoints: true })).processed,
            db,
            c,
          );
        await tsDisputes((g, ctx) => rebuildProjectionGroup(g, ctx));
        await tsDisputes((g, ctx) => rebuildProjectionGroup(g, ctx), native, control);
        const disputed = (id: string, message: string | null, payload: Record<string, unknown> = {}, trace?: string) =>
          append("payments", [
            "payments.payment-disputed",
            {
              paymentId: "pay_" + id,
              providerDisputeId: "dp_" + id,
              disputeMessage: message,
              sellerPayouts: [{ orderId: "ord_" + id, sellerAccountId: "acc_s" }],
              ...payload,
            },
            "payments.payment-pay_" + id,
            trace,
          ]);
        const both = async (label: string) => {
          note(label, await probe({ group }));
          note(label + "-incumbent", String(await applied()));
          await parity();
        };
        const told = async (label: string) => {
          const { rows: all } = await native.query<{ key: string }>(
            `SELECT replace(idempotency_key,'notifications:payments:dispute_','') AS key FROM notification_outbox
              WHERE projection_name=$1 ORDER BY source_global_position,delivery_id`,
            [disputes],
          );
          note(label, all.map(({ key }) => key).join(" "));
        };
        await disputed("asked", "warning_needs_response", { fundsWithdrawn: false }, "trc é");
        await disputed("asked", "warning_closed", { disputeLifecycleState: "won" });
        await disputed("open", "needs_response", {
          sellerPayouts: [
            { orderId: order, sellerAccountId: "acc_s1" },
            { orderId: "ord:a&b", sellerAccountId: "acc_é" },
            { orderId: "ord_unsold" },
          ],
        });
        await disputed("open", "under_review", { sellerPayouts: [{ orderId: order, sellerAccountId: "acc_s1" }] });
        await disputed("won", "under_review", { disputeLifecycleState: "won" });
        await disputed("lost", null, { disputeLifecycleState: "lost", providerDisputeId: null });
        // News that comes after later news of the same dispute and order is told to nobody; other orders still hear it.
        await disputed("won", "needs_response", {
          sellerPayouts: [
            { orderId: "ord_won", sellerAccountId: "acc_s" },
            { orderId: "ord_other", sellerAccountId: "acc_s" },
          ],
        });
        await disputed("lost", "warning_under_review", { providerDisputeId: null });
        await disputed("nobody", "needs_response", { sellerPayouts: null });
        await disputed("nobody", "needs_response", { sellerPayouts: undefined });
        await append("payments", ["payments.payment-captured", { paymentId: "pay_won" }, "payments.payment-pay_won"]);
        await both("p");
        await told("p-told");

        await disputed("handed", "needs_response");
        note("p-handed-before", String(await applied(native, control)));
        await disputed("handed", "won");
        await both("p-handed");

        // A replay keeps what was sent, and tells again only what no later news has overtaken.
        for (const db of [native, inc]) {
          await db.query(
            "UPDATE notification_outbox SET status='sent',attempt_count=1,sent_at='2026-12-09T00:00:00Z' WHERE idempotency_key LIKE '%:dp_handed:%'",
          );
          await db.query("DELETE FROM notification_outbox WHERE idempotency_key LIKE '%dispute_inquiry:dp_asked:%'");
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [
            disputes + ":payments:v1",
          ]);
        }
        const steps: string[] = [];
        while (steps.length < 6 && !["completed", "current"].includes(steps.at(-1) ?? ""))
          steps.push(await probe({ group, step: "recover" }));
        note("p-recovered", steps.join());
        await tsDisputes((g, ctx) => syncProjectionGroup(g, ctx));
        await parity();
        await told("p-recovered-told");
        note("p-rebuild", await probe({ group, step: "rebuild" }));
        note("p-rebuilt", await probe({ group, step: "recover" }));
        await tsDisputes((g, ctx) => rebuildProjectionGroup(g, ctx));
        await parity();
        expect(await generation(native, disputes)).toEqual(await generation(inc, disputes));

        // An order that no page can link to holds its dispute's reports back, after the orders before it.
        await disputed("refused", "needs_response", {
          sellerPayouts: [
            { orderId: "ord_1", sellerAccountId: "acc_s" },
            { orderId: "a/b", sellerAccountId: "acc_s" },
          ],
        });
        await disputed("refused", "won");
        await disputed("other", "lost");
        await both("p-refused");
        const refused = "payments.payment-pay_refused";
        note("p-retry", await probe({ group, retry: refused }));
        note(
          "p-retry-incumbent",
          (await tsDisputes((g, ctx) => g.subscriptionRunners[0]!.retryBlockedStream(refused, ctx))).state,
        );
        await parity();

        // A seller that is no text is one the native runner does not tell of, and the incumbent does.
        await disputed("stalled", "needs_response", {
          sellerPayouts: [{ orderId: "ord_1", sellerAccountId: ["acc_s"] }],
        });
        note("p-stalled", await probe({ group }));
        note("p-stalled-incumbent", String(await applied(native, control)));
        await both("p-after");
        console.info("p: payment disputes told to their sellers");

        // A lost marker with blocked streams in the history: neither side
        // completes its rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        note("h-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        console.info("h: a replay with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, in the group's
      // order. A refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0",
        "a=applied 1018:17:0 2012:12:0 3011:11:0 4007:7:0 5005:5:0 6015:15:0 7053:52:0 8003:3:0",
        "a-customer-feedback.case.attention-digest:web=2",
        "a-customer-feedback.case.attention-requested:web=5",
        "a-customer-feedback.case.follow-up-requested:web=3",
        "a-fulfillment.shipment.delivered:email=1",
        "a-fulfillment.shipment.delivered:web=3",
        "a-fulfillment.shipment.dispatched:web=4",
        "a-inventory.restock-decision-pending:web=3",
        "a-inventory.sale-recorded:web=3",
        "a-inventory.stock-committed:web=3",
        "a-inventory.stock-returned:web=12",
        "a-marketplace.seller-listing-availability.enabled:web=3",
        "a-ordering.order.cancelled:email=3",
        "a-ordering.order.cancelled:web=8",
        "a-ordering.order.created:email=1",
        "a-ordering.order.created:web=5",
        "a-pricing.repricing-activity.digest-requested:web=3",
        "a-settlement.payout-readiness.regressed:email=1",
        "a-settlement.payout-readiness.regressed:web=3",
        "a-support.support-request.cancelled:web=2",
        "a-support.support-request.escalated:web=4",
        "a-support.support-request.offer-declined:web=2",
        "a-support.support-request.opened:web=5",
        "a-support.support-request.resolved:web=18",
        "a-support.support-request.response-recorded:web=8",
        "a-support.support-request.response-reminder-emitted:web=10",
        "a-support.support-request.return-condition-disputed:web=1",
        "a-support.support-request.return-decided:web=7",
        "a-support.support-request.return-delivered:web=2",
        "a-support.support-request.return-refund-released:web=1",
        "a-cases=2",
        "b-incumbent=2",
        "b-incumbent-owns=ordering,pricing",
        "b-native=applied 1019:0:0 2013:1:0 3011:0:0 4007:0:0 5005:0:0 6015:0:0 7054:1:0 8004:0:0",
        "b-native-owns=customer-feedback,fulfillment,inventory,marketplace,platform-operations,settlement",
        "f-steps=reset,completed 1019:18:0 2013:13:0 3011:11:0 4007:7:0 5005:5:0 6015:15:0 7054:53:0 8004:4:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 1019:0:0 2013:0:0 3011:0:0 4007:0:0 5005:0:0 6015:0:0 7054:0:0 8004:0:0",
        "g-steps=reset,completed 1019:18:0 2013:13:0 3011:11:0 4007:7:0 5005:5:0 6015:15:0 7054:53:0 8004:4:0",
        "g-after=applied 1019:0:0 2013:0:0 3011:0:0 4007:0:0 5005:0:0 6015:0:0 7054:0:0 8004:0:0",
        "t-first=130",
        "t-rebuild=reset,completed 1021:20:0 2013:13:0 3011:11:0 4007:7:0 5005:5:0 6015:15:0 7054:53:0 8004:4:0",
        "s-total=page refused",
        "s-total-incumbent=1",
        "s-quantity=page refused",
        "s-quantity-incumbent=1",
        "s-tracking=page refused",
        "s-tracking-incumbent=1",
        "s-sale=page refused",
        "s-sale-incumbent=1",
        "s-requirement=page refused",
        "s-requirement-incumbent=1",
        "s-restored=page refused",
        "s-restored-incumbent=1",
        "s-encoded=page refused",
        "s-encoded-incumbent=1",
        "s-items=page refused",
        "s-items-incumbent=1",
        "s-window=page refused",
        "s-window-incumbent=1",
        "s-day=page refused",
        "s-day-incumbent=1",
        "s-flow=page refused",
        "s-flow-incumbent=1",
        "s-counts=page refused",
        "s-counts-incumbent=1",
        "d-platform-operations=applied 1023:0:0 2014:0:0 3012:0:0 4008:0:0 5006:0:0 6019:0:0 7063:8:6",
        "d-platform-operations-blocked=1,0,0,0,0,0",
        "d-customer-feedback=applied 1023:0:0 2014:0:0 3012:0:0 4008:0:0 5006:0:0 6031:12:11",
        "d-customer-feedback-blocked=0,0,0,0,0,0,0,0,0,0,0",
        "d-settlement=applied 1023:0:0 2014:0:0 3012:0:0 4013:5:4",
        "d-settlement-blocked=0,0,0,0",
        "d-inventory=applied 1023:0:0 2014:0:0 3016:4:3",
        "d-inventory-blocked=0,0,0",
        "d-fulfillment=applied 1023:0:0 2019:5:4",
        "d-fulfillment-blocked=0,0,0,0",
        "d-ordering=applied 1032:9:8",
        "d-ordering-blocked=0,0,0,0,0,0,0,0",
        "r-sup_other=still blocked",
        "r-incumbent-sup_other=still-blocked",
        "r-sup_01JABCDEFGHJKMNPQRSTVWXYZ2=resolved",
        "r-incumbent-sup_01JABCDEFGHJKMNPQRSTVWXYZ2=resolved",
        "r-foreign=retry refused",
        "p=applied",
        "p-incumbent=10",
        "p-told=inquiry:dp_asked:ord_asked inquiryClosed:dp_asked:ord_asked opened:dp_open:ord:a&b opened:dp_open:ord_unsold opened:dp_open:ord_01JABCDEFGHJKMNPQRSTVWXYZ0 won:dp_won:ord_won lost:pay_lost-dispute:ord_lost opened:dp_won:ord_other",
        "p-handed-before=1",
        "p-handed=applied",
        "p-handed-incumbent=2",
        "p-recovered=reset,completed",
        "p-recovered-told=inquiryClosed:dp_asked:ord_asked opened:dp_open:ord:a&b opened:dp_open:ord_unsold opened:dp_open:ord_01JABCDEFGHJKMNPQRSTVWXYZ0 won:dp_won:ord_won lost:pay_lost-dispute:ord_lost opened:dp_won:ord_other opened:dp_handed:ord_handed won:dp_handed:ord_handed",
        "p-rebuild=reset",
        "p-rebuilt=completed",
        "p-refused=applied",
        "p-refused-incumbent=3",
        "p-retry=still blocked",
        "p-retry-incumbent=still-blocked",
        "p-stalled=page refused",
        "p-stalled-incumbent=1",
        "p-after=applied",
        "p-after-incumbent=1",
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'notifications.notifications-source-facts-outbox-projection' cannot complete rebuild with blocked streams.",
        'h-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

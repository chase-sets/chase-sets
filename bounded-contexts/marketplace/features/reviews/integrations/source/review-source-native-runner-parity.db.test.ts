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
import { module as marketplace } from "../../../../index";

const name = "review_source_runner_parity";
// Each group's single subscription: its source, version and manifest event order.
const groups = {
  orders: {
    projection: "marketplace-review-order-source-projection",
    subscription: "marketplace.review-order-source-projection",
    source: "ordering",
    version: 1,
    eventTypes: [
      "ordering.order.created",
      "ordering.order.pending-payment-recorded",
      "ordering.order.cancelled",
      "ordering.order.ready-for-fulfillment-recorded",
    ],
  },
  shipments: {
    projection: "marketplace-review-shipment-source-projection",
    subscription: "marketplace.review-shipment-source-projection",
    source: "fulfillment",
    version: 1,
    eventTypes: [
      "fulfillment.shipment.created",
      "fulfillment.shipment.dispatched",
      "fulfillment.shipment.delivered",
      "fulfillment.shipment.returned",
      "fulfillment.shipment.exception-raised",
    ],
  },
  support: {
    projection: "marketplace-review-support-source-projection",
    subscription: "marketplace.review-support-source-projection",
    source: "platform-operations",
    version: 2,
    eventTypes: [
      "support.support-request.opened",
      "support.support-request.resolved",
      "support.support-request.cancelled",
      "support.support-request.remedy-authorized.v1",
    ],
  },
} as const;
type Group = keyof typeof groups;
const keyOf = (g: Group) => `${groups[g].projection}:${groups[g].source}:v${groups[g].version}`;
const leaseOf = (g: Group) => "projection-group:marketplace." + groups[g].projection;
const tables = [
  "marketplace_review_order_sources",
  "marketplace_review_shipment_sources",
  "marketplace_review_support_request_sources",
  "marketplace_review_remedy_sources",
  "marketplace_review_eligibility_pages",
];
const roles = ["review_source_reader", "review_source_target_writer", "review_source_lease_writer"] as const;
const schemas = [
  "review_source_events",
  "review_source_native",
  "review_source_control",
  "review_source_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_REVIEW_SOURCE_RUNNER_URL,
    marker = process.env.MARKETPLACE_REVIEW_SOURCE_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_REVIEW_SOURCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_REVIEW_SOURCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/review_source_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/review_source_runner_parity$/u.test(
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
    throw new Error("invalid review source runner fixture");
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
          [name, "review-source-runner-parity:" + marker, roles, major],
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
  // Marketplace's full schema: the review sources, eligibility pages and
  // notification outbox are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplace));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO review_source_reader",
  );
  // A pass upserts the sources, rewrites or deletes eligibility pages, reads
  // the account names and enqueues opportunity notifications. The order
  // source and eligibility page triggers mark the order's opportunity work
  // in the same statement, with the writer's privileges; replay-only
  // recovery truncates nothing. The reset clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${tables.slice(0, 4).join(",")} TO review_source_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON marketplace_review_eligibility_pages TO review_source_target_writer;
        GRANT SELECT ON marketplace_review_account_sources TO review_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_review_opportunity_work TO review_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON notification_outbox TO review_source_target_writer;
        GRANT USAGE ON SEQUENCE notification_outbox_outbox_id_seq TO review_source_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO review_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO review_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO review_source_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO review_source_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}
// The worker builds each Marketplace review-source subscription from its
// manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role. All three sources share it.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, g: Group) {
  const { projection, subscription: subscriptionName, source: sourceContextName, version, eventTypes } = groups[g];
  const services = marketplace.createServices(createProjectionAwarePool(target), {});
  const matches = marketplace.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
    handlerKind: "projection",
    sourceContextName,
    subscriptionVersion: version,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("marketplace", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: keyOf(g), errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const declared = marketplace.buildProjectionGroups().filter((d) => d.projectionName === projection);
  expect(declared).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplace,
          eventSubscriptions: marketplace.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => declared,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  g: Group,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: leaseOf(g), ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the review source lease");
  return result.result;
}
async function token(db: PgQueryable, g: Group) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseOf(g)],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, g: Group) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=$4`,
    [keyOf(g), groups[g].projection, groups[g].source, groups[g].version],
  );
  return rows[0];
}
// Every column of every table the groups write, times as the server renders
// them, and each notification and opportunity work row without its row id or
// the wall-clock times the outbox and trigger stamp.
async function rows(db: PgQueryable) {
  const all: Record<string, unknown[]> = {};
  for (const table of tables)
    all[table] = (
      await db.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`)
    ).rows.map((r) => r.row);
  all.notification_outbox = (
    await db.query<{ row: string }>(
      "SELECT (to_jsonb(t) - 'outbox_id' - 'created_at' - 'updated_at' - 'next_attempt_at')::text AS row FROM notification_outbox t ORDER BY 1",
    )
  ).rows.map((r) => r.row);
  all.marketplace_review_opportunity_work = (
    await db.query<{ row: string }>(
      "SELECT (to_jsonb(t) - 'updated_at')::text AS row FROM marketplace_review_opportunity_work t ORDER BY 1",
    )
  ).rows.map((r) => r.row);
  return all;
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
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
      )
    ).rows,
  };
}

async function generation(db: PgQueryable, g: Group) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [groups[g].projection],
    )
  ).rows[0];
}

type ProbeInput = { group: Group; step?: "recover" | "rebuild"; retry?: string };
/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "review-source-runner-"));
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
        if (!(await done)) throw new Error("review source runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "orders" })).toBe("pass refused");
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
  "replays Ordering, Fulfillment and Support facts into review eligibility natively with the incumbent's sources, pages, notifications, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing review source fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_review_source_fixture",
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
      // Times relative to the stored recording time, which order creation uses.
      const at = (days: number, hours = 0) =>
        new Date(Date.now() + days * 86_400_000 + hours * 3_600_000).toISOString();
      const order = (kind: string, id: string, data: Record<string, unknown>) =>
        appendTo("ordering.order-" + id, "ordering.order." + kind, { orderId: id, ...data } as JsonObject);
      const created = (id: string, buyer: string, seller: string, email?: string | null) =>
        order("created", id, {
          buyerAccountId: buyer,
          sellerAccountId: seller,
          ...(email === undefined ? {} : { shippingDestinationSnapshot: { email } }),
        });
      const shipment = (kind: string, id: string, data: Record<string, unknown>) =>
        appendTo("fulfillment.shipment-" + id, "fulfillment.shipment." + kind, {
          shipmentId: id,
          ...data,
        } as JsonObject);
      const delivered = async (id: string, orderId: string, deliveredAt: string) => {
        await shipment("created", id, { orderId, createdAt: deliveredAt });
        await shipment("delivered", id, { deliveredAt });
      };
      const support = (kind: string, id: string, data: Record<string, unknown>) =>
        appendTo("support.support-request-" + id, "support.support-request." + kind, {
          supportRequestId: id,
          ...data,
        } as JsonObject);
      const resolved = (id: string, orderId: string, resolution: Record<string, unknown>) =>
        support("resolved", id, { orderId, resolution: { resolutionType: "refund", ...resolution } });
      const remedy = (id: string, data: Record<string, unknown>) =>
        appendTo("support.support-request-" + id, "support.support-request.remedy-authorized.v1", {
          factSchemaVersion: 1,
          supportRequestId: id,
          remedyId: "rmd_" + id,
          idempotencyKey: "remedy-" + id,
          causationId: null,
          policyVersion: "p1",
          occurredAt: at(0),
          coverageId: "cov_" + id,
          remedy: { kind: "partial-refund", amount: "10.5", currencyCode: "USD" },
          allocation: {
            sellerFundedAmount: "4.50",
            platformFundedAmount: "6",
            currencyCode: "USD",
            fundingKind: "split",
          },
          returnDirective: "no-return",
          refundTrigger: "immediate",
          reasonCode: "r",
          ...data,
        } as JsonObject);
      const ts = (g: Group, db = inc, c = otherControl, owner = "review-source-incumbent") =>
        leased(c, g, owner, (ctx) => incumbent(db, source, g).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      const all: Group[] = ["orders", "shipments", "support"];
      for (const g of all)
        for (const [db, c] of [
          [inc, otherControl],
          [native, control],
        ] as const)
          await leased(c, g, "review-source-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, g).group, ctx),
          );
      // Account names the opportunity notifications carry; acc_s2 and acc_b2 have none.
      for (const db of [native, inc])
        await db.query(
          `INSERT INTO marketplace_review_account_sources (account_id,display_name,slug,status,updated_at)
           VALUES ('acc_s1','Sam''s Cards & Co',NULL,'active',now()),('acc_b1','Bea',NULL,'active',now()),('acc_b3','',NULL,'active',now())`,
        );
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
      // Both sides apply the groups in the same order: every group rewrites
      // the shared eligibility pages from the others' sources.
      async function round(label: string, probe: (input: ProbeInput) => Promise<string>) {
        for (const g of all) {
          note(label + "-" + g, await probe({ group: g }));
          await ts(g);
        }
        await parity();
      }
      const recoverUntilSettled = async (g: Group, probe: (input: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ group: g, step: "recover" }));
        return steps.join(",");
      };
      const pages = async () =>
        (
          await native.query<{ page: string }>(
            "SELECT order_id||' '||author_role||' '||submission_state||' '||hold_cycle AS page FROM marketplace_review_eligibility_pages ORDER BY order_id,author_role",
          )
        ).rows.map((r) => r.page);
      const notified = async () =>
        (
          await native.query<{ n: string }>(
            "SELECT substring(idempotency_key FROM '^notifications:marketplace:review_opportunity:([^:]+:[^:]+):')||' '||channel AS n FROM notification_outbox ORDER BY 1",
          )
        ).rows.map((r) => r.n);
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe({ group: "orders" }));
        // ord_1 is delivered to acc_b1 (with an email) by acc_s1, then held
        // by a support request on both directions that resolves to the
        // carrier with a remedy. ord_2's accounts have no names and no
        // email; its shipment is delivered, returned and raises an
        // exception. ord_3 is cancelled and a seller-responsible
        // cancel-order resolution later opens the buyer's direction only.
        // ord_4 is delivered and then held on the buyer's direction alone.
        // shp_5 is delivered before its order exists, and a delivery for a
        // missing shipment and other types pass by.
        await created("ord_1", "acc_b1", "acc_s1", "bea@example.test");
        await order("pending-payment-recorded", "ord_1", { pendingPaymentAt: at(-6) });
        await order("ready-for-fulfillment-recorded", "ord_1", { readyForFulfillmentAt: at(-5) });
        await appendTo("ordering.order-ord_1", "ordering.order.paid", { orderId: "ord_1" });
        await shipment("created", "shp_1", { orderId: "ord_1", createdAt: at(-5) });
        await shipment("dispatched", "shp_1", { dispatchedAt: at(-4) });
        await shipment("delivered", "shp_1", { deliveredAt: at(-1) });
        await support("opened", "sr_6", { orderId: "ord_1", openedAt: at(-1, 1) });
        await resolved("sr_6", "ord_1", { responsibility: "carrier", resolvedAt: at(-1, 2) });
        await remedy("sr_6", {});
        await created("ord_2", "acc_b2", "acc_s2", null);
        await delivered("shp_2", "ord_2", at(-2));
        await shipment("returned", "shp_2", { returnedAt: at(-1) });
        await shipment("exception-raised", "shp_2", { raisedAt: at(-1) });
        await created("ord_3", "acc_b3", "acc_s1", "cy@example.test");
        await order("cancelled", "ord_3", { cancelledAt: at(-3) });
        await support("opened", "sr_3", { orderId: "ord_3", openedAt: at(-3) });
        await resolved("sr_3", "ord_3", {
          resolutionType: "cancel-order",
          responsibility: "seller",
          resolvedAt: at(-2),
        });
        await created("ord_4", "acc_b1", "acc_s1");
        await delivered("shp_4", "ord_4", at(-2));
        await support("opened", "sr_4", {
          orderId: "ord_4",
          openedAt: at(-1),
          reviewDirections: ["buyer-to-seller", "sideways"],
        });
        await delivered("shp_5", "ord_5", at(-1));
        await shipment("delivered", "shp_missing", { deliveredAt: at(-1) });
        await appendTo("support.support-request-sr_9", "support.support-request.message-added", {
          supportRequestId: "sr_9",
        });
        await round("a", probe);
        note("a-pages", JSON.stringify(await pages()));
        note("a-notified", JSON.stringify(await notified()));
        console.info("a: deliveries, holds, a seller-responsible cancellation, remedies, notifications and filters");

        // ord_5's creation heals the earlier delivery. ord_4's hold resolves
        // to the buyer and ord_2's short hold is cancelled. An unrecognized
        // responsibility on ord_1 removes its pages. ord_8 was delivered
        // past the review window, so a later resolution expires it.
        await created("ord_5", "acc_b1", "acc_s2", "bea@example.test");
        await resolved("sr_4", "ord_4", { responsibility: "buyer", resolvedAt: at(0) });
        await support("opened", "sr_2", { orderId: "ord_2", openedAt: at(0), reviewDirections: ["seller-to-buyer"] });
        await support("cancelled", "sr_2", { orderId: "ord_2", cancelledAt: at(0, 1) });
        await resolved("sr_7", "ord_1", { responsibility: "Seller", resolvedAt: at(0) });
        await created("ord_8", "acc_b3", "acc_s1", "cy@example.test");
        await delivered("shp_8", "ord_8", at(-70));
        await resolved("sr_8", "ord_8", { responsibility: "seller", resolvedAt: at(0) });
        await round("c", probe);
        note("c-pages", JSON.stringify(await pages()));
        note("c-notified", JSON.stringify(await notified()));
        console.info("c: a healed race, releases, an unrecognized responsibility and an expired window");

        // Hand the order group's leased checkpoint to the incumbent on the native target and back.
        await created("ord_6", "acc_b1", "acc_s1");
        const before = await token(control, "orders");
        note("b-incumbent", String((await ts("orders", native, control, "review-source-incumbent")).processed));
        expect(BigInt((await token(control, "orders"))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native, "orders")).toMatchObject({ owner: "review-source-incumbent" });
        await order("cancelled", "ord_6", { cancelledAt: at(0) });
        const handedBack = await token(control, "orders");
        note("b-native", await probe({ group: "orders" }));
        expect(BigInt((await token(control, "orders"))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native, "orders")).toMatchObject({ owner: "review-source-native" });
        await ts("orders");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. The support group's key is v2.
        for (const g of ["orders", "support"] as const) {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf(g)]);
          note("f-" + g, await recoverUntilSettled(g, probe));
          let settled = "completed";
          await leased(otherControl, g, "review-source-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, source, g).group, ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          note("f-" + g + "-incumbent", settled);
          expect(await generation(native, g)).toEqual(await generation(inc, g));
          note("f-" + g + "-current", await probe({ group: g, step: "recover" }));
        }
        await parity();
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows,
        // re-running each delivery's sync as the incumbent's does.
        note(
          "g-steps",
          await recoverUntilSettled("shipments", probe, await probe({ group: "shipments", step: "rebuild" })),
        );
        await leased(otherControl, "shipments", "review-source-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source, "shipments").group, ctx),
        );
        await parity();
        note("g-after", await probe({ group: "shipments" }));
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: a resolution without its object, a creation without a
        // buyer (whose stream defers a later valid creation), a delivery
        // time PostgreSQL refuses, an opening at a time PostgreSQL stores but
        // Date.parse refuses, and a remedy whose id has the wrong prefix.
        // Each quarantines its stream while ord_7 keeps moving.
        await support("resolved", "q1", { orderId: "ord_4" });
        await order("created", "q2", { buyerAccountId: null, sellerAccountId: "acc_s1" });
        await created("q2", "acc_b1", "acc_s1");
        await shipment("delivered", "shp_1", { deliveredAt: "not a time" });
        await support("opened", "q4", { orderId: "ord_4", openedAt: "infinity" });
        await remedy("q5", { remedyId: "bad_q5" });
        await created("ord_7", "acc_b1", "acc_s1");
        await round("d", probe);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ group: "orders", retry: "ordering.order-q2" }));
        note("d-retry-none", await probe({ group: "orders", retry: "ordering.order-none_blocked" }));
        const retriedOnIncumbent = await leased(otherControl, "orders", "review-source-incumbent", (ctx) =>
          incumbent(inc, source, "orders").runner.retryBlockedStream("ordering.order-q2", ctx),
        );
        note("d-retry-incumbent", String(retriedOnIncumbent.state));
        await parity();
        console.info("d: throws and rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf("support")]);
        note("e-steps", await recoverUntilSettled("support", probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "support", "review-source-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source, "support").group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native, "support")));
        expect(await generation(native, "support")).toEqual(await generation(inc, "support"));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");

        // A delivery time Date.parse reads but this port's evaluated subset
        // does not: the incumbent applies it, while each native pass records
        // it as transient and stops before it, neither applying nor
        // quarantining it (the pre-cutover census).
        await shipment("created", "shp_h", { orderId: "ord_7", createdAt: at(0) });
        const stalled = await shipment("delivered", "shp_h", { deliveredAt: "2026-12-01T10:00:00+0530" });
        note("h", await probe({ group: "shipments" }));
        note("h-again", await probe({ group: "shipments" }));
        expect(Number((await checkpoint(native, "shipments"))?.pos)).toBe(stalled - 1);
        expect(
          (await ledger(native)).filter((l) => Number(l.global_position) === stalled).map((l) => l.status),
        ).toEqual(["transient"]);
        expect((await quarantineDetail(native)).blocked).toEqual((await quarantineDetail(inc)).blocked);
        note("h-incumbent", String((await ts("shipments")).processed));
        console.info("h: an unevaluated time form stalls the native pass only");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each pass receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type filters pass over the paid order and a support message.
        "a-orders=applied 27 7",
        "a-shipments=applied 27 12",
        "a-support=applied 27 6",
        // ord_1 was held and released (cycle 1). After the seller-responsible
        // cancellation ord_3 has the buyer's direction only, and ord_4's hold
        // covers the buyer's direction alone.
        'a-pages=["ord_1 buyer allowed 1","ord_1 seller allowed 1","ord_2 buyer allowed 0","ord_2 seller allowed 0","ord_3 buyer allowed 0","ord_4 buyer held 1","ord_4 seller allowed 0"]',
        // Only a buyer with an email has the email channel.
        'a-notified=["ord_1:acc_b1 email","ord_1:acc_b1 web","ord_1:acc_s1 web","ord_2:acc_b2 web","ord_2:acc_s2 web","ord_3:acc_b3 email","ord_3:acc_b3 web","ord_4:acc_b1 web","ord_4:acc_s1 web"]',
        "c-orders=applied 36 2",
        "c-shipments=applied 36 2",
        "c-support=applied 36 5",
        'c-pages=["ord_2 buyer allowed 0","ord_2 seller allowed 1","ord_3 buyer allowed 0","ord_4 buyer allowed 1","ord_4 seller allowed 0","ord_5 buyer allowed 0","ord_5 seller allowed 0","ord_8 buyer expired 0","ord_8 seller expired 0"]',
        'c-notified=["ord_1:acc_b1 email","ord_1:acc_b1 web","ord_1:acc_s1 web","ord_2:acc_b2 web","ord_2:acc_s2 web","ord_3:acc_b3 email","ord_3:acc_b3 web","ord_4:acc_b1 web","ord_4:acc_s1 web","ord_5:acc_b1 email","ord_5:acc_b1 web","ord_5:acc_s2 web","ord_8:acc_b3 email","ord_8:acc_b3 web","ord_8:acc_s1 web"]',
        "b-incumbent=1",
        "b-native=applied 38 1",
        "f-orders=reset,completed",
        "f-orders-incumbent=completed",
        "f-orders-current=current",
        "f-support=reset,completed",
        "f-support-incumbent=completed",
        "f-support-current=current",
        "g-steps=reset,completed",
        "g-after=applied 38 0",
        // Two order quarantines, the creation q2 defers and the valid ord_7.
        "d-orders=applied 45 3",
        "d-shipments=applied 45 1",
        "d-support=applied 45 3",
        'd-blocked=[["ordering.order-q2",1],["fulfillment.shipment-shp_1",0],["support.support-request-q1",0],["support.support-request-q4",0],["support.support-request-q5",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-review-support-source-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "h=page refused",
        "h-again=page refused",
        "h-incumbent=2",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

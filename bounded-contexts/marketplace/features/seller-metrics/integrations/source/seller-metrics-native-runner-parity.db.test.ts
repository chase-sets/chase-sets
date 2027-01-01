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

const name = "seller_metrics_runner_parity";
// Each group's single subscription: its source, version and manifest event order.
const groups = {
  orders: {
    projection: "marketplace-seller-metrics-order-source-projection",
    subscription: "marketplace.seller-metrics-order-source-projection",
    source: "ordering",
    version: 1,
    eventTypes: ["ordering.order.created", "ordering.order.cancelled", "ordering.order.ready-for-fulfillment-recorded"],
  },
  shipments: {
    projection: "marketplace-seller-metrics-shipment-source-projection",
    subscription: "marketplace.seller-metrics-shipment-source-projection",
    source: "fulfillment",
    version: 1,
    eventTypes: ["fulfillment.shipment.created", "fulfillment.shipment.dispatched"],
  },
  support: {
    projection: "marketplace-seller-metrics-support-source-projection",
    subscription: "marketplace.seller-metrics-support-source-projection",
    source: "platform-operations",
    version: 2,
    eventTypes: ["support.support-request.resolved"],
  },
  disputes: {
    projection: "marketplace-seller-metrics-payment-dispute-source-projection",
    subscription: "marketplace.seller-metrics-payment-dispute-source-projection",
    source: "payments",
    version: 1,
    eventTypes: ["payments.payment-disputed"],
  },
} as const;
type Group = keyof typeof groups;
const keyOf = (g: Group) => `${groups[g].projection}:${groups[g].source}:v${groups[g].version}`;
const leaseOf = (g: Group) => "projection-group:marketplace." + groups[g].projection;
const tables = [
  "marketplace_seller_metrics_order_sources",
  "marketplace_seller_metrics_shipment_sources",
  "marketplace_seller_metrics_support_request_sources",
  "marketplace_seller_metrics_payment_disputes",
  "marketplace_seller_metrics_summary_pages",
];
const roles = ["seller_metrics_source_reader", "seller_metrics_target_writer", "seller_metrics_lease_writer"] as const;
const schemas = [
  "seller_metrics_events",
  "seller_metrics_native",
  "seller_metrics_control",
  "seller_metrics_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_SELLER_METRICS_RUNNER_URL,
    marker = process.env.MARKETPLACE_SELLER_METRICS_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_SELLER_METRICS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_SELLER_METRICS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/seller_metrics_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/seller_metrics_runner_parity$/u.test(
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
    throw new Error("invalid seller metrics runner fixture");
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
          [name, "seller-metrics-runner-parity:" + marker, roles, major],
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
  // Marketplace's full schema: the seller metrics sources and policies are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(marketplace));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO seller_metrics_source_reader",
  );
  // A pass upserts and updates the sources and summaries and reads the
  // policy documents; replay-only recovery truncates nothing. The reset
  // clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${tables.join(",")} TO seller_metrics_target_writer;
        GRANT SELECT ON platform_policy_documents TO seller_metrics_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO seller_metrics_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO seller_metrics_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO seller_metrics_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO seller_metrics_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each Marketplace seller-metrics subscription from its
// manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role. All four sources share it.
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
  if (!result.acquired) throw new Error("incumbent could not acquire the seller metrics lease");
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
// Every column of every table the groups write, times and rates as the server renders them.
async function rows(db: PgQueryable) {
  const all: Record<string, unknown[]> = {};
  for (const table of tables)
    all[table] = (
      await db.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`)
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
  const dir = await mkdtemp(join(tmpdir(), "seller-metrics-runner-"));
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
        if (!(await done)) throw new Error("seller metrics runner exited without receipt");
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
  "replays Ordering, Fulfillment, Support and Payments facts into seller metrics natively with the incumbent's rows, summaries, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing seller metrics fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_seller_metrics_fixture",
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
      // Times relative to the stored recording time, which the creation uses.
      const at = (days: number, hours = 0) =>
        new Date(Date.now() + days * 86_400_000 + hours * 3_600_000).toISOString();
      const order = (kind: string, id: string, data: Record<string, unknown>) =>
        appendTo("ordering.order-" + id, "ordering.order." + kind, { orderId: id, ...data } as JsonObject);
      const shipment = (kind: string, id: string, data: Record<string, unknown>) =>
        appendTo("fulfillment.shipment-" + id, "fulfillment.shipment." + kind, {
          shipmentId: id,
          ...data,
        } as JsonObject);
      const resolved = (id: string, data: Record<string, unknown>) =>
        appendTo("support.support-request-" + id, "support.support-request.resolved", {
          supportRequestId: id,
          ...data,
        } as JsonObject);
      const disputed = (id: string, orderIds: readonly string[], disputedAt: string, message: string) =>
        appendTo("payments.payment-pay_" + id, "payments.payment-disputed", {
          paymentId: "pay_" + id,
          orderIds,
          amount: "12.50",
          providerDisputeId: "dp_" + id,
          disputeMessage: message,
          disputedAt,
        });
      const ts = (g: Group, db = inc, c = otherControl, owner = "seller-metrics-incumbent") =>
        leased(c, g, owner, (ctx) => incumbent(db, source, g).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      const all: Group[] = ["orders", "shipments", "support", "disputes"];
      for (const g of all)
        for (const [db, c] of [
          [inc, otherControl],
          [native, control],
        ] as const)
          await leased(c, g, "seller-metrics-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, g).group, ctx),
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
      // Both sides apply the groups in the same order: the summaries of the others read the order sources.
      async function round(label: string, probe: (input: ProbeInput) => Promise<string>) {
        for (const g of all) {
          note(label + "-" + g, await probe({ group: g }));
          await ts(g);
        }
        await parity();
      }
      async function policy(id: string, value: unknown, from: string, until: string | null) {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
             VALUES ($1,'marketplace.seller-behavioral-metrics','marketplace','fixture','active',$2::jsonb,$3,$4,now(),now())`,
            [id, JSON.stringify(value), from, until],
          );
      }
      const recoverUntilSettled = async (g: Group, probe: (input: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ group: g, step: "recover" }));
        return steps.join(",");
      };
      const summary = async (seller: string) =>
        (
          await native.query(
            "SELECT window_days,orders_created_count,seller_cancelled_count,cancellation_rate::text,shipments_dispatched_count,shipments_on_time_count,on_time_shipment_rate::text,disputes_resolved_count,disputes_against_seller_count,dispute_rate::text,missing_responsibility_count FROM marketplace_seller_metrics_summary_pages WHERE seller_account_id=$1",
            [seller],
          )
        ).rows[0];

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe({ group: "orders" }));
        // Launch policy. acc_1 has three orders: ord_1 is ready and
        // shipped on time, ord_2 is seller-cancelled, ord_3 is shipped late.
        // acc_2's order is buyer-cancelled. Readiness and a dispatch for rows
        // that do not exist update nothing. Support resolves two requests on
        // ord_1 (seller, then carrier), one on ord_2 with an unknown
        // responsibility, and one for acc_2 with none. shp_old was dispatched
        // before the period, so no recompute after its own counts it.
        for (const id of ["ord_1", "ord_2", "ord_3"]) await order("created", id, { sellerAccountId: "acc_1" });
        await order("created", "ord_4", { sellerAccountId: "acc_2" });
        await order("ready-for-fulfillment-recorded", "ord_1", { readyForFulfillmentAt: at(-2) });
        await order("ready-for-fulfillment-recorded", "ord_3", { readyForFulfillmentAt: at(-5) });
        await order("cancelled", "ord_2", { cancelledAt: at(-1), reason: "seller-cancelled" });
        await order("cancelled", "ord_4", { cancelledAt: at(-1), reason: "buyer-cancelled" });
        await order("ready-for-fulfillment-recorded", "ord_missing", { readyForFulfillmentAt: at(-1) });
        await appendTo("ordering.order-ord_1", "ordering.order.paid", { orderId: "ord_1" });
        await shipment("created", "shp_1", { orderId: "ord_1", sellerAccountId: "acc_1", createdAt: at(-2) });
        await shipment("created", "shp_3", { orderId: "ord_3", sellerAccountId: "acc_1", createdAt: at(-5) });
        await shipment("created", "shp_old", { orderId: "ord_1", sellerAccountId: "acc_1", createdAt: at(-120) });
        await shipment("dispatched", "shp_old", { dispatchedAt: at(-100) });
        await shipment("dispatched", "shp_1", { dispatchedAt: at(-2, 3) });
        await shipment("dispatched", "shp_3", { dispatchedAt: at(-1) });
        await shipment("dispatched", "shp_missing", { dispatchedAt: at(-1) });
        const resolution = (responsibility: unknown, resolvedAt = at(-1)) => ({
          resolutionType: "refund",
          resolvedAt,
          ...(responsibility === undefined ? {} : { responsibility }),
        });
        await resolved("sr_1", { orderId: "ord_1", sellerAccountId: "acc_1", resolution: resolution("seller") });
        await resolved("sr_2", {
          orderId: "ord_1",
          sellerAccountId: "acc_1",
          flowType: "return",
          resolution: resolution("carrier"),
        });
        await resolved("sr_3", { orderId: "ord_2", sellerAccountId: "acc_1", resolution: resolution("Seller") });
        await resolved("sr_4", { orderId: "ord_4", sellerAccountId: "acc_2", resolution: resolution(undefined) });
        await round("a", probe);
        expect(await summary("acc_1")).toEqual({
          window_days: 90,
          orders_created_count: 3,
          seller_cancelled_count: 1,
          cancellation_rate: "0.3333",
          shipments_dispatched_count: 2,
          shipments_on_time_count: 1,
          on_time_shipment_rate: "0.5000",
          disputes_resolved_count: 3,
          disputes_against_seller_count: 1,
          dispute_rate: "0.3333",
          missing_responsibility_count: 1,
        });
        console.info("a: sources, launch-policy summaries, missing rows, filters and responsibilities");

        // An active policy narrows the window and the dispatch allowance,
        // and a numeric display count and boolean coerce as Number does.
        await policy(
          "pol_1",
          { windowDays: 7, minDisplayOrderCount: true, dispatchWindowHours: 2, buyerFacingChipsEnabled: true },
          "2001-01-01T00:00:00.000Z",
          null,
        );
        await order("created", "ord_5", { sellerAccountId: "acc_1" });
        // An empty seller is stored and refreshed on creation, but a later
        // fact that reads it back skips the refresh, as the incumbent's
        // truthiness check does.
        await order("created", "ord_e", { sellerAccountId: "" });
        await order("cancelled", "ord_e", { cancelledAt: at(-1), reason: "seller-cancelled" });
        await shipment("dispatched", "shp_1", { dispatchedAt: at(-2, 3) });
        await resolved("sr_5", {
          orderId: "ord_5",
          sellerAccountId: "acc_1",
          resolution: resolution("seller", at(-10)),
        });
        await round("c", probe);
        expect(await summary("acc_1")).toMatchObject({ window_days: 7, shipments_on_time_count: 0 });
        console.info("c: an active policy's window and dispatch allowance");

        // Hand the order group's leased checkpoint to the incumbent on the native target and back.
        await order("created", "ord_6", { sellerAccountId: "acc_2" });
        const before = await token(control, "orders");
        note("b-incumbent", String((await ts("orders", native, control, "seller-metrics-incumbent")).processed));
        expect(BigInt((await token(control, "orders"))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native, "orders")).toMatchObject({ owner: "seller-metrics-incumbent" });
        await order("cancelled", "ord_6", { cancelledAt: at(0), reason: "seller-cancelled" });
        const handedBack = await token(control, "orders");
        note("b-native", await probe({ group: "orders" }));
        expect(BigInt((await token(control, "orders"))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native, "orders")).toMatchObject({ owner: "seller-metrics-native" });
        await ts("orders");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. The support group's key is v2.
        for (const g of ["orders", "support", "disputes"] as const) {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf(g)]);
          note("f-" + g, await recoverUntilSettled(g, probe));
          let settled = "completed";
          await leased(otherControl, g, "seller-metrics-incumbent", (ctx) =>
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

        // An operator's rebuild replays even a current group over its rows.
        // Its recomputes rewrite the shared summaries, as the incumbent's do.
        note(
          "g-steps",
          await recoverUntilSettled("shipments", probe, await probe({ group: "shipments", step: "rebuild" })),
        );
        await leased(otherControl, "shipments", "seller-metrics-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source, "shipments").group, ctx),
        );
        await parity();
        note("g-after", await probe({ group: "shipments" }));
        console.info("g: operator rebuild");

        // While a dispute holds an order its seller can't ship: a cancellation
        // then is not the seller's, and the time to ship starts again when the
        // dispute is won. An inquiry holds nothing, and a dispute won after the
        // parcel left moves nothing.
        await disputed("h_1", ["h_1", "h_5"], at(-2), "needs_response");
        await disputed("h_2", ["h_2", "h_of_nobody"], at(-3), "needs_response");
        await disputed("h_2", ["h_2", "h_of_nobody"], at(-2), "won");
        await disputed("h_3", ["h_3"], at(-3), "warning_needs_response");
        await disputed("h_4", ["h_4"], at(-3), "needs_response");
        await disputed("h_4", ["h_4"], at(-1), "won");
        await disputed("h_6", ["h_6"], at(-3), "needs_response");
        await disputed("h_6", ["h_6"], at(0, -12), "won");
        for (let i = 1; i <= 6; i++) await order("created", "h_" + i, { sellerAccountId: "acc_3" });
        for (const id of ["h_1", "h_2", "h_3"])
          await order("cancelled", id, { cancelledAt: at(-1), reason: "seller-cancelled" });
        for (const id of ["h_4", "h_5", "h_6"]) {
          await order("ready-for-fulfillment-recorded", id, { readyForFulfillmentAt: at(-3) });
          await shipment("created", "shp_" + id, { orderId: id, sellerAccountId: "acc_3", createdAt: at(-3) });
          await shipment("dispatched", "shp_" + id, { dispatchedAt: at(-1, 1) });
        }
        await round("h", probe);
        expect(await summary("acc_3")).toMatchObject({
          window_days: 7,
          orders_created_count: 6,
          seller_cancelled_count: 2,
          cancellation_rate: "0.3333",
          shipments_dispatched_count: 3,
          shipments_on_time_count: 1,
          on_time_shipment_rate: "0.3333",
        });
        // One payment of two sellers' orders: each one's figures follow, one after the other.
        await disputed("h_7", ["ord_4", "h_2"], at(0), "needs_response");
        await round("i", probe);
        console.info("h: orders a payment dispute held");

        // The handlers' throws and PostgreSQL's rejections, each on its own
        // stream: a missing resolution, a creation without a seller (whose
        // stream defers a later valid creation), a dispatch time PostgreSQL
        // refuses, a primitive resolution (every member undefined, so a NULL
        // time) and a readiness whose time falls in an invalid policy's
        // window. Each quarantines its stream while acc_1 keeps moving.
        await policy(
          "pol_bad",
          { windowDays: 3, minDisplayOrderCount: 10, dispatchWindowHours: 2, buyerFacingChipsEnabled: false },
          "2001-06-01T00:00:00.000Z",
          "2001-06-02T00:00:00.000Z",
        );
        await resolved("q1", { orderId: "ord_1", sellerAccountId: "acc_1" });
        await resolved("q3", { orderId: "ord_4", sellerAccountId: "acc_2", resolution: "closed" });
        await order("created", "q2", {});
        await order("created", "q2", { sellerAccountId: "acc_1" });
        await shipment("dispatched", "shp_3", { dispatchedAt: "not a time" });
        await order("ready-for-fulfillment-recorded", "ord_5", { readyForFulfillmentAt: "2001-06-01T12:00:00Z" });
        await order("created", "ord_7", { sellerAccountId: "acc_1" });
        await disputed("d_1", ["ord_1"], "not a time", "needs_response");
        await round("d", probe);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ group: "orders", retry: "ordering.order-ord_5" }));
        note("d-retry-none", await probe({ group: "orders", retry: "ordering.order-none_blocked" }));
        const retriedOnIncumbent = await leased(otherControl, "orders", "seller-metrics-incumbent", (ctx) =>
          incumbent(inc, source, "orders").runner.retryBlockedStream("ordering.order-ord_5", ctx),
        );
        note("d-retry-incumbent", String(retriedOnIncumbent.state));
        await parity();
        console.info("d: throws, rejections and an invalid policy quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf("orders")]);
        note("e-steps", await recoverUntilSettled("orders", probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "orders", "seller-metrics-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source, "orders").group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native, "orders")));
        expect(await generation(native, "orders")).toEqual(await generation(inc, "orders"));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each pass receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type filters pass over the paid order.
        "a-orders=applied 21 9",
        "a-shipments=applied 21 7",
        "a-support=applied 21 4",
        "a-disputes=applied 21 0",
        "c-orders=applied 26 3",
        "c-shipments=applied 26 1",
        "c-support=applied 26 1",
        "c-disputes=applied 26 0",
        "b-incumbent=1",
        "b-native=applied 28 1",
        "f-orders=reset,completed",
        "f-orders-incumbent=completed",
        "f-orders-current=current",
        "f-support=reset,completed",
        "f-support-incumbent=completed",
        "f-support-current=current",
        "f-disputes=reset,completed",
        "f-disputes-incumbent=completed",
        "f-disputes-current=current",
        "g-steps=reset,completed",
        "g-after=applied 28 0",
        "h-orders=applied 54 12",
        "h-shipments=applied 54 6",
        "h-support=applied 54 0",
        "h-disputes=applied 54 8",
        "i-orders=applied 55 0",
        "i-shipments=applied 55 0",
        "i-support=applied 55 0",
        "i-disputes=applied 55 1",
        // Two order quarantines, the creation q2 defers and the valid ord_7.
        "d-orders=applied 63 4",
        "d-shipments=applied 63 1",
        "d-support=applied 63 2",
        "d-disputes=applied 63 1",
        'd-blocked=[["ordering.order-ord_5",0],["ordering.order-q2",1],["payments.payment-pay_d_1",0],["fulfillment.shipment-shp_3",0],["support.support-request-q1",0],["support.support-request-q3",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-seller-metrics-order-source-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

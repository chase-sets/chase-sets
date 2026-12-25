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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlement } from "../../../../index";
import { settlementSupportSourceSchemaSql } from "./support-source-schema";

const name = "settlement_support_hold_runner_parity";
const projection = "settlement-support-hold-projection";
// The group's members in manifest order.
const keys = [
  projection + ":payments:v1",
  projection + ":settlement:v1",
  projection + ":platform-operations:v1",
] as const;
const leaseName = "projection-group:settlement." + projection;
// Payments, Settlement and Platform Operations facts live in separate source schemas, each with its own reader.
const roles = [
  "support_hold_payments_reader",
  "support_hold_target_writer",
  "support_hold_lease_writer",
  "support_hold_settlement_reader",
  "support_hold_support_reader",
] as const;
const schemas = [
  "support_hold_payments_events",
  "support_hold_native",
  "support_hold_control",
  "support_hold_settlement_events",
  "support_hold_support_events",
  "support_hold_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const owned = ["settlement_support_holds", "settlement_support_hold_refunds"] as const;

function configuration() {
  const url = process.env.SETTLEMENT_SUPPORT_HOLD_RUNNER_URL,
    marker = process.env.SETTLEMENT_SUPPORT_HOLD_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_SUPPORT_HOLD_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_SUPPORT_HOLD_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_support_hold_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_support_hold_runner_parity$/u.test(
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
    throw new Error("invalid support hold runner fixture");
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
          [name, "settlement-support-hold-runner-parity:" + marker, roles, major],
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
  const [paySource, native, control, settleSource, supportSource, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [paySource, settleSource, supportSource])
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Settlement positions start at 1001 and Platform Operations at 2001, so each checkpoint names the source its member read.
  await settleSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  await supportSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 2001");
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql({ schemaSql: settlementSupportSourceSchemaSql }));
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, reader] of [
    [paySource, "support_hold_payments_reader"],
    [settleSource, "support_hold_settlement_reader"],
    [supportSource, "support_hold_support_reader"],
  ] as const)
    await events.query("GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO " + reader);
  // The writer owns only the group's tables and the subscription runtime.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${owned.join(",")} TO support_hold_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO support_hold_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO support_hold_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO support_hold_lease_writer",
  );
  return { paySource, settleSource, supportSource, native, control, inc, otherControl, passwords };
}

type Sources = {
  payments: PgTransactionalPool;
  settlement: PgTransactionalPool;
  "platform-operations": PgTransactionalPool;
};
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = settlement.createServices(createProjectionAwarePool(target), {});
  const matches = settlement.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["payments", "platform-operations", "settlement"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("settlement", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...settlement,
          eventSubscriptions: settlement.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: settlement.projectionGroups?.filter((g) => g.projectionName === projection),
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 2 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the support hold lease");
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
// Every column, times as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT support_request_id,hold_id,order_id,buyer_account_id,seller_account_id,flow_type,status,resolution_type,active,
        opened_at::text AS opened_at,updated_at::text AS updated_at,released_at::text AS released_at,release_reason,refund_id,last_stream_version
        FROM settlement_support_holds ORDER BY support_request_id`,
    )
  ).rows;
}
async function refunds(db: PgQueryable) {
  return (
    await db.query(
      "SELECT posting_id,order_id,refund_id,support_request_id,posted_at::text AS posted_at FROM settlement_support_hold_refunds ORDER BY posting_id",
    )
  ).rows;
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

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "support-hold-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [payments, target, control, settlementSource, support] = roles.map((role, i) => {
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
        proc.stdin.end(
          JSON.stringify({
            payments,
            settlement: settlementSource,
            support,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("support hold runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 64) throw new Error("invalid runner receipt");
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
  "replays all three stored subscriptions of the support hold group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing support hold fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { paySource, settleSource, supportSource, native, control, inc, otherControl } = fixture;
      const sources = { payments: paySource, settlement: settleSource, "platform-operations": supportSource };
      const stores = {
        payments: createPostgresEventStore({ pool: paySource }),
        settlement: createPostgresEventStore({ pool: settleSource }),
        support: createPostgresEventStore({ pool: supportSource }),
      };
      const context = {
        tenantId: "tnt_support_hold_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(store: keyof typeof stores, streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await stores[store].appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00.000Z`;
      const support = (request: string, kind: string, payload: JsonObject) =>
        append("support", "support.support-request-" + request, "support.support-request." + kind, payload);
      const open = (request: string, hour: number, payload: JsonObject = {}) =>
        support(request, "opened", {
          supportRequestId: request,
          orderId: "ord_" + request,
          buyerAccountId: "acc_buyer",
          sellerAccountId: "acc_seller",
          flowType: "item-not-received",
          status: "opened",
          openedAt: at(hour),
          ...payload,
        });
      const payment = (stream: string, kind: string, payload: JsonObject) =>
        append("payments", "payments.payment-" + stream, "payments.payment-" + kind, payload);
      const coverage = (stream: string, request: unknown, hour: number) =>
        append("settlement", "settlement.protection-coverage-" + stream, "settlement.protection-coverage.settled.v1", {
          supportRequestId: request as string,
          coverageId: "cov_" + stream,
          occurredAt: at(hour),
        });
      const debit = (entry: string, order: string, hour: number, payload: JsonObject = {}) =>
        append("settlement", "settlement.wallet-acc_seller", "settlement.wallet.ledger-entry-posted", {
          ledgerEntryId: entry,
          kind: "refund",
          direction: "debit",
          orderId: order,
          postedAt: at(hour),
          ...payload,
        });
      const fraud = (orderIds: unknown, payouts: unknown) => ({
        orderIds: orderIds as string[],
        buyerAccountId: "acc_buyer",
        sellerPayouts: payouts as JsonObject[],
      });
      const ts = (db = inc, c = otherControl, owner = "support-hold-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "support-hold-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await refunds(native)).toEqual(await refunds(inc));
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
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "support-hold-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // A refund resolution that keeps its hold through closing, a
        // replacement that releases it, a cancellation, a doubled id prefix,
        // an update for an unknown request and coverage before its request.
        await open("sup_1", 1);
        await support("sup_1", "escalated", { supportRequestId: "sup_1", escalatedAt: at(2) });
        await support("sup_1", "resolved", {
          supportRequestId: "sup_1",
          resolution: { resolutionType: "full-refund", resolvedAt: at(3) },
        });
        await support("sup_1", "closed", { supportRequestId: "sup_1", closedAt: at(4) });
        await open("sup_2", 1, { openedAt: "2026-12-01T01:00:00+02:00" });
        await support("sup_2", "resolved", {
          supportRequestId: "sup_2",
          resolution: { resolutionType: "replacement", resolvedAt: at(5) },
        });
        await support("sup_2", "closed", { supportRequestId: "sup_2", closedAt: at(6) });
        await open("sup_sup_3", 2);
        await support("sup_sup_3", "cancelled", { supportRequestId: "sup_sup_3", cancelledAt: at(3) });
        await support("sup_9", "escalated", { supportRequestId: 9, escalatedAt: at(3) });
        await coverage("c1", "sup_4", 1);
        await open("sup_4", 2);
        // Fraud holds per matching payout, two payouts whose ids clean to the
        // same source id, a review approved later on its stream, a dispute
        // keyed by its payment and one won later on its stream.
        await payment("w1", "fraud-warning-received", {
          ...fraud(
            ["ord a", 2, "ord-a"],
            [
              { orderId: "ord a", sellerAccountId: "acc.s1" },
              { orderId: 2, sellerAccountId: "acc_s2" },
              { orderId: "ord-a", sellerAccountId: "acc.s1" },
              { orderId: "ord_z", sellerAccountId: "acc_s3" },
              "ord a",
            ],
          ),
          earlyFraudWarningId: "issfr 1",
          receivedAt: at(5),
        });
        await payment("r1", "fraud-review-opened", {
          ...fraud(["ord_r"], [{ orderId: "ord_r", sellerAccountId: "acc_s1" }]),
          providerReviewId: "prv_1",
          openedAt: at(6),
        });
        await payment("r1", "fraud-review-closed", { providerReviewId: "prv_1", outcome: "approved", closedAt: at(7) });
        await payment("r2", "fraud-review-opened", {
          ...fraud(["ord_q"], [{ orderId: "ord_q", sellerAccountId: "acc_s1" }]),
          providerReviewId: "prv_2",
          openedAt: at(6),
        });
        await payment("r2", "fraud-review-closed", {
          providerReviewId: "prv_2",
          outcome: "fraudulent",
          closedAt: at(7),
        });
        await payment("d1", "disputed", {
          ...fraud(["ord_d"], [{ orderId: "ord_d", sellerAccountId: "acc_s1" }]),
          paymentId: "pay_d1",
          disputeLifecycleState: "needs_response",
          disputedAt: at(8),
        });
        await payment("d2", "disputed", {
          ...fraud(["ord_e"], [{ orderId: "ord_e", sellerAccountId: "acc_s1" }]),
          providerDisputeId: "dp_2",
          disputeLifecycleState: "warning_needs_response",
          disputedAt: at(8),
        });
        await payment("d2", "disputed", {
          ...fraud([], []),
          providerDisputeId: "dp_2",
          disputeLifecycleState: "won",
          disputedAt: at(9),
        });
        note("a", await probe());
        await ts();
        await parity();
        const a = Object.fromEntries((await rows(native)).map((r) => [r.support_request_id, r]));
        expect(a.sup_1).toMatchObject({ status: "closed", active: true, resolution_type: "full-refund" });
        expect(a.sup_2).toMatchObject({ status: "closed", active: false, release_reason: "support-closed" });
        expect(a.sup_sup_3).toMatchObject({ hold_id: "hold_sup_3", status: "cancelled", active: false });
        expect(a.sup_4).toMatchObject({ status: "opened", active: true });
        expect(a.fraud_issfr_1_ord_a_acc_s1).toMatchObject({
          order_id: "ord a",
          flow_type: "stripe-early-fraud-warning",
        });
        expect(a.fraud_prv_1_ord_r_acc_s1).toMatchObject({ status: "closed", active: false });
        expect(a.fraud_prv_2_ord_q_acc_s1).toMatchObject({ status: "opened", active: true });
        expect(a.fraud_pay_d1_ord_d_acc_s1).toMatchObject({ flow_type: "stripe-chargeback", status: "needs_response" });
        expect(a.fraud_dp_2_ord_e_acc_s1).toMatchObject({ status: "won", active: false });
        console.info("a: support lifecycle, fraud holds and prefix releases across the three members");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await coverage("c1", "sup_4", 3);
        await open("sup_5", 3);
        await payment("w2", "fraud-warning-received", {
          ...fraud(["ord_w"], [{ orderId: "ord_w", sellerAccountId: "acc_s1" }]),
          earlyFraudWarningId: "issfr_2",
          receivedAt: at(9),
        });
        note("b-incumbent", String((await ts(native, control, "support-hold-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "support-hold-incumbent",
          "support-hold-incumbent",
          "support-hold-incumbent",
        ]);
        await ts();
        await coverage("c2", "sup_5", 4);
        await support("sup_5", "resolved", {
          supportRequestId: "sup_5",
          resolution: { resolutionType: "partial-refund", resolvedAt: at(4) },
        });
        await payment("w3", "fraud-warning-received", {
          ...fraud(["ord_v"], [{ orderId: "ord_v", sellerAccountId: "acc_s1" }]),
          earlyFraudWarningId: "issfr_3",
          receivedAt: at(10),
        });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "support-hold-native",
          "support-hold-native",
          "support-hold-native",
        ]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A won dispute releases the warning on its sale in either order, and a
        // refund in the wallet releases the support hold that asked for it: the
        // request's own refund, a remedy's, a cancelled order's and one settled
        // as coverage. Another refund of the order, and one without an id, do not.
        const sale = (order: string) => fraud([order], [{ orderId: order, sellerAccountId: "acc_s1" }]);
        const warned = (stream: string, order: string, hour: number) =>
          payment(stream, "fraud-warning-received", {
            ...sale(order),
            earlyFraudWarningId: "issfr_" + stream,
            receivedAt: at(hour),
          });
        const disputed = (stream: string, order: string, state: string, hour: number) =>
          payment(stream, "disputed", {
            ...sale(order),
            providerDisputeId: "dp_" + stream,
            disputeLifecycleState: state,
            disputeMessage: state,
            disputedAt: at(hour),
          });
        const refunded = (request: string, refundId: string | null) =>
          payment(request, "refunded", { paymentId: "pay_" + request, refundId, orderIds: ["ord_" + request] });
        const posted = (request: string, hour: number, payload: JsonObject = {}) =>
          debit(`led_refund_pay_${request}_ord_${request}_1`, "ord_" + request, hour, payload);
        const refundable = async (request: string, resolutionType: string) => {
          await open(request, 9);
          await support(request, "resolved", {
            supportRequestId: request,
            resolution: { resolutionType, resolvedAt: at(10) },
          });
        };
        const remedy = (request: string, coverageId: string | null) =>
          support(request, "refund-released.v1", { supportRequestId: request, remedyId: "rmd_" + request, coverageId });
        await warned("i1", "ord_i1", 9);
        await disputed("i1", "ord_i1", "needs_response", 10);
        await disputed("i1", "ord_i1", "won", 11);
        await disputed("i2", "ord_i2", "won", 9);
        await warned("i2", "ord_i2", 10);
        await refundable("sup_i3", "partial-refund");
        await refunded("sup_i3", "rfd_support_i3");
        await posted("sup_i3", 11);
        await refundable("sup_i4", "return-for-refund");
        await remedy("sup_i4", null);
        await refunded("sup_i4", "rfd_sup_i4");
        await posted("sup_i4", 11);
        await refundable("sup_i5", "cancel-order");
        await refunded("sup_i5", "rfd_cancelled_sup_i5");
        await posted("sup_i5", 11);
        await refundable("sup_i6", "full-refund");
        await refunded("sup_i6", "rfd_other");
        await posted("sup_i6", 11);
        await posted("sup_i6", 11, { ledgerEntryId: "led_i6", kind: "sale", direction: "credit" });
        await refundable("sup_i7", "full-refund");
        await remedy("sup_i7", "cov_i7");
        await refunded("sup_i7", null);
        await coverage("i7", "sup_i7", 11);
        await refundable("sup_i8", "partial-refund");
        note("i", await probe());
        await ts();
        await parity();
        await refunded("sup_i8", "rfd_support_i8");
        await posted("sup_i8", 12);
        note("i-later", await probe());
        await ts();
        await parity();
        const i = Object.fromEntries((await rows(native)).map((r) => [r.support_request_id, r]));
        for (const id of ["i1", "i2"]) {
          const won = { status: "won", active: false, release_reason: "stripe-dispute-won" };
          expect(i[`fraud_issfr_${id}_ord_${id}_acc_s1`]).toMatchObject(won);
          expect(i[`fraud_dp_${id}_ord_${id}_acc_s1`]).toMatchObject(won);
        }
        for (const id of ["sup_i3", "sup_i4", "sup_i5", "sup_i8"])
          expect(i[id]).toMatchObject({ active: false, release_reason: "support-refund-posted" });
        expect(i.sup_i4).toMatchObject({ refund_id: "rfd_sup_i4" });
        expect(i.sup_i6).toMatchObject({ status: "resolved", active: true });
        expect(i.sup_i7).toMatchObject({ active: false, release_reason: "coverage-reconciled", refund_id: null });
        console.info("i: won disputes and posted refunds release their holds");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay all three subscriptions to the incumbent's
        // rows, then settle revision 2, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[2]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as
        // the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "support-hold-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays all three subscriptions");

        // An order bound as an array stalls the last member after Payments and
        // Settlement committed their pages; the incumbent applies it.
        const before = await checkpoints(native);
        await payment("w5", "fraud-warning-received", {
          ...fraud(["ord_t"], [{ orderId: "ord_t", sellerAccountId: "acc_s1" }]),
          earlyFraudWarningId: "issfr_5",
          receivedAt: at(12),
        });
        await coverage("c5", "sup_2", 7);
        await open("sup_10", 7, { orderId: ["ord_10"] });
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        // Checkpoints sort payments, platform-operations, settlement.
        expect(Number(stalled[0]!.pos)).toBeGreaterThan(Number(before[0]!.pos));
        expect(Number(stalled[2]!.pos)).toBeGreaterThan(Number(before[2]!.pos));
        expect(stalled[1]!.pos).toEqual(before[1]!.pos);
        note("d-incumbent", String((await ts(native, control, "support-hold-incumbent")).processed));
        await open("sup_11", 8);
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: the last member's stall keeps the earlier members' pages and hands back");

        // Reads that throw and PostgreSQL's rejections quarantine the same
        // streams on both, deferring a later fact on a quarantined stream. A
        // member with blocked streams halts the later members, so each source's
        // refusals follow the later members': Platform Operations first.
        await support("sup_6", "opened", { supportRequestId: 6, openedAt: at(5) });
        await open("sup_6", 6);
        await open("sup_7", 6, { openedAt: "not a time" });
        await open("sup_8", 6, { orderId: null });
        await support("sup_1", "resolved", { supportRequestId: "sup_1", resolution: null });
        note("c-support", await probe());
        await ts();
        await parity();
        await coverage("c3", "sup_5", 99);
        await coverage("c4", "sup_5", 5);
        await open("sup_12", 9);
        note("c-settlement", await probe());
        await ts();
        await parity();
        await payment("w4", "fraud-warning-received", { orderIds: ["o"], earlyFraudWarningId: "x", receivedAt: at(5) });
        await payment("w4", "fraud-warning-received", {
          ...fraud(["ord_u"], [{ orderId: "ord_u", sellerAccountId: "acc_s1" }]),
          earlyFraudWarningId: "issfr_4",
          receivedAt: at(11),
        });
        await payment("d3", "disputed", { ...fraud({}, []), paymentId: "pay_d3", disputeLifecycleState: "lost" });
        await coverage("c6", "sup_2", 8);
        note("c-payments", await probe());
        await ts();
        await parity();
        note(
          "c-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        console.info("c: throws and PostgreSQL's rejections quarantine the same streams and halt later members");

        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["payments.payment-d3", keys[0]],
          ["settlement.protection-coverage-c3", keys[1]],
          ["support.support-request-sup_1", keys[2]],
        ] as const;
        for (const [stream, key] of blocked) note("e-retry", await probe({ retry: stream, checkpoint: key }));
        note("e-retry-none", await probe({ retry: "payments.payment-w5", checkpoint: keys[0] }));
        note("e-retry-foreign", await probe({ retry: "payments.payment-d3", checkpoint: "other:payments:v1" }));
        for (const [stream, key] of blocked)
          note(
            "e-retry-incumbent",
            (
              await leased(otherControl, "support-hold-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("e: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and
        // neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Payments, Settlement then Platform Operations.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0",
        "a=applied 8:8:0 1001:1:0 2011:11:0",
        "b-incumbent=3",
        "b-native=applied 10:1:0 1003:1:0 2013:1:0",
        "i=applied 20:10:0 1009:6:0 2027:14:0",
        "i-later=applied 21:1:0 1010:1:0 2027:0:0",
        // A lost marker resets and replays all three members in one step and settles,
        // as the incumbent's sync does; an operator rebuild does the same.
        "f-steps=reset,completed 21:21:0 1010:10:0 2027:27:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
        "f-current=current",
        "f-after=applied 21:0:0 1010:0:0 2027:0:0",
        "g-steps=reset,completed 21:21:0 1010:10:0 2027:27:0",
        "g-after=applied 21:0:0 1010:0:0 2027:0:0",
        // The Platform Operations member refuses its page on the array orderId.
        "d-stall=page refused",
        "d-incumbent=1",
        "d-resume=applied 22:0:0 1011:0:0 2029:1:0",
        "c-support=applied 22:0:0 1011:0:0 2034:5:4",
        // A member with blocked streams halts the members after it: Settlement's
        // halts Platform Operations, then Payments' halts both.
        "c-settlement=applied 22:0:0 1013:2:1",
        "c-payments=applied 25:3:2",
        'c-blocked=[["payments.payment-d3",0],["payments.payment-w4",1],["support.support-request-sup_1",0],["support.support-request-sup_6",1],["support.support-request-sup_7",0],["support.support-request-sup_8",0],["settlement.protection-coverage-c3",0]]',
        // Retrying a blocked stream on each member re-applies its fact, which still fails.
        "e-retry=still blocked",
        "e-retry=still blocked",
        "e-retry=still blocked",
        "e-retry-none=already resolved",
        "e-retry-foreign=retry refused",
        "e-retry-incumbent=still-blocked",
        "e-retry-incumbent=still-blocked",
        "e-retry-incumbent=still-blocked",
        // The native replay stops at the unported bind the incumbent applied on
        // handback; the incumbent at its blocked streams.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'settlement.settlement-support-hold-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

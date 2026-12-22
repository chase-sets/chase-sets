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
import { module as payments } from "../../../index";

const name = "payments_payment_runner_parity";
const identity = "payments-payment-projection";
const key = identity + ":payments:v1";
const leaseName = "projection-group:payments." + identity;
const eventTypes = [
  "payments.payment-authorized",
  "payments.payment-cancelled",
  "payments.payment-captured",
  "payments.payment-created",
  "payments.payment-disputed",
  "payments.payment-failed",
  "payments.payment-liability-shift-recorded",
  "payments.payment-refunded",
  "payments.payment.creation-recorded.v1",
  "payments.payment.provider-rejected.v1",
];
const roles = ["payment_source_reader", "payment_target_writer", "payment_lease_writer"] as const;
const schemas = [
  "payment_events",
  "payment_native",
  "payment_control",
  "payment_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PAYMENTS_PAYMENT_RUNNER_URL,
    marker = process.env.PAYMENTS_PAYMENT_RUNNER_MARKER,
    binary = process.env.PAYMENTS_PAYMENT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_PAYMENT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_payment_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_payment_runner_parity$/u.test(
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
    throw new Error("invalid payments payment runner fixture");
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
          [name, "payments-payment-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(payments));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO payment_source_reader",
  );
  // A pass writes payment pages and their order links; the reset truncates both
  // and clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE,TRUNCATE ON payments_payment_pages,payments_payment_orders TO payment_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO payment_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO payment_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO payment_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO payment_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Payments' own payment subscription from its handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = payments.createServices(createProjectionAwarePool(target), {});
  const sets = payments.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("payments", target, source, {
    subscriptionName: "payments." + identity,
    handlerKind: "projection",
    sourceContextName: "payments",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["payments."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("payments", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (payments.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "payments",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...payments, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the payment lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='payments' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
const parsePage = (text: string) => JSON.parse(text) as Record<string, unknown>;
// Every column of both tables as the server's JSON text, so numeric scale, jsonb rendering and
// timestamptz normalization are the stored ones; updated_at comes from the fact.
async function pages(db: PgQueryable) {
  return {
    pages: (
      await db.query("SELECT to_jsonb(p)::text AS page FROM payments_payment_pages p ORDER BY payment_id")
    ).rows.map((row) => String(row.page)),
    orders: (
      await db.query("SELECT payment_id,order_id FROM payments_payment_orders ORDER BY payment_id,order_id")
    ).rows.map((row) => row.payment_id + ":" + row.order_id),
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
  const dir = await mkdtemp(join(tmpdir(), "payment-runner-"));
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
        if (!(await done)) throw new Error("payment runner exited without receipt");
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
  "replays stored payment facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing payment fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_payment_fixture",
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
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
      const stream = (id: string) => "payments.payment-" + id;
      const payment = (type: string, id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "payments.payment" + type, { paymentId: id, ...data } as JsonObject);
      const creation = (id: string, extra: Record<string, unknown> = {}) => ({
        buyerAccountId: "acc_buyer",
        orderIds: ["ord_" + id],
        amount: "12.50",
        balanceCreditAmount: "0.00",
        processorAmount: "12.50",
        marketplaceSalesFeeAmount: "0.50",
        marketplaceCheckoutFeeAmount: "0.25",
        sellerNetAmount: "11.75",
        currencyCode: "usd",
        processorName: "stripe",
        processorPaymentReference: "pi_" + id,
        processorClientSecret: "fixture",
        processorStatus: "requires_payment_method",
        sourceContext: null,
        sourceReferenceId: null,
        createdAt: at,
        ...extra,
      });
      const created = (id: string, extra: Record<string, unknown> = {}, streamId = stream(id)) =>
        payment("-created", id, creation(id, extra), streamId);
      const ts = (db = inc, c = otherControl, owner = "payment-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "payment-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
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
      const page = async (id: string) => (await pages(native)).pages.map(parsePage).find((p) => p.payment_id === id);
      const linked = async (id: string) =>
        (await pages(native)).orders.filter((o) => o.startsWith(id + ":")).map((o) => o.slice(id.length + 1));

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Created with every member, then authorized, captured, partially and
        // fully refunded, and disputed.
        await created("pay_a", {
          orderIds: ["ord_1", "ord_2", "ord_1"],
          orderRefundCaps: [{ orderId: "ord_1", amount: "10.00" }],
          balanceCreditAmount: "1.00",
          marketplaceCheckoutFeePolicyVersion: "v1",
          marketplaceCheckoutFeeQuoteFingerprint: "fp_1",
          paymentMethodCategory: "card",
          savedCheckoutInstrumentId: "ins_1",
          sellerPayoutAmount: "11.25",
          sellerPayouts: [{ sellerAccountId: "acc_seller", amount: "11.25" }],
          processorPaymentKind: "checkout-session",
          processorRedirectUrl: "https://example.test/pay",
          threeDSecureRequest: "any",
          threeDSecureReasonCodes: ["high-value"],
          sourceContext: "checkout",
          sourceReferenceId: "chk_1",
        });
        await payment("-authorized", "pay_a", { processorStatus: "requires_capture", authorizedAt: day(2) });
        await payment("-liability-shift-recorded", "pay_a", {
          status: "shifted",
          authenticationResult: "authenticated",
          radarRiskLevel: null,
          recordedAt: day(2),
        });
        await payment("-captured", "pay_a", { processorStatus: "succeeded", capturedAt: day(3) });
        const refundOf = (refundedAmount: unknown, refundedAt: string, refundedOrderAmounts?: unknown) => ({
          processorStatus: "succeeded",
          refundedAmount,
          refundedAt,
          refundedOrderAmounts,
        });
        await payment("-refunded", "pay_a", refundOf("2.50", day(4), [{ orderId: "ord_1", amount: "2.50" }]));
        // The same source again under another payment: its page is refused and
        // its order links with it, so later facts for it write nothing.
        await created("pay_b", { sourceContext: "checkout", sourceReferenceId: "chk_1" });
        await payment("-captured", "pay_b", { processorStatus: "succeeded", capturedAt: day(3) });
        // Recorded before its provider attempt, then created, which replaces
        // the order links; numbers bind through String and lists that are not
        // arrays are empty.
        await payment(".creation-recorded.v1", "pay_c", creation("pay_c", { orderIds: ["ord_old", "ord_kept"] }));
        await created("pay_c", { orderIds: ["ord_kept", "ord_new"], amount: 12.5, orderRefundCaps: "none" });
        // A provider refusal with no reference, and one with it.
        await payment(".creation-recorded.v1", "pay_d", creation("pay_d"));
        await payment(".provider-rejected.v1", "pay_d", { rejectedAt: day(2) });
        await payment(".creation-recorded.v1", "pay_e", creation("pay_e"));
        await payment(".provider-rejected.v1", "pay_e", { rejectedAt: day(2), processorPaymentReference: "pi_e" });
        // A failure cleared by a capture, a cancellation, a full refund at
        // another scale, and a dispute.
        const failure = {
          processorStatus: "requires_payment_method",
          failureCode: "card_declined",
          failureMessage: "Declined",
          failedAt: day(2),
        };
        await created("pay_f");
        await payment("-failed", "pay_f", failure);
        await payment("-captured", "pay_f", { processorStatus: "succeeded", capturedAt: day(3) });
        await payment("-refunded", "pay_f", refundOf(12.5, day(4), { orderId: "ord_pay_f" }));
        // A full refund recorded before cumulative tracking has only its amount.
        await created("pay_l");
        await payment("-captured", "pay_l", { processorStatus: "succeeded", capturedAt: day(3) });
        await payment("-refunded", "pay_l", { processorStatus: "succeeded", refundedAt: day(4), amount: "12.50" });
        await created("pay_g", { orderIds: [] });
        await payment("-cancelled", "pay_g", { cancelledAt: "2026-12-02T02:00:00+02:00" });
        await created("pay_h", { orderIds: ["ord_h", 7] });
        await payment("-disputed", "pay_h", {
          processorStatus: "disputed",
          disputeStatus: "needs_response",
          disputeMessage: null,
          disputedAt: day(5),
        });
        // The version guards: the same payment on another stream at a lower
        // version is passed over, and a fact for a payment with no page
        // writes nothing.
        await payment("-cancelled", "pay_a", { cancelledAt: day(6) }, stream("pay_a_other"));
        await payment("-captured", "pay_none", { processorStatus: "succeeded", capturedAt: day(3) });
        // A fact outside the prefix and another type are passed over.
        await created("pay_z", {}, "paymentz.payment-pay_z");
        await appendTo(stream("pay_a"), "payments.payment-viewed", { at } as JsonObject);
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("pay_a")).toMatchObject({
          status: "partially-refunded",
          processor_payment_kind: "checkout-session",
          seller_payout_amount: 11.25,
          order_refund_caps: [{ orderId: "ord_1", amount: "10.00" }],
          order_refunded_amounts: [{ orderId: "ord_1", amount: "2.50" }],
          liability_shift_status: "shifted",
          liability_shift_radar_risk_level: null,
        });
        expect(await linked("pay_a")).toEqual(["ord_1", "ord_2"]);
        expect(await page("pay_b")).toBeUndefined();
        expect(await linked("pay_b")).toEqual([]);
        expect(await page("pay_c")).toMatchObject({
          status: "pending-confirmation",
          processor_payment_kind: "payment-intent",
          seller_payout_amount: 11.75,
          order_refund_caps: [],
        });
        expect(await linked("pay_c")).toEqual(["ord_kept", "ord_new"]);
        expect(await page("pay_d")).toMatchObject({
          status: "failed",
          failure_code: "payment_creation_rejected",
          processor_client_secret: null,
          processor_payment_kind: null,
        });
        expect(await page("pay_e")).toMatchObject({
          processor_payment_kind: "payment-intent",
          processor_payment_reference: "pi_e",
        });
        expect(await page("pay_f")).toMatchObject({
          status: "refunded",
          failure_code: null,
          order_refunded_amounts: [],
        });
        expect(await page("pay_l")).toMatchObject({ status: "refunded", refunded_amount: 12.5 });
        expect(await page("pay_g")).toMatchObject({ status: "cancelled" });
        expect(await linked("pay_g")).toEqual([]);
        expect(await page("pay_h")).toMatchObject({ status: "disputed", failure_code: "needs_response" });
        expect(await page("pay_none")).toBeUndefined();
        expect(await page("pay_z")).toBeUndefined();
        console.info("a: every statement, source conflicts, order links, binds, guards and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await payment("-refunded", "pay_a", refundOf("12.50", day(7)));
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "payment-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payment-incumbent" });
        await payment("-cancelled", "pay_c", { cancelledAt: day(7) });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payment-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO payments_payment_pages (payment_id,buyer_account_id,amount,marketplace_sales_fee_amount,marketplace_checkout_fee_amount,seller_net_amount,currency_code,processor_name,processor_status,status,created_at,updated_at) VALUES ('pay_stray','acc_1',1,0,0,1,'usd','stripe','requested','failed',now(),now())",
          );
          await db.query("INSERT INTO payments_payment_orders VALUES ('pay_stray','ord_stray')");
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "payment-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await page("pay_stray")).toBeUndefined();
        expect(await linked("pay_stray")).toEqual([]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE payment_dependent (payment_id text REFERENCES payments_payment_pages (payment_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pages(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE payment_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // Only PostgreSQL rejects these statements: a missing payment id, order
        // ids that are missing, null, scalar or hold a null, an amount that is
        // not numeric or overflows numeric(12,2), a time that is not a
        // timestamp, a refund with no time or amount. Each quarantines its
        // stream on both sides, and later facts on it are deferred while
        // another stream moves.
        await created("pay_q1", { paymentId: undefined });
        await created("pay_q2", { orderIds: undefined });
        await payment("-captured", "pay_q2", { processorStatus: "succeeded", capturedAt: day(3) });
        await created("pay_q3", { orderIds: null });
        await created("pay_q4", { orderIds: "ord_1" });
        await created("pay_q5", { orderIds: ["ord_1", null] });
        await created("pay_q6", { amount: "abc" });
        await created("pay_q7", { sellerNetAmount: 1e21 });
        await created("pay_q8", { createdAt: "soon" });
        await payment("-captured", "pay_g", { processorStatus: "succeeded" });
        await payment("-refunded", "pay_h", refundOf(undefined, day(4)));
        await payment("-authorized", "pay_a", { processorStatus: "again", authorizedAt: day(8) });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("pay_q4") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "payment-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("pay_q4"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // Binds this port does not build stall the native group without
        // writing: an array and an object secret, and an array payment method.
        // The incumbent applies each on handback.
        const stalls: [string, string, Record<string, unknown>][] = [
          ["c", "pay_s1", { processorClientSecret: ["a", "b,c"] }],
          ["o", "pay_s2", { processorClientSecret: { code: "r" } }],
          ["r", "pay_s3", { paymentMethodCategory: ["card"] }],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, id, data] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const position = await created(id, data);
          stalledAt[label] = position;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the page unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await page(id)).toBeUndefined();
          note(label + "-incumbent", String((await ts(native, control, "payment-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page("pay_s1")).toMatchObject({ processor_client_secret: '{"a","b,c"}' });
        expect(await page("pay_s2")).toMatchObject({ processor_client_secret: '{"code":"r"}' });
        expect(await page("pay_s3")).toMatchObject({ payment_method_category: '{"card"}' });
        console.info("c, o, r: unported binds stall the native group; the incumbent applies them on handback");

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
        await leased(otherControl, "payment-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        const unported = ["pay_s1", "pay_s2", "pay_s3"];
        const incumbentPages = await pages(inc);
        expect(await pages(native)).toEqual({
          pages: incumbentPages.pages.filter((p) => !unported.includes(String(parsePage(p).payment_id))),
          orders: incumbentPages.orders.filter((o) => !unported.includes(o.split(":")[0]!)),
        });
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams and unported facts");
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
  "d=applied 42 12",
  'd-blocked=[["payments.payment-pay_g",0],["payments.payment-pay_h",0],["payments.payment-pay_q1",0],["payments.payment-pay_q2",1],["payments.payment-pay_q3",0],["payments.payment-pay_q4",0],["payments.payment-pay_q5",0],["payments.payment-pay_q6",0],["payments.payment-pay_q7",0],["payments.payment-pay_q8",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 43 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 44 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 45 0",
  "e-steps=reset,recovery database error",
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'payments.payments-payment-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
];

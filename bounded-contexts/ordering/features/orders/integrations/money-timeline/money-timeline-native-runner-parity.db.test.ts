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
import { module as orderingModule } from "../../../../index";

const name = "ordering_money_timeline_runner_parity";
const projection = "ordering-order-money-timeline-projection";
// The group's members in manifest order.
const keys = [
  projection + ":payments:v1",
  projection + ":platform-operations:v1",
  projection + ":settlement:v1",
] as const;
const leaseName = "projection-group:ordering." + projection;
// Payments, Platform Operations and Settlement facts live in separate source schemas, each with its own reader.
const roles = [
  "money_payments_reader",
  "money_target_writer",
  "money_lease_writer",
  "money_support_reader",
  "money_settlement_reader",
] as const;
const schemas = [
  "money_payments_events",
  "money_native",
  "money_control",
  "money_support_events",
  "money_settlement_events",
  "money_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const owned = [
  "ordering_order_refund_timeline_pages",
  "ordering_order_refund_totals",
  "ordering_order_support_money_pages",
  "ordering_order_hold_reconciliations",
] as const;

function configuration() {
  const url = process.env.ORDERING_MONEY_TIMELINE_RUNNER_URL,
    marker = process.env.ORDERING_MONEY_TIMELINE_RUNNER_MARKER,
    binary = process.env.ORDERING_MONEY_TIMELINE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_MONEY_TIMELINE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_money_timeline_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_money_timeline_runner_parity$/u.test(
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
    throw new Error("invalid money timeline runner fixture");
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
          [name, "ordering-money-timeline-runner-parity:" + marker, roles, major],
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
  const [paySource, native, control, supportSource, settleSource, inc, otherControl] = schemas.map((schema) =>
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
  for (const events of [paySource, supportSource, settleSource])
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Platform Operations positions start at 1001 and Settlement at 2001, so each checkpoint names the source its member read.
  await supportSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  await settleSource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 2001");
  // Ordering's full schema: the group's four tables are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(orderingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [events, reader] of [
    [paySource, "money_payments_reader"],
    [supportSource, "money_support_reader"],
    [settleSource, "money_settlement_reader"],
  ] as const)
    await events.query("GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO " + reader);
  // The writer owns only the group's tables and the subscription runtime.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${owned.join(",")} TO money_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO money_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO money_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO money_lease_writer",
  );
  return { paySource, supportSource, settleSource, native, control, inc, otherControl, passwords };
}

type Sources = {
  payments: PgTransactionalPool;
  "platform-operations": PgTransactionalPool;
  settlement: PgTransactionalPool;
};
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const matches = orderingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual(["payments", "platform-operations", "settlement"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("ordering", target, sources[s.sourceContextName as keyof Sources], s),
  );
  const groups = orderingModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...orderingModule,
          eventSubscriptions: orderingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the money timeline lease");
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
// Every column of the four tables, amounts and times as the server renders them.
async function rows(db: PgQueryable) {
  return {
    refunds: (
      await db.query(
        `SELECT refund_id,order_id,payment_id,amount::text AS amount,currency_code,status,requested_at::text AS requested_at,
          issued_at::text AS issued_at,failed_at::text AS failed_at,last_stream_version
          FROM ordering_order_refund_timeline_pages ORDER BY refund_id,order_id`,
      )
    ).rows,
    totals: (
      await db.query(
        "SELECT order_id,refunded_amount::text AS refunded_amount,currency_code,refunded_at::text AS refunded_at FROM ordering_order_refund_totals ORDER BY order_id",
      )
    ).rows,
    support: (
      await db.query(
        `SELECT support_request_id,order_id,buyer_account_id,seller_account_id,flow_type,status,resolution_type,
          refund_amount::text AS refund_amount,active_hold,opened_at::text AS opened_at,resolved_at::text AS resolved_at,
          released_at::text AS released_at,last_stream_version
          FROM ordering_order_support_money_pages ORDER BY support_request_id`,
      )
    ).rows,
    reconciliations: (
      await db.query(
        "SELECT support_request_id,reconciled_at::text AS reconciled_at,last_stream_version FROM ordering_order_hold_reconciliations ORDER BY support_request_id",
      )
    ).rows,
  };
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
  const dir = await mkdtemp(join(tmpdir(), "money-timeline-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [payments, target, control, support, settlementSource] = roles.map((role, i) => {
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
            support,
            settlement: settlementSource,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("money timeline runner exited without receipt");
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
  "replays all three stored subscriptions of the money timeline group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing money timeline fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { paySource, supportSource, settleSource, native, control, inc, otherControl } = fixture;
      const sources = { payments: paySource, "platform-operations": supportSource, settlement: settleSource };
      const stores = {
        payments: createPostgresEventStore({ pool: paySource }),
        support: createPostgresEventStore({ pool: supportSource }),
        settlement: createPostgresEventStore({ pool: settleSource }),
      };
      const context = {
        tenantId: "tnt_money_timeline_fixture",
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
      const refund = (stream: string, kind: string, payload: JsonObject) =>
        append("payments", "payments.refund-" + stream, "payments.refund-" + kind, payload);
      const request = (stream: string, orderIds: unknown, hour: number, payload: JsonObject = {}) =>
        refund(stream, "requested", {
          refundId: stream,
          paymentId: "pay_" + stream,
          orderIds: orderIds as string[],
          amount: "12.50",
          currencyCode: "usd",
          requestedAt: at(hour),
          ...payload,
        });
      const refunded = (stream: string, payload: JsonObject) =>
        append("payments", "payments.payment-" + stream, "payments.payment-refunded", payload);
      const support = (id: string, kind: string, payload: JsonObject) =>
        append("support", "support.support-request-" + id, "support.support-request." + kind, payload);
      const open = (id: string, hour: number, payload: JsonObject = {}) =>
        support(id, "opened", {
          supportRequestId: id,
          orderId: "ord_" + id,
          buyerAccountId: "acc_buyer",
          sellerAccountId: "acc_seller",
          flowType: "item-not-received",
          status: "opened",
          openedAt: at(hour),
          ...payload,
        });
      const resolve = (id: string, resolution: unknown) =>
        support(id, "resolved", { supportRequestId: id, resolution: resolution as JsonObject });
      const coverage = (stream: string, id: unknown, hour: number, payload: JsonObject = {}) =>
        append("settlement", "settlement.protection-coverage-" + stream, "settlement.protection-coverage.settled.v1", {
          supportRequestId: id as string,
          occurredAt: at(hour),
          ...payload,
        });
      const ts = (db = inc, c = otherControl, owner = "money-timeline-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "money-timeline-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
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
        await leased(otherControl, "money-timeline-incumbent", (ctx) =>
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

        // Refund requests for one order (with its amount) and two (without),
        // issued and failed later on their streams, an issue for an unknown
        // refund, cumulative totals from either list with an older total
        // ignored, and currencies trimmed, upper-cased and defaulted.
        await request("ref_1", ["ord_1"], 1, { currencyCode: " usd " });
        await request("ref_2", ["ord_2", 3], 1, { amount: "20.00", currencyCode: null });
        await request("ref_3", ["ord_4"], 1, { amount: 7.5, currencyCode: "\uFEFFeur\u00A0" });
        await request("ref_4", [], 1, { currencyCode: "\u0085x" });
        await refund("ref_1", "issued", { refundId: "ref_1", issuedAt: at(2) });
        await refund("ref_2", "failed", { refundId: "ref_2", failedAt: at(2) });
        await refund("ref_9", "issued", { refundId: "ref_9", issuedAt: at(2) });
        await refunded("pay_1", {
          refundedOrderAmounts: [{ orderId: "ord_1", amount: "12.50" }],
          orderRefundAmounts: [{ orderId: "ord_x", amount: "1.00" }],
          currencyCode: "cad",
          refundedAt: at(3),
        });
        await refunded("pay_2", {
          refundedOrderAmounts: null,
          orderRefundAmounts: [{ orderId: "ord_2", amount: 5 }],
          refundedAt: at(4),
        });
        await refunded("pay_3", { refundedOrderAmounts: [{ orderId: "ord_1", amount: "1.00" }], refundedAt: at(2) });
        await refunded("pay_4", { refundedAt: at(5) });
        // A refund resolution keeps its hold through closing, a replacement
        // releases it, a cancellation releases it, a string resolution reads
        // as none, an update for an unknown request, and a reconciliation
        // before its request with an older one ignored.
        await open("sup_1", 1);
        await resolve("sup_1", { resolutionType: "full-refund", refundAmount: "12.50", resolvedAt: at(2) });
        await support("sup_1", "closed", { supportRequestId: "sup_1", closedAt: at(3) });
        await open("sup_2", 1, { openedAt: "2026-12-01T01:00:00+02:00" });
        await resolve("sup_2", { resolutionType: "replacement", refundAmount: null, resolvedAt: at(4) });
        await support("sup_2", "closed", { supportRequestId: "sup_2", closedAt: at(5) });
        await open("sup_3", 2);
        await support("sup_3", "cancelled", { supportRequestId: "sup_3", cancelledAt: at(3) });
        await open("sup_4", 2);
        await resolve("sup_4", "full-refund");
        await support("sup_9", "closed", { supportRequestId: 9, closedAt: at(3) });
        await coverage("c1", "sup_5", 3);
        await coverage("c2", "sup_5", 2);
        await coverage("c3", "sup_1", 4);
        await open("sup_5", 2);
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.refunds.map((r) => [r.refund_id, r.order_id, r.amount, r.currency_code, r.status])).toEqual([
          ["ref_1", "ord_1", "12.50", "USD", "issued"],
          ["ref_2", "3", null, "USD", "failed"],
          ["ref_2", "ord_2", null, "USD", "failed"],
          ["ref_3", "ord_4", "7.50", "EUR", "requested"],
        ]);
        expect(a.totals.map((t) => [t.order_id, t.refunded_amount, t.currency_code])).toEqual([
          ["ord_1", "12.50", "CAD"],
          ["ord_2", "5.00", "USD"],
        ]);
        const sup = Object.fromEntries(a.support.map((r) => [r.support_request_id, r]));
        expect(sup.sup_1).toMatchObject({ status: "closed", active_hold: true, released_at: null });
        expect(sup.sup_2).toMatchObject({ status: "closed", active_hold: false, resolution_type: "replacement" });
        expect(sup.sup_3).toMatchObject({ status: "cancelled", active_hold: false });
        expect(sup.sup_4).toMatchObject({ status: "resolved", active_hold: false, resolution_type: null });
        expect(a.reconciliations.map((r) => r.support_request_id)).toEqual(["sup_1", "sup_5"]);
        console.info("a: refunds, totals, support money pages and reconciliations across the three members");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await request("ref_5", ["ord_5"], 6);
        await open("sup_6", 6);
        await coverage("c4", "sup_6", 6);
        note("b-incumbent", String((await ts(native, control, "money-timeline-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "money-timeline-incumbent",
          "money-timeline-incumbent",
          "money-timeline-incumbent",
        ]);
        await ts();
        await refund("ref_5", "issued", { refundId: "ref_5", issuedAt: at(7) });
        await resolve("sup_6", { resolutionType: "partial-refund", refundAmount: "2.00", resolvedAt: at(7) });
        await coverage("c5", "sup_6", 8);
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "money-timeline-native",
          "money-timeline-native",
          "money-timeline-native",
        ]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // Support decides a disputed return. A part takes the place of the
        // agreed amount, none leaves nothing to refund and lifts the hold, and
        // a full one keeps both. An outcome nobody knows and an amount that is
        // none keep what was there, a second decision counts, one for an
        // unknown request does not, and a case may close after it.
        const decide = (id: string, outcome: string, refundAmount: string | null, hour = 9) =>
          support(id, "return-decided", {
            supportRequestId: id,
            orderId: "ord_" + id,
            outcome,
            refundAmount,
            reason: "Seen on the pictures",
            decidedAt: at(hour),
            decidedByAccountId: "acc_support",
          });
        const decided = {
          dec_part: ["part", "4.00"],
          dec_none: ["none", null],
          dec_full: ["full", null],
          dec_odd: ["half", null],
          dec_twice: ["part", "3.00"],
          dec_open: null,
        } as const;
        for (const id of Object.keys(decided)) {
          await open(id, 7);
          await resolve(id, { resolutionType: "return-for-refund", refundAmount: "9.00", resolvedAt: at(8) });
          await support(id, "return-condition-disputed", { supportRequestId: id, disputedAt: at(8) });
        }
        for (const [id, decision] of Object.entries(decided)) if (decision) await decide(id, ...decision);
        await decide("dec_twice", "none", null, 10);
        await decide("dec_unknown", "none", null);
        await support("dec_part", "closed", { supportRequestId: "dec_part", closedAt: at(11) });
        await support("dec_none", "closed", { supportRequestId: "dec_none", closedAt: at(11) });
        note("d", await probe());
        await ts();
        await parity();
        const money = (await rows(native)).support.filter((r) => String(r.support_request_id).startsWith("dec_"));
        expect(money.map((r) => [r.support_request_id, r.refund_amount, r.active_hold])).toEqual([
          ["dec_full", "9.00", true],
          ["dec_none", "0.00", false],
          ["dec_odd", "9.00", true],
          ["dec_open", "9.00", true],
          ["dec_part", "4.00", true],
          ["dec_twice", "0.00", false],
        ]);
        console.info("d: what support decided on a return");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay all three subscriptions to the incumbent's
        // rows, then settle revision 1, as the incumbent's own sync does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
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
        await leased(otherControl, "money-timeline-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays all three subscriptions");

        // A request id bound as an array stalls the last member after Payments
        // and Platform Operations committed their pages; the incumbent applies it.
        const before = await checkpoints(native);
        await request("ref_6", ["ord_6"], 9);
        await open("sup_7", 9);
        await coverage("c6", ["sup_7"], 9);
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        // Checkpoints sort payments, platform-operations, settlement.
        expect(Number(stalled[0]!.pos)).toBeGreaterThan(Number(before[0]!.pos));
        expect(Number(stalled[1]!.pos)).toBeGreaterThan(Number(before[1]!.pos));
        expect(stalled[2]!.pos).toEqual(before[2]!.pos);
        note("d-incumbent", String((await ts(native, control, "money-timeline-incumbent")).processed));
        await coverage("c7", "sup_7", 10);
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: the last member's stall keeps the earlier members' pages and hands back");

        // Reads that throw and PostgreSQL's rejections quarantine the same
        // streams on both, deferring a later fact on a quarantined stream. A
        // member with blocked streams halts the later members, so each source's
        // refusals follow the later members': Settlement first.
        await coverage("c8", "sup_7", 11, { occurredAt: "not a time" });
        await coverage("c8", "sup_7", 12);
        await coverage("c9", null, 11);
        note("c-settlement", await probe());
        await ts();
        await parity();
        await resolve("sup_1", null);
        await open("sup_8", 11, { orderId: null });
        await open("sup_10", 11, { openedAt: "not a time" });
        await support("sup_10", "cancelled", { supportRequestId: "sup_10", cancelledAt: at(12) });
        await coverage("c10", "sup_8", 12);
        note("c-support", await probe());
        await ts();
        await parity();
        await refund("ref_7", "requested", { refundId: "ref_7", paymentId: "pay_7", requestedAt: at(11) });
        await refund("ref_7", "issued", { refundId: "ref_7", issuedAt: at(12) });
        await refunded("pay_5", { refundedOrderAmounts: [null], refundedAt: at(11) });
        await request("ref_8", ["ord_8"], 11, { requestedAt: "not a time" });
        await refunded("pay_6", { refundedOrderAmounts: [{ orderId: "ord_9", amount: "x" }], refundedAt: at(11) });
        await open("sup_11", 12);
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
          ["payments.refund-ref_7", keys[0]],
          ["support.support-request-sup_1", keys[1]],
          ["settlement.protection-coverage-c8", keys[2]],
        ] as const;
        for (const [stream, key] of blocked) note("e-retry", await probe({ retry: stream, checkpoint: key }));
        note("e-retry-none", await probe({ retry: "payments.refund-ref_1", checkpoint: keys[0] }));
        note("e-retry-foreign", await probe({ retry: "payments.refund-ref_7", checkpoint: "other:payments:v1" }));
        for (const [stream, key] of blocked)
          note(
            "e-retry-incumbent",
            (
              await leased(otherControl, "money-timeline-incumbent", (ctx) =>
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
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, Payments, Platform Operations then Settlement.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0",
        "a=applied 11:11:0 1012:12:0 2003:3:0",
        "b-incumbent=3",
        "b-native=applied 13:1:0 1014:1:0 2005:1:0",
        // A lost marker resets and replays all three members in one step and settles,
        // as the incumbent's sync does; an operator rebuild does the same.
        "f-steps=reset,completed 13:13:0 1014:14:0 2005:5:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 13:0:0 1014:0:0 2005:0:0",
        "g-steps=reset,completed 13:13:0 1014:14:0 2005:5:0",
        "g-after=applied 13:0:0 1014:0:0 2005:0:0",
        // The Settlement member refuses its page on the array supportRequestId.
        "d-stall=page refused",
        "d-incumbent=1",
        "d-resume=applied 14:0:0 1015:0:0 2007:1:0",
        "c-settlement=applied 14:0:0 1015:0:0 2010:3:2",
        // A member with blocked streams halts the members after it: Platform
        // Operations' halts Settlement, then Payments' halts both.
        "c-support=applied 14:0:0 1019:4:3",
        "c-payments=applied 19:5:4",
        'c-blocked=[["payments.payment-pay_5",0],["payments.payment-pay_6",0],["payments.refund-ref_7",1],["payments.refund-ref_8",0],["support.support-request-sup_1",0],["support.support-request-sup_10",1],["support.support-request-sup_8",0],["settlement.protection-coverage-c8",1],["settlement.protection-coverage-c9",0]]',
        // Retrying a blocked stream on each member re-applies its fact, which still fails.
        "e-retry=still blocked",
        "e-retry=still blocked",
        "e-retry=still blocked",
        "e-retry-none=already resolved",
        "e-retry-foreign=retry refused",
        "e-retry-incumbent=still-blocked",
        "e-retry-incumbent=still-blocked",
        "e-retry-incumbent=still-blocked",
        // Neither rebuild completes: the native replay refuses and the incumbent
        // stops at its blocked streams.
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'ordering.ordering-order-money-timeline-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

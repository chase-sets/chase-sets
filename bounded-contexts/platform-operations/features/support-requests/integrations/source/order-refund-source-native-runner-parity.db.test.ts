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
import { module as platformOperations } from "../../../../index";
import { getSupportOrderRefundBasis } from "../../read-model/order-refund";
import { supportSourceProjectionSchemaSql } from "./source-schema";

const name = "order_refund_source_runner_parity";
const projection = "support-order-refund-source-projection";
const keys = [projection + ":ordering:v1", projection + ":payments:v1"] as const;
const leaseName = "projection-group:platform-operations." + projection;
// Ordering and Payments facts live in separate source schemas, each with its own reader.
const roles = [
  "refund_source_reader",
  "refund_target_writer",
  "refund_lease_writer",
  "refund_payments_reader",
] as const;
const schemas = [
  "refund_events",
  "refund_native",
  "refund_control",
  "refund_payments_events",
  "refund_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const owned = ["support_order_refund_sources", "support_order_refund_payments"] as const;

function configuration() {
  const url = process.env.SUPPORT_REFUND_RUNNER_URL,
    marker = process.env.SUPPORT_REFUND_RUNNER_MARKER,
    binary = process.env.SUPPORT_REFUND_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_REFUND_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/order_refund_source_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/order_refund_source_runner_parity$/u.test(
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
    throw new Error("invalid order refund source runner fixture");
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
          [name, "refund-runner-parity:" + marker, roles, major],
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
  const [source, native, control, paySource, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [source, paySource]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Payments positions start past any Ordering position, so each checkpoint names the source its member read.
  await paySource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql({ schemaSql: supportSourceProjectionSchemaSql }));
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO refund_source_reader",
  );
  await paySource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO refund_payments_reader",
  );
  // The writer owns only the group's two tables and the subscription runtime.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${owned.join(",")} TO refund_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO refund_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO refund_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO refund_lease_writer",
  );
  return { source, paySource, native, control, inc, otherControl, passwords };
}

type Sources = { ordering: PgTransactionalPool; payments: PgTransactionalPool };
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["ordering", "payments"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("platform-operations", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "platform-operations",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...platformOperations,
          eventSubscriptions: platformOperations.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: platformOperations.projectionGroups?.filter((g) => g.projectionName === projection),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the order refund source lease");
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
async function rows(db: PgQueryable) {
  return {
    orders: (
      await db.query(
        `SELECT order_id,line_ids,item_subtotal_amount::text AS subtotal,sales_tax_amount::text AS tax,
          taxable_amount::text AS taxable,total_amount::text AS total FROM support_order_refund_sources ORDER BY order_id`,
      )
    ).rows,
    payments: (
      await db.query(
        `SELECT payment_id,order_id,paid_amount::text AS paid,captured_at::text AS captured,refunded_amount::text AS refunded
          FROM support_order_refund_payments ORDER BY payment_id,order_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "refund-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control, payments] = roles.map((role, i) => {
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
          JSON.stringify({ ordering: source, payments, target, control, marker: config.marker, ...input }),
        );
        if (!(await done)) throw new Error("order refund source runner exited without receipt");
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
  "replays both stored subscriptions of the order refund source group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing order refund source fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, paySource, native, control, inc, otherControl } = fixture;
      const sources = { ordering: source, payments: paySource };
      const store = createPostgresEventStore({ pool: source });
      const payStore = createPostgresEventStore({ pool: paySource });
      const context = {
        tenantId: "tnt_refund_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function publish(order: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId: "ordering.order-" + order,
          expectedVersion: "any",
          context,
          events: [{ eventType: "ordering.order.created", payload }],
        });
        return Number(fact!.globalPosition);
      }
      async function pay(payment: string, kind: "created" | "captured" | "refunded", payload: JsonObject) {
        const [fact] = await payStore.appendToStream({
          streamId: "payments.payment-" + payment,
          expectedVersion: "any",
          context,
          events: [{ eventType: "payments.payment-" + kind, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const ordered = (orderId: string, subtotal: string, tax: string, total: string, more: JsonObject = {}) =>
        publish(orderId, {
          orderId,
          lines: [{ lineId: orderId + "_1" }, { lineId: orderId + "_2" }],
          itemSubtotalAmount: subtotal,
          salesTaxAmount: tax,
          taxSnapshot: { taxableAmount: subtotal },
          totalAmount: total,
          ...more,
        });
      const amounts = (entries: Record<string, string>) =>
        Object.entries(entries).map(([orderId, amount]) => ({ orderId, amount }));
      const created = (paymentId: string, caps: Record<string, string>, more: JsonObject = {}) =>
        pay(paymentId, "created", {
          paymentId,
          orderIds: Object.keys(caps),
          orderRefundCaps: amounts(caps),
          ...more,
        });
      const captured = (paymentId: string, orderIds: string[], capturedAt: string) =>
        pay(paymentId, "captured", { paymentId, orderIds, capturedAt });
      const refunded = (paymentId: string, orderIds: string[], refundedOrderAmounts: Record<string, string>) =>
        pay(paymentId, "refunded", {
          paymentId,
          orderIds,
          refundedOrderAmounts: amounts(refundedOrderAmounts),
        });
      const ts = (db = inc, c = otherControl, owner = "refund-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "refund-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        // What Support reads from the rows and their state.
        for (const order of ["ord_a", "ord_b", "ord_c", "ord_old", "ord_none", "ord_bad"])
          expect(await getSupportOrderRefundBasis(native, order)).toEqual(await getSupportOrderRefundBasis(inc, order));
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
        await leased(otherControl, "refund-incumbent", (ctx) =>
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

        // Two orders paid at once and one paid again after its first payment, a refund
        // that grows, one that names no amount for an order, an order published once more
        // and one too old to say all its amounts.
        await ordered("ord_a", "10", "0.8", "14.80");
        await ordered("ord_b", "20.00", "1.60", " 25.6 ");
        await ordered("ord_c", "5", "0", "5.00");
        await publish("ord_old", {
          orderId: "ord_old",
          lines: [null, { lineId: 3 }, { lineId: "l" }],
          totalAmount: "-1",
        });
        await created("pay_1", { ord_a: "14.80", ord_b: "25.60" });
        await captured("pay_1", ["ord_a", "ord_b"], "2026-12-01T03:00:00.123Z");
        await created("pay_2", { ord_a: "15" }, { orderIds: ["ord_a", 7, null, "ord_c"] });
        await captured("pay_2", ["ord_a"], "2026-12-02T03:00:00.000+01:00");
        await refunded("pay_1", ["ord_a", "ord_b"], { ord_b: "2.5" });
        await refunded("pay_1", ["ord_a", "ord_b"], { ord_b: "25.60", ord_a: "x" });
        await created("pay_0", {}, { orderIds: "ord_a", currencyCode: "usd" });
        await ordered("ord_c", "6", "0.5", "6.50", { taxSnapshot: null });
        note("a", await probe());
        await ts();
        await parity();
        expect(await rows(native)).toEqual({
          orders: [
            {
              order_id: "ord_a",
              line_ids: ["ord_a_1", "ord_a_2"],
              subtotal: "10.00",
              tax: "0.80",
              taxable: "10.00",
              total: "14.80",
            },
            {
              order_id: "ord_b",
              line_ids: ["ord_b_1", "ord_b_2"],
              subtotal: "20.00",
              tax: "1.60",
              taxable: "20.00",
              total: "25.60",
            },
            {
              order_id: "ord_c",
              line_ids: ["ord_c_1", "ord_c_2"],
              subtotal: "6.00",
              tax: "0.50",
              taxable: null,
              total: "6.50",
            },
            { order_id: "ord_old", line_ids: ["l"], subtotal: null, tax: null, taxable: null, total: null },
          ],
          payments: [
            {
              payment_id: "pay_1",
              order_id: "ord_a",
              paid: "14.80",
              captured: "2026-12-01 03:00:00.123+00",
              refunded: null,
            },
            {
              payment_id: "pay_1",
              order_id: "ord_b",
              paid: "25.60",
              captured: "2026-12-01 03:00:00.123+00",
              refunded: "25.60",
            },
            {
              payment_id: "pay_2",
              order_id: "ord_a",
              paid: "15.00",
              captured: "2026-12-02 02:00:00+00",
              refunded: null,
            },
            { payment_id: "pay_2", order_id: "ord_c", paid: null, captured: null, refunded: null },
          ],
        });
        expect(await getSupportOrderRefundBasis(native, "ord_a")).toMatchObject({
          paidAmount: "15.00",
          refundedAmount: "0.00",
        });
        expect(await getSupportOrderRefundBasis(native, "ord_b")).toMatchObject({
          paidAmount: "25.60",
          refundedAmount: "25.60",
        });
        expect(await getSupportOrderRefundBasis(native, "ord_old")).toBeNull();
        expect(await getSupportOrderRefundBasis(native, "ord_none")).toBe("unknown");
        console.info("a: both subscriptions in order, amounts, captures and refunds");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        // Each source has a new fact, so the incumbent claims both checkpoints.
        await ordered("ord_d", "2", "0", "2");
        await refunded("pay_2", ["ord_a"], { ord_a: "3" });
        note("b-incumbent", String((await ts(native, control, "refund-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["refund-incumbent", "refund-incumbent"]);
        await ordered("ord_e", "8", "0", "8");
        await refunded("pay_2", ["ord_a"], { ord_a: "4" });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["refund-native", "refund-native"]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay both subscriptions to the incumbent's rows,
        // then settle revision 1, as the incumbent's own sync does.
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
        await leased(otherControl, "refund-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // An amount that is a number is none; ids that are numbers bind as their JavaScript
        // text. A capture at no time that is one poisons only that Payments stream.
        await publish("ord_n", { orderId: 12.5, lines: [], totalAmount: 3 });
        await pay("pay_5", "captured", { paymentId: "pay_5", orderIds: ["ord_a"], capturedAt: "soon" });
        await pay("pay_6", "created", {
          paymentId: 6,
          orderIds: ["12.5"],
          orderRefundCaps: [{ orderId: "12.5", amount: "3" }],
        });
        note("c", await probe());
        await ts();
        await parity();
        expect((await rows(native)).payments.filter((paid) => paid.order_id === "12.5")).toEqual([
          { payment_id: "6", order_id: "12.5", paid: "3.00", captured: null, refunded: null },
        ]);
        expect((await quarantine(native)).blocked.map((b) => [b.projection_key, b.stream_id])).toEqual([
          [keys[1], "payments.payment-pay_5"],
        ]);
        // An operator's retry of the poisoned Payments stream on each side
        // re-applies the same fact, which still fails; retry counts match. A
        // stream with nothing blocked, and a checkpoint outside the group, too.
        note("c-retry", await probe({ retry: "payments.payment-pay_5", checkpoint: keys[1] }));
        note("c-retry-none", await probe({ retry: "ordering.order-ord_a", checkpoint: keys[0] }));
        note("c-retry-foreign", await probe({ retry: "payments.payment-pay_5", checkpoint: "other:payments:v1" }));
        note(
          "c-retry-incumbent",
          (
            await leased(otherControl, "refund-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === keys[1])!
                .retryBlockedStream("payments.payment-pay_5", ctx),
            )
          ).state,
        );
        await parity();
        console.info("c: numbers bind as text and a capture at no time poisons Payments; retries match");

        // A payment id stored as an object stalls Payments after Ordering committed
        // its page; the lease is released and the incumbent applies the fact.
        const before = await checkpoints(native);
        await ordered("ord_s", "1", "0", "1");
        await pay("pay_7", "created", { paymentId: { id: 7 }, orderIds: ["ord_s"] });
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        expect(Number(stalled[0]!.pos)).toBeGreaterThan(Number(before[0]!.pos));
        expect(stalled[1]!.pos).toEqual(before[1]!.pos);
        note("d-incumbent", String((await ts(native, control, "refund-incumbent")).processed));
        await ts();
        await parity();
        console.info("d: a later member's stall keeps the earlier member's page and hands back");

        // A later holder's fencing token on the Payments checkpoint, on both
        // targets: each side's Payments member is refused its checkpoint save
        // and keeps the later holder's row, as the incumbent's stale-token
        // check does, while Ordering advances under the group lease. Rows and
        // the ledger written before the refused save match on both sides.
        const holder = async (db: PgQueryable) =>
          (
            await db.query<{ owner: string | null; token: string | null }>(
              `SELECT lease_owner_id AS owner, lease_fencing_token::text AS token FROM event_subscription_checkpoints
                WHERE checkpoint_key=$1`,
              [keys[1]],
            )
          ).rows[0]!;
        const take = (db: PgQueryable, owner: string | null, token: string | null) =>
          db.query(
            `UPDATE event_subscription_checkpoints SET lease_owner_id=$2, lease_fencing_token=$3::bigint
              WHERE checkpoint_key=$1`,
            [keys[1], owner, token],
          );
        const held = { native: await holder(native), inc: await holder(inc) };
        const before2 = await checkpoints(native);
        for (const db of [native, inc]) await take(db, "later-holder", "9000000000000");
        await ordered("ord_f", "4", "0", "4");
        await created("pay_8", { ord_f: "4" });
        note("d2-fenced", await probe());
        await expect(ts()).rejects.toThrow(/rejected stale lease fencing token/u);
        const after2 = await checkpoints(native);
        expect(Number(after2[0]!.pos)).toBeGreaterThan(Number(before2[0]!.pos));
        expect(after2[1]).toEqual({ ...before2[1], owner: "later-holder" });
        await parity();
        for (const [db, h] of [
          [native, held.native],
          [inc, held.inc],
        ] as const)
          await take(db, h.owner, h.token);
        note("d2-resume", await probe());
        await ts();
        await parity();
        console.info(
          "d2: a later holder's checkpoint token refuses only that member's checkpoint, as the incumbent does",
        );

        // Orders without an id quarantine their Ordering streams on both; the blocked order
        // stops the later Payments order.
        await publish("ord_bad", { orderId: null, lines: [] });
        await publish("ord_x", {});
        await created("pay_4", { ord_bad: "1" });
        note("e", await probe());
        await ts();
        await parity();
        note(
          "e-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.projection_key, b.stream_id])),
        );
        console.info("e: orders without an id quarantine on both and halt the later order");

        // A lost marker with blocked streams: both reset and replay, and
        // neither completes the rebuild. The native replay stops at the stored
        // object the incumbent applied on handback; the incumbent
        // refuses to settle with blocked streams.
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
      // Each member's receipt is checkpoint:processed:blocked, Ordering then Payments;
      // Payments positions start at 1001, so each checkpoint shows the source its member read.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "a=applied 5:5:0 1007:7:0",
        "b-incumbent=2",
        "b-native=applied 7:1:0 1009:1:0",
        "f-steps=reset,completed 7:7:0 1009:9:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 7:0:0 1009:0:0",
        "g-steps=reset,completed 7:7:0 1009:9:0",
        "g-after=applied 7:0:0 1009:0:0",
        "c=applied 8:1:0 1011:2:1",
        "c-retry=still blocked",
        "c-retry-none=already resolved",
        "c-retry-foreign=retry refused",
        "c-retry-incumbent=still-blocked",
        "d-stall=page refused",
        "d-incumbent=1",
        "d2-fenced=page refused",
        "d2-resume=applied 10:0:0 1013:1:1",
        "e=applied 12:2:2",
        'e-blocked=[["support-order-refund-source-projection:ordering:v1","ordering.order-ord_bad"],["support-order-refund-source-projection:ordering:v1","ordering.order-ord_x"],["support-order-refund-source-projection:payments:v1","payments.payment-pay_5"]]',
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'platform-operations.support-order-refund-source-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

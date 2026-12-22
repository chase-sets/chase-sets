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
import { module as platformOperations } from "../../../index";
import { sellerComplianceSalesSchemaSql } from "./schema";

const name = "seller_compliance_sales_runner_parity";
const projection = "seller-compliance-sales-projection";
const contexts = ["ordering", "payments"] as const;
const keys = [projection + ":ordering:v1", projection + ":payments:v1"] as const;
const leaseName = "projection-group:platform-operations." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  "compliance_ordering_reader",
  "compliance_payments_reader",
  "compliance_target_writer",
  "compliance_lease_writer",
] as const;
const schemas = [
  "compliance_ordering_events",
  "compliance_payments_events",
  "compliance_native",
  "compliance_control",
  "compliance_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.SELLER_COMPLIANCE_SALES_RUNNER_URL,
    marker = process.env.SELLER_COMPLIANCE_SALES_RUNNER_MARKER,
    binary = process.env.SELLER_COMPLIANCE_SALES_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SELLER_COMPLIANCE_SALES_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/seller_compliance_sales_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/seller_compliance_sales_runner_parity$/u.test(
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
    throw new Error("invalid seller compliance runner fixture");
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
          [name, "seller-compliance-sales-runner-parity:" + marker, roles, major],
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
  const pools = schemas.map((schema) => schemaPool(raw, schema));
  const [native, control, inc, otherControl] = pools.slice(contexts.length) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  const sources = Object.fromEntries(contexts.map((source, i) => [source, pools[i]!])) as Sources;
  for (const [i, source] of contexts.entries()) {
    await sources[source].query(composeModuleSchemaSql({ schemaSql: "" }));
    // Positions do not overlap, so each checkpoint names the source its member read.
    if (i > 0)
      await sources[source].query(
        `ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH ${String(i * 1000 + 1)}`,
      );
    await sources[source].query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${roles[i]!}`,
    );
  }
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: sellerComplianceSalesSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass inserts, reads and updates its two tables and draws change numbers; replay-only recovery truncates nothing.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON platform_operations_seller_compliance_order_facts,platform_operations_seller_compliance_sales TO compliance_target_writer;
        GRANT USAGE ON SEQUENCE platform_operations_seller_compliance_sales_change_seq TO compliance_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO compliance_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO compliance_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO compliance_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<(typeof contexts)[number], PgTransactionalPool>;
// The worker builds the two subscriptions from Platform Operations' manifest; each reads its source from its own schema
// here so the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = platformOperations.createServices(createProjectionAwarePool(target), {});
  const matches = platformOperations.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(contexts);
  const runners = matches.map((s) =>
    createSubscriptionRunner("platform-operations", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (platformOperations.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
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
  if (!result.acquired) throw new Error("incumbent could not acquire the seller compliance lease");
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
// Every column of both tables, times as the server renders them. A change number is compared by its place among the
// rows: a pass that rolls back leaves a gap in the sequence.
async function facts(db: PgQueryable) {
  const orders = await db.query<{ row: Record<string, unknown> }>(
    "SELECT to_jsonb(o) AS row FROM platform_operations_seller_compliance_order_facts o ORDER BY order_id",
  );
  const sales = await db.query<{ row: Record<string, unknown> }>(
    `SELECT to_jsonb(s) - 'change_sequence' || jsonb_build_object('change_place',rank() OVER (ORDER BY change_sequence)) AS row
        FROM platform_operations_seller_compliance_sales s ORDER BY payment_id,order_id`,
  );
  return { orders: orders.rows.map((r) => r.row), sales: sales.rows.map((r) => r.row) };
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
  const dir = await mkdtemp(join(tmpdir(), "seller-compliance-sales-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = roles.map((role, i) => {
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
      const [ordering, payments, target, control] = urls;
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
            ordering,
            payments,
            target,
            control,
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("seller compliance runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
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
  "replays the two stored subscriptions of the seller compliance sales group natively with the incumbent's order facts, sales, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing seller compliance fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, control, inc, otherControl, sources } = fixture;
      const context = {
        tenantId: "tnt_compliance_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const append = async (source: keyof Sources, streamId: string, eventType: string, payload: JsonObject) => {
        await createPostgresEventStore({ pool: sources[source] }).appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return streamId;
      };
      const SELLER = "acct_synthetic_seller_1";
      const JAN = "2026-01-05T12:00:00.000Z";
      const FEB = "2026-02-05T12:00:00.000Z";
      const line = (n: number, more: JsonObject = {}): JsonObject => ({
        lineId: "line_" + String(n),
        catalogItemId: "cat_" + String(n),
        productId: "item::d1:o1",
        selectedOptions: [{ dimensionId: "d1", optionId: "o1" }],
        quantity: 1,
        lineTotalAmount: "100.00",
        gradedCard: null,
        ...more,
      });
      const orderStream = (id: string) => "ordering.order-" + id;
      const order = (id: string, more: JsonObject = {}, stream = orderStream(id)) =>
        append("ordering", stream, "ordering.order.created", {
          orderId: id,
          sellerAccountId: SELLER,
          buyerAccountId: "acct_synthetic_buyer_1",
          itemSubtotalAmount: "100.00",
          shippingChargeAmount: "5.00",
          shippingAllowanceAmount: "5.00",
          salesTaxAmount: "8.00",
          protectionAmount: "0.00",
          protectionAllowanceAmount: "0.00",
          protectionOverageAmount: "0.00",
          totalAmount: "113.00",
          authenticityPlanSnapshot: null,
          lines: [line(1)],
          ...more,
        });
      const cancel = (id: string, more: JsonObject = {}) =>
        append("ordering", orderStream(id), "ordering.order.cancelled", { orderId: id, cancelledAt: FEB, ...more });
      const payout = (id: string, more: JsonObject = {}): JsonObject => ({
        orderId: id,
        sellerAccountId: SELLER,
        marketplaceSalesFeeAmount: "10.00",
        sellerItemNetAmount: "90.00",
        shippingAllowanceAmount: "5.00",
        sellerShippingPayoutAmount: "5.00",
        protectionAmount: "0.00",
        protectionAllowanceAmount: "0.00",
        protectionOverageAmount: "0.00",
        sellerPayoutAmount: "95.00",
        ...more,
      });
      const paymentStream = (id: string) => "payments.payment-" + id;
      const capture = (id: string, orderIds: string[], more: JsonObject = {}, stream = paymentStream(id)) =>
        append("payments", stream, "payments.payment-captured", {
          paymentId: id,
          orderIds,
          sellerPayouts: orderIds.map((orderId) => payout(orderId)),
          currencyCode: "usd",
          capturedAt: JAN,
          ...more,
        });
      const refund = (id: string, orderIds: string[], amount: string, more: JsonObject = {}) =>
        append("payments", paymentStream(id), "payments.payment-refunded", {
          paymentId: id,
          orderIds,
          refundedOrderAmounts: orderIds.map((orderId) => ({ orderId, amount })),
          orderRefundCaps: orderIds.map((orderId) => ({ orderId, amount: "113.00" })),
          currencyCode: "usd",
          refundedAt: FEB,
          ...more,
        });
      const ts = (db = inc, c = otherControl, owner = "seller-compliance-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "seller-compliance-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await facts(native)).toEqual(await facts(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      // A sale's state, admitted order total and refund, then its capture defects, refund defects and mismatches.
      const states = async (...sales: string[]) => {
        const stored = (await facts(native)).sales;
        const names = (value: unknown) => (value as string[]).join("+") || "-";
        return sales
          .map((key) => {
            const sale = stored.find((row) => `${String(row.payment_id)}/${String(row.order_id)}` === key);
            return sale
              ? [
                  sale.sale_state,
                  sale.order_total_cents,
                  sale.refunded_order_total_cents,
                  names(sale.capture_anomalies),
                  names(sale.refund_anomalies),
                  names(sale.reconciliation_mismatches),
                ]
                  .map(String)
                  .join(":")
              : "absent";
          })
          .join(" ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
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
        await leased(otherControl, "seller-compliance-incumbent", (ctx) =>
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

        // Orders first: each way an order's own amounts and lines arrive, then one capture each.
        const orders: [string, JsonObject][] = [
          ["plain", {}],
          ["fee", { authenticityPlanSnapshot: { feeAmount: "3.00" }, totalAmount: "116.00" }],
          ["fee-text", { authenticityPlanSnapshot: "3.00" }],
          ["fee-empty", { authenticityPlanSnapshot: { feeAmount: "" } }],
          ["no-seller", { sellerAccountId: null }],
          ["other-seller", { sellerAccountId: "acct_synthetic_seller_2" }],
          ["no-tax", { salesTaxAmount: null }],
          ["odd-tax", { salesTaxAmount: "8.3" }],
          ["number-tax", { salesTaxAmount: 8 }],
          ["large", { salesTaxAmount: "9999999999.99" }],
          ["split", { itemSubtotalAmount: "101.00" }],
          [
            "all-mismatched",
            {
              itemSubtotalAmount: "1.00",
              shippingAllowanceAmount: "6.00",
              protectionAmount: "1.00",
              protectionAllowanceAmount: "1.00",
              protectionOverageAmount: "1.00",
            },
          ],
          ["no-lines", { lines: null }],
          [
            "lines",
            {
              lines: [
                line(1, {
                  quantity: 2.5,
                  productId: 'caf\u00e9 "\u{1f600}" \\ \u2028',
                  gradedCard: { gradingCompany: "PSA", grade: 10, certificationNumber: "private" },
                }),
                "not a line",
                ["nor this"],
                line(2, {
                  lineId: 7,
                  catalogItemId: true,
                  quantity: "3",
                  lineTotalAmount: null,
                  selectedOptions: [{ dimensionId: 1.5, optionId: false }, null, {}, { optionId: 1e21 }],
                  gradedCard: {},
                }),
                {},
              ],
            },
          ],
        ];
        for (const [id, more] of orders) await order("o_" + id, more);
        for (const [id] of orders) await capture("p_" + id, ["o_" + id]);
        // Several orders in one payment, named out of order, and one order paid twice.
        for (const n of [1, 2, 3]) await order("o_many_" + String(n));
        await capture("p_many", ["o_many_3", "o_many_1", "o_many_2"]);
        await capture("p_again", ["o_many_1"]);
        note("a", await probe());
        await ts();
        await parity();
        note("a-states", await states(...orders.map(([id]) => `p_${id}/o_${id}`)));
        note("a-many", await states("p_many/o_many_1", "p_many/o_many_3", "p_again/o_many_1"));
        console.info("a: orders, then their captures");

        // Every defect a capture alone shows, and amounts that are not text.
        const captures: [string, JsonObject][] = [
          ["duplicate-order", { orderIds: ["o_plain", "o_plain"] }],
          ["extra", { sellerPayouts: [payout("o_plain"), payout("o_extra")] }],
          ["duplicate", { sellerPayouts: [payout("o_plain"), payout("o_plain")] }],
          ["missing", { sellerPayouts: [] }],
          ["currency", { currencyCode: "USD" }],
          ["no-currency", { currencyCode: null }],
          ["no-time", { capturedAt: null }],
          ["not-canonical", { sellerPayouts: [payout("o_plain", { sellerPayoutAmount: "95" })] }],
          ["no-amount", { sellerPayouts: [payout("o_plain", { protectionAmount: null })] }],
          ["unpaid-seller", { sellerPayouts: [payout("o_plain", { sellerAccountId: "" })] }],
          ["unnamed", { sellerPayouts: [payout("o_plain"), payout("", {}), "x", null, ["y"]] }],
          ["no-payouts", { sellerPayouts: null }],
          ["odd-orders", { orderIds: ["o_plain", 4, "", null] }],
          [
            "scalars",
            {
              sellerPayouts: [
                payout("o_plain", {
                  marketplaceSalesFeeAmount: 10,
                  sellerItemNetAmount: 90.5,
                  sellerPayoutAmount: true,
                  protectionAmount: 1e21,
                }),
              ],
            },
          ],
        ];
        for (const [id, more] of captures) await capture("p_" + id, ["o_plain"], more);
        // A capture without a usable order writes no sale; a second capture of a payment, from another stream, is stale.
        await capture("p_none", []);
        await capture("p_plain", ["o_fee"], {}, paymentStream("p_plain_again"));
        note("c", await probe());
        await ts();
        await parity();
        note("c-states", await states(...captures.map(([id]) => `p_${id}/o_plain`), "p_none/o_plain", "p_plain/o_fee"));
        console.info("c: a capture's own defects");

        // Payments first: a capture and a refund before their orders, and a refund before its capture, whether or not
        // the capture then names the order.
        await capture("p_early", ["o_early_1", "o_early_2"]);
        await refund("p_early", ["o_early_2"], "40.00");
        await refund("p_before", ["o_before_1", "o_before_2"], "12.00");
        await cancel("o_early_3");
        await capture("p_early_3", ["o_early_3"]);
        note("e", await probe());
        await ts();
        await parity();
        const early = [
          "p_early/o_early_1",
          "p_early/o_early_2",
          "p_before/o_before_1",
          "p_before/o_before_2",
          "p_early_3/o_early_3",
        ];
        note("e-states", await states(...early));
        for (const id of ["o_early_1", "o_early_2", "o_before_1", "o_before_2"]) await order(id);
        await capture("p_before", ["o_before_1"]);
        await order("o_early_3");
        note("e-late", await probe());
        await ts();
        await parity();
        note("e-late-states", await states(...early));
        console.info("e: payments before their orders, refunds before their captures");

        // Every defect a refund shows, a cumulative second refund, and cancellations after the capture.
        const amounts = (...entries: [string, unknown][]) =>
          entries.map(([orderId, amount]) => ({ orderId, amount })) as JsonObject[];
        const refunds: [string, JsonObject][] = [
          ["sound", {}],
          ["duplicate-order", { orderIds: ["o_plain", "o_plain"] }],
          ["duplicate-amount", { refundedOrderAmounts: amounts(["o_plain", "1.00"], ["o_plain", "1.00"]) }],
          ["missing-amount", { refundedOrderAmounts: amounts(["o_other", "1.00"]) }],
          ["duplicate-cap", { orderRefundCaps: amounts(["o_plain", "1.00"], ["o_plain", "1.00"]) }],
          ["missing-cap", { orderRefundCaps: [] }],
          ["currency", { currencyCode: "eur" }],
          ["not-canonical", { refundedOrderAmounts: amounts(["o_plain", "1"]) }],
          ["no-amount", { refundedOrderAmounts: amounts(["o_plain", 1]) }],
          ["no-time", { refundedAt: null }],
          ["no-lists", { refundedOrderAmounts: null, orderRefundCaps: "x" }],
          ["foreign", { orderIds: ["o_plain", "o_fee"] }],
        ];
        for (const [id] of refunds) await capture("r_" + id, ["o_plain"]);
        for (const [id, more] of refunds) await refund("r_" + id, ["o_plain"], "40.00", more);
        await refund("p_plain", ["o_plain"], "10.00");
        await refund("p_plain", ["o_plain"], "113.00");
        await refund("p_many", ["o_many_2", "o_many_1"], "7.00");
        await cancel("o_many_1");
        await cancel("o_no-seller", { cancelledAt: null });
        // The same order from another stream, no newer than the one its row holds.
        await order("o_fee", { totalAmount: "1.00" }, orderStream("o_fee_again"));
        note("d", await probe());
        await ts();
        await parity();
        note("d-states", await states(...refunds.map(([id]) => `r_${id}/o_plain`), "r_foreign/o_fee"));
        note(
          "d-more",
          await states("p_plain/o_plain", "p_many/o_many_1", "p_many/o_many_3", "p_no-seller/o_no-seller"),
        );
        console.info("d: refunds and cancellations");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await order("o_hand");
        await capture("p_hand", ["o_hand"]);
        note("b-incumbent", String((await ts(native, control, "seller-compliance-incumbent")).processed));
        await ts();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "seller-compliance-incumbent"));
        await cancel("o_hand");
        await refund("p_hand", ["o_hand"], "5.00");
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(keys.map(() => "seller-compliance-native"));
        await ts();
        await parity();
        note("b-states", await states("p_hand/o_hand"));
        console.info("b: handback to the incumbent and back on one fenced target");

        // Arrays and objects the incumbent turns into text stall the member without writing, and the incumbent applies
        // them on handback.
        await order("o_stall");
        note("s-setup", await probe());
        await ts();
        const stalls: [string, () => Promise<string>][] = [
          ["line", () => order("o_line", { lines: [line(1, { productId: ["x", 1] })] })],
          [
            "array",
            () =>
              capture("s_array", ["o_stall"], { sellerPayouts: [payout("o_stall", { protectionAmount: ["1.00"] })] }),
          ],
          [
            "object",
            () =>
              capture("s_object", ["o_stall"], { sellerPayouts: [payout("o_stall", { protectionAmount: { a: 1 } })] }),
          ],
        ];
        for (const [tag, stall] of stalls) {
          const before = await facts(native);
          await stall();
          note("s-" + tag, await probe());
          expect(await facts(native)).toEqual(before);
          note("s-handback", String((await ts(native, control, "seller-compliance-incumbent")).processed));
          await ts();
          await parity();
          note("s-after", await probe());
        }
        // Facts about the rows those values reached.
        await cancel("o_line");
        await cancel("o_stall");
        note("s-later", await probe());
        await ts();
        await parity();
        console.info("s: unevaluated values stall until the incumbent takes the group back");

        // A lost recovery marker on one member makes the native step reset the whole group and replay its two
        // subscriptions over the rows it keeps, then settle revision 1, as the incumbent's own sync does. Every fact is
        // then no newer than its row, the stalled ones too.
        const settled = await facts(native);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "seller-compliance-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await facts(native)).toEqual(settled);
        note("g-after", await probe());
        console.info("f, g: a lost marker and an operator's rebuild replay the whole group and change no row");

        // Payments, the last member: a capture without its payment and times PostgreSQL rejects block their streams, and
        // a later fact on one is deferred.
        await order("o_blocked");
        await capture("q_nameless", ["o_blocked"], { paymentId: "" });
        await capture("q_nameless", ["o_blocked"]);
        await capture("q_time", ["o_blocked"], { capturedAt: "yesterday-ish" });
        await refund("q_refund", ["o_blocked"], "1.00", { refundedAt: "2026-13-01" });
        await capture("q_fine", ["o_blocked"]);
        note("p", await probe());
        await ts();
        await parity();
        // Ordering, the first: its blocked streams halt Payments on both sides.
        await order("q_order", { orderId: null });
        await order("q_order");
        await cancel("q_cancel", { cancelledAt: "never" });
        await order("q_other");
        await capture("q_halted", ["q_other"]);
        note("o", await probe());
        await ts();
        await parity();
        note(
          "o-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.projection_key, b.deferred_event_count])),
        );
        console.info("p, o: each member's refusals quarantine the same streams");

        // An operator's retry of a blocked stream of each member re-applies the same fact, which still fails; retry
        // counts match. A stream with nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          [orderStream("q_cancel"), keys[0]],
          [paymentStream("q_time"), keys[1]],
        ] as const;
        for (const [stream, key] of blocked) note("r-retry", await probe({ retry: stream, checkpoint: key }));
        note("r-retry-none", await probe({ retry: paymentStream("p_plain"), checkpoint: keys[1] }));
        note("r-retry-foreign", await probe({ retry: paymentStream("q_time"), checkpoint: "other:payments:v1" }));
        for (const [stream, key] of blocked)
          note(
            "r-retry-incumbent",
            (
              await leased(otherControl, "seller-compliance-incumbent", (ctx) =>
                incumbent(inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        await parity();
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked in member order; their positions start at 1 and 1001, so each
// checkpoint shows the source its member read. A sale's state is state:order total cents:refunded cents:capture
// defects:refund defects:mismatches.
const RECEIPTS = ["empty=applied 0:0:0 0:0:0",
        "a=applied 17:17:0 1016:16:0",
        "a-states=captured:11300:null:-:-:- captured:11600:null:-:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:seller-mismatch:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:canonical-money-invalid:-:- captured-unreconciled:null:null:source-field-missing:-:- captured:11300:null:-:-:- captured-unreconciled:null:null:-:-:item-gross-vs-payout-split captured-unreconciled:null:null:-:-:item-gross-vs-payout-split+shipping-allowance-representation+protection-representation+protection-allowance-representation+protection-overage-representation captured:11300:null:-:-:- captured:11300:null:-:-:-",
        "a-many=captured:11300:null:-:-:- captured:11300:null:-:-:- captured:11300:null:-:-:-",
        "c=applied 17:0:0 1032:16:0",
        "c-states=captured-unreconciled:null:null:duplicate-capture-order-id:-:- captured-unreconciled:null:null:extra-payout-component:-:- captured-unreconciled:null:null:duplicate-payout-component:-:- captured-unreconciled:null:null:missing-payout-component:-:- captured-unreconciled:null:null:currency-invalid:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:canonical-money-invalid:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:missing-payout-component+source-field-missing:-:- captured-unreconciled:null:null:source-field-missing:-:- captured-unreconciled:null:null:source-field-missing:-:- absent absent",
        "e=applied 18:1:0 1036:4:0",
        "e-states=awaiting-order:null:null:-:-:- awaiting-order:null:4000:-:-:- awaiting-capture:null:1200:-:-:- awaiting-capture:null:1200:-:-:- awaiting-order:null:null:-:-:-",
        "e-late=applied 23:5:0 1037:1:0",
        "e-late-states=captured:11300:null:-:-:- captured:11300:4000:-:-:- captured:11300:1200:-:-:- awaiting-capture:null:null:-:refund-order-membership-invalid:- captured:11300:null:-:-:-",
        "d=applied 26:3:0 1064:27:0",
        "d-states=captured:11300:4000:-:-:- captured:11300:null:-:duplicate-refund-order-id:- captured:11300:null:-:duplicate-refunded-amount-entry:- captured:11300:null:-:missing-refunded-amount-entry:- captured:11300:null:-:duplicate-refund-cap-entry:- captured:11300:null:-:missing-refund-cap-entry:- captured:11300:null:-:currency-invalid:- captured:11300:null:-:canonical-money-invalid:- captured:11300:null:-:source-field-missing:- captured:11300:null:-:source-field-missing:- captured:11300:null:-:missing-refunded-amount-entry+missing-refund-cap-entry+source-field-missing:- captured:11300:4000:-:-:- awaiting-capture:null:null:-:refund-order-membership-invalid+missing-refunded-amount-entry+missing-refund-cap-entry:-",
        "d-more=captured:11300:11300:-:-:- captured:11300:700:-:-:- captured:11300:null:-:-:- captured-unreconciled:null:null:source-field-missing:-:-",
        "b-incumbent=2",
        "b-native=applied 28:1:0 1066:1:0",
        "b-states=captured:11300:500:-:-:-",
        "s-setup=applied 29:1:0 1066:0:0",
        "s-line=page refused",
        "s-handback=1",
        "s-after=applied 30:0:0 1066:0:0",
        "s-array=page refused",
        "s-handback=1",
        "s-after=applied 30:0:0 1067:0:0",
        "s-object=page refused",
        "s-handback=1",
        "s-after=applied 30:0:0 1068:0:0",
        "s-later=applied 32:2:0 1068:0:0",
        "f-steps=reset,completed 32:32:0 1068:68:0",
        "f-incumbent=completed",
        "f-current=current",
        "f-after=applied 32:0:0 1068:0:0",
        "g-steps=reset,completed 32:32:0 1068:68:0",
        "g-after=applied 32:0:0 1068:0:0",
        "p=applied 33:1:0 1073:5:3",
        "o=applied 37:4:2",
        "o-blocked=[[\"seller-compliance-sales-projection:ordering:v1\",0],[\"seller-compliance-sales-projection:ordering:v1\",1],[\"seller-compliance-sales-projection:payments:v1\",1],[\"seller-compliance-sales-projection:payments:v1\",0],[\"seller-compliance-sales-projection:payments:v1\",0]]",
        "r-retry=still blocked",
        "r-retry=still blocked",
        "r-retry-none=already resolved",
        "r-retry-foreign=retry refused",
        "r-retry-incumbent=still-blocked",
        "r-retry-incumbent=still-blocked",
        "h-steps=reset,recovery stalled",
        "h-incumbent=Projection group 'platform-operations.seller-compliance-sales-projection' cannot complete rebuild with blocked streams."];

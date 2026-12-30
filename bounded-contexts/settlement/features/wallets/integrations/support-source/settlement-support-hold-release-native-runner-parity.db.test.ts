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

const name = "support_hold_release_runner_parity";
const projection = "settlement-support-hold-release-projection";
// The group's members in manifest order.
const keys = [
  projection + ":payments:v1",
  projection + ":settlement:v2",
  projection + ":platform-operations:v1",
] as const;
const leaseName = "projection-group:settlement." + projection;
// Payments, Settlement and Platform Operations facts live in separate source schemas, each with its own reader.
const roles = [
  "hold_release_payments_reader",
  "hold_release_target_writer",
  "hold_release_lease_writer",
  "hold_release_settlement_reader",
  "hold_release_support_reader",
] as const;
const schemas = [
  "hold_release_payments_events",
  "hold_release_native",
  "hold_release_control",
  "hold_release_settlement_events",
  "hold_release_support_events",
  "hold_release_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");
const owned = [
  "settlement_support_hold_releases",
  "settlement_support_hold_operator_releases",
  "settlement_support_hold_release_waits",
  "settlement_support_hold_release_facts",
] as const;

function configuration() {
  const url = process.env.SUPPORT_HOLD_RELEASE_RUNNER_URL,
    marker = process.env.SUPPORT_HOLD_RELEASE_RUNNER_MARKER,
    binary = process.env.SUPPORT_HOLD_RELEASE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SUPPORT_HOLD_RELEASE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/support_hold_release_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/support_hold_release_runner_parity$/u.test(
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
    throw new Error("invalid support hold release runner fixture");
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
          [name, "support-hold-release-runner-parity:" + marker, roles, major],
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
    [paySource, "hold_release_payments_reader"],
    [settleSource, "hold_release_settlement_reader"],
    [supportSource, "hold_release_support_reader"],
  ] as const)
    await events.query("GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO " + reader);
  // The writer owns only the group's tables and the subscription runtime; only a fact is ever completed.
  await native.query(`GRANT SELECT,INSERT ON ${owned.join(",")} TO hold_release_target_writer;
        GRANT UPDATE ON settlement_support_hold_release_facts TO hold_release_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO hold_release_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO hold_release_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO hold_release_lease_writer",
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
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the support hold release lease");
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
// Every column of the four tables, times as the server renders them.
async function rows(db: PgQueryable) {
  const read = async (sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
  return {
    releases: await read(
      "SELECT support_request_id,release_reason,released_at::text AS released_at FROM settlement_support_hold_releases ORDER BY support_request_id",
    ),
    operator: await read(
      "SELECT support_request_id,hold_stream_version,release_reason,released_at::text AS released_at FROM settlement_support_hold_operator_releases ORDER BY support_request_id,hold_stream_version",
    ),
    waits: await read(
      "SELECT support_request_id,order_id,awaits FROM settlement_support_hold_release_waits ORDER BY support_request_id,awaits",
    ),
    facts: await read(
      "SELECT fact_id,order_id,ends,release_reason,occurred_at::text AS occurred_at FROM settlement_support_hold_release_facts ORDER BY fact_id",
    ),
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
  const dir = await mkdtemp(join(tmpdir(), "hold-release-runner-"));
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
        if (!(await done)) throw new Error("support hold release runner exited without receipt");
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
  "replays all three stored subscriptions of the support hold release group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing support hold release fixture");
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
        tenantId: "tnt_hold_release_fixture",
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
      const resolve = (request: string, resolutionType: string, payload: JsonObject = {}) =>
        support(request, "resolved", {
          supportRequestId: request,
          orderId: "ord_" + request,
          resolution: { resolutionType, resolvedAt: at(1) },
          ...payload,
        });
      const remedy = (request: string, payload: JsonObject) =>
        support(request, "refund-released.v1", { supportRequestId: request, coverageId: null, ...payload });
      const payment = (stream: string, kind: string, payload: JsonObject) =>
        append("payments", "payments.payment-" + stream, "payments.payment-" + kind, payload);
      const sales = (...of: [order: unknown, seller: unknown][]) => ({
        orderIds: of.map(([order]) => order) as string[],
        sellerPayouts: of.map(([orderId, sellerAccountId]) => ({ orderId, sellerAccountId })) as JsonObject[],
      });
      const refund = (id: string, refundId: unknown, orderIds: unknown) =>
        payment(id, "refunded", {
          paymentId: "pay_" + id,
          refundId: refundId as string,
          orderIds: orderIds as string[],
        });
      const settle = (stream: string, kind: string, payload: JsonObject) =>
        append("settlement", "settlement." + stream, "settlement." + kind, payload);
      const coverage = (stream: string, request: string, hour: number, payload: JsonObject = {}) =>
        settle("protection-coverage-" + stream, "protection-coverage.settled.v1", {
          coverageId: "cov_" + stream,
          supportRequestId: request,
          occurredAt: at(hour),
          ...payload,
        });
      // The wallet's debit of a refund carries the id the refund's own fact predicts.
      const debit = (id: string, order: string, hour: number, payload: JsonObject = {}) =>
        settle("wallet-" + id, "wallet.ledger-entry-posted", {
          ledgerEntryId: `led_refund_pay_${id}_${order}_1`,
          kind: "refund",
          direction: "debit",
          orderId: order,
          postedAt: at(hour),
          ...payload,
        });
      const operator = (request: string, version: unknown, payload: JsonObject = {}) =>
        settle("support-hold-operator-release-" + request, "support-hold-operator-release.recorded", {
          supportRequestId: request,
          holdVersion: version as number,
          reason: "operator-released",
          releasedAt: at(20),
          ...payload,
        });
      const ts = (db = inc, c = otherControl, owner = "hold-release-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "hold-release-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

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
        await leased(otherControl, "hold-release-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const released = async () =>
        Object.fromEntries((await rows(native)).releases.map((r) => [r.support_request_id, r.release_reason]));
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await ts();
        await parity();

        // Refunds named by their request, their cancelled order and their remedy,
        // each posted to the wallet, and a coverage settled for a doubled prefix.
        await resolve("sup_1", "full-refund");
        await refund("1", "rfd_support_1", ["ord_sup_1", "ord_other"]);
        await debit("1", "ord_sup_1", 3);
        await resolve("sup_2", "cancel-order", { orderId: "ord_ord_2" });
        await refund("2", "rfd_cancelled_ord_2", ["ord_ord_2"]);
        await debit("2", "ord_ord_2", 4, { postedAt: "2026-12-01T04:00:00+02:00" });
        await resolve("sup_sup_3", "partial-refund");
        await coverage("3", "sup_sup_3", 5);
        await resolve("sup_4", "return-for-refund");
        await remedy("sup_4", { remedyId: "rmd_4" });
        await refund("4", "rfd_4", ["ord_sup_4"]);
        await debit("4", "ord_sup_4", 6);
        // What ends nothing: no refund resolution, a refund of another order or
        // without an id, one named and not posted, a credit, a remedy that
        // coverage pays, and one whose request was never resolved.
        await resolve("sup_5", "replacement");
        await refund("5", "rfd_support_5", ["ord_sup_5"]);
        await debit("5", "ord_sup_5", 6);
        await resolve("sup_6", "full-refund");
        await refund("6", "rfd_support_6", ["ord_else"]);
        await debit("6", "ord_else", 6);
        await refund("6b", null, ["ord_sup_6"]);
        await debit("6b", "ord_sup_6", 6);
        await resolve("sup_7", "full-refund");
        await refund("7", "rfd_support_7", ["ord_sup_7"]);
        await debit("7", "ord_sup_7", 6, { direction: "credit" });
        await remedy("sup_7", { remedyId: "rmd_7", coverageId: "cov_7" });
        await remedy("sup_9", { remedyId: "rmd_9" });
        // Two facts that end one hold: the earlier of them says why.
        await coverage("8", "sup_8", 9);
        await refund("8", "rfd_support_8", ["ord_sup_8"]);
        await debit("8", "ord_sup_8", 8);
        await resolve("sup_8", "full-refund");
        // Warnings per matching sale: won before and after the warning, an
        // inquiry that only closed, and another seller's dispute on the order.
        await payment("d1", "disputed", {
          ...sales(["ord a", "acc.s1"]),
          disputeLifecycleState: "won",
          disputeMessage: "won",
          disputedAt: at(7),
        });
        await payment("w1", "fraud-warning-received", {
          orderIds: ["ord a", "ord_b", 2],
          sellerPayouts: [
            { orderId: "ord a", sellerAccountId: "acc.s1" },
            { orderId: "ord_b", sellerAccountId: "acc_s2" },
            { orderId: 2, sellerAccountId: "acc_s1" },
            { orderId: "ord_z", sellerAccountId: "acc_s3" },
            "ord a",
          ],
          earlyFraudWarningId: "issfr 1",
        });
        await payment("d2", "disputed", {
          ...sales(["ord_b", "acc_s2"]),
          disputeLifecycleState: "won",
          disputeMessage: "warning_closed",
          disputedAt: at(8),
        });
        await payment("d3", "disputed", {
          ...sales([2, "acc_s9"]),
          disputeLifecycleState: "won",
          disputeMessage: "won",
          disputedAt: at(8),
        });
        await payment("d4", "disputed", { disputeLifecycleState: "lost", disputeMessage: "won" });
        // An operator's releases by the hold's version, one of them sent twice.
        await operator("sup_6", 2);
        await operator("sup_6", 2, { reason: "said again", releasedAt: at(21) });
        await operator("sup_6", 4);
        note("a", await probe());
        await ts();
        await parity();
        expect(await released()).toEqual({
          fraud_issfr_1_ord_a_acc_s1: "stripe-dispute-won",
          sup_1: "support-refund-posted",
          sup_2: "support-refund-posted",
          sup_4: "support-refund-posted",
          sup_8: "support-refund-posted",
          sup_sup_3: "coverage-reconciled",
        });
        expect((await rows(native)).operator.map((r) => [r.hold_stream_version, r.release_reason])).toEqual([
          [2, "operator-released"],
          [4, "operator-released"],
        ]);
        console.info("a: refunds, coverage, disputes and operators end holds across the three members");

        // Hand the group's leased checkpoints to the incumbent on the native
        // target and back: the second half of a pair arrives at either side, in
        // either order.
        await debit("7", "ord_sup_7", 10);
        await debit("10", "ord_sup_10", 11);
        await resolve("sup_11", "full-refund");
        await payment("d5", "disputed", {
          ...sales(["ord_b", "acc_s2"]),
          disputeLifecycleState: "won",
          disputeMessage: "won",
          disputedAt: at(9),
        });
        note("b-incumbent", String((await ts(native, control, "hold-release-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "hold-release-incumbent",
          "hold-release-incumbent",
          "hold-release-incumbent",
        ]);
        await ts();
        await parity();
        await refund("10", "rfd_support_10", ["ord_sup_10"]);
        await coverage("11", "sup_11", 12);
        await resolve("sup_10", "partial-refund");
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "hold-release-native",
          "hold-release-native",
          "hold-release-native",
        ]);
        await ts();
        await parity();
        expect(await released()).toMatchObject({
          fraud_issfr_1_ord_b_acc_s2: "stripe-dispute-won",
          sup_7: "support-refund-posted",
          sup_10: "support-refund-posted",
          sup_11: "coverage-reconciled",
        });
        console.info("b: handback to the incumbent and back on one fenced target, completing pairs on both sides");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay all three subscriptions to the incumbent's
        // rows, then settle revision 1, as the incumbent's own sync does.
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
        await leased(otherControl, "hold-release-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays all three subscriptions");

        // An order bound as an array stalls the last member after Payments and
        // Settlement committed their pages; the incumbent applies it.
        const before = await checkpoints(native);
        await refund("12", "rfd_support_12", ["ord_sup_12"]);
        await debit("12", "ord_sup_12", 12);
        await resolve("sup_12", "full-refund", { orderId: ["ord_sup_12"] });
        note("d-stall", await probe());
        const stalled = await checkpoints(native);
        // Checkpoints sort payments, platform-operations, settlement.
        expect(Number(stalled[0]!.pos)).toBeGreaterThan(Number(before[0]!.pos));
        expect(Number(stalled[2]!.pos)).toBeGreaterThan(Number(before[2]!.pos));
        expect(stalled[1]!.pos).toEqual(before[1]!.pos);
        note("d-incumbent", String((await ts(native, control, "hold-release-incumbent")).processed));
        await resolve("sup_13", "full-refund");
        note("d-resume", await probe());
        await ts();
        await parity();
        console.info("d: the last member's stall keeps the earlier members' pages and hands back");

        // Reads that throw and PostgreSQL's rejections quarantine the same
        // streams on both, deferring a later fact on a quarantined stream. A
        // member with blocked streams halts the later members, so each source's
        // refusals follow the later members': Platform Operations first.
        await resolve("sup_14", "full-refund", { supportRequestId: 14 });
        await resolve("sup_14", "full-refund");
        await resolve("sup_15", "cancel-order", { orderId: 15 });
        await resolve("sup_16", "full-refund", { orderId: null });
        await resolve("sup_1", "full-refund", { resolution: null });
        await remedy("sup_4", { remedyId: 4 });
        note("c-support", await probe());
        await ts();
        await parity();
        await operator("sup_17", "not a version");
        await debit("17", "ord_sup_17", 12, { postedAt: "not a time" });
        await coverage("17", "sup_17", 12, { coverageId: null });
        await coverage("18", "sup_13", 13);
        await resolve("sup_18", "full-refund");
        note("c-settlement", await probe());
        await ts();
        await parity();
        await payment("w4", "fraud-warning-received", { orderIds: ["o"], earlyFraudWarningId: "x" });
        await payment("w4", "fraud-warning-received", {
          ...sales(["ord_u", "acc_s1"]),
          earlyFraudWarningId: "issfr_4",
        });
        await payment("d6", "disputed", {
          ...sales(["ord_u", "acc_s1"]),
          orderIds: {},
          disputeLifecycleState: "won",
          disputeMessage: "won",
        });
        await refund("19", "rfd_support_19", null);
        await payment("w5", "fraud-warning-received", { orderIds: null, sellerPayouts: [], earlyFraudWarningId: "y" });
        await payment("w6", "fraud-warning-received", { ...sales([null, "acc_s1"]), earlyFraudWarningId: "z" });
        await coverage("19", "sup_13", 14);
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
          ["payments.payment-d6", keys[0]],
          ["settlement.protection-coverage-17", keys[1]],
          ["support.support-request-sup_1", keys[2]],
        ] as const;
        for (const [stream, key] of blocked) note("e-retry", await probe({ retry: stream, checkpoint: key }));
        note("e-retry-none", await probe({ retry: "payments.payment-d5", checkpoint: keys[0] }));
        note("e-retry-foreign", await probe({ retry: "payments.payment-d6", checkpoint: "other:payments:v1" }));
        for (const [stream, key] of blocked)
          note(
            "e-retry-incumbent",
            (
              await leased(otherControl, "hold-release-incumbent", (ctx) =>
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
      // Each member's receipt is checkpoint:processed:blocked, Payments, Settlement then Platform Operations.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0",
        "a=applied 13:13:0 1013:13:0 2011:11:0",
        "b-incumbent=4",
        "b-native=applied 15:1:0 1016:1:0 2013:1:0",
        "f-steps=reset,completed 15:15:0 1016:16:0 2013:13:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 15:0:0 1016:0:0 2013:0:0",
        "g-steps=reset,completed 15:15:0 1016:16:0 2013:13:0",
        "g-after=applied 15:0:0 1016:0:0 2013:0:0",
        "d-stall=page refused",
        "d-incumbent=1",
        "d-resume=applied 16:0:0 1017:0:0 2015:1:0",
        "c-support=applied 16:0:0 1017:0:0 2021:6:5",
        "c-settlement=applied 16:0:0 1021:4:3",
        "c-payments=applied 22:6:4",
        'c-blocked=[["payments.payment-19",0],["payments.payment-d6",0],["payments.payment-w4",1],["payments.payment-w6",0],["support.support-request-sup_1",0],["support.support-request-sup_14",1],["support.support-request-sup_15",0],["support.support-request-sup_16",0],["support.support-request-sup_4",0],["settlement.protection-coverage-17",0],["settlement.support-hold-operator-release-sup_17",0],["settlement.wallet-17",0]]',
        "e-retry=still blocked",
        "e-retry=still blocked",
        "e-retry=still blocked",
        "e-retry-none=already resolved",
        "e-retry-foreign=retry refused",
        "e-retry-incumbent=still-blocked",
        "e-retry-incumbent=still-blocked",
        "e-retry-incumbent=still-blocked",
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'settlement.settlement-support-hold-release-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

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

const name = "payments_refund_runner_parity";
const identity = "payments-refund-projection";
const key = identity + ":payments:v1";
const leaseName = "projection-group:payments." + identity;
const eventTypes = ["payments.refund-failed", "payments.refund-issued", "payments.refund-requested"];
const roles = ["refund_source_reader", "refund_target_writer", "refund_lease_writer"] as const;
const schemas = ["refund_events", "refund_native", "refund_control", "refund_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.PAYMENTS_REFUND_RUNNER_URL,
    marker = process.env.PAYMENTS_REFUND_RUNNER_MARKER,
    binary = process.env.PAYMENTS_REFUND_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_REFUND_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_refund_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_refund_runner_parity$/u.test(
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
    throw new Error("invalid payments refund runner fixture");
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
          [name, "payments-refund-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO refund_source_reader",
  );
  // A pass inserts and updates refund pages under their version guards; the
  // replay-only reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON payments_refund_pages TO refund_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO refund_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO refund_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO refund_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO refund_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Payments' own refund subscription from its handler set; the runner reads its source from a separate schema here so the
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
  expect((payments.projectionGroups ?? []).filter((g) => g.projectionName === identity)).toEqual([]);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "payments",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...payments, eventSubscriptions: [], buildProjectionGroups: () => [] },
      },
    ],
    [runner],
  );
  // Payments declares no group for it: the implicit one owns no table.
  expect(group).toMatchObject({ resetStrategy: undefined, ownedTables: [], projectionRevision: 1 });
  return { runner, group: group! };
}
async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the refund lease");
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
// Every column as text, so numeric scale, jsonb rendering and timestamptz
// normalization are the stored ones; updated_at comes from the fact.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT refund_id,payment_id,order_ids::text AS order_ids,amount::text AS amount,currency_code,reason,processor_name,
        processor_refund_reference,processor_status,status,failure_code,failure_message,remedy_id,coverage_id,liability_funding_kind,
        seller_funded_amount::text AS seller_funded_amount,platform_funded_amount::text AS platform_funded_amount,
        balance_credit_refund_amount::text AS balance_credit_refund_amount,refund_trigger,reason_code,
        requested_at::text AS requested_at,updated_at::text AS updated_at,issued_at::text AS issued_at,failed_at::text AS failed_at,last_stream_version
        FROM payments_refund_pages ORDER BY refund_id`,
    )
  ).rows;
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
  const dir = await mkdtemp(join(tmpdir(), "refund-runner-"));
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
        if (!(await done)) throw new Error("refund runner exited without receipt");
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
  "replays stored refund facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing refund fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_refund_fixture",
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
      const stream = (id: string) => "payments.refund-" + id;
      const refund = (type: string, id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "payments.refund-" + type, data as JsonObject);
      const requested = (id: string, extra: Record<string, unknown> = {}) => ({
        refundId: id,
        paymentId: "pay_1",
        orderIds: ["ord_1"],
        amount: "12.50",
        currencyCode: "usd",
        reason: "requested_by_customer",
        processorName: "stripe",
        requestedAt: at,
        ...extra,
      });
      const causation = {
        remedyId: "rem_1",
        coverageId: "cov_1",
        allocation: { fundingKind: "split", sellerFundedAmount: "10.00", platformFundedAmount: "2.50" },
        refundTrigger: "support",
        reasonCode: "damaged",
      };
      const issued = (id: string, extra: Record<string, unknown> = {}) => ({
        refundId: id,
        processorRefundReference: "re_" + id,
        processorStatus: "succeeded",
        issuedAt: "2026-12-02T00:00:00.000Z",
        ...extra,
      });
      const failed = (id: string, extra: Record<string, unknown> = {}) => ({
        refundId: id,
        processorStatus: "failed",
        failureCode: "card_declined",
        failureMessage: "Declined",
        failedAt: "2026-12-03T00:00:00.000Z",
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "refund-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "refund-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const page = async (refundId: string) => (await rows(native)).find((p) => p.refund_id === refundId);

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Requested with full causation, then issued; requested with none,
        // failed, then issued, which clears the failure. The first returned a part
        // to the buyer's wallet, and the second says it returned none.
        await refund("requested", "rfd_a", requested("rfd_a", { causation, orderIds: ["ord_1", "ord_2"] }));
        await refund("issued", "rfd_a", issued("rfd_a", { balanceCreditRefundAmount: "5.00" }));
        await refund("requested", "rfd_b", requested("rfd_b"));
        await refund("failed", "rfd_b", failed("rfd_b", { failureCode: null }));
        await refund(
          "issued",
          "rfd_b",
          issued("rfd_b", { processorRefundReference: null, balanceCreditRefundAmount: null }),
        );
        // Causation over primitives and arrays reads nothing; `??` keeps
        // false, 0 and ""; numbers bind through String.
        await refund("requested", "rfd_c", requested("rfd_c", { causation: "rem" }));
        await refund("requested", "rfd_d", requested("rfd_d", { causation: ["rem_1"] }));
        await refund(
          "requested",
          "rfd_e",
          requested("rfd_e", {
            causation: { remedyId: false, coverageId: 0, allocation: "split", refundTrigger: "", reasonCode: null },
          }),
        );
        await refund(
          "requested",
          "rfd_f",
          requested("rfd_f", {
            amount: 12.5,
            reason: true,
            causation: { allocation: { fundingKind: 1.0, sellerFundedAmount: 10, platformFundedAmount: 2.5e-1 } },
          }),
        );
        await refund("requested", "rfd_g", requested("rfd_g", { refundId: 42, paymentId: 7 }));
        // Order ids as their JSON text, whatever they are.
        await refund("requested", "rfd_h", requested("rfd_h", { orderIds: "ord_9" }));
        await refund("requested", "rfd_i", requested("rfd_i", { orderIds: [1.0, { b: 2, a: "\u{1F0CF}" }, null] }));
        await refund("requested", "rfd_j", requested("rfd_j", { orderIds: null }));
        // Timestamps PostgreSQL normalizes, and a nullable failure.
        await refund("requested", "rfd_k", requested("rfd_k", { requestedAt: "2026-12-01T02:00:00+02:00" }));
        await refund("failed", "rfd_k", failed("rfd_k", { failureMessage: undefined, failedAt: "2026-12-04" }));
        // The version guards: a second request on the same stream rewrites,
        // the same refund on another stream at a lower version is passed over,
        // and an issue for a refund with no page writes nothing.
        await refund("requested", "rfd_l", requested("rfd_l", { amount: "1.00" }));
        await refund("requested", "rfd_l", requested("rfd_l", { amount: "2.00", reason: "duplicate" }));
        await refund("issued", "rfd_l_other", issued("rfd_l"), stream("rfd_l_other"));
        await refund("issued", "rfd_none", issued("rfd_none"));
        // A fact outside the prefix and another type are passed over.
        await refund("requested", "rfd_z", requested("rfd_z"), "paymentz.refund-rfd_z");
        await appendTo(stream("rfd_a"), "payments.refund-viewed", { at } as JsonObject);
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("rfd_a")).toMatchObject({
          status: "issued",
          order_ids: '["ord_1", "ord_2"]',
          remedy_id: "rem_1",
          liability_funding_kind: "split",
          seller_funded_amount: "10.00",
          processor_refund_reference: "re_rfd_a",
          balance_credit_refund_amount: "5.00",
        });
        expect(await page("rfd_b")).toMatchObject({
          status: "issued",
          failure_code: null,
          processor_refund_reference: null,
          balance_credit_refund_amount: null,
        });
        expect(await page("rfd_c")).toMatchObject({ remedy_id: null, liability_funding_kind: null });
        expect(await page("rfd_d")).toMatchObject({ remedy_id: null });
        expect(await page("rfd_e")).toMatchObject({
          remedy_id: "false",
          coverage_id: "0",
          refund_trigger: "",
          reason_code: null,
        });
        expect(await page("rfd_f")).toMatchObject({ amount: "12.50", reason: "true", liability_funding_kind: "1" });
        expect(await page("42")).toMatchObject({ payment_id: "7" });
        expect(await page("rfd_h")).toMatchObject({ order_ids: '"ord_9"' });
        expect(await page("rfd_j")).toMatchObject({ order_ids: "null" });
        expect(await page("rfd_k")).toMatchObject({ status: "failed", failure_message: null });
        expect(await page("rfd_l")).toMatchObject({ amount: "2.00", reason: "duplicate", status: "requested" });
        expect(await page("rfd_none")).toBeUndefined();
        expect(await page("rfd_z")).toBeUndefined();
        console.info("a: every statement, causation, binds, order ids, guards and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await refund("issued", "rfd_c", issued("rfd_c"));
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "refund-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "refund-incumbent" });
        await refund("failed", "rfd_d", failed("rfd_d"));
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "refund-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay from the start,
        // as the incumbent's own sync does on its target. The implicit group
        // truncates nothing, so a stray row survives on both; the version
        // guards keep a replay from moving a page backwards.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO payments_refund_pages (refund_id,payment_id,amount,currency_code,reason,processor_name,processor_status,status,requested_at,updated_at,last_stream_version) VALUES ('rfd_stray','pay_1',1,'usd','r','stripe','requested','requested',now(),'2026-12-01',1)",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "refund-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        const withoutStray = (r: Record<string, unknown>[]) => r.filter((p) => p.refund_id !== "rfd_stray");
        expect(withoutStray(await rows(native))).toEqual(withoutStray(await rows(inc)));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect((await rows(native)).map((p) => p.refund_id)).toContain("rfd_stray");
        for (const db of [native, inc]) await db.query("DELETE FROM payments_refund_pages WHERE refund_id='rfd_stray'");
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay from the start settles with the incumbent's rows");

        // An operator's rebuild replays even a current group.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // Only PostgreSQL rejects these statements: a missing refund id or
        // order ids, an amount that is not numeric or overflows numeric(12,2),
        // a request or issue time that is not a timestamp, an issue with no
        // time for updated_at or with a wallet part that is not numeric. Each quarantines its stream on both sides, and
        // later facts on it are deferred while another stream moves.
        await refund("requested", "rfd_q1", requested("rfd_q1", { refundId: undefined }));
        await refund("requested", "rfd_q2", requested("rfd_q2", { orderIds: undefined }));
        await refund("issued", "rfd_q2", issued("rfd_q2"));
        await refund("requested", "rfd_q3", requested("rfd_q3", { amount: "abc" }));
        await refund("requested", "rfd_q4", requested("rfd_q4", { amount: 1e21 }));
        await refund("requested", "rfd_q5", requested("rfd_q5", { requestedAt: "soon" }));
        await refund("requested", "rfd_q6", requested("rfd_q6"));
        await refund("issued", "rfd_q6", issued("rfd_q6", { issuedAt: undefined }));
        await refund("requested", "rfd_q7", requested("rfd_q7"));
        await refund("issued", "rfd_q7", issued("rfd_q7", { balanceCreditRefundAmount: "some" }));
        await refund("issued", "rfd_a", issued("rfd_a", { processorStatus: "succeeded_again" }));
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("rfd_q3") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "refund-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("rfd_q3"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // Binds this port does not build stall the native group without
        // writing: an array reason, an object reason and an object remedy id.
        // The incumbent applies each on handback.
        const stalls: [string, string, Record<string, unknown>][] = [
          ["c", "rfd_s1", requested("rfd_s1", { reason: ["a", "b,c"] })],
          ["o", "rfd_s2", requested("rfd_s2", { reason: { code: "r" } })],
          ["r", "rfd_s3", requested("rfd_s3", { causation: { remedyId: { id: "rem" } } })],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, id, data] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const position = await refund("requested", id, data);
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
          note(label + "-incumbent", String((await ts(native, control, "refund-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page("rfd_s1")).toMatchObject({ reason: '{"a","b,c"}' });
        expect(await page("rfd_s2")).toMatchObject({ reason: '{"code":"r"}' });
        expect(await page("rfd_s3")).toMatchObject({ remedy_id: '{"id":"rem"}' });
        console.info("c, o, r: unported binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        // The native replay stops at the first unported fact, not at the
        // blocked streams: its ledger and checkpoint show where.
        const atC = (await ledger(native)).find((r) => Number(r.global_position) === stalledAt.c);
        note("e-native-c", atC ? String(atC.status) : "none");
        note("e-native-checkpoint", String(Number((await checkpoint(native))?.pos ?? Number.NaN) - stalledAt.c!));
        let incumbentRebuild = "completed";
        await leased(otherControl, "refund-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        const unported = ["rfd_s1", "rfd_s2", "rfd_s3"];
        const keep = (r: Record<string, unknown>[]) => r.filter((p) => !unported.includes(String(p.refund_id)));
        expect(keep(await rows(native))).toEqual(keep(await rows(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams and unported facts");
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
  // 19 handled facts under the prefix; one outside it and another type
  // are passed over.
  "a=applied 21 19",
  "b-incumbent=1",
  "b-native=applied 23 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 23 0",
  "g-steps=reset,completed",
  "g-after=applied 23 0",
  // Seven rejections and a moving stream; rfd_q2's issue is deferred behind
  // its refusal.
  "d=applied 34 11",
  'd-blocked=[["payments.refund-rfd_q1",0],["payments.refund-rfd_q2",1],["payments.refund-rfd_q3",0],["payments.refund-rfd_q4",0],["payments.refund-rfd_q5",0],["payments.refund-rfd_q6",0],["payments.refund-rfd_q7",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  // Each stall is a refused page on the native side.
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 35 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 36 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 37 0",
  "e-steps=reset,recovery database error",
  // The native replay stops at rfd_s1's unported bind, one past its checkpoint.
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'payments.payments-refund-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
];

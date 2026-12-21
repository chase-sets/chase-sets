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
import { module as settlement } from "../../../index";
import { settlementPayoutSchemaMigrations } from "./schema";

const name = "settlement_payout_runner_parity";
const identity = "settlement-payout-projection";
const key = identity + ":settlement:v1";
const leaseName = "projection-group:settlement." + identity;
const eventTypes = [
  "settlement.payout.completed",
  "settlement.payout.failed",
  "settlement.payout.in-transit-recorded",
  "settlement.payout.provider-references-recorded",
  "settlement.payout.requested",
];
const roles = ["payout_source_reader", "payout_target_writer", "payout_lease_writer"] as const;
const schemas = ["payout_events", "payout_native", "payout_control", "payout_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.SETTLEMENT_PAYOUT_RUNNER_URL,
    marker = process.env.SETTLEMENT_PAYOUT_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_PAYOUT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_PAYOUT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_payout_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_payout_runner_parity$/u.test(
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
    throw new Error("invalid payout runner fixture");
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
          [name, "settlement-payout-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(settlement));
    // The deployed display reference unique index and legacy amount trigger.
    for (const migration of settlementPayoutSchemaMigrations)
      for (const statement of migration.statements) await target.query(statement);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO payout_source_reader",
  );
  // A pass upserts and updates payout pages; the reset truncates them.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON settlement_payout_pages TO payout_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO payout_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO payout_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO payout_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO payout_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Settlement's own payout subscription from its handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = settlement.createServices(createProjectionAwarePool(target), {});
  const sets = settlement.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types, sorted; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("settlement", target, source, {
    subscriptionName: "settlement." + identity,
    handlerKind: "projection",
    sourceContextName: "settlement",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["settlement."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("settlement", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Settlement declares its groups in context.json rather than building them.
  expect("buildProjectionGroups" in settlement).toBe(false);
  const groups = (settlement.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...settlement, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the payout lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='settlement' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Amounts and timestamps as the server renders them.
async function pages(db: PgQueryable) {
  return (
    await db.query(
      `SELECT payout_id,account_id,amount::text AS amount,requested_amount::text AS requested_amount,
        fee_amount::text AS fee_amount,net_amount::text AS net_amount,currency_code,destination_reference,note,
        display_reference,status,provider_transfer_reference,provider_payout_reference,provider_status,
        provider_failure_code,provider_failure_message,requested_at::text AS requested_at,updated_at::text AS updated_at,
        sent_at::text AS sent_at,completed_at::text AS completed_at,failed_at::text AS failed_at,failure_reason,
        last_provider_event_at::text AS last_provider_event_at,last_reconciled_at::text AS last_reconciled_at,
        retry_count,next_retry_at::text AS next_retry_at,retry_reason,last_stream_version::text AS last_stream_version
        FROM settlement_payout_pages ORDER BY payout_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "payout-runner-"));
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
        if (!(await done)) throw new Error("payout runner exited without receipt");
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
  "replays stored payout facts natively with the incumbent's pages, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing payout fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_payout_fixture",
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
      const stream = (payoutId: string) => "settlement.payout-" + payoutId;
      const requested = (payoutId: string, payload: Record<string, unknown> = {}, streamId = stream(payoutId)) =>
        appendTo(streamId, "settlement.payout.requested", {
          payoutId,
          accountId: "acc_1",
          amount: "25.00",
          currencyCode: "USD",
          destinationReference: null,
          note: null,
          requestedAt: "2026-12-01T10:00:00Z",
          ...payload,
        } as JsonObject);
      const update = (type: string, payoutId: string, payload: Record<string, unknown>, streamId = stream(payoutId)) =>
        appendTo(streamId, "settlement.payout." + type, { payoutId, ...payload } as JsonObject);
      // A and C share their last eight ULID characters; B is lower case.
      const A = "pyo_01JFXYZ8ABCDEFGHJKMNPQRSTV";
      const B = "pyo_01jfxyz9bbbbbbbbbbcdefghjk";
      const C = "pyo_01JFXYZ8AAAAAAAAAAMNPQRSTV";
      const D = "pyo_01JFXYZAD0D0D0D0D0WXYZ0123";
      const seed = "pyo_seed_completed";
      const ts = (db = inc, c = otherControl, owner = "payout-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "payout-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A full request through provider references, transit and completion;
        // a minimal one with number binds that fails twice; a seed id whose
        // zero amounts the legacy trigger normalizes; a stale redelivery from
        // a second stream; an update for no page; a fact outside the prefix
        // and another type.
        await requested(A, {
          requestedAmount: "25.00",
          feeAmount: "0.75",
          netAmount: "24.25",
          destinationReference: "ba_1",
          note: "weekly",
        });
        await update("provider-references-recorded", A, {
          providerTransferReference: "tr_1",
          providerPayoutReference: "po_1",
          providerStatus: "pending",
          recordedAt: "2026-12-01T11:00:00Z",
        });
        await update("in-transit-recorded", A, {
          providerTransferReference: null,
          providerStatus: "in_transit",
          sentAt: "2026-12-01T12:00:00.5+02:00",
        });
        await update("completed", A, { providerStatus: "paid", completedAt: "2026-12-02T09:00:00Z" });
        await requested(B, { amount: 12.5, currencyCode: "USD" });
        await update("failed", B, {
          failureReason: "bank closed",
          providerStatus: true,
          providerFailureCode: "account_closed",
          providerFailureMessage: "Account closed",
          failedAt: "2026-12-01T13:00:00Z",
        });
        await update("failed", B, { failureReason: "again", failedAt: "2026-12-01T14:00:00Z" });
        await requested(seed, { amount: "5.00", requestedAmount: "0.00", feeAmount: "0.00", netAmount: "0.00" });
        // Version 1 of another stream for A is older than A's version 4.
        await requested(A, { amount: "99.00", requestedAt: "2026-12-03T10:00:00Z" }, stream(A + "_alt"));
        await update("completed", "pyo_missing", { completedAt: "2026-12-02T09:00:00Z" });
        await requested("pyo_z", {}, "settlements.payout-pyo_z");
        await appendTo(stream(A), "settlement.payout.reconciliation-requested", { payoutId: A });
        note("a", await probe());
        await ts();
        await parity();
        const a = await pages(native);
        expect(
          a.map((p) => [p.payout_id, p.status, p.display_reference, p.retry_count, p.last_stream_version]),
        ).toEqual([
          [A, "completed", "PYO-MNPQRSTV", 0, "4"],
          [B, "failed", "PYO-CDEFGHJK", 2, "3"],
          [seed, "requested", seed, 0, "1"],
        ]);
        expect(a[0]).toMatchObject({
          amount: "25.00",
          requested_amount: "25.00",
          fee_amount: "0.75",
          net_amount: "24.25",
          provider_transfer_reference: "tr_1",
          provider_payout_reference: "po_1",
          provider_status: "paid",
          next_retry_at: null,
        });
        expect(a[1]).toMatchObject({
          amount: "12.50",
          requested_amount: "12.50",
          fee_amount: "0.00",
          net_amount: "12.50",
          provider_status: "true",
          provider_failure_code: null,
          provider_failure_message: null,
          retry_reason: "again",
          failure_reason: "again",
        });
        // The amount column binds the requested amount too, so zero requested,
        // fee and net amounts leave the legacy trigger nothing to normalize.
        expect(a[2]).toMatchObject({
          amount: "0.00",
          requested_amount: "0.00",
          fee_amount: "0.00",
          net_amount: "0.00",
        });
        console.info("a: full and minimal payouts through every update, a seed id, a stale redelivery and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await requested(D, { amount: "7.00" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "payout-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payout-incumbent" });
        await update("provider-references-recorded", D, {
          providerPayoutReference: "po_d",
          recordedAt: "2026-12-01T15:00:00Z",
        });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payout-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO settlement_payout_pages (payout_id,account_id,amount,currency_code,status,requested_at,updated_at) VALUES ('pyo_stray','acc_1',1,'USD','requested',now(),now())",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "payout-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await pages(native)).map((p) => p.payout_id)).not.toContain("pyo_stray");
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
        // truncate, and the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE payout_dependent (payout_id text REFERENCES settlement_payout_pages (payout_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pages(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE payout_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // PostgreSQL's rejections: a request without an account, an amount
        // that is not a number, a bad time, an amount past numeric(12, 2) and
        // a display reference that collides with A's. Each quarantines its
        // stream and defers later facts, while another stream keeps moving.
        const q = (n: number) => "pyo_q" + n;
        await requested(q(1), { accountId: undefined });
        await update("completed", q(1), { completedAt: "2026-12-02T10:00:00Z" });
        await requested(q(2), { amount: "abc" });
        await requested(q(3), { requestedAt: "soon" });
        await requested(q(4), { amount: "1e20" });
        await requested(C);
        await update("completed", D, { providerStatus: "paid", completedAt: "2026-12-02T11:00:00Z" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        expect((await pages(native)).find((p) => p.payout_id === D)).toMatchObject({ status: "completed" });
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        for (const blocked of [q(3), C]) {
          note("d-retry-" + blocked, await probe({ retry: stream(blocked) }));
          const retried = await leased(otherControl, "payout-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(stream(blocked), ctx),
          );
          note("d-retry-incumbent-" + blocked, String(retried.state));
        }
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        await parity();
        // The incumbent's collision retry runs in the transaction its unique
        // violation aborted; the native runner records its fixed rejection.
        const collision =
          "SELECT error_message FROM event_projection_poison_events WHERE projection_key=$1 AND stream_id=$2";
        expect((await inc.query(collision, [key, stream(C)])).rows).toEqual([
          { error_message: expect.stringContaining("current transaction is aborted") },
        ]);
        expect((await native.query(collision, [key, stream(C)])).rows).toEqual([
          { error_message: expect.stringContaining("payout mutation rejected") },
        ]);
        console.info("d: PostgreSQL rejections and a display reference collision quarantine the same streams");

        // An array member (a PostgreSQL array literal) and an object member
        // (its JSON.stringify text) bound directly: the incumbent writes each as
        // text; the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        for (const [label, payoutId, extra, stored] of [
          ["c", "pyo_c2", { note: ["x"] }, { note: '{"x"}' }],
          ["o", "pyo_o", { destinationReference: { en: "x" } }, { destination_reference: '{"en":"x"}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await requested(payoutId, extra);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the page unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await pages(native)).map((p) => p.payout_id)).not.toContain(payoutId);
          note(label + "-incumbent", String((await ts(native, control, "payout-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await pages(native)).find((p) => p.payout_id === payoutId)).toMatchObject(stored);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "payout-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const without = (rows: Awaited<ReturnType<typeof pages>>) =>
          rows.filter((r) => !["pyo_c2", "pyo_o"].includes(String(r.payout_id)));
        expect(await pages(native)).toEqual(without(await pages(inc)));
        // Each side took the same operator retries above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The stream and type filters pass over two facts; the stale
        // redelivery and the update for no page change no row.
        "a=applied 12 10",
        "b-incumbent=1",
        "b-native=applied 14 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 14 0",
        "g-steps=reset,completed",
        "g-after=applied 14 0",
        "h-rebuild=recovery stalled",
        "d=applied 21 7",
        `d-blocked=[["settlement.payout-${C}",0],["settlement.payout-pyo_q1",1],["settlement.payout-pyo_q2",0],["settlement.payout-pyo_q3",0],["settlement.payout-pyo_q4",0]]`,
        "d-retry-pyo_q3=still blocked",
        "d-retry-incumbent-pyo_q3=still-blocked",
        `d-retry-${C}=still blocked`,
        `d-retry-incumbent-${C}=still-blocked`,
        "d-retry-none=already resolved",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 22 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 23 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'settlement.settlement-payout-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

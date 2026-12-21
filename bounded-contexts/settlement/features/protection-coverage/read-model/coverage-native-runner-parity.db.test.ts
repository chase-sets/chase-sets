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
import { settlementProtectionCoverageSchemaMigrations } from "./protection-coverage-schema";

const name = "settlement_protection_coverage_runner_parity";
const identity = "settlement-protection-coverage-projection";
const key = identity + ":settlement:v1";
const leaseName = "projection-group:settlement." + identity;
const eventTypes = [
  "settlement.protection-coverage.expired.v1",
  "settlement.protection-coverage.recovery-posted.v1",
  "settlement.protection-coverage.rejected.v1",
  "settlement.protection-coverage.released.v1",
  "settlement.protection-coverage.reserved.v1",
  "settlement.protection-coverage.settled.v1",
];
const roles = ["coverage_source_reader", "coverage_target_writer", "coverage_lease_writer"] as const;
const schemas = [
  "coverage_events",
  "coverage_native",
  "coverage_control",
  "coverage_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SETTLEMENT_COVERAGE_RUNNER_URL,
    marker = process.env.SETTLEMENT_COVERAGE_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_COVERAGE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_COVERAGE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_protection_coverage_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_protection_coverage_runner_parity$/u.test(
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
    throw new Error("invalid protection coverage runner fixture");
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
          [name, "settlement-protection-coverage-runner-parity:" + marker, roles, major],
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
    // The deployed recovery total columns.
    for (const migration of settlementProtectionCoverageSchemaMigrations)
      for (const statement of migration.statements) await target.query(statement);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO coverage_source_reader",
  );
  // A pass writes the coverage, rejection and recovery rows; the reset truncates them.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON settlement_protection_coverage,settlement_protection_coverage_rejections,settlement_protection_coverage_recoveries TO coverage_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO coverage_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO coverage_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO coverage_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO coverage_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Settlement's own protection coverage subscription from its handler set; the runner reads its source from a separate schema here so the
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
  if (!result.acquired) throw new Error("incumbent could not acquire the protection coverage lease");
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
// Amounts, timestamps and jsonb as the server renders them.
async function pages(db: PgQueryable) {
  const rows = async (sql: string) => (await db.query(sql)).rows;
  return {
    coverage: await rows(
      `SELECT coverage_id,remedy_id,support_request_id,currency_code,reserved_amount::text AS reserved_amount,
        consumed_amount::text AS consumed_amount,released_amount::text AS released_amount,
        recovered_gross_amount::text AS recovered_gross_amount,recovery_cost_amount::text AS recovery_cost_amount,
        recovered_net_amount::text AS recovered_net_amount,status,refund_id,policy_version,reason_code,
        reserved_at::text AS reserved_at,terminal_at::text AS terminal_at,updated_at::text AS updated_at,last_stream_version
        FROM settlement_protection_coverage ORDER BY coverage_id`,
    ),
    rejections: await rows(
      `SELECT coverage_id,remedy_id,support_request_id,requested_amount::text AS requested_amount,currency_code,
        reason_code,idempotency_key,rejected_at::text AS rejected_at
        FROM settlement_protection_coverage_rejections ORDER BY coverage_id,idempotency_key`,
    ),
    recoveries: await rows(
      `SELECT recovery_id,coverage_id,remedy_id,recovered_item_id,return_shipment_id,recovery_type,
        gross_amount::text AS gross_amount,cost_amount::text AS cost_amount,net_amount::text AS net_amount,currency_code,
        policy_version,evidence_references::text AS evidence_references,causation_id,recovered_at::text AS recovered_at
        FROM settlement_protection_coverage_recoveries ORDER BY recovery_id`,
    ),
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
  const dir = await mkdtemp(join(tmpdir(), "coverage-runner-"));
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
        if (!(await done)) throw new Error("protection coverage runner exited without receipt");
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
  "replays stored protection coverage facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing protection coverage fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_coverage_fixture",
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
      const pool = (currency: string) => "settlement.protection-reserve-" + currency;
      const USD = pool("USD");
      const fact = (type: string, payload: Record<string, unknown>, streamId = USD) =>
        appendTo(streamId, "settlement.protection-coverage." + type + ".v1", payload as JsonObject);
      const reserve = (coverageId: string, payload: Record<string, unknown> = {}, streamId = USD) =>
        fact(
          "reserved",
          {
            coverageId,
            remedyId: "rem_" + coverageId,
            supportRequestId: "sup_" + coverageId,
            currencyCode: "USD",
            reservedAmount: "12.50",
            policyVersion: "v1",
            occurredAt: "2026-12-01T10:00:00Z",
            ...payload,
          },
          streamId,
        );
      const recovery = (
        recoveryId: string,
        coverageId: string,
        payload: Record<string, unknown> = {},
        streamId = USD,
      ) =>
        fact(
          "recovery-posted",
          {
            recoveryId,
            coverageId,
            remedyId: "rem_" + coverageId,
            recoveredItemId: "itm_" + recoveryId,
            returnShipmentId: "shp_" + recoveryId,
            recoveryType: "resale",
            grossAmount: "10.00",
            costAmount: 1,
            netAmount: "9.00",
            currencyCode: "USD",
            policyVersion: "v1",
            evidenceReferences: [{ kind: "photo", id: "p_1", n: 1e21 }],
            causationId: null,
            occurredAt: "2026-12-03T10:00:00Z",
            ...payload,
          },
          streamId,
        );
      const ts = (db = inc, c = otherControl, owner = "coverage-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "coverage-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const coverageIds = async (db: PgQueryable) => (await pages(db)).coverage.map((r) => String(r.coverage_id));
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
        // A reservation settled and then recovered twice (the redelivered
        // recovery adds its totals again, as the incumbent's does); one
        // released; one expired and then released, which the status guard
        // ignores; a rejection and its redelivery; allocations that are not
        // objects; a stale redelivery from another stream; a fact outside
        // the prefix and another type.
        await reserve("cov_a", { reservedAmount: 12.5 });
        await fact("settled", {
          coverageId: "cov_a",
          refundId: "ref_a",
          allocation: { platformFundedAmount: "4.00", sellerFundedAmount: "1.00" },
          occurredAt: "2026-12-02T10:00:00.5+02:00",
        });
        await reserve("cov_b");
        await fact("released", {
          coverageId: "cov_b",
          releasedAmount: "12.50",
          reasonCode: "remedy-withdrawn",
          occurredAt: "2026-12-02T11:00:00Z",
        });
        await reserve("cov_c");
        await fact("expired", {
          coverageId: "cov_c",
          releasedAmount: 12.5,
          reasonCode: null,
          occurredAt: "2026-12-02T12:00:00Z",
        });
        await fact("released", {
          coverageId: "cov_c",
          releasedAmount: "1.00",
          reasonCode: "late",
          occurredAt: "2026-12-02T13:00:00Z",
        });
        const rejected = {
          coverageId: "cov_r",
          remedyId: "rem_r",
          supportRequestId: "sup_r",
          requestedAmount: "99.00",
          currencyCode: "USD",
          reasonCode: "insufficient-reserve",
          idempotencyKey: "idem_r",
          occurredAt: "2026-12-02T14:00:00Z",
        };
        await fact("rejected", rejected);
        await fact("rejected", { ...rejected, occurredAt: "2026-12-02T15:00:00Z" });
        await recovery("rcv_1", "cov_a");
        await recovery("rcv_1", "cov_a", { occurredAt: "2026-12-04T10:00:00Z" });
        await recovery("rcv_2", "cov_a", { evidenceReferences: null, causationId: "evt_x", grossAmount: 0 });
        await reserve("cov_s");
        await fact(
          "settled",
          { coverageId: "cov_s", refundId: null, allocation: {}, occurredAt: "2026-12-02T16:00:00Z" },
          pool("GBP"),
        );
        await reserve("cov_a", { reservedAmount: "1.00" }, pool("EUR"));
        await reserve("cov_z", {}, "settlements.protection-reserve-USD");
        await appendTo(USD, "settlement.protection-coverage.reserved.v2", { coverageId: "cov_y" });
        note("a", await probe());
        await ts();
        await parity();
        const a = await pages(native);
        expect(a.coverage.map((r) => [r.coverage_id, r.status, r.last_stream_version])).toEqual([
          ["cov_a", "settled", 12],
          ["cov_b", "released", 4],
          ["cov_c", "expired", 6],
          ["cov_s", "reserved", 13],
        ]);
        expect(a.coverage[0]).toMatchObject({
          reserved_amount: "12.50",
          consumed_amount: "4.00",
          recovered_gross_amount: "20.00",
          recovery_cost_amount: "3.00",
          recovered_net_amount: "27.00",
        });
        expect(a.rejections).toHaveLength(1);
        expect(a.recoveries.map((r) => [r.recovery_id, r.evidence_references])).toEqual([
          ["rcv_1", '[{"n": 1000000000000000000000, "id": "p_1", "kind": "photo"}]'],
          ["rcv_2", "null"],
        ]);
        console.info("a: a full lifecycle, terminations, rejections, recoveries, a stale redelivery and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        const EUR = pool("EUR");
        await reserve("cov_d", { currencyCode: "EUR" }, EUR);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "coverage-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "coverage-incumbent" });
        await fact(
          "released",
          { coverageId: "cov_d", releasedAmount: "12.50", reasonCode: "x", occurredAt: "2026-12-05T10:00:00Z" },
          EUR,
        );
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "coverage-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO settlement_protection_coverage (coverage_id,remedy_id,support_request_id,currency_code,reserved_amount,status,policy_version,reserved_at,updated_at) VALUES ('cov_stray','r','s','USD',1,'reserved','v1',now(),now())",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "coverage-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await coverageIds(native)).not.toContain("cov_stray");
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
          "CREATE TABLE coverage_dependent (coverage_id text REFERENCES settlement_protection_coverage (coverage_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pages(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE coverage_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // Rejections, each on its own pool stream: a reservation without a
        // remedy (and a later fact it defers), an amount that is not a number,
        // a negative amount, a settlement without an allocation (the
        // incumbent's TypeError), one whose allocation is a string (NULL
        // consumed amount) and a recovery without evidence. Each quarantines
        // its stream while another stream keeps moving.
        const q = (n: number) => pool("Q" + n);
        await reserve("cov_q1", { remedyId: undefined }, q(1));
        await fact(
          "released",
          { coverageId: "cov_q1", releasedAmount: "1.00", occurredAt: "2026-12-06T10:00:00Z" },
          q(1),
        );
        await reserve("cov_q2", { reservedAmount: "abc" }, q(2));
        await reserve("cov_q3", { reservedAmount: "-1.00" }, q(3));
        await reserve("cov_q4", {}, q(4));
        await fact("settled", { coverageId: "cov_q4", refundId: "ref_q4", occurredAt: "2026-12-06T11:00:00Z" }, q(4));
        await reserve("cov_q5", {}, q(5));
        await fact("settled", { coverageId: "cov_q5", allocation: "x", occurredAt: "2026-12-06T12:00:00Z" }, q(5));
        await recovery("rcv_q6", "cov_d", { evidenceReferences: undefined }, q(6));
        await reserve("cov_e", { currencyCode: "EUR" }, EUR);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        expect(await coverageIds(native)).toContain("cov_e");
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        for (const blocked of [q(3), q(4)]) {
          note("d-retry-" + blocked, await probe({ retry: blocked }));
          const retried = await leased(otherControl, "coverage-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(blocked, ctx),
          );
          note("d-retry-incumbent-" + blocked, String(retried.state));
        }
        note("d-retry-none", await probe({ retry: pool("NONE") }));
        await parity();
        console.info("d: PostgreSQL rejections and the incumbent's TypeError quarantine the same streams");

        // An array member (a PostgreSQL array literal) and an object member
        // (its JSON.stringify text) bound directly: the incumbent writes each as
        // text; the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        const stalls: [string, () => Promise<number>, (db: PgQueryable) => Promise<unknown>][] = [
          [
            "c",
            () => reserve("cov_c2", { remedyId: ["x"] }, pool("C2")),
            async (db: PgQueryable) => (await pages(db)).coverage.find((r) => r.coverage_id === "cov_c2")?.remedy_id,
          ],
          [
            "o",
            () => fact("rejected", { ...rejected, idempotencyKey: "idem_o", reasonCode: { en: "x" } }, pool("O")),
            async (db: PgQueryable) =>
              (await pages(db)).rejections.find((r) => r.idempotency_key === "idem_o")?.reason_code,
          ],
        ];
        for (const [label, write, check] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await write();
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the row unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await check(native)).toBeUndefined();
          note(label + "-incumbent", String((await ts(native, control, "coverage-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          note(label + "-stored", String(await check(native)));
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "coverage-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The native replay stops again at the first stalled fact.
        const incumbentRows = await pages(inc);
        expect(await pages(native)).toEqual({
          ...incumbentRows,
          coverage: incumbentRows.coverage.filter((r) => r.coverage_id !== "cov_c2"),
          rejections: incumbentRows.rejections.filter((r) => r.idempotency_key !== "idem_o"),
        });
        // Each side took the same operator retries above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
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

// Identical on PostgreSQL 18 and 16.
const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 17 15",
  "b-incumbent=1",
  "b-native=applied 19 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 19 0",
  "g-steps=reset,completed",
  "g-after=applied 19 0",
  "h-rebuild=recovery stalled",
  "d=applied 29 10",
  'd-blocked=[["settlement.protection-reserve-Q1",1],["settlement.protection-reserve-Q2",0],["settlement.protection-reserve-Q3",0],["settlement.protection-reserve-Q4",0],["settlement.protection-reserve-Q5",0],["settlement.protection-reserve-Q6",0]]',
  "d-retry-settlement.protection-reserve-Q3=still blocked",
  "d-retry-incumbent-settlement.protection-reserve-Q3=still-blocked",
  "d-retry-settlement.protection-reserve-Q4=still blocked",
  "d-retry-incumbent-settlement.protection-reserve-Q4=still-blocked",
  "d-retry-none=already resolved",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 30 0",
  'c-stored={"x"}',
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 31 0",
  'o-stored={"en":"x"}',
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'settlement.settlement-protection-coverage-projection' cannot complete rebuild with blocked streams.",
];

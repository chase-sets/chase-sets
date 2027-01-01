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

const name = "payments_wallet_funding_runner_parity";
const identity = "payments-wallet-funding-projection";
const key = identity + ":payments:v1";
const leaseName = "projection-group:payments." + identity;
const eventTypes = [
  "payments.wallet-funding-authorized",
  "payments.wallet-funding-cancelled",
  "payments.wallet-funding-captured",
  "payments.wallet-funding-created",
  "payments.wallet-funding-dispute-recorded",
  "payments.wallet-funding-failed",
  "payments.wallet-funding-fraud-warning-recorded",
  "payments.wallet-funding-quoted",
  "payments.wallet-funding-refund-attention-recorded",
  "payments.wallet-funding-refund-failed",
  "payments.wallet-funding-refund-operation-recorded",
  "payments.wallet-funding-refunded",
  "payments.wallet-funding-submission-claimed",
];
const roles = ["wallet_funding_source_reader", "wallet_funding_target_writer", "wallet_funding_lease_writer"] as const;
const schemas = [
  "wallet_funding_events",
  "wallet_funding_native",
  "wallet_funding_control",
  "wallet_funding_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PAYMENTS_WALLET_FUNDING_RUNNER_URL,
    marker = process.env.PAYMENTS_WALLET_FUNDING_RUNNER_MARKER,
    binary = process.env.PAYMENTS_WALLET_FUNDING_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_WALLET_FUNDING_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_wallet_funding_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_wallet_funding_runner_parity$/u.test(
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
    throw new Error("invalid payments wallet funding runner fixture");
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
          [name, "payments-wallet-funding-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO wallet_funding_source_reader",
  );
  // A pass reads and upserts funding pages; the reset truncates them.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON payments_wallet_funding_pages TO wallet_funding_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO wallet_funding_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO wallet_funding_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO wallet_funding_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO wallet_funding_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Payments' own wallet funding subscription from its
// handler set; the runner reads its source from a separate schema here so the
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
  if (!result.acquired) throw new Error("incumbent could not acquire the wallet funding lease");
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
// The state as jsonb renders it, so member order and number spelling are the
// stored ones.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      "SELECT funding_id,account_id,processor_payment_reference,status,state::text AS state,last_stream_version FROM payments_wallet_funding_pages ORDER BY funding_id",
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
  const dir = await mkdtemp(join(tmpdir(), "wallet-funding-runner-"));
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
        if (!(await done)) throw new Error("wallet funding runner exited without receipt");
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
  "replays stored wallet funding facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing wallet funding fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_wallet_funding_fixture",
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
      const stream = (id: string) => "payments.wallet-funding-" + id;
      const fund = (type: string, id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "payments.wallet-funding-" + type, data as JsonObject);
      const quote = (id: string, extra: Record<string, unknown> = {}) => ({
        fundingId: id,
        accountId: "acc_1",
        requestedAmount: "20.00",
        feeAmount: "0.88",
        grossAmount: "20.88",
        currencyCode: "usd",
        quoteFingerprint: "fp_" + id,
        quotedAt: at,
        savedInstrumentId: null,
        ...extra,
      });
      const fact = (id: string, extra: Record<string, unknown> = {}) => ({
        fundingId: id,
        accountId: "acc_1",
        requestedAmount: "20.00",
        feeAmount: "0.88",
        grossAmount: "20.88",
        currencyCode: "usd",
        processorPaymentReference: "pi_" + id,
        occurredAt: at,
        ...extra,
      });
      const observation = (evidenceId: string, extra: Record<string, unknown> = {}) => ({
        reason: "refund_observation_conflict",
        observation: {
          refundId: "wfr_1",
          processorRefundReference: "re_1",
          amount: "1.00",
          currencyCode: "usd",
          status: "succeeded",
          evidenceId,
          at,
          ...extra,
        },
      });
      const ts = (db = inc, c = otherControl, owner = "wallet-funding-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "wallet-funding-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
      const page = async (fundingId: string) => {
        const row = (await rows(native)).find((p) => p.funding_id === fundingId);
        return row && { ...row, state: JSON.parse(String(row.state)) };
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A funding through quote, claim, creation, authorization, capture,
        // refund operations (one normalized to refused), attention (one
        // repeated under other evidence), partial refunds, a dispute opened and
        // won and fraud warnings (one with no id).
        await fund("quoted", "wfp_a", quote("wfp_a"));
        await fund("submission-claimed", "wfp_a", { at });
        await fund("created", "wfp_a", {
          processorPaymentReference: "pi_a",
          processorRedirectUrl: "https://pay.test/r",
        });
        await fund("authorized", "wfp_a", fact("wfp_a"));
        await fund("captured", "wfp_a", fact("wfp_a"));
        await fund("refund-operation-recorded", "wfp_a", {
          refundId: "wfr_1",
          accountId: "acc_1",
          fundingId: "wfp_a",
          currencyCode: "usd",
          amount: "1.00",
          status: "intent",
          exception: "authority-refused",
        });
        await fund("refund-operation-recorded", "wfp_a", { refundId: "wfr_2", amount: "5.50", status: "reserved" });
        await fund("refund-attention-recorded", "wfp_a", observation("ev_1"));
        await fund("refund-attention-recorded", "wfp_a", observation("ev_2"));
        await fund("refund-attention-recorded", "wfp_a", observation("ev_3", { amount: 1.0 }));
        await fund("refund-attention-recorded", "wfp_a", observation("ev_4", { amount: 1 }));
        await fund("refund-attention-recorded", "wfp_a", {
          reason: "reservation-after-refusal",
          reservation: {
            accountId: "acc_1",
            fundingId: "wfp_a",
            refundId: "wfr_1",
            currencyCode: "usd",
            amount: "1.00",
            reservationId: "rsv_1",
          },
          at,
        });
        await fund("refunded", "wfp_a", { ...fact("wfp_a"), refundAmount: " 5.5 " });
        await fund("dispute-recorded", "wfp_a", { ...fact("wfp_a"), disputeId: "dp_1", lifecycle: "opened" });
        await fund("refunded", "wfp_a", { ...fact("wfp_a"), refundAmount: "1.00" });
        await fund("dispute-recorded", "wfp_a", { ...fact("wfp_a"), disputeId: "dp_1", lifecycle: "won" });
        await fund("fraud-warning-recorded", "wfp_a", { ...fact("wfp_a"), warningId: "fw_1" });
        await fund("fraud-warning-recorded", "wfp_a", {});
        // Created then failed and cancelled; a later creation keeps the status.
        await fund("quoted", "wfp_b", quote("wfp_b"));
        await fund("created", "wfp_b", { processorPaymentReference: "pi_b", processorRedirectUrl: null });
        await fund("failed", "wfp_b", { ...fact("wfp_b"), reason: "provider_failed" });
        await fund("cancelled", "wfp_b", fact("wfp_b"));
        await fund("created", "wfp_b", { processorPaymentReference: "pi_b2", status: "ignored" });
        // A debit keeps why the bank refused it until it is tried again, and a card never does.
        for (const [id, paymentMethodCategory, reason, then] of [
          ["wfp_l", "bank-account", "insufficient-funds", "cancelled"],
          ["wfp_m", "bank-account", "debit-refused", "authorized"],
          ["wfp_n", "bank-account", "stale_pending", "cancelled"],
          ["wfp_o", "card", "account-unavailable", "cancelled"],
        ] as const) {
          await fund("quoted", id, quote(id, { paymentMethodCategory }));
          await fund("failed", id, { ...fact(id), reason });
          await fund(then, id, fact(id));
        }
        // A full refund, and a numeric requested amount that never matches.
        await fund("quoted", "wfp_c", quote("wfp_c"));
        await fund("captured", "wfp_c", fact("wfp_c"));
        await fund("refunded", "wfp_c", { refundAmount: "20" });
        await fund(
          "quoted",
          "wfp_d",
          quote("wfp_d", { requestedAmount: 20, accountId: 7, feeAmount: 1.5, big: 1152921504606846976 }),
        );
        await fund("captured", "wfp_d", { occurredAt: 1.0 });
        await fund("refunded", "wfp_d", { refundAmount: "20.00" });
        await fund("created", "wfp_d", { processorPaymentReference: 42, nested: [1.0, { a: 2.5e-7 }] });
        // Dispute ids as property keys, an undefined lifecycle, an undefined
        // capture time.
        await fund("quoted", "wfp_e", quote("wfp_e"));
        await fund("dispute-recorded", "wfp_e", { disputeId: 1.0, lifecycle: "won" });
        await fund("dispute-recorded", "wfp_e", { disputeId: null, lifecycle: "won" });
        await fund("dispute-recorded", "wfp_e", { lifecycle: "won" });
        await fund("captured", "wfp_e", {});
        await fund("dispute-recorded", "wfp_e", { disputeId: "dp_9" });
        // Refund ids as property keys, over null refunds.
        await fund("quoted", "wfp_f", quote("wfp_f"));
        await fund("created", "wfp_f", { processorPaymentReference: "pi_f", refunds: null });
        await fund("refund-operation-recorded", "wfp_f", { refundId: true, status: "intent", exception: null });
        await fund("refund-operation-recorded", "wfp_f", { refundId: null });
        await fund("refund-operation-recorded", "wfp_f", { status: "intent", exception: "authority-refused" });
        // Fraud warnings over a string, and captures over primitive disputes.
        await fund("quoted", "wfp_g", quote("wfp_g"));
        await fund("created", "wfp_g", { processorPaymentReference: "pi_g", fraudWarningIds: "a\u{1F0CF}" });
        await fund("fraud-warning-recorded", "wfp_g", { warningId: 1 });
        for (const [id, disputes] of [
          ["wfp_h1", ["lost"]],
          ["wfp_h2", ["won"]],
          ["wfp_h3", "x"],
          ["wfp_h4", ""],
          ["wfp_h5", 3],
        ] as const) {
          await fund("quoted", id, quote(id));
          await fund("created", id, { processorPaymentReference: "pi_" + id, disputes });
          await fund("captured", id, fact(id));
        }
        // A paid refund that then fails, and an operator's acknowledgement of
        // one matter: told twice, and the matter again.
        await fund("quoted", "wfp_i", quote("wfp_i"));
        await fund("captured", "wfp_i", fact("wfp_i"));
        await fund("refunded", "wfp_i", { ...fact("wfp_i"), refundAmount: "20.00" });
        await fund("refund-failed", "wfp_i", { ...fact("wfp_i"), refundAmount: " 5.5 ", failureReason: null });
        await fund("refund-attention-recorded", "wfp_i", observation("ev_1"));
        for (const by of ["usr_1", "usr_2"])
          await fund("refund-attention-recorded", "wfp_i", {
            ...observation("ev_1"),
            acknowledgement: { by, reason: "checked", at },
          });
        await fund("refund-attention-recorded", "wfp_i", observation("ev_2"));
        // The same on a disputed funding, and a failure nothing was paid for.
        await fund("quoted", "wfp_j", quote("wfp_j"));
        await fund("captured", "wfp_j", fact("wfp_j"));
        await fund("refunded", "wfp_j", { ...fact("wfp_j"), refundAmount: "1.00" });
        await fund("dispute-recorded", "wfp_j", { ...fact("wfp_j"), disputeId: "dp_j", lifecycle: "lost" });
        await fund("refund-failed", "wfp_j", { ...fact("wfp_j"), refundAmount: "1.00" });
        await fund("quoted", "wfp_k", quote("wfp_k"));
        await fund("refund-failed", "wfp_k", { ...fact("wfp_k"), refundAmount: "1.00" });
        // The funding id is the stream sliced after the prefix, in UTF-16
        // units: empty for a short stream, a card for an astral one.
        await fund("quoted", "wfp_x", quote("wfp_x"), "payments.payment-x");
        await fund("quoted", "wfp_y", quote("wfp_y"), "payments.wallet-funding-\u{1F0CF}");
        // A fact outside the prefix and another type are passed over.
        await fund("quoted", "wfp_z", quote("wfp_z"), "paymentz.wallet-funding-wfp_z");
        await appendTo(stream("wfp_a"), "payments.wallet-funding-viewed", { at } as JsonObject);
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("wfp_a")).toMatchObject({
          account_id: "acc_1",
          processor_payment_reference: "pi_a",
          status: "partially-refunded",
          state: {
            refundedAmount: "6.50",
            disputes: { dp_1: "won" },
            fraudWarningIds: ["fw_1", null],
            refunds: { wfr_1: { status: "refused" }, wfr_2: { status: "reserved" } },
          },
        });
        expect((await page("wfp_a"))!.state.refundAttention).toHaveLength(3);
        expect(await page("wfp_b")).toMatchObject({ status: "cancelled", processor_payment_reference: "pi_b2" });
        expect(await page("wfp_c")).toMatchObject({ status: "refunded" });
        expect(await page("wfp_d")).toMatchObject({
          account_id: "7",
          processor_payment_reference: "42",
          status: "partially-refunded",
        });
        expect((await page("wfp_e"))!.state).toMatchObject({ disputes: { "1": "won", null: "won", undefined: "won" } });
        expect((await page("wfp_e"))!.state).not.toHaveProperty("capturedAt");
        expect(await page("wfp_e")).toMatchObject({ status: "disputed" });
        expect(Object.keys((await page("wfp_f"))!.state.refunds).sort()).toEqual(["null", "true", "undefined"]);
        expect((await page("wfp_g"))!.state.fraudWarningIds).toEqual(["a", "\u{1F0CF}", 1]);
        expect(await page("wfp_i")).toMatchObject({
          status: "partially-refunded",
          state: {
            refundedAmount: "14.50",
            refundAttention: [{ ...observation("ev_1"), acknowledgement: { by: "usr_1", reason: "checked", at } }],
          },
        });
        expect(await page("wfp_j")).toMatchObject({ status: "disputed", state: { refundedAmount: "0.00" } });
        expect(await page("wfp_k")).toMatchObject({ state: { refundedAmount: "-1.00" } });
        expect(await page("")).toMatchObject({ account_id: "acc_1" });
        expect(await page("\u{1F0CF}")).toMatchObject({ status: "quoted" });
        expect(await page("wfp_z")).toBeUndefined();
        console.info("a: every fold branch, property keys, binds, the stream slice and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await fund("authorized", "wfp_c", fact("wfp_c"));
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "wallet-funding-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "wallet-funding-incumbent" });
        await fund("fraud-warning-recorded", "wfp_c", { warningId: "fw_c" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "wallet-funding-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, as the incumbent's own sync does on its
        // target. A stray row shows the truncate ran; the version guard keeps
        // a replay from moving a page backwards.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO payments_wallet_funding_pages (funding_id,account_id,status,state,last_stream_version) VALUES ('wfp_stray','acc_1','quoted','{}',1)",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "wallet-funding-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await rows(native)).map((p) => p.funding_id)).not.toContain("wfp_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group (unlogged, like the
        // group's own) refuses the native truncate, and the refusal leaves the
        // rows and generation untouched.
        await native.query(
          "CREATE UNLOGGED TABLE wallet_funding_dependent (funding_id text REFERENCES payments_wallet_funding_pages (funding_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE wallet_funding_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The handler's throws quarantine the stream on both sides: a state
        // with no quote or status, invalid and oversized refund amounts,
        // null disputes on capture, attention over a non-array or a malformed
        // entry, fraud warnings over null. So does PostgreSQL's rejection of
        // a quote with no account. Later facts on those streams are deferred
        // while another stream moves.
        await fund("created", "wfp_q1", { processorPaymentReference: "pi_q1" });
        await fund("quoted", "wfp_q1", quote("wfp_q1"));
        const quoted = async (id: string, created?: Record<string, unknown>) => {
          await fund("quoted", id, quote(id));
          if (created) await fund("created", id, { processorPaymentReference: "pi_" + id, ...created });
        };
        await quoted("wfp_q2");
        await fund("refunded", "wfp_q2", { refundAmount: "5." });
        await quoted("wfp_q3");
        await fund("refunded", "wfp_q3", { refundAmount: 5 });
        await quoted("wfp_q4", { disputes: null });
        await fund("captured", "wfp_q4", fact("wfp_q4"));
        await quoted("wfp_q5", { refundAttention: {} });
        await fund("refund-attention-recorded", "wfp_q5", observation("ev_1"));
        await quoted("wfp_q6");
        await fund("refund-attention-recorded", "wfp_q6", { reason: "x" });
        await fund("refund-attention-recorded", "wfp_q6", observation("ev_1"));
        await quoted("wfp_q7", { fraudWarningIds: null });
        await fund("fraud-warning-recorded", "wfp_q7", { warningId: "fw" });
        await quoted("wfp_q8", { quote: true });
        await quoted("wfp_q9", { refundedAmount: "9999999999.99" });
        await fund("refunded", "wfp_q9", { refundAmount: "0.01" });
        await quoted("wfp_q10");
        await fund("refunded", "wfp_q10", { refundAmount: "\u0661.00" });
        await fund("authorized", "wfp_a", fact("wfp_a"));
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("wfp_q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "wallet-funding-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("wfp_q2"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: handler throws and PostgreSQL rejections quarantine the same streams; retries match");

        // Shapes this port does not rebuild stall the native group without
        // writing: an array refund id (a property key), an object provider
        // reference (a bind) and refunds that are an array (a spread). The
        // incumbent applies each on handback.
        const stalls: [string, string, string, Record<string, unknown>][] = [
          ["c", "wfp_s1", "refund-operation-recorded", { refundId: ["a", "b"] }],
          ["o", "wfp_s2", "created", { processorPaymentReference: { id: "pi" } }],
          ["r", "wfp_s3", "refund-operation-recorded", { refundId: "wfr_1" }],
        ];
        await quoted("wfp_s1");
        await quoted("wfp_s2");
        await quoted("wfp_s3", { refunds: [1] });
        note("s-setup", await probe());
        await ts();
        await parity();
        const stalledAt: Record<string, number> = {};
        for (const [label, id, type, data] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const before = (await rows(native)).find((p) => p.funding_id === id);
          const position = await fund(type, id, data);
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
          expect((await rows(native)).find((p) => p.funding_id === id)).toEqual(before);
          note(label + "-incumbent", String((await ts(native, control, "wallet-funding-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect((await page("wfp_s1"))!.state.refunds).toHaveProperty(["a,b"]);
        expect(await page("wfp_s2")).toMatchObject({ processor_payment_reference: '{"id":"pi"}' });
        expect((await page("wfp_s3"))!.state.refunds).toMatchObject({ "0": 1, wfr_1: { refundId: "wfr_1" } });
        console.info("c, o, r: unported shapes stall the native group; the incumbent applies them on handback");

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
        await leased(otherControl, "wallet-funding-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        const unported = ["wfp_s1", "wfp_s2", "wfp_s3"];
        const keep = (r: Record<string, unknown>[]) => r.filter((p) => !unported.includes(String(p.funding_id)));
        expect(keep(await rows(native))).toEqual(keep(await rows(inc)));
        // Each side took one operator retry above, so retry counts match too.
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

const RECEIPTS = [
  "empty=applied 0 0",
  // 88 handled facts under the prefix; one outside it and another type
  // are passed over.
  "a=applied 90 88",
  "b-incumbent=1",
  "b-native=applied 92 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 92 0",
  "g-steps=reset,completed",
  "g-after=applied 92 0",
  "h-rebuild=recovery stalled",
  // Throws, a PostgreSQL rejection and a moving stream; wfp_q1's quote is
  // deferred behind its refusal.
  "d=applied 118 26",
  'd-blocked=[["payments.wallet-funding-wfp_q1",1],["payments.wallet-funding-wfp_q10",0],["payments.wallet-funding-wfp_q2",0],["payments.wallet-funding-wfp_q3",0],["payments.wallet-funding-wfp_q4",0],["payments.wallet-funding-wfp_q5",0],["payments.wallet-funding-wfp_q6",0],["payments.wallet-funding-wfp_q7",0],["payments.wallet-funding-wfp_q8",0],["payments.wallet-funding-wfp_q9",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "s-setup=applied 122 4",
  // Each stall is a refused page on the native side.
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 123 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 124 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 125 0",
  "e-steps=reset,recovery database error",
  // The native replay stops at wfp_s1's unported fact, one past its checkpoint.
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'payments.payments-wallet-funding-projection' cannot complete rebuild with blocked streams.",
];

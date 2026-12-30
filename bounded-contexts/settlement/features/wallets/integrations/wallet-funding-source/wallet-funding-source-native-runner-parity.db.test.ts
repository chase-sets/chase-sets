import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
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
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlementModule } from "../../../../index";
import {
  applyKeptWalletFundingFacts,
  createKeptWalletFundingFactStore,
  walletFundingRefundHoldOption,
} from "./wallet-funding-source-projection";

const name = "settlement_wallet_funding_source_runner_parity";
const projectionName = "settlement-wallet-funding-source-projection";
const key = projectionName + ":payments:v1";
const leaseName = "projection-group:settlement." + projectionName;
const eventTypes = ["captured", "refunded", "refund-failed", "dispute-recorded"].map(
  (type) => "payments.wallet-funding-" + type,
);
const channel = "platform_event_store_commits";
const roles = [
  "settlement_wallet_funding_source_source_reader",
  "settlement_wallet_funding_source_target_writer",
  "settlement_wallet_funding_source_lease_writer",
] as const;
const schemas = [
  "settlement_wallet_funding_source_events",
  "settlement_wallet_funding_source_native",
  "settlement_wallet_funding_source_control",
  "settlement_wallet_funding_source_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SETTLEMENT_WALLET_FUNDING_SOURCE_RUNNER_URL,
    marker = process.env.SETTLEMENT_WALLET_FUNDING_SOURCE_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_WALLET_FUNDING_SOURCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_WALLET_FUNDING_SOURCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_wallet_funding_source_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_wallet_funding_source_runner_parity$/u.test(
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
    throw new Error("invalid settlement wallet funding source runner fixture");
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
          [name, "settlement-wallet-funding-source-runner-parity:" + marker, roles, major],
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
  // Settlement's full schema, its event store among it: the command reads and
  // appends to wallet streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(settlementModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO settlement_wallet_funding_source_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON settlement_wallet_funding_kept_facts TO settlement_wallet_funding_source_target_writer;
        GRANT INSERT ON settlement_wallet_funding_kept_fact_actions TO settlement_wallet_funding_source_target_writer;
        GRANT USAGE ON SEQUENCE settlement_wallet_funding_kept_facts_kept_sequence_seq,settlement_wallet_funding_kept_fact_actions_action_sequence_seq TO settlement_wallet_funding_source_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO settlement_wallet_funding_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO settlement_wallet_funding_source_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO settlement_wallet_funding_source_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO settlement_wallet_funding_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO settlement_wallet_funding_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO settlement_wallet_funding_source_target_writer`);
  await control.query(
    `GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO settlement_wallet_funding_source_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO settlement_wallet_funding_source_lease_writer`,
  );
  return { source, native, control, inc, otherControl, passwords };
}

/** What stands against a failed refund, which the incumbent asks Payments. */
const standings = new Map<string, "contradicted" | "unverified" | null>();
/** What the native runner records when Payments cannot be asked. The incumbent records what its read failed with. */
const unasked = "A failed refund is not returned to the balance while Payments cannot be asked.";
/** What it records when the account could not be settled at all. */
const unsettled =
  "The kept facts of this account could not be settled, because a stored record or the database refused it.";
let paymentsAnswers = true;
const services = (target: PgTransactionalPool) =>
  settlementModule.createServices(createProjectionAwarePool(target), {
    walletFundingRefundAttention: {
      refundSettlementHold: async (funding: string, refund: string) => {
        if (!paymentsAnswers) throw new Error(unasked);
        return standings.get(funding + " " + refund) ?? null;
      },
    } as never,
  });

// The worker builds the projection from Settlement's manifest and its wallets;
// the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const own = services(target);
  const matches = settlementModule.buildSubscriptions!(own).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "settlement.wallet-funding-source-projection",
    handlerKind: "projection",
    sourceContextName: "payments",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("settlement", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services: own,
        projectionHandlerSets: [],
        module: {
          ...settlementModule,
          eventSubscriptions: settlementModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          projectionGroups: settlementModule.projectionGroups?.filter((g) => g.projectionName === projectionName),
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only" });
  expect(group?.handlerKind).not.toBe("reaction");
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the settlement wallet funding source lease");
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
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids, positions and times, which are
// the appender's own: an id must have the store's shape and an event one time. A
// refused fact spends positions, so only their order is compared.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
// A rolled back append spends positions. The next one then follows the last event.
async function reposition(db: PgQueryable) {
  await db.query(
    "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
  );
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// The row count of every table: a command that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const { rows: counted } = await db.query(
    rows.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
  return counted;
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
      [projectionName],
    )
  ).rows[0];
}

// The kept facts in the order they came, with each wait in whole minutes: a time is
// the pass's own.
async function kept(db: PgQueryable) {
  return (
    await db.query<{
      funding_id: string;
      event_type: string;
      held_reason: string | null;
      attempt_count: number;
      last_failure_reason: string | null;
    }>(
      `SELECT event_id,event_type,account_id,funding_id,event_data::text AS event_data,event_context::text AS event_context,
        held_reason,attempt_count,operator_user_id,last_failure_reason,
        CASE WHEN next_attempt_at<=now() THEN 'due' ELSE ceil(extract(epoch FROM next_attempt_at-now())/60)::text END AS minutes,
        applying_until IS NOT NULL AS begun,kept_at BETWEEN now()-interval '10 minutes' AND now() AS recent
        FROM settlement_wallet_funding_kept_facts ORDER BY kept_sequence`,
    )
  ).rows;
}
async function actions(db: PgQueryable) {
  return (
    await db.query(
      "SELECT event_id,event_type,account_id,funding_id,action,fact_count,operator_user_id,reason FROM settlement_wallet_funding_kept_fact_actions ORDER BY action_sequence",
    )
  ).rows;
}

type ProbeInput = { prepaid?: boolean; step?: "recover" | "rebuild" | "scheduled"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "settlement-wallet-funding-source-runner-"));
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
        if (!(await done)) throw new Error("settlement wallet funding source runner exited without receipt");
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
  "settles added funds natively with the incumbent's wallets, kept facts, waits, holds, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing settlement wallet funding source fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const targets = [native, inc] as const;

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        // An untraced append's correlation is its first event's id.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        wakes.push({ ...rest, correlationId: minted ? "event" : rest.correlationId, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const payments = createPostgresEventStore({ pool: source });
      const wallets = targets.map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_wallet_funding_source_fixture",
          audit: { performedByUserId: "usr_payments", forAccountId: "acc_payments" },
          ...extra,
        }) as EventStoreContext;
      const fundingStream = (id: string) => "payments.wallet-funding-wfp_" + id;
      const walletStream = (account: string) => "settlement.wallet-acc_" + account;
      // A funding's id starts with its account's.
      const appendFact = async (id: string, type: string, data: Record<string, unknown> = {}, extra?: object) => {
        await payments.appendToStream({
          streamId: fundingStream(id),
          expectedVersion: "any",
          context: context(extra),
          events: [
            {
              eventType: "payments.wallet-funding-" + type,
              payload: {
                fundingId: "wfp_" + id,
                accountId: "acc_" + id[0],
                requestedAmount: "10.00",
                feeAmount: "0.89",
                grossAmount: "10.89",
                currencyCode: "usd",
                processorPaymentReference: null,
                occurredAt: "2026-12-01T10:00:00.000Z",
                ...data,
              } as JsonObject,
            },
          ],
        });
      };
      const captured = (id: string, data: object = {}, extra?: object) =>
        appendFact(id, "captured", { occurredAt: "2026-12-01T09:00:00.000Z", ...data }, extra);
      const refund = (id: string, amount: string) => ({
        refundId: "wfr_" + id,
        refundAmount: amount,
        reservationId: "prr_wfp_" + id + "_wfr_" + id,
        processorRefundReference: "re_" + id,
        factId: "fact_" + id,
      });
      const refunded = (id: string, amount = "4.00", data: object = {}) =>
        appendFact(id, "refunded", { ...refund(id, amount), occurredAt: "2026-12-02T10:00:00.000Z", ...data });
      const refundFailed = (id: string, amount = "4.00", data: object = {}) =>
        appendFact(id, "refund-failed", {
          ...refund(id, amount),
          failureReason: "expired_or_canceled_card",
          failureBalanceTransactionReference: null,
          occurredAt: "2026-12-03T10:00:00.000Z",
          ...data,
        });
      const disputed = (id: string, amount = "4.00", data: object = {}) =>
        appendFact(id, "dispute-recorded", {
          disputeId: "dp_" + id,
          lifecycle: "lost",
          disputeAmount: amount,
          disputeFeeAmount: "15.00",
          occurredAt: "2026-12-04T10:00:00.000Z",
          ...data,
        });
      // The native side finds it in the funding's stream; the incumbent asks Payments.
      const paidReport = async (id: string, says: "contradicted" | "unverified" | null, refundId = "wfr_" + id) => {
        if (says === "contradicted")
          await appendFact(id, "refund-attention-recorded", {
            reason: "refund_terminal_outcome_conflict",
            observation: { refundId, status: "succeeded" },
            reservation: { refundId },
          });
        else
          await appendFact(id, "refund-operation-recorded", {
            refundId,
            status: "failure-awaiting-credit",
            exception: null,
            unverifiedSuccess: says && { evidenceId: "evt_paid", at: "2026-12-03T11:00:00.000Z" },
          });
        standings.set("wfp_" + id + " " + refundId, says);
      };
      const reserve = async (id: string, amount = "4.00") => {
        for (const db of targets)
          expect(
            await services(db).wallets.reservePrepaidRefund(
              {
                accountId: ("acc_" + id[0]) as AccountId,
                fundingId: "wfp_" + id,
                refundId: "wfr_" + id,
                amount,
                currencyCode: "usd",
                reservedAt: "2026-12-01T12:00:00.000Z",
              },
              context(),
            ),
          ).toEqual({ outcome: "reserved", reservationId: refund(id, amount).reservationId });
      };
      const prepaid = (on: boolean) => vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", String(on));
      const enabled = () => process.env.SETTLEMENT_PREPAID_BALANCE_ENABLED === "true";
      const ts = (db = inc, c = otherControl, owner = "settlement-wallet-funding-source-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      prepaid(false);
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "settlement-wallet-funding-source-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await kept(native)).toEqual(await kept(inc));
        expect(await actions(native)).toEqual(await actions(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // What the wallets were told since the last call.
      let told = 0;
      const news = async () => {
        const all = await events(native);
        const fresh = all.slice(told);
        told = all.length;
        return fresh.map((event) => {
          const data = JSON.parse(event.payload) as Record<string, unknown>;
          const about = [data.fundingId ?? data.kind].filter((text) => typeof text === "string");
          return [event.stream_id.slice(walletStream("").length), event.event_type.split(".")[2], ...about].join(" ");
        });
      };
      // The facts that are kept, and why each waits or is held.
      const aside = async () =>
        (await kept(native)).map((row) =>
          [
            row.funding_id.slice(4),
            row.event_type.slice("payments.wallet-funding-".length),
            row.held_reason ?? (row.attempt_count === 0 ? "waits" : "failed " + String(row.attempt_count)),
          ].join(" "),
        );
      // Every account that waits after a failure is due, or is not for an hour.
      const due = async (now: boolean) => {
        for (const db of targets)
          await db.query(
            "UPDATE settlement_wallet_funding_kept_facts SET next_attempt_at=now()+$1::interval,applying_until=NULL WHERE next_attempt_at IS NOT NULL",
            [now ? "-1 minute" : "1 hour"],
          );
      };
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      await withProbe(config, fixture.passwords, async (raw) => {
        const probe = (input: ProbeInput = {}) => raw({ prepaid: enabled(), ...input });
        // Recovery steps until one settles or refuses, starting after "first".
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        // One pass on each side, and the same result.
        const both = async (label: string) => {
          note(label, await probe());
          await ts();
          await parity();
        };
        note("empty", await probe());

        // While it is off every fact is only kept, in the order they came. An open
        // dispute and another type pass by.
        await captured(
          "a1",
          {},
          { trace: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" } },
        );
        await disputed("a1", "4.00", { lifecycle: "opened" });
        await appendFact("a2", "failed", { reason: "declined" });
        await captured("b1");
        await captured("b2", { requestedAmount: "7.50", feeAmount: "0.00", grossAmount: "7.50" });
        await refunded("b1");
        await disputed("a1");
        // A host that was not told whether it is on keeps nothing.
        note("a-untold", await raw({}));
        expect(await kept(native)).toEqual([]);
        await both("a");
        expect(await news()).toEqual([]);
        expect(await aside()).toEqual([
          "a1 captured waits",
          "b1 captured waits",
          "b2 captured waits",
          "b1 refunded waits",
          "a1 dispute-recorded waits",
        ]);
        console.info("a: every fact is kept while it is off");

        // On: an arriving fact, and then the accounts that wait. b1 was refunded and
        // never credited, so its facts are held, and b2 is credited.
        prepaid(true);
        await captured("c1");
        await both("b");
        note("b-news", (await news()).join(", "));
        expect(await aside()).toEqual([
          "b1 captured refund-without-reservation",
          "b1 refunded refund-without-reservation",
        ]);
        // A later fact of a held funding is held with it.
        await disputed("b1");
        await captured("b3");
        await both("b-held");
        note("b-held-news", (await news()).join(", "));
        console.info("b: kept facts are applied in order and a refund nobody reserved is held");

        // A paid refund ends its reservation, and one that failed after all returns
        // its money. One without a reservation is recorded, and each only once.
        await reserve("c1");
        await news();
        await refunded("c1");
        await refunded("c1");
        await refundFailed("c1");
        await refundFailed("c1");
        await captured("c2");
        await refunded("c2", "3.00");
        await refunded("c2", "3.00");
        await refundFailed("c2", "3.00", { failureReason: null, failureBalanceTransactionReference: " txn_1 " });
        await refunded("d1", "1.00");
        await both("c");
        note("c-news", (await news()).join(", "));
        console.info("c: refunds are committed, returned and recorded once");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await captured("e1");
        const before = await token(control);
        note("d-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-wallet-funding-source-incumbent" });
        await captured("e2");
        const handedBack = await token(control);
        await both("d-native");
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-wallet-funding-source-native" });
        console.info("d: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Settlement as a wake context notifies as the incumbent does.
        await captured("f1", {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await captured("f2");
        for (const db of targets) await reposition(db);
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toHaveLength(3);
        await parity();
        console.info("w: commit wakes");

        // A failed refund waits while a report that it was paid is unchecked, and the
        // account's later facts wait behind it.
        await captured("h1");
        await both("h-credited");
        await reserve("h1");
        await refunded("h1");
        await both("h-paid");
        await news();
        await paidReport("h1", "unverified");
        await refundFailed("h1");
        await captured("h2");
        await both("h-unchecked");
        expect(await news()).toEqual([]);
        expect((await aside()).slice(-2)).toEqual(["h1 refund-failed failed 1", "h2 captured waits"]);
        // Not due, it is not asked again. Due, it waits longer each time.
        await captured("f3");
        await both("h-not-due");
        await due(true);
        await captured("f4");
        await both("h-again");
        expect((await aside()).slice(-2)).toEqual(["h1 refund-failed failed 2", "h2 captured waits"]);
        await news();
        await paidReport("h1", null);
        await due(true);
        await captured("f5");
        await both("h-checked");
        note("h-checked-news", (await news()).join(", "));
        // A report that it was paid holds that one fact, and only it.
        await captured("i1");
        await both("i-credited");
        await reserve("i1");
        await refunded("i1");
        await paidReport("i1", "contradicted");
        await refundFailed("i1");
        await disputed("i1", "2.00", { disputeFeeAmount: "0.00" });
        await news();
        await both("i-contradicted");
        expect((await aside()).at(-1)).toBe("i1 refund-failed refund-failure-contradicted");
        note("i-news", (await news()).join(", "));
        // The same, found while the fact is kept.
        prepaid(false);
        await captured("j1");
        await refundFailed("j1");
        await captured("j2");
        await paidReport("j1", "contradicted");
        await both("j-kept");
        prepaid(true);
        await captured("f6");
        await both("j-contradicted");
        expect((await aside()).at(-1)).toBe("j1 refund-failed refund-failure-contradicted");
        await news();
        console.info("h: a failed refund waits for, or is held by, a report that it was paid");

        // A kept fact the wallet refuses stops its account, which is tried again
        // after longer and longer waits, until an operator sets the fact aside.
        prepaid(false);
        await captured("k1");
        await captured("k1", { requestedAmount: "12.00", grossAmount: "12.89" });
        await captured("k2");
        await both("k-kept");
        prepaid(true);
        await captured("k3");
        await both("k-refused");
        expect(await news()).toEqual(["k opened", "k prepaid-funded wfp_k1"]);
        expect((await aside()).slice(-3)).toEqual(["k1 captured failed 1", "k2 captured waits", "k3 captured waits"]);
        for (const label of ["k-second", "k-third"]) {
          await due(true);
          await captured("f7");
          await both(label);
        }
        const { rows: failing } = await inc.query<{ event_id: string }>(
          "SELECT event_id FROM settlement_wallet_funding_kept_facts WHERE attempt_count=3 AND held_reason IS NULL",
        );
        expect(failing).toHaveLength(1);
        const stuck = failing[0]!.event_id;
        await due(false);
        for (const db of targets)
          expect(
            await services(db).wallets.setAsideKeptFundingFact(stuck, { reason: "wrong amount" }, context()),
          ).toMatchObject({ outcome: "set-aside" });
        await captured("k1");
        await both("k-aside");
        note("k-aside-kept", (await aside()).join(", "));
        for (const db of targets)
          note(
            "k-return",
            JSON.stringify(
              await services(db).wallets.returnKeptFundingFacts(stuck, { reason: "try again" }, context()),
            ),
          );
        await captured("f8");
        await both("k-returned");
        note("k-returned-kept", (await aside()).join(", "));
        await due(false);
        await news();
        console.info("k: a refused fact waits, is set aside and is returned");

        // More accounts wait than one arrival catches up.
        prepaid(false);
        for (let i = 0; i < 30; i++)
          await captured("m" + String(i), { accountId: "acc_many_" + String(i).padStart(2, "0") });
        await both("m-kept");
        prepaid(true);
        await captured("f9");
        await both("m-first");
        expect((await news()).filter((line) => line.includes("prepaid-funded"))).toHaveLength(26);
        await captured("f10");
        await both("m-second");
        expect((await news()).filter((line) => line.includes("prepaid-funded"))).toHaveLength(6);
        console.info("m: 25 accounts for each arrival");

        // A lost recovery marker replays every fact. Each is decided already or kept
        // already, so no wallet changes. An account that still waits keeps the facts it
        // had applied again, behind the one it waits for.
        for (const db of targets)
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const settledEvents = await events(native);
        const settledKept = await kept(native);
        note("r-steps", await recoverUntilSettled());
        let settled = "completed";
        await leased(otherControl, "settlement-wallet-funding-source-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("r-incumbent", settled);
        await parity();
        expect(await events(native)).toEqual(settledEvents);
        const replayed = await kept(native);
        expect(replayed.slice(0, settledKept.length)).toEqual(settledKept);
        note("r-kept", (await aside()).slice(settledKept.length).join(", "));
        expect(await generation(native)).toEqual(await generation(inc));
        note("r-current", await probe({ step: "recover" }));
        note("r-after", await probe());
        // An operator's rebuild replays even a current group.
        note("r-rebuild", await recoverUntilSettled(await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(settledEvents);
        expect(await kept(native)).toEqual(replayed);
        console.info("r: a replay changes no wallet");

        // The ledger write after the append fails: the wallet and the checkpoint
        // both roll back with it.
        await captured("n1");
        const unapplied = { events: await events(native), heads: await heads(native), at: await checkpoint(native) };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("n-refused", await probe());
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect((await checkpoint(native))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        await both("n-again");
        console.info("n: an append commits only with its ledger row");

        // An amount in a form Payments never writes, and a payload that is no object,
        // stall the group before the fact until the source is mended. The incumbent
        // stalls on the second alone.
        await captured("o1", { requestedAmount: "10" });
        note("s-amount", await probe());
        await source.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{requestedAmount}','\"10.00\"') WHERE stream_id=$1",
          [fundingStream("o1")],
        );
        await captured("o2");
        const { rows: whole } = await source.query<{ payload: string }>(
          "SELECT payload::text AS payload FROM event_store_events WHERE stream_id=$1",
          [fundingStream("o2")],
        );
        await source.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [fundingStream("o2")]);
        note("s-data", await probe());
        let refused = "applied";
        await ts().catch(() => {
          refused = "stalled";
        });
        note("s-data-incumbent", refused);
        await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
          fundingStream("o2"),
          whole[0]!.payload,
        ]);
        await both("s-mended");
        console.info("s: a form Payments never writes stalls");

        // An arriving fact the wallet refuses, with nothing kept before it,
        // quarantines its funding's stream and no other: another amount for a funding,
        // other figures for a dispute, and a wallet whose history cannot be read.
        for (const store of wallets)
          await store.appendToStream({
            streamId: walletStream("u"),
            expectedVersion: "any",
            context: context(),
            events: [{ eventType: "settlement.wallet.opened.v1", payload: {} }],
          });
        for (const db of targets)
          await db.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [walletStream("u")]);
        await captured("o1", { requestedAmount: "11.00" });
        await disputed("o1");
        await disputed("o2");
        await disputed("o2", "5.00");
        await captured("u1");
        await captured("o3");
        await both("q");
        note(
          "q-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(fundingStream("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "settlement-wallet-funding-source-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(fundingStream(id), ctx),
              )
            ).state,
          );
        note("q-retry", await probe({ retry: fundingStream("o2") }));
        note("q-retry-incumbent", await retryIncumbent("o2"));
        note("q-retry-none", await probe({ retry: fundingStream("o3") }));
        await parity();
        await source.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{requestedAmount}','\"10.00\"') WHERE stream_id=$1 AND stream_version=2",
          [fundingStream("o1")],
        );
        note("q-late", await probe({ retry: fundingStream("o1") }));
        note("q-late-incumbent", await retryIncumbent("o1"));
        await parity();
        console.info("q: the wallet's throws quarantine the same fundings; a retry appends");

        // Settlement's payout job applies what is kept as well, for a hundred accounts a
        // pass and with nothing arriving. While it is off it does nothing.
        const scheduled = async (label: string) => {
          note(label, await probe({ step: "scheduled" }));
          const own = services(inc);
          const { applied, held, failed } = await applyKeptWalletFundingFacts(
            own.wallets,
            createKeptWalletFundingFactStore(own.db),
            { limit: 100, ...walletFundingRefundHoldOption(own.walletFundingRefundAttention) },
          );
          note(label + "-incumbent", `${applied} applied ${held} held ${failed} failed`);
          await parity();
        };
        for (const db of targets) await reposition(db);
        prepaid(false);
        await captured("v1");
        await disputed("v1");
        await captured("x1");
        await refunded("x1");
        await captured("y1");
        await refundFailed("y1");
        await captured("y2");
        await paidReport("y1", "unverified");
        await captured("z1");
        await refundFailed("z1");
        await captured("z2");
        await paidReport("z1", "contradicted");
        await captured("t1");
        await captured("t1", { requestedAmount: "12.00", grossAmount: "12.89" });
        await captured("t2");
        await both("p-kept");
        const waiting = await kept(native);
        await news();
        await scheduled("p-off");
        expect(await news()).toEqual([]);
        expect(await kept(native)).toEqual(waiting);
        prepaid(true);
        await scheduled("p-on");
        note("p-on-news", (await news()).join(", "));
        note("p-on-kept", (await aside()).slice(-8).join(", "));
        // None of them is due.
        await scheduled("p-again");
        // Payments cannot be asked, so the failed refund waits longer: it refuses the read,
        // and then the session.
        const reader = roles[0];
        for (const [label, off, on] of [
          [
            "p-unasked",
            `REVOKE SELECT ON event_store_events FROM ${reader}`,
            `GRANT SELECT ON event_store_events TO ${reader}`,
          ],
          ["p-unopened", `ALTER ROLE ${reader} NOLOGIN`, `ALTER ROLE ${reader} LOGIN`],
        ] as const) {
          await due(true);
          paymentsAnswers = false;
          await source.query(off);
          await scheduled(label);
          paymentsAnswers = true;
          await source.query(on);
          expect((await kept(native)).map((row) => row.last_failure_reason)).toContain(unasked);
          expect(await news()).toEqual([]);
        }
        await due(true);
        await paidReport("y1", null);
        await scheduled("p-checked");
        note("p-checked-news", (await news()).join(", "));
        await due(false);

        // A second refund of the same funding fails after the native pass asked Payments, and
        // Payments has it on record that this one was paid. The pass asks again and holds it.
        prepaid(false);
        await captured("g1");
        await refundFailed("g1");
        await both("p-late-kept");
        prepaid(true);
        await news();
        const [history, facts] = await Promise.all([source.connect(), native.connect()]);
        const blocked = async (schema: string, table: string) => {
          await vi.waitFor(
            async () => {
              const { rows } = await pools.admin.query(
                "SELECT FROM pg_locks WHERE NOT granted AND relation=($1||'.'||$2)::regclass",
                [schema, table],
              );
              expect(rows).toHaveLength(1);
            },
            { timeout: 7_000, interval: 20 },
          );
        };
        const keptTable = "settlement_wallet_funding_kept_facts";
        let pass: Promise<string> | undefined;
        try {
          await history.query("BEGIN");
          await history.query("LOCK TABLE event_store_events IN ACCESS EXCLUSIVE MODE");
          pass = probe({ step: "scheduled" });
          pass.catch(() => undefined);
          await blocked(schemas[0], "event_store_events");
          await facts.query("BEGIN");
          await facts.query(`LOCK TABLE ${keptTable} IN ACCESS EXCLUSIVE MODE`);
          await history.query("COMMIT");
          await blocked(schemas[1], keptTable);
          await paidReport("g1", "contradicted", "wfr_g1_later");
          await refundFailed("g1", "1.00", { refundId: "wfr_g1_later" });
          const { rows: later } = await source.query<{ event_id: string; payload: unknown }>(
            "SELECT event_id,payload FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version DESC LIMIT 1",
            [fundingStream("g1")],
          );
          for (const db of [facts, inc])
            await createKeptWalletFundingFactStore(db).keep({
              eventId: later[0]!.event_id,
              eventType: eventTypes[2],
              accountId: "acc_g",
              fundingId: "wfp_g1",
              data: later[0]!.payload,
              context: context(),
            } as never);
          await facts.query("COMMIT");
          note("p-late", await pass);
        } finally {
          for (const client of [history, facts]) {
            await client.query("ROLLBACK");
            client.release();
          }
          await pass?.catch(() => undefined);
        }
        await scheduled("p-late-again");
        note("p-late-news", (await news()).join(", "));
        expect((await aside()).at(-1)).toBe("g1 refund-failed refund-failure-contradicted");
        await due(false);

        // A stored fact that this runner cannot read stops only its account, which waits
        // like any other that failed. When not even that can be written, it is named.
        await native.query(
          `INSERT INTO ${keptTable} (event_id,event_type,account_id,funding_id,event_data,event_context)
            VALUES ('evt_unreadable',$1,'acc_unreadable','wfp_unreadable','{}',$2)`,
          [eventTypes[0], JSON.stringify(context())],
        );
        await native.query(`CREATE FUNCTION refuse_update() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
          CREATE TRIGGER refuse_update BEFORE UPDATE ON ${keptTable} FOR EACH ROW EXECUTE FUNCTION refuse_update()`);
        note("p-unwritten", await probe({ step: "scheduled" }));
        expect((await kept(native)).at(-1)).toMatchObject({ attempt_count: 0, last_failure_reason: null });
        await native.query(`DROP TRIGGER refuse_update ON ${keptTable}; DROP FUNCTION refuse_update()`);
        note("p-unsettled", await probe({ step: "scheduled" }));
        expect((await kept(native)).at(-1)).toMatchObject({
          event_id: "evt_unreadable",
          attempt_count: 1,
          minutes: "1",
          last_failure_reason: unsettled,
          held_reason: null,
        });
        note("p-unsettled-again", await probe({ step: "scheduled" }));
        await native.query(`DELETE FROM ${keptTable} WHERE event_id='evt_unreadable'`);
        await parity();
        // More accounts wait than one pass takes.
        prepaid(false);
        for (let i = 0; i < 102; i++)
          await captured("l" + String(i), { accountId: "acc_lots_" + String(i).padStart(3, "0") });
        await both("p-many");
        await both("p-more");
        prepaid(true);
        await scheduled("p-first");
        await scheduled("p-second");
        expect((await news()).filter((line) => line.includes("prepaid-funded"))).toHaveLength(102);
        console.info("p: kept facts are applied on a schedule");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a-untold=page refused",
        "a=applied 7 6",
        "b=applied 8 1",
        "b-news=c opened, c prepaid-funded wfp_c1, a opened, a prepaid-funded wfp_a1, a prepaid-dispute-lost-recorded wfp_a1, a prepaid-clawed-back wfp_a1, a ledger-entry-posted fee, a negative-balance-entered, b opened, b prepaid-funded wfp_b2",
        "b-held=applied 10 2",
        "b-held-news=b prepaid-funded wfp_b3",
        "c=applied 19 9",
        "c-news=c prepaid-refund-committed wfp_c1, c prepaid-refund-failure-credited wfp_c1, c prepaid-funded wfp_c2, c prepaid-refund-exception-recorded wfp_c2, c prepaid-refund-exception-recorded wfp_c2, d opened, d prepaid-refund-exception-recorded wfp_d1",
        "d-incumbent=1",
        "d-native=applied 21 1",
        "w=applied 23 2",
        "h-credited=applied 24 1",
        "h-paid=applied 25 1",
        "h-unchecked=applied 28 2",
        "h-not-due=applied 29 1",
        "h-again=applied 30 1",
        "h-checked=applied 32 1",
        "h-checked-news=f prepaid-funded wfp_f5, h prepaid-refund-failure-credited wfp_h1, h prepaid-funded wfp_h2",
        "i-credited=applied 33 1",
        "i-contradicted=applied 37 3",
        "i-news=i prepaid-refund-committed wfp_i1, i prepaid-dispute-lost-recorded wfp_i1, i prepaid-clawed-back wfp_i1",
        "j-kept=applied 41 3",
        "j-contradicted=applied 42 1",
        "k-kept=applied 45 3",
        "k-refused=applied 46 1",
        "k-second=applied 47 1",
        "k-third=applied 48 1",
        "k-aside=applied 49 1",
        "k-aside-kept=b1 captured refund-without-reservation, b1 refunded refund-without-reservation, b1 dispute-recorded refund-without-reservation, i1 refund-failed refund-failure-contradicted, j1 refund-failed refund-failure-contradicted, k1 captured set-aside-by-operator, k1 captured set-aside-by-operator",
        'k-return={"outcome":"returned","returned_fact_count":2}',
        'k-return={"outcome":"returned","returned_fact_count":2}',
        "k-returned=applied 50 1",
        "k-returned-kept=b1 captured refund-without-reservation, b1 refunded refund-without-reservation, b1 dispute-recorded refund-without-reservation, i1 refund-failed refund-failure-contradicted, j1 refund-failed refund-failure-contradicted, k1 captured failed 1, k1 captured waits",
        "m-kept=applied 80 30",
        "m-first=applied 81 1",
        "m-second=applied 82 1",
        "r-steps=reset,completed",
        "r-incumbent=completed",
        "r-kept=k1 captured waits, k2 captured waits, k3 captured waits",
        "r-current=current",
        "r-after=applied 82 0",
        "r-rebuild=reset,completed",
        "n-refused=page refused",
        "n-again=applied 83 1",
        "s-amount=page refused",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 85 2",
        "q=applied 91 6",
        'q-blocked=[["o1",1],["o2",0],["u1",0]]',
        "q-retry=still blocked",
        "q-retry-incumbent=still-blocked",
        "q-retry-none=already resolved",
        "q-late=resolved",
        "q-late-incumbent=resolved",
        "p-kept=applied 106 13",
        "p-off=kept",
        "p-off-incumbent=0 applied 0 held 0 failed",
        // The native receipts count accounts, the incumbent's facts.
        "p-on=kept 1 applied 2 held 2 waiting",
        "p-on-incumbent=6 applied 3 held 2 failed",
        "p-on-news=v opened, v prepaid-funded wfp_v1, v prepaid-dispute-lost-recorded wfp_v1, v prepaid-clawed-back wfp_v1, v ledger-entry-posted fee, v negative-balance-entered, y opened, y prepaid-funded wfp_y1, z opened, z prepaid-funded wfp_z1, z prepaid-funded wfp_z2, t opened, t prepaid-funded wfp_t1",
        "p-on-kept=k3 captured waits, x1 captured refund-without-reservation, x1 refunded refund-without-reservation, y1 refund-failed failed 1, y2 captured waits, z1 refund-failed refund-failure-contradicted, t1 captured failed 1, t2 captured waits",
        "p-again=kept",
        "p-again-incumbent=0 applied 0 held 0 failed",
        "p-unasked=kept 3 waiting",
        "p-unasked-incumbent=0 applied 0 held 3 failed",
        "p-unopened=kept 3 waiting",
        "p-unopened-incumbent=0 applied 0 held 3 failed",
        "p-checked=kept 1 applied 2 waiting",
        "p-checked-incumbent=2 applied 0 held 2 failed",
        "p-checked-news=y prepaid-refund-exception-recorded wfp_y1, y prepaid-funded wfp_y2",
        "p-late-kept=applied 109 2",
        "p-late=kept 1 held",
        "p-late-again=kept",
        "p-late-again-incumbent=2 applied 1 held 0 failed",
        "p-late-news=g opened, g prepaid-funded wfp_g1, g prepaid-refund-exception-recorded wfp_g1",
        "p-unwritten=kept 1 unavailable",
        "p-unsettled=kept 1 waiting",
        "p-unsettled-again=kept",
        "p-many=applied 210 100",
        "p-more=applied 213 3",
        "p-first=kept 100 applied",
        "p-first-incumbent=100 applied 0 held 0 failed",
        "p-second=kept 2 applied",
        "p-second-incumbent=2 applied 0 held 0 failed",
      ]);
    } finally {
      vi.unstubAllEnvs();
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

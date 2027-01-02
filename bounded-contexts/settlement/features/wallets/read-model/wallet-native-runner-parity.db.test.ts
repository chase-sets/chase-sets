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
import { module as settlementModule } from "../../../index";
import { settlementWalletAdjustmentSchemaMigrations } from "./wallet-adjustment-schema";

const name = "settlement_wallet_runner_parity";
const identity = "settlement-wallet-projection";
const key = identity + ":settlement:v1";
const leaseName = "projection-group:settlement." + identity;
const pages = [
  ["settlement_wallet_pages", "account_id"],
  ["settlement_ledger_entry_pages", "ledger_entry_id"],
  ["settlement_wallet_spend_holds", "hold_id"],
  ["settlement_wallet_prepaid_items", "account_id,item_kind,item_id"],
  ["settlement_wallet_adjustment_pages", "adjustment_id"],
] as const;

const roles = ["wallet_source_reader", "wallet_target_writer", "wallet_lease_writer"] as const;
const schemas = ["wallet_events", "wallet_native", "wallet_control", "wallet_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.SETTLEMENT_WALLET_RUNNER_URL,
    marker = process.env.SETTLEMENT_WALLET_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_WALLET_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_WALLET_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_wallet_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_wallet_runner_parity$/u.test(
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
    throw new Error("invalid wallet runner fixture");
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
          [name, "settlement-wallet-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql(settlementModule));
    // The index that keeps two adjustments from sharing a display reference.
    for (const migration of settlementWalletAdjustmentSchemaMigrations)
      for (const statement of migration.statements) await target.query(statement);
    await target.query(
      `INSERT INTO settlement_payout_readiness_pages (account_id,status,contact_email,updated_at)
        VALUES ('acc_1','ready',' seller@example.test ',now()),('acc_3','ready',' ',now())`,
    );
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO wallet_source_reader",
  );
  // A pass writes the wallet's pages and the outbox Settlement's other writers
  // share, and reads the address an account gave for its payouts. Recovery
  // truncates nothing. The reset clears the subscription's ledger, checkpoint and
  // marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${pages.map(([table]) => table).join(",")},notification_outbox TO wallet_target_writer;
        GRANT SELECT ON settlement_payout_readiness_pages TO wallet_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO wallet_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO wallet_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO wallet_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO wallet_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO wallet_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Settlement's own wallet subscription from its handler set over
// the context's Postgres outbox; the runner reads its source from a separate
// schema here so the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = settlementModule.createServices(createProjectionAwarePool(target), {});
  const sets = settlementModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers)).toHaveLength(25);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...(set.eventTypes ?? [])].sort()).toEqual(Object.keys(set.handlers).sort());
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
  // Settlement declares no group for this projection, so the worker runs it
  // as a local group: revision 1, no owned tables and no reset strategy, whose
  // reset clears nothing.
  expect("buildProjectionGroups" in settlementModule).toBe(false);
  expect((settlementModule.projectionGroups ?? []).filter((g) => g.projectionName === identity)).toHaveLength(0);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...settlementModule, eventSubscriptions: [], buildProjectionGroups: () => [] },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ projectionRevision: 1, ownedTables: [], requiredDuringBootstrap: false });
  expect(group!.resetStrategy).toBeUndefined();
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the wallet lease");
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
// Every outbox column in insertion order. The outbox stamps its own clock, so
// those three timestamps are checked for agreement, not equality across runs:
// a first insert stamps one time, and a replay's upsert keeps the earlier
// schedule and only moves updated_at.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position::text AS source_global_position,source_occurred_at::text AS source_occurred_at,projection_name,status,attempt_count,
        max_attempts,claim_owner_id,claimed_until,last_error,provider_name,provider_message_id,accepted_at,sent_at::text AS sent_at,
        (next_attempt_at=created_at AND created_at<=updated_at AND created_at > now() - interval '10 minutes') AS stamped
        FROM notification_outbox ORDER BY outbox_id`,
    )
  ).rows;
}
/** The wallet's five pages, whole. Every time in them is one of a stored fact. */
async function pageRows(db: PgQueryable) {
  const found: Record<string, unknown[]> = {};
  for (const [table, order] of pages)
    found[table] = (await db.query(`SELECT to_jsonb(p) AS page FROM ${table} p ORDER BY ${order}`)).rows.map(
      (r) => r.page,
    );
  return found;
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
  const dir = await mkdtemp(join(tmpdir(), "wallet-runner-"));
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
        if (!(await done)) throw new Error("wallet runner exited without receipt");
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
  "replays stored wallet facts natively into Settlement's wallet pages and account notices with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing wallet fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_wallet_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, traceId?: string) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: (traceId === undefined ? context : { ...context, trace: { traceId } }) as EventStoreContext,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      let clock = Date.parse("2026-12-01T00:00:00Z");
      const at = () => new Date((clock += 60_000)).toISOString();
      const usd = { currencyCode: "usd" };
      // One wallet's fact, on its stream unless another is named.
      const wallet = (accountId: string, type: string, data: JsonObject, streamId = "settlement.wallet-" + accountId) =>
        appendTo(streamId, "settlement.wallet." + type, { accountId, ...data });
      const entry = (accountId: string, ledgerEntryId: string, data: JsonObject, streamId?: string) =>
        wallet(
          accountId,
          "ledger-entry-posted",
          {
            ledgerEntryId,
            kind: "sale",
            direction: "credit",
            amount: "10.00",
            fundsStatus: "available",
            orderId: null,
            paymentId: null,
            payoutId: null,
            description: null,
            postedAt: at(),
            ...usd,
            ...data,
          },
          streamId,
        );
      const adjust = (id: string, type: string, data: JsonObject, traceId?: string) =>
        appendTo(
          "settlement.wallet-adjustment-" + id,
          "settlement.wallet-adjustment." + type,
          { adjustmentId: id, ...data },
          traceId,
        );
      const request = (id: string, data: JsonObject = {}) =>
        adjust(id, "requested", {
          targetAccountId: "acc_1",
          direction: "credit",
          amount: "1250.00",
          reasonCode: "support-resolution",
          explanation: "A case",
          evidenceReferences: ["case 1", { b: 1, a: 'q"\\é' }],
          reversalOfAdjustmentId: null,
          requestedBy: "usr_1",
          requestedAt: at(),
          selfBenefiting: false,
          ...usd,
          ...data,
        });
      const approve = (id: string, data: JsonObject = {}) =>
        adjust(id, "approved", {
          approvedBy: "usr_2",
          approvedAt: at(),
          controls: {
            highValueCreditThresholdAmount: "100.00",
            highValueDebitThresholdAmount: "50.00",
            recentAuthMaxAgeMinutes: 15,
          },
          elevationRequired: true,
          elevationReasons: ["high-value"],
          elevationApprovedBy: "usr_3",
          createsOrIncreasesNegativeBalance: false,
          reversalAfterFundsSettled: true,
          ...data,
        });
      const approveFirst = (id: string) =>
        adjust(id, "first-approval-recorded.v1", {
          approvedBy: "usr_4",
          approvedAt: at(),
          controls: {
            highValueCreditThresholdAmount: "200.00",
            highValueDebitThresholdAmount: "75.00",
            recentAuthMaxAgeMinutes: 10,
          },
          elevationReasons: ["high_value_credit", 'other "é"'],
          createsOrIncreasesNegativeBalance: true,
          reversalAfterFundsSettled: false,
        });
      const post = (id: string, data: JsonObject = {}, traceId?: string) =>
        adjust(
          id,
          "posted",
          {
            ledgerEntryId: "led_" + id,
            postedAt: at(),
            availableBalanceBefore: "-3.00",
            availableBalanceAfter: "1247.00",
            ...data,
          },
          traceId,
        );
      const whole = async (id: string, data: JsonObject, posted?: JsonObject, traceId?: string) => {
        await request(id, data);
        await approve(id);
        await post(id, posted, traceId);
      };
      const wad = (tail: string) => "wad_01JZ8Q4V6X3K9M2N5P7R8S" + tail;
      const ts = (db = inc, c = otherControl, owner = "wallet-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "wallet-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pageRows(native)).toEqual(await pageRows(inc));
        const [n, i] = [await rows(native), await rows(inc)];
        expect(n.every((r) => r.stamped)).toBe(true);
        expect(n).toEqual(i);
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const balances = async (accountId: string) =>
        JSON.stringify(
          (
            await native.query<{ shown: string[] }>(
              `SELECT ARRAY[pending_balance_amount,available_balance_amount,total_credited_amount,total_debited_amount,prepaid_balance_amount]::text[]
                || negative_balance_status AS shown FROM settlement_wallet_pages WHERE account_id=$1`,
              [accountId],
            )
          ).rows[0]?.shown,
        );
      const notices = async (table = native) =>
        (await rows(table)).map((r) => {
          const message = JSON.parse(String(r.message_json)) as { title: string; body: string };
          return [r.channel, r.correlation_id, message.title, message.body];
        });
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
        // Every kind of wallet fact: a wallet opened twice, a pending sale whose
        // money becomes available once, a spend that takes added funds first, a
        // refund that gives them back, an entry posted twice, holds that end, never
        // start or get an end, added funds with their refunds and disputes, and a
        // balance below zero that is collected and recovers. A proof credit and a
        // fact outside the prefix change nothing.
        for (const account of ["acc_1", "acc_2", "acc_3"]) await wallet(account, "opened", { openedAt: at(), ...usd });
        await wallet("acc_1", "opened", { openedAt: at(), currencyCode: "USD" });
        await entry("acc_1", "led_sale", {
          amount: "40",
          fundsStatus: "pending",
          orderId: "ord_1",
          description: 'A "sale"',
        });
        await entry("acc_1", "led_sale", { amount: "99.00" });
        const available = { ledgerEntryId: "led_sale", amount: "40.00" };
        await wallet("acc_1", "ledger-entry-available-recorded", { ...available, availableAt: at() });
        await wallet("acc_1", "ledger-entry-available-recorded", { ...available, availableAt: at() });
        await wallet("acc_1", "ledger-entry-available-recorded", {
          ...available,
          ledgerEntryId: "led_none",
          availableAt: at(),
        });
        const funded = { fundingId: "wfn_1", ...usd };
        await wallet("acc_1", "prepaid-funded.v1", {
          ...funded,
          ledgerEntryId: "led_fund",
          requestedAmount: "30.00",
          capturedAt: at(),
        });
        const portions = (amount: string) => [{ fundingId: "wfn_1", amount }];
        const spend = { kind: "platform-purchase", direction: "debit", paymentId: "pay_1" };
        await entry("acc_1", "led_spend", { ...spend, amount: "12.50", prepaidPortions: portions("8.00") });
        await entry("acc_1", "led_only", { ...spend, amount: "3.00", prepaidPortions: portions("3") });
        await entry("acc_1", "led_back", { kind: "refund", amount: "2.50", prepaidPortions: portions("2.50") });
        await entry("acc_1", "led_other", { direction: "other", fundsStatus: "held", amount: "1.00" });
        const hold = { paymentId: "pay_1", amount: "5.00", ...usd };
        await wallet("acc_1", "spend-hold-placed", {
          ...hold,
          holdId: "hold_1",
          placedAt: at(),
          expiresAt: null,
          prepaidPortions: portions("1.5"),
        });
        await wallet("acc_1", "spend-hold-placed", { ...hold, holdId: "hold_2", placedAt: at(), expiresAt: at() });
        await wallet("acc_1", "spend-hold-expiry-set.v1", { holdId: "hold_1", expiresAt: at(), setAt: at() });
        await wallet("acc_1", "spend-hold-expiry-set.v1", { holdId: "hold_2", expiresAt: at(), setAt: at() });
        await wallet("acc_1", "spend-hold-released", { holdId: "hold_2", reason: "captured", releasedAt: at() });
        await wallet("acc_1", "spend-hold-released", { holdId: "hold_2", reason: "late", releasedAt: at() });
        for (const holdId of ["hold_1", "hold_3"])
          await wallet("acc_1", "spend-hold-retired.v1", {
            holdId,
            paymentId: null,
            reason: "abandoned",
            retiredAt: at(),
            ...usd,
          });
        for (const reservationId of ["res_1", "res_2", "res_3"])
          await wallet("acc_1", "prepaid-refund-reserved.v1", {
            ...funded,
            reservationId,
            refundId: "ref_" + reservationId,
            amount: "4.00",
            reservedAt: at(),
          });
        const refund = { ...funded, reservationId: "res_1", amount: "4.00" };
        await wallet("acc_1", "prepaid-refund-committed.v1", {
          ...refund,
          ledgerEntryId: "led_ref",
          committedAt: at(),
        });
        await wallet("acc_1", "prepaid-refund-committed.v1", {
          ...refund,
          ledgerEntryId: "led_ref",
          committedAt: at(),
        });
        await wallet("acc_1", "prepaid-refund-failure-credited.v1", {
          ...refund,
          ledgerEntryId: "led_ref_back",
          creditedAt: at(),
        });
        await wallet("acc_1", "prepaid-refund-released.v1", { reservationId: "res_2", releasedAt: at() });
        await wallet("acc_1", "prepaid-refund-released.v1", { reservationId: "res_1", releasedAt: at() });
        await wallet("acc_1", "prepaid-refund-exception-recorded.v1", {
          ...refund,
          reservationId: "res_9",
          factId: "fact_1",
          refundId: "ref_9",
          reason: "no-reservation",
          recordedAt: at(),
        });
        for (const disputeId of ["dp_1", "dp_2", "dp_3"])
          await wallet("acc_1", "prepaid-dispute-lost-recorded.v1", {
            ...funded,
            disputeId,
            disputeAmount: "6.00",
            disputeFeeAmount: "15.00",
            recordedAt: at(),
          });
        const taken = (disputeId: string, prepaidPortions: JsonObject[]) =>
          wallet("acc_1", "prepaid-clawed-back.v1", {
            ...funded,
            disputeId,
            ledgerEntryId: "led_" + disputeId,
            prepaidPortions,
            appliedAt: at(),
          });
        await taken("dp_1", portions("6.00"));
        await taken("dp_2", []);
        const negativeSince = at();
        await wallet("acc_2", "negative-balance-entered", { enteredAt: negativeSince });
        await wallet("acc_2", "negative-balance-collections-opened", { negativeSince, openedAt: at() });
        await wallet("acc_3", "negative-balance-entered", { enteredAt: at() });
        await wallet("acc_3", "negative-balance-recovered", { recoveredAt: at() });
        await wallet("acc_3", "staging-proof-credit-posted", { amount: "1.00" });
        await wallet("acc_3", "opened", { openedAt: at(), currencyCode: "x" }, "settlementx.wallet-acc_3");
        await appendTo("settlement.payout-pyo_1", "settlement.payout.requested", { payoutId: "pyo_1" });
        note("a", await probe());
        await ts();
        await parity();
        note("a-balances", await balances("acc_1"));
        note("a-status", [await balances("acc_2"), await balances("acc_3")].join(" "));
        note("a-rows", JSON.stringify(Object.values(await pageRows(native)).map((found) => found.length)));
        console.info("a: balances, entries, holds and added funds");

        // Adjustments: one an account with an address hears of twice, one whose
        // account's address is blank, a debit for an account that gave none, one
        // that is turned down, and one that is taken back. The later adjustment that
        // takes it back has no notice of its own, and without a balance of its own
        // the notice shows none. A fact that comes again or too late moves nothing.
        await whole(wad("9T0A"), {}, {}, "trc é");
        await whole(wad("9T0B"), { targetAccountId: "acc_3", reasonCode: "goodwill-cash-credit", amount: "0.5" });
        await whole("wad_seed_3", { targetAccountId: "acc_2", direction: "debit", reasonCode: "fee-correction" });
        await request(wad("9T0C"), { explanation: null, evidenceReferences: null, selfBenefiting: true });
        await adjust(wad("9T0C"), "rejected", { rejectedBy: "usr_2", rejectedAt: at(), rejectionReason: "No" });
        await approve(wad("9T0C"));
        await post(wad("9T0C"));
        await whole(
          wad("9T0D"),
          { direction: "debit", reversalOfAdjustmentId: wad("9T0A") },
          { availableBalanceBefore: "1247.00", availableBalanceAfter: "-1234567.5" },
        );
        const reversed = (id: string, reversalAdjustmentId: string) =>
          adjust(id, "reversed", { reversalAdjustmentId, reversedAt: at() });
        await reversed(wad("9T0A"), wad("9T0D"));
        await reversed(wad("9T0A"), wad("9T0D"));
        await reversed(wad("9T0B"), "wad_unknown");
        await request(wad("9T0A"), { amount: "1.00" });
        await post(wad("9T0A"));
        note("w", await probe());
        await ts();
        await parity();
        for (const [i, shown] of (await notices()).entries())
          note("w-notice-" + i, JSON.stringify([shown[0], ...shown.slice(2)]));
        expect((await notices()).slice(0, 2).map(([, correlation]) => correlation)).toEqual(["trc é", "trc é"]);
        console.info("w: adjustments and the notices of the posted and reversed ones");

        // An adjustment two people approve, page by page: the first approval leaves
        // it requested and tells nobody, and the second overwrites what the first
        // wrote. One that comes after a rejection or the second approval changes
        // nothing.
        const approvals = async (id: string) =>
          JSON.stringify(
            (
              await native.query(
                `SELECT status,approved_by,elevation_approved_by,elevation_required,elevation_reasons,creates_or_increases_negative_balance,
                  reversal_after_funds_settled,high_value_credit_threshold_amount::text,high_value_debit_threshold_amount::text,
                  recent_auth_max_age_minutes,updated_at=approved_at AS at_approval FROM settlement_wallet_adjustment_pages WHERE adjustment_id=$1`,
                [id],
              )
            ).rows.map((r) => Object.values(r))[0],
          );
        for (const [label, id, append] of [
          ["s-requested", wad("9T0E"), () => request(wad("9T0E"))],
          ["s-first", wad("9T0E"), () => approveFirst(wad("9T0E"))],
          ["s-both", wad("9T0E"), () => approve(wad("9T0E"), { approvedBy: "usr_4" })],
          ["s-late", wad("9T0E"), () => approveFirst(wad("9T0E"))],
          ["s-asked", wad("9T0F"), () => request(wad("9T0F"))],
          [
            "s-rejected",
            wad("9T0F"),
            () => adjust(wad("9T0F"), "rejected", { rejectedBy: "usr_2", rejectedAt: at(), rejectionReason: "No" }),
          ],
          ["s-after", wad("9T0F"), () => approveFirst(wad("9T0F"))],
        ] as const) {
          const told = (await rows(native)).length;
          await append();
          const passed = await probe();
          await ts();
          await parity();
          expect(await rows(native)).toHaveLength(told);
          note(label, passed + " " + (await approvals(id)));
        }
        console.info("s: the first of two approvals, and ones that come too late");

        // A refund that waits with its sale comes off what is pending, and off what is
        // available once both cleared. Only a fact that says so is of a debit, and one that
        // comes again moves nothing.
        await wallet("acc_4", "opened", { openedAt: at(), ...usd });
        const waiting = { fundsStatus: "pending", orderId: "ord_4", paymentId: "pay_4" };
        await entry("acc_4", "led_4_sale", { ...waiting, amount: "10.04" });
        const refunded = { ...waiting, kind: "refund", direction: "debit" };
        await entry("acc_4", "led_4_refund", { ...refunded, amount: "3.00" });
        note("p", await probe());
        await ts();
        await parity();
        note("p-pending", await balances("acc_4"));
        const cleared = (ledgerEntryId: string, amount: string, more: JsonObject = {}) =>
          wallet("acc_4", "ledger-entry-available-recorded", { ledgerEntryId, amount, availableAt: at(), ...more });
        await cleared("led_4_sale", "10.04");
        for (let i = 0; i < 2; i++) await cleared("led_4_refund", "3.00", { direction: "debit" });
        note("p-cleared", (await probe()) + " " + (await balances("acc_4")));
        await entry("acc_4", "led_4_unsaid", { ...refunded, amount: "1.00" });
        await cleared("led_4_unsaid", "1.00");
        note("p-unsaid", (await probe()) + " " + (await balances("acc_4")));
        await ts();
        await parity();
        console.info("p: a pending refund that clears with its sale");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await entry("acc_2", "led_b1", { amount: "5.00" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "wallet-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "wallet-incumbent" });
        await entry("acc_2", "led_b2", { amount: "6.00" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "wallet-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept rows
        // (the group has no reset, so it clears no table) and settle revision 1, as
        // the incumbent's own sync does on its target. No balance moves twice, and a
        // notice already sent stays as it was sent.
        const balancesBefore = [await balances("acc_1"), await balances("acc_2")];
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `UPDATE notification_outbox SET status='sent',attempt_count=1,message_json='{"sent":true}',sent_at='2026-12-01T00:00:00Z'
              WHERE outbox_id=(SELECT min(outbox_id) FROM notification_outbox)`,
          );
        }
        const kept = (await rows(native)).map(({ stamped, ...r }) => r);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "wallet-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect([await balances("acc_1"), await balances("acc_2")]).toEqual(balancesBefore);
        expect((await rows(native)).map(({ stamped, ...r }) => r)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows. A page
        // that was lost comes back from its facts; what the wallet holds does not,
        // because its entries are still there.
        const pagesBefore = await pageRows(native);
        await native.query("DELETE FROM settlement_wallet_spend_holds");
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pageRows(native)).toEqual(pagesBefore);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // What throws in the incumbent, and what PostgreSQL refuses on both sides:
        // each quarantines its own stream while another keeps moving.
        const q = (n: number) => "settlement.wallet-q" + n;
        await entry("acc_1", "led_q1", { amount: 5 }, q(1));
        await entry("acc_1", "led_q1", { amount: "5.00" }, q(1));
        await entry("acc_1", "led_q2", { prepaidPortions: "x" }, q(2));
        await entry(
          "acc_1",
          "led_q3",
          { prepaidPortions: [{ fundingId: "wfn_1", amount: "9999999999.99" }, { amount: "0.01" }] },
          q(3),
        );
        // An entry of a wallet that was never opened, one with two signs, one with no time.
        await entry("acc_none", "led_q4", {}, q(4));
        await entry("acc_1", "led_q5", { direction: "debit", amount: "-1.00" }, q(5));
        await entry("acc_1", "led_q6", { postedAt: null }, q(6));
        await wallet("acc_1", "prepaid-funded.v1", { ledgerEntryId: "led_q7", capturedAt: at(), ...usd }, q(7));
        await request("wad_q8");
        await approve("wad_q8", { controls: null });
        // The adjustment's row is written before its notice throws, and goes with it.
        await whole("wad_q9", {}, { availableBalanceAfter: null });
        await whole("wad q10", {});
        // Two ids that end alike have one display reference.
        await request("wad_01JZ8Q4VAAAAAAAAAA7R8S9T0A");
        await entry("acc_1", "led_ok", { amount: "7.00" }, "settlement.wallet-ok");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note(
          "d-status",
          JSON.stringify(
            (
              await native.query<{ shown: string }>(
                "SELECT adjustment_id||' '||status AS shown FROM settlement_wallet_adjustment_pages WHERE adjustment_id LIKE 'wad%q%' ORDER BY 1",
              )
            ).rows.map((r) => r.shown),
          ),
        );
        // An operator's retry on each side re-applies the same fact, which still
        // fails; retry counts match too.
        note("d-retry", await probe({ retry: q(4) }));
        note("d-retry-none", await probe({ retry: "settlement.wallet-none" }));
        const retried = await leased(otherControl, "wallet-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(q(4), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and refusals quarantine the same streams; retries match");

        // A list bound directly, a notice in another currency and one whose reason
        // has no label stall the native group without writing, and the incumbent
        // passes each on handback.
        await request("wad_o2", { currencyCode: "eur" });
        await approve("wad_o2");
        note("o-before", await probe());
        await ts();
        for (const [label, append] of [
          ["o", () => entry("acc_1", "led_o1", { orderId: ["ord_1"] }, "settlement.wallet-o1")],
          ["c", () => post("wad_o2")],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const [pagesNow, noticesNow] = [await pageRows(native), await rows(native)];
          const position = await append();
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          // The stall quarantines no stream and writes nothing.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await pageRows(native)).toEqual(pagesNow);
          expect(await rows(native)).toEqual(noticesNow);
          note(label + "-incumbent", String((await ts(native, control, "wallet-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        note("c-notice", JSON.stringify((await notices()).at(-1)!.slice(2)));
        console.info("o, c: lists and other currencies stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in the
        // history: both replay and complete no rebuild. The native replay finds the
        // stalled entry's row already written only after it has stalled again, so it
        // needs the same handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "wallet-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await pageRows(native)).toEqual(await pageRows(inc));
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        const [nl, il] = [await ledger(native), await ledger(inc)];
        expect(nl.slice(0, -1)).toEqual(il.slice(0, nl.length - 1));
        note("e-ledger", JSON.stringify([nl.length, il.length, nl.at(-1)?.stream_id, nl.at(-1)?.status]));
        console.info("e: replay with blocked streams settles the same on both; the stall stops the native replay");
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
  // Two facts outside the group are passed over.
  "a=applied 43 41",
  // Pending, available, credited, debited and prepaid, by hand: 40.00 - 4.50, and 30.00 - 8.00 - 3.00 + 2.50 - 4.00 + 4.00 - 6.00.
  'a-balances=["0.00","35.50","40.00","4.50","15.50","in-good-standing"]',
  'a-status=["0.00","0.00","0.00","0.00","0.00","collections"] ["0.00","0.00","0.00","0.00","0.00","in-good-standing"]',
  // Wallets, entries, holds, refunds and disputes, and adjustments.
  "a-rows=[3,9,3,7,0]",
  "w=applied 64 21",
  'w-notice-0=["email","You received a $1,250.00 wallet credit","Support case resolution. Your resulting wallet balance is $1,247.00. Reference: WAD-7R8S9T0A."]',
  'w-notice-1=["web","You received a $1,250.00 wallet credit","Support case resolution. Your resulting wallet balance is $1,247.00. Reference: WAD-7R8S9T0A."]',
  // A blank address is no address.
  'w-notice-2=["web","You received a $0.50 wallet credit","Goodwill credit. Your resulting wallet balance is $1,247.00. Reference: WAD-7R8S9T0B."]',
  'w-notice-3=["web","A $1,250.00 wallet debit was applied to your account","Fee correction. Your resulting wallet balance is $1,247.00. Reference: wad_seed_3."]',
  // The adjustment that took the first one back has no notice of its own.
  'w-notice-4=["email","Wallet adjustment WAD-7R8S9T0A was reversed","The adjustment WAD-7R8S9T0A was reversed by a new correcting entry, WAD-7R8S9T0D. Your resulting wallet balance is -$1,234,567.50."]',
  'w-notice-5=["web","Wallet adjustment WAD-7R8S9T0A was reversed","The adjustment WAD-7R8S9T0A was reversed by a new correcting entry, WAD-7R8S9T0D. Your resulting wallet balance is -$1,234,567.50."]',
  // The later adjustment has no page, so its balance reads as none.
  'w-notice-6=["web","Wallet adjustment WAD-7R8S9T0B was reversed","The adjustment WAD-7R8S9T0B was reversed by a new correcting entry, wad_unknown. Your resulting wallet balance is $0.00."]',
  's-requested=applied 65 1 ["requested",null,null,false,[],false,false,null,null,null,null]',
  's-first=applied 66 1 ["requested","usr_4",null,true,["high_value_credit","other \\"é\\""],true,false,"200.00","75.00",10,true]',
  's-both=applied 67 1 ["approved","usr_4","usr_3",true,["high-value"],false,true,"100.00","50.00",15,true]',
  's-late=applied 68 1 ["approved","usr_4","usr_3",true,["high-value"],false,true,"100.00","50.00",15,true]',
  's-asked=applied 69 1 ["requested",null,null,false,[],false,false,null,null,null,null]',
  's-rejected=applied 70 1 ["rejected",null,null,false,[],false,false,null,null,null,null]',
  's-after=applied 71 1 ["rejected",null,null,false,[],false,false,null,null,null,null]',
  "p=applied 74 3",
  // 10.04 - 3.00 pending, then available. The last one counts as a credit: -1.00 - 1.00, and 7.04 + 1.00.
  'p-pending=["7.04","0.00","10.04","3.00","0.00","in-good-standing"]',
  'p-cleared=applied 77 3 ["0.00","7.04","10.04","3.00","0.00","in-good-standing"]',
  'p-unsaid=applied 79 2 ["-2.00","8.04","10.04","4.00","0.00","in-good-standing"]',
  "b-incumbent=1",
  "b-native=applied 81 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 81 0",
  "g-steps=reset,completed",
  "g-after=applied 81 0",
  // Eleven streams stop and one keeps moving.
  "d=applied 99 18",
  'd-blocked=[["settlement.wallet-adjustment-wad_01JZ8Q4VAAAAAAAAAA7R8S9T0A",0],["settlement.wallet-adjustment-wad q10",0],["settlement.wallet-adjustment-wad_q8",0],["settlement.wallet-adjustment-wad_q9",0],["settlement.wallet-q1",1],["settlement.wallet-q2",0],["settlement.wallet-q3",0],["settlement.wallet-q4",0],["settlement.wallet-q5",0],["settlement.wallet-q6",0],["settlement.wallet-q7",0]]',
  'd-status=["wad q10 approved","wad_q8 requested","wad_q9 approved"]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "o-before=applied 101 2",
  // Each stall is a refused page on the native side.
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 102 0",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 103 0",
  'c-notice=["You received a €1,250.00 wallet credit","Support case resolution. Your resulting wallet balance is €1,247.00. Reference: wad_o2."]',
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'settlement.settlement-wallet-projection' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
  // The native replay stops at the first stalled fact again.
  'e-ledger=[99,100,"settlement.wallet-o1","transient"]',
];

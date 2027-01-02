import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { EventId } from "@chase-sets/primitives/typed-ids";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import type { WorkerHostRuntime } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlementModule } from "../../../index";
import {
  createSettlementAccountLinkageCloserRunners,
  createSettlementSellerFundsReleaseRunners,
  createSettlementSpendHoldSweepRunners,
} from "../../../support/runtime-support/worker-jobs";

const name = "settlement_wallet_sweeps_runner_parity";
const jobs = {
  holds: "settlement.spend-hold-sweep",
  funds: "settlement.seller-funds-release",
  links: "settlement.account-linkage-closer",
} as const;
type Job = keyof typeof jobs;
const channel = "platform_event_store_commits";
const intervalMs = 300_000;
// Each role works in the schema at its own place in the next list.
const roles = [
  "wallet_sweeps_target_writer",
  "wallet_sweeps_lease_writer",
  "wallet_sweeps_payments_reader",
  "wallet_sweeps_operations_reader",
] as const;
const schemas = [
  "wallet_sweeps_native",
  "wallet_sweeps_control",
  "wallet_sweeps_payments",
  "wallet_sweeps_operations",
  "wallet_sweeps_incumbent",
  "incumbent_control",
] as const;
const holdProjection = "settlement-support-hold-projection";
const holdSources = ["payments", "settlement", "platform-operations"] as const;
/** The events the support hold projection reads outside Settlement. Both runtimes read the same ones. */
type Sources = Readonly<Record<Exclude<(typeof holdSources)[number], "settlement">, PgTransactionalPool>>;

function configuration() {
  const url = process.env.SETTLEMENT_WALLET_SWEEPS_RUNNER_URL,
    marker = process.env.SETTLEMENT_WALLET_SWEEPS_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_WALLET_SWEEPS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_WALLET_SWEEPS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_wallet_sweeps_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_wallet_sweeps_runner_parity$/u.test(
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
    throw new Error("invalid settlement wallet sweeps runner fixture");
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
          [name, "settlement-wallet-sweeps-runner-parity:" + marker, roles, major],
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
  const [native, control, payments, operations, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Settlement's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(settlementModule, target);
  const sources: Sources = { payments, "platform-operations": operations };
  for (const source of [payments, operations]) await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  await payments.query("GRANT SELECT ON event_store_events TO wallet_sweeps_payments_reader");
  await operations.query("GRANT SELECT ON event_store_events TO wallet_sweeps_operations_reader");
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The wallet sweeps read projected rows and append to the wallets' streams.
  // Neither writes a projected row, and neither reads or writes a work claim. The
  // funds release asks where the support hold projection stands. The linkage
  // closer keeps its clusters and its cursor besides.
  await native.query(`GRANT SELECT ON settlement_ledger_entry_pages,settlement_wallet_spend_holds,settlement_payment_sources,settlement_order_fulfillment_sources,settlement_account_risk_sources,settlement_order_trust_signal_sources,settlement_support_holds,settlement_support_hold_releases,settlement_support_hold_operator_releases,platform_policy_documents,settlement_account_instrument_risk_sources,settlement_account_address_risk_sources TO wallet_sweeps_target_writer;
        GRANT SELECT ON event_projection_group_revisions,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_blocked_streams TO wallet_sweeps_target_writer;
        GRANT SELECT,INSERT,UPDATE ON settlement_account_linkage_clusters TO wallet_sweeps_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON settlement_account_linkage_closer_cursors TO wallet_sweeps_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO wallet_sweeps_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO wallet_sweeps_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO wallet_sweeps_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO wallet_sweeps_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO wallet_sweeps_lease_writer`);
  return { native, control, inc, otherControl, sources, passwords };
}

/** The support hold projection as a worker mounts it over this target. */
function supportHolds(target: PgTransactionalPool, services: unknown, sources: Sources) {
  const pools = { settlement: target, ...sources };
  const runners = settlementModule.buildSubscriptions!(services as never)
    .filter((subscription) => subscription.projectionName === holdProjection)
    .map((subscription) =>
      createSubscriptionRunner(
        "settlement",
        target,
        pools[subscription.sourceContextName as keyof typeof pools],
        subscription,
      ),
    );
  const groups = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...settlementModule,
          eventSubscriptions: settlementModule.eventSubscriptions?.filter((s) => s.projectionName === holdProjection),
          projectionGroups: settlementModule.projectionGroups?.filter((g) => g.projectionName === holdProjection),
        },
      },
    ] as never,
    runners,
  );
  expect(groups.map((group) => group.subscriptionRunners.length)).toEqual([holdSources.length]);
  return groups;
}

/** The worker's own scheduled runner of a job, over this target and control plane. */
function incumbent(
  job: Job,
  target: PgTransactionalPool,
  control: PgTransactionalPool,
  sources: Sources,
  info: (message: string, fields?: Readonly<Record<string, unknown>>) => void,
) {
  // New services each time, so no pass reads a clearance policy an earlier one cached.
  const settlement = settlementModule.createServices(createProjectionAwarePool(target), {});
  const input = {
    services: { settlement },
    config: {
      spendHoldSweepIntervalMs: intervalMs,
      sellerFundsReleaseIntervalMs: intervalMs,
      settlementAccountLinkageCloserIntervalMs: intervalMs,
      workerId: "wallet-sweeps-incumbent",
      leaseTtlMs: 30_000,
    },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info, warn: () => {}, error: () => {} },
    runtime: { projectionGroups: supportHolds(target, settlement, sources) } as unknown as WorkerHostRuntime,
  };
  const runners = {
    holds: createSettlementSpendHoldSweepRunners,
    funds: createSettlementSellerFundsReleaseRunners,
    links: createSettlementAccountLinkageCloserRunners,
  }[job](input);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: jobs[job], kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

/** Work under the job's lease, as the worker takes it for a runner without a lease name of its own. */
async function leased<T>(control: PgQueryable, job: Job, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + jobs[job], ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the sweep's lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// The members that say when a wallet event happened.
const stamps = ["releasedAt", "availableAt", "recoveredAt", "enteredAt", "appliedAt", "postedAt"];
const stampedAt = `COALESCE(${stamps.map((member) => `payload->>'${member}'`).join()})`;
// Every column of the target's events but their ids and times. A sweep stamps
// what it appends with its own time, which must be recent.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN performed_by_user_id<>'usr_identity_system' THEN payload
          ELSE payload-ARRAY[${stamps.map((member) => `'${member}'`).join()}] END)::text AS payload,metadata::text AS metadata,
        performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_(seed_\\d+|moved_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,occurred_at=recorded_at AS one_time,
        performed_by_user_id<>'usr_identity_system' OR (stamp ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
          AND stamp::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at) AS stamped,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events
        CROSS JOIN LATERAL (SELECT ${stampedAt} AS stamp) own
        ORDER BY global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// The row count of every table: a sweep that wrote anywhere else would show.
// The incumbent claims the entries it releases, and the native sweep does not.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' AND c.relname<>'settlement_work_claims' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
// The linkage streams of a target's clusters. Each target gives a cluster a
// random hash of its own, so a stream is named by its cluster instead.
const linkages = (db: PgQueryable) =>
  all(
    db,
    `SELECT c.signal_kind,c.cluster_key,e.stream_version,e.tenant_id,e.stream_context_name,e.stream_category,e.event_type,
        e.payload->>'clusterHash'=c.cluster_hash AS own_hash,(e.payload-'clusterHash')::text AS payload,e.metadata::text AS metadata,
        e.performed_by_user_id,e.for_account_id,e.trace_id,e.span_id,e.parent_span_id,e.trace_state,
        e.event_id ~ '^evt_(moved_\\d+|[0-9A-HJKMNP-TV-Z]{26})$' AS minted,e.occurred_at=e.recorded_at AS one_time,
        s.current_version>=e.stream_version AS headed,
        e.recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events e LEFT JOIN settlement_account_linkage_clusters c ON e.stream_id='settlement.account-linkage-'||c.cluster_hash
        JOIN event_store_streams s ON s.stream_id=e.stream_id
        WHERE e.stream_id LIKE 'settlement.account-linkage-%' ORDER BY e.global_position`,
  );
const clusters = (db: PgQueryable) =>
  all(
    db,
    `SELECT signal_kind,cluster_key,flagged,cluster_hash ~ '^[a-f0-9]{64}$' AS hashed,created_at<=updated_at AS in_order,
        updated_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM settlement_account_linkage_clusters ORDER BY 1,2`,
  );
const cursor = async (db: PgQueryable) => {
  const rows = await all(
    db,
    `SELECT closer_name||' '||after_signal_kind||' '||after_cluster_key AS at,updated_at>now()-interval '10 minutes' AS recent
        FROM settlement_account_linkage_closer_cursors`,
  );
  return rows.map((row) => `${String(row.at)} ${String(row.recent)}`).join("; ") || "none";
};
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type ProbeInput = {
  interval?: number;
  wakes?: true;
  /** Passes of one process, whose receipts are joined. */ passes?: number;
};

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (job: Job, input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "settlement-wallet-sweeps-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, payments, operations] = roles.map((role, i) => {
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
      const probe = async (job: Job, input: ProbeInput = {}) => {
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
          if (result.length > 256) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        const further = { payments, "platform-operations": operations };
        proc.stdin.end(
          JSON.stringify({ target, control, ...further, marker: config.marker, job, interval: intervalMs, ...input }),
        );
        if (!(await done)) throw new Error("settlement wallet sweeps runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 240) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("holds")).toBe("pass refused");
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
  "returns expired spend holds, releases matured proceeds and publishes account linkages natively with the incumbent's claims, due rows, clearance windows, waits for the support hold projection, appended events, stream heads, failures, wakes and handback",
  async () => {
    if (!config) throw new Error("missing settlement wallet sweeps fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, sources, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );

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
        wakes.push({ ...rest, emitted: typeof emittedAt });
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

      const targets = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = {
        tenantId: "tnt_wallet_sweeps_fixture",
        audit: { performedByUserId: "usr_party", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stream = (account: string) => "settlement.wallet-" + account;
      // The same stored fact, id included, on a stream of both targets.
      let seeds = 0;
      const stored = async (streamId: string, eventType: string, payload: JsonObject) => {
        const eventId = `evt_seed_${++seeds}` as EventId;
        for (const store of targets)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events: [{ eventId, eventType, payload }],
          });
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const insert = (table: string, row: Record<string, unknown>) => {
        const names = Object.keys(row);
        return onBoth(
          `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")})`,
          Object.values(row),
        );
      };
      const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
      const later = "2999-01-01T00:00:00.000Z";
      const started = Date.now();
      const ago = (days: number) => new Date(started - days * 86_400_000).toISOString();

      const wallet = async (account: string) => {
        await stored(stream(account), "settlement.wallet.opened", {
          accountId: account,
          currencyCode: "usd",
          openedAt: at(0),
        });
        await insert("settlement_wallet_pages", {
          account_id: account,
          currency_code: "usd",
          pending_balance_amount: "0.00",
          available_balance_amount: "0.00",
          total_credited_amount: "0.00",
          total_debited_amount: "0.00",
        });
      };
      const placed = (account: string, id: string, amount: string, expires: string | null) => ({
        accountId: account,
        holdId: id,
        paymentId: "pay_" + id,
        amount,
        currencyCode: "usd",
        placedAt: at(0),
        expiresAt: expires,
      });
      // A buyer's reserved credit, and its row as the projection may have left
      // it a while ago.
      const holdRow = (account: string, id: string, amount: string, expires: string | null, status = "active") =>
        insert("settlement_wallet_spend_holds", {
          hold_id: id,
          account_id: account,
          payment_id: "pay_" + id,
          amount,
          currency_code: "usd",
          status,
          placed_at: at(0),
          expires_at: expires,
          updated_at: at(0),
        });
      const hold = async (account: string, id: string, amount: string, expires: string | null) => {
        await stored(stream(account), "settlement.wallet.spend-hold-placed", placed(account, id, amount, expires));
        await holdRow(account, id, amount, expires);
      };
      // The payment a hold was placed for, as its projection may have it.
      const payment = (id: string, status: string) =>
        insert("settlement_payment_sources", {
          payment_id: "pay_" + id,
          buyer_account_id: "acc_buyer",
          amount: "10.00",
          currency_code: "usd",
          processor_name: "stripe",
          processor_payment_reference: "ref_" + id,
          processor_status: "requires_action",
          status,
          created_at: at(0),
          updated_at: at(0),
        });
      type Entry = {
        amount?: string;
        kind?: string;
        direction?: string;
        funds?: string;
        /** Days since it was posted, and since its order was delivered. */
        posted?: number;
        delivered?: number | null;
        status?: string;
        deliveredBy?: string;
        /** Whether its order counts towards trust, or null when nothing says. */
        signal?: boolean | null;
        /** The entry whose order and payment it shares, when they are not its own. */
        of?: string;
        /** The entry whose payment alone it shares. */
        pays?: string;
        /** A row alone, whose wallet's stream has no such entry. */
        rowOnly?: true;
      };
      // An entry in a seller's wallet, the delivery of its order and that
      // order's trust signal.
      const entry = async (account: string, id: string, given: Entry = {}) => {
        const { amount = "40.00", kind = "sale", direction = "credit", funds = "pending" } = given;
        const { posted = 3, delivered = 3, status = "delivered", deliveredBy = account, signal = true } = given;
        const { of = id } = given;
        const { pays = of } = given;
        if (!given.rowOnly)
          await stored(stream(account), "settlement.wallet.ledger-entry-posted", {
            accountId: account,
            ledgerEntryId: id,
            kind,
            direction,
            amount,
            currencyCode: "usd",
            fundsStatus: funds,
            orderId: "ord_" + of,
            paymentId: "pay_" + pays,
            payoutId: null,
            description: null,
            postedAt: ago(posted),
          });
        await insert("settlement_ledger_entry_pages", {
          ledger_entry_id: id,
          account_id: account,
          kind,
          direction,
          amount,
          currency_code: "usd",
          funds_status: funds,
          order_id: "ord_" + of,
          payment_id: "pay_" + pays,
          posted_at: ago(posted),
          updated_at: ago(posted),
        });
        await insert("settlement_order_fulfillment_sources", {
          shipment_id: "shp_" + id,
          order_id: "ord_" + of,
          buyer_account_id: "acc_buyer",
          seller_account_id: deliveredBy,
          status,
          created_at: at(0),
          updated_at: at(0),
          delivered_at: delivered === null ? null : ago(delivered),
        });
        if (signal !== null)
          await insert("settlement_order_trust_signal_sources", {
            order_id: "ord_" + of,
            seller_account_id: account,
            trust_signal_eligible: signal,
            updated_at: at(0),
          });
      };
      const supportHold = (id: string, account: string, active: boolean) =>
        insert("settlement_support_holds", {
          support_request_id: "sup_" + id,
          hold_id: "hold_" + id,
          order_id: "ord_" + id,
          buyer_account_id: "acc_buyer",
          seller_account_id: account,
          flow_type: "refund",
          status: active ? "open" : "resolved",
          active,
          opened_at: at(0),
          updated_at: at(0),
        });
      // A seller nothing holds to the longer window, but for what is changed.
      const seller = async (account: string, risk: Record<string, unknown> = {}) => {
        await wallet(account);
        await insert("settlement_account_risk_sources", {
          account_id: account,
          trusted_seller: true,
          review_count: 5,
          ...risk,
        });
      };
      let documents = 0;
      const policyDocument = (value: JsonObject, from: string, given: Record<string, unknown> = {}) =>
        insert("platform_policy_documents", {
          document_id: `doc_${++documents}`,
          policy_key: "settlement.clearance-window",
          context_name: "settlement",
          schema_summary: "fixture",
          status: "active",
          value: JSON.stringify(value),
          effective_from: from,
          created_at: at(0),
          updated_at: at(0),
          ...given,
        });
      const clearance = (base: number, extended: number, threshold = "250.00") => ({
        baseClearanceDays: base,
        extendedClearanceDays: extended,
        highValueThresholdAmount: threshold,
      });
      const gone = () =>
        onBoth(
          "TRUNCATE settlement_wallet_pages,settlement_ledger_entry_pages,settlement_wallet_spend_holds,settlement_payment_sources,settlement_order_fulfillment_sources,settlement_order_trust_signal_sources,settlement_account_risk_sources,settlement_support_holds,settlement_support_hold_releases,settlement_support_hold_operator_releases,platform_policy_documents",
        );

      const ts = async (job: Job, db = inc, c = otherControl) => {
        let held = "";
        const runner = incumbent(job, db, c, sources, (_, fields) => {
          const reason = (fields?.result as Readonly<{ held?: string }> | undefined)?.held;
          if (reason) held = `held ${reason}, `;
        });
        try {
          const { processed } = await leased(c, job, "wallet-sweeps-incumbent", () => runner.runOnce({} as never));
          return `${held}processed ${processed}`;
        } catch {
          return "failed";
        }
      };
      const claims = async (db: PgQueryable) =>
        (await all(db, "SELECT count(*)::int AS n FROM settlement_work_claims"))[0]?.n;
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended)
          expect(event).toMatchObject({ minted: true, one_time: true, stamped: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // What a sweep appended since the last look.
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen).filter((event) => event.performed_by_user_id === "usr_identity_system");
        seen = rows.length;
        return fresh
          .map((event) => {
            const data = JSON.parse(String(event.payload)) as Record<string, string>;
            if (data.holdId) return `${data.holdId} ${data.reason} ${data.amount}`;
            const isTaken = String(event.event_type).endsWith("-available-recorded") && data.direction === "debit";
            return data.ledgerEntryId
              ? `${data.ledgerEntryId} ${isTaken ? "-" : ""}${data.amount ?? data.availableAmount}`
              : `${data.accountId} at ${data.balanceAmount}`;
          })
          .join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };

      await withProbe(config, passwords, async (probe) => {
        // The native sweep and the incumbent's over the same facts.
        const both = async (tag: string, job: Job) => {
          const [before] = await all(
            native,
            "SELECT COALESCE(max(global_position),0)::text AS at FROM event_store_events",
          );
          const receipt = await probe(job);
          // One pass gives everything it appends the same time.
          const said = await all(
            native,
            `SELECT DISTINCT ${stampedAt} AS stamp FROM event_store_events WHERE global_position>$1::text::bigint`,
            [before?.at],
          );
          expect(said.length).toBeLessThanOrEqual(1);
          note(tag, [receipt, await ts(job), await news()].join(" | "));
          await parity();
        };

        // One worker runs a sweep at a time, at most once in its interval.
        expect(await all(native, "SELECT document_id FROM platform_policy_documents")).toEqual([]);
        note("a-contended", await leased(control, "holds", "another-worker", () => probe("holds")));
        for (const job of ["holds", "funds"] as const) {
          await both("a-first-" + job, job);
          await both("a-again-" + job, job);
        }
        note("a-shorter", await probe("funds", { interval: 1 }));
        await parity();
        console.info("a: claims");

        // Holds whose expiry has passed, in the order it did, across wallets;
        // not one still open, one that never expires or one whose row is
        // released. A row the stream has moved past, or never knew, changes nothing.
        // One whose payment is still being confirmed waits fourteen days more.
        await wallet("acc_b1");
        await wallet("acc_b2");
        await hold("acc_b1", "b_third", "3.00", at(4));
        await hold("acc_b2", "b_second", "2.50", at(3));
        await hold("acc_b2", "b_tied", "7.25", at(3));
        await hold("acc_b1", "b_first", "1.00", at(1));
        await hold("acc_b1", "b_open", "4.00", later);
        await hold("acc_b1", "b_endless", "5.00", null);
        await hold("acc_b1", "b_captured", "6.00", at(2));
        await stored(stream("acc_b1"), "settlement.wallet.spend-hold-released", {
          accountId: "acc_b1",
          holdId: "b_captured",
          paymentId: "pay_b_captured",
          amount: "6.00",
          reason: "captured",
          releasedAt: at(2),
        });
        await holdRow("acc_b1", "b_unknown", "1.00", at(2));
        await holdRow("acc_b1", "b_released", "1.00", at(2), "released");
        await hold("acc_b1", "b_waiting", "1.50", ago(13));
        await payment("b_waiting", "pending-confirmation");
        await hold("acc_b1", "b_lapsed", "2.00", ago(15));
        await payment("b_lapsed", "pending-confirmation");
        await hold("acc_b2", "b_paid", "3.25", ago(13));
        await payment("b_paid", "captured");
        await comeDue();
        await both("b-expired", "holds");
        await comeDue();
        await both("b-stale-rows", "holds");
        await gone();
        console.info("b: expired holds");

        // A sweep reads five hundred at most.
        await wallet("acc_many");
        await onBoth(
          `INSERT INTO settlement_wallet_spend_holds (hold_id,account_id,amount,currency_code,status,placed_at,expires_at,updated_at)
            SELECT 'c_'||n,'acc_many',1,'usd','active',$1,$1,$1 FROM generate_series(1,501) n`,
          [at(1)],
        );
        await comeDue();
        await both("c-five-hundred", "holds");
        await gone();
        console.info("c: the limit");

        // The incumbent stops at the first hold it cannot serve, and those after it wait.
        // The native sweep names it, leaves it due and serves the others. Neither pass is
        // recorded as completed.
        const passedOver = async (tag: string, job: Job) => {
          note(tag, [await probe(job), await ts(job), await news()].join(" | "));
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        };
        await wallet("acc_d");
        await hold("acc_d", "d_first", "1.00", at(1));
        await holdRow("acc_unopened", "d_no_wallet", "1.00", at(2));
        await hold("acc_d", "d_last", "2.00", at(3));
        await comeDue();
        await passedOver("d-refused", "holds");
        await passedOver("d-waits", "holds");
        await onBoth("DELETE FROM settlement_wallet_spend_holds WHERE hold_id<>'d_last'");
        await comeDue();
        await both("d-mended", "holds");
        await gone();
        console.info("d: a hold a sweep cannot serve");

        // A hold gives each lot of added funds back what it set aside. The
        // sweep that ends the last hold on a lot takes back a card dispute its
        // account lost on it, below zero with its fee, and so does one that
        // releases proceeds.
        await seller("acc_u");
        const added = (fundingId: string, requestedAmount: string, grossAmount: string) =>
          stored(stream("acc_u"), "settlement.wallet.prepaid-funded.v1", {
            accountId: "acc_u",
            fundingId,
            ledgerEntryId: "led_wallet_funding_" + fundingId,
            requestedAmount,
            feeAmount: "0.50",
            grossAmount,
            currencyCode: "usd",
            capturedAt: at(0),
          });
        const setAside = async (id: string, amount: string, expires: string, portions: Record<string, string>) => {
          await stored(stream("acc_u"), "settlement.wallet.spend-hold-placed", {
            ...placed("acc_u", id, amount, expires),
            prepaidPortions: Object.entries(portions).map(([fundingId, part]) => ({ fundingId, amount: part })),
          });
          await holdRow("acc_u", id, amount, expires);
        };
        const disputed = (disputeId: string, fundingId: string, disputeAmount: string, disputeFeeAmount: string) =>
          stored(stream("acc_u"), "settlement.wallet.prepaid-dispute-lost-recorded.v1", {
            accountId: "acc_u",
            disputeId,
            fundingId,
            disputeAmount,
            disputeFeeAmount,
            currencyCode: "usd",
            recordedAt: at(5),
          });
        await added("u_one", "3.00", "3.50");
        await added("u_two", "10.00", "10.50");
        await setAside("u_first", "4.00", at(1), { u_one: "3.00", u_two: "1.00" });
        await setAside("u_last", "2.00", at(2), { u_two: "2.00" });
        await disputed("dp_two", "u_two", "10.00", "15.00");
        await comeDue();
        await both("u-holds", "holds");
        await disputed("dp_one", "u_one", "5.00", "0.00");
        await entry("acc_u", "u_sale", { posted: 3.5 });
        await comeDue();
        await both("u-funds", "funds");
        await gone();
        console.info("u: added funds released, and taken back for a lost dispute");

        // Three days after delivery: a trusted seller's proceeds and allowances
        // are due, and every reason for the longer window holds them back.
        await seller("acc_t");
        await entry("acc_t", "e_sale", { posted: 3.5 });
        await entry("acc_t", "e_allowance", { kind: "rebate", amount: "5.00", posted: 3.4 });
        await entry("acc_t", "e_below", { amount: "249.99", posted: 3.3 });
        await entry("acc_t", "e_at_threshold", { amount: "250.00" });
        await entry("acc_t", "e_no_signal", { signal: null });
        await entry("acc_t", "e_untrusted_order", { signal: false });
        await entry("acc_t", "e_case_closed", { posted: 3.2 });
        await supportHold("e_case_closed", "acc_t", false);
        // A hold whose release is recorded beside it no longer holds the sale.
        await entry("acc_t", "e_case_released", { posted: 3.15 });
        await supportHold("e_case_released", "acc_t", true);
        await insert("settlement_support_hold_releases", {
          support_request_id: "sup_e_case_released",
          release_reason: "support-refund-posted",
          released_at: at(0),
        });
        // An operator's release ends the version of the hold they saw, and no later one.
        for (const [name, holdVersion] of [
          ["e_case_released_by_operator", 3],
          ["e_case_changed_since", 4],
        ] as const) {
          await entry("acc_t", name, { posted: 3.12 });
          await supportHold(name, "acc_t", true);
          await onBoth(
            `UPDATE settlement_support_holds SET last_stream_version = ${holdVersion} WHERE support_request_id = 'sup_${name}'`,
          );
          await insert("settlement_support_hold_operator_releases", {
            support_request_id: "sup_" + name,
            hold_stream_version: 3,
            release_reason: "The buyer confirmed the purchase.",
            released_at: at(0),
          });
        }
        await wallet("acc_unknown");
        await entry("acc_unknown", "e_no_risk_row");
        for (const [account, risk] of [
          ["acc_untrusted", { trusted_seller: false }],
          ["acc_unreviewed", { review_count: 0 }],
          ["acc_instrument", { shared_instrument_cluster_count: 1 }],
          ["acc_address", { shared_address_cluster_count: 1 }],
          ["acc_reviewed", { payout_review_hold: true, payout_review_hold_stream_version: 1 }],
          ["acc_newer_review", {}],
          ["acc_read_review", { payout_review_hold_stream_version: 1 }],
        ] as const) {
          await seller(account, risk);
          await entry(account, "e_" + account.slice(4), { posted: 3.1 });
        }
        for (const account of ["acc_newer_review", "acc_read_review"])
          await stored("settlement.payout-review-hold-" + account, "settlement.payout-review-hold.fixture", {
            accountId: account,
          });
        // None of these is due, however long it waits.
        await entry("acc_t", "e_case_open");
        await supportHold("e_case_open", "acc_t", true);
        await entry("acc_t", "e_in_transit", { status: "dispatched" });
        await entry("acc_t", "e_undated", { delivered: null });
        await entry("acc_t", "e_other_seller", { deliveredBy: "acc_other" });
        await entry("acc_t", "e_adjustment", { kind: "adjustment" });
        await entry("acc_t", "e_debit", { direction: "debit", amount: "1.00" });
        await entry("acc_t", "e_available", { funds: "available" });
        await entry("acc_t", "e_just_posted", { posted: 1 });
        await entry("acc_t", "e_just_delivered", { delivered: 1 });
        await comeDue();
        await both("e-three-days", "funds");
        // Five days on, the longer window has passed too. The incumbent counts
        // the entries it had already released, whose rows are stale here.
        await onBoth("UPDATE settlement_ledger_entry_pages SET posted_at=posted_at-interval '5 days'");
        await onBoth("UPDATE settlement_order_fulfillment_sources SET delivered_at=delivered_at-interval '5 days'");
        await comeDue();
        await both("e-eight-days", "funds");
        await comeDue();
        await both("e-stale-rows", "funds");
        await gone();
        console.info("e: clearance windows");

        // Proceeds lift an overdrawn wallet, which is told once it is out.
        await seller("acc_f");
        await entry("acc_f", "f_owed", { direction: "debit", amount: "15.00", funds: "available" });
        await stored(stream("acc_f"), "settlement.wallet.negative-balance-entered", {
          accountId: "acc_f",
          balanceAmount: "-15.00",
          enteredAt: at(0),
        });
        await entry("acc_f", "f_not_enough", { amount: "10.00", posted: 3.3 });
        await entry("acc_f", "f_enough", { amount: "30.00", posted: 3.2 });
        await entry("acc_f", "f_more", { amount: "1.00", posted: 3.1 });
        await comeDue();
        await both("f-overdrawn", "funds");
        await gone();
        console.info("f: an overdrawn wallet");

        // Proceeds of an order refunded in full at the seller's cost are due at
        // once, undelivered, new or held as it may be. One refunded in part, or
        // by the platform, waits as any other does.
        await seller("acc_t1");
        await seller("acc_t2");
        const unsent = { status: "dispatched", delivered: null, signal: null } as const;
        const refund = (account: string, id: string, of: string, amount: string) =>
          entry(account, id, {
            ...unsent,
            of,
            amount,
            kind: "refund",
            direction: "debit",
            funds: "available",
            posted: 0,
          });
        await entry("acc_t1", "t_funds", { ...unsent, kind: "adjustment", amount: "500.00", funds: "available" });
        await entry("acc_t2", "t_other_funds", { ...unsent, kind: "adjustment", amount: "500.00", funds: "available" });
        await entry("acc_t1", "t_full", { ...unsent, amount: "47.00", posted: 0.5 });
        await entry("acc_t1", "t_shipping", { ...unsent, of: "t_full", kind: "rebate", amount: "3.00", posted: 0.4 });
        await supportHold("t_full", "acc_t1", true);
        await refund("acc_t1", "t_first_refund", "t_full", "20.00");
        await refund("acc_t1", "t_last_refund", "t_full", "30.00");
        await entry("acc_t1", "t_partly", { ...unsent });
        await refund("acc_t1", "t_part_refund", "t_partly", "39.99");
        // Part of these proceeds had paid a debt when they were posted.
        await entry("acc_t1", "t_offset", { ...unsent, amount: "10.00", funds: "available", posted: 0.3 });
        await entry("acc_t1", "t_rest", { ...unsent, of: "t_offset", amount: "30.00", posted: 0.3 });
        await refund("acc_t1", "t_offset_refund", "t_offset", "40.00");
        await entry("acc_t1", "t_short", { ...unsent, amount: "10.00", funds: "available" });
        await entry("acc_t1", "t_short_rest", { ...unsent, of: "t_short", amount: "30.00" });
        await refund("acc_t1", "t_short_refund", "t_short", "30.00");
        // Another seller's debit, and a chargeback's, are not this sale's refund.
        await entry("acc_t1", "t_elsewhere", { ...unsent });
        await refund("acc_t2", "t_other_refund", "t_elsewhere", "40.00");
        await entry("acc_t1", "t_chargeback", {
          ...unsent,
          of: "t_elsewhere",
          kind: "adjustment",
          direction: "debit",
          funds: "available",
        });
        await comeDue();
        await both("t-refunded", "funds");
        await comeDue();
        await both("t-stale-rows", "funds");
        await gone();
        console.info("t: refunded sales");

        // A refund that is pending with its sale is released with it, whichever credit of the
        // order is due first, and the wallet stands as all of it leaves it. Another order of
        // the same payment waits for its own time, and a support case holds both.
        for (const account of ["acc_w1", "acc_w2", "acc_w3"]) await seller(account);
        const pendingRefund = (account: string, of: string, amount: string, given: Entry = {}) =>
          entry(account, of + "_refund", {
            of,
            amount,
            kind: "refund",
            direction: "debit",
            posted: 1,
            signal: null,
            ...given,
          });
        await entry("acc_w1", "w_allowance", { amount: "1.00", kind: "rebate", posted: 3.5 });
        await entry("acc_w1", "w_sale", { of: "w_allowance", amount: "10.04", posted: 3.4, signal: null });
        await pendingRefund("acc_w1", "w_allowance", "3.00");
        await entry("acc_w2", "w_owed", { direction: "debit", amount: "15.00", funds: "available" });
        await stored(stream("acc_w2"), "settlement.wallet.negative-balance-entered", {
          accountId: "acc_w2",
          balanceAmount: "-15.00",
          enteredAt: at(0),
        });
        await entry("acc_w2", "w_back", { amount: "20.00", posted: 3.3 });
        await pendingRefund("acc_w2", "w_back", "6.00");
        await entry("acc_w3", "w_one", { posted: 3.2 });
        const undue = { pays: "w_one", status: "dispatched", delivered: null, signal: null } as const;
        await entry("acc_w3", "w_two", { ...undue, posted: 0.5 });
        await pendingRefund("acc_w3", "w_two", "5.00", { ...undue, posted: 0.4 });
        await entry("acc_w2", "w_next", { amount: "1.00", posted: 3.1 });
        await entry("acc_w3", "w_held", { posted: 3.1 });
        await pendingRefund("acc_w3", "w_held", "5.00");
        await supportHold("w_held", "acc_w3", true);
        await comeDue();
        await both("w-with-refunds", "funds");
        await comeDue();
        await both("w-stale-rows", "funds");
        await gone();
        console.info("w: sales with a pending refund");

        // An entry the wallet does not have stops the incumbent's sweep where it stands, and
        // of the native one's only itself.
        await seller("acc_g");
        await entry("acc_g", "g_first", { posted: 3.3 });
        await entry("acc_g", "g_unknown", { posted: 3.2, rowOnly: true });
        await entry("acc_g", "g_last", { posted: 3.1 });
        await comeDue();
        await passedOver("g-refused", "funds");
        await onBoth("DELETE FROM settlement_ledger_entry_pages WHERE ledger_entry_id<>'g_last'");
        await comeDue();
        await both("g-mended", "funds");
        await gone();
        console.info("g: an entry a sweep cannot serve");

        // The clearance policy in force decides: an active document whose window
        // covers the sweep, the latest to start, the latest written of those.
        // Each case has one entry a day old, due under a shorter window alone.
        await seller("acc_h");
        const policy = async (tag: string, documented: () => Promise<unknown>, given: Entry = {}) => {
          await entry("acc_h", "h_" + tag, { posted: 1, delivered: 1, ...given });
          await documented();
          await comeDue();
          await both("h-" + tag, "funds");
          await onBoth(
            "TRUNCATE settlement_ledger_entry_pages,settlement_order_fulfillment_sources,settlement_order_trust_signal_sources,platform_policy_documents",
          );
        };
        await policy("launch", () => Promise.resolve());
        await policy("in-force", () => policyDocument(clearance(0, 7), at(1)));
        await policy("bounded", () => policyDocument(clearance(1, 7), at(1), { effective_until: later }));
        await policy("retired", () => policyDocument(clearance(0, 7), at(1), { status: "retired" }));
        await policy("other-policy", () => policyDocument(clearance(0, 7), at(1), { policy_key: "settlement.other" }));
        await policy("future", () => policyDocument(clearance(0, 7), later));
        await policy("ended", () => policyDocument(clearance(0, 7), at(1), { effective_until: at(2) }));
        await policy("latest-start", async () => {
          await policyDocument(clearance(0, 7), at(3));
          await policyDocument(clearance(3, 7), at(2));
        });
        await policy("latest-written", async () => {
          await policyDocument(clearance(3, 7), at(2), { updated_at: at(4) });
          await policyDocument(clearance(0, 7), at(2), { updated_at: at(5) });
        });
        await policy("behind-future", async () => {
          await policyDocument(clearance(3, 7), later);
          await policyDocument(clearance(0, 7), at(2));
        });
        // A database infinity is no date to the incumbent, and covers nothing.
        await policy("endless-start", () => policyDocument(clearance(0, 7), "-infinity"));
        await policy("endless-end", () => policyDocument(clearance(0, 7), at(1), { effective_until: "infinity" }));
        // The longer window and the threshold are the document's as well.
        await policy("longer-window", () => policyDocument(clearance(0, 1), at(1)), { signal: false });
        await policy("threshold", () => policyDocument(clearance(0, 7, "40"), at(1)));
        await policy("as-text", () =>
          policyDocument(
            { baseClearanceDays: "0", extendedClearanceDays: " 7 ", highValueThresholdAmount: 40.01 },
            at(1),
          ),
        );
        // One that says nothing usable ends the sweep, whatever is behind it.
        await policy("unusable", async () => {
          await policyDocument({}, at(3));
          await policyDocument(clearance(0, 7), at(2));
        });
        await policy("inverted", () => policyDocument(clearance(3, 2), at(1)));
        await policy("mended", () => policyDocument(clearance(0, 0), at(1)));
        await gone();
        console.info("h: clearance policy documents");

        // The wallet moves between a sweep's read and its append. The native
        // sweep leaves the hold to its next pass. The incumbent
        // decides a hold again at once, and an entry no sooner than its next pass.
        await seller("acc_i");
        await hold("acc_i", "i_expired", "9.00", at(1));
        const raced = async (
          db: PgTransactionalPool,
          move: string,
          sweep: () => Promise<string>,
          moved: Readonly<{ stream: string; type: string; payload: JsonObject }> = {
            stream: stream("acc_i"),
            type: "settlement.wallet.spend-hold-placed",
            payload: placed("acc_i", move, "1.00", null),
          },
        ) => {
          const held = await db.connect();
          try {
            await held.query("BEGIN");
            await held.query(
              `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT $4,$1,moved.current_version,'tnt_other','settlement',regexp_replace($1,'-[^-]*$',''),$2,$3::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
              [moved.stream, moved.type, JSON.stringify(moved.payload), "evt_" + move],
            );
            const pass = sweep();
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the append never waited for the stream");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            await held.query("COMMIT");
            return await pass;
          } catch (error) {
            await held.query("ROLLBACK");
            throw error;
          } finally {
            held.release();
          }
        };
        await comeDue();
        const heldBack = await raced(native, "moved_1", () => probe("holds"));
        const retried = await raced(inc, "moved_1", () => ts("holds"));
        note("i-raced-hold", [heldBack, retried, await news()].join(" | "));
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("i-hold-again", [await probe("holds"), await news()].join(" | "));
        await parity();
        await entry("acc_i", "i_matured");
        await comeDue();
        const lost = await raced(native, "moved_2", () => probe("funds"));
        note("i-raced-entry", [lost, await raced(inc, "moved_2", () => ts("funds")), await news()].join(" | "));
        await parity();
        await comeDue();
        await both("i-entry-again", "funds");
        await gone();
        console.info("i: a wallet that moved meanwhile");

        // Another worker's claim on an entry stops the incumbent. The native
        // sweep makes and reads none: its lease and the stream's version guard it.
        await seller("acc_j");
        await entry("acc_j", "j_claimed");
        await inc.query(
          "INSERT INTO settlement_work_claims (work_kind,entity_id,owner_id,claim_expires_at,attempts,updated_at) VALUES ('seller-funds-release','j_claimed','another-worker',now()+interval '1 hour',1,now())",
        );
        await comeDue();
        note("j-claimed", [await probe("funds"), await ts("funds"), await news()].join(" | "));
        await inc.query("UPDATE settlement_work_claims SET claim_expires_at=now()");
        await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("j-claim-lapsed", await ts("funds"));
        await parity();
        expect([await claims(native), Number(await claims(inc)) > 0]).toEqual([0, true]);
        await gone();
        console.info("j: work claims");

        // A host given Settlement as a wake context notifies as the incumbent does.
        await wallet("acc_k");
        await hold("acc_k", "k_expired", "1.00", at(1));
        await comeDue();
        await drainWakes();
        note("k-woke", await probe("holds", { wakes: true }));
        const nativeWakes = await drainWakes();
        await ts("holds");
        // Each names its own database's position.
        const positioned = async (db: PgQueryable, heard: unknown[]) => {
          const [event] = await all(
            db,
            "SELECT global_position::text AS n FROM event_store_events WHERE stream_id='settlement.wallet-acc_k' AND event_type='settlement.wallet.spend-hold-released'",
          );
          return heard.map((wake) => {
            const { payload, ...rest } = wake as { payload: Record<string, unknown> };
            const { firstGlobalPosition, lastGlobalPosition, ...named } = payload;
            expect([firstGlobalPosition, lastGlobalPosition]).toEqual([event?.n, event?.n]);
            return { ...rest, payload: named, correlationId: "own" };
          });
        };
        expect(await positioned(native, nativeWakes)).toEqual(await positioned(inc, await drainWakes()));
        expect(nativeWakes).toHaveLength(1);
        await news();
        await parity();
        await gone();
        console.info("k: commit wakes");

        // Both workers know the jobs during a handover, and one runs each interval.
        await seller("acc_l");
        await hold("acc_l", "l_expired", "1.00", at(1));
        await entry("acc_l", "l_matured");
        for (const job of ["holds", "funds"] as const) {
          await comeDue();
          note(`l-native-${job}`, await probe(job));
          note(`l-incumbent-waits-${job}`, await ts(job, native, control));
          await comeDue();
          // Its rows are stale now, and it appends nothing for them.
          note(`l-incumbent-${job}`, await ts(job, native, control));
          note(`l-native-waits-${job}`, await probe(job));
          for (let pass = 0; pass < 2; pass++) {
            await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
            await ts(job);
          }
        }
        note("l-news", await news());
        await parity();
        console.info("l: handover and handback");
        await gone();

        // Nothing is released while the support hold projection may not have
        // applied a recorded hold: another seller's, whichever source it is in.
        await seller("acc_t");
        const record = (source: keyof Sources, eventType: string) =>
          createPostgresEventStore({ pool: sources[source] }).appendToStream({
            streamId: `${eventType.split(".").slice(0, 2).join(".")}-t_${++seeds}`,
            expectedVersion: "any",
            context,
            events: [{ eventType, payload: {} }],
          });
        // Where the projection of a target says it stands in a source.
        const standing = async (
          source: (typeof holdSources)[number],
          given: { checkpoint?: string; marker?: string },
        ) => {
          const key = `${holdProjection}:${source}:v1`;
          for (const db of [native, inc]) {
            const head = "(SELECT COALESCE(max(global_position),0) FROM event_store_events)";
            const [{ at: applied } = { at: "0" }] = await all(
              source === "settlement" ? db : sources[source],
              `SELECT ${head}::text AS at`,
            );
            const at = (named: string | undefined) => (named === "head" ? applied : named);
            if (given.checkpoint)
              await db.query(
                `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,last_global_position,updated_at)
                  VALUES ($1,$2,$3,1,$4,now()) ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
                [key, holdProjection, source, at(given.checkpoint)],
              );
            if (given.marker)
              await db.query(
                `INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at)
                  VALUES ('subscription',$1,$2,now()) ON CONFLICT (projection_kind,projection_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
                [key, at(given.marker)],
              );
          }
        };
        const applied = (source: (typeof holdSources)[number]) =>
          standing(source, { checkpoint: "head", marker: "head" });
        const blocked = (state: string) =>
          onBoth(
            `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,state,updated_at)
              VALUES ($1,'payments.payment-t',1,1,1,$2,now()) ON CONFLICT (projection_key,stream_id) DO UPDATE SET state=EXCLUDED.state`,
            [`${holdProjection}:payments:v1`, state],
          );
        const revision = (built: number) =>
          onBoth(
            `INSERT INTO event_projection_group_revisions (target_context_name,projection_name,projection_revision,updated_at)
              VALUES ('settlement',$1,$2,now()) ON CONFLICT (target_context_name,projection_name) DO UPDATE SET projection_revision=EXCLUDED.projection_revision`,
            [holdProjection, built],
          );
        // Three passes of one process, the last of which names its reasons.
        const waits = async (tag: string) => {
          await comeDue();
          note(
            "t-" + tag,
            [await probe("funds", { passes: 3, interval: 1 }), await ts("funds"), await news()].join(" | "),
          );
        };
        const releases = async (tag: string) => {
          await entry("acc_t", "t_" + tag, { posted: 3.5 });
          await comeDue();
          await both("t-" + tag, "funds");
          await onBoth("DELETE FROM settlement_ledger_entry_pages WHERE ledger_entry_id=$1", ["t_" + tag]);
        };
        await record("payments", "payments.payment-synthetic-other");
        await releases("event-it-does-not-read");
        await entry("acc_t", "t_waiting");
        await record("payments", "payments.payment-fraud-warning-received");
        await waits("never-ran");
        await standing("payments", { checkpoint: "head" });
        await waits("no-marker");
        await standing("payments", { marker: "1" });
        await waits("marker-behind");
        await applied("payments");
        await blocked("blocked");
        await waits("blocked");
        await blocked("retrying");
        await waits("retrying");
        await blocked("resolved");
        await record("platform-operations", "support.support-request.opened");
        await waits("support-behind");
        await applied("platform-operations");
        await stored("settlement.protection-coverage-t", "settlement.protection-coverage.settled.v1", {});
        await waits("coverage-behind");
        await applied("settlement");
        await revision(2);
        await waits("rebuild-due");
        await revision(1);
        // Each source has its own reason, and one that cannot be read is one.
        await blocked("blocked");
        await stored("settlement.protection-coverage-t", "settlement.protection-coverage.settled.v1", {});
        const operations = sources["platform-operations"];
        await operations.query("ALTER TABLE event_store_events RENAME TO event_store_events_away");
        await waits("every-source");
        await operations.query("ALTER TABLE event_store_events_away RENAME TO event_store_events");
        await blocked("resolved");
        await applied("settlement");
        await comeDue();
        await both("t-current", "funds");
        await gone();
        console.info("t: waits for the support hold projection");

        // Accounts that share a payment instrument or an address, under any
        // number of instruments or addresses each.
        type Signal = "shared-address" | "shared-instrument";
        const share = async (signal: Signal, key: string | null, accounts: readonly string[], active = true) => {
          const kind = signal === "shared-address" ? "address" : "instrument";
          for (const account of accounts)
            await insert(`settlement_account_${kind}_risk_sources`, {
              account_id: account,
              [kind === "address" ? "shipping_address_id" : "instrument_id"]: `${key}_${++seeds}`,
              [kind + "_cluster_key"]: key,
              active,
              updated_at: at(0),
            });
        };
        const active = (signal: Signal, key: string, account: string, value: boolean) =>
          onBoth(
            `UPDATE settlement_account_${signal.slice(7)}_risk_sources SET active=$3 WHERE ${signal.slice(7)}_cluster_key=$1 AND account_id=$2`,
            [key, account, value],
          );
        const unshared = () =>
          onBoth("TRUNCATE settlement_account_instrument_risk_sources,settlement_account_address_risk_sources");
        async function linkageParity() {
          const appended = await linkages(native);
          expect(appended).toEqual(await linkages(inc));
          for (const event of appended)
            expect(event).toMatchObject({ own_hash: true, minted: true, one_time: true, headed: true, recent: true });
          expect(await clusters(native)).toEqual(await clusters(inc));
          for (const cluster of await clusters(native))
            expect(cluster).toMatchObject({ hashed: true, in_order: true, recent: true });
          expect(await cursor(native)).toBe(await cursor(inc));
          expect(await counts(native)).toEqual(await counts(inc));
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        }
        let linked = 0;
        const linkNews = async () => {
          const rows = await linkages(native);
          const fresh = rows.slice(linked);
          linked = rows.length;
          if (fresh.length > 9) return `${fresh.length} events`;
          return fresh
            .map((event) => {
              const { accountIds } = JSON.parse(String(event.payload)) as { accountIds: string[] };
              return `${String(event.cluster_key)} ${String(event.event_type).split(".").at(-1)} ${accountIds.join(",")}`;
            })
            .join("; ");
        };
        const close = async (tag: string) => {
          await comeDue();
          const receipt = await probe("links");
          note(tag, [receipt, await ts("links"), await linkNews(), await cursor(native)].join(" | "));
          await linkageParity();
        };
        await close("m-none");
        await share("shared-instrument", "k_pair", ["acc_2", "acc_1"]);
        await share("shared-instrument", "k_pair", ["acc_3"], false);
        await share("shared-instrument", "k_alone", ["acc_1", "acc_1"]);
        await share("shared-instrument", null, ["acc_1", "acc_2"]);
        await share("shared-address", "k_home", ["acc_1", "acc_2", "acc_1"]);
        await close("m-first");
        await close("m-unchanged");
        await active("shared-instrument", "k_pair", "acc_3", true);
        await active("shared-address", "k_home", "acc_2", false);
        await close("m-changed");
        await close("m-cleared");
        await active("shared-address", "k_home", "acc_2", true);
        // Its accounts are trimmed and sorted as JavaScript sorts them.
        await share("shared-instrument", "k_text", ["\u{ff61}", "\u{1f600}", " acc_9"]);
        await close("m-raised");
        console.info("m: shared instruments and addresses");

        // The policy in force says how many accounts, and which signals count.
        const linkagePolicy = async (tag: string, value: JsonObject) => {
          await policyDocument(value, at(1), { policy_key: "settlement.account-linkage-flags" });
          await close("n-" + tag);
          await onBoth("TRUNCATE platform_policy_documents");
        };
        const flags = (minimumClusterSize: number | string, instrument = true, address = true) => ({
          minimumClusterSize,
          sharedInstrumentEnabled: instrument,
          sharedAddressEnabled: address,
        });
        await linkagePolicy("three", flags(3));
        await linkagePolicy("addresses", flags(2, false));
        await linkagePolicy("instruments", flags(2, true, false));
        await linkagePolicy("neither", flags(2, false, false));
        await linkagePolicy("neither-again", flags(2, false, false));
        // One that does not decode leaves the launch policy, not the last one.
        await linkagePolicy("unusable", { minimumClusterSize: 9 });
        await linkagePolicy("as-text", flags(" 0x3 "));
        await linkagePolicy("past-limit", flags(1001));
        await unshared();
        await close("n-unshared");
        console.info("n: linkage policy documents");

        // A cluster an operator cleared is flagged again while it is shared.
        await share("shared-instrument", "k_operator", ["acc_1", "acc_2"]);
        await close("o-flagged");
        const hashOf = async (db: PgQueryable, key: string) =>
          String(
            (
              await all(db, "SELECT cluster_hash FROM settlement_account_linkage_clusters WHERE cluster_key=$1", [key])
            )[0]?.cluster_hash,
          );
        for (const db of [native, inc]) {
          const services = settlementModule.createServices(createProjectionAwarePool(db), {});
          expect(await services.accountLinkage.clearAccountLinkage(await hashOf(db, "k_operator"), context)).toBe(
            "cleared",
          );
        }
        await close("o-operator-cleared");
        // The stream moves between the closer's read and its append. The native
        // closer ends there; the incumbent decides again at once.
        await share("shared-instrument", "k_operator", ["acc_3"]);
        await comeDue();
        const cleared = async (db: PgQueryable) => {
          const clusterHash = await hashOf(db, "k_operator");
          return {
            stream: "settlement.account-linkage-" + clusterHash,
            type: "settlement.account-linkage.cleared",
            payload: { clusterHash, signalKind: "shared-instrument", accountIds: ["acc_1", "acc_2"] },
          };
        };
        const beaten = await raced(native, "moved_3", () => probe("links"), await cleared(native));
        note("o-raced", [beaten, await raced(inc, "moved_3", () => ts("links"), await cleared(inc))].join(" | "));
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("o-raced-again", [await probe("links"), await linkNews()].join(" | "));
        await linkageParity();
        await unshared();
        await close("o-unshared");
        console.info("o: linkage streams that moved");

        // The closer stops at the first cluster it cannot flag. The incumbent has
        // marked that cluster by then, and the native closer marks nothing.
        await share("shared-address", "p_first", ["acc_1", "acc_2"]);
        await share("shared-instrument", "p_padded", ["acc_1", " acc_1"]);
        await share("shared-instrument", "p_rest", ["acc_1", "acc_2"]);
        await comeDue();
        note("p-refused", [await probe("links"), await ts("links"), await linkNews()].join(" | "));
        expect(await linkages(native)).toEqual(await linkages(inc));
        const marked = await clusters(inc);
        expect(marked.filter((cluster) => cluster.cluster_key === "p_padded")).toMatchObject([{ flagged: true }]);
        expect(await clusters(native)).toEqual(marked.filter((cluster) => cluster.cluster_key !== "p_padded"));
        await onBoth(
          "UPDATE settlement_account_instrument_risk_sources SET account_id='acc_3' WHERE account_id=' acc_1'",
        );
        await close("p-mended");
        await unshared();
        await close("p-unshared");
        console.info("p: a cluster the closer cannot flag");

        // A pass that uses up its time leaves its cursor on the last cluster it
        // served, and the next one serves the rest. The incumbent has no such limit.
        for (const key of ["s_1", "s_2", "s_3", "s_4"]) await share("shared-instrument", key, ["acc_1", "acc_2"]);
        await native.query(`CREATE FUNCTION slow_cluster() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(11); RETURN NEW; END';
          CREATE TRIGGER slow_cluster BEFORE UPDATE OF flagged ON settlement_account_linkage_clusters FOR EACH ROW EXECUTE FUNCTION slow_cluster()`);
        await comeDue();
        note("s-cut-short", [await probe("links"), await cursor(native)].join(" | "));
        await native.query(
          "DROP TRIGGER slow_cluster ON settlement_account_linkage_clusters; DROP FUNCTION slow_cluster()",
        );
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("s-the-rest", [await probe("links"), await ts("links"), await linkNews()].join(" | "));
        await linkageParity();
        await unshared();
        await close("s-unshared");
        console.info("s: a pass cut short");

        // A pass serves five hundred clusters, and the next starts behind them.
        await onBoth(
          `INSERT INTO settlement_account_instrument_risk_sources (account_id,instrument_id,instrument_cluster_key,active,updated_at)
            SELECT 'acc_'||a,'q_'||n,'q_'||lpad(n::text,3,'0'),TRUE,$1 FROM generate_series(1,501) n,generate_series(1,2) a`,
          [at(0)],
        );
        await close("q-five-hundred");
        await close("q-behind");
        await close("q-around");
        await close("q-behind-again");
        await active("shared-instrument", "q_501", "acc_2", false);
        await close("q-from-the-start");
        await close("q-last-cleared");
        // Exactly five hundred are left, so a full pass is followed by an empty one.
        await close("q-exact");
        await close("q-none-behind");
        console.info("q: the closer's cursor");

        // The incumbent carries on over what the native closer stored.
        await comeDue();
        note("r-native", [await probe("links"), await cursor(native)].join(" | "));
        await comeDue();
        note("r-incumbent", [await ts("links", native, control), await cursor(native)].join(" | "));
        note("r-native-waits", await probe("links"));
        expect(await linkNews()).toBe("");
        console.info("r: linkage handback");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native sweep read as due, ran and changed; what the incumbent counted; what the native one appended.
// For the linkage closer, which counts only what it flagged, then its cursor.
const RECEIPTS = [
  "a-contended=contended",
  "a-first-holds=ran 0 0 0 | processed 0 | ",
  "a-again-holds=not due | processed 0 | ",
  "a-first-funds=ran 0 0 0 | processed 0 | ",
  "a-again-funds=not due | processed 0 | ",
  "a-shorter=not due",
  "b-expired=ran 8 8 6 | processed 6 | b_first expired 1.00; b_second expired 2.50; b_tied expired 7.25; b_third expired 3.00; b_lapsed expired 2.00; b_paid expired 3.25",
  "b-stale-rows=ran 8 8 0 | processed 0 | ",
  "c-five-hundred=ran 500 500 0 | processed 0 | ",
  "d-refused=ran 3 2 2 d_no_wallet=record-refused | failed | d_first expired 1.00; d_last expired 2.00",
  "d-waits=not due | processed 0 | ",
  "d-mended=ran 1 1 0 | processed 1 | ",
  "u-holds=ran 2 2 2 | processed 2 | u_first expired 4.00; u_last expired 2.00; led_wallet_funding_clawback_dp_two 0.00; led_wallet_funding_dispute_fee_dp_two 15.00; acc_u at -15.00",
  "u-funds=ran 1 1 1 | processed 1 | u_sale 40.00; acc_u at 25.00; led_wallet_funding_clawback_dp_one 2.00; led_wallet_funding_clawback_dp_one_available 2.00",
  "e-three-days=ran 7 7 7 | processed 7 | e_sale 40.00; e_allowance 5.00; e_below 249.99; e_case_closed 40.00; e_case_released 40.00; e_case_released_by_operator 40.00; e_read_review 40.00",
  "e-eight-days=ran 19 19 12 | processed 19 | e_address 40.00; e_instrument 40.00; e_newer_review 40.00; e_reviewed 40.00; e_unreviewed 40.00; e_untrusted 40.00; e_at_threshold 250.00; e_just_delivered 40.00; e_no_risk_row 40.00; e_no_signal 40.00; e_untrusted_order 40.00; e_just_posted 40.00",
  "e-stale-rows=ran 19 19 0 | processed 19 | ",
  "f-overdrawn=ran 3 3 3 | processed 3 | f_not_enough 10.00; f_enough 30.00; acc_f at 25.00; f_more 1.00",
  "t-refunded=ran 3 3 3 | processed 3 | t_full 47.00; t_shipping 3.00; t_rest 30.00",
  "t-stale-rows=ran 3 3 0 | processed 3 | ",
  "w-with-refunds=ran 5 5 4 | processed 5 | w_allowance 1.00; w_sale 10.04; w_allowance_refund -3.00; w_back 20.00; w_back_refund -6.00; w_one 40.00; w_next 1.00; acc_w2 at 0.00",
  "w-stale-rows=ran 5 5 0 | processed 5 | ",
  "g-refused=ran 3 2 2 g_unknown=record-refused | failed | g_first 40.00; g_last 40.00",
  "g-mended=ran 1 1 0 | processed 1 | ",
  "h-launch=ran 0 0 0 | processed 0 | ",
  "h-in-force=ran 1 1 1 | processed 1 | h_in-force 40.00",
  "h-bounded=ran 1 1 1 | processed 1 | h_bounded 40.00",
  "h-retired=ran 0 0 0 | processed 0 | ",
  "h-other-policy=ran 0 0 0 | processed 0 | ",
  "h-future=ran 0 0 0 | processed 0 | ",
  "h-ended=ran 0 0 0 | processed 0 | ",
  "h-latest-start=ran 1 1 1 | processed 1 | h_latest-start 40.00",
  "h-latest-written=ran 1 1 1 | processed 1 | h_latest-written 40.00",
  "h-behind-future=ran 1 1 1 | processed 1 | h_behind-future 40.00",
  "h-endless-start=ran 0 0 0 | processed 0 | ",
  "h-endless-end=ran 0 0 0 | processed 0 | ",
  "h-longer-window=ran 1 1 1 | processed 1 | h_longer-window 40.00",
  "h-threshold=ran 0 0 0 | processed 0 | ",
  "h-as-text=ran 1 1 1 | processed 1 | h_as-text 40.00",
  "h-unusable=item refused | failed | ",
  "h-inverted=item refused | failed | ",
  "h-mended=ran 1 1 1 | processed 1 | h_mended 40.00",
  "i-raced-hold=ran 1 0 0 i_expired=record-unavailable | processed 1 | ",
  "i-hold-again=ran 1 1 1 | i_expired expired 9.00",
  "i-raced-entry=ran 1 0 0 i_matured=record-unavailable | failed | ",
  "i-entry-again=ran 1 1 1 | processed 1 | i_matured 40.00",
  "j-claimed=ran 1 1 1 | processed 0 | j_claimed 40.00",
  "j-claim-lapsed=processed 1",
  "k-woke=ran 1 1 1",
  "l-native-holds=ran 1 1 1",
  "l-incumbent-waits-holds=processed 0",
  "l-incumbent-holds=processed 0",
  "l-native-waits-holds=not due",
  "l-native-funds=ran 1 1 1",
  "l-incumbent-waits-funds=processed 0",
  "l-incumbent-funds=processed 1",
  "l-native-waits-funds=not due",
  "l-news=l_expired expired 1.00; l_matured 40.00",
  "t-event-it-does-not-read=ran 1 1 1 | processed 1 | t_event-it-does-not-read 40.00",
  "t-never-ran=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds.payments=events-unapplied | held payments: 0 blocked stream(s), 1 event(s) not applied, processed 0 | ",
  "t-no-marker=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds.payments=events-unapplied | held payments: 0 blocked stream(s), 1 event(s) not applied, processed 0 | ",
  "t-marker-behind=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds.payments=events-unapplied | held payments: 0 blocked stream(s), 1 event(s) not applied, processed 0 | ",
  "t-blocked=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds.payments=blocked-streams | held payments: 1 blocked stream(s), 0 event(s) not applied, processed 0 | ",
  "t-retrying=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds.payments=blocked-streams | held payments: 1 blocked stream(s), 0 event(s) not applied, processed 0 | ",
  "t-support-behind=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds.platform-operations=events-unapplied | held platform-operations: 0 blocked stream(s), 1 event(s) not applied, processed 0 | ",
  "t-coverage-behind=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds.settlement=events-unapplied | held settlement: 0 blocked stream(s), 1 event(s) not applied, processed 0 | ",
  "t-rebuild-due=ran 1 0 0, ran 1 0 0, ran 1 0 0 support-holds=rebuild-due | held waiting for a rebuild, processed 0 | ",
  "t-every-source=ran 3 0 0, ran 3 0 0, ran 3 0 0 support-holds.payments=blocked-streams support-holds.settlement=events-unapplied support-holds.platform-operations=source-unreadable | held payments: 1 blocked stream(s), 0 event(s) not applied; settlement: 0 blocked stream(s), 1 event(s) not applied; platform-operations: could not be read, processed 0 | ",
  "t-current=ran 1 1 1 | processed 1 | t_waiting 40.00",
  "m-none=ran 0 0 0 | processed 0 |  | none",
  "m-first=ran 2 2 2 | processed 2 | k_home flagged acc_1,acc_2; k_pair flagged acc_1,acc_2 | none",
  "m-unchanged=ran 2 2 0 | processed 0 |  | none",
  "m-changed=ran 2 2 2 | processed 1 | k_home cleared acc_1,acc_2; k_pair flagged acc_1,acc_2,acc_3 | none",
  "m-cleared=ran 1 1 0 | processed 0 |  | none",
  "m-raised=ran 3 3 2 | processed 2 | k_home flagged acc_1,acc_2; k_text flagged acc_9,\u{1f600},\u{ff61} | none",
  "n-three=ran 3 3 1 | processed 0 | k_home cleared acc_1,acc_2 | none",
  "n-addresses=ran 3 3 3 | processed 1 | k_home flagged acc_1,acc_2; k_pair cleared acc_1,acc_2,acc_3; k_text cleared acc_9,\u{1f600},\u{ff61} | none",
  "n-instruments=ran 3 3 3 | processed 2 | k_home cleared acc_1,acc_2; k_pair flagged acc_1,acc_2,acc_3; k_text flagged acc_9,\u{1f600},\u{ff61} | none",
  "n-neither=ran 2 2 2 | processed 0 | k_pair cleared acc_1,acc_2,acc_3; k_text cleared acc_9,\u{1f600},\u{ff61} | none",
  "n-neither-again=ran 0 0 0 | processed 0 |  | none",
  "n-unusable=ran 3 3 3 | processed 3 | k_home flagged acc_1,acc_2; k_pair flagged acc_1,acc_2,acc_3; k_text flagged acc_9,\u{1f600},\u{ff61} | none",
  "n-as-text=ran 3 3 1 | processed 0 | k_home cleared acc_1,acc_2 | none",
  "n-past-limit=ran 3 3 1 | processed 1 | k_home flagged acc_1,acc_2 | none",
  "n-unshared=ran 3 3 3 | processed 0 | k_home cleared acc_1,acc_2; k_pair cleared acc_1,acc_2,acc_3; k_text cleared acc_9,\u{1f600},\u{ff61} | none",
  "o-flagged=ran 1 1 1 | processed 1 | k_operator flagged acc_1,acc_2 | none",
  "o-operator-cleared=ran 1 1 1 | processed 1 | k_operator cleared acc_1,acc_2; k_operator flagged acc_1,acc_2 | none",
  "o-raced=database refused | processed 1",
  "o-raced-again=ran 1 1 1 | k_operator cleared acc_1,acc_2; k_operator flagged acc_1,acc_2,acc_3",
  "o-unshared=ran 1 1 1 | processed 0 | k_operator cleared acc_1,acc_2,acc_3 | none",
  "p-refused=item refused | failed | p_first flagged acc_1,acc_2",
  "p-mended=ran 3 3 2 | processed 2 | p_padded flagged acc_1,acc_3; p_rest flagged acc_1,acc_2 | none",
  "p-unshared=ran 3 3 3 | processed 0 | p_first cleared acc_1,acc_2; p_padded cleared acc_1,acc_3; p_rest cleared acc_1,acc_2 | none",
  "s-cut-short=ran 4 3 3 | account-linkage-closer shared-instrument s_3 true",
  "s-the-rest=ran 1 1 1 | processed 4 | s_1 flagged acc_1,acc_2; s_2 flagged acc_1,acc_2; s_3 flagged acc_1,acc_2; s_4 flagged acc_1,acc_2",
  "s-unshared=ran 4 4 4 | processed 0 | s_1 cleared acc_1,acc_2; s_2 cleared acc_1,acc_2; s_3 cleared acc_1,acc_2; s_4 cleared acc_1,acc_2 | none",
  "q-five-hundred=ran 500 500 500 | processed 500 | 500 events | account-linkage-closer shared-instrument q_500 true",
  "q-behind=ran 1 1 1 | processed 1 | q_501 flagged acc_1,acc_2 | none",
  "q-around=ran 500 500 0 | processed 0 |  | account-linkage-closer shared-instrument q_500 true",
  "q-behind-again=ran 1 1 0 | processed 0 |  | none",
  "q-from-the-start=ran 500 500 0 | processed 0 |  | account-linkage-closer shared-instrument q_500 true",
  "q-last-cleared=ran 1 1 1 | processed 0 | q_501 cleared acc_1,acc_2 | none",
  "q-exact=ran 500 500 0 | processed 0 |  | account-linkage-closer shared-instrument q_500 true",
  "q-none-behind=ran 0 0 0 | processed 0 |  | none",
  "r-native=ran 500 500 0 | account-linkage-closer shared-instrument q_500 true",
  "r-incumbent=processed 0 | none",
  "r-native-waits=not due",
];

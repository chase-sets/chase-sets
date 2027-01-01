import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { PaymentProcessorWebhookEvent } from "@chase-sets/payment-processing";
import { module as payments } from "@chase-sets/payments";
import {
  createPaymentProcessorGateway,
  createPaymentsWalletFundingReconciliationRunners,
  type PaymentsServices,
} from "@chase-sets/payments/server";
import {
  createNullEvidenceWindowCorrelation,
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlement } from "@chase-sets/settlement";
import {
  createSettlementPrepaidBalanceSwitch,
  createSettlementPrepaidRefundAuthority,
} from "@chase-sets/settlement/server";

const name = "payments_wallet_funding_reconciliation_runner_parity";
const job = "payments.wallet-funding-reconciliation";
const intervalMs = 5 * 60 * 1000;
const key = "sk_test_wallet_reconciliation_fixture";
/** Whether Settlement holds added funds, which both runtimes are told of. */
const setting = "SETTLEMENT_PREPAID_BALANCE_ENABLED";
const roles = [
  "wallet_reconciliation_target_writer",
  "wallet_reconciliation_lease_writer",
  "wallet_reconciliation_settlement_writer",
] as const;
/** Each role's own schema, then the incumbent's three. */
const schemas = [
  "wallet_reconciliation_native",
  "wallet_reconciliation_control",
  "wallet_reconciliation_settlement_native",
  "wallet_reconciliation_incumbent",
  "incumbent_control",
  "incumbent_settlement",
] as const;
type WalletFunding = PaymentsServices["walletFunding"];
type WalletFundingId = Parameters<WalletFunding["command"]>[0];
type WalletFundingCommand = Parameters<WalletFunding["command"]>[1];
/** Whoever wrote the facts before the job ran. */
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
} as unknown as EventStoreContext;
/** Who the job writes as. */
const system = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_identity_system", forAccountId: "acc_identity_system" },
} as unknown as EventStoreContext;

function configuration() {
  const url = process.env.WALLET_RECONCILIATION_RUNNER_URL,
    marker = process.env.WALLET_RECONCILIATION_RUNNER_MARKER,
    binary = process.env.WALLET_RECONCILIATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.WALLET_RECONCILIATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_wallet_funding_reconciliation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_wallet_funding_reconciliation_runner_parity$/u.test(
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
    throw new Error("invalid wallet funding reconciliation runner fixture");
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
          [name, "wallet-funding-reconciliation-runner-parity:" + marker, roles, major],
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
  const [native, control, wallets, inc, otherControl, otherWallets] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Each context's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(payments, target);
  for (const target of [wallets, otherWallets]) await bootstrapContextDatabase(settlement, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON payments_wallet_funding_pages TO wallet_reconciliation_target_writer;
        GRANT SELECT,UPDATE ON payments_wallet_funding_creation_reservations TO wallet_reconciliation_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO wallet_reconciliation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO wallet_reconciliation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO wallet_reconciliation_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO wallet_reconciliation_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO wallet_reconciliation_lease_writer`);
  await wallets.query(`GRANT SELECT,INSERT ON event_store_events TO wallet_reconciliation_settlement_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO wallet_reconciliation_settlement_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO wallet_reconciliation_settlement_writer`);
  return { native, control, wallets, inc, otherControl, otherWallets, passwords };
}

/** What the stand-in answers to one request. `first` happens before it does. */
type Reply = Readonly<{ status?: number; body?: unknown; hangsUp?: true; first?: () => Promise<unknown> }>;
/** Replies by what a request is about, each list in the order they are asked for. */
type Script = Readonly<Record<string, readonly Reply[]>>;

/** Such as "GET pi_1", "FIND wfp_1", "POST pi_1/cancel", "REFUND wfr_1", "LIST pi_1", "GET re_1" or "DISPUTES pi_1". */
function about(method: string, url: URL, form: URLSearchParams) {
  const path = url.pathname.replace(/^\/v1\/(?:payment_intents\/|charges\/|refunds\/?)/u, "");
  if (path === "search")
    return "FIND " + /^metadata\['payment_id'\]:'(.*)'$/u.exec(url.searchParams.get("query") ?? "")?.[1];
  if (path === "/v1/disputes") return "DISPUTES " + url.searchParams.get("payment_intent");
  if (path) return method + " " + path;
  if (method === "POST") return "REFUND " + form.get("metadata[refund_id]");
  const after = url.searchParams.get("starting_after");
  return "LIST " + url.searchParams.get("payment_intent") + (after ? " after " + after : "");
}

/** Stands in for Stripe on this machine: it keeps what it was asked and answers from its script. */
async function startStripe() {
  const asked: { about: string; wire: string }[] = [];
  const headers = new Set<string>();
  let script: Script = {};
  let left = new Map<string, Reply[]>();
  const server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += String(chunk);
      const said = about(
        request.method ?? "",
        new URL(request.url ?? "", "http://localhost"),
        new URLSearchParams(body),
      );
      const {
        authorization,
        "content-type": type,
        "stripe-version": version,
        "idempotency-key": once,
      } = request.headers;
      asked.push({ about: said, wire: [request.method, request.url, once ?? "-", body].join(" ") });
      headers.add([authorization, type, version].join(" "));
      const reply =
        left.get(said)?.shift() ?? (said.startsWith("GET ch_") ? { body: { id: said.slice(4) } } : undefined);
      await reply?.first?.();
      if (reply?.hangsUp) return response.destroy();
      const answer = typeof reply?.body === "string" ? reply.body : JSON.stringify(reply?.body ?? {});
      // Stripe names each request. Here the same question with the same answer always has the same name.
      const named = createHash("sha256").update(said + answer);
      response.writeHead(reply ? (reply.status ?? 200) : 418, {
        "content-type": "application/json",
        "request-id": "req_" + named.digest("hex").slice(0, 14),
      });
      response.end(answer);
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rewind = () => {
    left = new Map(Object.entries(script).map(([about, replies]) => [about, [...replies]]));
  };
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    says: (next: Script) => {
      script = next;
      rewind();
    },
    /** What was asked since the last look. The script starts over. */
    asked: () => {
      rewind();
      return asked.splice(0);
    },
    headers,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A funding's payment as Stripe has it. Every funding here is of 25.00, for which 26.03 is collected. */
const intent = (id: string, status: string, more: Record<string, unknown> = {}) => ({
  id: "pi_" + id,
  object: "payment_intent",
  status,
  amount: 2603,
  amount_received: status === "succeeded" ? 2603 : 0,
  currency: "usd",
  latest_charge: status === "succeeded" ? "ch_" + id : null,
  last_payment_error: null,
  metadata: { payment_id: "wfp_" + id, purpose: "wallet-funding" },
  ...more,
});
const stands = (id: string, status: string, more: Record<string, unknown> = {}): Reply => ({
  body: intent(id, status, more),
});
const declined = { last_payment_error: { code: "card_declined", message: "2 Market St" } };
const found = (...data: unknown[]): Reply => ({ body: { object: "search_result", has_more: false, data } });
/** A refund of 5.00 from funding `of`, by default the one it is named after, as Stripe has it. */
const refund = (id: string, status: string | null, more: Record<string, unknown> = {}, of = id) => ({
  id: "re_" + id,
  object: "refund",
  status,
  amount: 500,
  currency: "usd",
  payment_intent: "pi_" + of,
  metadata: { payment_id: "wfp_" + of, refund_id: "wfr_" + id, order_ids: "", purpose: "wallet-funding" },
  ...more,
});
const refunded = (id: string, status: string | null, more: Record<string, unknown> = {}, of = id): Reply => ({
  body: refund(id, status, more, of),
});
const listed = (data: readonly { id: string }[], more = false): Reply => ({
  body: { object: "list", has_more: more, data },
});
const refusal = (status: number, error: Record<string, unknown> = {}): Reply => ({
  status,
  body: { error: { message: "2 Market St", ...error } },
});
/** A dispute of funding `of`, as Stripe has it. */
const dispute = (of: string, status: string, more: Record<string, unknown> = {}) => ({
  id: "dp_" + of,
  object: "dispute",
  status,
  amount: 2603,
  currency: "usd",
  payment_intent: "pi_" + of,
  charge: "ch_" + of,
  balance_transactions: [{ id: "txn_1", fee: 1500, currency: "usd" }],
  ...more,
});
/** Stripe will never make the refund as it was asked for. */
const unmade = refusal(400, { type: "invalid_request_error", code: "charge_already_refunded" });

/** One runtime's own copy of everything. */
type Side = Readonly<{
  db: PgTransactionalPool;
  control: PgTransactionalPool;
  settlement: PgTransactionalPool;
  services: PaymentsServices;
  authority: ReturnType<typeof createSettlementPrepaidRefundAuthority>;
  wallets: ReturnType<typeof settlement.createServices>["wallets"];
}>;

function side(
  db: PgTransactionalPool,
  control: PgTransactionalPool,
  settlementDb: PgTransactionalPool,
  apiBaseUrl: string,
): Side {
  const evidenceWindowCorrelation = createNullEvidenceWindowCorrelation();
  const processorGateway = createPaymentProcessorGateway(
    {
      kind: "stripe",
      secretKey: key,
      publishableKey: "pk_test_wallet_reconciliation_fixture",
      webhookSecret: "whsec_wallet_reconciliation_fixture",
      previousWebhookSecrets: [],
      apiBaseUrl,
    },
    { evidenceWindowCorrelation },
  );
  const authority = createSettlementPrepaidRefundAuthority(settlementDb);
  const services = payments.createServices(db, {
    processorGateway,
    evidenceWindowCorrelation,
    prepaidRefundAuthority: authority,
    prepaidBalanceSwitch: createSettlementPrepaidBalanceSwitch(),
  });
  const { wallets } = settlement.createServices(settlementDb, {});
  return { db, control, settlement: settlementDb, services, authority, wallets };
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

type Reconciled = Awaited<ReturnType<PaymentsServices["walletFunding"]["reconcile"]>>;
/** One pass of the worker's own scheduled runner: what it logged, or that it failed, and what it warned of. */
async function incumbent({ control, services }: Side) {
  const log: string[] = [];
  const waiting = { person: 0, refused: 0, open: [] as string[] };
  const runners = createPaymentsWalletFundingReconciliationRunners({
    services: { payments: services },
    config: { paymentReconciliationIntervalMs: intervalMs, workerId: "wallet-incumbent", leaseTtlMs: 20_000 },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_: string, { result }: { result: Reconciled }) => {
        const left = result.attention.map(({ fundingId, classification }) => fundingId + ":" + classification);
        log.push([result.checked, result.attentionCount, ...left].join(" ").replaceAll("wfp_", ""));
        waiting.open = [...new Set(result.attention.map(({ fundingId }) => fundingId.replace("wfp_", "")))];
      },
      warn: (_: string, warned: Pick<Reconciled, "operatorAttentionCount" | "refusedCreations"> & { type: string }) => {
        expect(warned.type).toBe("payments.wallet-funding-refund-attention");
        waiting.person = warned.operatorAttentionCount;
        waiting.refused = warned.refusedCreations.total;
      },
      error: () => {},
    },
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
    { name: "payments.refund-decisions", kind: "job", leaseName: undefined },
    { name: "payments.reconciliation", kind: "job", leaseName: undefined },
  ]);
  try {
    await leased(control, "job:" + job, "wallet-incumbent", () => runners[0]!.runOnce({} as never));
    return { said: log.join(" ") || "not due", ...waiting };
  } catch (error) {
    console.info("incumbent failed: " + (error instanceof Error ? error.name : "unknown"));
    return { said: "failed", ...waiting };
  }
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
/** A time of this run as "now", wherever it is: the two runtimes' own differ. */
const timeless = (value: unknown): unknown => {
  if (typeof value === "string") {
    const recent =
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) && Math.abs(Date.now() - Date.parse(value)) < 20 * 60_000;
    return recent ? "now" : value;
  }
  if (Array.isArray(value)) return value.map(timeless);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([field, of]) => [field, timeless(of)]));
};
// Every column of the facts but their ids, positions and times, which must be the store's own and recent.
const facts = async (db: PgQueryable) =>
  (
    await all(
      db,
      `SELECT to_jsonb(e)-ARRAY['event_id','global_position','occurred_at','recorded_at'] AS kept,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '20 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events e ORDER BY stream_id,stream_version`,
    )
  ).map((fact) => ({ ...fact, kept: timeless(fact.kept) }));
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_fact FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// Every column of the reservations but their times, whose turn is next, and in how many hours each is asked about again.
const reservations = (db: PgQueryable) =>
  all(
    db,
    `SELECT to_jsonb(r)-ARRAY['created_at','reconciled_at','returned_money_check_at','returned_money_unanswered_since'] AS kept,
        reconciled_at IS NOT NULL AS reconciled,returned_money_unanswered_since IS NOT NULL AS unanswered,
        CASE WHEN returned_money_check_at<now()+interval '2 days'
          THEN round(extract(epoch FROM returned_money_check_at-now())/3600)::int END AS hours,
        rank() OVER (ORDER BY reconciled_at NULLS FIRST,created_at)::int AS turn
        FROM payments_wallet_funding_creation_reservations r ORDER BY funding_id`,
  );
// The row count of every table: a job that wrote anywhere else would show. A snapshot is the incumbent's cache of a
// long stream, which the native job neither reads nor writes.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' AND c.relname<>'event_store_aggregate_snapshots' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

type Started = Readonly<{ receipt: Promise<string>; kill: () => void }>;
type Start = (input?: Readonly<{ interval?: number; owner?: string; settlement?: false }>) => Started;

/** What the worker reads of a pass, which it otherwise takes for a failed one (`parseJobReply`). */
function readable(said: string) {
  if (/^[a-z ]+$/u.test(said)) return true;
  const code = "[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:-\\d{3})?";
  const pass = new RegExp(
    `^ran (\\d+) (\\d+) (\\d+)((?: [\\w.-]{1,96}=${code})*) operatorAttentionAmount:\\d+\\.00 refusedCreationsAmount:\\d+\\.00$`,
    "u",
  ).exec(said);
  if (!pass) return false;
  const [due, ran, acted] = pass.slice(1, 4).map(Number) as [number, number, number];
  return ran + pass[4]!.split("=").length - 1 <= due && acted <= ran;
}
/** What a pass said of each funding it left open, and how many matters it said wait for a person. */
const leaves = (said: string) => [...new Set([...said.matchAll(/ ([\w.-]+)=/gu)].map(([, item]) => item))];
const amounts = (said: string) => [...said.matchAll(/Amount:(\d+)\.00/gu)].map(([, count]) => Number(count));

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  base: string,
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "wallet-reconciliation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, settlement] = roles.map((role, i) => {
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
      const start: Start = ({ interval = intervalMs, owner = "wallet-native", settlement: bound } = {}) => {
        const prepaid = process.env[setting] === "true";
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 75_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 4096) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            ...(bound === false ? {} : { settlement }),
            marker: config.marker,
            interval,
            owner,
            passes: 1,
            key,
            base,
            prepaid,
          }),
        );
        const receipt = async () => {
          if (!(await done)) return "no receipt";
          const [said, ...more] = JSON.parse(result) as unknown[];
          if (typeof said !== "string" || more.length > 0 || !readable(said))
            throw new Error("invalid runner receipt: " + String(said));
          return said.replaceAll("wfp_", "");
        };
        return { receipt: receipt(), kill: () => void proc.kill("SIGKILL") };
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await start().receipt).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(start);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const at = "2026-06-01T00:00:00.000Z";
const funding = (id: string) => ("wfp_" + id) as WalletFundingId;
const identity = (of: string, id: string) => ({
  accountId: "acc_1",
  fundingId: funding(of),
  refundId: "wfr_" + id,
  currencyCode: "usd" as const,
  amount: "5.00",
});
const seen = (id: string, outcome: "authorized" | "captured" | "failed" | "cancelled") =>
  ({ type: "ObserveFunding", outcome, processorPaymentReference: "pi_" + id, at }) as const;
const heard = (id: string, status: "succeeded" | "failed" | "pending", evidenceId = "evt_" + id) =>
  ({
    type: "ObserveRefund",
    observation: {
      refundId: "wfr_" + id,
      processorRefundReference: "re_" + id,
      amount: "5.00",
      currencyCode: "usd",
      status,
      evidenceId,
      at,
      ...(status === "failed"
        ? { failureReason: "lost_or_stolen_card", failureBalanceTransactionReference: "txn_" + id.length }
        : {}),
    },
  }) as const;
/** What can have happened to funding `of`, or to its refund `id`, before the job runs. */
const steps = {
  claimed: () => ({ type: "ClaimCreation", at }),
  just_claimed: () => ({ type: "ClaimCreation", at: new Date().toISOString() }),
  created: (of) => ({ type: "RecordCreated", processorPaymentReference: "pi_" + of, processorRedirectUrl: null }),
  expired: () => ({ type: "FailUnsubmitted", at }),
  authorized: (of) => seen(of, "authorized"),
  captured: (of) => seen(of, "captured"),
  /** Settlement never heard of this one's money. */
  captured_alone: (of) => seen(of, "captured"),
  failed: (of) => seen(of, "failed"),
  refused_by_bank: (of) => ({ ...seen(of, "failed"), reason: "insufficient-funds" }),
  never_created: () => ({ type: "FailNeverCreated", at }),
  cancelled: (of) => seen(of, "cancelled"),
  requested: (of, id) => ({ type: "RequestRefund", identity: identity(of, id), at }),
  reserved: (of, id) => ({
    type: "ReserveRefund",
    reservation: { ...identity(of, id), reservationId: `prr_wfp_${of}_wfr_${id}` },
    at,
  }),
  /** Settlement never set this one's money aside. */
  forged: (of, id) => ({
    type: "ReserveRefund",
    reservation: { ...identity(of, id), reservationId: "rsv_" + id },
    at,
  }),
  refused: (_, id) => ({
    type: "RecordRefundException",
    refundId: "wfr_" + id,
    exception: "authority-refused",
    at,
  }),
  submitting: (_, id) => ({ type: "ClaimRefundSubmission", refundId: "wfr_" + id, at }),
  unanswered: (_, id) => ({
    type: "RecordRefundException",
    refundId: "wfr_" + id,
    exception: "provider-outcome-unknown",
    at,
  }),
  pending: (_, id) => heard(id, "pending"),
  succeeded: (_, id) => heard(id, "succeeded"),
  unsuccessful: (_, id) => heard(id, "failed"),
  bounced: (_, id) => heard(id, "failed", "evt_bounced_" + id),
  belated: (_, id) => heard(id, "succeeded", "evt_belated_" + id),
  committed: (_, id) => ({ type: "SettleRefundAuthority", refundId: "wfr_" + id, outcome: "committed", at }),
  released: (_, id) => ({ type: "SettleRefundAuthority", refundId: "wfr_" + id, outcome: "released", at }),
  dispute_lost: (of) => ({
    type: "RecordDispute",
    disputeId: "dp_" + of,
    lifecycle: "lost",
    amount: "26.03",
    feeAmount: "15.00",
    at,
  }),
} satisfies Record<string, (of: string, id: string) => WalletFundingCommand>;
type Step = keyof typeof steps;
const sent: readonly Step[] = ["claimed", "created"];
const paid: readonly Step[] = [...sent, "captured"];
const reserved: readonly Step[] = [...paid, "requested", "reserved"];
const submitting: readonly Step[] = [...reserved, "submitting"];
const pending: readonly Step[] = [...submitting, "pending"];

/** What Settlement does before Payments records each of these steps, or after it. */
const tell = async ({ services, authority, wallets }: Side, of: string, id: string, then: readonly Step[]) => {
  const reservation = { ...identity(of, id), reservationId: `prr_wfp_${of}_wfr_${id}` };
  const processorRefundReference = "re_" + id;
  for (const step of then) {
    if (step === "reserved")
      expect(await authority.reserve(identity(of, id))).toEqual({ outcome: "reserved", reservation });
    if (step === "committed")
      await authority.commit({
        ...reservation,
        processorRefundReference,
        processorPaymentReference: "pi_" + of,
        factId: `payments.wallet-funding-refunded:wfp_${of}:wfr_${id}`,
      });
    if (step === "released")
      await authority.release({
        ...reservation,
        evidence: "refund-failed",
        processorRefundReference,
        processorStatus: "failed",
        evidenceId: "evt_" + id,
      });
    await services.walletFunding.command(funding(of), steps[step](of, id), context);
    if (step === "captured")
      await wallets.creditPrepaidFunding(
        {
          accountId: "acc_1" as never,
          fundingId: funding(of),
          requestedAmount: "25.00",
          feeAmount: "1.03",
          grossAmount: "26.03",
          currencyCode: "usd" as never,
          capturedAt: at,
        },
        context,
      );
  }
};
/** What Stripe tells the API of a payment, or of its refund, whenever it likes. */
const webhook = (id: string, kind: string, more: Record<string, unknown> = {}) =>
  ({
    eventId: "evt_hook_" + id,
    kind,
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    processorPaymentReference: "pi_" + id,
    internalPaymentId: funding(id),
    processorStatus: "unknown",
    failureCode: null,
    failureMessage: null,
    occurredAt: at,
    ...more,
  }) as unknown as PaymentProcessorWebhookEvent;

const config = configuration();
it.skipIf(!config)(
  "settles wallet fundings and their refunds natively with the incumbent's facts, requests to Stripe and handback",
  async () => {
    if (!config) throw new Error("missing wallet funding reconciliation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href, holder: config.url.href });
    const stripe = await startStripe();
    vi.stubEnv(setting, "true");
    try {
      const { native, control, wallets, inc, otherControl, otherWallets, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const ours = side(native, control, wallets, stripe.base);
      const theirs = side(inc, otherControl, otherWallets, stripe.base);
      const sides = [ours, theirs] as const;

      let made = 0;
      /**
       * A funding quoted so many hours ago, and what happened to it and to its refund of the same name since. Whether its
       * money came back is not asked until `ask` says so.
       */
      const funds = async (id: string, hours: number, then: readonly Step[] = [], isBank = false) => {
        made += 1;
        const category = isBank ? "bank-account" : "card";
        const quote = {
          fundingId: funding(id),
          accountId: "acc_1" as const,
          requestedAmount: "25.00",
          feeAmount: "1.03",
          grossAmount: "26.03",
          currencyCode: "usd" as const,
          quoteFingerprint: "fp_1",
          quotedAt: new Date(Date.now() - hours * 3_600_000).toISOString(),
          savedInstrumentId: null,
          ...(isBank ? { paymentMethodCategory: "bank-account" as const } : {}),
        };
        for (const side of sides) {
          await side.db.query(
            "INSERT INTO payments_wallet_funding_creation_reservations (funding_id,account_id,requested_amount,created_at,returned_money_check_at,payment_method_category) VALUES ($1,'acc_1',25,$2::timestamptz+$3*interval '1 second','2099-01-01',$4)",
            [funding(id), at, made, category],
          );
          await side.services.walletFunding.command(funding(id), { type: "Quote", quote }, context);
          await tell(side, id, id, then);
        }
      };
      const reached = new Map<Side, string>();
      /** Brings both copies of the fundings' pages up to date, as their projection would. */
      const project = async () => {
        for (const side of sides) {
          const { handlers } = side.services.walletFunding.projectors[0]!;
          const fresh = await all(
            side.db,
            "SELECT global_position::text AS position,stream_id,stream_version,event_type,payload FROM event_store_events WHERE global_position>$1::bigint ORDER BY global_position",
            [reached.get(side) ?? "0"],
          );
          for (const { position, stream_id, stream_version, event_type, payload } of fresh) {
            const event = {
              type: event_type,
              streamId: stream_id,
              streamVersion: Number(stream_version),
              data: payload,
            };
            await handlers[String(event_type)]?.(event as never);
            reached.set(side, String(position));
          }
        }
      };
      /** Takes every funding out of the job's sight, so that the next ones are on their own. */
      const forget = async () => {
        for (const { db } of sides) await db.query("DELETE FROM payments_wallet_funding_creation_reservations");
      };

      async function parity() {
        for (const [ran, counterpart] of [
          [native, inc],
          [wallets, otherWallets],
        ] as const) {
          const kept = await facts(ran);
          expect(kept).toEqual(await facts(counterpart));
          for (const fact of kept) expect(fact).toMatchObject({ minted: true, one_time: true, recent: true });
          expect(await heads(ran)).toEqual(await heads(counterpart));
          expect(await counts(ran)).toEqual(await counts(counterpart));
        }
        expect(await reservations(native)).toEqual(await reservations(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      /** What was recorded of the fundings since the last look, but for what the fixture recorded itself. */
      const known = new Set<string>();
      const recorded = async (db: PgQueryable, name: (fact: Record<string, unknown>) => string) => {
        const found = await all(
          db,
          "SELECT event_id AS id,stream_id,event_type,payload FROM event_store_events WHERE tenant_id<>'tnt_test' ORDER BY global_position",
        );
        const fresh = found.filter(({ id }) => !known.has(String(id)));
        for (const { id } of fresh) known.add(String(id));
        return fresh.map(name);
      };
      const news = async () => {
        const ofFundings = await recorded(native, ({ stream_id, event_type, payload }) => {
          const what = String(event_type).replace("payments.wallet-funding-", "");
          const { status } = payload as { status?: string };
          const said = what === "refund-operation-recorded" ? "refund:" + status : what;
          return String(stream_id).replace("payments.wallet-funding-wfp_", "") + "+" + said;
        });
        const ofWallets = await recorded(wallets, ({ event_type, payload }) => {
          const { refundId } = payload as { refundId?: string };
          return "wallet+" + String(event_type).replace("settlement.wallet.", "") + ":" + String(refundId).slice(4);
        });
        return [...ofFundings, ...ofWallets].join(" ");
      };
      /** What the fixture itself had Settlement do is no news of a pass. */
      const settled = () => recorded(wallets, String);
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      const comeDue = async (due: readonly PgQueryable[] = [control, otherControl]) => {
        for (const c of due) await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      type Asked = ReturnType<typeof stripe.asked>;
      const wire = (asked: Asked) => asked.map(({ wire }) => wire);
      const said = (asked: Asked) => asked.map(({ about }) => about).join(", ");

      await withProbe(config, passwords, stripe.base, async (start) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(stripe.asked()).toEqual([]);
        const probe = (input?: Parameters<Start>[0]) => start(input).receipt;
        /** Whose pass Stripe is answering. */
        let running: Side = ours;
        /** The native job and the incumbent's over the same fundings. Both ask Stripe the same things. */
        const both = async (tag: string) => {
          await project();
          await settled();
          running = ours;
          const ran = await probe();
          const asked = stripe.asked();
          running = theirs;
          const counted = await incumbent(theirs);
          expect(wire(stripe.asked()), tag).toEqual(wire(asked));
          note(tag, ran, counted.said, said(asked), await news());
          if (ran.startsWith("ran ")) {
            expect(leaves(ran), tag).toEqual(counted.open);
            expect(amounts(ran), tag).toEqual([counted.person, counted.refused]);
          }
          await parity();
        };
        const again = async (tag: string) => {
          await comeDue();
          await both(tag);
        };
        /** The native job on its own. */
        const alone = async (tag: string) => {
          await project();
          await settled();
          await comeDue([control]);
          running = ours;
          const ran = await probe();
          note(tag, ran, said(stripe.asked()), await news());
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-empty");
        await both("a-again");
        note("a-shorter", await probe({ interval: 60_000 }));
        await parity();
        console.info("a: schedule");

        // Payments that Stripe says have settled, failed, been cancelled or are still under way, those it does
        // not know, and those it does not answer for.
        for (const id of ["paid", "held", "declined", "ended", "waits", "odd"]) await funds(id, 1, sent);
        for (const id of ["gone", "down", "cut", "garbled", "renamed", "session"]) await funds(id, 1, sent);
        for (const id of ["lost", "unfound", "unsearched"]) await funds(id, 1, ["just_claimed"]);
        // Its creation was asked for long ago, and Stripe never had it.
        await funds("uncreated", 1, ["claimed"]);
        // Its money went back before anybody counted it.
        await funds("back", 1, sent);
        // Nobody paid these in a day.
        await funds("late", 25, sent);
        await funds("late_declined", 25, sent);
        await funds("late_lost", 25, ["claimed"]);
        for (const id of ["late_paid", "late_refused", "late_cut", "late_still", "late_held"])
          await funds(id, 25, sent);
        // Nobody submitted these.
        await funds("unsent", 25);
        await funds("fresh", 1);
        // These are over, but for the amount they still hold.
        await funds("expired", 25, ["expired"]);
        await funds("over", 1, [...sent, "cancelled"]);
        await funds("failed", 1, [...sent, "failed"]);
        // Nobody wrote this one's page yet, and nobody quoted the last.
        await funds("behind", 1, paid);
        await project();
        for (const { db } of sides) {
          await db.query("DELETE FROM payments_wallet_funding_pages WHERE funding_id='wfp_behind'");
          await db.query(
            "INSERT INTO payments_wallet_funding_creation_reservations (funding_id,account_id,requested_amount,created_at) VALUES ('wfp_missing','acc_1',25,$1::timestamptz+interval '1 hour')",
            [at],
          );
        }
        stripe.says({
          "GET pi_paid": [stands("paid", "succeeded")],
          "GET pi_held": [stands("held", "requires_capture")],
          "GET pi_declined": [stands("declined", "requires_payment_method", declined)],
          "GET pi_ended": [stands("ended", "canceled")],
          "GET pi_waits": [stands("waits", "processing")],
          "GET pi_odd": [stands("odd", "paused")],
          "GET pi_gone": [refusal(404)],
          "GET pi_down": [refusal(500)],
          "GET pi_cut": [{ hangsUp: true }],
          "GET pi_garbled": [{ body: "<html>" }],
          "GET pi_renamed": [stands("renamed", "succeeded", { id: "pi_other" })],
          "GET pi_session": [stands("session", "succeeded", { object: "checkout.session" })],
          "FIND wfp_lost": [found(intent("lost", "succeeded"))],
          "FIND wfp_unfound": [found()],
          "FIND wfp_unsearched": [refusal(500)],
          "FIND wfp_uncreated": [found()],
          "GET pi_back": [stands("back", "succeeded")],
          "GET ch_back": [{ body: { id: "ch_back", refunded: true, amount_refunded: 2603 } }],
          "GET pi_late": [stands("late", "requires_payment_method")],
          "POST pi_late/cancel": [stands("late", "canceled")],
          "GET pi_late_declined": [stands("late_declined", "requires_payment_method", declined)],
          "POST pi_late_declined/cancel": [stands("late_declined", "canceled")],
          "FIND wfp_late_lost": [found(intent("late_lost", "requires_confirmation"))],
          "POST pi_late_lost/cancel": [stands("late_lost", "canceled")],
          "GET pi_late_paid": [stands("late_paid", "requires_action")],
          "POST pi_late_paid/cancel": [stands("late_paid", "succeeded")],
          "GET pi_late_refused": [stands("late_refused", "processing")],
          "POST pi_late_refused/cancel": [refusal(400)],
          "GET pi_late_cut": [stands("late_cut", "requires_action")],
          "POST pi_late_cut/cancel": [{ hangsUp: true }],
          "GET pi_late_still": [stands("late_still", "requires_action")],
          "POST pi_late_still/cancel": [stands("late_still", "processing")],
          "GET pi_late_held": [stands("late_held", "requires_capture")],
          "GET pi_failed": [stands("failed", "requires_payment_method")],
        });
        await both("b-not-yet");
        await again("b-first");
        for (const { db } of sides)
          await db.query(
            "DELETE FROM payments_wallet_funding_creation_reservations WHERE funding_id IN ('wfp_missing','wfp_behind','wfp_fresh','wfp_back')",
          );
        // What Stripe refused or never answered is asked after before anything else is done about it.
        stripe.says({
          "GET pi_held": [stands("held", "requires_capture")],
          "GET pi_declined": [stands("declined", "succeeded")],
          "GET pi_waits": [stands("waits", "canceled")],
          ...Object.fromEntries(
            ["odd", "gone", "down", "cut", "garbled", "renamed", "session", "late_refused"].map((id) => [
              "GET pi_" + id,
              [stands(id, "succeeded")],
            ]),
          ),
          "FIND wfp_unfound": [found(intent("unfound", "succeeded"))],
          "FIND wfp_unsearched": [found(intent("unsearched", "canceled"))],
          "GET pi_late_cut": [stands("late_cut", "canceled")],
          "GET pi_late_still": [stands("late_still", "requires_action")],
          "POST pi_late_still/cancel": [stands("late_still", "canceled")],
          "GET pi_late_held": [stands("late_held", "canceled")],
          "GET pi_failed": [stands("failed", "canceled")],
        });
        await again("b-second");
        stripe.says({ "GET pi_held": [stands("held", "succeeded")] });
        await again("b-third");
        await again("b-none");
        await forget();
        console.info("b: payments");

        // Refunds, by how far each got and what Stripe answers. One is asked for at most once, ever.
        await funds("intent", 1, [...paid, "requested"]);
        await funds("unbacked", 1, [...sent, "captured_alone", "requested"]);
        for (const id of ["yes", "slow", "no", "off", "unsaid", "hung", "error", "nameless"])
          await funds(id, 1, reserved);
        await funds("forged", 1, [...paid, "requested", "forged"]);
        // Stripe refuses to make these. Only its whole list then says that one was not made.
        for (const id of ["rejected", "rejected_other", "rejected_unread", "rejected_there", "rejected_card"])
          await funds(id, 1, reserved);
        await funds("asked", 1, submitting);
        await funds("twice", 1, [...submitting, "unanswered"]);
        for (const id of ["waiting", "still", "foreign", "less", "lookup"]) await funds(id, 1, pending);
        await funds("won", 1, [...submitting, "succeeded"]);
        await funds("lost_refund", 1, [...submitting, "unsuccessful"]);
        // Paid and then failed after all, and failed and then paid after all.
        await funds("bounced", 1, [...submitting, "succeeded", "committed", "bounced"]);
        await funds("bounced_early", 1, [...submitting, "succeeded", "bounced"]);
        await funds("belated", 1, [...submitting, "unsuccessful", "released", "belated"]);
        await funds("belated_no", 1, [...submitting, "unsuccessful", "belated"]);
        await funds("belated_held", 1, [...submitting, "unsuccessful", "belated"]);
        await funds("many", 1, paid);
        for (const side of sides) {
          await tell(side, "many", "many_e", ["requested", "reserved", "submitting", "succeeded", "committed"]);
          await tell(side, "many", "many_d", ["requested", "refused"]);
          await tell(side, "many", "many_c", ["requested"]);
          await tell(side, "many", "many_b", ["requested", "reserved", "submitting", "pending"]);
          await tell(side, "many", "many_a", ["requested", "reserved"]);
        }
        const others = [refund("other_1", "succeeded", {}, "asked"), refund("other_2", "succeeded", {}, "asked")];
        const elsewhere = { payment_id: "wfp_yes", refund_id: "wfr_foreign", purpose: "wallet-funding" };
        const byHand = (status: string) => refund("by_hand", status, { metadata: {} }, "rejected_other");
        stripe.says({
          "REFUND wfr_intent": [refunded("intent", "succeeded")],
          "REFUND wfr_forged": [refunded("forged", "succeeded")],
          "REFUND wfr_rejected": [unmade],
          "LIST pi_rejected": [listed([])],
          "REFUND wfr_rejected_other": [unmade],
          "LIST pi_rejected_other": [listed([byHand("succeeded")])],
          "REFUND wfr_rejected_unread": [unmade],
          "LIST pi_rejected_unread": [refusal(500)],
          "REFUND wfr_rejected_there": [unmade],
          "LIST pi_rejected_there": [listed([refund("rejected_there", "succeeded")])],
          "REFUND wfr_rejected_card": [refusal(402, { type: "card_error", code: "card_declined" })],
          "GET re_belated": [refusal(500)],
          "GET re_belated_no": [refunded("belated_no", "failed")],
          "GET re_belated_held": [refunded("belated_held", "succeeded")],
          "REFUND wfr_many_c": [refunded("many_c", "succeeded", {}, "many")],
          "REFUND wfr_yes": [refunded("yes", "succeeded")],
          "REFUND wfr_slow": [refunded("slow", "pending")],
          "REFUND wfr_no": [refunded("no", "failed")],
          "REFUND wfr_off": [refunded("off", "canceled")],
          "REFUND wfr_unsaid": [refunded("unsaid", null)],
          "REFUND wfr_hung": [{ hangsUp: true }],
          "REFUND wfr_error": [refusal(500)],
          "REFUND wfr_nameless": [refunded("nameless", "succeeded", { id: "" })],
          "LIST pi_asked": [listed(others, true)],
          "LIST pi_asked after re_other_2": [listed([refund("asked", "succeeded")])],
          "LIST pi_twice": [listed([refund("twice", "succeeded"), refund("twice", "failed", { id: "re_again" })])],
          "GET re_waiting": [refunded("waiting", "succeeded")],
          "GET re_still": [refunded("still", "pending")],
          "GET re_foreign": [refunded("foreign", "succeeded", { metadata: elsewhere })],
          "GET re_less": [refunded("less", "succeeded", { amount: 499 })],
          "GET re_lookup": [refusal(500)],
          "GET re_many_b": [refunded("many_b", "requires_action", {}, "many")],
          "REFUND wfr_many_a": [refunded("many_a", "succeeded", {}, "many")],
        });
        await again("c-first");
        const posted = { ...refund("hung", "succeeded") };
        stripe.says({
          "GET re_slow": [refunded("slow", "succeeded")],
          "GET re_unsaid": [
            refunded("unsaid", "failed", {
              failure_reason: "expired_or_canceled_card",
              failure_balance_transaction: "txn_1",
            }),
          ],
          "LIST pi_hung": [listed([posted])],
          "LIST pi_error": [listed([])],
          "LIST pi_nameless": [listed([refund("nameless", "pending")])],
          "LIST pi_twice": [listed([refund("twice", "succeeded")])],
          "GET re_still": [refunded("still", "canceled")],
          "GET re_foreign": [refunded("foreign", "succeeded")],
          "GET re_less": [refunded("less", "succeeded", { amount: 499 })],
          "GET re_lookup": [refunded("lookup", "succeeded")],
          "GET re_many_b": [refunded("many_b", "succeeded", {}, "many")],
          "LIST pi_rejected_other": [listed([byHand("failed")])],
          "LIST pi_rejected_unread": [listed([])],
          "LIST pi_rejected_card": [listed([])],
          "GET re_belated": [refunded("belated", "succeeded")],
        });
        await again("c-second");
        await again("c-third");
        await forget();
        console.info("c: refunds");

        // What the API hears from Stripe while the job asks is recorded once, whoever comes first.
        const hears = (id: string, kind: string, more?: Record<string, unknown>) => () =>
          running.services.walletFunding.processWebhook(webhook(id, kind, more), context);
        await funds("hook_paid", 1, sent);
        await funds("hook_same", 1, sent);
        await funds("hook_lost", 1, ["claimed"]);
        await funds("hook_ended", 25, sent);
        await funds("hook_refund", 1, reserved);
        stripe.says({
          "GET pi_hook_paid": [{ ...stands("hook_paid", "processing"), first: hears("hook_paid", "payment-captured") }],
          "GET pi_hook_same": [{ ...stands("hook_same", "succeeded"), first: hears("hook_same", "payment-captured") }],
          "FIND wfp_hook_lost": [
            { ...found(intent("hook_lost", "succeeded")), first: hears("hook_lost", "payment-captured") },
          ],
          "GET pi_hook_ended": [stands("hook_ended", "requires_action")],
          "POST pi_hook_ended/cancel": [
            { ...stands("hook_ended", "canceled"), first: hears("hook_ended", "payment-cancelled") },
          ],
          "REFUND wfr_hook_refund": [
            {
              ...refunded("hook_refund", "pending"),
              first: hears("hook_refund", "payment-refunded", {
                refundId: "wfr_hook_refund",
                processorRefundReference: "re_hook_refund",
                amount: "5.00",
                currencyCode: "usd",
                processorStatus: "succeeded",
              }),
            },
          ],
        });
        await again("d-webhooks");
        await forget();
        // A payment that was due to be cancelled, and is collected while the job asks how it stands, is left alone.
        await funds("hook_meanwhile", 25, sent);
        const collected = hears("hook_meanwhile", "payment-captured");
        stripe.says({
          "GET pi_hook_meanwhile": [{ ...stands("hook_meanwhile", "requires_action"), first: collected }],
        });
        await alone("d-paid-meanwhile");
        running = theirs;
        await collected();
        await forget();
        await parity();
        console.info("d: webhooks meanwhile");

        // A worker that dies while Stripe cancels a payment leaves nothing behind, and the next one asks.
        const lapse = () =>
          control
            .query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'")
            .then(() => comeDue());
        /** A native pass that dies while Stripe answers it, before anybody hears the answer. */
        const dies = async (tag: string, about: string, before: Script = {}) => {
          await project();
          await settled();
          await comeDue([control]);
          const started = { kill: () => {} };
          stripe.says({ ...before, [about]: [{ hangsUp: true, first: async () => started.kill() }] });
          const dying = start();
          started.kill = dying.kill;
          note(tag, await dying.receipt, said(stripe.asked()), await news());
          await lapse();
        };
        await funds("killed", 25, sent);
        await dies("e-killed-cancelling", "POST pi_killed/cancel", {
          "GET pi_killed": [stands("killed", "requires_action")],
        });
        stripe.says({ "GET pi_killed": [stands("killed", "canceled")] });
        await again("e-cancelled");
        await forget();
        // One that dies while Stripe makes a refund has said so, and nobody asks for that refund again.
        await funds("killed_refund", 1, reserved);
        await dies("e-killed-refunding", "REFUND wfr_killed_refund");
        // The incumbent's copy, as the same death leaves it.
        await theirs.services.walletFunding.command(
          funding("killed_refund"),
          { type: "ClaimRefundSubmission", refundId: "wfr_killed_refund", at: new Date().toISOString() },
          system,
        );
        expect(await facts(native)).toEqual(await facts(inc));
        stripe.says({ "LIST pi_killed_refund": [listed([])] });
        await again("e-refund-not-found");
        stripe.says({ "LIST pi_killed_refund": [listed([refund("killed_refund", "succeeded")])] });
        await again("e-refund-found");
        await forget();
        console.info("e: killed");

        // What Stripe did is recorded even by a worker that lost its lease meanwhile, which does nothing more.
        const loses = async () => {
          await control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          await wait(2500);
        };
        await funds("stolen", 25, sent);
        await funds("stolen_next", 1, sent);
        const cancelsStolen = (first?: () => Promise<unknown>): Script => ({
          "GET pi_stolen": [stands("stolen", "requires_action")],
          "POST pi_stolen/cancel": [{ ...stands("stolen", "canceled"), ...(first ? { first } : {}) }],
          "GET pi_stolen_next": [stands("stolen_next", "succeeded")],
        });
        stripe.says(cancelsStolen(loses));
        await alone("f-lease-lost");
        await control.query("DELETE FROM platform_control_leases");
        await alone("f-next");
        stripe.says(cancelsStolen());
        await comeDue([otherControl]);
        await incumbent(theirs);
        stripe.asked();
        const kept = async (db: PgQueryable) =>
          all(
            db,
            "SELECT funding_id AS id,released FROM payments_wallet_funding_creation_reservations ORDER BY funding_id",
          );
        expect(await kept(native)).toEqual([
          { id: "wfp_stolen", released: true },
          { id: "wfp_stolen_next", released: false },
        ]);
        expect(await kept(inc)).toEqual(await kept(native));
        await forget();
        await parity();
        console.info("f: lease lost");

        // Two workers at once: the second one waits, or finds the refund the first one is asking for already
        // claimed and looks for it. Either way Stripe is asked for it once.
        await funds("busy", 1, sent);
        await project();
        await comeDue([control]);
        const second = { receipt: "" };
        const meanwhile = (before: () => Promise<unknown>) => async () => {
          if (running !== ours) return;
          await before();
          second.receipt = await probe({ owner: "wallet-second" });
          // Long enough for the first one to notice that it lost its lease, if it did.
          await wait(2500);
        };
        stripe.says({ "GET pi_busy": [{ ...stands("busy", "succeeded"), first: meanwhile(async () => {}) }] });
        await alone("g-first");
        note("g-second-waits", second.receipt);
        await funds("taken", 1, reserved);
        await project();
        stripe.says({
          "REFUND wfr_taken": [{ ...refunded("taken", "succeeded"), first: meanwhile(lapse) }],
          "LIST pi_taken": [listed([])],
        });
        await alone("g-lost-meanwhile");
        note("g-second-takes-over", second.receipt);
        await alone("g-next");
        stripe.says({
          "GET pi_busy": [stands("busy", "succeeded")],
          "REFUND wfr_taken": [refunded("taken", "succeeded")],
        });
        await comeDue([otherControl]);
        await incumbent(theirs);
        stripe.asked();
        await forget();
        await parity();
        console.info("g: two workers");

        // Money of another currency or amount is not counted, and neither is a cancellation that names other money.
        // Whose the payment says it is does not matter, nor does a cancelled one without an amount.
        await funds("other", 1, sent);
        await funds("euros", 1, sent);
        await funds("short", 1, sent);
        await funds("late_short", 25, sent);
        await funds("late_blank", 25, sent);
        await funds("ended_euros", 1, sent);
        await funds("anonymous", 1, ["claimed"]);
        stripe.says({
          "GET pi_other": [stands("other", "succeeded", { metadata: { payment_id: "wfp_paid" } })],
          "GET pi_euros": [stands("euros", "succeeded", { currency: "eur" })],
          "GET pi_short": [stands("short", "succeeded", { amount_received: 2602 })],
          "GET pi_late_short": [stands("late_short", "requires_action", { amount: 2602 })],
          "POST pi_late_short/cancel": [stands("late_short", "canceled", { amount: 2602 })],
          "GET pi_late_blank": [stands("late_blank", "requires_action")],
          "POST pi_late_blank/cancel": [stands("late_blank", "canceled", { amount: null })],
          "GET pi_ended_euros": [stands("ended_euros", "canceled", { currency: "eur" })],
          "FIND wfp_anonymous": [found(intent("anonymous", "succeeded", { metadata: {} }))],
        });
        await again("i-mismatched");
        stripe.says({
          "GET pi_other": [stands("other", "succeeded")],
          "GET pi_euros": [stands("euros", "succeeded")],
          "GET pi_short": [stands("short", "succeeded")],
          "GET pi_late_short": [stands("late_short", "canceled")],
          "GET pi_ended_euros": [stands("ended_euros", "canceled")],
          "FIND wfp_anonymous": [found(intent("anonymous", "succeeded"))],
        });
        await again("i-matched");
        await forget();
        console.info("i: payments of another amount");

        // A bank takes days for a debit, and one that it refused is closed. It counts until Stripe has confirmed that.
        const debits = (id: string, hours: number, then: readonly Step[] = sent) => funds(id, hours, then, true);
        const ofBank = (code: string) => ({ last_payment_error: { code, message: "2 Market St" } });
        const [broke, unpaid] = [ofBank("insufficient_funds"), "requires_payment_method"];
        for (const id of ["bank_way", "bank_paid", "bank_short"]) await debits(id, 96);
        for (const id of ["bank_idle", "bank_idle_paid", "bank_idle_euros"]) await debits(id, 25);
        for (const id of ["bank_waits", "bank_broke", "bank_gone", "bank_other", "bank_open"]) await debits(id, 1);
        for (const id of ["bank_retried", "bank_cut", "bank_won", "bank_less"]) await debits(id, 1);
        await debits("bank_again", 1, [...sent, "refused_by_bank"]);
        // Nobody asks about one that was given up: its room is free, and only Stripe's report can tell that it was paid.
        await debits("bank_back", 1, ["claimed", "never_created", "created"]);
        await debits("bank_ended", 1, [...sent, "refused_by_bank", "cancelled"]);
        await debits("bank_lost", 1, ["claimed"]);
        await debits("bank_never", 25, ["claimed"]);
        await debits("bank_unsent", 25, []);
        for (const { db } of sides)
          await db.query(
            "UPDATE payments_wallet_funding_creation_reservations SET released=true WHERE funding_id='wfp_bank_back'",
          );
        stripe.says({
          "GET pi_bank_way": [stands("bank_way", "processing")],
          "GET pi_bank_paid": [stands("bank_paid", "succeeded")],
          "GET pi_bank_short": [stands("bank_short", "succeeded", { amount_received: 2602 })],
          "GET pi_bank_idle": [stands("bank_idle", unpaid)],
          "POST pi_bank_idle/cancel": [stands("bank_idle", "canceled")],
          "GET pi_bank_idle_paid": [stands("bank_idle_paid", "requires_confirmation")],
          "POST pi_bank_idle_paid/cancel": [stands("bank_idle_paid", "processing")],
          "GET pi_bank_idle_euros": [stands("bank_idle_euros", unpaid)],
          "POST pi_bank_idle_euros/cancel": [stands("bank_idle_euros", "canceled", { currency: "eur" })],
          "GET pi_bank_waits": [stands("bank_waits", "requires_confirmation")],
          "GET pi_bank_broke": [stands("bank_broke", unpaid, broke)],
          "POST pi_bank_broke/cancel": [stands("bank_broke", "canceled", broke)],
          "GET pi_bank_gone": [stands("bank_gone", unpaid, ofBank("no_account"))],
          "POST pi_bank_gone/cancel": [stands("bank_gone", "canceled")],
          "GET pi_bank_other": [stands("bank_other", unpaid, ofBank("debit_not_authorized"))],
          "POST pi_bank_other/cancel": [refusal(400)],
          "GET pi_bank_open": [stands("bank_open", unpaid, broke)],
          "POST pi_bank_open/cancel": [stands("bank_open", unpaid, broke)],
          "GET pi_bank_retried": [stands("bank_retried", unpaid, broke)],
          "POST pi_bank_retried/cancel": [stands("bank_retried", "processing")],
          "GET pi_bank_cut": [stands("bank_cut", unpaid, broke)],
          "POST pi_bank_cut/cancel": [{ hangsUp: true }],
          "GET pi_bank_won": [stands("bank_won", unpaid, broke)],
          "POST pi_bank_won/cancel": [stands("bank_won", "succeeded")],
          "GET pi_bank_less": [stands("bank_less", unpaid, broke)],
          "POST pi_bank_less/cancel": [stands("bank_less", "canceled", { amount: 2602 })],
          "GET pi_bank_again": [stands("bank_again", "processing")],
          "FIND wfp_bank_lost": [found(intent("bank_lost", unpaid, broke))],
          "POST pi_bank_lost/cancel": [stands("bank_lost", "canceled")],
          "FIND wfp_bank_never": [found()],
        });
        await again("p-debits");
        // What is still under way or was not closed is asked about again, however long that takes.
        stripe.says({
          "GET pi_bank_way": [stands("bank_way", "succeeded")],
          "GET pi_bank_short": [stands("bank_short", "succeeded")],
          "GET pi_bank_idle_paid": [stands("bank_idle_paid", unpaid, broke)],
          "POST pi_bank_idle_paid/cancel": [stands("bank_idle_paid", "canceled")],
          "GET pi_bank_idle_euros": [stands("bank_idle_euros", "canceled")],
          "GET pi_bank_waits": [stands("bank_waits", "processing")],
          "GET pi_bank_other": [stands("bank_other", "canceled")],
          "GET pi_bank_open": [stands("bank_open", "processing")],
          "GET pi_bank_retried": [stands("bank_retried", unpaid, ofBank("account_closed"))],
          "POST pi_bank_retried/cancel": [stands("bank_retried", "canceled")],
          "GET pi_bank_cut": [stands("bank_cut", unpaid, broke)],
          "POST pi_bank_cut/cancel": [stands("bank_cut", "canceled")],
          "GET pi_bank_less": [stands("bank_less", "canceled")],
          "GET pi_bank_again": [stands("bank_again", "succeeded")],
        });
        await again("p-later");
        await forget();
        console.info("p: debits");

        // A fact neither can read, and the table neither can do without.
        await funds("strange", 1, sent);
        await funds("after", 1, sent);
        for (const { db } of sides)
          await createPostgresEventStore({ pool: db }).appendToStream({
            streamId: "payments.wallet-funding-wfp_strange",
            expectedVersion: "any",
            context,
            events: [{ eventType: "payments.wallet-funding-lost", payload: {} }],
          });
        stripe.says({ "GET pi_after": [stands("after", "processing")] });
        await again("j-strange");
        const table = "payments_wallet_funding_creation_reservations";
        for (const { db } of sides) await db.query(`ALTER TABLE ${table} RENAME TO gone`);
        await comeDue();
        note("j-no-reservations", await probe(), (await incumbent(theirs)).said, stripe.asked().length);
        for (const { db } of sides) await db.query(`ALTER TABLE gone RENAME TO ${table}`);
        // Somebody else is recording a fact of the first one all the while.
        await forget();
        await funds("locked", 1, sent);
        await funds("unlocked", 1, sent);
        stripe.says({
          "GET pi_locked": [stands("locked", "processing")],
          "GET pi_unlocked": [stands("unlocked", "processing")],
        });
        await withPgTransaction(pools.holder, async (db) => {
          await db.query(
            "SELECT FROM wallet_reconciliation_native.event_store_streams WHERE stream_id='payments.wallet-funding-wfp_locked' FOR UPDATE",
          );
          await alone("j-locked");
        });
        await comeDue([otherControl]);
        await incumbent(theirs);
        stripe.asked();
        stripe.says({
          "GET pi_locked": [stands("locked", "succeeded")],
          "GET pi_unlocked": [stands("unlocked", "succeeded")],
        });
        await again("j-unlocked");
        await forget();
        console.info("j: refused reads");

        // Stripe takes longer than the native job waits. It stops while there is time to record an answer, and
        // those it did not come to go first the next time.
        const slow = ["slow_1", "slow_2", "slow_3", "slow_4"];
        for (const id of slow) await funds(id, 1, sent);
        const succeed = (reply: Partial<Reply> = {}) =>
          Object.fromEntries(slow.map((id) => ["GET pi_" + id, [{ ...stands(id, "succeeded"), ...reply }]]));
        stripe.says(succeed({ first: () => wait(12_000) }));
        await alone("k-slow");
        stripe.says(succeed());
        await alone("k-next");
        await comeDue([otherControl]);
        await incumbent(theirs);
        stripe.asked();
        await forget();
        await parity();
        console.info("k: slow answers");

        // Both workers know the job during a handover, and one runs each interval.
        await funds("first", 1, sent);
        stripe.says({ "GET pi_first": [stands("first", "succeeded")] });
        await alone("l-native");
        note("l-incumbent-waits", (await incumbent(ours)).said);
        await comeDue([otherControl]);
        await incumbent(theirs);
        stripe.asked();
        await parity();
        await funds("second", 1, sent);
        await project();
        stripe.says({ "GET pi_second": [stands("second", "succeeded")] });
        await comeDue();
        note("l-incumbent", (await incumbent(ours)).said, await news());
        note("l-native-waits", await probe());
        stripe.asked();
        await incumbent(theirs);
        stripe.asked();
        await parity();
        await forget();
        console.info("l: handover and handback");

        // Settlement no longer holds added funds: no payment may be taken for them, and nothing is settled.
        await funds("off_open", 1, sent);
        await funds("off_unsent", 1);
        await funds("off_intent", 1, [...paid, "requested"]);
        await funds("off_reserved", 1, reserved);
        await funds("off_won", 1, [...submitting, "succeeded"]);
        await funds("off_lost", 1, [...submitting, "unsuccessful"]);
        await funds("off_bounced", 1, [...submitting, "succeeded", "committed", "bounced"]);
        vi.stubEnv(setting, "false");
        stripe.says({
          "GET pi_off_open": [stands("off_open", "requires_action")],
          "POST pi_off_open/cancel": [stands("off_open", "canceled")],
          "REFUND wfr_off_reserved": [refunded("off_reserved", "succeeded")],
        });
        await again("m-off");
        vi.stubEnv(setting, "true");
        await again("m-on-again");
        await forget();
        console.info("m: no added funds");

        // Stripe is asked again about money that was added: whether it was disputed, and whether a refund that was paid
        // out came back.
        const held = "payments_wallet_funding_creation_reservations";
        /** Has each of these asked about in the next pass, in this order. */
        const ask = async (...ids: string[]) => {
          for (const { db } of sides)
            await db.query(
              `UPDATE ${held} r SET returned_money_check_at='2026-06-01'::timestamptz+i.turn*interval '1 minute'
                FROM unnest($1::text[]) WITH ORDINALITY i(id,turn) WHERE r.funding_id=i.id`,
              [ids.map(funding)],
            );
        };
        const settledRefund: readonly Step[] = [...submitting, "succeeded", "committed"];
        const disputes = (...ofIt: unknown[]): Reply => ({ body: { object: "list", has_more: false, data: ofIt } });
        const undisputed = ["quiet", "listed", "came_back", "called_off"];
        for (const id of ["quiet", "opened", "won_it", "lost_it", "prevented", "two"]) await funds(id, 1, paid);
        await funds("changed_end", 1, [...paid, "dispute_lost"]);
        for (const id of ["listed", "came_back", "called_off"]) await funds(id, 1, settledRefund);
        await funds("not_due", 1, paid);
        await ask("quiet", "opened", "won_it", "lost_it", "prevented", "two", "changed_end", ...undisputed.slice(1));
        stripe.says({
          ...Object.fromEntries(undisputed.map((id) => ["DISPUTES pi_" + id, [disputes()]])),
          "DISPUTES pi_opened": [disputes(dispute("opened", "needs_response"))],
          "DISPUTES pi_won_it": [disputes(dispute("won_it", "won"))],
          "DISPUTES pi_lost_it": [disputes(dispute("lost_it", "lost"))],
          "DISPUTES pi_prevented": [disputes(dispute("prevented", "prevented"))],
          "DISPUTES pi_two": [
            disputes(dispute("two", "under_review"), dispute("two", "warning_closed", { id: "dp_two_more" })),
          ],
          "DISPUTES pi_changed_end": [disputes(dispute("changed_end", "won"))],
          "LIST pi_listed": [listed([refund("listed", "succeeded")])],
          "LIST pi_came_back": [listed([refund("came_back", "failed")])],
          "GET re_came_back": [
            refunded("came_back", "failed", {
              failure_reason: "lost_or_stolen_card",
              failure_balance_transaction: "txn_9",
            }),
          ],
          "LIST pi_called_off": [listed([])],
          "GET re_called_off": [refunded("called_off", "canceled")],
        });
        await again("o-returned");
        // The next day everything is as it is on record.
        await ask("opened", "lost_it", "came_back");
        await again("o-known");
        await forget();
        await parity();

        // What cannot be acted on is asked about again in an hour, and what is clear in it is recorded all the same.
        for (const id of ["unclear", "never_asked"]) await funds(id, 1, paid);
        for (const id of ["other_amount", "untold"]) await funds(id, 1, settledRefund);
        await ask("unclear", "other_amount", "untold", "never_asked");
        const unclear = {
          "DISPUTES pi_unclear": [
            disputes(
              dispute("unclear", "settled"),
              dispute("unclear", "lost", { id: "dp_euros", currency: "eur" }),
              dispute("unclear", "lost", { id: "dp_clear" }),
            ),
          ],
          "DISPUTES pi_other_amount": [disputes()],
          "LIST pi_other_amount": [listed([refund("other_amount", "succeeded", { amount: 499 })])],
          "GET re_other_amount": [refunded("other_amount", "succeeded", { amount: 499 })],
          "DISPUTES pi_untold": [disputes()],
          "LIST pi_untold": [listed([refund("untold", "reversed")])],
          "GET re_untold": [refunded("untold", "reversed")],
          "DISPUTES pi_never_asked": [disputes()],
        };
        stripe.says(unclear);
        await again("o-unclear");
        await again("o-left-over");
        await ask("unclear", "other_amount", "untold");
        await again("o-unclear-again");
        await forget();

        // Nor is anything known while Stripe does not answer, answers for another payment or does not say all of it.
        for (const id of ["silent", "half", "elsewhere"]) await funds(id, 1, paid);
        await ask("silent", "half", "elsewhere");
        stripe.says({
          "DISPUTES pi_silent": [{ hangsUp: true }],
          "DISPUTES pi_half": [{ body: { object: "list", has_more: true, data: [dispute("half", "lost")] } }],
          "DISPUTES pi_elsewhere": [disputes(dispute("silent", "lost"))],
        });
        await again("o-silent");
        // After six hours it waits for a person, and it is asked about however long ago anything was recorded of it.
        for (const { db } of sides) {
          await db.query(`UPDATE ${held} SET returned_money_unanswered_since=now()-interval '6 hours'`);
          await db.query("UPDATE payments_wallet_funding_pages SET updated_at=now()-interval '541 days'");
        }
        await ask("silent", "half", "elsewhere");
        await again("o-silent-for-hours");
        await ask("silent", "half", "elsewhere");
        stripe.says({
          "DISPUTES pi_silent": [refusal(500)],
          "DISPUTES pi_half": [disputes()],
          "DISPUTES pi_elsewhere": [disputes()],
        });
        await again("o-answered");
        await ask("silent", "half", "elsewhere");
        await again("o-too-old");
        await forget();

        // Another pass may have asked about it meanwhile. When it is asked about next is then as that one said.
        await funds("meanwhile", 1, paid);
        await ask("meanwhile");
        const later = () => running.db.query(`UPDATE ${held} SET returned_money_check_at=now()+interval '1 day'`);
        stripe.says({ "DISPUTES pi_meanwhile": [{ hangsUp: true, first: later }] });
        await again("o-meanwhile");
        await forget();
        await parity();
        console.info("o: money that came back");

        // A host that names no database for Settlement settles nothing there.
        await funds("unbound", 1, [...submitting, "succeeded"]);
        await project();
        await comeDue([control]);
        await settled();
        note("n-unbound", await start({ settlement: false }).receipt, said(stripe.asked()), await news());
        await comeDue([control]);
        note("n-bound", await probe(), said(stripe.asked()), await news());
        console.info("n: no Settlement");
      });
      // Every request of both named the account and the same version of the API, and said nothing else.
      expect([...stripe.headers]).toEqual([expect.stringMatching(/ \d{4}-\d{2}-\d{2}\.[a-z]+$/u)]);
      expect([...stripe.headers][0]).toContain(
        `Basic ${Buffer.from(key + ":").toString("base64")} application/x-www-form-urlencoded `,
      );
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllEnvs();
      await stripe.close();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native job read as unsettled, left nothing open of and recorded something of, why each other one is still
// open, and its two counts for the operator; what the incumbent counted, with each funding it needs attention for; what
// each asked Stripe; and the facts recorded of the fundings and then in the wallet.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 operatorAttentionAmount:0.00 refusedCreationsAmount:0.00 | 0 0 |  | ",
  "a-again=not due | not due |  | ",
  "a-shorter=not due",
  "b-not-yet=not due | not due |  | ",
  "b-first=ran 32 20 14 gone=stripe-refused-404 down=stripe-refused-500 cut=stripe-unreachable garbled=stripe-unreadable renamed=record-refused session=funding-provider-outcome-unknown unfound=funding-provider-outcome-unknown unsearched=stripe-refused-500 back=funding-provider-money-returned late_refused=stripe-refused-400 late_cut=stripe-unreachable missing=funding-intent-missing operatorAttentionAmount:0.00 refusedCreationsAmount:0.00 | 32 12 gone:funding-reconciliation-required down:funding-reconciliation-required cut:funding-reconciliation-required garbled:funding-reconciliation-required renamed:funding-reconciliation-required session:funding-provider-outcome-unknown unfound:funding-provider-outcome-unknown unsearched:funding-reconciliation-required back:funding-provider-money-returned late_refused:funding-reconciliation-required late_cut:funding-reconciliation-required missing:funding-intent-missing | GET pi_paid, GET ch_paid, GET pi_held, GET pi_declined, GET pi_ended, GET pi_waits, GET pi_odd, GET pi_gone, GET pi_down, GET pi_cut, GET pi_garbled, GET pi_renamed, GET ch_renamed, GET pi_session, FIND wfp_lost, GET ch_lost, FIND wfp_unfound, FIND wfp_unsearched, FIND wfp_uncreated, GET pi_back, GET ch_back, GET pi_late, POST pi_late/cancel, GET pi_late_declined, POST pi_late_declined/cancel, FIND wfp_late_lost, POST pi_late_lost/cancel, GET pi_late_paid, POST pi_late_paid/cancel, GET pi_late_refused, POST pi_late_refused/cancel, GET pi_late_cut, POST pi_late_cut/cancel, GET pi_late_still, POST pi_late_still/cancel, GET pi_late_held, GET pi_failed | paid+captured held+authorized declined+failed ended+cancelled lost+created lost+captured uncreated+failed late+failed late_declined+failed late_lost+created late_lost+failed late_paid+captured late_held+authorized unsent+failed",
  "b-second=ran 17 17 16 operatorAttentionAmount:0.00 refusedCreationsAmount:0.00 | 17 0 | GET pi_held, GET pi_declined, GET ch_declined, GET pi_waits, GET pi_odd, GET ch_odd, GET pi_gone, GET ch_gone, GET pi_down, GET ch_down, GET pi_cut, GET ch_cut, GET pi_garbled, GET ch_garbled, GET pi_renamed, GET ch_renamed, GET pi_session, GET ch_session, FIND wfp_unfound, GET ch_unfound, FIND wfp_unsearched, GET pi_late_refused, GET ch_late_refused, GET pi_late_cut, GET pi_late_still, POST pi_late_still/cancel, GET pi_late_held, GET pi_failed | declined+captured waits+cancelled odd+captured gone+captured down+captured cut+captured garbled+captured renamed+captured session+captured unfound+created unfound+captured unsearched+created unsearched+cancelled late_refused+captured late_cut+cancelled late_still+failed late_held+cancelled",
  "b-third=ran 1 1 1 operatorAttentionAmount:0.00 refusedCreationsAmount:0.00 | 1 0 | GET pi_held, GET ch_held | held+captured",
  "b-none=ran 0 0 0 operatorAttentionAmount:0.00 refusedCreationsAmount:0.00 | 0 0 |  | ",
  "c-first=ran 31 13 13 unbacked=authority-refused slow=refund-pending unsaid=refund-pending hung=provider-outcome-unknown error=provider-outcome-unknown nameless=provider-outcome-unknown forged=authority-unavailable rejected_other=unknown-live-refund rejected_unread=create-rejected-proof-indeterminate rejected_card=provider-outcome-unknown twice=refund-provider-outcome-unknown still=refund-pending foreign=refund-provider-outcome-unknown less=refund-pending lookup=refund-provider-outcome-unknown belated=success-after-failure-unverified belated_held=refund-failure-contradicted many=provider-outcome-unknown operatorAttentionAmount:3.00 refusedCreationsAmount:0.00 | 31 21 unbacked:authority-refused slow:refund-pending unsaid:refund-pending hung:provider-outcome-unknown error:provider-outcome-unknown nameless:provider-outcome-unknown forged:authority-unavailable rejected_other:create-rejected-unknown-live-refund rejected_unread:create-rejected-proof-indeterminate rejected_card:provider-outcome-unknown twice:refund-provider-outcome-unknown twice:provider-outcome-unknown still:refund-pending foreign:refund-provider-outcome-unknown foreign:refund-pending less:refund-pending lookup:refund-provider-outcome-unknown lookup:refund-pending belated:refund-success-after-failure-unverified belated_held:refund-failure-contradicted many:provider-outcome-unknown | REFUND wfr_intent, REFUND wfr_yes, REFUND wfr_slow, REFUND wfr_no, REFUND wfr_off, REFUND wfr_unsaid, REFUND wfr_hung, REFUND wfr_error, REFUND wfr_nameless, REFUND wfr_forged, REFUND wfr_rejected, LIST pi_rejected, REFUND wfr_rejected_other, LIST pi_rejected_other, REFUND wfr_rejected_unread, LIST pi_rejected_unread, REFUND wfr_rejected_there, LIST pi_rejected_there, REFUND wfr_rejected_card, LIST pi_asked, LIST pi_asked after re_other_2, LIST pi_twice, GET re_waiting, GET re_still, GET re_foreign, GET re_less, GET re_lookup, GET re_belated, GET re_belated_no, GET re_belated_held, REFUND wfr_many_c, GET re_many_b, REFUND wfr_many_a | intent+refund:reserved intent+refund:submitting intent+refund:success-awaiting-commit intent+refunded intent+refund:committed unbacked+refund:refused yes+refund:submitting yes+refund:success-awaiting-commit yes+refunded yes+refund:committed slow+refund:submitting slow+refund:pending no+refund:submitting no+refund:failure-awaiting-release no+refund:released off+refund:submitting off+refund:failure-awaiting-release off+refund:released unsaid+refund:submitting unsaid+refund:pending hung+refund:submitting hung+refund:unknown error+refund:submitting error+refund:unknown nameless+refund:submitting nameless+refund:unknown forged+refund:submitting forged+refund:success-awaiting-commit forged+refunded forged+refund:success-awaiting-commit rejected+refund:submitting rejected+refund:unknown rejected+refund:failure-awaiting-release rejected+refund:released rejected_other+refund:submitting rejected_other+refund:unknown rejected_other+refund:unknown rejected_unread+refund:submitting rejected_unread+refund:unknown rejected_unread+refund:unknown rejected_there+refund:submitting rejected_there+refund:unknown rejected_there+refund:success-awaiting-commit rejected_there+refunded rejected_there+refund:committed rejected_card+refund:submitting rejected_card+refund:unknown asked+refund:success-awaiting-commit asked+refunded asked+refund:committed waiting+refund:success-awaiting-commit waiting+refunded waiting+refund:committed still+refund:pending less+refund-attention-recorded won+refund:committed lost_refund+refund:released bounced+refund:credited bounced_early+refund:credited belated_no+refund:failure-awaiting-release belated_no+refund:released belated_held+refund-attention-recorded belated_held+refund:failure-awaiting-release many+refund:reserved many+refund:submitting many+refund:success-awaiting-commit many+refunded many+refund:committed many+refund:unknown many+refund:submitting many+refund:success-awaiting-commit many+refunded many+refund:committed wallet+prepaid-refund-reserved.v1:intent wallet+prepaid-refund-committed.v1:intent wallet+prepaid-refund-committed.v1:yes wallet+prepaid-refund-released.v1:no wallet+prepaid-refund-released.v1:off wallet+prepaid-refund-exception-recorded.v1:forged wallet+prepaid-refund-released.v1:rejected wallet+prepaid-refund-committed.v1:rejected_there wallet+prepaid-refund-committed.v1:asked wallet+prepaid-refund-committed.v1:waiting wallet+prepaid-refund-committed.v1:won wallet+prepaid-refund-released.v1:lost_refund wallet+prepaid-refund-failure-credited.v1:bounced wallet+prepaid-refund-committed.v1:bounced_early wallet+prepaid-refund-failure-credited.v1:bounced_early wallet+prepaid-refund-released.v1:belated_no wallet+prepaid-refund-reserved.v1:many_c wallet+prepaid-refund-committed.v1:many_c wallet+prepaid-refund-committed.v1:many_a",
  "c-second=ran 17 11 11 error=refund-provider-outcome-unknown nameless=refund-pending forged=authority-unavailable rejected_card=refund-provider-outcome-unknown less=refund-pending belated_held=refund-failure-contradicted operatorAttentionAmount:4.00 refusedCreationsAmount:4.00 | 17 8 error:refund-provider-outcome-unknown error:provider-outcome-unknown nameless:refund-pending forged:authority-unavailable rejected_card:refund-provider-outcome-unknown rejected_card:provider-outcome-unknown less:refund-pending belated_held:refund-failure-contradicted | GET re_slow, GET re_unsaid, LIST pi_hung, LIST pi_error, LIST pi_nameless, LIST pi_rejected_other, LIST pi_rejected_unread, LIST pi_rejected_card, LIST pi_twice, GET re_still, GET re_foreign, GET re_less, GET re_lookup, GET re_belated, GET re_many_b | slow+refund:success-awaiting-commit slow+refunded slow+refund:committed unsaid+refund:failure-awaiting-release unsaid+refund:released hung+refund:success-awaiting-commit hung+refunded hung+refund:committed nameless+refund:pending rejected_other+refund:failure-awaiting-release rejected_other+refund:released rejected_unread+refund:failure-awaiting-release rejected_unread+refund:released twice+refund:success-awaiting-commit twice+refunded twice+refund:committed still+refund:failure-awaiting-release still+refund:released foreign+refund:success-awaiting-commit foreign+refunded foreign+refund:committed lookup+refund:success-awaiting-commit lookup+refunded lookup+refund:committed belated+refund-attention-recorded belated+refund:released many+refund:success-awaiting-commit many+refunded many+refund:committed wallet+prepaid-refund-committed.v1:slow wallet+prepaid-refund-released.v1:unsaid wallet+prepaid-refund-committed.v1:hung wallet+prepaid-refund-released.v1:rejected_other wallet+prepaid-refund-released.v1:rejected_unread wallet+prepaid-refund-committed.v1:twice wallet+prepaid-refund-released.v1:still wallet+prepaid-refund-committed.v1:foreign wallet+prepaid-refund-committed.v1:lookup wallet+prepaid-refund-committed.v1:many_b",
  "c-third=ran 6 0 0 error=refund-provider-outcome-unknown nameless=refund-provider-outcome-unknown forged=authority-unavailable rejected_card=refund-provider-outcome-unknown less=refund-pending belated_held=refund-failure-contradicted operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 6 9 error:refund-provider-outcome-unknown error:provider-outcome-unknown nameless:refund-provider-outcome-unknown nameless:refund-pending forged:authority-unavailable rejected_card:refund-provider-outcome-unknown rejected_card:provider-outcome-unknown less:refund-pending belated_held:refund-failure-contradicted | LIST pi_error, GET re_nameless, LIST pi_rejected_card, GET re_less | ",
  "d-webhooks=ran 5 5 2 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 5 0 | GET pi_hook_paid, GET pi_hook_same, GET ch_hook_same, FIND wfp_hook_lost, GET ch_hook_lost, GET pi_hook_ended, POST pi_hook_ended/cancel, REFUND wfr_hook_refund | hook_refund+refund:submitting wallet+prepaid-refund-committed.v1:hook_refund",
  "d-paid-meanwhile=ran 1 1 0 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | GET pi_hook_meanwhile | ",
  "e-killed-cancelling=no receipt | GET pi_killed, POST pi_killed/cancel | ",
  "e-cancelled=ran 1 1 1 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 1 0 | GET pi_killed | killed+cancelled",
  "e-killed-refunding=no receipt | REFUND wfr_killed_refund | killed_refund+refund:submitting",
  "e-refund-not-found=ran 1 0 0 killed_refund=refund-provider-outcome-unknown operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 1 2 killed_refund:refund-provider-outcome-unknown killed_refund:provider-outcome-unknown | LIST pi_killed_refund | ",
  "e-refund-found=ran 1 1 1 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 1 0 | LIST pi_killed_refund | killed_refund+refund:success-awaiting-commit killed_refund+refunded killed_refund+refund:committed wallet+prepaid-refund-committed.v1:killed_refund",
  "f-lease-lost=lease lost | GET pi_stolen, POST pi_stolen/cancel | stolen+failed",
  "f-next=ran 1 1 1 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | GET pi_stolen_next, GET ch_stolen_next | stolen_next+captured",
  "g-first=ran 1 1 1 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | GET pi_busy, GET ch_busy | busy+captured",
  "g-second-waits=contended",
  "g-lost-meanwhile=lease lost | REFUND wfr_taken, LIST pi_taken | taken+refund:submitting taken+refund:success-awaiting-commit taken+refunded",
  "g-second-takes-over=ran 1 0 0 taken=refund-provider-outcome-unknown operatorAttentionAmount:3.00 refusedCreationsAmount:4.00",
  "g-next=ran 1 1 1 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 |  | taken+refund:committed wallet+prepaid-refund-committed.v1:taken",
  "i-mismatched=ran 7 3 3 euros=funding-provider-amount-mismatch short=funding-provider-amount-mismatch late_short=funding-provider-amount-mismatch ended_euros=funding-provider-amount-mismatch operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 7 4 euros:funding-provider-amount-mismatch short:funding-provider-amount-mismatch late_short:funding-provider-amount-mismatch ended_euros:funding-provider-amount-mismatch | GET pi_other, GET ch_other, GET pi_euros, GET ch_euros, GET pi_short, GET ch_short, GET pi_late_short, POST pi_late_short/cancel, GET pi_late_blank, POST pi_late_blank/cancel, GET pi_ended_euros, FIND wfp_anonymous, GET ch_anonymous | other+captured late_blank+failed anonymous+created anonymous+captured",
  "i-matched=ran 4 4 4 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 4 0 | GET pi_euros, GET ch_euros, GET pi_short, GET ch_short, GET pi_late_short, GET pi_ended_euros | euros+captured short+captured late_short+cancelled ended_euros+cancelled",
  "p-debits=ran 20 15 14 bank_short=funding-provider-amount-mismatch bank_idle_euros=funding-provider-amount-mismatch bank_other=stripe-refused-400 bank_cut=stripe-unreachable bank_less=funding-provider-amount-mismatch operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 20 5 bank_short:funding-provider-amount-mismatch bank_idle_euros:funding-provider-amount-mismatch bank_other:funding-reconciliation-required bank_cut:funding-reconciliation-required bank_less:funding-provider-amount-mismatch | GET pi_bank_way, GET pi_bank_paid, GET ch_bank_paid, GET pi_bank_short, GET ch_bank_short, GET pi_bank_idle, POST pi_bank_idle/cancel, GET pi_bank_idle_paid, POST pi_bank_idle_paid/cancel, GET pi_bank_idle_euros, POST pi_bank_idle_euros/cancel, GET pi_bank_waits, GET pi_bank_broke, POST pi_bank_broke/cancel, GET pi_bank_gone, POST pi_bank_gone/cancel, GET pi_bank_other, POST pi_bank_other/cancel, GET pi_bank_open, POST pi_bank_open/cancel, GET pi_bank_retried, POST pi_bank_retried/cancel, GET pi_bank_cut, POST pi_bank_cut/cancel, GET pi_bank_won, POST pi_bank_won/cancel, GET pi_bank_less, POST pi_bank_less/cancel, GET pi_bank_again, FIND wfp_bank_lost, POST pi_bank_lost/cancel, FIND wfp_bank_never | bank_way+authorized bank_paid+captured bank_idle+cancelled bank_idle_paid+authorized bank_broke+failed bank_broke+cancelled bank_gone+failed bank_gone+cancelled bank_other+failed bank_open+failed bank_retried+failed bank_retried+authorized bank_cut+failed bank_won+failed bank_won+captured bank_less+failed bank_again+authorized bank_lost+created bank_lost+failed bank_lost+cancelled bank_never+failed bank_unsent+failed",
  "p-later=ran 11 11 11 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 11 0 | GET pi_bank_way, GET ch_bank_way, GET pi_bank_short, GET ch_bank_short, GET pi_bank_idle_paid, POST pi_bank_idle_paid/cancel, GET pi_bank_idle_euros, GET pi_bank_waits, GET pi_bank_other, GET pi_bank_open, GET pi_bank_retried, POST pi_bank_retried/cancel, GET pi_bank_cut, POST pi_bank_cut/cancel, GET pi_bank_less, GET pi_bank_again, GET ch_bank_again | bank_way+captured bank_short+captured bank_idle_paid+failed bank_idle_paid+cancelled bank_idle_euros+cancelled bank_waits+authorized bank_other+cancelled bank_open+authorized bank_retried+failed bank_retried+cancelled bank_cut+cancelled bank_less+cancelled bank_again+captured",
  "j-strange=ran 2 1 0 strange=record-refused operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 2 1 strange:funding-reconciliation-required | GET pi_after | ",
  "j-no-reservations=database refused | failed | 0",
  "j-locked=ran 2 1 0 locked=record-unavailable operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | GET pi_unlocked | ",
  "j-unlocked=ran 2 2 2 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 2 0 | GET pi_locked, GET ch_locked, GET pi_unlocked, GET ch_unlocked | locked+captured unlocked+captured",
  "k-slow=ran 4 0 0 slow_1=stripe-unreachable slow_2=stripe-unreachable operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | GET pi_slow_1, GET pi_slow_2 | ",
  "k-next=ran 4 4 4 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | GET pi_slow_3, GET ch_slow_3, GET pi_slow_4, GET ch_slow_4, GET pi_slow_1, GET ch_slow_1, GET pi_slow_2, GET ch_slow_2 | slow_3+captured slow_4+captured slow_1+captured slow_2+captured",
  "l-native=ran 1 1 1 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | GET pi_first, GET ch_first | first+captured",
  "l-incumbent-waits=not due",
  "l-incumbent=1 0 | second+captured",
  "l-native-waits=not due",
  "m-off=ran 7 2 2 off_intent=authority-refused off_reserved=authority-unavailable off_won=authority-unavailable off_lost=authority-unavailable off_bounced=authority-unavailable operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 7 5 off_intent:authority-refused off_reserved:authority-unavailable off_won:authority-unavailable off_lost:authority-unavailable off_bounced:authority-unavailable | GET pi_off_open, POST pi_off_open/cancel, REFUND wfr_off_reserved | off_open+failed off_unsent+failed off_intent+refund:refused off_reserved+refund:submitting off_reserved+refund:success-awaiting-commit off_reserved+refunded off_reserved+refund:success-awaiting-commit off_won+refund:success-awaiting-commit off_lost+refund:failure-awaiting-release off_bounced+refund:failure-awaiting-credit",
  "m-on-again=ran 4 4 4 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 4 0 |  | off_reserved+refund:committed off_won+refund:committed off_lost+refund:released off_bounced+refund:credited wallet+prepaid-refund-committed.v1:off_reserved wallet+prepaid-refund-committed.v1:off_won wallet+prepaid-refund-released.v1:off_lost wallet+prepaid-refund-failure-credited.v1:off_bounced",
  "o-returned=ran 10 9 7 changed_end=funding-dispute-outcome-conflict operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 0 1 changed_end:funding_dispute_outcome_conflict | DISPUTES pi_quiet, DISPUTES pi_opened, DISPUTES pi_won_it, DISPUTES pi_lost_it, DISPUTES pi_prevented, DISPUTES pi_two, DISPUTES pi_changed_end, DISPUTES pi_listed, LIST pi_listed, DISPUTES pi_came_back, LIST pi_came_back, GET re_came_back, DISPUTES pi_called_off, LIST pi_called_off, GET re_called_off | opened+dispute-recorded won_it+dispute-recorded lost_it+dispute-recorded prevented+dispute-recorded two+dispute-recorded two+dispute-recorded came_back+refund:failure-awaiting-credit came_back+refund-failed came_back+refund:credited called_off+refund:failure-awaiting-credit called_off+refund-failed called_off+refund:credited wallet+prepaid-refund-failure-credited.v1:came_back wallet+prepaid-refund-failure-credited.v1:called_off",
  "o-known=ran 3 3 0 operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 0 0 | DISPUTES pi_opened, DISPUTES pi_lost_it, DISPUTES pi_came_back | ",
  "o-unclear=ran 4 0 0 unclear=funding-dispute-evidence-incomplete other_amount=refund-observation-conflict untold=refund-provider-outcome-unknown operatorAttentionAmount:3.00 refusedCreationsAmount:4.00 | 0 7 unclear:funding_dispute_evidence_incomplete unclear:funding_dispute_evidence_incomplete unclear:funding-returned-money-unknown other_amount:refund_observation_conflict other_amount:funding-returned-money-unknown untold:refund-provider-outcome-unknown untold:funding-returned-money-unknown | DISPUTES pi_unclear, DISPUTES pi_other_amount, LIST pi_other_amount, GET re_other_amount, DISPUTES pi_untold, LIST pi_untold, GET re_untold | unclear+dispute-recorded other_amount+refund-attention-recorded",
  "o-left-over=ran 1 1 0 operatorAttentionAmount:4.00 refusedCreationsAmount:4.00 | 0 0 | DISPUTES pi_never_asked | ",
  "o-unclear-again=ran 3 0 0 unclear=funding-dispute-evidence-incomplete other_amount=refund-observation-conflict untold=refund-provider-outcome-unknown operatorAttentionAmount:4.00 refusedCreationsAmount:4.00 | 0 7 unclear:funding_dispute_evidence_incomplete unclear:funding_dispute_evidence_incomplete unclear:funding-returned-money-unknown other_amount:refund_observation_conflict other_amount:funding-returned-money-unknown untold:refund-provider-outcome-unknown untold:funding-returned-money-unknown | DISPUTES pi_unclear, DISPUTES pi_other_amount, LIST pi_other_amount, GET re_other_amount, DISPUTES pi_untold, LIST pi_untold, GET re_untold | ",
  "o-silent=ran 3 0 0 silent=funding-returned-money-unknown half=funding-returned-money-unknown elsewhere=funding-returned-money-unknown operatorAttentionAmount:4.00 refusedCreationsAmount:4.00 | 0 3 silent:funding-returned-money-unknown half:funding-returned-money-unknown elsewhere:funding-returned-money-unknown | DISPUTES pi_silent, DISPUTES pi_half, DISPUTES pi_elsewhere | ",
  "o-silent-for-hours=ran 3 0 0 silent=funding-returned-money-unknown half=funding-returned-money-unknown elsewhere=funding-returned-money-unknown operatorAttentionAmount:7.00 refusedCreationsAmount:4.00 | 0 3 silent:funding-returned-money-unknown half:funding-returned-money-unknown elsewhere:funding-returned-money-unknown | DISPUTES pi_silent, DISPUTES pi_half, DISPUTES pi_elsewhere | ",
  "o-answered=ran 3 2 0 silent=funding-returned-money-unknown operatorAttentionAmount:5.00 refusedCreationsAmount:4.00 | 0 1 silent:funding-returned-money-unknown | DISPUTES pi_silent, DISPUTES pi_half, DISPUTES pi_elsewhere | ",
  "o-too-old=ran 1 0 0 silent=funding-returned-money-unknown operatorAttentionAmount:5.00 refusedCreationsAmount:4.00 | 0 1 silent:funding-returned-money-unknown | DISPUTES pi_silent | ",
  "o-meanwhile=ran 1 0 0 meanwhile=funding-returned-money-unknown operatorAttentionAmount:4.00 refusedCreationsAmount:4.00 | 0 1 meanwhile:funding-returned-money-unknown | DISPUTES pi_meanwhile | ",
  "n-unbound=ran 1 0 0 unbound=authority-unavailable operatorAttentionAmount:4.00 refusedCreationsAmount:4.00 |  | unbound+refund:success-awaiting-commit",
  "n-bound=ran 1 1 1 operatorAttentionAmount:4.00 refusedCreationsAmount:4.00 |  | unbound+refund:committed wallet+prepaid-refund-committed.v1:unbound",
];

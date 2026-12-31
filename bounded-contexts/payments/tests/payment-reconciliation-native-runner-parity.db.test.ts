import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext, GlobalPosition } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { providerWriteDigest } from "@chase-sets/evidence-window-provider-write/material";
import {
  createEvidenceWindowCorrelation,
  createPostgresEvidenceWindowProviderWrite,
  createPostgresEvidenceWindowRegistration,
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createId, type AccountId, type OrderId, type PaymentId } from "@chase-sets/primitives/typed-ids";
import { STRIPE_API_VERSION } from "@chase-sets/stripe-config";
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { module as settlement } from "../../settlement/index";
import { createSettlementCheckoutBalanceCreditResolver } from "../../settlement/server";
import { buildSettlementPaymentInputProjectionHandlers } from "../../settlement/features/wallets/integrations/payment-source/payment-source-projection";
import { buildWalletProjectionHandlers } from "../../settlement/features/wallets/read-model/projection";
import { module as payments } from "../index";
import { createPaymentsWalletFundingReconciliationRunners } from "../support/runtime-support/worker-jobs";
import { createPaymentsServices, type PaymentsServices } from "../support/runtime-support/services";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "./test-support/checkout-processing-fee-policy";
import { buildRefundProjectionHandlers } from "../features/refunds/read-model/projection";
import { buildPaymentProjectionHandlers } from "../features/payments/read-model/projection";
import {
  RESERVE_BEFORE_SEND_PROTOCOL,
  enqueueWebhookProviderOperation,
  recordPaymentProviderOperationPending,
  recordReservationHoldIntent,
  recordRevokedAgentGrant,
  reservePaymentCreation,
  upsertSavedCheckoutInstrument,
} from "../features/payments/read-model/queries";

const name = "payments_reconciliation_runner_parity";
const job = "payments.reconciliation";
const worker = "reconciliation-worker";
const intervalMs = 5 * 60 * 1000;
const key = "sk_test_payment_reconciliation_fixture";
const webhookSecret = "whsec_payment_reconciliation_fixture";
const roles = [
  "payment_reconciliation_target_writer",
  "payment_reconciliation_settlement_writer",
  "payment_reconciliation_lease_writer",
] as const;
/** Each role's own schema, then the incumbent's three. */
const schemas = [
  "payment_reconciliation_native",
  "payment_reconciliation_settlement_native",
  "payment_reconciliation_control",
  "payment_reconciliation_incumbent",
  "payment_reconciliation_settlement_incumbent",
  "incumbent_control",
] as const;
type Schema = (typeof schemas)[number];
const buyer = "acc_buyer" as AccountId;
/** Whoever wrote the facts before the job ran. */
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: buyer },
} as unknown as EventStoreContext;

function configuration() {
  const url = process.env.PAYMENT_RECONCILIATION_RUNNER_URL,
    marker = process.env.PAYMENT_RECONCILIATION_RUNNER_MARKER,
    binary = process.env.PAYMENT_RECONCILIATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENT_RECONCILIATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_reconciliation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_reconciliation_runner_parity$/u.test(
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
    throw new Error("invalid payment reconciliation runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: Schema): PgTransactionalPool {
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

/** `pool`, whose first transaction that says `words` is lost before it is committed. */
function losing(pool: PgTransactionalPool, words: string): PgTransactionalPool {
  let lost = false;
  return {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      let said = false;
      return {
        release: client.release.bind(client),
        async query<Row>(sql: string, values?: readonly unknown[]) {
          said ||= sql.includes(words);
          if (sql === "COMMIT" && said && !lost) {
            lost = true;
            throw new Error("lost");
          }
          return client.query<Row>(sql, values);
        },
      };
    },
  };
}

/** `pool` for a request that stops for good in its first transaction that says `words`, before it is committed. */
function stopping(pool: PgTransactionalPool, words: string): PgTransactionalPool {
  let stopped = false;
  const running = () => {
    if (stopped) throw new Error("stopped");
  };
  return {
    async query<Row>(sql: string, values?: readonly unknown[]) {
      running();
      return pool.query<Row>(sql, values);
    },
    async connect() {
      running();
      const client = await pool.connect();
      return {
        release: client.release.bind(client),
        async query<Row>(sql: string, values?: readonly unknown[]) {
          stopped ||= sql.includes(words);
          // What it had not committed is undone.
          if (sql !== "ROLLBACK") running();
          return client.query<Row>(sql, values);
        },
      };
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
          [name, "payment-reconciliation-runner-parity:" + marker, roles, major],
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
  const [native, wallets, control, inc, otherWallets, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Both contexts' whole deployed schemas, their migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(payments, target);
  for (const target of [wallets, otherWallets]) await bootstrapContextDatabase(settlement, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  const [target, wallet, lease] = roles;
  const appends = (role: string) => `GRANT SELECT,INSERT ON event_store_events TO ${role};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ${role};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${role};`;
  await native.query(`${appends(target)}
        GRANT SELECT ON payments_payment_pages,payments_payment_orders,payments_refund_pages,payments_saved_checkout_instruments,payments_revoked_agent_grants TO ${target};
        GRANT SELECT,UPDATE ON payments_order_cancellation_refund_effects,payments_support_refund_effects TO ${target};
        GRANT SELECT,UPDATE ON payments_payment_creation_reservations,payments_provider_operations TO ${target};
        GRANT SELECT,INSERT,UPDATE ON payments_work_claims,payments_provider_idempotency_keys TO ${target};
        GRANT SELECT,INSERT ON payments_reconciliation_runs,payments_provider_webhook_events TO ${target};
        GRANT SELECT ON payments_wallet_funding_pages TO ${target}`);
  await wallets.query(`${appends(wallet)}
        GRANT SELECT ON settlement_wallet_spend_holds TO ${wallet}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${lease};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${lease};
        GRANT SELECT ON evidence_window TO ${lease}`);
  return { native, wallets, control, inc, otherWallets, otherControl, passwords };
}

/** The payments of this fixture by the name of their order, as Stripe is asked for them. */
const made = new Map<string, Readonly<{ id: string; cents: number }>>();
const known = (of: string) => made.get(of) ?? { id: "pay_" + of, cents: 2603 };
const named = (id: string) => [...made].find(([, known]) => known.id === id)?.[0] ?? id;
/** A text with every payment by its name. */
const namedIn = (text: string) => text.replace(/pay_[0-9A-HJKMNP-TV-Z]{26}/gu, named);

/** What the stand-in answers to one request. `first` happens before it does. */
type Reply = Readonly<{ status?: number; body?: unknown; hangsUp?: true; first?: () => Promise<unknown> }>;
/** Replies by what a request is about, each list in the order they are asked for. */
type Script = Readonly<Record<string, readonly Reply[]>>;

/**
 * Such as "CREATE paid", "FIND paid", "GET cs_paid", "GET pi_paid", "GET ch_paid", "SESSIONS", "LIST pi_paid",
 * "REFUND rfd_paid" or "POST pm_paid/detach".
 */
function about(method: string, url: URL, form: URLSearchParams) {
  const kinds = /^\/v1\/(?:(?:payment_intents|checkout\/sessions|charges|payment_methods|confirmation_tokens)\/)?/u;
  const path = url.pathname.replace(kinds, "");
  const after = url.searchParams.get("starting_after");
  const from = after ? " after " + after : "";
  if (path === "search")
    return "FIND " + named(/^metadata\['payment_id'\]:'(.*)'$/u.exec(url.searchParams.get("query") ?? "")?.[1] ?? "");
  if (path === "refunds")
    return method === "POST"
      ? "REFUND " + form.get("metadata[refund_id]")
      : "LIST " + url.searchParams.get("payment_intent") + from;
  if (path === "checkout/sessions" && method === "GET") return "SESSIONS" + from;
  if (path === "checkout/sessions" || path === "payment_intents")
    return "CREATE " + form.get("metadata[order_ids]")?.split(",")[0]!.replace("ord_", "");
  return method + " " + path + (path === "events" ? from : "");
}

/** Stripe is asked for its own reports of disputes. */
const LOOKS = "GET events";

/** Stands in for Stripe on this machine: it keeps what it was asked and answers from its script. */
async function startStripe() {
  const asked: { about: string; wire: string }[] = [];
  const headers = new Set<string>();
  /** Whether a case is about the reports of disputes. Any other pass looks for them as well, once an hour. */
  let looking = false;
  let script: Script = {};
  let left = new Map<string, Reply[]>();
  const server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += String(chunk);
      const url = new URL(request.url ?? "", "http://localhost");
      const form = new URLSearchParams(body);
      const said = about(request.method ?? "", url, form);
      const {
        authorization,
        "content-type": type,
        "stripe-version": version,
        "idempotency-key": once,
      } = request.headers;
      // How far back the reports of disputes are asked for is the same in every pass, and when it ends is not.
      const [from, until] = ["gte", "lte"].map((end) => Number(url.searchParams.get(`created[${end}]`)));
      const target = said.startsWith(LOOKS)
        ? request.url!.replace(/(created%5Bgte%5D=)\d+(&created%5Blte%5D=)\d+/u, `$1from$2${until! - from!}s`)
        : request.url;
      asked.push({ about: said, wire: [request.method, target, once ?? "-", body].join(" ") });
      headers.add([authorization, type, version].join(" "));
      const [creates, order] = said.split(" ");
      if (creates === "CREATE")
        made.set(order!, {
          id: form.get("metadata[payment_id]") ?? "",
          cents: Number(form.get("amount") ?? form.get("line_items[0][price_data][unit_amount]")),
        });
      // Every creation whose session is looked for sees the whole list, as far as it asks for it.
      const listed = left.get(said);
      const reply =
        (said === "SESSIONS" ? listed?.[0] : listed?.shift()) ??
        (said.startsWith("GET ch_") ? { body: { id: said.slice(4) } } : undefined) ??
        // No dispute was reported, unless a case says so.
        (said === LOOKS ? { body: { object: "list", has_more: false, data: [] } } : undefined);
      await reply?.first?.();
      if (reply?.hangsUp) return response.destroy();
      let answer = typeof reply?.body === "function" ? (reply.body as () => unknown)() : (reply?.body ?? {});
      if (said === "SESSIONS" && Array.isArray(answer)) {
        const data = answer.filter(({ created }) => created >= from! && created <= until!);
        answer = { object: "list", has_more: false, data };
      }
      response.writeHead(reply ? (reply.status ?? 200) : 418, { "content-type": "application/json" });
      response.end(typeof answer === "string" ? answer : JSON.stringify(answer));
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rewind = () => {
    left = new Map(Object.entries(script).map(([about, replies]) => [about, [...replies]]));
  };
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    says: (next: Script) => {
      looking = LOOKS in next;
      script = next;
      rewind();
    },
    /** What was asked since the last look. The script starts over. */
    asked: () => {
      rewind();
      return asked.splice(0);
    },
    /** Whatever was asked so far is of no matter. */
    forget: () => void asked.splice(0),
    isLooking: () => looking,
    headers,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

type More = Record<string, unknown>;
/** The payment intent of the payment for the order `of`, as Stripe has it. */
const intent = (of: string, status: string, more: More = {}) => ({
  id: "pi_" + of,
  object: "payment_intent",
  status,
  amount: known(of).cents,
  amount_received: status === "succeeded" ? known(of).cents : 0,
  currency: "usd",
  latest_charge: status === "succeeded" ? "ch_" + of : null,
  last_payment_error: null,
  metadata: { payment_id: known(of).id },
  ...more,
});
/** Its Checkout Session. */
const session = (of: string, status: string | null, paid: string | null, more: More = {}) => ({
  id: "cs_" + of,
  object: "checkout.session",
  created: Math.floor(Date.now() / 1000),
  status,
  payment_status: paid,
  amount_total: known(of).cents,
  currency: "usd",
  client_reference_id: known(of).id,
  client_secret: `cs_${of}_secret`,
  payment_intent: null,
  url: null,
  metadata: { payment_id: known(of).id },
  ...more,
});
const stands = (of: string, status: string, more?: More): Reply => ({ body: () => intent(of, status, more) });
const shows = (of: string, status: string | null, paid: string | null, more?: More): Reply => ({
  body: () => session(of, status, paid, more),
});
const open = (of: string): Reply => shows(of, "open", "unpaid");
const refusedCard = {
  last_payment_error: { type: "card_error", code: "card_declined", message: "Your card was declined." },
};
/** The answer to a request to create a payment with a card that is refused. */
const declines = (of: string): Reply => ({
  status: 402,
  body: {
    error: {
      type: "card_error",
      code: "card_declined",
      payment_intent: { id: "pi_" + of, status: "requires_payment_method" },
    },
  },
});
const finds = (...of: (() => unknown)[]): Reply => ({
  body: () => ({ object: "search_result", has_more: false, data: of.map((one) => one()) }),
});
const found = (of: string, status: string, more?: More) => finds(() => intent(of, status, more));
/** The refund of 5.00 of the payment for the order `of`. */
const refund = (of: string, status: string, more: More = {}) => ({
  id: "re_" + of,
  object: "refund",
  status,
  amount: 500,
  currency: "usd",
  payment_intent: "pi_" + of,
  metadata: { payment_id: known(of).id, refund_id: "rfd_" + of, order_ids: "ord_" + of },
  ...more,
});
const refunded = (of: string, more?: More): Reply => ({ body: () => refund(of, "succeeded", more) });
const listed = (...of: (() => unknown)[]): Reply => ({
  body: () => ({ object: "list", has_more: false, data: of.map((one) => one()) }),
});
const method = (of: string, customer: string | null): Reply => ({
  body: { id: "pm_" + of, object: "payment_method", type: "card", customer, card: { brand: "visa", last4: "4242" } },
});
const refusal = (status: number, more: More = {}): Reply => ({
  status,
  body: { error: { message: "2 Market St", ...more } },
});
const lost: Reply = { hangsUp: true };

/** One runtime's own copy of everything. */
type Side = Readonly<{
  db: PgTransactionalPool;
  wallets: PgTransactionalPool;
  control: PgTransactionalPool;
  credit: ReturnType<typeof createSettlementCheckoutBalanceCreditResolver>;
  services: PaymentsServices;
  /** The same services over another way to Payments' database. */
  over: (db: PgTransactionalPool) => PaymentsServices;
}>;

function side(
  db: PgTransactionalPool,
  wallets: PgTransactionalPool,
  control: PgTransactionalPool,
  apiBaseUrl: string,
): Side {
  const evidenceWindowCorrelation = createEvidenceWindowCorrelation(createPostgresEvidenceWindowRegistration(control));
  const evidenceWindowProviderWrite = createPostgresEvidenceWindowProviderWrite(control);
  const processorGateway = createStripePaymentProcessorGateway({
    secretKey: key,
    publishableKey: "pk_test_payment_reconciliation_fixture",
    webhookSecret,
    apiBaseUrl,
    evidenceWindowCorrelation,
    evidenceWindowProviderWrite,
  });
  const credit = createSettlementCheckoutBalanceCreditResolver(wallets, {
    resolveTermsAcceptanceStatus: async () => ({ accepted: true, requiredVersion: "terms_1" }),
  });
  const over = (db: PgTransactionalPool) =>
    createPaymentsServices(db, {
      processorGateway,
      evidenceWindowCorrelation,
      evidenceWindowProviderWrite,
      balanceCreditResolver: credit,
      checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(
        quotedCheckoutProcessingFeePolicyValue,
      ),
    });
  return { db, wallets, control, credit, services: over(db), over };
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

type Scanned = Awaited<ReturnType<PaymentsServices["payments"]["scanPaymentsNeedingReconciliation"]>>;
/** One pass of the worker's own scheduled runner: what it logged, or that it failed. */
async function incumbent({ control, services }: Side) {
  const log: string[] = [];
  const runners = createPaymentsWalletFundingReconciliationRunners({
    services: { payments: services },
    config: { paymentReconciliationIntervalMs: intervalMs, workerId: worker, leaseTtlMs: 30_000 },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_: string, { type, result }: { type: string; result: Scanned }) => {
        if (type !== job) return;
        const { checked, repaired, attention } = result;
        const { provider_operations_checked, provider_operations_resolved } = result;
        log.push([checked, repaired, provider_operations_checked, provider_operations_resolved, attention].join(" "));
      },
      warn: () => {},
      error: () => {},
    },
  } as never);
  const runner = runners.find(({ name }) => name === job);
  expect({ kind: runner?.kind, leaseName: runner?.leaseName }).toEqual({ kind: "job", leaseName: undefined });
  try {
    await leased(control, "job:" + job, worker, () => runner!.runOnce({} as never));
    return log.join(" ") || "not due";
  } catch (error) {
    console.info("incumbent failed: " + (error instanceof Error ? error.name : "unknown"));
    return "failed";
  }
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );
/**
 * Every row of every table, each as a text. What a pass minted, and every time since `since`, is replaced by what
 * kind of thing it is; what was there before must be as it was.
 */
async function rows(db: PgQueryable, since: number) {
  const now = Date.now();
  const plain = (text: string) =>
    text
      .replace(/(evt|rec|claim|led)_[0-9A-HJKMNP-TV-Z]{26}/gu, "$1_*")
      // One that is put off is so for minutes.
      .replace(/(?<="claim_expires_at":")[^"]+/u, (at) => {
        const ms = Date.parse(at) - now;
        return ms > 130_000 ? "in " + Math.ceil(ms / 60_000) + " minutes" : at;
      })
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)/gu, (at) => {
        const ms = Date.parse(at);
        if (ms < since || ms > now + 130_000) return at;
        // A time in a fact has the milliseconds JavaScript writes.
        const said = at.endsWith("Z") ? (/\.\d{3}Z$/u.test(at) ? "now in a fact" : at) : "now";
        return ms > now + 1000 ? "soon" : said;
      });
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const kept: Record<string, string[]> = {};
  for (const { name } of tables) {
    const found = await all(db, `SELECT to_jsonb(t)-'global_position' AS row FROM "${String(name)}" t`);
    kept[String(name)] = found
      .map(({ row }) => {
        const { summary } = row as { summary?: Record<string, unknown> };
        // The two runtimes take up payments in different orders.
        for (const list of ["payment_ids", "attention_items"])
          if (Array.isArray(summary?.[list]))
            summary[list].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
        return plain(JSON.stringify(row));
      })
      .sort();
  }
  return kept;
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

type Started = Readonly<{ receipt: Promise<string>; kill: () => void }>;
type Start = (input?: Readonly<{ interval?: number; owner?: string }>) => Started;

/** What the worker reads of a pass, which it otherwise takes for a failed one (`parseJobReply`). */
function readable(said: string) {
  if (/^[a-z ]+$/u.test(said)) return true;
  const code = "[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:-\\d{3})?";
  const pass = new RegExp(`^ran (\\d+) (\\d+) (\\d+)((?: [\\w.-]{1,96}=${code})*)$`, "u").exec(said);
  if (!pass) return false;
  const [due, ran, acted] = pass.slice(1, 4).map(Number) as [number, number, number];
  return ran + pass[4]!.split("=").length - 1 <= due && acted <= ran;
}

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  base: string,
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "payment-reconciliation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, settlement, control] = roles.map((role, i) => {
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
      const start: Start = ({ interval = intervalMs, owner = worker } = {}) => {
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
          if (result.length > 8192) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        const input = { target, settlement, control, marker: config.marker, interval, owner, key, base };
        proc.stdin.end(JSON.stringify(input));
        const receipt = async () => {
          if (!(await done)) return "no receipt";
          const said: unknown = JSON.parse(result);
          if (typeof said !== "string" || !readable(said)) throw new Error("invalid runner receipt");
          return namedIn(said);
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

/** Makes both of the native job's databases what the incumbent's are, to the last sequence. */
async function copy(raw: PgTransactionalPool) {
  await withPgTransaction(raw, async (db) => {
    await db.query("SET LOCAL session_replication_role=replica");
    for (const [to, from] of [
      [schemas[0], schemas[3]],
      [schemas[1], schemas[4]],
    ]) {
      const tables = await all(
        db,
        `SELECT c.relname AS name,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns
          FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
          WHERE c.relnamespace=$1::regnamespace AND c.relkind='r' GROUP BY 1 ORDER BY 1`,
        [from],
      );
      await db.query("TRUNCATE " + tables.map(({ name }) => `${to}."${String(name)}"`).join(","));
      for (const { name, columns } of tables) {
        const [into, of] = [to, from].map((schema) => `${schema}."${String(name)}"`);
        await db.query(
          `INSERT INTO ${into} (${String(columns)}) OVERRIDING SYSTEM VALUE SELECT ${String(columns)} FROM ${of}`,
        );
      }
      await db.query(
        "SELECT setval(format('%I.%I',$1::text,sequencename)::regclass,last_value) FROM pg_sequences WHERE schemaname=$2 AND last_value IS NOT NULL",
        [to, from],
      );
    }
  });
}

const config = configuration();
it.skipIf(!config)(
  "reconciles payments natively with the incumbent's facts, requests to Stripe and handback",
  async () => {
    if (!config) throw new Error("missing payment reconciliation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const stripe = await startStripe();
    try {
      const { native, wallets, control, inc, otherWallets, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const ours = side(native, wallets, control, stripe.base);
      const theirs = side(inc, otherWallets, otherControl, stripe.base);

      // Everything is staged on the incumbent's side and copied before each pass.
      const reached = new Map<PgTransactionalPool, GlobalPosition>();
      /** Brings the pages of one runtime's payments and wallets up to date, as their projections would. */
      const project = async ({ db, wallets }: Side) => {
        for (const [pool, handlers] of [
          [db, { ...buildPaymentProjectionHandlers(db), ...buildRefundProjectionHandlers(db) }],
          [wallets, buildWalletProjectionHandlers(wallets)],
        ] as const) {
          const store = createPostgresEventStore({ pool });
          for (;;) {
            const fresh = await store.readAll({ afterGlobalPosition: reached.get(pool), limit: 500 });
            if (!fresh.length) break;
            for (const event of fresh) {
              await handlers[event.eventType]?.(toTransportEvent(event));
              reached.set(pool, event.globalPosition);
            }
          }
        }
      };
      let since = Date.now();
      /** What the native job's stores held when it was last given a copy. */
      let copied = ["0", "0"];
      const share = async () => {
        await copy(pools.admin);
        for (const [mine, other] of [
          [native, inc],
          [wallets, otherWallets],
        ] as const)
          if (reached.has(other)) reached.set(mine, reached.get(other)!);
        copied = [];
        for (const db of [native, wallets])
          for (const { at } of await all(
            db,
            "SELECT COALESCE(max(global_position),0)::text AS at FROM event_store_events",
          ))
            copied.push(String(at));
        since = Date.now();
      };
      /** Long enough ago for a pass to take them up, and in the order they were made. */
      const age = async ({ db }: Side) => {
        await db.query(
          "UPDATE payments_payment_pages SET updated_at=created_at-interval '1 hour' WHERE status='pending-confirmation'",
        );
        await db.query(
          "UPDATE payments_provider_operations SET updated_at=created_at-interval '1 hour' WHERE status='pending' AND creation_protocol IS NULL",
        );
        await db.query(
          "UPDATE payments_work_claims SET claim_expires_at=updated_at-interval '1 hour' WHERE work_kind IN ('payment-creation','payment-webhook-effect')",
        );
      };
      const comeDue = async (due: readonly PgQueryable[] = [control, otherControl]) => {
        for (const c of due) await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      /** Both runtimes have the same things to do. */
      const prepare = async (aged = true) => {
        await project(theirs);
        if (aged) await age(theirs);
        await share();
        await comeDue();
      };
      /** Takes every payment out of the job's sight, so that the next ones are on their own. */
      const forget = async () => {
        await project(theirs);
        await inc.query(
          "TRUNCATE payments_payment_pages,payments_payment_orders,payments_payment_creation_reservations,payments_provider_operations,payments_provider_idempotency_keys,payments_work_claims,payments_reconciliation_runs,payments_refund_pages,payments_order_cancellation_refund_effects,payments_support_refund_effects,payments_wallet_funding_pages",
        );
      };

      type Asked = ReturnType<typeof stripe.asked>;
      const said = (asked: Asked) =>
        asked
          .map(({ about }) => about)
          .filter((about) => stripe.isLooking() || about !== LOOKS)
          .join(", ");
      const wires = (asked: Asked) => asked.map(({ wire }) => wire).sort();
      /** What the last request to pay asked of Stripe. */
      let requested: Asked = [];
      type Paying = Partial<Parameters<PaymentsServices["payments"]["createAccountPayment"]>[0]>;
      /** The buyer pays for the order `of`, and for `others` with it. What the API makes of Stripe's reply. */
      const pay = async (
        of: string,
        reply?: Reply,
        {
          credit = "0.00",
          total = 25,
          others = [],
          on = theirs,
          over = on.services,
          token,
          paymentMethodCategory = "card",
          ...more
        }: Paying &
          Readonly<{
            credit?: string;
            total?: number;
            others?: readonly string[];
            on?: Side;
            over?: PaymentsServices;
            /** What happens before Stripe answers what card it is. */
            token?: Reply["first"];
          }> = {},
      ) => {
        const orderIds = [of, ...others].map((order) => ("ord_" + order) as OrderId);
        for (const order of orderIds)
          await on.db.query(
            `INSERT INTO payments_order_inputs (order_id,buyer_account_id,seller_account_id,total_amount,marketplace_sales_fee_amount,
              marketplace_checkout_fee_amount,seller_net_amount,seller_item_net_amount,seller_payout_amount,terms_resolved_at,status,created_at,updated_at)
              VALUES ($1,$2,'acc_seller',$3,1,0,$4,$4,$4,now(),'pending-payment',now(),now())`,
            [order, buyer, total, total - 1],
          );
        stripe.says({
          "POST customers": [{ body: { id: "cus_" + of } }],
          "GET ctoken_fixture": [
            {
              body: { id: "ctoken_fixture", payment_method_preview: { type: "card" } },
              ...(token ? { first: token } : {}),
            },
          ],
          ...(reply ? { ["CREATE " + of]: [reply] } : {}),
        });
        const intent = {
          accountId: buyer,
          orderIds,
          paymentMethodCategory,
          requestedBalanceCreditAmount: credit,
        };
        const quote = await over.payments.getCheckoutStatus(intent);
        const paying = over.payments.createAccountPayment(
          {
            ...intent,
            sourceContext: "checkout",
            sourceReferenceId: "chk_" + of,
            isGuestCheckout: true,
            returnUrlBase: "https://shop.test",
            marketplaceCheckoutFeeQuoteFingerprint: quote.marketplace_checkout_fee.quote_fingerprint,
            ...more,
          },
          context,
        );
        const outcome = await paying.then(
          ({ status }) => status,
          (error: unknown) => String((error as { code?: unknown }).code ?? error),
        );
        requested = stripe.asked();
        // Stripe was not asked for every one of them.
        const [begun] = await all(
          on.db,
          "SELECT payment_id FROM payments_payment_creation_reservations WHERE order_ids ? $1 ORDER BY created_at DESC LIMIT 1",
          ["ord_" + of],
        );
        if (begun) made.set(of, { id: String(begun.payment_id), cents: made.get(of)?.cents ?? 0 });
        return outcome;
      };
      /** A card the buyer has saved. */
      const saved = async (id: string, more: Partial<Parameters<typeof upsertSavedCheckoutInstrument>[1]> = {}) => {
        await upsertSavedCheckoutInstrument(inc, {
          instrumentId: "sci_" + id,
          accountId: buyer,
          provider: "stripe",
          providerCustomerReference: "cus_buyer",
          providerReference: "pm_" + id,
          displayLabel: "Visa 4242",
          paymentMethodCategory: "card",
          confirmationExperience: "trusted-payment-step",
          readiness: "ready",
          ...more,
        });
        return { savedCheckoutInstrumentId: "sci_" + id };
      };
      /** Stripe is asked for the buyer's payment for the order `of`, and nobody hears its answer. */
      const begin = async (of: string, more: Parameters<typeof pay>[2] = {}) => {
        const unknown = more.confirmationTokenId ? "payment_start_ambiguous" : "payment_creation_in_progress";
        expect(await pay(of, lost, more), of).toBe(unknown);
      };
      const spending = settlement.createServices(otherWallets, {}).wallets;
      /** Settlement hears what Payments recorded of these payments, as it would from its own projection. */
      const tellSettlement = async (...of: string[]) => {
        const handlers = buildSettlementPaymentInputProjectionHandlers(otherWallets, spending);
        const store = createPostgresEventStore({ pool: inc });
        for (const one of of)
          for (const event of await store.readStream({ streamId: "payments.payment-" + known(one).id }))
            await handlers[event.eventType]?.(toTransportEvent(event));
      };

      async function parity() {
        for (const [mine, other] of [
          [native, inc],
          [wallets, otherWallets],
        ] as const)
          expect(await rows(mine, since)).toEqual(await rows(other, since));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      /** What the native job recorded since it was given its copy, or since the last look. */
      const news = async () => {
        const told: string[] = [];
        for (const [i, db] of [native, wallets].entries())
          for (const { stream_id, event_type, at } of await all(
            db,
            `SELECT stream_id,event_type,global_position::text AS at FROM event_store_events
              WHERE global_position>$1::bigint ORDER BY global_position`,
            [copied[i]],
          )) {
            copied[i] = String(at);
            const of = namedIn(String(stream_id))
              .replace(/^payments\.payment-|^payments\.|^settlement\./u, "")
              .replace(/^wallet-funding-wfp_\w+$/u, "balance");
            const kind = /^payments\.payment[.-]|^payments\.wallet-funding-|^settlement\.wallet[.-]|\.v1$/gu;
            const what = String(event_type).replace(kind, "");
            told.push(of + "+" + what);
          }
        return told.join(" ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };

      await spending.postEntry(
        {
          accountId: buyer,
          ledgerEntryId: "led_fixture" as never,
          kind: "adjustment",
          direction: "credit",
          amount: "1000.00",
        },
        context,
      );
      await project(theirs);
      await share();
      await withProbe(config, passwords, stripe.base, async (start) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(stripe.asked()).toEqual([]);
        const probe = (input?: Parameters<Start>[0]) => start(input).receipt;
        /** Whose pass Stripe is answering. */
        let running: Side = ours;
        // The native job and the incumbent's over the same payments: they ask Stripe the same things, record the
        // same facts and tell an operator the same.
        const both = async (tag: string) => {
          stripe.forget();
          running = ours;
          const ran = await probe();
          const asked = stripe.asked();
          running = theirs;
          const counted = await incumbent(theirs);
          expect(counted, tag).not.toBe("failed");
          note(tag, ran, counted, said(asked), await news());
          expect(wires(asked), tag).toEqual(wires(stripe.asked()));
          await parity();
        };
        const again = async (tag: string) => {
          await prepare();
          await both(tag);
        };
        /** Returns once a pass waits for a row that somebody else has, and `after` holds. */
        const waits = async (after: () => Promise<boolean> = async () => true) => {
          const locked = "SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'";
          for (let waited = 0; waited < 400; waited++) {
            if ((await after()) && (await pools.admin.query(locked)).rows.length > 0) return;
            await wait(10);
          }
          throw new Error("the job never waited for anybody");
        };

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-empty");
        await both("a-again");
        note("a-shorter", await probe({ interval: 60_000 }));
        await parity();
        console.info("a: schedule");

        // Payments that Stripe says have settled, failed, been cancelled or are still under way, those it does
        // not know, those it does not answer for, and those that are another's.
        const pages = [
          "paid",
          "settling",
          "refused",
          "expired",
          "waits",
          "blank",
          "gone",
          "down",
          "busy",
          "cut",
          "garbled",
        ];
        const more = ["renamed", "foreign", "half", "secured"];
        for (const id of [...pages, ...more])
          expect(await pay(id, open(id), id === "secured" ? { total: 250 } : {}), id).toBe("pending-confirmation");
        const card = await saved("card");
        const cards = ["taken", "held", "declined", "ended", "moving", "odd", "mangled", "other", "strange", "theirs"];
        for (const id of cards) expect(await pay(id, stands(id, "processing"), card), id).toBe("pending-confirmation");
        const settles = (of: string, status = "succeeded", more?: More): Script => ({
          ["GET cs_" + of]: [
            shows(of, "complete", status === "succeeded" ? "paid" : "unpaid", { payment_intent: "pi_" + of }),
          ],
          ["GET pi_" + of]: [stands(of, status, more)],
        });
        const secure = {
          id: "ch_secured",
          metadata: { three_d_secure_requested: "any" },
          payment_method_details: { card: { three_d_secure: { result: "authenticated" } } },
          outcome: { risk_level: "normal" },
        };
        stripe.says({
          ...settles("paid"),
          ...settles("settling", "processing"),
          "GET cs_refused": [shows("refused", "open", "unpaid", { payment_intent: "pi_refused" })],
          "GET pi_refused": [stands("refused", "requires_payment_method", refusedCard)],
          "GET cs_expired": [shows("expired", "expired", "unpaid")],
          "GET cs_waits": [open("waits")],
          "GET cs_blank": [shows("blank", null, null)],
          "GET cs_gone": [refusal(404)],
          "GET cs_down": [refusal(500)],
          "GET cs_busy": [refusal(429)],
          "GET cs_cut": [lost],
          "GET cs_garbled": [{ body: "<html>" }],
          "GET cs_renamed": [shows("renamed", "complete", "paid", { id: "cs_other" })],
          "GET cs_foreign": [shows("foreign", "complete", "paid", { metadata: { payment_id: "pay_other" } })],
          "GET cs_half": [shows("half", "complete", "paid", { payment_intent: "pi_half" })],
          "GET pi_half": [refusal(404)],
          ...settles("secured"),
          "GET ch_secured": [{ body: secure }],
          "GET pi_taken": [stands("taken", "succeeded")],
          "GET pi_held": [stands("held", "requires_capture")],
          "GET pi_declined": [stands("declined", "requires_payment_method", refusedCard)],
          "GET pi_ended": [stands("ended", "canceled")],
          "GET pi_moving": [stands("moving", "processing")],
          "GET pi_odd": [stands("odd", "paused")],
          "GET pi_mangled": [{ body: "<html>" }],
          "GET pi_other": [stands("other", "succeeded", { id: "pi_another" })],
          "GET pi_strange": [stands("strange", "succeeded", { object: "setup_intent" })],
          "GET pi_theirs": [stands("theirs", "succeeded", { metadata: { payment_id: "pay_other" } })],
        });
        await prepare(false);
        await both("b-not-yet");
        await again("b-first");
        // Those that failed are asked about for good, and one that was paid after that stays as it is.
        const later = ["settling", "waits", "gone", "down", "busy", "cut", "garbled", "renamed", "foreign", "half"];
        stripe.says({
          ...Object.assign({}, ...later.map((of) => settles(of))),
          ...settles("refused"),
          "GET cs_blank": [shows("blank", "expired", "unpaid")],
          "GET pi_held": [stands("held", "succeeded")],
          "GET pi_declined": [stands("declined", "requires_payment_method", refusedCard)],
          "GET pi_moving": [stands("moving", "canceled")],
          "GET pi_odd": [stands("odd", "requires_payment_method", refusedCard)],
          "GET pi_mangled": [stands("mangled", "succeeded")],
          "GET pi_other": [stands("other", "succeeded")],
          "GET pi_strange": [stands("strange", "requires_action")],
          "GET pi_theirs": [stands("theirs", "succeeded")],
        });
        await again("b-second");
        stripe.says({
          "GET cs_refused": [open("refused")],
          "GET pi_declined": [stands("declined", "canceled")],
          "GET pi_odd": [stands("odd", "processing")],
          "GET pi_strange": [stands("strange", "succeeded")],
        });
        await again("b-third");
        stripe.says({ "GET cs_refused": [open("refused")], "GET pi_odd": [refusal(500)] });
        await again("b-fourth");
        await forget();
        console.info("b: payments");

        // What the API hears from Stripe while the job asks is recorded once, and stands.
        const created = Math.floor(Date.now() / 1000) - 60;
        /** Stripe tells the API of the side whose pass it answers. */
        const hears =
          (type: string, object: () => More, event: More = {}) =>
          async () => {
            const rawBody = JSON.stringify({
              id: "evt_" + String(object().id),
              type,
              created,
              data: { object: object() },
              ...event,
            });
            const at = Math.floor(Date.now() / 1000);
            const digest = createHmac("sha256", webhookSecret).update(`${at}.${rawBody}`).digest("hex");
            await running.services.payments.processWebhook(
              { rawBody, signatureHeader: `t=${at},v1=${digest}` },
              context,
            );
          };
        const heard = (of: string, event: string, status: string, more: More = {}) =>
          hears("payment_intent." + event, () => intent(of, status, { latest_charge: null, ...more }));
        for (const id of ["hookpaid", "hooksame", "hookfail", "hookend", "hooklate", "hookgone"])
          expect(await pay(id, stands(id, "processing"), card), id).toBe("pending-confirmation");
        expect(await pay("hookopen", open("hookopen"))).toBe("pending-confirmation");
        const fails = ["payment_failed", "requires_payment_method", refusedCard] as const;
        const failing = (of: string) => stands(of, "requires_payment_method", refusedCard);
        const succeeds = (of: string) => heard(of, "succeeded", "succeeded");
        stripe.says({
          "GET pi_hookpaid": [{ ...stands("hookpaid", "processing"), first: succeeds("hookpaid") }],
          "GET pi_hooksame": [{ ...stands("hooksame", "succeeded"), first: succeeds("hooksame") }],
          // The API asks for the card that failed.
          "GET pi_hookfail": [{ ...failing("hookfail"), first: heard("hookfail", ...fails) }, failing("hookfail")],
          "GET pi_hookend": [{ ...stands("hookend", "canceled"), first: succeeds("hookend") }],
          "GET pi_hooklate": [
            { ...stands("hooklate", "succeeded"), first: heard("hooklate", ...fails) },
            failing("hooklate"),
          ],
          "GET pi_hookgone": [{ ...stands("hookgone", "succeeded"), first: heard("hookgone", "canceled", "canceled") }],
          "GET cs_hookopen": [
            {
              ...open("hookopen"),
              first: hears("checkout.session.completed", () => session("hookopen", "complete", "paid", { created })),
            },
          ],
        });
        await again("c-webhooks");
        await forget();
        console.info("c: webhooks meanwhile");

        // Payments that were announced and never begun.
        type Announced = Readonly<{ marked?: boolean; intends?: boolean; holds?: boolean }>;
        const announce = async (of: string, minutes: number, { marked = true, intends, holds }: Announced = {}) => {
          const id = createId("pay") as PaymentId;
          made.set(of, { id, cents: 0 });
          const createdAt = new Date(Date.now() - minutes * 60_000).toISOString();
          await reservePaymentCreation(inc, {
            paymentId: id,
            buyerAccountId: buyer,
            orderIds: ["ord_" + of],
            sourceContext: "checkout",
            sourceReferenceId: "chk_" + of,
            createdAt,
            ...(marked ? { creationProtocol: "record-before-send" } : {}),
          });
          if (intends || holds) await recordReservationHoldIntent(inc, { paymentId: id, intendedAt: createdAt });
          if (holds)
            await theirs.credit.placeSpendHold!(
              { paymentId: id, buyerAccountId: buyer, currencyCode: "usd", requestedAmount: "5.00", expiresAt: null },
              context,
            );
          return id;
        };
        await announce("bare", 40);
        await announce("unheld", 39, { intends: true });
        await announce("heldcredit", 38, { holds: true });
        await announce("young", 10, { holds: true });
        await announce("unmarked", 37, { marked: false });
        expect(await pay("begun", lost)).toBe("payment_creation_in_progress");
        await inc.query(
          "UPDATE payments_payment_creation_reservations SET created_at=created_at-interval '1 hour' WHERE payment_id=$1",
          [known("begun").id],
        );
        await inc.query("DELETE FROM payments_provider_operations");
        await again("d-announced");
        await again("d-none");
        await forget();
        // One that is begun after all, while the job waits for whoever has it in hand.
        const begun = await announce("begunsince", 40, { holds: true });
        await prepare();
        const sinceBegun: string[] = [];
        for (const [db, pass] of [
          [native, () => probe()],
          [inc, () => incumbent(theirs)],
        ] as const) {
          const { ran } = await withPgTransaction(db, async (busy) => {
            await busy.query("SELECT FROM payments_payment_creation_reservations WHERE payment_id=$1 FOR UPDATE", [
              begun,
            ]);
            const ran = pass();
            await waits();
            await createPostgresEventStore({ pool: db }).appendToStream({
              streamId: "payments.payment-" + begun,
              expectedVersion: "any",
              context,
              events: [{ eventType: "payments.payment-begun", payload: {} }],
            });
            return { ran };
          });
          sinceBegun.push(await ran);
        }
        note("d-begun-since", ...sinceBegun);
        await parity();
        await forget();
        // Settlement cannot be asked to give the credit back. An operator is told after the third time.
        const wallet = "event_store_streams";
        const withoutWallets = async (work: () => Promise<void>) => {
          for (const db of [wallets, otherWallets]) await db.query(`ALTER TABLE ${wallet} RENAME TO gone`);
          await work();
          for (const db of [wallets, otherWallets]) await db.query(`ALTER TABLE gone RENAME TO ${wallet}`);
        };
        await announce("owing", 40, { holds: true });
        await announce("free", 39);
        await prepare();
        await withoutWallets(async () => {
          for (const tag of ["d-owing", "d-owing-twice", "d-owing-thrice", "d-owing-still"]) {
            await comeDue();
            await both(tag);
          }
        });
        await comeDue();
        await both("d-given-back");
        await forget();
        console.info("d: announced payments");

        // Payments that Stripe was asked to create, and whose answer nobody heard. It is asked again with the same
        // key, and what it made is looked for only when that does not say.
        const recreate = async (tag: string) => {
          // Those that are settled since are not looked at again.
          await project(theirs);
          await inc.query("DELETE FROM payments_payment_pages");
          await again(tag);
        };
        const madeSession = (of: string): Script => ({ ["CREATE " + of]: [open(of)] });
        const bought = (of: string): Script => ({
          ...settles(of),
          ["CREATE " + of]: [shows(of, "complete", "paid", { payment_intent: "pi_" + of })],
        });
        const madeIntent = (of: string, status: string): Script => ({ ["CREATE " + of]: [stands(of, status)] });
        /** Stripe has it, and says so to whoever looks for it. */
        const foundIntent = (of: string, status: string, more?: More): Script => ({
          ["FIND " + of]: [found(of, status, more)],
          ["GET pi_" + of]: [stands(of, status, more)],
        });
        /** Stripe has nothing of it, and answers so when it is asked for it again. */
        const unmade = (of: string, reply: Reply): Script => ({
          ["FIND " + of]: [finds()],
          ["CREATE " + of]: [reply],
        });
        for (const id of ["made", "bought", "absent"]) await begin(id);
        await begin("pair", { others: ["pairtwo"] });
        await begin("bank", { paymentMethodCategory: "bank-account" });
        await begin("risky", { total: 250, clientRiskContext: { ipAddress: "192.0.2.1", userAgent: "fixture" } });
        await begin("keeps", { isGuestCheckout: false, savePaymentMethodForFuture: true });
        for (const id of ["credited", "spent"]) await begin(id, { credit: "10.00" });
        // The request that began them may still be waiting.
        await prepare(false);
        await both("e-young");
        const anew = ["absent", "pair", "bank", "risky", "keeps"];
        stripe.says({
          ...madeSession("made"),
          ...madeSession("credited"),
          ...bought("bought"),
          ...bought("spent"),
          ...Object.fromEntries(anew.map((of) => ["CREATE " + of, [open(of)]])),
        });
        await recreate("e-sessions");
        await tellSettlement("spent");
        await recreate("e-spent");
        await forget();

        const agents = await saved("agents", {
          confirmationExperience: "off-session-token",
          consentId: "consent_agents",
          agentGrantId: "grant_agents",
        });
        for (const id of ["cardmade", "cardpaid", "cardnew", "cardrefused", "carddeclined", "cardfound"])
          await begin(id, card);
        await begin("cardcredit", { ...card, credit: "10.00" });
        await begin("cardagents", agents);
        const asks = { next_action: { type: "redirect_to_url", redirect_to_url: { url: "https://bank.test/check" } } };
        stripe.says({
          ...madeIntent("cardmade", "processing"),
          ...madeIntent("cardpaid", "succeeded"),
          ...unmade("cardnew", stands("cardnew", "requires_action", asks)),
          ...foundIntent("cardrefused", "requires_payment_method", refusedCard),
          "CREATE cardrefused": [refusal(500)],
          ...unmade("carddeclined", declines("carddeclined")),
          ...unmade("cardcredit", declines("cardcredit")),
          ...foundIntent("cardfound", "processing"),
          "CREATE cardfound": [refusal(500)],
          ...unmade("cardagents", stands("cardagents", "processing")),
        });
        await recreate("e-cards");
        await forget();

        // The answer to the request, or what is found, is of other money than was asked for. Nothing is recorded of
        // it, and the next pass asks with the same key again. A cancellation that names no amount counts.
        const others = ["othershort", "othereuros", "otherended", "otherendedeuros"];
        for (const id of [...others, "otherblank", "otherfound"]) await begin(id, card);
        const answersWith = (of: string, status: string, more: More): Script => ({
          ...foundIntent(of, status, more),
          ["CREATE " + of]: [stands(of, status, more)],
        });
        stripe.says({
          ...answersWith("othershort", "succeeded", { amount_received: 1 }),
          ...answersWith("othereuros", "succeeded", { currency: "eur" }),
          ...answersWith("otherended", "canceled", { amount: 1 }),
          ...answersWith("otherendedeuros", "canceled", { currency: "eur" }),
          ...answersWith("otherblank", "canceled", { amount: null }),
          ...answersWith("otherfound", "canceled", { amount: 1 }),
          ...foundIntent("otherfound", "processing"),
        });
        await recreate("e-other-money");
        stripe.says({
          ...madeIntent("othershort", "succeeded"),
          ...madeIntent("othereuros", "succeeded"),
          ...madeIntent("otherended", "canceled"),
          ...madeIntent("otherendedeuros", "canceled"),
        });
        await recreate("e-other-money-twice");
        await forget();

        // Stripe cannot take some of them as they are, and cannot be heard about others. An operator is told after
        // the third time.
        for (const id of ["bad", "broken", "cutoff"]) await begin(id);
        for (const id of ["cardbad", "cardcut"]) await begin(id, card);
        // What can be sent again may have been taken the first time, so a request that is called invalid now does not
        // end it.
        const invalid = refusal(400, { type: "invalid_request_error" });
        const fails400 = {
          "CREATE bad": [invalid],
          "CREATE broken": [refusal(500)],
          ...unmade("cardbad", invalid),
        };
        stripe.says({ ...fails400, "CREATE cutoff": [lost], ...unmade("cardcut", lost) });
        await recreate("e-failing");
        await recreate("e-failing-twice");
        stripe.says({
          ...fails400,
          ...madeSession("cutoff"),
          ...foundIntent("cardcut", "processing"),
          "CREATE cardcut": [lost],
        });
        await recreate("e-failing-thrice");
        await recreate("e-failing-still");
        await forget();

        // What a buyer or an agent confirmed is sent once and only ever looked for.
        const inline = { confirmationTokenId: "ctoken_fixture" };
        const agentic = {
          agenticPayment: { kind: "stripe-shared-payment-token", sharedPaymentGrantedToken: "spt_fixture" } as const,
        };
        for (const id of ["inline", "inlinelost"]) await begin(id, inline);
        for (const id of ["agentic", "agenticlost"]) await begin(id, agentic);
        stripe.says({
          ...foundIntent("inline", "succeeded"),
          ...foundIntent("agentic", "processing"),
          "FIND inlinelost": [finds()],
          "FIND agenticlost": [finds()],
        });
        await recreate("e-sent-once");
        await forget();

        // A new card whose request stopped before it was marked as sent was never sent, and ends without Stripe being
        // asked. Whatever may have been sent stays open, with its credit, until Stripe says what became of it.
        const stops = () => theirs.over(stopping(inc, "SET inline_dispatched_at"));
        for (const [id, credit] of [
          ["unsent", "0.00"],
          ["unsentcredit", "10.00"],
        ] as const) {
          expect(await pay(id, stands(id, "succeeded"), { ...inline, credit, over: stops() }), id).toBe(
            "payment_start_ambiguous",
          );
          expect(said(requested), id).toMatch(/GET ctoken_fixture$/u);
        }
        await begin("inlinecredit", { ...inline, credit: "10.00" });
        const answered = {
          inlinekey: { type: "idempotency_error" },
          inlinenamed: {
            type: "invalid_request_error",
            payment_intent: { id: "pi_inlinenamed", status: "requires_payment_method" },
          },
          inlineblank: {},
        };
        for (const [id, more] of Object.entries(answered))
          expect(await pay(id, refusal(400, more), inline), id).toBe("payment_start_ambiguous");
        // Stripe called these invalid, once, and made no payment. The request ends them by itself.
        for (const [id, credit] of [
          ["inlinebad", "0.00"],
          ["inlinebadcredit", "10.00"],
        ] as const)
          expect(await pay(id, invalid, { ...inline, credit }), id).toBe("payment_creation_rejected");
        const marked = await all(
          inc,
          "SELECT payment_id FROM payments_provider_operations WHERE inline_dispatched_at IS NULL ORDER BY 1",
        );
        expect(marked.map(({ payment_id }) => named(String(payment_id))).sort()).toEqual(["unsent", "unsentcredit"]);
        // The requests may still be under way.
        await prepare(false);
        await both("e-one-request-young");
        stripe.says({
          "FIND inlinecredit": [finds()],
          "FIND inlinekey": [finds()],
          "FIND inlineblank": [finds()],
          ...foundIntent("inlinenamed", "requires_payment_method", refusedCard),
        });
        for (const tag of ["e-one-request", "e-one-request-twice", "e-one-request-thrice"]) await recreate(tag);
        await forget();

        // The job ends one while its request still reads the card. The request then sends nothing.
        await prepare();
        const passes: string[] = [];
        running = ours;
        const late = await pay("inlinelate", stands("inlinelate", "succeeded"), {
          ...inline,
          credit: "10.00",
          on: ours,
          token: async () => {
            await age(ours);
            passes.push(await probe());
          },
        });
        note("e-late-request", ...passes, late, said(requested), await news());
        await forget();

        // Wallet credit pays for all of these, so Stripe is asked nothing.
        expect(await pay("allcredit", undefined, { credit: "25.00" })).toBe("captured");
        const forgetful = theirs.over(losing(inc, "INSERT INTO payments_provider_idempotency_keys"));
        expect(await pay("creditlost", undefined, { credit: "25.00", over: forgetful })).toBe(
          "payment_creation_in_progress",
        );
        await recreate("e-credit");
        await tellSettlement("allcredit", "creditlost");
        await recreate("e-credit-settled");
        await forget();

        // The buyer took the card away, and the agent may not use it any more.
        const removed = await saved("removed");
        await begin("cardremoved", removed);
        await saved("removed", { readiness: "removed", removedAt: new Date().toISOString() });
        const revoked = await saved("revoked", {
          confirmationExperience: "off-session-token",
          consentId: "consent_revoked",
          agentGrantId: "grant_revoked",
        });
        await begin("cardrevoked", revoked);
        const revokedAt = new Date().toISOString();
        await recordRevokedAgentGrant(inc, { accountId: buyer, agentGrantId: "grant_revoked", revokedAt });
        stripe.says({ "FIND cardremoved": [finds()], "FIND cardrevoked": [finds()] });
        await recreate("e-not-again");
        await forget();

        // Stripe no longer knows the key of these, so they are only looked for: every session of that time is read,
        // and one is taken only when it is certainly this payment's. One that an evidence window was open for is
        // that window's to repeat.
        const aged = ["oldopen", "oldpaid", "oldexpired", "oldnone", "oldtwice", "oldshort", "olddown"];
        for (const id of [...aged, "windowmade"]) await begin(id);
        await begin("oldcard", card);
        const recorded = (of: string, field: string, value: unknown) =>
          inc.query(
            "UPDATE event_store_events SET payload=jsonb_set(payload,$2::text[],$3::jsonb) WHERE stream_id=$1",
            ["payments.payment-" + known(of).id, [field], JSON.stringify(value)],
          );
        const longAgo = (of: string) =>
          recorded(of, "providerRequestedAt", new Date(Date.now() - 16 * 60_000).toISOString());
        for (const id of [...aged, "oldcard"]) await longAgo(id);
        await recorded("windowmade", "window", {
          windowId: "a".repeat(32),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
        const asked = () => Math.floor(Date.now() / 1000) - 15 * 60;
        const listedAs = (of: string, more: More = {}) => session(of, "open", "unpaid", { created: asked(), ...more });
        stripe.says({
          SESSIONS: [
            {
              body: () => [
                ...["oldopen", "oldpaid", "oldexpired", "oldtwice", "oldshort", "olddown"].map((of) => listedAs(of)),
                listedAs("oldtwice", { id: "cs_oldtwicetwo" }),
              ],
            },
          ],
          "GET cs_oldopen": [open("oldopen")],
          ...settles("oldpaid"),
          "GET cs_oldexpired": [shows("oldexpired", "expired", "unpaid")],
          "GET cs_oldshort": [shows("oldshort", "open", "unpaid", { amount_total: 1 })],
          "GET cs_olddown": [refusal(500)],
          ...foundIntent("oldcard", "succeeded"),
        });
        await recreate("e-looked-for");
        await forget();

        // The request for a saved method names what may pay, and is sent again as it was. One that was recorded before
        // it did is sent again without that.
        const account = await saved("account", { paymentMethodCategory: "bank-account" });
        const bankAccount = { ...account, paymentMethodCategory: "bank-account" } as const;
        const create = () => requested.find(({ about }) => about.startsWith("CREATE "))!.wire.split(" ");
        const types = (body: string) =>
          [...new URLSearchParams(body)].filter(([field]) => field.startsWith("allowed_")).map(([, type]) => type);
        await begin("typedbank", bankAccount);
        expect(types(create()[3]!)).toEqual(["us_bank_account"]);
        await begin("typedcard", card);
        expect(types(create()[3]!)).toEqual(["card", "link"]);
        await begin("untyped", card);
        const [, endpoint, , typed] = create();
        const bodyText = typed!.replace(/&allowed_payment_method_types[^&]*/gu, "");
        expect(types(bodyText)).toEqual([]);
        await recorded(
          "untyped",
          "providerRequestDigest",
          await providerWriteDigest({
            accountScope: "platform",
            apiVersion: STRIPE_API_VERSION,
            bodyKind: "form",
            bodyText,
            connectedAccountReference: null,
            endpoint: endpoint!,
            method: "POST",
            target: null,
          }),
        );
        await inc.query(
          "UPDATE event_store_events SET payload=payload #- '{recipe,savedInstrument,paymentMethodCategory}' WHERE stream_id=$1",
          ["payments.payment-" + known("untyped").id],
        );
        stripe.says({
          ...madeIntent("typedbank", "processing"),
          ...madeIntent("typedcard", "succeeded"),
          ...madeIntent("untyped", "processing"),
        });
        await recreate("e-types");
        await forget();

        // Stripe calls the request for a saved method invalid. That ends its payment once Stripe also has none, and not
        // while the request that recorded it may still be on its way. A refusal without that reason ends it when
        // Stripe's search has had time enough to find one.
        await begin("refbank", { ...bankAccount, credit: "10.00" });
        for (const id of ["refcard", "refmade", "refdown", "refplain", "refyoung"]) await begin(id, card);
        await begin("refsession");
        const twoMinutesAgo = new Date(Date.now() - 2 * 60_000).toISOString();
        for (const id of ["refbank", "refcard", "refmade", "refdown", "refplain", "refsession"])
          await recorded(id, "providerRequestedAt", twoMinutesAgo);
        stripe.says({
          ...unmade("refbank", invalid),
          ...unmade("refcard", invalid),
          "CREATE refmade": [invalid],
          "FIND refmade": [found("refmade", "processing")],
          "CREATE refdown": [invalid],
          "FIND refdown": [refusal(503)],
          ...unmade("refplain", refusal(400)),
          ...unmade("refyoung", invalid),
          "CREATE refsession": [invalid],
        });
        await recreate("e-refused");
        const left = ["refdown", "refplain", "refyoung"];
        const none = Object.fromEntries(left.map((of) => ["FIND " + of, [finds()]]));
        const blockedFor = (minutes: number) =>
          inc.query(
            "UPDATE payments_provider_operations SET creation_replay_blocked_at=clock_timestamp()-make_interval(mins=>$1) WHERE creation_replay_blocked_at IS NOT NULL AND status='pending'",
            [minutes],
          );
        await blockedFor(119);
        stripe.says(none);
        await recreate("e-refused-long-ago");
        await blockedFor(121);
        stripe.says({ ...none, "FIND refdown": [refusal(503)] });
        await recreate("e-refused-longer-ago");
        await forget();

        // The API hears of them from Stripe while the job asks.
        await begin("hookmade");
        await begin("hookcard", card);
        const first = {
          hookmade: hears("checkout.session.completed", () => session("hookmade", "complete", "paid", { created })),
          hookcard: succeeds("hookcard"),
        };
        stripe.says({
          "CREATE hookmade": [{ ...open("hookmade"), first: first.hookmade }],
          "CREATE hookcard": [{ ...stands("hookcard", "succeeded"), first: first.hookcard }],
        });
        await recreate("e-webhooks");
        await forget();

        // Settlement cannot be told of one.
        await begin("unheard", { credit: "10.00" });
        stripe.says(madeSession("unheard"));
        await prepare();
        await withoutWallets(() => both("e-wallet-gone"));
        await recreate("e-wallet-back");
        await forget();
        console.info("e: creations");

        // What else was asked of Stripe for a payment, from before payments were recorded ahead of that.
        let earlier = 0;
        /** So long ago, and a second after the one before it: what is as old as another goes by its random name. */
        const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 + ++earlier * 1000).toISOString();
        const operate = (
          of: string,
          paymentId: string | null = known(of).id,
          operationKind = "payment-session-create",
        ) =>
          recordPaymentProviderOperationPending(inc, {
            operationKey: "payments:earlier:" + of,
            providerName: "stripe",
            operationKind,
            accountId: buyer,
            paymentId,
            idempotencyKey: "payments:earlier:" + of,
            createdAt: ago(60),
          });
        const operated = ["opopen", "oppaid", "opfails", "opgone", "opblank"];
        for (const id of operated) expect(await pay(id, open(id)), id).toBe("pending-confirmation");
        await begin("opbegun");
        for (const id of [...operated, "opbegun"]) await operate(id);
        expect(await pay("opcredit", undefined, { credit: "25.00" })).toBe("captured");
        await operate("opcredit", known("opcredit").id, "balance-credit-capture");
        await operate("opnone", null);
        await operate("opspace", " ");
        stripe.says({
          "GET cs_opopen": [open("opopen")],
          ...settles("oppaid"),
          "GET cs_opfails": [shows("opfails", "open", "unpaid", { payment_intent: "pi_opfails" })],
          "GET pi_opfails": [stands("opfails", "requires_payment_method", refusedCard)],
          "GET cs_opgone": [refusal(404)],
          "GET cs_opblank": [shows("opblank", "complete", "paid", { id: "cs_other" })],
        });
        // None of the payments themselves is due yet.
        await prepare(false);
        await both("f-payments");
        // The one that failed was paid after all, which both parts of a pass hear.
        await operate("opfailed", known("opfails").id);
        const paidSince: Script = { ...settles("opfails"), ...settles("opgone"), ...settles("opblank") };
        stripe.says(Object.fromEntries(Object.entries(paidSince).map(([about, says]) => [about, [...says, ...says]])));
        await prepare(false);
        await both("f-payments-twice");
        await forget();
        // Nobody recorded these payments, so nothing but Stripe's search can find them.
        const unknown = (of: string) => made.set(of, { id: createId("pay"), cents: 2603 });
        for (const id of ["adopt", "adoptpaid", "adoptfailed", "adoptended", "adoptnone", "adoptdown"]) {
          unknown(id);
          await operate(id);
        }
        stripe.says({
          "FIND adopt": [found("adopt", "processing")],
          "FIND adoptpaid": [found("adoptpaid", "succeeded")],
          "FIND adoptfailed": [found("adoptfailed", "requires_payment_method", refusedCard)],
          "FIND adoptended": [found("adoptended", "canceled")],
          "FIND adoptnone": [finds()],
          "FIND adoptdown": [refusal(500)],
        });
        await prepare(false);
        await both("f-unrecorded");
        await forget();
        console.info("f: earlier operations");

        // Refunds of payments that Stripe warned of.
        type Owed = Readonly<{
          target?: string;
          then?: "issued" | "failed";
          hours?: number;
          more?: More;
          /** Whether the payment was made, or only its refund is known. */
          paid?: boolean;
          kind?: "early-fraud-refund" | "refund-effect";
        }>;
        /** Stripe is to give back 5.00 of the payment for the order `of`, which it knows as `target`. */
        const owes = async (
          of: string,
          { target = "pi_" + of, then, hours = 0, more = {}, paid, kind = "early-fraud-refund" }: Owed = {},
        ) => {
          if (paid) expect(await pay(of, stands(of, "succeeded"), card), of).toBe("captured");
          else unknown(of);
          const at = ago(hours * 60 + 10);
          const requested = {
            refundId: "rfd_" + of,
            paymentId: known(of).id,
            orderIds: ["ord_" + of, "ord_" + of + "two"],
            amount: "5.00",
            currencyCode: "usd",
            reason: "Stripe early fraud warning issfr_" + of + ".",
            processorName: "stripe",
            ...more,
          };
          const ended = {
            issued: { ...requested, processorRefundReference: "re_" + of, processorStatus: "succeeded", issuedAt: at },
            failed: { ...requested, processorStatus: "failed", failureCode: null, failureMessage: null, failedAt: at },
          };
          await createPostgresEventStore({ pool: inc }).appendToStream({
            streamId: "payments.refund-rfd_" + of,
            expectedVersion: "any",
            context,
            events: [
              { eventType: "payments.refund-requested", payload: { ...requested, requestedAt: at } },
              ...(then ? [{ eventType: "payments.refund-" + then, payload: ended[then] }] : []),
            ],
          });
          await enqueueWebhookProviderOperation(inc, {
            key: "payments:refund:rfd_" + of,
            kind,
            providerName: "stripe",
            accountId: buyer,
            paymentId: known(of).id,
            targetReference: target,
            ...(kind === "refund-effect" ? { creationProtocol: RESERVE_BEFORE_SEND_PROTOCOL } : {}),
          });
          await inc.query("UPDATE payments_provider_operations SET created_at=$2 WHERE operation_key=$1", [
            "payments:refund:rfd_" + of,
            at,
          ]);
        };
        const gives = (of: string, reply: Reply = refunded(of)): Script => ({ ["REFUND rfd_" + of]: [reply] });
        for (const id of ["refnew", "refwaits", "refundone", "refdown", "reflost"]) await owes(id);
        await owes("refsession", { target: "cs_refsession" });
        await owes("refunpaid", { target: "cs_refunpaid" });
        await owes("refissued", { then: "issued" });
        await owes("refrefused", { then: "failed" });
        await owes("refold", { hours: 24 });
        await owes("refolder", { hours: 22 });
        await owes("refother", { more: { paymentId: "pay_other" } });
        await owes("refnever");
        await project(theirs);
        await inc.query("UPDATE event_store_events SET payload=payload-'reason' WHERE stream_id=$1", [
          "payments.refund-rfd_refnever",
        ]);
        stripe.says({
          ...gives("refnew"),
          ...gives("refwaits", { body: () => refund("refwaits", "pending") }),
          ...gives("refundone", { body: () => refund("refundone", "failed") }),
          ...gives("refdown", refusal(500)),
          ...gives("reflost", lost),
          "GET cs_refsession": [shows("refsession", "complete", "paid", { payment_intent: "pi_refsession" })],
          ...gives("refsession"),
          "GET cs_refunpaid": [open("refunpaid")],
          ...gives("refolder"),
        });
        await prepare();
        await both("g-refunds");
        // Whoever has one in hand keeps it for two minutes.
        await prepare(false);
        await both("g-in-hand");
        stripe.says({ ...gives("refdown"), ...gives("reflost"), "GET cs_refunpaid": [open("refunpaid")] });
        await prepare();
        await both("g-refunds-twice");
        await forget();

        // Refunds that an order's cancellation or a support case reserved before Stripe was asked for them.
        type Reserved = Owed & Readonly<{ support?: boolean; resumed?: number; credit?: string }>;
        const reserves = async (of: string, { support, resumed, credit, ...owed }: Reserved = {}) => {
          const reason = support
            ? `Support sup_${of}: platform-coverage remedy refund released.`
            : `Self-service purchase cancellation for order ord_${of}.`;
          await owes(of, { ...owed, kind: "refund-effect", more: { reason, ...owed.more } });
          // What of it goes back to the wallet, and not through Stripe.
          if (credit)
            await createPostgresEventStore({ pool: inc }).appendToStream({
              streamId: "payments.payment-" + known(of).id,
              expectedVersion: "any",
              context,
              events: [
                {
                  eventType: "payments.payment-refund-requested",
                  payload: {
                    paymentId: known(of).id,
                    refundId: "rfd_" + of,
                    orderIds: ["ord_" + of],
                    amount: "5.00",
                    balanceCreditRefundAmount: credit,
                    requestedAt: new Date().toISOString(),
                  },
                },
              ],
            });
          const [table, columns, values] = support
            ? [
                "support",
                "support_request_id,refund_effect_id,resolution_type,",
                "'sup_'||$1,'rfe_'||$1,'partial-refund',",
              ]
            : ["order_cancellation", "", ""];
          await inc.query(
            `INSERT INTO payments_${table}_refund_effects (${columns}order_id,payment_id,refund_id,status,created_at,updated_at)
              VALUES (${values}'ord_'||$1::text,$2,'rfd_'||$1,'processing',now(),now())`,
            [of, known(of).id],
          );
          if (resumed !== undefined)
            await inc.query(
              "UPDATE payments_provider_operations SET idempotency_key=operation_key||':resumed:'||$2 WHERE operation_key=$1",
              ["payments:refund:rfd_" + of, String(Date.now() - resumed * 3_600_000)],
            );
        };
        const answers = (of: string, status: string, more?: More) =>
          gives(of, { body: () => refund(of, status, more) });
        const deferred = {
          ...gives("effdown", refusal(500)),
          ...gives("effbusy", refusal(429, { code: "rate_limit" })),
          ...gives("effbroke", refusal(400, { code: "Not One", message: "Insufficient funds." })),
          ...gives("effdenied", refusal(403)),
          ...gives("effodd", refusal(400, { code: "resource_missing" })),
          ...gives("efflost", lost),
          ...gives("effgarbled", { body: "<html>" }),
          "GET cs_effunpaid": [open("effunpaid")],
          "GET cs_effaway": [refusal(500)],
        };
        for (const id of ["effcancel", "effwaits", "effconflict", "effrefused", "effundone", "effstopped"])
          await reserves(id);
        for (const id of ["effdown", "effbusy", "effbroke", "effdenied", "effodd", "efflost", "effgarbled"])
          await reserves(id);
        await reserves("effsupport", { support: true });
        await reserves("effwords", { support: true, more: { reason: "Support sup_effwords: 2 Market St" } });
        await reserves("effother", { more: { reason: "2 Market St" } });
        await reserves("effissued", { then: "issued" });
        await reserves("efffailed", { then: "failed", support: true });
        await reserves("effresumed", { then: "failed", hours: 30, resumed: 1 });
        await reserves("effresumedlong", { then: "failed", hours: 30, resumed: 24 });
        await reserves("effold", { hours: 24 });
        await reserves("effsession", { target: "cs_effsession" });
        await reserves("effunpaid", { target: "cs_effunpaid" });
        await reserves("effaway", { target: "cs_effaway" });
        await reserves("effpart", { paid: true, credit: "2.00" });
        await reserves("effwhole", { paid: true });
        await reserves("effnotits", { more: { paymentId: "pay_other" } });
        stripe.says({
          ...deferred,
          ...gives("effcancel"),
          ...answers("effwaits", "pending"),
          ...gives("effconflict", refusal(400, { type: "idempotency_error" })),
          ...gives("effrefused", refusal(400, { code: "charge_already_refunded" })),
          ...answers("effundone", "failed", { failure_reason: "expired_or_canceled_card" }),
          ...answers("effstopped", "canceled"),
          ...gives("effsupport"),
          ...gives("effwords"),
          ...gives("effother"),
          ...gives("effresumed"),
          "GET cs_effsession": [shows("effsession", "complete", "paid", { payment_intent: "pi_effsession" })],
          ...gives("effsession"),
          ...gives("effpart"),
          ...gives("effwhole"),
        });
        await prepare();
        await both("g-reserved");
        stripe.says(deferred);
        await prepare();
        await both("g-reserved-twice");
        await forget();

        // Refunds that Stripe has, and that nobody recorded as made since. Each is asked about, a few in a pass.
        const handedOver = async (of: string, hours: number, more: Reserved = { paid: true }) => {
          await reserves(of, { ...more, hours });
          await inc.query(
            "UPDATE payments_provider_operations SET status='succeeded',completed_at=created_at,updated_at=created_at WHERE operation_key=$1",
            ["payments:refund:rfd_" + of],
          );
        };
        for (const id of ["handgone", "handdone", "handwaits", "handless", "handfailed", "handdown"])
          await handedOver(id, 2);
        await handedOver("handpart", 2, { paid: true, credit: "2.00" });
        await handedOver("handaway", 25);
        await handedOver("handunpaid", 26, {});
        await handedOver("handsoon", 0);
        const holds = (of: string, status: string, more?: More): Script => ({
          ["LIST pi_" + of]: [listed(() => refund(of, status, more))],
        });
        stripe.says({
          "LIST pi_handgone": [listed(() => refund("handgone", "succeeded", { metadata: {} }))],
          ...holds("handdone", "succeeded"),
          ...holds("handwaits", "pending"),
          ...holds("handless", "succeeded", { amount: 400 }),
          ...holds("handfailed", "failed"),
          ...holds("handpart", "succeeded", { amount: 300 }),
          "LIST pi_handdown": [refusal(500)],
          "LIST pi_handaway": [refusal(500)],
        });
        await prepare();
        await both("g-handed-over");
        await forget();
        // Listed in another currency than ours, or in none, it does not answer for the refund.
        await handedOver("handcoin", 26);
        await handedOver("handeuro", 25);
        await handedOver("handyoung", 2);
        stripe.says({
          ...holds("handcoin", "succeeded", { currency: null }),
          ...holds("handeuro", "succeeded", { currency: "eur", amount: 400 }),
          ...holds("handyoung", "succeeded", { currency: "eur" }),
        });
        await prepare();
        await both("g-handed-over-unclear");
        await forget();
        for (let i = 10; i < 22; i++) await handedOver("handmany" + i, 25, {});
        // An operator sees no more than a hundred parked refunds and fifty of each kind that wait to be decided, and
        // none that wait for a bank to decide a dispute.
        await inc.query(
          `INSERT INTO payments_provider_operations
            (operation_key,provider_name,operation_kind,payment_id,idempotency_key,status,error_message,created_at,updated_at)
            SELECT 'payments:refund:rfd_parked'||i,'stripe','refund-effect',CASE WHEN i>1 THEN 'pay_parked'||i END,
              'payments:refund:rfd_parked'||i,'failed',CASE WHEN i>2 THEN 'Parked.' END,now()-i*interval '1 hour',now()-i*interval '1 hour'
            FROM generate_series(1,102) i`,
        );
        const waited =
          "jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('reason',CASE WHEN i>1 THEN 'It is behind.' END,'since',to_char(now() AT TIME ZONE 'UTC'-i*interval '5 minutes','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))))";
        await inc.query(
          `INSERT INTO payments_order_cancellation_refund_effects (order_id,payment_id,status,waiting_events,created_at,updated_at)
            SELECT 'ord_waits'||i,CASE WHEN i>3 THEN 'pay_waits'||i END,'awaiting-source',${waited},now(),now()
            FROM generate_series(1,5) i`,
        );
        await inc.query(
          `INSERT INTO payments_support_refund_effects
            (support_request_id,refund_effect_id,order_id,resolution_type,status,waiting_events,created_at,updated_at)
            SELECT 'sup_waits'||i,'rfe_waits'||i,'ord_supported'||i,'full-refund','awaiting-source',${waited},now(),now()
            FROM generate_series(1,52) i`,
        );
        const disputed =
          "jsonb_build_array(jsonb_build_object('reason','It is disputed.','awaits','dispute-outcome','since','2026-01-01T00:00:00.000Z'))";
        await inc.query(
          `INSERT INTO payments_order_cancellation_refund_effects (order_id,payment_id,status,waiting_events,created_at,updated_at)
            VALUES ('ord_disputed','pay_disputed','awaiting-source',${disputed},now(),now())`,
        );
        await inc.query(
          `INSERT INTO payments_support_refund_effects
            (support_request_id,refund_effect_id,order_id,resolution_type,status,waiting_events,created_at,updated_at)
            VALUES ('sup_disputed','rfe_disputed','ord_disputedtoo','full-refund','awaiting-source',${disputed},now(),now())`,
        );
        await prepare();
        await both("g-told");
        await forget();

        // Cards whose agent may not use them any more.
        const detaches = (of: string) =>
          enqueueWebhookProviderOperation(inc, {
            key: "payments:revoked-grant-detach:pm_" + of,
            kind: "revoked-grant-detach",
            providerName: "stripe",
            accountId: buyer,
            targetReference: "pm_" + of,
          });
        for (const id of ["attached", "detached", "unattached", "unread", "unheard", "unknown"]) await detaches(id);
        stripe.says({
          "GET pm_attached": [method("attached", "cus_buyer")],
          "POST pm_attached/detach": [method("attached", null)],
          "GET pm_detached": [method("detached", null)],
          "GET pm_unattached": [method("unattached", "cus_buyer")],
          "POST pm_unattached/detach": [refusal(500)],
          "GET pm_unread": [refusal(500)],
          "GET pm_unheard": [method("unheard", "cus_buyer")],
          "POST pm_unheard/detach": [lost],
          "GET pm_unknown": [refusal(404)],
        });
        await prepare();
        await both("g-cards");
        stripe.says({
          "GET pm_unattached": [method("unattached", "cus_buyer")],
          "POST pm_unattached/detach": [method("unattached", null)],
          "GET pm_unread": [method("unread", null)],
          "GET pm_unheard": [method("unheard", null)],
          "GET pm_unknown": [refusal(404)],
        });
        await prepare();
        await both("g-cards-twice");
        await forget();
        console.info("g: refunds and cards");

        // From here on the native job is on its own, and the incumbent does the same work in one pass.
        const alone = async (tag: string) => {
          running = ours;
          await comeDue([control]);
          const ran = await probe();
          note(tag, ran, said(stripe.asked()), await news());
        };
        /** Both came to the same, however often each of them looked. */
        const settled = async () => {
          for (const [mine, other] of [
            [native, inc],
            [wallets, otherWallets],
          ] as const) {
            const kept = [await rows(mine, since), await rows(other, since)];
            for (const tables of kept)
              for (const looked of ["payments_work_claims", "payments_reconciliation_runs"]) delete tables[looked];
            expect(kept[0]).toEqual(kept[1]);
          }
        };
        const follows = async (script: Script) => {
          running = theirs;
          stripe.says(script);
          await comeDue([otherControl]);
          expect(await incumbent(theirs)).not.toBe("failed");
          stripe.asked();
          await settled();
          await forget();
        };
        const lapse = () =>
          control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'").then(() => {});
        /** What a dead worker had in hand is anybody's again. */
        const lets = async () => {
          await lapse();
          await native.query("UPDATE payments_work_claims SET claim_expires_at=updated_at-interval '1 hour'");
        };
        /** A pass that dies while Stripe does what it is told, so that nobody hears what came of it. */
        const dies = async (tag: string, about: string, before: Script = {}) => {
          running = ours;
          await comeDue([control]);
          const started = { kill: () => {} };
          stripe.says({ ...before, [about]: [{ hangsUp: true, first: async () => started.kill() }] });
          const dying = start();
          started.kill = dying.kill;
          note(tag, await dying.receipt, said(stripe.asked()), await news());
          await lets();
        };
        await begin("killedmade");
        await prepare();
        await dies("h-creating", "CREATE killedmade");
        const killedMade = madeSession("killedmade");
        stripe.says(killedMade);
        await alone("h-created");
        await follows(killedMade);
        await owes("killedback");
        await reserves("killedeffect");
        await detaches("killed");
        await prepare();
        // What no pass came to yet goes first.
        await dies("h-refunding", "REFUND rfd_killedback");
        await dies("h-refunding-too", "REFUND rfd_killedeffect");
        await dies("h-detaching", "POST pm_killed/detach", { "GET pm_killed": [method("killed", "cus_buyer")] });
        const killedSince = {
          ...gives("killedback"),
          ...gives("killedeffect"),
          "GET pm_killed": [method("killed", null)],
        };
        stripe.says(killedSince);
        await alone("h-refunded-and-detached");
        await follows(killedSince);

        // Between the payment's database and the wallet's, whose stream somebody else has.
        const purse = "SELECT FROM event_store_streams WHERE stream_id='settlement.wallet-acc_buyer' FOR UPDATE";
        await begin("killedheld", { credit: "10.00" });
        await prepare();
        const killedHeld = madeSession("killedheld");
        stripe.says(killedHeld);
        await withPgTransaction(wallets, async (busy) => {
          await busy.query(purse);
          const dying = start();
          await waits();
          dying.kill();
          note("h-before-the-wallet", await dying.receipt, said(stripe.asked()), await news());
        });
        await lets();
        await alone("h-wallet-told");
        await follows(killedHeld);
        // And back, once Settlement gave the credit back and before Payments wrote that down.
        await announce("killedfree", 40, { holds: true });
        await prepare();
        await comeDue([control]);
        await withPgTransaction(native, async (reservation) => {
          const { dying } = await withPgTransaction(wallets, async (busy) => {
            await busy.query(purse);
            const dying = start();
            await waits();
            await reservation.query("SELECT FROM payments_payment_creation_reservations FOR UPDATE");
            return { dying };
          });
          const givenBack = "SELECT FROM event_store_events WHERE global_position>$1::bigint";
          await waits(async () => (await wallets.query(givenBack, [copied[1]])).rows.length > 0);
          dying.kill();
          note("h-after-the-wallet", await dying.receipt, await news());
        });
        await lets();
        const owed = "SELECT status,release_pending FROM payments_payment_creation_reservations";
        expect(await all(native, owed)).toEqual([{ status: "failed", release_pending: true }]);
        await alone("h-written-down");
        await follows({});
        console.info("h: killed");

        // A worker that lost its lease records what Stripe did for it, and does nothing more.
        const loses = async () => {
          if (running !== ours) return;
          await control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          await wait(2500);
        };
        await begin("stolen");
        await owes("stolenback");
        await owes("stolennext");
        await prepare();
        const stolen = {
          "CREATE stolen": [{ ...open("stolen"), first: loses }],
          ...gives("stolenback", { ...refunded("stolenback"), first: loses }),
          ...gives("stolennext"),
        };
        for (const tag of ["i-lost-creating", "i-lost-refunding", "i-kept"]) {
          stripe.says(stolen);
          await alone(tag);
          await control.query("DELETE FROM platform_control_leases");
        }
        await follows(stolen);

        // Two workers at once: the second one waits. Once the first one's lease ran out the second does what the
        // first one has not in hand, and Stripe is told everything once.
        const second = { receipt: "" };
        const meanwhile = (before: () => Promise<unknown>) => async () => {
          if (running !== ours) return;
          await before();
          second.receipt = await probe({ owner: "second-worker" });
          // Long enough for the first one to notice that it lost its lease, if it did.
          await wait(2500);
        };
        await begin("busymade");
        await prepare();
        const busyMade = (of: string, before: () => Promise<unknown> = async () => {}): Script => ({
          ["CREATE " + of]: [{ ...open(of), first: meanwhile(before) }],
          ...gives("busyback"),
        });
        stripe.says(busyMade("busymade"));
        await alone("i-first");
        note("i-second-waits", second.receipt);
        await follows(busyMade("busymade"));
        await begin("busyslow");
        await owes("busyback");
        await prepare();
        stripe.says(busyMade("busyslow", () => lapse().then(() => comeDue([control]))));
        await alone("i-first-too-slow");
        note("i-second-takes-over", second.receipt);
        await follows(busyMade("busyslow"));
        console.info("i: lost leases and two workers");

        // While an evidence window is open nobody has Stripe make a payment. Everything else goes on.
        const windows = [control, otherControl].map((c) => createPostgresEvidenceWindowRegistration(c));
        const inWindow = async (letter: string, work: () => Promise<void>) => {
          const windowId = letter.repeat(32);
          for (const window of windows) await window.open({ windowId, retentionSeconds: 3600 });
          await work();
          for (const window of windows) await window.close({ windowId, expectedVersion: 1 });
        };
        await begin("windowed");
        await begin("windowcard", card);
        await owes("windowback");
        await detaches("windowed");
        const during: Script = {
          "CREATE windowed": [open("windowed")],
          ...unmade("windowcard", stands("windowcard", "processing")),
          ...gives("windowback"),
          "GET pm_windowed": [method("windowed", "cus_buyer")],
          "POST pm_windowed/detach": [method("windowed", null)],
        };
        stripe.says(during);
        await prepare();
        await inWindow("a", () => both("j-open"));
        await recreate("j-closed");
        await forget();
        // One that Stripe made is found all the same.
        await begin("windowfound", card);
        stripe.says(foundIntent("windowfound", "processing"));
        await prepare();
        await inWindow("b", () => both("j-found"));
        await forget();
        console.info("j: evidence window");

        // Stripe takes longer than the job waits. Each part has its turn, the pass ends in time (one that did not
        // would say "drain unconfirmed"), and what it did not come to goes first the next time.
        for (const id of ["slowmade", "slowmadetwo", "slowmadethree"]) await begin(id);
        const slow = ["slowa", "slowb", "slowc", "slowd"];
        for (const id of slow) expect(await pay(id, stands(id, "processing"), card), id).toBe("pending-confirmation");
        for (const id of ["slowback", "slowbacktwo"]) await owes(id);
        const slowly = (first?: () => Promise<unknown>): Script => {
          const late = (reply: Reply): Reply => ({ ...reply, ...(first ? { first } : {}) });
          return {
            ...Object.fromEntries(
              ["slowmade", "slowmadetwo", "slowmadethree"].map((of) => ["CREATE " + of, [late(open(of))]]),
            ),
            ...Object.fromEntries(slow.map((of) => ["GET pi_" + of, [late(stands(of, "succeeded"))]])),
            ...gives("slowback", late(refunded("slowback"))),
            ...gives("slowbacktwo", late(refunded("slowbacktwo"))),
          };
        };
        await prepare();
        stripe.says(slowly(() => wait(12_000)));
        await alone("k-slow");
        await lets();
        stripe.says(slowly());
        await alone("k-next");
        console.info("k: slow answers");
        await forget();

        // Both workers know the job while one hands it to the other, and one of them runs each interval.
        for (const id of ["handone", "handtwo"])
          expect(await pay(id, stands(id, "processing"), card), id).toBe("pending-confirmation");
        const handed: Script = {
          "GET pi_handone": [stands("handone", "succeeded")],
          "GET pi_handtwo": [stands("handtwo", "processing")],
        };
        await prepare();
        stripe.says(handed);
        await alone("l-native");
        note("l-incumbent-waits", await incumbent(ours));
        await project(ours);
        await comeDue([control]);
        stripe.says({ "GET pi_handtwo": [stands("handtwo", "succeeded")] });
        note("l-incumbent", await incumbent(ours), said(stripe.asked()), await news());
        note("l-native-waits", await probe());
        await forget();
        console.info("l: handover and handback");

        // What it was paid is not what was asked for, or it was cancelled as another amount.
        for (const id of ["short", "euros", "endshort", "endeuros", "endblank"])
          expect(await pay(id, stands(id, "processing"), card), id).toBe("pending-confirmation");
        expect(await pay("shortly", open("shortly"))).toBe("pending-confirmation");
        stripe.says({
          "GET pi_short": [stands("short", "succeeded", { amount_received: 2602 })],
          "GET pi_euros": [stands("euros", "succeeded", { currency: "eur" })],
          "GET cs_shortly": [shows("shortly", "expired", "unpaid", { amount_total: 2604 })],
          "GET pi_endshort": [stands("endshort", "canceled", { amount: 2602 })],
          "GET pi_endeuros": [stands("endeuros", "canceled", { currency: "eur" })],
          "GET pi_endblank": [stands("endblank", "canceled", { amount: null, currency: "eur" })],
        });
        await again("m-mismatched");
        stripe.says({
          "GET pi_short": [stands("short", "succeeded")],
          "GET pi_euros": [stands("euros", "succeeded")],
          "GET cs_shortly": [shows("shortly", "expired", "unpaid")],
          "GET pi_endshort": [stands("endshort", "canceled")],
          "GET pi_endeuros": [stands("endeuros", "canceled")],
        });
        await again("m-matched");
        await forget();

        // A failed payment stays in sight for good, and says who bears its dispute once.
        expect(await pay("secfail", open("secfail"), { total: 250 })).toBe("pending-confirmation");
        const unauthenticated = {
          id: "ch_secfail",
          metadata: { three_d_secure_requested: "any" },
          payment_method_details: { card: { three_d_secure: { result: "failed" } } },
          outcome: { risk_level: "elevated" },
        };
        stripe.says({
          "GET cs_secfail": [shows("secfail", "open", "unpaid", { payment_intent: "pi_secfail" })],
          "GET pi_secfail": [
            stands("secfail", "requires_payment_method", { ...refusedCard, latest_charge: "ch_secfail" }),
          ],
          "GET ch_secfail": [{ body: unauthenticated }],
        });
        await again("m-unauthenticated");
        await again("m-unauthenticated-still");
        await forget();

        // Where the two part on purpose (README), the native job is looked at by itself: a payment the API heard of
        // while the job looked for it, one that was told of three times and is over now, and what is not confirmed.
        for (const id of ["oldhook", "fourth"]) await begin(id);
        await longAgo("oldhook");
        await inc.query("UPDATE payments_provider_operations SET creation_failures=3 WHERE payment_id=$1", [
          known("fourth").id,
        ]);
        const between = hears("checkout.session.completed", () => session("oldhook", "complete", "paid", { created }));
        await prepare();
        stripe.says({ SESSIONS: [{ first: between, body: () => [] }], "CREATE fourth": [open("fourth")] });
        await alone("n-creations");
        await forget();
        expect(await pay("shortop", stands("shortop", "processing"), card)).toBe("pending-confirmation");
        await operate("shortop");
        await operate("evidence", createId("pay"), "dispute-evidence-submit");
        await detaches("stays");
        await prepare();
        stripe.says({
          "GET pi_shortop": Array(2).fill(stands("shortop", "succeeded", { amount_received: 2602 })),
          "GET pm_stays": [method("stays", "cus_buyer")],
          "POST pm_stays/detach": [method("stays", "cus_buyer")],
        });
        await alone("n-operations");
        const standing = await all(
          native,
          "SELECT operation_key,status FROM payments_provider_operations WHERE creation_protocol IS NULL ORDER BY 1",
        );
        note(
          "n-operations-left",
          ...standing.map(
            ({ operation_key, status }) => String(operation_key).split(":").at(-1) + "=" + String(status),
          ),
        );
        await forget();
        console.info("n: where they part");

        // Disputes whose report never arrived are taken in from Stripe's own list, each once and under its own name.
        for (const id of ["lookpaid", "looktold", "lookbad"])
          expect(await pay(id, stands(id, "processing"), card), id).toBe("pending-confirmation");
        expect(await pay("lookelse", open("lookelse"))).toBe("pending-confirmation");
        stripe.says({
          ...Object.fromEntries(
            ["lookpaid", "looktold", "lookbad"].map((of) => ["GET pi_" + of, [stands(of, "succeeded")]]),
          ),
          ...settles("lookelse"),
        });
        await again("o-paid");
        const reportedAt = Math.floor(Date.now() / 1000);
        const report = (of: string, change: string, status: string, hoursAgo: number, more: More = {}) => ({
          id: `evt_${of}_${change}`,
          object: "event",
          type: "charge.dispute." + change,
          created: reportedAt - hoursAgo * 3600,
          data: {
            object: {
              id: "dp_" + of,
              object: "dispute",
              charge: "ch_" + of,
              payment_intent: "pi_" + of,
              amount: known(of).cents,
              currency: "usd",
              status,
              reason: "fraudulent",
              balance_transactions: [{ fee: 1500, currency: "usd" }],
              ...more,
            },
          },
        });
        type Reported = ReturnType<typeof report>;
        const reports = (reports: readonly Reported[], isAll = true): Reply => ({
          body: { object: "list", has_more: !isAll, data: [...reports].sort((a, b) => b.created - a.created) },
        });
        /** Stripe was last asked for them more than an hour ago. */
        const hourLater = () =>
          inc.query(
            "UPDATE payments_reconciliation_runs SET completed_at=completed_at-interval '2 hours' WHERE kind='processor-dispute-reports'",
          );
        const looks = async (tag: string, script: Script) => {
          await hourLater();
          await prepare();
          stripe.says(script);
          await both(tag);
        };
        // Stripe has the payment, and it names none of ours.
        const elsewhere = (of: string) => stands(of, "succeeded", { metadata: {} });
        const funding = createId("wfp");
        await createPostgresEventStore({ pool: inc }).appendToStream({
          streamId: "payments.wallet-funding-" + funding,
          expectedVersion: 0,
          context,
          events: [
            {
              eventType: "payments.wallet-funding-quoted",
              payload: {
                fundingId: funding,
                accountId: buyer,
                requestedAmount: "25.00",
                feeAmount: "1.03",
                grossAmount: "26.03",
                currencyCode: "usd",
                quoteFingerprint: "ab".repeat(32),
                quotedAt: "2026-12-01T09:59:00.000Z",
                savedInstrumentId: null,
              },
            },
            {
              eventType: "payments.wallet-funding-created",
              payload: { processorPaymentReference: "pi_lookbalance", processorRedirectUrl: null },
            },
            { eventType: "payments.wallet-funding-captured", payload: { occurredAt: "2026-12-01T10:00:00.000Z" } },
          ],
        });
        await inc.query(
          `INSERT INTO payments_wallet_funding_pages (funding_id,account_id,state,status,processor_payment_reference,last_stream_version,updated_at)
            VALUES ($1,$2,$3::jsonb,'captured','pi_lookbalance',3,'2026-12-01T10:00:00Z')`,
          [funding, buyer, JSON.stringify({ fundingId: funding })],
        );
        // One that the webhook has already told of is left out before anything is asked.
        const told = report("looktold", "created", "needs_response", 5);
        stripe.says({});
        running = theirs;
        await hears(told.type, () => told.data.object, told)();
        const listing = [
          report("lookpaid", "created", "needs_response", 6),
          report("lookpaid", "closed", "lost", 2),
          told,
          report("lookbad", "created", "needs_response", 4, { amount: null }),
          report("lookelse", "created", "needs_response", 4),
          report("lookbalance", "created", "needs_response", 3),
          report("lookbalance", "closed", "won", 1),
          report("looksoon", "created", "needs_response", 1),
          report("lookgone", "created", "needs_response", 48),
          report("looklost", "created", "needs_response", 49),
        ];
        const whose: Script = {
          "GET pi_lookelse": [stands("lookelse", "succeeded")],
          "GET cs_lookelse": [shows("lookelse", "complete", "paid", { payment_intent: "pi_another" })],
          "GET pi_looksoon": [elsewhere("looksoon")],
          "GET pi_lookgone": [elsewhere("lookgone")],
          "GET pi_looklost": [refusal(404)],
        };
        await looks("o-first", { [LOOKS]: [reports(listing)], ...whose });
        // Within the hour nobody asks again. After it, only what is still open is looked at.
        await prepare();
        stripe.says({ [LOOKS]: [reports(listing)] });
        await both("o-within-the-hour");
        await looks("o-again", { [LOOKS]: [reports(listing)], ...whose });
        // Without a list the next pass asks again at once.
        for (const [tag, reply] of [
          ["down", refusal(500)],
          ["cut", lost],
          ["garbled", { body: "<html>" }],
          ["no-list", { body: { object: "list", has_more: false } }],
          ["no-end", { body: { object: "list", data: [] } }],
          ["stuck", { body: { object: "list", has_more: true, data: [] } }],
        ] as const satisfies readonly (readonly [string, Reply])[])
          await looks("o-" + tag, { [LOOKS]: [reply] });
        await prepare();
        stripe.says({ [LOOKS]: [reports([])] });
        await both("o-back");
        // Stripe has more pages than are read, and more reports are new than one lookup takes in.
        const many = Array.from({ length: 5 }, (_, page) =>
          Array.from({ length: 5 }, (_, i) =>
            report(`lookmany${page}${i}`, "created", "needs_response", 30 + page * 5 + i),
          ),
        );
        const lastOf = (page: number) => many[page]!.at(-1)!.id;
        await hourLater();
        await prepare();
        stripe.says({
          [LOOKS]: [reports(many[0]!, false)],
          ...Object.fromEntries(
            many.slice(1).map((page, i) => [`${LOOKS} after ${lastOf(i)}`, [reports(page, false)]]),
          ),
          ...Object.fromEntries(
            many.flat().map(({ id }) => {
              const of = id.replace(/^evt_|_created$/gu, "");
              return ["GET pi_" + of, [elsewhere(of)]];
            }),
          ),
        });
        // Which of them have their turn depends on the hour.
        running = ours;
        const ran = await probe();
        const lookedUp = stripe.asked();
        running = theirs;
        expect(await incumbent(theirs)).toBe("0 0 0 0 0");
        const pagesRead = said(lookedUp.filter(({ about }) => about.startsWith(LOOKS)));
        note("o-many", ran.split(" ").slice(0, 4).join(" "), ran.split("=dispute-of-no-payment").length - 1, pagesRead);
        expect(wires(lookedUp)).toEqual(wires(stripe.asked()));
        await parity();
        await forget();
        console.info("o: disputes whose report never arrived");

        // Facts nobody can read keep only their own payment open, and so does somebody who will not let go of it.
        for (const id of ["odd", "locked", "free"].map((id) => "facts" + id))
          expect(await pay(id, stands(id, "processing"), card), id).toBe("pending-confirmation");
        await createPostgresEventStore({ pool: inc }).appendToStream({
          streamId: "payments.payment-" + known("factsodd").id,
          expectedVersion: "any",
          context,
          events: [{ eventType: "payments.payment-lost", payload: {} }],
        });
        stripe.says({
          "GET pi_factslocked": [stands("factslocked", "succeeded")],
          "GET pi_factsfree": [stands("factsfree", "succeeded")],
        });
        await prepare();
        await withPgTransaction(native, async (busy) => {
          await busy.query("SELECT FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [
            "payments.payment-" + known("factslocked").id,
          ]);
          await alone("m-facts");
        });
        await alone("m-facts-unlocked");
        // Neither runtime does anything without one of its tables.
        for (const table of ["payments_payment_creation_reservations", "payments_provider_operations"]) {
          for (const db of [native, inc]) await db.query(`ALTER TABLE ${table} RENAME TO gone`);
          await comeDue();
          note("m-without-" + table.split("_").at(-1), await probe(), await incumbent(theirs), said(stripe.asked()));
          for (const db of [native, inc]) await db.query(`ALTER TABLE gone RENAME TO ${table}`);
        }
        console.info("m: what it leaves alone");
      });
      // Every request named the account and the version of the API, and said nothing else.
      expect([...stripe.headers]).toEqual([
        `Basic ${Buffer.from(key + ":").toString("base64")} application/x-www-form-urlencoded ${STRIPE_API_VERSION}`,
      ]);
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await stripe.close();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native job read as unsettled, left nothing open of and recorded something of, and why each other one is
// still open; what the incumbent counted, where both look the same way; what the native job asked Stripe; and the
// facts it recorded.
const RECEIPTS = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "a-again=not due | not due |  | ",
  "a-shorter=not due",
  "b-not-yet=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "b-first=ran 25 9 9 waits=still-pending blank=still-pending gone=missing-at-stripe down=stripe-unavailable busy=stripe-busy cut=stripe-unreachable garbled=no-result renamed=no-result foreign=payment-mismatch half=missing-at-stripe moving=still-pending odd=still-pending mangled=stripe-unreadable other=reference-mismatch strange=no-result theirs=payment-mismatch | 25 9 0 0 16 | GET cs_paid, GET pi_paid, GET ch_paid, GET cs_settling, GET pi_settling, GET cs_refused, GET pi_refused, GET cs_expired, GET cs_waits, GET cs_blank, GET cs_gone, GET cs_down, GET cs_busy, GET cs_cut, GET cs_garbled, GET cs_renamed, GET cs_foreign, GET cs_half, GET pi_half, GET cs_secured, GET pi_secured, GET ch_secured, GET pi_taken, GET ch_taken, GET pi_held, GET pi_declined, GET pi_ended, GET pi_moving, GET pi_odd, GET pi_mangled, GET pi_other, GET ch_other, GET pi_strange, GET pi_theirs, GET ch_theirs | paid+captured settling+authorized refused+failed expired+cancelled secured+captured secured+liability-shift-recorded taken+captured held+authorized declined+failed ended+cancelled",
  "b-second=ran 20 19 18 strange=still-pending | 20 18 0 0 1 | GET cs_settling, GET pi_settling, GET ch_settling, GET cs_waits, GET pi_waits, GET ch_waits, GET cs_blank, GET cs_refused, GET pi_refused, GET ch_refused, GET cs_gone, GET pi_gone, GET ch_gone, GET cs_down, GET pi_down, GET ch_down, GET cs_busy, GET pi_busy, GET ch_busy, GET pi_declined, GET cs_cut, GET pi_cut, GET ch_cut, GET cs_garbled, GET pi_garbled, GET ch_garbled, GET cs_renamed, GET pi_renamed, GET ch_renamed, GET cs_foreign, GET pi_foreign, GET ch_foreign, GET cs_half, GET pi_half, GET ch_half, GET pi_held, GET ch_held, GET pi_moving, GET pi_odd, GET pi_mangled, GET ch_mangled, GET pi_other, GET ch_other, GET pi_strange, GET pi_theirs, GET ch_theirs | settling+captured waits+captured blank+cancelled refused+captured gone+captured down+captured busy+captured cut+captured garbled+captured renamed+captured foreign+captured half+captured held+captured moving+cancelled odd+failed mangled+captured other+captured theirs+captured",
  "b-third=ran 3 3 2 | 3 2 0 0 0 | GET pi_strange, GET ch_strange, GET pi_declined, GET pi_odd | strange+captured declined+cancelled",
  "b-fourth=ran 1 0 0 odd=stripe-unavailable | 1 0 0 0 1 | GET pi_odd | ",
  "c-webhooks=ran 7 5 1 hookend=cancelled-after-capture hookgone=captured-after-cancel | 7 1 0 0 2 | GET pi_hookpaid, GET pi_hooksame, GET ch_hooksame, GET pi_hookfail, GET pi_hookfail, GET pi_hookend, GET pi_hooklate, GET pi_hooklate, GET ch_hooklate, GET pi_hookgone, GET ch_hookgone, GET cs_hookopen | hookpaid+captured hooksame+captured hookfail+failed hookend+captured hooklate+failed hooklate+captured hookgone+cancelled hookopen+captured",
  "d-announced=ran 3 3 3 | 0 0 0 0 0 |  | wallet-acc_buyer+spend-hold-retired wallet-acc_buyer+spend-hold-released",
  "d-none=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "d-begun-since=ran 1 1 0 | 0 0 0 0 0",
  "d-owing=ran 2 1 1 owing=wallet-unavailable | 0 0 0 0 0 |  | ",
  "d-owing-twice=ran 1 0 0 owing=wallet-unavailable | 0 0 0 0 0 |  | ",
  "d-owing-thrice=ran 1 0 0 owing=wallet-unavailable | 0 0 0 0 1 |  | ",
  "d-owing-still=ran 1 0 0 owing=wallet-unavailable | 0 0 0 0 1 |  | ",
  "d-given-back=ran 1 1 1 | 0 0 0 0 0 |  | wallet-acc_buyer+spend-hold-released",
  "e-young=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "e-sessions=ran 9 8 8 spent=wallet-not-settled | 0 0 9 8 0 | CREATE made, CREATE bought, CREATE absent, CREATE pair, CREATE bank, CREATE risky, CREATE keeps, CREATE credited, CREATE spent | made+provider-session-attached made+created bought+provider-session-attached bought+created bought+captured absent+provider-session-attached absent+created pair+provider-session-attached pair+created bank+provider-session-attached bank+created risky+provider-session-attached risky+created keeps+provider-session-attached keeps+created credited+provider-session-attached credited+created spent+provider-session-attached spent+created spent+captured wallet-acc_buyer+spend-hold-expiry-set",
  "e-spent=ran 1 1 0 | 0 0 1 1 0 |  | ",
  "e-cards=ran 8 8 8 | 0 0 8 8 0 | CREATE cardmade, CREATE cardpaid, CREATE cardnew, CREATE cardrefused, FIND cardrefused, CREATE carddeclined, CREATE cardfound, FIND cardfound, CREATE cardcredit, CREATE cardagents | cardmade+provider-session-attached cardmade+created cardpaid+provider-session-attached cardpaid+created cardpaid+captured cardnew+provider-session-attached cardnew+created cardrefused+provider-session-attached cardrefused+created cardrefused+failed carddeclined+provider-rejected cardfound+provider-session-attached cardfound+created cardcredit+provider-rejected cardagents+provider-session-attached cardagents+created wallet-acc_buyer+spend-hold-released",
  "e-other-money=ran 6 2 2 othershort=creation-unclear othereuros=creation-unclear otherended=creation-unclear otherendedeuros=creation-unclear | 0 0 6 2 0 | CREATE othershort, FIND othershort, GET ch_othershort, CREATE othereuros, FIND othereuros, GET ch_othereuros, CREATE otherended, FIND otherended, CREATE otherendedeuros, FIND otherendedeuros, CREATE otherblank, CREATE otherfound, FIND otherfound | otherblank+provider-session-attached otherblank+created otherblank+cancelled otherfound+provider-session-attached otherfound+created",
  "e-other-money-twice=ran 4 4 4 | 0 0 4 4 0 | CREATE othershort, CREATE othereuros, CREATE otherended, CREATE otherendedeuros | othershort+provider-session-attached othershort+created othershort+captured othereuros+provider-session-attached othereuros+created othereuros+captured otherended+provider-session-attached otherended+created otherended+cancelled otherendedeuros+provider-session-attached otherendedeuros+created otherendedeuros+cancelled",
  "e-failing=ran 5 0 0 bad=creation-refused broken=creation-uncertain cutoff=creation-uncertain cardbad=creation-refused cardcut=creation-uncertain | 0 0 5 0 0 | CREATE bad, CREATE broken, CREATE cutoff, CREATE cardbad, FIND cardbad, CREATE cardcut, FIND cardcut | ",
  "e-failing-twice=ran 5 0 0 bad=creation-not-repeatable broken=creation-uncertain cutoff=creation-uncertain cardbad=creation-not-repeatable cardcut=creation-uncertain | 0 0 5 0 0 | CREATE broken, CREATE cutoff, FIND cardbad, CREATE cardcut, FIND cardcut | ",
  "e-failing-thrice=ran 5 2 2 bad=creation-not-repeatable broken=creation-uncertain cardbad=creation-not-repeatable | 0 0 5 2 3 | CREATE broken, CREATE cutoff, FIND cardbad, CREATE cardcut, FIND cardcut | cutoff+provider-session-attached cutoff+created cardcut+provider-session-attached cardcut+created",
  "e-failing-still=ran 3 0 0 bad=creation-not-repeatable broken=creation-uncertain cardbad=creation-not-repeatable | 0 0 3 0 3 | CREATE broken, FIND cardbad | ",
  "e-sent-once=ran 4 2 2 inlinelost=creation-not-repeatable agenticlost=creation-not-repeatable | 0 0 4 2 0 | FIND inline, GET ch_inline, FIND inlinelost, FIND agentic, FIND agenticlost | inline+provider-session-attached inline+created inline+captured agentic+provider-session-attached agentic+created",
  "e-one-request-young=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "e-one-request=ran 6 3 3 inlinecredit=creation-not-repeatable inlinekey=creation-not-repeatable inlineblank=creation-not-repeatable | 0 0 6 3 0 | FIND inlinecredit, FIND inlinekey, FIND inlinenamed, FIND inlineblank | unsent+provider-rejected unsentcredit+provider-rejected inlinenamed+provider-session-attached inlinenamed+created inlinenamed+failed wallet-acc_buyer+spend-hold-released",
  "e-one-request-twice=ran 3 0 0 inlinecredit=creation-not-repeatable inlinekey=creation-not-repeatable inlineblank=creation-not-repeatable | 0 0 3 0 0 | FIND inlinecredit, FIND inlinekey, FIND inlineblank | ",
  "e-one-request-thrice=ran 3 0 0 inlinecredit=creation-not-repeatable inlinekey=creation-not-repeatable inlineblank=creation-not-repeatable | 0 0 3 0 3 | FIND inlinecredit, FIND inlinekey, FIND inlineblank | ",
  "e-late-request=ran 1 1 1 | payment_start_ambiguous | GET ctoken_fixture | inlinelate+creation-recorded inlinelate+provider-rejected wallet-acc_buyer+spend-hold-placed wallet-acc_buyer+spend-hold-released",
  "e-credit=ran 2 0 0 allcredit=wallet-not-settled creditlost=wallet-not-settled | 0 0 2 0 0 |  | creditlost+provider-session-attached creditlost+created creditlost+captured",
  "e-credit-settled=ran 2 2 0 | 0 0 2 2 0 |  | ",
  "e-not-again=ran 2 0 0 cardremoved=creation-not-repeatable cardrevoked=creation-not-repeatable | 0 0 2 0 0 | FIND cardremoved, FIND cardrevoked | ",
  "e-looked-for=ran 9 5 5 oldnone=creation-not-repeatable oldtwice=stripe-unreadable olddown=stripe-unavailable windowmade=creation-not-repeatable | 0 0 9 5 0 | SESSIONS, GET cs_oldopen, SESSIONS, GET cs_oldpaid, GET pi_oldpaid, GET ch_oldpaid, SESSIONS, GET cs_oldexpired, SESSIONS, SESSIONS, SESSIONS, GET cs_oldshort, SESSIONS, GET cs_olddown, FIND oldcard, GET ch_oldcard | oldopen+provider-session-attached oldopen+created oldpaid+provider-session-attached oldpaid+created oldpaid+captured oldexpired+provider-session-attached oldexpired+created oldshort+provider-session-attached oldshort+created oldcard+provider-session-attached oldcard+created oldcard+captured",
  "e-types=ran 3 3 3 | 0 0 3 3 0 | CREATE typedbank, CREATE typedcard, CREATE untyped | typedbank+provider-session-attached typedbank+created typedcard+provider-session-attached typedcard+created typedcard+captured untyped+provider-session-attached untyped+created",
  "e-refused=ran 7 3 3 refdown=stripe-unavailable refplain=creation-refused refyoung=creation-refused refsession=creation-refused | 0 0 7 3 0 | CREATE refbank, FIND refbank, CREATE refcard, FIND refcard, CREATE refmade, FIND refmade, CREATE refdown, FIND refdown, CREATE refplain, FIND refplain, CREATE refyoung, FIND refyoung, CREATE refsession | refbank+provider-rejected refcard+provider-rejected refmade+provider-session-attached refmade+created wallet-acc_buyer+spend-hold-released",
  "e-refused-long-ago=ran 4 0 0 refdown=creation-not-repeatable refplain=creation-not-repeatable refyoung=creation-not-repeatable refsession=creation-not-repeatable | 0 0 4 0 0 | FIND refdown, FIND refplain, FIND refyoung | ",
  "e-refused-longer-ago=ran 4 2 2 refdown=stripe-unavailable refsession=creation-not-repeatable | 0 0 4 2 2 | FIND refdown, FIND refplain, FIND refyoung | refplain+provider-rejected refyoung+provider-rejected",
  "e-webhooks=ran 2 2 2 | 0 0 2 2 0 | CREATE hookmade, CREATE hookcard | hookmade+provider-session-attached hookmade+created hookmade+captured hookcard+provider-session-attached hookcard+created hookcard+captured",
  "e-wallet-gone=ran 1 0 0 unheard=wallet-unavailable | 0 0 1 0 0 | CREATE unheard | unheard+provider-session-attached unheard+created",
  "e-wallet-back=ran 1 1 0 | 0 0 1 1 0 |  | wallet-acc_buyer+spend-hold-expiry-set",
  "f-payments=ran 10 4 3 opcredit=wallet-not-settled payments.earlier.opopen=still-pending payments.earlier.opgone=missing-at-stripe payments.earlier.opblank=no-result payments.earlier.opnone=operation-without-payment payments.earlier.opspace=operation-without-payment | 0 2 10 6 5 | GET cs_opopen, GET cs_oppaid, GET pi_oppaid, GET ch_oppaid, GET cs_opfails, GET pi_opfails, GET cs_opgone, GET cs_opblank | oppaid+captured opfails+failed",
  "f-payments-twice=ran 6 5 4 opcredit=wallet-not-settled | 1 3 5 3 1 | GET cs_opfails, GET pi_opfails, GET ch_opfails, GET cs_opfails, GET pi_opfails, GET ch_opfails, GET cs_opgone, GET pi_opgone, GET ch_opgone, GET cs_opblank, GET pi_opblank, GET ch_opblank | opfails+captured opgone+captured opblank+captured",
  "f-unrecorded=ran 6 3 3 payments.earlier.adopt=payment-unrecorded payments.earlier.adoptpaid=payment-unrecorded payments.earlier.adoptdown=stripe-unavailable | 0 0 6 5 3 | FIND adopt, FIND adoptpaid, GET ch_adoptpaid, FIND adoptfailed, FIND adoptended, FIND adoptnone, FIND adoptdown | ",
  "g-refunds=ran 13 6 6 payments.refund.rfd_refold=refund-window-over payments.refund.rfd_refdown=processor-unavailable payments.refund.rfd_reflost=request-failed payments.refund.rfd_refunpaid=request-failed payments.refund.rfd_refrefused=refund-not-requested payments.refund.rfd_refother=refund-mismatch payments.refund.rfd_refnever=refund-not-requested | 0 0 13 7 7 | REFUND rfd_refolder, REFUND rfd_refnew, REFUND rfd_refwaits, REFUND rfd_refundone, REFUND rfd_refdown, REFUND rfd_reflost, GET cs_refsession, REFUND rfd_refsession, GET cs_refunpaid | ",
  "g-in-hand=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "g-refunds-twice=ran 6 2 2 payments.refund.rfd_refunpaid=request-failed payments.refund.rfd_refrefused=refund-not-requested payments.refund.rfd_refother=refund-mismatch payments.refund.rfd_refnever=refund-not-requested | 0 0 6 2 4 | REFUND rfd_refdown, REFUND rfd_reflost, GET cs_refunpaid | ",
  "g-reserved=ran 27 10 10 payments.refund.rfd_effconflict=refund-key-conflict payments.refund.rfd_effrefused=refund-refused payments.refund.rfd_effundone=refund-undone payments.refund.rfd_effstopped=refund-undone payments.refund.rfd_effdown=processor-unavailable payments.refund.rfd_effbusy=processor-unavailable payments.refund.rfd_effbroke=processor-balance payments.refund.rfd_effdenied=processor-access payments.refund.rfd_effodd=processor-rejected payments.refund.rfd_efflost=request-failed payments.refund.rfd_effgarbled=request-failed payments.refund.rfd_efffailed=refund-refused payments.refund.rfd_effresumedlong=refund-window-over payments.refund.rfd_effold=refund-window-over payments.refund.rfd_effunpaid=request-failed payments.refund.rfd_effaway=processor-unavailable payments.refund.rfd_effnotits=refund-mismatch | 0 0 27 17 17 | REFUND rfd_effcancel, REFUND rfd_effwaits, REFUND rfd_effconflict, REFUND rfd_effrefused, REFUND rfd_effundone, REFUND rfd_effstopped, REFUND rfd_effdown, REFUND rfd_effbusy, REFUND rfd_effbroke, REFUND rfd_effdenied, REFUND rfd_effodd, REFUND rfd_efflost, REFUND rfd_effgarbled, REFUND rfd_effsupport, REFUND rfd_effwords, REFUND rfd_effother, REFUND rfd_effresumed, GET cs_effsession, REFUND rfd_effsession, GET cs_effunpaid, GET cs_effaway, REFUND rfd_effpart, REFUND rfd_effwhole | refund-rfd_effrefused+payments.refund-failed refund-rfd_effundone+payments.refund-failed refund-rfd_effstopped+payments.refund-failed",
  "g-reserved-twice=ran 10 0 0 payments.refund.rfd_effnotits=refund-mismatch payments.refund.rfd_effdown=processor-unavailable payments.refund.rfd_effbusy=processor-unavailable payments.refund.rfd_effbroke=processor-balance payments.refund.rfd_effdenied=processor-access payments.refund.rfd_effodd=processor-rejected payments.refund.rfd_efflost=request-failed payments.refund.rfd_effgarbled=request-failed payments.refund.rfd_effunpaid=request-failed payments.refund.rfd_effaway=processor-unavailable | 0 0 10 0 17 | REFUND rfd_effdown, REFUND rfd_effbusy, REFUND rfd_effbroke, REFUND rfd_effdenied, REFUND rfd_effodd, REFUND rfd_efflost, REFUND rfd_effgarbled, GET cs_effunpaid, GET cs_effaway | ",
  "g-handed-over=ran 0 0 0 | 0 0 0 0 7 | LIST pi_handaway, LIST pi_handgone, LIST pi_handdone, LIST pi_handwaits, LIST pi_handless, LIST pi_handfailed, LIST pi_handdown, LIST pi_handpart | ",
  "g-handed-over-unclear=ran 0 0 0 | 0 0 0 0 2 | LIST pi_handcoin, LIST pi_handeuro, LIST pi_handyoung | ",
  "g-told=ran 0 0 0 | 0 0 0 0 167 |  | ",
  "g-cards=ran 6 2 2 payments.revoked-grant-detach.pm_unattached=stripe-unavailable payments.revoked-grant-detach.pm_unread=stripe-unavailable payments.revoked-grant-detach.pm_unheard=stripe-unreachable payments.revoked-grant-detach.pm_unknown=missing-at-stripe | 0 0 6 2 4 | GET pm_attached, POST pm_attached/detach, GET pm_detached, GET pm_unattached, POST pm_unattached/detach, GET pm_unread, GET pm_unheard, POST pm_unheard/detach, GET pm_unknown | ",
  "g-cards-twice=ran 4 3 3 payments.revoked-grant-detach.pm_unknown=missing-at-stripe | 0 0 4 3 1 | GET pm_unattached, POST pm_unattached/detach, GET pm_unread, GET pm_unheard, GET pm_unknown | ",
  "h-creating=no receipt | CREATE killedmade | ",
  "h-created=ran 1 1 1 | CREATE killedmade | killedmade+provider-session-attached killedmade+created",
  "h-refunding=no receipt | REFUND rfd_killedback | ",
  "h-refunding-too=no receipt | GET pm_killed, REFUND rfd_killedeffect | ",
  "h-detaching=no receipt | REFUND rfd_killedback, GET pm_killed, POST pm_killed/detach | ",
  "h-refunded-and-detached=ran 3 3 3 | REFUND rfd_killedeffect, REFUND rfd_killedback, GET pm_killed | ",
  "h-before-the-wallet=no receipt | CREATE killedheld | killedheld+provider-session-attached killedheld+created",
  "h-wallet-told=ran 1 1 0 |  | wallet-acc_buyer+spend-hold-expiry-set",
  "h-after-the-wallet=no receipt | wallet-acc_buyer+spend-hold-released",
  "h-written-down=ran 1 1 1 |  | ",
  "i-lost-creating=lease lost | CREATE stolen | stolen+provider-session-attached stolen+created",
  "i-lost-refunding=lease lost | REFUND rfd_stolenback | ",
  "i-kept=ran 1 1 1 | REFUND rfd_stolennext | ",
  "i-first=ran 1 1 1 | CREATE busymade | busymade+provider-session-attached busymade+created",
  "i-second-waits=contended",
  "i-first-too-slow=lease lost | CREATE busyslow, REFUND rfd_busyback | busyslow+provider-session-attached busyslow+created",
  "i-second-takes-over=ran 1 1 1",
  "j-open=ran 4 2 2 windowed=evidence-window-open windowcard=evidence-window-open | 0 0 4 2 0 | FIND windowcard, REFUND rfd_windowback, GET pm_windowed, POST pm_windowed/detach | ",
  "j-closed=ran 2 2 2 | 0 0 2 2 0 | CREATE windowed, CREATE windowcard | windowed+provider-session-attached windowed+created windowcard+provider-session-attached windowcard+created",
  "j-found=ran 1 1 1 | 0 0 1 1 0 | FIND windowfound | windowfound+provider-session-attached windowfound+created",
  "k-slow=ran 8 0 0 slowmade=creation-uncertain slowmadetwo=creation-uncertain slowa=stripe-unreachable slowb=stripe-unreachable payments.refund.rfd_slowback=request-failed | CREATE slowmade, CREATE slowmadetwo, GET pi_slowa, GET pi_slowb, REFUND rfd_slowback | ",
  "k-next=ran 9 9 9 | CREATE slowmadethree, CREATE slowmade, CREATE slowmadetwo, GET pi_slowc, GET ch_slowc, GET pi_slowd, GET ch_slowd, GET pi_slowa, GET ch_slowa, GET pi_slowb, GET ch_slowb, REFUND rfd_slowbacktwo, REFUND rfd_slowback | slowmadethree+provider-session-attached slowmadethree+created slowmade+provider-session-attached slowmade+created slowmadetwo+provider-session-attached slowmadetwo+created slowc+captured slowd+captured slowa+captured slowb+captured",
  "l-native=ran 2 1 1 handtwo=still-pending | GET pi_handone, GET ch_handone, GET pi_handtwo | handone+captured",
  "l-incumbent-waits=not due",
  "l-incumbent=1 1 0 0 0 | GET pi_handtwo, GET ch_handtwo | handtwo+captured",
  "l-native-waits=not due",
  "m-mismatched=ran 6 1 1 short=capture-mismatch euros=capture-mismatch endshort=cancellation-mismatch endeuros=cancellation-mismatch shortly=cancellation-mismatch | 6 1 0 0 5 | GET pi_short, GET ch_short, GET pi_euros, GET ch_euros, GET pi_endshort, GET pi_endeuros, GET pi_endblank, GET cs_shortly | endblank+cancelled",
  "m-matched=ran 5 5 5 | 5 5 0 0 0 | GET pi_short, GET ch_short, GET pi_euros, GET ch_euros, GET pi_endshort, GET pi_endeuros, GET cs_shortly | short+captured euros+captured endshort+cancelled endeuros+cancelled shortly+cancelled",
  "m-unauthenticated=ran 1 1 1 | 1 1 0 0 0 | GET cs_secfail, GET pi_secfail, GET ch_secfail | secfail+failed secfail+liability-shift-recorded",
  "m-unauthenticated-still=ran 1 1 0 | 1 0 0 0 0 | GET cs_secfail, GET pi_secfail, GET ch_secfail | ",
  "n-creations=ran 2 2 1 | SESSIONS, CREATE fourth | oldhook+provider-session-attached oldhook+created oldhook+captured fourth+provider-session-attached fourth+created",
  "n-operations=ran 4 0 0 shortop=capture-mismatch payments.earlier.shortop=capture-mismatch payments.earlier.evidence=operation-unconfirmed payments.revoked-grant-detach.pm_stays=still-attached | GET pi_shortop, GET ch_shortop, GET pi_shortop, GET ch_shortop, GET pm_stays, POST pm_stays/detach | ",
  "n-operations-left=evidence=pending | shortop=pending | pm_stays=pending",
  "o-paid=ran 4 4 4 | 4 4 0 0 0 | GET pi_lookpaid, GET ch_lookpaid, GET pi_looktold, GET ch_looktold, GET pi_lookbad, GET ch_lookbad, GET cs_lookelse, GET pi_lookelse, GET ch_lookelse | lookpaid+captured looktold+captured lookbad+captured lookelse+captured",
  "o-first=ran 9 5 5 evt_looksoon_created=dispute-of-unknown-payment evt_looklost_created=dispute-report-not-recorded evt_lookgone_created=dispute-of-no-payment evt_lookelse_created=dispute-of-another-payment | 0 0 0 0 0 | GET events, GET pi_looklost, GET pi_lookgone, GET ch_lookgone, GET pi_lookelse, GET ch_lookelse, GET cs_lookelse, GET pi_looksoon, GET ch_looksoon | lookpaid+disputed lookbad+disputed balance+dispute-recorded lookpaid+disputed balance+dispute-recorded",
  "o-within-the-hour=ran 0 0 0 | 0 0 0 0 0 |  | ",
  "o-again=ran 2 0 0 evt_looksoon_created=dispute-of-unknown-payment evt_looklost_created=dispute-report-not-recorded | 0 0 0 0 0 | GET events, GET pi_looklost, GET pi_looksoon, GET ch_looksoon | ",
  "o-down=ran 1 0 0 disputes=dispute-reports-not-listed | 0 0 0 0 0 | GET events | ",
  "o-cut=ran 1 0 0 disputes=dispute-reports-not-listed | 0 0 0 0 0 | GET events | ",
  "o-garbled=ran 1 0 0 disputes=dispute-reports-not-listed | 0 0 0 0 0 | GET events | ",
  "o-no-list=ran 1 0 0 disputes=dispute-reports-not-listed | 0 0 0 0 0 | GET events | ",
  "o-no-end=ran 1 0 0 disputes=dispute-reports-not-listed | 0 0 0 0 0 | GET events | ",
  "o-stuck=ran 1 0 0 disputes=dispute-reports-not-listed | 0 0 0 0 0 | GET events | ",
  "o-back=ran 0 0 0 | 0 0 0 0 0 | GET events | ",
  "o-many=ran 25 0 0 | 20 | GET events, GET events after evt_lookmany04_created, GET events after evt_lookmany14_created, GET events after evt_lookmany24_created, GET events after evt_lookmany34_created",
  "m-facts=ran 3 1 1 factsodd=record-refused factslocked=record-unavailable | GET pi_factslocked, GET ch_factslocked, GET pi_factsfree, GET ch_factsfree | factsfree+captured",
  "m-facts-unlocked=ran 3 2 1 factsodd=record-refused | GET pi_factslocked, GET ch_factslocked, GET pi_factsfree, GET ch_factsfree | factslocked+captured",
  "m-without-reservations=database refused | failed | ",
  "m-without-operations=database refused | failed | ",
];

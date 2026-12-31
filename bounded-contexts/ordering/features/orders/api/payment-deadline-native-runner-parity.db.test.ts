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
import {
  createEvidenceWindowCorrelation,
  createPostgresEvidenceWindowProviderWrite,
  createPostgresEvidenceWindowRegistration,
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createId, type AccountId, type OrderId, type PaymentId } from "@chase-sets/primitives/typed-ids";
import { STRIPE_API_VERSION } from "../../../../../infrastructure/stripe-config/index";
import { createStripePaymentProcessorGateway } from "../../../../../infrastructure/stripe-payments/index";
import { buildPaymentProjectionHandlers } from "../../../../payments/features/payments/read-model/projection";
import {
  reservePaymentCreation,
  upsertSavedCheckoutInstrument,
} from "../../../../payments/features/payments/read-model/queries";
import { module as payments } from "../../../../payments/index";
import { createPaymentsServices, type PaymentsServices } from "../../../../payments/support/runtime-support/services";
import { createOrderPaymentDeadlineWorkerPorts } from "../../../../payments/support/runtime-support/worker-jobs";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../../payments/tests/test-support/checkout-processing-fee-policy";
import { module as ordering } from "../../../index";
import { createOrderingServices } from "../../../support/runtime-support/services";
import { createOrderingPaymentDeadlineSweepRunners } from "../../../support/runtime-support/worker-jobs";
import { buildOrderingOrderProjectionHandlers } from "../read-model/projection";
import { shipFromAddress, shippingAddress, taxSnapshot } from "./runtime-test-harness";

const name = "ordering_payment_deadline_runner_parity";
const job = "ordering.payment-deadline-sweep";
const worker = "deadline-worker";
const intervalMs = 60_000;
const key = "sk_test_payment_deadline_fixture";
const webhookSecret = "whsec_payment_deadline_fixture";
const roles = [
  "payment_deadline_target_writer",
  "payment_deadline_payments_writer",
  "payment_deadline_lease_writer",
] as const;
/** Each role's own schema, then the incumbent's three. */
const schemas = [
  "payment_deadline_native",
  "payment_deadline_payments_native",
  "payment_deadline_control",
  "payment_deadline_incumbent",
  "payment_deadline_payments_incumbent",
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
  const url = process.env.PAYMENT_DEADLINE_RUNNER_URL,
    marker = process.env.PAYMENT_DEADLINE_RUNNER_MARKER,
    binary = process.env.PAYMENT_DEADLINE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENT_DEADLINE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_payment_deadline_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_payment_deadline_runner_parity$/u.test(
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
    throw new Error("invalid payment deadline runner fixture");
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

/** Runs the work while a session of its own holds what `busy` took, as another worker would. */
async function holding<T>(pool: PgTransactionalPool, work: (busy: PgQueryable) => Promise<T>) {
  const busy = await pool.connect();
  try {
    await busy.query("BEGIN");
    const told = await work(busy);
    await busy.query("COMMIT");
    return told;
  } catch (error) {
    await busy.query("ROLLBACK");
    throw error;
  } finally {
    busy.release();
  }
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
          [name, "payment-deadline-runner-parity:" + marker, roles, major],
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
  const [orders, paid, control, inc, otherPaid, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Both contexts' whole deployed schemas, their migrations included.
  for (const target of [orders, inc]) await bootstrapContextDatabase(ordering, target);
  for (const target of [paid, otherPaid]) await bootstrapContextDatabase(payments, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  const [target, paying, lease] = roles;
  const appends = (role: string) => `GRANT SELECT,INSERT ON event_store_events TO ${role};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ${role};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${role};`;
  await orders.query(`${appends(target)}
        GRANT SELECT ON ordering_order_pages,ordering_order_line_pages TO ${target};
        GRANT SELECT ON ordering_payment_deadline_inputs,ordering_payment_capture_inputs TO ${target};
        GRANT SELECT,UPDATE ON ordering_listing_purchase_limit_claims,ordering_listing_purchase_limit_usage TO ${target}`);
  await paid.query(`${appends(paying)}
        GRANT SELECT ON payments_payment_pages,payments_payment_orders TO ${paying};
        GRANT SELECT,UPDATE ON payments_payment_creation_reservations TO ${paying}`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${lease};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${lease};
        GRANT SELECT ON evidence_window TO ${lease}`);
  return { orders, paid, control, inc, otherPaid, otherControl, passwords };
}

/** The payments of this fixture by their names, as Stripe is asked for them. */
const made = new Map<string, Readonly<{ id: string; cents: number }>>();
/** The one that is being begun. */
let beginning = "";
const known = (of: string) => made.get(of) ?? { id: "pay_" + of, cents: 0 };
/** A text with every payment and order by its name. */
const namedIn = (text: string) =>
  text
    .replace(/pay_[0-9A-HJKMNP-TV-Z]{26}/gu, (id) => [...made].find(([, known]) => known.id === id)?.[0] ?? id)
    .replaceAll("ord_", "");

/** What the stand-in answers to one request. `first` happens before it does. */
type Reply = Readonly<{ status?: number; body?: unknown; hangsUp?: true; first?: () => Promise<unknown> }>;
/** Replies by what a request is about, each list in the order they are asked for. */
type Script = Readonly<Record<string, readonly Reply[]>>;

/** Such as "CREATE", "GET cs_paid", "GET pi_paid", "GET ch_paid" or "POST pi_paid/cancel". */
function about(method: string, url: URL) {
  const path = url.pathname.replace(/^\/v1\/(?:(?:payment_intents|checkout\/sessions|charges)\/)?/u, "");
  const creates = method === "POST" && (path === "checkout/sessions" || path === "payment_intents");
  return creates ? "CREATE" : method + " " + path;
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
      const said = about(request.method ?? "", new URL(request.url ?? "", "http://localhost"));
      const {
        authorization,
        "content-type": type,
        "stripe-version": version,
        "idempotency-key": once,
      } = request.headers;
      asked.push({ about: said, wire: [request.method, request.url, once ?? "-", body].join(" ") });
      headers.add([authorization, type, version].join(" "));
      if (said === "CREATE") {
        const form = new URLSearchParams(body);
        const cents = Number(form.get("amount") ?? form.get("line_items[0][price_data][unit_amount]"));
        made.set(beginning, { id: form.get("metadata[payment_id]") ?? "", cents });
      }
      const reply =
        left.get(said)?.shift() ?? (said.startsWith("GET ch_") ? { body: { id: said.slice(4) } } : undefined);
      await reply?.first?.();
      if (reply?.hangsUp) return response.destroy();
      const answer = typeof reply?.body === "function" ? (reply.body as () => unknown)() : (reply?.body ?? {});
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

type More = Record<string, unknown>;
/** The payment intent of the payment `of`, as Stripe has it. */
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
const session = (of: string, status: string, paid: string, more: More = {}) => ({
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
const shows = (of: string, status: string, paid: string, more?: More): Reply => ({
  body: () => session(of, status, paid, more),
});
const open = (of: string): Reply => shows(of, "open", "unpaid");
const refusedCard = {
  last_payment_error: { type: "card_error", code: "card_declined", message: "Your card was declined." },
};
const declined = (of: string) => stands(of, "requires_payment_method", refusedCard);
const canceled = (of: string) => stands(of, "canceled");
/** Stripe is asked how the payment `of` stands, and once more whether that can change. It cannot be ended. */
const stays = (of: string, status = "processing"): Script => ({
  ["GET pi_" + of]: [stands(of, status), stands(of, status)],
});
/** The card was declined, so the payment is ended. */
const ends = (of: string, first = declined(of)): Script => ({
  ["GET pi_" + of]: [first, declined(of), canceled(of)],
  [`POST pi_${of}/cancel`]: [canceled(of)],
});
/** Its card was declined on Stripe's own page, whose session is complete by that. */
const spent = (of: string) => shows(of, "complete", "unpaid", { payment_intent: "pi_" + of });
const refusal = (status: number): Reply => ({ status, body: { error: { message: "2 Market St" } } });
const lost: Reply = { hangsUp: true };

/** Ordering's orders as one process of the worker has them: with its own place in the list. */
const orderingOf = (db: PgTransactionalPool) =>
  createOrderingServices(db, { inventoryCleanupAuthority: { kind: "not-mounted" } });

/** One runtime's own copy of everything. */
type Side = Readonly<{
  orders: PgTransactionalPool;
  paid: PgTransactionalPool;
  control: PgTransactionalPool;
  ordering: ReturnType<typeof orderingOf>["orders"];
  paying: PaymentsServices;
}>;

function side(
  orders: PgTransactionalPool,
  paid: PgTransactionalPool,
  control: PgTransactionalPool,
  apiBaseUrl: string,
): Side {
  const evidenceWindowCorrelation = createEvidenceWindowCorrelation(createPostgresEvidenceWindowRegistration(control));
  const evidenceWindowProviderWrite = createPostgresEvidenceWindowProviderWrite(control);
  const processorGateway = createStripePaymentProcessorGateway({
    secretKey: key,
    publishableKey: "pk_test_payment_deadline_fixture",
    webhookSecret,
    apiBaseUrl,
    evidenceWindowCorrelation,
    evidenceWindowProviderWrite,
  });
  const paying = createPaymentsServices(paid, {
    processorGateway,
    evidenceWindowCorrelation,
    evidenceWindowProviderWrite,
    // The buyer has as much credit as is asked for.
    balanceCreditResolver: {
      resolveBalanceCredit: async ({ requestedAmount, orderTotalAmount }) => ({
        requestedAmount,
        appliedAmount: requestedAmount,
        remainingExternalAmount: (Number(orderTotalAmount) - Number(requestedAmount)).toFixed(2),
      }),
    },
    checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(quotedCheckoutProcessingFeePolicyValue),
  });
  return { orders, paid, control, ordering: orderingOf(orders).orders, paying };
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

type Swept = Awaited<ReturnType<Side["ordering"]["sweepBreachedPaymentDeadlines"]>>;
/** Passes of one worker's own scheduled runner: what each logged, in the native job's words, and whether it failed. */
async function incumbent({ orders, control, paying }: Side, { passes = 1, interval = intervalMs } = {}) {
  const log: string[] = [];
  const runners = createOrderingPaymentDeadlineSweepRunners({
    services: { ordering: orderingOf(orders) },
    config: { paymentDeadlineSweepIntervalMs: interval },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: {
      info: (_: string, { result }: { result: Swept }) => {
        const { checked, notReached, cancelled, progressed, deferredOrders } = result;
        const kept = deferredOrders.map(({ orderId, reason }) => ` ${orderId}=${reason}`);
        log.push(namedIn(`ran ${checked + notReached} ${cancelled + progressed} ${cancelled}${kept.join("")}`));
      },
      warn: () => {},
      error: () => {},
    },
    ports: createOrderPaymentDeadlineWorkerPorts({ payments: paying }),
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  const told: string[] = [];
  for (let pass = 0; pass < passes; pass++) {
    const ran = await leased(control, "job:" + job, worker, () => runners[0]!.runOnce({} as never)).then(
      () => true,
      () => false,
    );
    const said = log.splice(0);
    if (!ran) said.push("failed");
    told.push(said.join(" ") || "not due");
  }
  return told.join(" / ");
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
      .replace(/evt_[0-9A-HJKMNP-TV-Z]{26}/gu, "evt_*")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)/gu, (at) => {
        const ms = Date.parse(at);
        if (ms < since || ms > now + 1000) return at;
        // A time in a fact has the milliseconds JavaScript writes.
        return at.endsWith("Z") ? (/\.\d{3}Z$/u.test(at) ? "now in a fact" : at) : "now";
      });
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const kept: Record<string, string[]> = {};
  for (const { name } of tables) {
    const found = await all(db, `SELECT to_jsonb(t)-'global_position' AS row FROM "${String(name)}" t`);
    kept[String(name)] = found.map(({ row }) => plain(JSON.stringify(row))).sort();
  }
  return kept;
}

/** The native job names what the incumbent only calls unverified, or a cancellation that failed. */
const inTheirWords = (ran: string) =>
  ran.replace(/=([a-z-]+)/gu, (_, code: string) => "=" + (SAID.has(code) ? code : "unsettled"));
const SAID = new Set([
  "capture-not-applied",
  "capture-not-received",
  "capture-not-recorded",
  "payment-open",
  "processor-unreachable",
]);

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

type Started = Readonly<{ receipt: Promise<string>; kill: () => void }>;
/** `unnamed` is a host that names no database for the payments. */
type Input = Readonly<{ interval?: number; owner?: string; passes?: number; unnamed?: boolean }>;
type Start = (input?: Input) => Started;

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
  const dir = await mkdtemp(join(tmpdir(), "payment-deadline-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, payments, control] = roles.map((role, i) => {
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
      const start: Start = ({ interval = intervalMs, owner = worker, passes = 1, unnamed = false } = {}) => {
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
        const named = unnamed ? {} : { payments };
        const input = { target, ...named, control, marker: config.marker, interval, owner, passes, key, base };
        proc.stdin.end(JSON.stringify(input));
        const receipt = async () => {
          if (!(await done)) return "no receipt";
          const said: unknown = JSON.parse(result);
          if (!Array.isArray(said) || !said.every((pass) => typeof pass === "string" && readable(pass)))
            throw new Error("invalid runner receipt");
          return namedIn(said.join(" / "));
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
  "gives up natively on the orders nobody paid in time, with the incumbent's facts and requests to Stripe",
  async () => {
    if (!config) throw new Error("missing payment deadline fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const stripe = await startStripe();
    try {
      const { orders, paid, control, inc, otherPaid, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const ours = side(orders, paid, control, stripe.base);
      const theirs = side(inc, otherPaid, otherControl, stripe.base);
      /** Whose pass Stripe is answering. */
      let running = theirs;

      // Everything is staged on the incumbent's side and copied before each pass.
      const reached = new Map<PgTransactionalPool, GlobalPosition>();
      /** Brings the pages of one runtime's orders and payments up to date, as their projections would. */
      const project = async ({ orders, paid }: Side) => {
        for (const [pool, handlers] of [
          [orders, buildOrderingOrderProjectionHandlers(orders)],
          [paid, buildPaymentProjectionHandlers(paid)],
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
      /** What each store held when its facts were last told. */
      const told = new Map<PgTransactionalPool, string>();
      const share = async () => {
        await copy(pools.admin);
        for (const [mine, other] of [
          [orders, inc],
          [paid, otherPaid],
        ] as const) {
          if (reached.has(other)) reached.set(mine, reached.get(other)!);
          const last = "SELECT COALESCE(max(global_position),0)::text AS at FROM event_store_events";
          for (const db of [mine, other]) told.set(db, String((await all(db, last))[0]!.at));
        }
        since = Date.now();
      };
      const comeDue = async (due: readonly PgQueryable[] = [control, otherControl]) => {
        for (const c of due) await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      /** Both runtimes have the same things to do. */
      const prepare = async () => {
        await project(theirs);
        await share();
        await comeDue();
      };
      /** Takes every order out of the job's sight, so that the next ones are on their own. */
      const forget = async () => {
        await project(theirs);
        await inc.query(
          "TRUNCATE ordering_order_pages,ordering_order_line_pages,ordering_payment_deadline_inputs,ordering_payment_capture_inputs,ordering_listing_purchase_limit_claims,ordering_listing_purchase_limit_usage",
        );
        await otherPaid.query(
          "TRUNCATE payments_payment_pages,payments_payment_orders,payments_payment_creation_reservations",
        );
      };

      let counted = 0;
      /** So many minutes ago, and a moment after the one before it, so that the orders have theirs. */
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 + ++counted * 50);
      type Placed = Readonly<{ minutes?: number; listings?: readonly string[]; source?: string | null }>;
      /** The buyer orders these listings, and their time to pay for `of` is over since `minutes`. */
      const place = async (of: string, { minutes = 1, listings = [of], source = null }: Placed = {}) => {
        const orderId = ("ord_" + of) as OrderId;
        const [streamId, reservationRequestId] = ["ordering.order-" + orderId, "rsv_" + of];
        const [sellerAccountId, inventoryItemId] = ["acc_seller", "inv_" + of];
        const each = (cents: number) => (listings.length * cents).toFixed(2);
        await theirs.ordering.commandHandler({
          streamId,
          command: {
            type: "CreateOrder",
            orderId,
            sourceType: "cart-checkout",
            sourceReferenceId: source,
            buyerAccountId: buyer,
            sellerAccountId: sellerAccountId as AccountId,
            shippingOption: "standard",
            itemSubtotalAmount: each(20),
            shippingBaseAmount: "5.00",
            shippingDiscountAmount: "0.00",
            shippingChargeAmount: "5.00",
            shippingPlanSnapshot: {} as never,
            salesTaxAmount: "0.00",
            taxSnapshot,
            totalAmount: (listings.length * 20 + 5).toFixed(2),
            shippingDestinationSnapshot: shippingAddress,
            shippingOriginSnapshot: shipFromAddress,
            commercialTermsSnapshot: {
              marketplaceSalesFeeAmount: each(1),
              sellerNetAmount: each(19),
              termsScheduleId: "cts_default",
              termsAgreementId: null,
              termsResolvedAt: "2026-06-12T10:30:00.000Z",
            },
            lines: listings.map((listing, index) => ({
              lineId: `oli_${of}_${index}` as never,
              listingId: "lst_" + listing,
              inventoryItemId,
              catalogItemId: "cat_1" as never,
              productId: "cat_1::" as never,
              itemTitle: "Charizard",
              itemSubtitle: null,
              selectedOptions: [],
              productSummary: null,
              gradedCard: null,
              unitPriceAmount: "20.00",
              quantity: 1,
              lineTotalAmount: "20.00",
              marketplaceSalesFeeUnitAmount: "1.00",
              marketplaceSalesFeeTotalAmount: "1.00",
              sellerNetUnitAmount: "19.00",
              sellerNetTotalAmount: "19.00",
            })),
            reservationRequests: [
              { reservationRequestId, inventoryItemId, sellerAccountId, quantity: listings.length },
            ],
          },
          context,
        });
        // They have an hour from then.
        const confirmedAt = ago(60 + minutes).toISOString();
        await theirs.ordering.commandHandler({
          streamId,
          command: { type: "RecordReservationConfirmed", reservationRequestId, holdId: "hld_" + of, confirmedAt },
          context,
        });
      };
      /** Ordering hears that `payment` was begun for the order `of`, or failed, and when their time is over by that. */
      const hearsOf = (of: string, payment: string | null, over: number | Date = 1, db: PgQueryable = inc) =>
        db.query(
          `INSERT INTO ordering_payment_deadline_inputs (order_id,payment_id,payment_deadline_at,payment_deadline_policy,updated_at)
            VALUES ($1,$2,$3,'ordering-payment-deadline-card-v1',now())
            ON CONFLICT (order_id) DO UPDATE SET payment_id=EXCLUDED.payment_id,payment_deadline_at=EXCLUDED.payment_deadline_at`,
          ["ord_" + of, payment, (typeof over === "number" ? ago(over) : over).toISOString()],
        );
      /** Ordering hears that the buyer paid for these orders. */
      const tell = async (db: PgQueryable, ...of: string[]) => {
        for (const one of of)
          await db.query(
            `INSERT INTO ordering_payment_capture_inputs (payment_id,buyer_account_id,order_ids,amount,currency_code,processor_name,
              processor_payment_reference,processor_status,captured_at,updated_at) VALUES ($1,$2,$3,25,'usd','stripe',$4,'succeeded',now(),now())`,
            ["pay_" + one, buyer, JSON.stringify(["ord_" + one]), "pi_" + one],
          );
      };
      await upsertSavedCheckoutInstrument(otherPaid, {
        instrumentId: "sci_card",
        accountId: buyer,
        provider: "stripe",
        providerCustomerReference: "cus_buyer",
        providerReference: "pm_card",
        displayLabel: "Visa 4242",
        paymentMethodCategory: "card",
        confirmationExperience: "trusted-payment-step",
        readiness: "ready",
      });
      type Paying = Readonly<{ for?: readonly string[]; credit?: string; page?: boolean; before?: Script }>;
      /**
       * The buyer pays for these orders with the payment `of`, on Stripe's own page or with the card they saved: what
       * the API makes of Stripe's reply.
       */
      const pay = async (
        of: string,
        reply?: Reply,
        { for: paidFor = [of], credit = "0.00", page, before }: Paying = {},
      ) => {
        const orderIds = paidFor.map((order) => ("ord_" + order) as OrderId);
        for (const order of orderIds)
          await otherPaid.query(
            `INSERT INTO payments_order_inputs (order_id,buyer_account_id,seller_account_id,total_amount,marketplace_sales_fee_amount,
              marketplace_checkout_fee_amount,seller_net_amount,seller_item_net_amount,seller_payout_amount,terms_resolved_at,status,created_at,updated_at)
              VALUES ($1,$2,'acc_seller',25,1,0,24,24,24,now(),'pending-payment',now(),now()) ON CONFLICT DO NOTHING`,
            [order, buyer],
          );
        beginning = of;
        stripe.says({
          "POST customers": [{ body: { id: "cus_" + of } }],
          ...(reply ? { CREATE: [reply] } : {}),
          ...before,
        });
        const wanted = {
          accountId: buyer,
          orderIds,
          paymentMethodCategory: "card",
          requestedBalanceCreditAmount: credit,
        } as const;
        const quote = await theirs.paying.payments.getCheckoutStatus(wanted);
        const paying = theirs.paying.payments.createAccountPayment(
          {
            ...wanted,
            sourceContext: "checkout",
            sourceReferenceId: "chk_" + of,
            isGuestCheckout: true,
            returnUrlBase: "https://shop.test",
            marketplaceCheckoutFeeQuoteFingerprint: quote.marketplace_checkout_fee.quote_fingerprint,
            ...(page || !reply ? {} : { savedCheckoutInstrumentId: "sci_card" }),
          },
          context,
        );
        const outcome = await paying.then(
          ({ status }) => status,
          (error: unknown) => String((error as { code?: unknown }).code ?? error),
        );
        stripe.asked();
        // Stripe was not asked for every one of them.
        const [begun] = await all(
          otherPaid,
          "SELECT payment_id FROM payments_payment_creation_reservations WHERE source_reference_id=$1",
          ["chk_" + of],
        );
        if (begun) made.set(of, { id: String(begun.payment_id), cents: made.get(of)?.cents ?? 0 });
        return outcome;
      };
      /** The buyer began to pay for the order `of`. Ordering heard of it, unless `unseen`, and the time for it is over. */
      const begun = async (of: string, { page = false, unseen = false } = {}) => {
        await place(of);
        const reply = page ? open(of) : stands(of, "processing");
        expect(await pay(of, reply, { page }), of).toBe("pending-confirmation");
        if (!unseen) await hearsOf(of, known(of).id);
      };
      /** The same of each of these, with the card the buyer saved. */
      const begin = async (...names: string[]) => {
        for (const of of names) await begun(of);
      };
      const created = Math.floor(Date.now() / 1000) - 60;
      /** Stripe tells the API of the side whose pass it answers. */
      const hears = (type: string, object: () => More) => async () => {
        const rawBody = JSON.stringify({ id: "evt_" + String(object().id), type, created, data: { object: object() } });
        const at = Math.floor(Date.now() / 1000);
        const digest = createHmac("sha256", webhookSecret).update(`${at}.${rawBody}`).digest("hex");
        await running.paying.payments.processWebhook({ rawBody, signatureHeader: `t=${at},v1=${digest}` }, context);
      };
      const heard = (of: string, event: string, status: string, more: More = {}) =>
        hears("payment_intent." + event, () => intent(of, status, { latest_charge: null, ...more }));
      const succeeds = (of: string) => heard(of, "succeeded", "succeeded");
      const fails = (of: string) => heard(of, "payment_failed", "requires_payment_method", refusedCard);

      async function parity() {
        for (const [mine, other] of [
          [orders, inc],
          [paid, otherPaid],
        ] as const)
          expect(await rows(mine, since)).toEqual(await rows(other, since));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      /** What the native job recorded since it was given its copy, or since the last look. */
      const news = async () => {
        const facts: string[] = [];
        for (const db of [paid, orders])
          for (const { stream_id, event_type, at } of await all(
            db,
            `SELECT stream_id,event_type,global_position::text AS at FROM event_store_events
              WHERE global_position>$1::bigint ORDER BY global_position`,
            [told.get(db)],
          )) {
            told.set(db, String(at));
            const of = namedIn(String(stream_id)).replace(/^payments\.payment-|^ordering\.order-/u, "");
            facts.push(of + "+" + String(event_type).replace(/^payments\.payment-|^ordering\.order\./u, ""));
          }
        return facts.join(" ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      type Asked = ReturnType<typeof stripe.asked>;
      const said = (asked: Asked) => asked.map(({ about }) => about).join(", ");
      const wires = (asked: Asked) => asked.map(({ wire }) => wire).sort();

      await prepare();
      await withProbe(config, passwords, stripe.base, async (start) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(stripe.asked()).toEqual([]);
        const probe = (input?: Input) => start(input).receipt;
        /** The native job and the incumbent's over the same orders. Both ask Stripe the same things. */
        const both = async (tag: string, input: Pick<Input, "passes" | "interval"> = {}) => {
          running = ours;
          const ran = await probe(input);
          const asked = stripe.asked();
          running = theirs;
          const counted = await incumbent(theirs, input);
          const words = (said: string) => inTheirWords(said).replace(/ failed(?= \/|$)/gu, "");
          expect(words(ran), tag).toBe(words(counted));
          expect(wires(stripe.asked()), tag).toEqual(wires(asked));
          const facts = await news();
          const many = facts.split(" ").length;
          note(tag, ran, said(asked), many > 50 ? many + " facts" : facts);
          await parity();
        };
        const again = async (tag: string, input?: Parameters<typeof both>[1]) => {
          await prepare();
          await both(tag, input);
        };
        /** Returns once a pass waits for a row that somebody else has. */
        const waits = async () => {
          const locked = "SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'";
          for (let waited = 0; waited < 400; waited++) {
            if ((await pools.admin.query(locked)).rows.length > 0) return;
            await wait(10);
          }
          throw new Error("the job never waited for anybody");
        };
        const streamOf = (of: string) => `SELECT FROM event_store_streams WHERE stream_id='ordering.order-ord_${of}'`;

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-empty");
        await both("a-again");
        note("a-shorter", await probe({ interval: 30_000 }));
        await parity();
        console.info("a: schedule");

        // Orders nobody began to pay for, and those Stripe says were paid, can still be or never will. What it does
        // not know or says of another payment leaves an order open, and so does what nobody can end.
        await place("unpaid");
        await begin("paid", "moving", "held", "declined", "ended", "stubborn");
        await begin("odd", "gone", "denied", "strange", "other", "theirs", "short", "euros");
        for (const id of ["pagepaid", "pageopen", "pagestays", "pageover", "pagefailed", "pageother"])
          await begun(id, { page: true });
        // One payment for two orders.
        for (const id of ["pair", "pairtwo"]) await place(id);
        expect(await pay("pair", stands("pair", "processing"), { for: ["pair", "pairtwo"] })).toBe(
          "pending-confirmation",
        );
        // Ordering has not heard yet of one that can give its order more time, or should have by now.
        for (const id of ["unseen", "unseenpaid", "unheardof"]) await begun(id, { unseen: true });
        await otherPaid.query(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{createdAt}',to_jsonb($2::text)) WHERE stream_id=$1 AND payload ? 'createdAt'",
          ["payments.payment-" + known("unheardof").id, ago(20).toISOString()],
        );
        // Stripe took no payment for this order.
        await place("refused");
        const cardError = {
          type: "card_error",
          payment_intent: { id: "pi_refused", status: "requires_payment_method" },
        };
        expect(await pay("refused", { status: 402, body: { error: cardError } })).toBe("payment_creation_rejected");
        await hearsOf("refused", known("refused").id);
        // Nobody heard what came of the request for this one, and nobody asked for that one yet.
        await place("unanswered");
        expect(await pay("unanswered", lost)).toBe("payment_creation_in_progress");
        /** The API is about to ask Stripe for the payment for this order. */
        const reserve = async (of: string) => {
          await place(of);
          await reservePaymentCreation(otherPaid, {
            paymentId: createId("pay") as PaymentId,
            buyerAccountId: buyer,
            orderIds: ["ord_" + of],
            sourceContext: "checkout",
            sourceReferenceId: "chk_" + of,
            creationProtocol: "record-before-send",
          });
        };
        await reserve("reserved");
        // Ordering names a payment that Payments does not know, one of another order's, and none.
        for (const id of ["unknown", "stranger", "nameless"]) await place(id);
        await hearsOf("unknown", "pay_unknown");
        await hearsOf("stranger", known("moving").id);
        await hearsOf("nameless", "");
        // Wallet credit pays for all of these, so Stripe is not asked. One of them was not finished.
        for (const id of ["credit", "creditopen"]) {
          await place(id);
          expect(await pay(id, undefined, { credit: "25.00" }), id).toBe("captured");
        }
        await otherPaid.query(
          `WITH last AS (
              UPDATE event_store_streams SET current_version=current_version-1 WHERE stream_id=$1 RETURNING *
            ) DELETE FROM event_store_events e USING last WHERE e.stream_id=last.stream_id AND e.stream_version>last.current_version`,
          ["payments.payment-" + known("creditopen").id],
        );
        // Payments heard what became of these from Stripe, and Ordering only of the ones that failed.
        await begin("unheard", "failed", "failedpaid", "failedgone");
        await succeeds("unheard")();
        for (const id of ["failed", "failedpaid", "failedgone"]) {
          // The API asks for the card that failed.
          stripe.says({ ["GET pi_" + id]: [declined(id)] });
          await fails(id)();
          stripe.asked();
        }
        // These are none of the job's, or not yet, except the one whose time is over sooner than was said at first and
        // the one whose payment Ordering has not applied yet.
        for (const id of ["told", "later", "ready", "dropped"]) await place(id);
        for (const id of ["young", "sooner"]) await place(id, { minutes: -30 });
        await tell(inc, "told");
        await hearsOf("later", null, -60);
        await hearsOf("sooner", null);
        type Told = Parameters<Side["ordering"]["commandHandler"]>[0]["command"];
        const decides = (runtime: Side, of: string, command: Told) =>
          runtime.ordering.commandHandler({ streamId: "ordering.order-ord_" + of, command, context });
        const isReady = (runtime: Side, of: string) =>
          decides(runtime, of, { type: "MarkReadyForFulfillment", readyForFulfillmentAt: new Date().toISOString() });
        const isDropped = (runtime: Side, of: string) =>
          decides(runtime, of, { type: "CancelOrder", cancelledAt: new Date().toISOString(), reason: "buyer-request" });
        await isReady(theirs, "ready");
        await isDropped(theirs, "dropped");
        const refunded = {
          latest_charge: { id: "ch_failedgone", amount: 2500, amount_refunded: 2500, refunded: true },
        };
        stripe.says({
          "GET pi_paid": [stands("paid", "succeeded")],
          ...stays("moving"),
          ...stays("held", "requires_capture"),
          ...ends("declined"),
          ...stays("ended", "canceled"),
          // Stripe does not end this one, and says no more than that.
          "GET pi_stubborn": [declined("stubborn"), declined("stubborn"), stands("stubborn", "processing")],
          "POST pi_stubborn/cancel": [refusal(500)],
          "GET pi_odd": [stands("odd", "paused")],
          "GET pi_gone": [refusal(404)],
          "GET pi_denied": [refusal(401)],
          "GET pi_strange": [stands("strange", "succeeded", { object: "setup_intent" })],
          "GET pi_other": [stands("other", "succeeded", { id: "pi_another" })],
          "GET pi_theirs": [stands("theirs", "succeeded", { metadata: { payment_id: "pay_other" } })],
          // Stripe collected another amount, or another currency.
          "GET pi_short": [stands("short", "succeeded", { amount_received: 1 })],
          "GET pi_euros": [stands("euros", "succeeded", { currency: "eur" })],
          "GET cs_pagepaid": [shows("pagepaid", "complete", "paid", { payment_intent: "pi_pagepaid" })],
          "GET pi_pagepaid": [stands("pagepaid", "succeeded")],
          "GET cs_pageopen": [open("pageopen"), open("pageopen"), shows("pageopen", "expired", "unpaid")],
          "POST cs_pageopen/expire": [shows("pageopen", "expired", "unpaid")],
          "GET cs_pagestays": [open("pagestays"), open("pagestays"), open("pagestays")],
          "POST cs_pagestays/expire": [lost],
          "GET cs_pageover": [shows("pageover", "expired", "unpaid"), shows("pageover", "expired", "unpaid")],
          "GET cs_pagefailed": [spent("pagefailed"), spent("pagefailed")],
          "GET pi_pagefailed": [declined("pagefailed"), declined("pagefailed")],
          "GET cs_pageother": [shows("pageother", "complete", "paid", { id: "cs_other" })],
          "GET pi_pair": [stands("pair", "succeeded")],
          "GET pi_unseen": [declined("unseen")],
          "GET pi_unseenpaid": [stands("unseenpaid", "succeeded")],
          ...ends("unheardof"),
          ...ends("failed"),
          "GET pi_failedpaid": [stands("failedpaid", "succeeded")],
          "GET pi_failedgone": [stands("failedgone", "succeeded", refunded)],
        });
        await again("b-first");
        await tell(inc, "paid", "pagepaid", "pair", "pairtwo", "credit", "unheard");
        await again("b-told");
        await forget();

        // A capture that Payments has recorded settles it, whatever nobody knows of another payment.
        await begin("settled");
        await succeeds("settled")();
        await hearsOf("settled", "pay_unknown");
        // The card was declined, so the buyer began again with another. Each of the two counts.
        const over = (of: string): Script => ({
          ["GET cs_" + of]: [spent(of), spent(of)],
          ["GET pi_" + of]: [declined(of), declined(of)],
        });
        const twice = ["again", "repaid", "latepaid", "lateended", "newer", "unsure"];
        for (const id of twice) {
          const first = id + "first";
          await place(id);
          expect(await pay(first, open(first), { for: [id], page: true }), first).toBe("pending-confirmation");
          // Stripe said that it is over.
          stripe.says(over(first));
          const asked = { orderId: "ord_" + id, buyerAccountId: buyer, paymentId: known(first).id };
          expect(await theirs.paying.payments.reconcileOrderPaymentBeforeDeadline(asked, context)).toBe("not-captured");
          stripe.asked();
          // Payments makes sure that the first one is over.
          const before = { ["GET cs_" + first]: [spent(first)], ["GET pi_" + first]: [declined(first)] };
          expect(await pay(id, stands(id, "processing"), { before }), id).toBe("pending-confirmation");
          // Ordering has only heard of the first of these.
          await hearsOf(id, known(id === "newer" ? first : id).id);
        }
        const collected = (of: string): Script => ({
          ["GET cs_" + of]: [spent(of)],
          ["GET pi_" + of]: [stands(of, "succeeded")],
        });
        stripe.says({
          ...stays("again"),
          ...over("againfirst"),
          "GET pi_repaid": [stands("repaid", "succeeded")],
          // The first one's capture counts only once the other one is over.
          ...stays("latepaid"),
          ...collected("latepaidfirst"),
          ...ends("lateended"),
          ...collected("lateendedfirst"),
          "GET pi_newer": [declined("newer")],
          ...over("newerfirst"),
          "GET pi_unsure": [lost],
        });
        await again("b-twice");
        await forget();

        // Stripe answers nobody now, so it is asked nothing more in that pass. The next one goes on after the order that
        // got no answer. One that nobody began to pay for is cancelled all the same.
        await begin("down", "busy", "cut", "garbled", "answered");
        await place("behind");
        stripe.says({
          "GET pi_down": [refusal(500)],
          "GET pi_busy": [refusal(429)],
          "GET pi_cut": [lost],
          "GET pi_garbled": [{ body: "<html>" }],
          "GET pi_answered": [stands("answered", "succeeded")],
        });
        await again("b-unanswered", { passes: 5, interval: 1 });
        await forget();

        // One that Stripe is still handling is left alone for a while, unless its order has another deadline by then.
        await begin("resting", "moved");
        const sooner = ago(30);
        const moves = () => hearsOf("moved", known("moved").id, sooner, running.orders);
        const moving = stands("moved", "processing");
        stripe.says({ ...stays("resting"), "GET pi_moved": [moving, { ...moving, first: moves }, moving, moving] });
        await again("b-resting", { passes: 2, interval: 1 });
        await forget();

        // Nothing is ended at Stripe while an evidence window is open.
        await begun("window", { page: true });
        for (const c of [control, otherControl])
          await c.query(
            `INSERT INTO evidence_window (window_id,state,opened_at,expires_at,retention_seconds,observed_mode,version)
              VALUES (repeat('a',32),'open',now(),now()+interval '1 hour',3600,'test',1)`,
          );
        stripe.says({ "GET cs_window": [open("window"), open("window")] });
        await again("b-window");
        for (const c of [control, otherControl]) await c.query("DELETE FROM evidence_window");
        await forget();
        console.info("b: payments");

        // What somebody hears while Stripe is asked counts.
        await begin("hookpaid", "hooksame", "hookfail", "hookfailpaid");
        await begin("readied", "readiedunseen", "gaveup", "gaveupunseen");
        /** It happens to the order on the side whose pass Stripe answers, and its page shows that or not yet. */
        const meanwhile = (of: string, happens: typeof isReady, seen: boolean): Reply => ({
          ...canceled(of),
          first: async () => {
            await happens(running, of);
            if (seen) await project(running);
          },
        });
        stripe.says({
          "GET pi_hookpaid": [
            { ...stands("hookpaid", "processing"), first: succeeds("hookpaid") },
            stands("hookpaid", "processing"),
          ],
          "GET pi_hooksame": [{ ...stands("hooksame", "succeeded"), first: succeeds("hooksame") }],
          "GET pi_hookfail": [
            { ...declined("hookfail"), first: fails("hookfail") },
            declined("hookfail"),
            declined("hookfail"),
            canceled("hookfail"),
          ],
          "POST pi_hookfail/cancel": [canceled("hookfail")],
          "GET pi_hookfailpaid": [
            { ...stands("hookfailpaid", "succeeded"), first: fails("hookfailpaid") },
            declined("hookfailpaid"),
          ],
          "GET pi_readied": [meanwhile("readied", isReady, true), canceled("readied")],
          "GET pi_readiedunseen": [meanwhile("readiedunseen", isReady, false), canceled("readiedunseen")],
          "GET pi_gaveup": [meanwhile("gaveup", isDropped, true), canceled("gaveup")],
          "GET pi_gaveupunseen": [meanwhile("gaveupunseen", isDropped, false), canceled("gaveupunseen")],
        });
        await again("c-meanwhile");
        await forget();
        // Or the buyer begins to pay with their bank, or with another card, or Ordering hears that they paid.
        await begin("extended", "restarted", "paidsince");
        const [bank, card] = [ago(-5 * 24 * 60), ago(1)];
        const hearing = (of: string, first: () => Promise<unknown>) => ({
          ["GET pi_" + of]: [{ ...canceled(of), first }, canceled(of)],
        });
        stripe.says({
          ...hearing("extended", () => hearsOf("extended", "pay_bank", bank, running.orders)),
          ...hearing("restarted", () => hearsOf("restarted", "pay_card", card, running.orders)),
          ...hearing("paidsince", () => tell(running.orders, "paidsince")),
        });
        await again("c-hears");
        await forget();
        console.info("c: meanwhile");

        // An order gives back what it took of its listings' purchase limits, and nothing else.
        type Claimed = Readonly<{ source?: string; units?: number; days?: number; status?: string }>;
        let claims = 0;
        const claim = (of: string, { source = "chk_" + of, units = 2, days = 0, status = "claimed" }: Claimed = {}) =>
          inc.query(
            `INSERT INTO ordering_listing_purchase_limit_claims (claim_id,source_type,source_reference_id,buyer_account_id,
              listing_id,quantity,status,claimed_at,released_at,usage_residue_upper_bound_units)
              VALUES ($1,'cart-checkout',$2,$3,$4,$5::int,$6::text,now()-$7*interval '1 day',CASE WHEN $6='released' THEN now() END,1)`,
            ["opl_" + String(++claims).padStart(3, "0"), source, buyer, "lst_" + of, units, status, days],
          );
        /** So many of the listing were bought today and altogether. */
        const used = (of: string, today = 5, altogether = 9) =>
          inc.query(
            `INSERT INTO ordering_listing_purchase_limit_usage (buyer_account_id,listing_id,marketplace_day,day_quantity,
              customer_account_quantity) VALUES ($1,$2,now()::date,$3,$4)`,
            [buyer, "lst_" + of, today, altogether],
          );
        const limits = async (db: PgQueryable) => {
          const told = await all(
            db,
            `SELECT claim_id AS at,source_reference_id||'/'||listing_id||'='||status AS said FROM ordering_listing_purchase_limit_claims
              UNION ALL SELECT listing_id,listing_id||'='||day_quantity||'/'||customer_account_quantity
              FROM ordering_listing_purchase_limit_usage ORDER BY 1`,
          );
          return told.map(({ said }) => String(said).replace(/chk_|lst_/gu, "")).join(" ");
        };
        for (const id of ["today", "yesterday", "tomuch", "given", "elsewhere"]) {
          await place(id, { source: "chk_" + id });
          await used(id);
        }
        await claim("today");
        await claim("yesterday", { days: 1 });
        await claim("tomuch", { units: 7 });
        await claim("given", { status: "released" });
        // The same listing bought at another time, and another listing at the same one.
        await claim("elsewhere", { source: "chk_another" });
        await claim("another", { source: "chk_elsewhere" });
        await used("another");
        await place("several", { source: "chk_several", listings: ["severaltwo", "several", "several"] });
        for (const id of ["several", "severaltwo"]) {
          await claim(id, { source: "chk_several" });
          await used(id);
        }
        await place("sourceless");
        await claim("sourceless");
        await used("sourceless");
        // Nothing was ever counted of this one.
        await place("uncounted", { source: "chk_uncounted" });
        await claim("uncounted");
        await again("d-claims");
        note("d-claims-left", await limits(orders));
        await forget();
        console.info("d: purchase limits");

        // An order whose facts nobody can read is the only one that is not cancelled, and the pass is not complete.
        for (const id of ["factsodd", "factsfree"]) await place(id);
        await createPostgresEventStore({ pool: inc }).appendToStream({
          streamId: "ordering.order-ord_factsodd",
          expectedVersion: "any",
          context,
          events: [{ eventType: "ordering.order.renamed", payload: {} }],
        });
        await again("e-facts");
        expect(await schedules(control)).toMatchObject([{ completed: false }]);
        await forget();
        console.info("e: facts nobody can read");

        // More of them than one pass takes up. One that stays open does not keep the others from having their turn, and
        // after the last one comes the first again, whose page may not show yet what became of it.
        await reserve("many0");
        for (let i = 1; i < 102; i++) await place("many" + i);
        await again("f-many", { passes: 3, interval: 1 });
        await forget();
        console.info("f: many");

        // From here on the native job is on its own, and the incumbent does the same work in one pass.
        const alone = async (tag: string, input?: Input) => {
          running = ours;
          await comeDue([control]);
          const ran = await probe(input);
          running = theirs;
          note(tag, ran, said(stripe.asked()), await news());
        };
        const follows = async (script: Script = {}) => {
          stripe.says(script);
          await comeDue([otherControl]);
          expect(await incumbent(theirs)).not.toContain("failed");
          stripe.asked();
          for (const [mine, other] of [
            [orders, inc],
            [paid, otherPaid],
          ] as const)
            expect(await rows(mine, since)).toEqual(await rows(other, since));
          await forget();
        };
        const lapse = () => control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'");

        // A pass that dies while it asks Stripe leaves everything as it was.
        await begin("killed");
        await prepare();
        const started = { kill: () => {} };
        stripe.says({ "GET pi_killed": [{ hangsUp: true, first: async () => started.kill() }] });
        await comeDue([control]);
        const asking = start();
        started.kill = asking.kill;
        note("g-asking", await asking.receipt, said(stripe.asked()), await news());
        await lapse();
        const killed = { "GET pi_killed": [stands("killed", "succeeded")] };
        stripe.says(killed);
        await alone("g-asked-again");
        await follows(killed);
        // One that dies between the two databases has told Payments what it heard, and Ordering nothing by halves:
        // somebody who buys more of the listing has its count.
        await begin("killedpaid");
        await place("killednext", { source: "chk_killednext" });
        await claim("killednext");
        await used("killednext");
        await prepare();
        const killedPaid = { "GET pi_killedpaid": [stands("killedpaid", "succeeded")] };
        stripe.says(killedPaid);
        await comeDue([control]);
        await holding(orders, async (busy) => {
          await busy.query("SELECT FROM ordering_listing_purchase_limit_usage FOR UPDATE");
          const cancelling = start();
          await waits();
          cancelling.kill();
          const receipt = await cancelling.receipt;
          note("g-cancelling", receipt, said(stripe.asked()), await news(), await limits(orders));
        });
        await lapse();
        await alone("g-cancelled");
        note("g-cancelled-limits", await limits(orders));
        await follows(killedPaid);
        console.info("g: killed");

        // A worker that lost its lease records and cancels nothing more.
        const loses = async () => {
          await control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
          );
          await wait(2500);
        };
        await begin("stolen");
        await place("stolennext");
        await prepare();
        stripe.says({ "GET pi_stolen": [{ ...stands("stolen", "succeeded"), first: loses }] });
        await alone("h-lost-asking");
        await control.query("DELETE FROM platform_control_leases");
        const stolen = { "GET pi_stolen": [stands("stolen", "succeeded")] };
        stripe.says(stolen);
        await comeDue([control]);
        const { losing } = await holding(orders, async (busy) => {
          await busy.query(streamOf("stolennext") + " FOR UPDATE");
          const losing = start();
          await waits();
          await loses();
          return { losing };
        });
        note("h-lost-cancelling", await losing.receipt, said(stripe.asked()), await news());
        await control.query("DELETE FROM platform_control_leases");
        await alone("h-kept");
        await follows(stolen);
        console.info("h: lost leases");

        // Two workers at once: the second one waits. Once the first one's lease ran out the second takes over, and
        // what both of them hear is recorded once.
        const second = { receipt: "" };
        const joins = (before: () => Promise<unknown>) => async () => {
          await before();
          second.receipt = await probe({ owner: "second-worker" });
          // Long enough for the first one to notice that it lost its lease, if it did.
          await wait(2500);
        };
        await begin("sharedone");
        await prepare();
        stripe.says({ "GET pi_sharedone": [{ ...stands("sharedone", "succeeded"), first: joins(async () => {}) }] });
        await alone("i-first");
        note("i-second-waits", second.receipt);
        await follows({ "GET pi_sharedone": [stands("sharedone", "succeeded")] });
        await begin("sharedtwo");
        await place("sharedthree");
        await prepare();
        const takesOver = joins(() => lapse().then(() => comeDue([control])));
        stripe.says({
          "GET pi_sharedtwo": [
            { ...stands("sharedtwo", "succeeded"), first: takesOver },
            stands("sharedtwo", "succeeded"),
          ],
        });
        await alone("i-first-too-slow");
        note("i-second-takes-over", second.receipt);
        await follows({ "GET pi_sharedtwo": [stands("sharedtwo", "succeeded")] });
        console.info("i: two workers");

        // Stripe takes longer than the job waits, which counts as no answer.
        const slow = ["slowa", "slowb", "slowc"];
        await begin(...slow);
        await prepare();
        const answers = (first?: () => Promise<unknown>): Script =>
          Object.fromEntries(
            slow.map((of) => ["GET pi_" + of, [{ ...stands(of, "succeeded"), ...(first ? { first } : {}) }]]),
          );
        stripe.says(answers(() => wait(12_000)));
        await alone("j-slow", { passes: 2, interval: 1 });
        // A worker that starts begins with the oldest.
        stripe.says(answers());
        await alone("j-next");
        await follows(answers());
        // It answers, but slowly. No order is begun after half a minute, and the next pass goes on with the others.
        const heavy = ["heavya", "heavyb", "heavyc"];
        await begin(...heavy);
        await prepare();
        const drags = (of: string): Reply => ({ ...stands(of, "processing"), first: () => wait(8_000) });
        stripe.says(Object.fromEntries(heavy.map((of) => ["GET pi_" + of, [drags(of), drags(of)]])));
        await alone("j-heavy", { passes: 2, interval: 1 });
        await follows(Object.assign({}, ...heavy.map((of) => stays(of))) as Script);
        console.info("j: slow answers");

        // Both workers know the job while one hands it to the other, and one of them runs each interval.
        await place("handone");
        await begin("handtwo");
        await prepare();
        stripe.says({ "GET pi_handtwo": [refusal(500)] });
        await alone("k-native");
        note("k-incumbent-waits", await incumbent(ours));
        await project(ours);
        await comeDue([control]);
        stripe.says({ "GET pi_handtwo": [stands("handtwo", "succeeded")] });
        note("k-incumbent", await incumbent(ours), said(stripe.asked()), await news());
        note("k-native-waits", await probe());
        await alone("k-native-again");
        await forget();
        console.info("k: handover and handback");

        // Payments' database does not say which payments an order has. One that Ordering knows is found all the same.
        await begun("unlisted", { unseen: true });
        await begin("unlistedpaid", "unlistedopen");
        stripe.says({
          "GET pi_unlistedpaid": [stands("unlistedpaid", "succeeded")],
          ...stays("unlistedopen"),
        });
        await prepare();
        const listed = "payments_payment_creation_reservations";
        for (const db of [paid, otherPaid]) await db.query(`ALTER TABLE ${listed} RENAME TO gone`);
        await both("l-unlisted");
        for (const db of [paid, otherPaid]) await db.query(`ALTER TABLE gone RENAME TO ${listed}`);
        await forget();
        // Nor how one of them stands, whose facts nobody can read.
        await begin("lostfacts");
        await createPostgresEventStore({ pool: otherPaid }).appendToStream({
          streamId: "payments.payment-" + known("lostfacts").id,
          expectedVersion: "any",
          context,
          events: [{ eventType: "payments.payment-lost", payload: {} }],
        });
        await again("l-lost-facts");
        await forget();
        // The worker's host names no database for the payments.
        await place("unnamed");
        await prepare();
        await alone("l-unnamed", { unnamed: true });
        await alone("l-named");
        await forget();
        // Somebody will not let go of an order.
        for (const id of ["locked", "unlocked"]) await place(id);
        await prepare();
        await holding(orders, async (busy) => {
          await busy.query(streamOf("locked") + " FOR UPDATE");
          await alone("l-locked");
        });
        expect(await schedules(control)).toMatchObject([{ completed: false }]);
        await alone("l-let-go");
        expect(await schedules(control)).toMatchObject([{ completed: true }]);
        // Neither runtime does anything without one of Ordering's tables.
        for (const db of [orders, inc]) await db.query("ALTER TABLE ordering_payment_capture_inputs RENAME TO gone");
        await comeDue();
        note("l-without-captures", await probe(), await incumbent(theirs));
        console.info("l: what it leaves open");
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

// What the native job listed, was done with and cancelled, and why each other order is still open; what it asked
// Stripe; and the facts it recorded, those of the payments first.
const RECEIPTS = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 |  | ",
  "a-again=not due |  | ",
  "a-shorter=not due",
  "b-first=ran 40 12 12 paid=capture-not-received moving=payment-open held=payment-open stubborn=payment-open odd=no-result gone=missing-at-stripe denied=stripe-refused-key strange=no-result other=reference-mismatch theirs=payment-mismatch short=capture-not-recorded euros=capture-not-recorded pagepaid=capture-not-received pagestays=payment-open pageother=no-result pair=capture-not-received pairtwo=capture-not-received unseen=payment-not-seen unseenpaid=capture-not-received unanswered=payment-being-created reserved=payment-not-of-order unknown=payment-not-of-order stranger=payment-not-of-order credit=capture-not-received creditopen=credit-payment-pending unheard=capture-not-received failedpaid=capture-not-received told=capture-not-applied | GET pi_paid, GET ch_paid, GET pi_moving, GET pi_moving, GET pi_held, GET pi_held, GET pi_declined, GET pi_declined, POST pi_declined/cancel, GET pi_declined, GET pi_ended, GET pi_ended, GET pi_stubborn, GET pi_stubborn, POST pi_stubborn/cancel, GET pi_stubborn, GET pi_odd, GET pi_gone, GET pi_denied, GET pi_strange, GET pi_other, GET ch_other, GET pi_theirs, GET ch_theirs, GET pi_short, GET ch_short, GET pi_euros, GET ch_euros, GET cs_pagepaid, GET pi_pagepaid, GET ch_pagepaid, GET cs_pageopen, GET cs_pageopen, POST cs_pageopen/expire, GET cs_pageopen, GET cs_pagestays, GET cs_pagestays, POST cs_pagestays/expire, GET cs_pagestays, GET cs_pageover, GET cs_pageover, GET cs_pagefailed, GET pi_pagefailed, GET cs_pagefailed, GET pi_pagefailed, GET cs_pageother, GET pi_pair, GET ch_pair, GET pi_unseen, GET pi_unseenpaid, GET ch_unseenpaid, GET pi_unheardof, GET pi_unheardof, POST pi_unheardof/cancel, GET pi_unheardof, GET pi_failed, GET pi_failed, POST pi_failed/cancel, GET pi_failed, GET pi_failedpaid, GET ch_failedpaid, GET pi_failedgone | paid+captured declined+cancelled ended+cancelled pagepaid+captured pageopen+cancelled pageover+cancelled pagefailed+failed pair+captured unseenpaid+captured unheardof+cancelled failed+cancelled failedpaid+captured unpaid+cancelled declined+cancelled ended+cancelled pageopen+cancelled pageover+cancelled pagefailed+cancelled unheardof+cancelled refused+cancelled nameless+cancelled failed+cancelled failedgone+cancelled sooner+cancelled",
  "b-told=ran 28 0 0 paid=capture-not-applied moving=payment-open held=payment-open stubborn=payment-open odd=no-result gone=missing-at-stripe denied=stripe-refused-key strange=no-result other=reference-mismatch theirs=payment-mismatch short=capture-not-recorded euros=capture-not-recorded pagepaid=capture-not-applied pagestays=payment-open pageother=no-result pair=capture-not-applied pairtwo=capture-not-applied unseen=payment-not-seen unseenpaid=capture-not-received unanswered=payment-being-created reserved=payment-not-of-order unknown=payment-not-of-order stranger=payment-not-of-order credit=capture-not-applied creditopen=credit-payment-pending unheard=capture-not-applied failedpaid=capture-not-received told=capture-not-applied | GET pi_moving, GET pi_moving, GET pi_held, GET pi_held, GET pi_stubborn, GET pi_stubborn, POST pi_stubborn/cancel, GET pi_stubborn, GET pi_odd, GET pi_gone, GET pi_denied, GET pi_strange, GET pi_other, GET ch_other, GET pi_theirs, GET ch_theirs, GET pi_short, GET ch_short, GET pi_euros, GET ch_euros, GET cs_pagestays, GET cs_pagestays, POST cs_pagestays/expire, GET cs_pagestays, GET cs_pageother, GET pi_unseen | ",
  "b-twice=ran 7 0 0 settled=capture-not-received again=payment-not-seen repaid=capture-not-received latepaid=capture-not-recorded lateended=capture-not-received newer=payment-not-seen unsure=processor-unreachable | GET pi_again, GET pi_again, GET cs_againfirst, GET pi_againfirst, GET pi_repaid, GET ch_repaid, GET pi_latepaid, GET pi_latepaid, GET cs_latepaidfirst, GET pi_latepaidfirst, GET ch_latepaidfirst, GET pi_lateended, GET pi_lateended, POST pi_lateended/cancel, GET pi_lateended, GET cs_lateendedfirst, GET pi_lateendedfirst, GET ch_lateendedfirst, GET pi_newer, GET cs_newerfirst, GET pi_newerfirst, GET cs_newerfirst, GET pi_newerfirst, GET pi_unsure | repaid+captured lateended+cancelled lateendedfirst+captured",
  "b-unanswered=ran 6 1 1 down=processor-unreachable busy=processor-unreachable cut=processor-unreachable garbled=processor-unreachable answered=processor-unreachable / ran 5 1 0 busy=processor-unreachable cut=processor-unreachable garbled=processor-unreachable answered=processor-unreachable / ran 4 1 0 cut=processor-unreachable garbled=processor-unreachable answered=processor-unreachable / ran 3 1 0 garbled=processor-unreachable answered=processor-unreachable / ran 2 1 0 answered=capture-not-received | GET pi_down, GET pi_busy, GET pi_cut, GET pi_garbled, GET pi_answered, GET ch_answered | answered+captured behind+cancelled",
  "b-resting=ran 2 0 0 resting=payment-open moved=payment-open / ran 2 0 0 moved=payment-open resting=payment-open | GET pi_resting, GET pi_resting, GET pi_moved, GET pi_moved, GET pi_moved, GET pi_moved | ",
  "b-window=ran 1 0 0 window=payment-open | GET cs_window, GET cs_window | ",
  "c-meanwhile=ran 8 5 1 hookpaid=capture-not-received hooksame=capture-not-received hookfailpaid=capture-not-received | GET pi_hookpaid, GET pi_hookpaid, GET pi_hooksame, GET ch_hooksame, GET pi_hookfail, GET pi_hookfail, GET pi_hookfail, POST pi_hookfail/cancel, GET pi_hookfail, GET pi_hookfailpaid, GET pi_hookfailpaid, GET ch_hookfailpaid, GET pi_readied, GET pi_readied, GET pi_readiedunseen, GET pi_readiedunseen, GET pi_gaveup, GET pi_gaveup, GET pi_gaveupunseen, GET pi_gaveupunseen | hookpaid+captured hooksame+captured hookfail+failed hookfail+cancelled hookfailpaid+failed hookfailpaid+captured readied+cancelled readiedunseen+cancelled gaveup+cancelled gaveupunseen+cancelled hookfail+cancelled readied+ready-for-fulfillment-recorded readiedunseen+ready-for-fulfillment-recorded gaveup+cancelled gaveupunseen+cancelled",
  "c-hears=ran 3 1 0 restarted=payment-unverified paidsince=capture-not-applied | GET pi_extended, GET pi_extended, GET pi_restarted, GET pi_restarted, GET pi_paidsince, GET pi_paidsince | extended+cancelled restarted+cancelled paidsince+cancelled",
  "d-claims=ran 8 8 8 |  | today+cancelled yesterday+cancelled tomuch+cancelled given+cancelled elsewhere+cancelled several+cancelled sourceless+cancelled uncounted+cancelled",
  "d-claims-left=another=5/9 elsewhere=5/9 given=5/9 several=3/7 severaltwo=3/7 sourceless=5/9 today=3/7 tomuch=0/2 yesterday=5/7 today/today=released yesterday/yesterday=released tomuch/tomuch=released given/given=released another/elsewhere=claimed elsewhere/another=claimed several/several=released several/severaltwo=released sourceless/sourceless=claimed uncounted/uncounted=released",
  "e-facts=ran 2 1 1 factsodd=record-refused |  | factsfree+cancelled",
  "f-many=ran 100 99 99 many0=payment-not-of-order / ran 2 2 2 / ran 100 99 0 many0=payment-not-of-order |  | 101 facts",
  "g-asking=no receipt | GET pi_killed | ",
  "g-asked-again=ran 1 0 0 killed=capture-not-received | GET pi_killed, GET ch_killed | killed+captured",
  "g-cancelling=no receipt | GET pi_killedpaid, GET ch_killedpaid | killedpaid+captured | killednext=5/9 killednext/killednext=claimed",
  "g-cancelled=ran 2 1 1 killedpaid=capture-not-received |  | killednext+cancelled",
  "g-cancelled-limits=killednext=3/7 killednext/killednext=released",
  "h-lost-asking=lease lost | GET pi_stolen, GET ch_stolen | ",
  "h-lost-cancelling=lease lost | GET pi_stolen, GET ch_stolen | stolen+captured",
  "h-kept=ran 2 1 1 stolen=capture-not-received |  | stolennext+cancelled",
  "i-first=ran 1 0 0 sharedone=capture-not-received | GET pi_sharedone, GET ch_sharedone | sharedone+captured",
  "i-second-waits=contended",
  "i-first-too-slow=lease lost | GET pi_sharedtwo, GET pi_sharedtwo, GET ch_sharedtwo, GET ch_sharedtwo | sharedtwo+captured sharedthree+cancelled",
  "i-second-takes-over=ran 2 1 1 sharedtwo=capture-not-received",
  "j-slow=ran 3 0 0 slowa=processor-unreachable slowb=processor-unreachable slowc=processor-unreachable / ran 2 0 0 slowb=processor-unreachable slowc=processor-unreachable | GET pi_slowa, GET pi_slowb | ",
  "j-next=ran 3 0 0 slowa=capture-not-received slowb=capture-not-received slowc=capture-not-received | GET pi_slowa, GET ch_slowa, GET pi_slowb, GET ch_slowb, GET pi_slowc, GET ch_slowc | slowa+captured slowb+captured slowc+captured",
  "j-heavy=ran 3 0 0 heavya=payment-open heavyb=payment-open / ran 1 0 0 heavyc=payment-open | GET pi_heavya, GET pi_heavya, GET pi_heavyb, GET pi_heavyb, GET pi_heavyc, GET pi_heavyc | ",
  "k-native=ran 2 1 1 handtwo=processor-unreachable | GET pi_handtwo | handone+cancelled",
  "k-incumbent-waits=not due",
  "k-incumbent=ran 1 0 0 handtwo=capture-not-received | GET pi_handtwo, GET ch_handtwo | handtwo+captured",
  "k-native-waits=not due",
  "k-native-again=ran 1 0 0 handtwo=capture-not-received |  | ",
  "l-unlisted=ran 3 0 0 unlisted=record-unavailable unlistedpaid=capture-not-received unlistedopen=record-unavailable | GET pi_unlistedpaid, GET ch_unlistedpaid, GET pi_unlistedopen, GET pi_unlistedopen | unlistedpaid+captured",
  "l-lost-facts=ran 1 0 0 lostfacts=record-refused |  | ",
  "l-unnamed=ran 1 0 0 unnamed=record-unavailable |  | ",
  "l-named=ran 1 1 1 |  | unnamed+cancelled",
  "l-locked=ran 2 1 1 locked=record-unavailable |  | unlocked+cancelled",
  "l-let-go=ran 2 2 1 |  | locked+cancelled",
  "l-without-captures=database refused | failed",
];

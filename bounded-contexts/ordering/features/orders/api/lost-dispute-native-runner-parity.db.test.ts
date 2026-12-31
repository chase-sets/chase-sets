import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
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
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createStripePaymentProcessorGateway } from "../../../../../infrastructure/stripe-payments/index";
import { module as payments } from "../../../../payments/index";
import { createPaymentsServices } from "../../../../payments/support/runtime-support/services";
import { createOrderPaymentDeadlineWorkerPorts } from "../../../../payments/support/runtime-support/worker-jobs";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../../payments/tests/test-support/checkout-processing-fee-policy";
import { module as ordering } from "../../../index";
import { createOrderingServices } from "../../../support/runtime-support/services";
import {
  createOrderingLostDisputeRunners,
  createOrderingRefundedOrderRunners,
} from "../../../support/runtime-support/worker-jobs";
import { buildOrderingOrderProjectionHandlers } from "../read-model/projection";
import type { LostDisputeCancellationResult, ReadLostPaymentCoverage } from "./lost-dispute-cancellation";
import type { ReadOrderRefundedInFull, RefundedOrderCancellationResult } from "./refunded-order-cancellation";
import { shipFromAddress, shippingAddress, taxSnapshot } from "./runtime-test-harness";

// The fixture of the crate's job over payment deadlines, whose binary runs all three.
const name = "ordering_payment_deadline_runner_parity";
const lostJob = "ordering.payment-dispute-lost";
const refundedJob = "ordering.refunded-order-cancellation";
type Job = typeof lostJob | typeof refundedJob;
const worker = "dispute-worker";
const intervalOf = { [lostJob]: 300_000, [refundedJob]: 60_000 } as const;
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
  const url = process.env.LOST_DISPUTE_RUNNER_URL,
    marker = process.env.LOST_DISPUTE_RUNNER_MARKER,
    binary = process.env.LOST_DISPUTE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.LOST_DISPUTE_RUNNER_PG_MAJOR ?? "18";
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
    throw new Error("invalid lost dispute runner fixture");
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
        GRANT SELECT ON ordering_order_payment_disputes,ordering_fulfillment_cancellation_inputs TO ${target};
        GRANT SELECT ON ordering_order_refund_totals,ordering_order_refund_timeline_pages TO ${target};
        GRANT SELECT,UPDATE ON ordering_listing_purchase_limit_claims,ordering_listing_purchase_limit_usage TO ${target}`);
  await paid.query("GRANT SELECT ON event_store_events,event_store_streams TO " + paying);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ${lease};
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ${lease}`);
  return { orders, paid, control, inc, otherPaid, otherControl, passwords };
}

/** Every order by its name. */
const namedIn = (text: string) => text.replaceAll("ord_", "");

/** Since when the job acts on lost disputes, in both runtimes. */
const from = new Date(Date.now() - 24 * 60 * 60_000).toISOString();

/** One runtime's own copy of everything. */
type Side = Readonly<{ orders: PgTransactionalPool; paid: PgTransactionalPool; control: PgTransactionalPool }>;

const orderingOf = (db: PgTransactionalPool) =>
  createOrderingServices(db, { inventoryCleanupAuthority: { kind: "not-mounted" } });
/** Payments as the worker has it. Nothing here asks Stripe, so its address leads nowhere. */
const paymentsOf = (db: PgTransactionalPool) =>
  createPaymentsServices(db, {
    processorGateway: createStripePaymentProcessorGateway({
      secretKey: "sk_test_lost_dispute_fixture",
      publishableKey: "pk_test_lost_dispute_fixture",
      webhookSecret: "whsec_lost_dispute_fixture",
      apiBaseUrl: "http://127.0.0.1:9",
    }),
    checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(quotedCheckoutProcessingFeePolicyValue),
  });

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

/** What a pass said of its orders, in one form for both runtimes. */
type Told = Readonly<{ due: number; cancelled: number; kept: string[]; unclear: string[]; failed: number }>;

/** Passes of one worker's own scheduled runner. `asked` happens before Payments answers. */
async function incumbent(
  { orders, paid, control }: Side,
  { job = lostJob, passes = 1, interval = intervalOf[job] }: Pick<Input, "job" | "passes" | "interval"> = {},
  asked: () => Promise<unknown> = async () => {},
) {
  type Result = LostDisputeCancellationResult | RefundedOrderCancellationResult;
  const log: Result[] = [];
  const ports = createOrderPaymentDeadlineWorkerPorts({ payments: paymentsOf(paid) });
  const readLostPaymentCoverage: ReadLostPaymentCoverage = async (order) => {
    await asked();
    return ports.readLostPaymentCoverage!(order as never);
  };
  const readOrderRefundedInFull: ReadOrderRefundedInFull = async (order) => {
    await asked();
    return ports.readOrderRefundedInFull!(order);
  };
  const createRunners = job === lostJob ? createOrderingLostDisputeRunners : createOrderingRefundedOrderRunners;
  const runners = createRunners({
    services: { ordering: orderingOf(orders) },
    config: { lostDisputeCancellationFrom: from },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: (_: string, { result }: { result: Result }) => void log.push(result) },
    ports: { readLostPaymentCoverage, readOrderRefundedInFull },
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  const told: (Told | "not due")[] = [];
  for (let pass = 0; pass < passes; pass++) {
    // Its interval is fixed, and the native job is given a short one for several passes in a row.
    if (pass > 0) await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
    const ran = await leased(control, "job:" + job, worker, () => runners[0]!.runOnce({} as never)).then(
      () => true,
      () => false,
    );
    const result = log.pop();
    if (!result) {
      told.push("not due");
      continue;
    }
    expect(ran).toBe(result.failed === 0);
    told.push({
      due: result.checked,
      cancelled: result.cancelled,
      // Of the orders refunded in part this job names none, in either runtime.
      kept: "keptForStaff" in result ? result.keptForStaff.map(namedIn) : [],
      unclear: "waiting" in result ? result.waiting.map(namedIn) : [],
      failed: result.failed,
    });
  }
  if (interval !== intervalOf[job])
    await control.query(
      "UPDATE platform_scheduled_runners SET interval_ms=$1::int,next_run_at=last_started_at+$1::int*interval '1 millisecond'",
      [interval],
    );
  return told;
}

/** The native job's passes in the same form. It names each order that failed, where the incumbent counts them. */
const inOneForm = (said: string) =>
  said.split(" / ").map((pass): Told | string => {
    const [, due, , cancelled, rest] = /^ran (\d+) (\d+) (\d+)(.*)$/u.exec(pass) ?? [];
    if (due === undefined) return pass;
    const stays = [...rest!.matchAll(/ (\S+)=([a-z-]+)/gu)].map(([, of, code]) => [of!, code!] as const);
    const by = (wanted: string) => stays.filter(([, code]) => code === wanted).map(([of]) => of);
    const [kept, unclear] = [by("kept-for-staff"), by("outcome-unclear")];
    const failed = stays.length - kept!.length - unclear!.length;
    return { due: Number(due), cancelled: Number(cancelled), kept: kept!, unclear: unclear!, failed };
  });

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

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

type Started = Readonly<{ receipt: Promise<string>; kill: () => void }>;
/** `unnamed` is a host that names no database for the payments. */
type Input = Readonly<{
  job?: Job;
  interval?: number;
  owner?: string;
  passes?: number;
  unnamed?: boolean;
  since?: string;
}>;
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
  work: (start: Start) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "lost-dispute-runner-"));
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
      const start: Start = ({
        job = lostJob,
        interval = intervalOf[job],
        owner = worker,
        passes = 1,
        unnamed = false,
        since = from,
      } = {}) => {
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
        const does = job === lostJob ? { from: since } : { refunded: true };
        const input = { target, ...named, control, marker: config.marker, interval, owner, passes, ...does };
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
  "gives up natively on the unshipped orders whose payment was lost in a dispute or refunded, with the incumbent's facts",
  async () => {
    if (!config) throw new Error("missing lost dispute fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { orders, paid, control, inc, otherPaid, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const ours: Side = { orders, paid, control };
      const theirs: Side = { orders: inc, paid: otherPaid, control: otherControl };
      const deciding = orderingOf(inc).orders;

      // Everything is staged on the incumbent's side and copied before each pass.
      let reached: GlobalPosition | undefined;
      const project = async () => {
        const handlers = buildOrderingOrderProjectionHandlers(inc);
        const store = createPostgresEventStore({ pool: inc });
        for (;;) {
          const fresh = await store.readAll({ afterGlobalPosition: reached, limit: 500 });
          if (!fresh.length) return;
          for (const event of fresh) {
            await handlers[event.eventType]?.(toTransportEvent(event));
            reached = event.globalPosition;
          }
        }
      };
      let since = Date.now();
      const comeDue = async (due: readonly PgQueryable[] = [control, otherControl]) => {
        for (const c of due) await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      const share = async () => {
        await copy(pools.admin);
        since = Date.now();
        await comeDue();
      };
      /** Both runtimes have the same things to do. */
      const prepare = async () => {
        await project();
        await share();
      };
      /** Takes every order out of the job's sight, so that the next ones are on their own. */
      const forget = async () => {
        await project();
        await inc.query(
          "TRUNCATE ordering_order_payment_disputes,ordering_order_refund_totals,ordering_order_refund_timeline_pages",
        );
      };
      const decides = (of: string, command: object) =>
        deciding.commandHandler({ streamId: "ordering.order-ord_" + of, command: command as never, context });
      /** The buyer orders the listing, and unless `unpaid` pays for it. */
      const place = async (of: string, { unpaid = false } = {}) => {
        const [orderId, reservationRequestId] = ["ord_" + of, "rsv_" + of];
        const [sellerAccountId, inventoryItemId] = ["acc_seller", "inv_" + of];
        await decides(of, {
          type: "CreateOrder",
          orderId,
          sourceType: "cart-checkout",
          sourceReferenceId: "chk_" + of,
          buyerAccountId: buyer,
          sellerAccountId,
          shippingOption: "standard",
          itemSubtotalAmount: "20.00",
          shippingBaseAmount: "5.00",
          shippingDiscountAmount: "0.00",
          shippingChargeAmount: "5.00",
          shippingPlanSnapshot: {},
          salesTaxAmount: "0.00",
          taxSnapshot,
          totalAmount: "25.00",
          shippingDestinationSnapshot: shippingAddress,
          shippingOriginSnapshot: shipFromAddress,
          commercialTermsSnapshot: {
            marketplaceSalesFeeAmount: "1.00",
            sellerNetAmount: "19.00",
            termsScheduleId: "cts_default",
            termsAgreementId: null,
            termsResolvedAt: "2026-06-12T10:30:00.000Z",
          },
          lines: [
            {
              lineId: "oli_" + of,
              listingId: "lst_" + of,
              inventoryItemId,
              catalogItemId: "cat_1",
              productId: "cat_1::",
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
            },
          ],
          reservationRequests: [{ reservationRequestId, inventoryItemId, sellerAccountId, quantity: 1 }],
        });
        const confirmedAt = new Date().toISOString();
        await decides(of, {
          type: "RecordReservationConfirmed",
          reservationRequestId,
          holdId: "hld_" + of,
          confirmedAt,
        });
        if (!unpaid) await decides(of, { type: "MarkReadyForFulfillment", readyForFulfillmentAt: confirmedAt });
      };
      /** Fulfillment told Ordering how the order's shipment stands. */
      const ships = (of: string, status = "awaiting-package", db: PgQueryable = inc) =>
        db.query(
          `INSERT INTO ordering_fulfillment_cancellation_inputs (order_id,shipment_id,shipment_status,package_status,created_at,updated_at)
            VALUES ($1,$2,$3,'none','2026-12-01T00:00:00Z','2026-12-02T03:04:05.678912Z')
            ON CONFLICT (order_id) DO UPDATE SET shipment_status=EXCLUDED.shipment_status`,
          ["ord_" + of, "shp_" + of, status],
        );
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      type Heard = Readonly<{ id?: string; payment?: string; state?: string; ended?: string | null; db?: PgQueryable }>;
      /** Payments told Ordering of a dispute of the order's payment. */
      const hears = (
        of: string,
        { id = "dp_" + of, payment = of, state = "lost", ended = ago(60), db = inc }: Heard = {},
      ) =>
        db.query(
          `INSERT INTO ordering_order_payment_disputes (order_id,provider_dispute_id,payment_id,state,opened_at,reported_at,ended_at)
            VALUES ($1,$2,$3,$4,'2026-12-01T00:00:00Z','2026-12-02T00:00:00Z',$5)`,
          ["ord_" + of, id, "pay_" + payment, state, ended],
        );
      type Report = readonly [id: string, state: string, amount: string, at?: string];
      type Share = readonly [order: string, amount: string];
      type Paid = Readonly<{
        for?: readonly string[];
        refunded?: string;
        disputes?: readonly Report[];
        /** What each order can be refunded, which is all of the payment where it does not say. */
        caps?: readonly Share[];
        /** The refunds that were completed, each of one order. */
        refunds?: readonly Share[];
        odd?: boolean;
      }>;
      const cents = (amount: string) => Math.round(Number(amount) * 100);
      /** The payment `of` as Payments has it: 25.00 for these orders, what was refunded of it, and its disputes. */
      const pays = async (
        of: string,
        {
          for: paidFor = [of],
          refunded,
          disputes = [["dp_" + of, "lost", "25.00"]],
          caps,
          refunds = [],
          odd,
        }: Paid = {},
      ) => {
        const [paymentId, at] = ["pay_" + of, "2026-12-01T00:00:00.000Z"];
        const orderIds = paidFor.map((order) => "ord_" + order);
        const says = (type: string, more: object) => ({
          eventType: "payments.payment-" + type,
          payload: { paymentId, orderIds, ...more },
        });
        const events = [
          says("created", {
            buyerAccountId: buyer,
            amount: "25.00",
            balanceCreditAmount: "5.00",
            processorAmount: "20.00",
            currencyCode: "usd",
            processorName: "stripe",
            processorPaymentKind: "payment-intent",
            processorPaymentReference: "pi_" + of,
            processorStatus: "processing",
            sourceContext: "checkout",
            sourceReferenceId: "chk_" + of,
            createdAt: at,
            ...(caps ? { orderRefundCaps: caps.map(([order, amount]) => ({ orderId: "ord_" + order, amount })) } : {}),
          }),
          says("captured", { processorStatus: "succeeded", capturedAt: at }),
          ...(refunded
            ? [says("refunded", { refundId: "rfd_" + of, amount: refunded, refundedAmount: refunded, refundedAt: at })]
            : []),
          ...refunds.map(([order, amount], i) => {
            const before = refunds.slice(0, i + 1).reduce((sum, [, amount]) => sum + cents(amount), 0);
            const orderRefundAmounts = [{ orderId: "ord_" + order, amount }];
            const refundedAmount = (before / 100).toFixed(2);
            return says("refunded", {
              refundId: `rfd_${of}_${i}`,
              amount,
              refundedAmount,
              orderRefundAmounts,
              refundedAt: at,
            });
          }),
          ...disputes.map(([providerDisputeId, disputeLifecycleState, amount, disputedAt = at]) =>
            says("disputed", { providerDisputeId, disputeLifecycleState, amount, disputedAt }),
          ),
          ...(odd ? [says("lost", {})] : []),
        ];
        await createPostgresEventStore({ pool: otherPaid }).appendToStream({
          streamId: "payments.payment-" + paymentId,
          expectedVersion: "any",
          context,
          events: events as never,
        });
      };
      /** Paid orders that wait for their package, whose payments Ordering heard were lost. */
      const waitsFor = async (...names: string[]) => {
        for (const of of names) {
          await place(of);
          await ships(of);
          await hears(of);
        }
      };
      /** The same, and the bank gave back all of each. */
      const loses = async (...names: string[]) => {
        await waitsFor(...names);
        for (const of of names) await pays(of);
      };
      type Parcel = Readonly<{ shipment?: string; parcel?: string; prepared?: string; cancelled?: string }>;
      /** Fulfillment told Ordering that nobody has packed the order yet, unless it says more. */
      const awaits = (
        of: string,
        { shipment = "awaiting-package", parcel = "awaiting-package", prepared, cancelled }: Parcel = {},
        db: PgQueryable = inc,
      ) =>
        db.query(
          `INSERT INTO ordering_fulfillment_cancellation_inputs
            (order_id,shipment_id,shipment_status,package_status,package_prepared_at,cancelled_at,created_at,updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,'2026-12-01T00:00:00Z','2026-12-02T03:04:05.678912Z')
            ON CONFLICT (order_id) DO UPDATE SET shipment_status=EXCLUDED.shipment_status,package_status=EXCLUDED.package_status,
              package_prepared_at=EXCLUDED.package_prepared_at,cancelled_at=EXCLUDED.cancelled_at`,
          ["ord_" + of, "shp_" + of, shipment, parcel, prepared ?? null, cancelled ?? null],
        );
      type Refund = Readonly<{ payment?: string; status?: string; at?: string; id?: string }>;
      /** Payments told Ordering of a refund of the order. */
      const refunded = async (
        of: string,
        amount: string,
        { payment = of, status = "issued", at = ago(2), id = "rfd_" + of }: Refund = {},
      ) => {
        await inc.query(
          `INSERT INTO ordering_order_refund_timeline_pages (refund_id,order_id,payment_id,amount,currency_code,status,requested_at)
            VALUES ($1,$2,$3,$4,'usd',$5,'2026-12-01T00:00:00Z')`,
          [id, "ord_" + of, "pay_" + payment, amount, status],
        );
        await inc.query(
          `INSERT INTO ordering_order_refund_totals (order_id,refunded_amount,currency_code,refunded_at) VALUES ($1,$2,'usd',$3)
            ON CONFLICT (order_id) DO UPDATE SET refunded_amount=ordering_order_refund_totals.refunded_amount+EXCLUDED.refunded_amount`,
          ["ord_" + of, amount, at],
        );
      };
      type Given = Pick<Paid, "caps" | "refunds" | "odd"> &
        Readonly<{ unpaid?: boolean; silent?: boolean; unheard?: boolean }>;
      /**
       * Paid orders that wait for their package, with what was refunded of their payment: all of it, unless it says
       * how much. Ordering has heard of it unless it is `unheard`, and Payments knows it unless it is `silent`.
       */
      const refunds = async (of: string, { unpaid, silent, unheard, caps, refunds: given, odd }: Given = {}) => {
        const shares = given ?? [[of, "25.00"] as const];
        const named = [...new Set([of, ...shares.map(([order]) => order)])];
        for (const order of named) {
          await place(order, { unpaid });
          await awaits(order);
        }
        if (!silent) await pays(of, { for: named, caps, refunds: shares, disputes: [], odd });
        if (unheard) return;
        for (const [i, [order, amount]] of shares.entries())
          await refunded(order, amount, { payment: of, id: `rfd_${of}_${i}` });
      };
      /** What the buyer took of the listing's limit with this order: two of the five units they bought today. */
      const limits = async (...names: string[]) => {
        for (const of of names) {
          await inc.query(
            `INSERT INTO ordering_listing_purchase_limit_claims (claim_id,source_type,source_reference_id,buyer_account_id,
              listing_id,quantity,status,claimed_at,usage_residue_upper_bound_units)
              VALUES ($1,'cart-checkout',$2,$3,$4,2,'claimed',now(),1)`,
            ["opl_" + of, "chk_" + of, buyer, "lst_" + of],
          );
          await inc.query(
            `INSERT INTO ordering_listing_purchase_limit_usage (buyer_account_id,listing_id,marketplace_day,day_quantity,
              customer_account_quantity) VALUES ($1,$2,now()::date,5,9)`,
            [buyer, "lst_" + of],
          );
        }
      };
      const leftOf = async (db: PgQueryable, of: string) => {
        const [left] = await all(
          db,
          `SELECT day_quantity,customer_account_quantity,status FROM ordering_listing_purchase_limit_usage
            JOIN ordering_listing_purchase_limit_claims USING (listing_id) WHERE listing_id=$1`,
          ["lst_" + of],
        );
        return [left?.day_quantity, left?.customer_account_quantity, left?.status].join(" ");
      };

      async function parity() {
        expect(await rows(orders, since)).toEqual(await rows(inc, since));
        expect(await rows(paid, since)).toEqual(await rows(otherPaid, since));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      /** The native job's cancellations since the last pass was prepared, and since when their packages were packed. */
      const news = async () => {
        const told = await all(
          orders,
          `SELECT stream_id,payload->>'reason' AS reason,payload->>'packingStartedAt' AS packing FROM event_store_events
            WHERE event_type='ordering.order.cancelled' AND recorded_at>=$1 ORDER BY global_position`,
          [new Date(since).toISOString()],
        );
        const facts = told.map(({ stream_id, reason, packing }) => {
          const of = String(stream_id).replace("ordering.order-ord_", "");
          const why = reason === "payment-dispute-lost" ? "" : ":" + String(reason);
          return of + why + (packing ? "@" + String(packing) : "");
        });
        return facts.length > 50 ? facts.length + " cancelled" : facts.join(" ");
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };

      await prepare();
      await withProbe(config, passwords, async (start) => {
        let job: Job = lostJob;
        const probe = (input?: Input) => start({ job, ...input }).receipt;
        /** The native job and the incumbent's over the same orders. */
        const both = async (tag: string, input: Pick<Input, "passes" | "interval"> = {}) => {
          const ran = await probe(input);
          note(tag, ran, await news());
          expect(inOneForm(ran), tag).toEqual(await incumbent(theirs, { job, ...input }));
          await parity();
        };
        /** The native job on its own. The incumbent then does the same work in one pass. */
        const alone = async (tag: string, input?: Input) => {
          await comeDue([control]);
          note(tag, await probe(input), await news());
        };
        const follows = async () => {
          await comeDue([otherControl]);
          await incumbent(theirs, { job });
          await parity();
          await forget();
        };
        /** Returns once a pass waits for something that somebody else has. */
        const waits = async () => {
          const locked = "SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'";
          for (let waited = 0; waited < 400; waited++) {
            if ((await pools.admin.query(locked)).rows.length > 0) return;
            await wait(10);
          }
          throw new Error("the job never waited for anybody");
        };
        const streamOf = (of: string) => `SELECT FROM event_store_streams WHERE stream_id='ordering.order-ord_${of}'`;

        // One worker runs the job at a time, at most once in its interval, and knows since when.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        note("a-since-a-day", await probe({ since: "2026-12-01" }));
        await both("a-empty");
        await both("a-again");
        console.info("a: schedule");

        // The bank gave these back whole, whatever the seller did with the package so far.
        await loses("free", "packed", "labelled", "prepared");
        await ships("packed", "packing");
        await inc.query("UPDATE ordering_fulfillment_cancellation_inputs SET packing_started_at=$1 WHERE order_id=$2", [
          "2026-12-03T04:05:06.789123Z",
          "ord_packed",
        ]);
        await ships("labelled", "label-attached");
        await ships("prepared", "awaiting-label");
        await limits("free", "packed");
        // Part of it was refunded before, it was lost in two disputes, or won in one and lost in another.
        await waitsFor("refunded", "twice", "won");
        await pays("refunded", { refunded: "5.00", disputes: [["dp_refunded", "lost", "20.00"]] });
        await hears("twice", { id: "dp_b", payment: "twice" });
        await pays("twice", {
          disputes: [
            ["dp_twice", "lost", "15.00"],
            ["dp_b", "lost", "10.00"],
          ],
        });
        await hears("won", { id: "dp_c", state: "won" });
        await pays("won", {
          disputes: [
            ["dp_c", "won", "25.00"],
            ["dp_won", "lost", "25.00"],
          ],
        });
        // One payment for two orders.
        for (const of of ["paira", "pairb"]) {
          await place(of);
          await ships(of);
          await hears(of, { payment: "pair" });
        }
        await pays("pair", { for: ["paira", "pairb"] });
        // Staff decide when the bank gave back a part, less what was refunded or not.
        await waitsFor("part", "partrefunded");
        await pays("part", { disputes: [["dp_part", "lost", "24.99"]] });
        await pays("partrefunded", { refunded: "10.00", disputes: [["dp_partrefunded", "lost", "10.00"]] });
        // Payments does not say these were lost: it knows a later state, a further dispute, or not the payment.
        await waitsFor("changed", "further", "unknown", "stranger");
        await pays("changed", {
          disputes: [
            ["dp_changed", "lost", "25.00"],
            ["dp_changed", "won", "25.00", "2026-12-02T00:00:00.000Z"],
          ],
        });
        await pays("further", {
          disputes: [
            ["dp_further", "lost", "25.00"],
            ["dp_new", "needs_response", "25.00"],
          ],
        });
        await pays("stranger", { for: ["somebody"] });
        // These have left, have a problem or no known shipment, or a dispute of them is open.
        await loses("shipped", "exception", "unheard", "disputed");
        await ships("shipped", "dispatched");
        await ships("exception", "exception");
        await inc.query("DELETE FROM ordering_fulfillment_cancellation_inputs WHERE order_id='ord_unheard'");
        await hears("disputed", { id: "dp_open", state: "open", ended: null });
        // Their disputes ended too early, or a moment ago.
        for (const of of ["early", "fresh"]) {
          await place(of);
          await ships(of);
          await pays(of);
        }
        await hears("early", { ended: new Date(Date.parse(from) - 1).toISOString() });
        await hears("fresh", { ended: ago(4) });
        // The pages of these say something else than their facts.
        await loses("gone");
        await limits("gone");
        await place("ahead", { unpaid: true });
        await ships("ahead");
        await hears("ahead");
        await pays("ahead");
        // Nobody can read the facts of this payment.
        await waitsFor("damaged");
        await pays("damaged", { odd: true });
        await project();
        await decides("gone", { type: "CancelOrder", cancelledAt: ago(1), reason: "buyer-request" });
        await inc.query("UPDATE ordering_order_pages SET status='ready-for-fulfillment' WHERE order_id='ord_ahead'");
        await share();
        await both("b-first");
        for (const of of ["free", "packed", "gone"]) note("b-limits-" + of, await leftOf(orders, of));
        // What was cancelled has left the list, and the others stay in it.
        await prepare();
        await both("b-second");
        await forget();
        console.info("b: outcomes");

        // More than a pass takes. One stays for staff, and each pass goes on after the last one.
        await loses(...Array.from({ length: 101 }, (_, i) => "many" + String(i + 1).padStart(3, "0")));
        await waitsFor("many000");
        await pays("many000", { disputes: [["dp_many000", "lost", "1.00"]] });
        await prepare();
        await both("c-many", { passes: 3, interval: 1 });
        await forget();
        console.info("c: many");

        // While Payments is asked another dispute is opened, the package leaves, or the seller begins to pack.
        const changes = async (db: PgQueryable) => {
          await hears("reopened", { id: "dp_again", state: "open", ended: null, db });
          await ships("left", "dispatched", db);
          await ships("begun", "packing", db);
        };
        await loses("begun", "left", "reopened");
        await prepare();
        const asking = await holding(paid, async (busy) => {
          await busy.query("LOCK TABLE event_store_events");
          const asking = start();
          await waits();
          await changes(orders);
          return asking;
        });
        note("d-meanwhile", await asking.receipt, await news());
        let changed = false;
        await incumbent(theirs, {}, async () => {
          if (!changed) await changes(inc);
          changed = true;
        });
        await parity();
        await forget();
        console.info("d: meanwhile");

        /** What holds of either job, over orders that `gives` has it cancel. Their names begin with `p`. */
        const failures = async (e: string, f: string, p: string, gives: (...names: string[]) => Promise<void>) => {
          // A pass that dies while it cancels an order leaves it as it was, limits included.
          await gives(p + "killed");
          await limits(p + "killed");
          await prepare();
          await holding(orders, async (busy) => {
            await busy.query(streamOf(p + "killed") + " FOR UPDATE");
            const cancelling = start({ job });
            await waits();
            cancelling.kill();
            note(e + "-killed", await cancelling.receipt, await news(), await leftOf(orders, p + "killed"));
          });
          await control.query("UPDATE platform_control_leases SET expires_at=now()-interval '1 second'");
          await alone(e + "-again");
          note(e + "-again-limits", await leftOf(orders, p + "killed"));
          await follows();
          // A worker that lost its lease cancels nothing more.
          await gives(p + "stolen");
          await prepare();
          const { losing } = await holding(orders, async (busy) => {
            await busy.query(streamOf(p + "stolen") + " FOR UPDATE");
            const losing = start({ job });
            await waits();
            await control.query(
              "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'",
            );
            await wait(2500);
            return { losing };
          });
          note(e + "-lost-lease", await losing.receipt, await news());
          await control.query("DELETE FROM platform_control_leases");
          // Of two workers at once one runs the job.
          await comeDue([control]);
          const two = await Promise.all([probe(), probe({ owner: "second-worker" })]);
          const idle = two.map((said) => (said === "not due" ? "contended" : said)).sort();
          note(e + "-two-workers", idle.join(" / "), await news());
          await follows();
          // Somebody will not let go of an order. The others have their turn, and the pass does not count.
          await gives(p + "locked", p + "unlocked");
          await prepare();
          await holding(orders, async (busy) => {
            await busy.query(streamOf(p + "locked") + " FOR UPDATE");
            await alone(e + "-locked");
          });
          expect(await schedules(control)).toMatchObject([{ completed: false }]);
          await alone(e + "-let-go");
          expect(await schedules(control)).toMatchObject([{ completed: true }]);
          await follows();
          // The worker's host names no database for the payments.
          await gives(p + "unnamed");
          await prepare();
          await alone(e + "-unnamed", { unnamed: true });
          await alone(e + "-named");
          await follows();
          console.info(e + ": failures");

          // Both workers know the job while one hands it to the other, and one of them runs each interval. The page
          // of the order they cancelled lags behind, and neither cancels it twice.
          await gives(p + "handed");
          await prepare();
          await alone(f + "-native");
          expect(await incumbent(ours, { job })).toEqual(["not due"]);
          await comeDue([control]);
          expect(await incumbent(ours, { job })).toMatchObject([{ due: 1, cancelled: 0, failed: 0 }]);
          note(f + "-native-waits", await probe());
          await alone(f + "-native-again");
          console.info(f + ": handover and handback");
        };
        await failures("e", "f", "", loses);

        // The same worker's job over the orders that were refunded before anybody packed them.
        job = refundedJob;
        await forget();
        await prepare();
        for (const c of [control, otherControl]) await c.query("DELETE FROM platform_scheduled_runners");
        await both("g-empty");
        await both("g-again");
        // Refunded whole: at once, in two steps, or with another order of its payment that keeps a part.
        await refunds("rwhole");
        await limits("rwhole");
        await refunds("rtwice", {
          refunds: [
            ["rtwice", "10.00"],
            ["rtwice", "15.00"],
          ],
        });
        await refunds("rpaira", {
          caps: [
            ["rpaira", "10.00"],
            ["rpairb", "15.00"],
          ],
          refunds: [
            ["rpaira", "10.00"],
            ["rpairb", "5.00"],
          ],
        });
        // In part, by as little as a cent, or of a payment that Payments does not know or that is not the order's.
        await refunds("rpart", { refunds: [["rpart", "24.99"]] });
        await refunds("runknown", { silent: true });
        await place("rstranger");
        await awaits("rstranger");
        await refunded("rstranger", "25.00", { payment: "rwhole" });
        // Nobody can read the facts of this payment.
        await refunds("rdamaged", { odd: true });
        // The page of the first says that it was paid, which its facts do not, and the second was cancelled.
        await refunds("rahead", { unpaid: true });
        await refunds("rgone");
        await limits("rgone");
        // Somebody has begun to pack these, or their shipment was cancelled or is not known.
        const begun = ["rpacking", "rlabel", "rprepared", "rclosed", "runheard"];
        for (const of of begun) await refunds(of);
        await awaits("rpacking", { shipment: "packing" });
        await awaits("rlabel", { parcel: "packed" });
        await awaits("rprepared", { prepared: ago(3) });
        await awaits("rclosed", { cancelled: ago(3) });
        await inc.query("DELETE FROM ordering_fulfillment_cancellation_inputs WHERE order_id='ord_runheard'");
        // The refund of these was asked for, was for nothing, or was completed a moment ago.
        for (const of of ["rasked", "rnothing", "rfresh"]) await refunds(of, { unheard: true });
        await refunded("rasked", "25.00", { status: "requested" });
        await refunded("rnothing", "0.00");
        await project();
        await decides("rgone", { type: "CancelOrder", cancelledAt: ago(1), reason: "buyer-request" });
        await inc.query("UPDATE ordering_order_pages SET status='ready-for-fulfillment' WHERE order_id='ord_rahead'");
        await refunded("rfresh", "25.00", { at: ago(0) });
        await share();
        await both("g-first");
        for (const of of ["rwhole", "rgone"]) note("g-limits-" + of, await leftOf(orders, of));
        await inc.query(
          "UPDATE ordering_order_refund_totals SET refunded_at=now()+interval '1 hour' WHERE order_id='ord_rfresh'",
        );
        await prepare();
        await both("g-second");
        await forget();
        console.info("g: refunds");

        for (let i = 1; i <= 101; i++) await refunds("rmany" + String(i).padStart(3, "0"));
        await refunds("rmany000", { refunds: [["rmany000", "1.00"]] });
        await prepare();
        await both("h-many", { passes: 3, interval: 1 });
        await forget();
        console.info("h: many refunds");

        // While Payments is asked the seller begins to pack, or somebody cancels the shipment.
        const packs = async (db: PgQueryable) => {
          await awaits("rbegun", { shipment: "packing" }, db);
          await awaits("rstopped", { cancelled: ago(1) }, db);
        };
        for (const of of ["rbegun", "rstill", "rstopped"]) await refunds(of);
        await prepare();
        const packing = await holding(paid, async (busy) => {
          await busy.query("LOCK TABLE event_store_events");
          const asking = start({ job });
          await waits();
          await packs(orders);
          return asking;
        });
        note("i-meanwhile", await packing.receipt, await news());
        let packed = false;
        await incumbent(theirs, { job }, async () => {
          if (!packed) await packs(inc);
          packed = true;
        });
        // The two wrote down the cancelled shipment at times of their own.
        for (const db of [orders, inc])
          await db.query("UPDATE ordering_fulfillment_cancellation_inputs SET cancelled_at=NULL");
        await parity();
        await forget();
        console.info("i: meanwhile");

        await failures("j", "k", "r", async (...names) => {
          for (const of of names) await refunds(of);
        });
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native job listed, was done with and cancelled, and why each other order stays; and the cancellations it
// recorded, with the time since when a package was packed.
const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-since-a-day=fixture refused",
  "a-empty=ran 0 0 0 | ",
  "a-again=not due | ",
  "b-first=ran 18 10 9 ahead=record-refused damaged=record-refused changed=outcome-unclear further=outcome-unclear stranger=outcome-unclear unknown=outcome-unclear part=kept-for-staff partrefunded=kept-for-staff | free labelled@2026-12-02T03:04:05.678Z packed@2026-12-03T04:05:06.789Z paira pairb prepared@2026-12-02T03:04:05.678Z refunded twice won",
  "b-limits-free=3 7 released",
  "b-limits-packed=3 7 released",
  "b-limits-gone=3 7 released",
  "b-second=ran 8 0 0 ahead=record-refused damaged=record-refused changed=outcome-unclear further=outcome-unclear stranger=outcome-unclear unknown=outcome-unclear part=kept-for-staff partrefunded=kept-for-staff | ",
  "c-many=ran 100 99 99 many000=kept-for-staff / ran 2 2 2 / ran 100 99 0 many000=kept-for-staff | 101 cancelled",
  "d-meanwhile=ran 3 3 1 | begun@2026-12-02T03:04:05.678Z",
  "e-killed=no receipt |  | 5 9 claimed",
  "e-again=ran 1 1 1 | killed",
  "e-again-limits=3 7 released",
  "e-lost-lease=lease lost | ",
  "e-two-workers=contended / ran 1 1 1 | stolen",
  "e-locked=ran 2 1 1 locked=record-unavailable | unlocked",
  "e-let-go=ran 2 2 1 | unlocked locked",
  "e-unnamed=ran 1 0 0 unnamed=record-unavailable | ",
  "e-named=ran 1 1 1 | unnamed",
  "f-native=ran 1 1 1 | handed",
  "f-native-waits=not due",
  "f-native-again=ran 1 1 0 | handed",
  "g-empty=ran 0 0 0 | ",
  "g-again=not due | ",
  "g-first=ran 10 9 4 rdamaged=record-refused | rahead:support-cancel-order rpaira:support-cancel-order rtwice:support-cancel-order rwhole:support-cancel-order",
  "g-limits-rwhole=3 7 released",
  "g-limits-rgone=3 7 released",
  "g-second=ran 5 4 0 rdamaged=record-refused | ",
  "h-many=ran 100 100 99 / ran 2 2 2 / ran 100 100 0 | 101 cancelled",
  "i-meanwhile=ran 3 3 1 | rstill:support-cancel-order",
  "j-killed=no receipt |  | 5 9 claimed",
  "j-again=ran 1 1 1 | rkilled:support-cancel-order",
  "j-again-limits=3 7 released",
  "j-lost-lease=lease lost | ",
  "j-two-workers=contended / ran 1 1 1 | rstolen:support-cancel-order",
  "j-locked=ran 2 1 1 rlocked=record-unavailable | runlocked:support-cancel-order",
  "j-let-go=ran 2 2 1 | runlocked:support-cancel-order rlocked:support-cancel-order",
  "j-unnamed=ran 1 0 0 runnamed=record-unavailable | ",
  "j-named=ran 1 1 1 | runnamed:support-cancel-order",
  "k-native=ran 1 1 1 | rhanded:support-cancel-order",
  "k-native-waits=not due",
  "k-native-again=ran 1 1 0 | rhanded:support-cancel-order",
];

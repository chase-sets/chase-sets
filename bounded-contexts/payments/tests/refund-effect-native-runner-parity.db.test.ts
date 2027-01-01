import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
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
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { JsonObject } from "@chase-sets/primitives/json";
import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import { module as payments } from "../index";
import { buildPaymentsOrderInputProjectionHandlers } from "../features/payments/integrations/order-input/order-input-projection";
import { buildPaymentProjectionHandlers } from "../features/payments/read-model/projection";
import { reservePaymentCreation } from "../features/payments/read-model/queries";
import { createPaymentsServices } from "../support/runtime-support/services";
import { createPaymentsWalletFundingReconciliationRunners } from "../support/runtime-support/worker-jobs";

const name = "payments_refund_effect_runner_parity";
const job = "payments.refund-decisions";
const worker = "refund-worker";
const intervalMs = 5 * 60 * 1000;
const at = "2026-10-04T12:00:00.000Z";
const groups = {
  cancellation: {
    projection: "payments-order-cancellation-refund-effect",
    // By manifest order.
    keys: [
      "payments-order-cancellation-refund-effect:ordering:v1",
      "payments-order-cancellation-refund-effect:payments:v1",
    ],
    sources: ["ordering", "payments"],
  },
  support: {
    projection: "payments-support-refund-effect",
    keys: ["payments-support-refund-effect:platform-operations:v1", "payments-support-refund-effect:fulfillment:v1"],
    sources: ["platform-operations", "fulfillment"],
  },
} as const;
type Group = keyof typeof groups;
/** Each login by the name the probe is given it under, with its role and the schema it reads or writes. */
const logins = {
  target: ["refund_effect_target_writer", "refund_effect_native"],
  control: ["refund_effect_lease_writer", "refund_effect_control"],
  ordering: ["refund_effect_ordering_reader", "refund_effect_ordering"],
  payments: ["refund_effect_payments_reader", "refund_effect_native"],
  support: ["refund_effect_support_reader", "refund_effect_support"],
  fulfillment: ["refund_effect_labels_reader", "refund_effect_labels"],
} as const;
const roles = Object.values(logins).map(([role]) => role);
const schemas = [
  "refund_effect_native",
  "refund_effect_incumbent",
  "refund_effect_control",
  "incumbent_control",
  "refund_effect_ordering",
  "refund_effect_support",
  "refund_effect_labels",
] as const;

function configuration() {
  const url = process.env.PAYMENTS_REFUND_EFFECT_RUNNER_URL,
    marker = process.env.PAYMENTS_REFUND_EFFECT_RUNNER_MARKER,
    binary = process.env.PAYMENTS_REFUND_EFFECT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_REFUND_EFFECT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_refund_effect_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_refund_effect_runner_parity$/u.test(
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
    throw new Error("invalid payments refund effect runner fixture");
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
          [name, "payments-refund-effect-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, [role, schema]] of Object.values(logins).entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const [native, inc, control, otherControl, ordering, support, labels] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Payments' whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(payments, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // Positions start apart, so each checkpoint names the source its member read.
  for (const [events, role, start] of [
    [ordering, "refund_effect_ordering_reader", 1001],
    [support, "refund_effect_support_reader", 2001],
    [labels, "refund_effect_labels_reader", 3001],
  ] as const) {
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
    await events.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH " + start);
    await events.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${role}`);
  }
  await native.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO refund_effect_payments_reader",
  );
  // A decision reads the pages, keeps its effect, appends to the payment and the refund, and reserves the request to
  // the processor. It never changes a stored event, nor a request that is reserved.
  await native.query(`GRANT SELECT ON payments_order_inputs,payments_payment_pages,payments_payment_orders,payments_payment_creation_reservations TO refund_effect_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON payments_order_cancellation_refund_effects,payments_support_refund_effects TO refund_effect_target_writer;
        GRANT SELECT,INSERT,UPDATE ON payments_return_label_sources TO refund_effect_target_writer;
        GRANT SELECT,INSERT ON payments_provider_operations,payments_reconciliation_runs TO refund_effect_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO refund_effect_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO refund_effect_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO refund_effect_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_projection_measure_publication_parts TO refund_effect_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO refund_effect_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO refund_effect_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO refund_effect_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO refund_effect_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO refund_effect_lease_writer`);
  return { native, inc, control, otherControl, ordering, support, labels, passwords };
}

type Side = Readonly<{ db: PgTransactionalPool; control: PgTransactionalPool }>;
type Sources = Readonly<Record<"ordering" | "platform-operations" | "fulfillment", PgTransactionalPool>>;

/**
 * Payments' services as the worker builds them, but for the request to the processor that follows a commit: neither
 * side makes it here, because natively payments.reconciliation does.
 */
function services(db: PgTransactionalPool) {
  const aware = createProjectionAwarePool(db);
  return createPaymentsServices(
    new Proxy(aware, {
      get: (target, property) =>
        property === "deferUntilBackendReleased" ? () => true : (Reflect.get(target, property) as unknown),
    }),
  );
}

/** One group as the worker builds it, on `target`. */
function incumbent(of: Group, target: PgTransactionalPool, sources: Sources) {
  const { projection, keys, sources: contexts } = groups[of];
  const own = services(target);
  const matches = payments.buildSubscriptions!(own).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName).sort()).toEqual([...contexts].sort());
  const runners = matches.map((s) =>
    createSubscriptionRunner(
      "payments",
      target,
      s.sourceContextName === "payments" ? target : sources[s.sourceContextName as keyof Sources],
      s,
    ),
  );
  const built = (payments.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(built).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "payments",
        pool: target,
        services: own,
        projectionHandlerSets: [],
        module: {
          ...payments,
          eventSubscriptions: payments.eventSubscriptions?.filter((s) => s.projectionName === projection),
          eventReactions: [],
          buildProjectionGroups: () => built,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group?.subscriptionRunners.map((r) => [r.errorPolicy, r.checkpointBatchSize])).toEqual([
    ["strict-per-stream", 100],
    ["strict-per-stream", 100],
  ]);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return group!;
}

const leaseOf = (of: Group) => "projection-group:payments." + groups[of].projection;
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

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
/** The job that asks Stripe for what the native side only reserves. */
const submission = "payments.reconciliation";
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed FROM platform_scheduled_runners
      WHERE runner_name<>$1 ORDER BY 1`,
    [submission],
  );
/** What each table says that differs by design. */
const apart: Readonly<Record<string, readonly string[]>> = {
  // The native runner records a fixed rejection, the incumbent the error's own message and stack.
  event_projection_poison_events: ["error_message", "error_stack"],
  // Only the native target's leases are taken for others, too.
  event_subscription_applications: ["error_message", "lease_fencing_token"],
  event_subscription_checkpoints: ["lease_fencing_token"],
};
/**
 * Every row of every table, each as a text. A minted id, and every time since `since`, is replaced by what kind of
 * thing it is; what was there before must be as it was.
 */
async function rows(db: PgQueryable, since: number) {
  const now = Date.now();
  const plain = (text: string) =>
    text
      .replace(/evt_[0-9A-HJKMNP-TV-Z]{26}/gu, "evt_*")
      // The two runtimes name an unexpected failure in their own words.
      .replace(/failed unexpectedly \([^)]*\)/gu, "failed unexpectedly (*)")
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)/gu, (time) => {
        const ms = Date.parse(time);
        if (ms < since || ms > now + 1000) return time;
        // A time in a fact has the milliseconds JavaScript writes.
        return time.endsWith("Z") ? (/\.\d{3}Z$/u.test(time) ? "now in a fact" : time) : "now";
      });
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const kept: Record<string, string[]> = {};
  for (const { name } of tables) {
    const found = await all(db, `SELECT to_jsonb(t)-$1::text[] AS row FROM "${String(name)}" t`, [
      apart[String(name)] ?? [],
    ]);
    if (found.length) kept[String(name)] = found.map(({ row }) => plain(JSON.stringify(row))).sort();
  }
  return kept;
}
async function generation(db: PgQueryable, of: Group) {
  const [found] = await all(
    db,
    `SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g
      LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1`,
    [groups[of].projection],
  );
  return found;
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

type ProbeInput =
  | Readonly<{ group: Group; step?: "recover" | "rebuild"; retry?: string; checkpoint?: string }>
  | Readonly<{ job: number }>;
type Probe = (input: ProbeInput) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "payments-refund-effect-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const endpoints = Object.fromEntries(
        Object.entries(logins).map(([given, [role]], i) => {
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
          return [given, u.href];
        }),
      );
      const probe: Probe = async (input) => {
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
          if (result.length > 1024) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ ...endpoints, marker: config.marker, owner: worker, ...input }));
        if (!(await done)) throw new Error("payments refund effect runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string") throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      for (const group of ["cancellation", "support"] as const) expect(await probe({ group })).toBe("pass refused");
      expect(await probe({ job: intervalMs })).toBe("pass refused");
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
  "decides Payments' refunds natively with the incumbent's effects, reservations, waiting events, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing payments refund effect fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const since = Date.now();
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { native, inc } = fixture;
      const ours: Side = { db: native, control: fixture.control };
      const theirs: Side = { db: inc, control: fixture.otherControl };
      const sides = [ours, theirs] as const;
      const sources: Sources = {
        ordering: fixture.ordering,
        "platform-operations": fixture.support,
        fulfillment: fixture.labels,
      };

      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_refund_fixture",
          audit: { performedByUserId: "usr_fixture", forAccountId: "acc_buyer" },
          ...extra,
        }) as unknown as EventStoreContext;
      const append = (
        pool: PgTransactionalPool,
        streamId: string,
        eventType: string,
        payload: Record<string, unknown>,
        extra?: object,
      ) =>
        createPostgresEventStore({ pool }).appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType, payload: payload as JsonObject }],
        });
      // Payments' own facts are appended to the native target's store, and the same rows copied to the incumbent's, so
      // both give the same positions to what they append next.
      const recorded = async (streamId: string, eventType: string, payload: Record<string, unknown>) => {
        await append(native, streamId, eventType, payload);
        const [from, to] = [schemas[0], schemas[1]];
        await pools.admin.query(
          `INSERT INTO ${to}.event_store_streams SELECT * FROM ${from}.event_store_streams WHERE stream_id=$1
            ON CONFLICT (stream_id) DO UPDATE SET current_version=EXCLUDED.current_version,updated_at=EXCLUDED.updated_at`,
          [streamId],
        );
        await pools.admin.query(
          `INSERT INTO ${to}.event_store_events SELECT * FROM ${from}.event_store_events e WHERE stream_id=$1
            AND NOT EXISTS (SELECT FROM ${to}.event_store_events o WHERE o.stream_id=e.stream_id AND o.stream_version=e.stream_version)`,
          [streamId],
        );
        await pools.admin.query(
          `SELECT setval('${to}.event_store_events_global_position_seq',(SELECT max(global_position) FROM ${from}.event_store_events))`,
        );
      };
      const each = async (work: (db: PgTransactionalPool) => Promise<unknown>) => {
        for (const { db } of sides) await work(db);
      };
      // Effects that wait are tried in the order they were last written, and by id within one millisecond. Each
      // side has its own clock, so no two of its writes may share one.
      await each((db) =>
        db.query(`CREATE FUNCTION take_a_moment() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN PERFORM pg_sleep(0.002); RETURN NULL; END $$;
          CREATE TRIGGER take_a_moment AFTER INSERT OR UPDATE ON payments_order_cancellation_refund_effects
            FOR EACH ROW EXECUTE FUNCTION take_a_moment();
          CREATE TRIGGER take_a_moment AFTER INSERT OR UPDATE ON payments_support_refund_effects
            FOR EACH ROW EXECUTE FUNCTION take_a_moment()`),
      );

      type Orders = Readonly<Record<string, string>>;
      const orderIds = (orders: Orders) => Object.keys(orders).map((of) => "ord_" + of);
      /** What Payments reads of these orders. */
      const readOrders = (orders: Orders) =>
        each(async (db) => {
          for (const [of, total] of Object.entries(orders))
            await buildPaymentsOrderInputProjectionHandlers(db)["ordering.order.created"]!({
              data: {
                orderId: "ord_" + of,
                sourceType: "cart-checkout",
                sourceReferenceId: null,
                buyerAccountId: "acc_buyer",
                sellerAccountId: "acc_seller",
                totalAmount: total,
                commercialTermsSnapshot: {
                  marketplaceSalesFeeAmount: "0.00",
                  sellerNetAmount: total,
                  termsScheduleId: null,
                  termsAgreementId: null,
                  termsResolvedAt: at,
                },
              },
              timing: { recordedAt: at },
            } as never);
        });
      const page = (of: string, type: "created" | "captured") => {
        const { created, captured } = paid.get(of)!;
        const [streamVersion, data] = type === "created" ? [1, created] : [2, captured];
        return each((db) =>
          buildPaymentProjectionHandlers(db)["payments.payment-" + type]!({ streamVersion, data } as never),
        );
      };
      const paid = new Map<string, Readonly<{ created: JsonObject; captured: JsonObject }>>();
      /** A payment for these orders, as far as it `got`, and what Payments `read` of it and of them. */
      const pay = async (
        of: string,
        orders: Orders,
        options: Readonly<{
          fee?: string;
          wallet?: string;
          caps?: Orders;
          got?: "created" | "captured";
          read?: "nothing" | "orders" | "created" | "captured";
        }> = {},
      ) => {
        const { fee = "0.00", wallet = "0.00", got = "captured", read = got } = options;
        const total = [fee, ...Object.values(orders)].reduce((sum, money) => sum + moneyToCents(money), 0n);
        const paymentId = "pay_" + of;
        const caps = Object.entries(options.caps ?? orders).map(([id, amount]) => ({ orderId: "ord_" + id, amount }));
        const amount = centsToMoneyAmount(total);
        const created = {
          paymentId,
          buyerAccountId: "acc_buyer",
          orderIds: orderIds(orders),
          orderRefundCaps: caps,
          amount,
          balanceCreditAmount: wallet,
          processorAmount: centsToMoneyAmount(total - moneyToCents(wallet)),
          marketplaceSalesFeeAmount: "0.00",
          marketplaceCheckoutFeeAmount: fee,
          sellerNetAmount: amount,
          sellerPayoutAmount: amount,
          sellerPayouts: [],
          currencyCode: "usd",
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: "pi_" + of,
          processorClientSecret: null,
          processorStatus: "succeeded",
          sourceContext: null,
          sourceReferenceId: null,
          createdAt: at,
        };
        const captured = {
          paymentId,
          orderIds: orderIds(orders),
          marketplaceCheckoutFeeAmount: fee,
          orderRefundCaps: caps,
          processorStatus: "succeeded",
          capturedAt: at,
        };
        paid.set(of, { created, captured });
        if (read !== "nothing") await readOrders(orders);
        await each((db) =>
          reservePaymentCreation(db, {
            paymentId,
            buyerAccountId: "acc_buyer",
            orderIds: orderIds(orders),
            createdAt: at,
          }),
        );
        await recorded("payments.payment-" + paymentId, "payments.payment-created", created);
        if (got === "captured") await capture(of);
        if (read === "created" || read === "captured") await page(of, "created");
        if (read === "captured") await page(of, "captured");
      };
      const capture = (of: string) =>
        recorded("payments.payment-pay_" + of, "payments.payment-captured", paid.get(of)!.captured);
      /**
       * A report of a dispute of the payment for `of`, at a minute past noon. The payment's page has it too, unless it
       * is not `read`.
       */
      const dispute = async (
        of: string,
        state: "created" | "updated" | "won" | "lost",
        minute: number,
        {
          read = true,
          ...more
        }: Readonly<{ read?: boolean; amount?: string; disputeMessage?: string }> & Record<string, unknown> = {},
      ) => {
        const { created } = paid.get(of)!;
        const paymentId = "pay_" + of;
        const data = {
          paymentId,
          orderIds: created.orderIds,
          buyerAccountId: "acc_buyer",
          amount: created.amount,
          currencyCode: "usd",
          processorName: "stripe",
          processorPaymentReference: "pi_" + of,
          providerEventId: `evt_${of}_${state}_${minute}`,
          providerDisputeId: "dp_" + of,
          providerChargeReference: null,
          processorStatus: "disputed",
          disputeStatus: "charge.dispute." + state,
          disputeMessage: state === "won" || state === "lost" ? state : "needs_response",
          disputeLifecycleState: state,
          disputeReason: "fraudulent",
          disputeEvidenceDueAt: null,
          sellerPayouts: [],
          disputedAt: `2026-10-06T12:${String(minute).padStart(2, "0")}:00.000Z`,
          ...more,
        };
        await recorded("payments.payment-" + paymentId, "payments.payment-disputed", data);
        if (!read) return;
        const [stream] = await all(
          native,
          "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id=$1",
          ["payments.payment-" + paymentId],
        );
        await each((db) =>
          buildPaymentProjectionHandlers(db)["payments.payment-disputed"]!({
            streamVersion: stream!.version,
            data,
          } as never),
        );
      };
      const readCancellation = (of: string) =>
        each((db) =>
          buildPaymentsOrderInputProjectionHandlers(db)["ordering.order.cancelled"]!({
            data: { orderId: "ord_" + of, cancelledAt: at },
          } as never),
        );
      const recordCancellation = (of: string, extra?: object) =>
        append(
          sources.ordering,
          "ordering.order-" + of,
          "ordering.order.cancelled",
          { orderId: "ord_" + of, reason: "seller-cannot-fulfill", cancelledAt: at },
          extra,
        );
      const cancel = async (...orders: string[]) => {
        for (const of of orders) {
          await readCancellation(of);
          await recordCancellation(of);
        }
      };
      const support = (of: string, type: string, payload: Record<string, unknown>) =>
        append(sources["platform-operations"], "support.support-request-" + of, "support.support-request." + type, {
          supportRequestId: "sup_" + of,
          ...payload,
        });
      /** The request about the order of the same name ends in this. */
      const resolve = (of: string, resolutionType: string, refundAmount: string | null = null, order = of) =>
        support(of, "resolved", {
          orderId: "ord_" + order,
          resolution: { resolutionType, refundAmount, summary: "As agreed", resolvedAt: at },
        });
      const deliverReturn = (of: string) =>
        support(of, "return-delivered", { deliveredAt: at, returnRefundReleaseDueAt: "2026-10-09T12:00:00.000Z" });
      const releaseReturn = (of: string) =>
        support(of, "return-refund-released", { orderId: "ord_" + of, releasedAt: "2026-10-09T12:00:00.000Z" });
      /** Support's decision on a return whose condition was disputed. */
      const decided = (of: string, outcome: string, refundAmount: string | null = null) =>
        support(of, "return-decided", {
          orderId: "ord_" + of,
          outcome,
          refundAmount,
          reason: "Seen on the pictures",
          decidedAt: "2026-10-08T12:00:00.000Z",
          decidedByAccountId: "acc_support",
        });
      const remedy = (of: string, seller: string, platform: string, more: Record<string, unknown> = {}) =>
        support(of, "refund-released.v1", {
          factSchemaVersion: 1,
          remedyId: "rem_" + of,
          idempotencyKey: "release:" + of,
          causationId: "evt_authorized",
          policyVersion: "coverage-1",
          occurredAt: "2026-10-05T12:00:00.000Z",
          coverageId: platform === "0.00" ? null : "cov_" + of,
          refundAmount: centsToMoneyAmount(moneyToCents(seller) + moneyToCents(platform)),
          currencyCode: "USD",
          allocation: {
            sellerFundedAmount: seller,
            platformFundedAmount: platform,
            currencyCode: "usd",
            fundingKind: platform === "0.00" ? "seller-funded" : seller === "0.00" ? "platform-funded" : "split",
          },
          refundTrigger: "operator-release",
          ...more,
        });
      const label = (of: string, type: string, payload: Record<string, unknown>) =>
        append(sources.fulfillment, "fulfillment.return-shipment-" + of, "fulfillment.return-shipment." + type, {
          returnShipmentId: "rsh_" + of,
          ...payload,
        });
      const requestLabel = (of: string, costPayer = "buyer") =>
        label(of, "requested.v2", { supportRequestId: "sup_" + of, costPayer, requestedAt: at });
      const readyLabel = (of: string, postageAmountCents: number | null) =>
        label(of, "label-ready.v1", { postageAmountCents, postageCurrency: "usd", readyAt: at });
      const voidLabel = (of: string, refundStatus: string) =>
        label(of, "label-voided.v1", { refundStatus, voidedAt: at });

      const pass = (of: Group, { db, control }: Side) =>
        leased(control, leaseOf(of), worker, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(of, db, sources)).runOnce({
            ...ctx,
            settleIdleCheckpoints: true,
          }),
        );
      /** One pass of the worker's own scheduled runner: how many effects it looked at. */
      const scheduled = async ({ db, control }: Side) => {
        let checked = "not due";
        const runners = createPaymentsWalletFundingReconciliationRunners({
          services: { payments: services(db) },
          config: { paymentReconciliationIntervalMs: intervalMs, workerId: worker, leaseTtlMs: 30_000 },
          controlPlane: createPostgresPlatformControlPlane(control),
          logger: {
            info: (_: string, { result }: { result: { checked: number } }) => {
              checked = String(result.checked);
            },
            warn: () => {},
            error: () => {},
          },
        } as never);
        const runner = runners.find((candidate) => candidate.name === job);
        expect({ kind: runner?.kind, leaseName: runner?.leaseName }).toEqual({ kind: "job", leaseName: undefined });
        await leased(control, "job:" + job, worker, () => runner!.runOnce({} as never));
        return checked;
      };
      const comeDue = async () => {
        for (const { control } of sides)
          await control.query("UPDATE platform_scheduled_runners SET next_run_at=now() WHERE runner_name<>$1", [
            submission,
          ]);
      };
      /**
       * When ours submits refunds after this work, in seconds after the job's last start. That start is this many
       * seconds from now, and the job was to run again `wait` seconds after it.
       */
      const submitsAfter = async (start: number, wait: number, work: () => Promise<void>) => {
        await ours.control.query(
          `INSERT INTO platform_scheduled_runners (runner_name,interval_ms,last_started_at,next_run_at,updated_at)
            SELECT $1,300000,at,at+$3::integer*interval '1 second',at FROM (SELECT now()+$2::integer*interval '1 second' AS at) AS started
            ON CONFLICT (runner_name) DO UPDATE SET last_started_at=EXCLUDED.last_started_at,next_run_at=EXCLUDED.next_run_at`,
          [submission, start, wait],
        );
        await work();
        const [next] = await all(
          ours.control,
          `SELECT CASE WHEN next_run_at<=now() THEN 'due' ELSE extract(epoch FROM next_run_at-last_started_at)::integer::text END AS at
            FROM platform_scheduled_runners WHERE runner_name=$1`,
          [submission],
        );
        return next?.at;
      };

      const parity = async () => {
        expect(await rows(native, since)).toEqual(await rows(inc, since));
        expect(await schedules(ours.control)).toEqual(await schedules(theirs.control));
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: (string | number)[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      let reached = 0;
      let known = new Set<string>();
      /** The effects that changed since the last look, and what was appended to Payments. */
      const news = async () => {
        const effect = (table: string, key: string) =>
          all(
            native,
            `SELECT concat_ws(' ',regexp_replace(${key},'^(ord|sup)_',''),status,refund_id,requested_amount,
                CASE WHEN waiting_events IS NULL THEN failure_message
                ELSE format('%s waiting: %s',jsonb_array_length(waiting_events),waiting_events->0->>'reason') END,
                waiting_events->0->>'awaits') AS row
              FROM ${table} ORDER BY ${key}`,
          );
        const found = [
          ...(await effect("payments_order_cancellation_refund_effects", "order_id")),
          ...(await effect("payments_support_refund_effects", "support_request_id")),
          ...(await all(
            native,
            `SELECT concat_ws(' ',reconciliation_run_id,status,summary->>'not_returned_amount',summary->>'reason') AS row
              FROM payments_reconciliation_runs
              WHERE kind IN ('support-remedy-refund-not-made','refund-after-lost-dispute') ORDER BY 1`,
          )),
        ].map(({ row }) => String(row));
        const changed = found.filter((row) => !known.has(row));
        known = new Set(found);
        const told: string[] = [];
        for (const { stream_id, event_type, at } of await all(
          native,
          `SELECT stream_id,event_type,global_position::int AS at FROM event_store_events
            WHERE global_position>$1 AND performed_by_user_id='usr_fixture' ORDER BY global_position`,
          [reached],
        )) {
          reached = Number(at);
          const minted = String(event_type).replace(/^payments\.(?:payment-)?/u, "");
          if (!["created", "captured", "disputed"].includes(minted))
            told.push(String(stream_id).replace(/^payments\.(?:payment-|refund-)/u, "") + "+" + minted);
        }
        return [changed.join("; "), told.join(" ")] as const;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        /** The native pass and the incumbent's over the same facts. */
        const both = async (tag: string, group: Group) => {
          const receipt = await probe({ group });
          await pass(group, theirs);
          note(tag, receipt, ...(await news()));
          await parity();
        };
        const decide = async (tag: string) => {
          await comeDue();
          const receipt = await probe({ job: intervalMs });
          const checked = await scheduled(theirs);
          note(tag, receipt, checked, ...(await news()));
          await parity();
        };
        /** Recovery steps until one settles or refuses, starting after `first`. */
        const recover = async (group: Group, first?: string) => {
          const steps = first ? [first] : [];
          const settled = (step = "") =>
            step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
          for (let i = 0; i < 6 && !settled(steps.at(-1)); i++) steps.push(await probe({ group, step: "recover" }));
          return steps.join(",");
        };
        const sync = (group: Group) =>
          leased(theirs.control, leaseOf(group), worker, (ctx) =>
            syncProjectionGroup(incumbent(group, inc, sources), ctx),
          ).then(
            () => "completed",
            (error: unknown) => (error instanceof Error ? error.message : "rejected"),
          );
        const loseMarker = (key: string) =>
          each((db) => db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]));

        for (const group of ["cancellation", "support"] as const) {
          for (const side of sides)
            await leased(side.control, leaseOf(group), worker, (ctx) =>
              rebuildProjectionGroup(incumbent(group, side.db, sources), ctx),
            );
          await both("empty-" + group, group);
          note(
            "contended-" + group,
            await leased(ours.control, leaseOf(group), "another-worker", () => probe({ group })),
          );
        }
        await decide("empty-job");
        note("job-again", await probe({ job: intervalMs }), await scheduled(theirs));
        note(
          "job-contended",
          await leased(ours.control, "job:" + job, "another-worker", () => probe({ job: intervalMs })),
        );

        // Requests resolved at once: all of it, part of it, more than the order, nothing said, nothing left to say,
        // nothing paid, and what refunds nobody here. A part of an order whose refund is still on its way holds what
        // is left of it. An order's share of the checkout fee goes back with all of it, whether that is said or not.
        await pay("full", { full: "10.00" });
        await pay(
          "part",
          { part: "10.00", parther: "7.00" },
          { fee: "1.00", caps: { part: "10.58", parther: "7.42" } },
        );
        await pay("more", { more: "10.00" });
        await pay("less", { less: "10.00" }, { caps: { less: "0.00" } });
        for (const of of ["feestated", "feesilent", "feeless", "feepast"])
          await pay(of, { [of]: "57.20" }, { fee: "1.50", caps: { [of]: "58.70" } });
        await readOrders({ unpaid: "10.00" });
        await resolve("feestated", "full-refund", "58.70");
        await resolve("feesilent", "full-refund");
        await resolve("feeless", "full-refund", "48.00");
        await resolve("feepast", "full-refund", "60.00");
        await resolve("full", "full-refund");
        await resolve("part", "partial-refund", "4.00");
        await resolve("part2", "partial-refund", "9.00", "part");
        await resolve("part3", "full-refund", null, "part");
        await resolve("more", "full-refund", "999.00");
        await resolve("silent", "partial-refund", null, "more");
        await resolve("zero", "partial-refund", "0.00", "more");
        await resolve("less", "full-refund");
        await resolve("unpaid", "full-refund");
        await resolve("nobody", "full-refund");
        await resolve("cancel", "cancel-order", null, "more");
        // The pass reserved refunds, so the job that submits them is due at once and not in three minutes.
        expect(await submitsAfter(-120, 300, () => both("s-resolved", "support"))).toBe("due");

        // Orders cancelled after they were paid: one alone, three that share a payment and its fee, one paid from the
        // wallet and one partly so, one with no cap, and two whose support refund came first.
        await pay("plain", { plain: "10.00" });
        await pay(
          "shared",
          { sh1: "10.00", sh2: "20.00", sh3: "33.33" },
          { fee: "1.01", caps: { sh1: "10.16", sh2: "20.31", sh3: "33.87" } },
        );
        await pay("wallet", { wallet: "10.00" }, { wallet: "10.00" });
        await pay("mixed", { mixed: "10.00", mixother: "5.00" }, { wallet: "7.00" });
        await pay("uncapped", { uncapped: "10.00" }, { caps: {} });
        await cancel("sh3", "sh1", "wallet", "mixed", "mixother", "uncapped", "less", "unpaid", "part", "full");
        await readCancellation("plain");
        await recordCancellation("plain", {
          trace: {
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            spanId: "00f067aa0ba902b7",
            parentSpanId: "b7ad6b7169203331",
            traceState: "vendor=1",
          },
        });
        // One that just started comes half a minute later, and a pass that reserves nothing leaves it alone.
        expect(await submitsAfter(600, 300, () => both("c-cancelled", "cancellation"))).toBe("30");
        expect(await submitsAfter(600, 300, () => both("c-again", "cancellation"))).toBe("300");

        // A payment captured after its order was cancelled takes over what was skipped, for that order alone.
        await pay("late", { late: "10.00", lateother: "5.00" }, { fee: "0.50", got: "created" });
        await cancel("late");
        await both("c-uncaptured", "cancellation");
        await capture("late");
        await page("late", "captured");
        expect(await submitsAfter(600, 10, () => both("c-captured", "cancellation"))).toBe("10");

        // Returns: a label ready before the request is resolved, one ready later, one the seller pays, one voided and
        // refunded, one voided and not, one that costs more than the refund, and one whose condition is disputed.
        const returns = ["rbefore", "rafter", "rseller", "rvoid", "rkept", "rcostly", "rdispute", "rnolabel"];
        for (const of of returns) await pay(of, { [of]: "10.00" });
        for (const of of returns.slice(0, -1)) await requestLabel(of, of === "rseller" ? "seller" : "buyer");
        await readyLabel("rbefore", 412);
        await readyLabel("rnever", 100);
        await both("s-labels", "support");
        for (const of of returns) await resolve(of, "return-for-refund", of === "rnolabel" ? "6.00" : null);
        await both("s-returns", "support");
        for (const of of ["rafter", "rseller", "rvoid", "rkept", "rdispute"]) await readyLabel(of, 350);
        await readyLabel("rcostly", 1000);
        await both("s-postage", "support");
        for (const of of returns) await deliverReturn(of);
        await voidLabel("rvoid", " Refunded");
        await voidLabel("rkept", "submitted");
        await support("rdispute", "return-condition-disputed", { disputedAt: at });
        await releaseReturn("rbefore");
        await both("s-delivered", "support");
        for (const of of returns.slice(1)) await releaseReturn(of);
        await releaseReturn("rbefore");
        await releaseReturn("full");
        await releaseReturn("nobody");
        await both("s-released", "support");

        // Remedies: paid by the platform, by the seller and by both. Then those whose refund is not made, each released
        // twice: one that asks for too much, one whose payment failed on its page since, one whose order was refunded
        // since, one whose request has its return's refund, one whose return's refund is parked while the page says so,
        // one whose return's refund failed, one whose request was skipped, one for a request with no payment and one for
        // a request nobody knows. Its own refund, made or parked, is no reason to tell anybody.
        const returned = ["mother", "mheld", "mfailed"];
        const remedies = ["mplatform", "mseller", "msplit", "mtoomuch", "mtwice", "mparked", "mgone", "mnone"];
        for (const of of [...remedies, ...returned]) {
          await pay(of, { [of]: "10.00" });
          await resolve(of, "return-for-refund");
        }
        await pay("mended", { mended: "10.00" });
        await resolve("mended", "partial-refund");
        for (const of of returned) {
          await deliverReturn(of);
          await releaseReturn(of);
        }
        await both("s-remedies", "support");
        const become = (of: string, status: "manual-review" | "failed") =>
          each((db) =>
            db.query("UPDATE payments_support_refund_effects SET status=$2 WHERE support_request_id=$1", [
              "sup_" + of,
              status,
            ]),
          );
        const pages = (status: "failed" | "captured", ...payments: string[]) =>
          each((db) =>
            db.query("UPDATE payments_payment_pages SET status=$1 WHERE payment_id=ANY($2)", [status, payments]),
          );
        await become("mheld", "manual-review");
        await become("mfailed", "failed");
        await pages("failed", "pay_mgone", "pay_mheld");
        await each(async (db) => {
          await db.query(
            `UPDATE payments_payment_pages SET order_refunded_amounts='[{"orderId":"ord_mnone","amount":"10.00"}]'
              WHERE payment_id='pay_mnone'`,
          );
        });
        await remedy("mplatform", "0.00", "10.00");
        await remedy("mseller", "3.00", "0.00", { causationId: null, coverageId: " " });
        await remedy("msplit", "2.50", "4.50");
        await remedy("mparked", "0.00", "1.00");
        for (let twice = 0; twice < 2; twice++) {
          await remedy("mtwice", "0.00", "1.00");
          await remedy("mtoomuch", "5.01", "5.00");
          await remedy("mother", "4.00", "6.00", { remedyId: "rmd_mother" });
          for (const of of ["mheld", "mfailed", "mgone", "mnone", "mended", "unpaid", "stranger"])
            await remedy(of, "0.00", "10.00");
        }
        await both("s-remedied", "support");
        // Told again: its own refund parked and no captured payment on the page, and its own refund failed.
        await become("mparked", "manual-review");
        await pages("failed", "pay_mparked");
        await become("mtwice", "failed");
        for (const of of ["mparked", "mtwice"]) await remedy(of, "0.00", "1.00");
        await both("s-parked", "support");
        // And once more when the pages say that they are captured.
        await pages("captured", "pay_mheld", "pay_mparked");
        await remedy("mparked", "0.00", "1.00");
        await remedy("mheld", "0.00", "10.00");
        await both("s-captured", "support");

        // Read models that are behind: a cancellation not read, a capture not on its page, an order never read, and a
        // page still pending when the capture is delivered. Each keeps its event, and what follows it.
        await pay("unread", { unread: "10.00" });
        await recordCancellation("unread");
        await pay("behind", { behind: "10.00" }, { read: "created" });
        await cancel("behind");
        await pay("nothing", { nothing: "10.00" }, { read: "nothing" });
        await recordCancellation("nothing");
        await pay("pending", { pending: "10.00" }, { got: "created" });
        await readCancellation("pending");
        await capture("pending");
        await both("w-cancelled", "cancellation");
        await capture("unread");
        await both("w-queued", "cancellation");
        await pay("sbehind", { sbehind: "10.00" }, { read: "created" });
        await resolve("sbehind", "return-for-refund");
        await pay("sunread", { sunread: "10.00" }, { read: "nothing" });
        await page("sunread", "created");
        await page("sunread", "captured");
        await resolve("sunread", "full-refund");
        await both("w-resolved", "support");
        await requestLabel("sbehind");
        await deliverReturn("sbehind");
        await releaseReturn("sbehind");
        await both("w-behind", "support");
        await readyLabel("sbehind", 125);
        await both("w-label", "support");

        // The job tries what waits again, and decides what can be decided, in the order it was recorded.
        await decide("j-still");
        await readCancellation("unread");
        await page("behind", "captured");
        await page("sbehind", "captured");
        expect(await submitsAfter(-120, 300, () => decide("j-some"))).toBe("due");
        // One that cannot be reserved as things stand waits for an operator, and one another worker is deciding is
        // left to it.
        await page("pending", "captured");
        await each((db) =>
          db.query("UPDATE payments_payment_pages SET processor_payment_reference=NULL WHERE payment_id='pay_pending'"),
        );
        await readOrders({ sunread: "10.00" });
        const holder = await pools.admin.connect();
        try {
          await holder.query("BEGIN");
          await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            "payments:support-refund-effect:sup_sunread",
          ]);
          await decide("j-refused");
          await holder.query("COMMIT");
        } finally {
          holder.release();
        }
        await each((db) =>
          db.query(
            "UPDATE payments_payment_pages SET processor_payment_reference='pi_pending' WHERE payment_id='pay_pending'",
          ),
        );
        // One that fails for no reason of its own says so and is tried again.
        const refusing = (table: string, when: string, code: string) =>
          each((db) =>
            db.query(`CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS
              $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='${code}'; END $$;
              CREATE TRIGGER refuse_write BEFORE ${when} ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse_write()`),
          );
        const willing = async (table: string) => {
          await each((db) => db.query(`DROP TRIGGER refuse_write ON ${table}; DROP FUNCTION refuse_write()`));
          // A refused append spends positions.
          await each((db) =>
            db.query(
              "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
            ),
          );
        };
        await refusing("event_store_events", "INSERT", "P0001");
        await decide("j-failed");
        await willing("event_store_events");
        await refusing("payments_provider_operations", "INSERT", "40001");
        await decide("j-failed-again");
        await willing("payments_provider_operations");
        await decide("j-decided");

        // Returns that support decided after a dispute: no refund, a part of it, a part that is more than what the
        // label leaves, all of it with its release, a part without an amount that can be paid, an outcome nobody
        // knows, a part before anyone disputed it, one still with support, and one whose payment is not read yet.
        const decisions = [
          ["dnone", "none", null],
          ["dpart", "part", "4.00"],
          ["dlabel", "part", "9.00"],
          ["dfull", "full", null],
          ["dnull", "part", null],
          ["dzero", "part", "0.00"],
          ["dtext", "part", "some"],
          ["dhalf", "half", "4.00"],
          ["dearly", "part", "4.00"],
          ["dbehind", "part", "3.00"],
        ] as const;
        const disputed = [...decisions.map(([of]) => of), "dopen"];
        for (const of of disputed) {
          await pay(of, { [of]: "10.00" }, of === "dbehind" ? { read: "created" } : {});
          await resolve(of, "return-for-refund");
        }
        await requestLabel("dlabel");
        await readyLabel("dlabel", 350);
        for (const of of disputed) {
          await deliverReturn(of);
          if (of !== "dearly") await support(of, "return-condition-disputed", { disputedAt: at });
        }
        await both("d-disputed", "support");
        for (const [of, outcome, amount] of decisions) await decided(of, outcome, amount);
        await releaseReturn("dfull");
        await decided("stranger", "none");
        await both("d-decided", "support");
        // The same decision again changes nothing, and a remedy can still be paid where there was no refund.
        // Where a part was refunded it is not: an operator is told.
        await decided("dnone", "none");
        await decided("dpart", "part", "4.00");
        await remedy("dnone", "0.00", "2.00");
        await remedy("dpart", "0.00", "2.00");
        await both("d-again", "support");
        await page("dbehind", "captured");
        await decide("d-job");

        // A read model that catches up while the delivery waits for it is not kept waiting.
        await pay("moment", { moment: "10.00" });
        await recordCancellation("moment");
        /** Waits for a decision to be under way, and a little more. */
        const meanwhile = async (running: Promise<unknown>) => {
          const held =
            "SELECT FROM pg_locks WHERE locktype='advisory' AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())";
          for (let waited = 0; (await all(pools.admin, held)).length === 0; waited++) {
            if (waited > 1000) throw new Error("no decision was under way");
            await wait(5);
          }
          await wait(250);
          return running;
        };
        const cancelledOn = (db: PgTransactionalPool) =>
          buildPaymentsOrderInputProjectionHandlers(db)["ordering.order.cancelled"]!({
            data: { orderId: "ord_moment", cancelledAt: at },
          } as never);
        const watched = probe({ group: "cancellation" });
        await meanwhile(Promise.resolve());
        await cancelledOn(native);
        const caught = await watched;
        const other = pass("cancellation", theirs);
        await meanwhile(Promise.resolve());
        await cancelledOn(inc);
        await other;
        note("w-moment", caught, ...(await news()));
        await parity();

        // The ledger write after a decision fails: the effect, both facts and the request roll back with it.
        await pay("undone", { undone: "10.00" });
        await cancel("undone");
        const before = await rows(native, since);
        await refusing("event_subscription_applications", "UPDATE", "40001");
        note("u-refused", await probe({ group: "cancellation" }));
        expect(await rows(native, since)).toEqual(before);
        await willing("event_subscription_applications");
        await both("u-again", "cancellation");

        // The incumbent takes both groups and the job over on the native target, and hands them back.
        await pay("handed", { handed: "10.00" });
        await cancel("handed");
        await pay("shanded", { shanded: "10.00" }, { read: "created" });
        await resolve("shanded", "full-refund");
        for (const side of sides) for (const group of ["cancellation", "support"] as const) await pass(group, side);
        note("h-incumbent", ...(await news()));
        await parity();
        await page("shanded", "captured");
        await decide("h-native-job");
        await pay("back", { back: "10.00" }, { read: "created" });
        await cancel("back");
        await both("h-native", "cancellation");
        await page("back", "captured");
        await comeDue();
        note("h-incumbent-job", await scheduled(ours), await scheduled(theirs), ...(await news()));
        await parity();

        // Refunds asked for again, by where the first request stands: parked, with the processor, still to be sent,
        // failed before requests were recorded, and recorded without a request. A replay decides each once more.
        const again = ["parked", "sent", "pends", "broke", "bare"];
        for (const of of again) {
          await pay("a" + of, { ["a" + of]: "10.00" });
          await pay("b" + of, { ["b" + of]: "10.00" });
          await cancel("a" + of);
          await resolve("b" + of, "full-refund");
        }
        await both("f-first", "cancellation");
        await both("f-first-support", "support");
        for (const refund of ["rfd_cancelled_abroke", "rfd_support_bbroke"]) {
          const [request] = await all(native, "SELECT payload FROM event_store_events WHERE stream_id=$1", [
            "payments.refund-" + refund,
          ]);
          await recorded("payments.refund-" + refund, "payments.refund-failed", {
            ...(request!.payload as Record<string, unknown>),
            processorStatus: "failed",
            failureCode: null,
            failureMessage: "Refused.",
            failedAt: at,
          });
        }
        await each(async (db) => {
          const like = "operation_key ~ ";
          await db.query("UPDATE payments_provider_operations SET status='failed' WHERE " + like + "'_[ab]parked$'");
          await db.query("UPDATE payments_provider_operations SET status='succeeded' WHERE " + like + "'_[ab]sent$'");
          await db.query("DELETE FROM payments_provider_operations WHERE " + like + "'_[ab](broke|bare)$'");
          await db.query(
            "UPDATE payments_order_cancellation_refund_effects SET status='failed' WHERE refund_id IS NOT NULL",
          );
          await db.query(
            "UPDATE payments_support_refund_effects SET status='failed' WHERE refund_id ~ '^rfd_support_'",
          );
        });
        await news();
        await loseMarker(groups.cancellation.keys[1]);
        note("f-steps", await recover("cancellation"), await sync("cancellation"), ...(await news()));
        await parity();
        await loseMarker(groups.support.keys[1]);
        note("f-steps-support", await recover("support"), await sync("support"), ...(await news()));
        await parity();
        for (const group of ["cancellation", "support"] as const) {
          expect(await generation(native, group)).toEqual({
            state: "active",
            rebuilding: false,
            projection_revision: 1,
          });
          note("f-current", await probe({ group, step: "recover" }));
          // An operator's rebuild does the same to a current group, and finds nothing left to decide.
          note("g-" + group, await recover(group, await probe({ group, step: "rebuild" })));
          await leased(theirs.control, leaseOf(group), worker, (ctx) =>
            rebuildProjectionGroup(incumbent(group, inc, sources), ctx),
          );
          note("g-news", ...(await news()));
          await parity();
        }

        // Orders cancelled while a dispute of their payment is open, or after it ended: one that is won later, one
        // that is lost, one of which the bank took back a part, one that was won before and of which an older report
        // comes late, one inquiry that was withdrawn, told as it was before reports had a state, one whose page does
        // not show the dispute, one with no page yet, one that waits for something else next, and two orders of one
        // payment. A dispute that is not decided is waited for, and no longer.
        const cancelledOnes = ["xwon", "xlost", "xpart", "xlate", "xclosed", "xstale", "xempty", "xother"];
        for (const of of cancelledOnes)
          await pay(
            of,
            { [of]: "10.00" },
            { ...(of === "xempty" ? { read: "orders" } : {}), ...(of === "xpart" ? { wallet: "4.00" } : {}) },
          );
        await pay("xtwo", { xtwo: "10.00", xtwoother: "5.00" });
        for (const of of ["xwon", "xlost", "xother", "xtwo"]) await dispute(of, "created", 1);
        for (const of of ["xstale", "xempty"]) await dispute(of, "created", 1, { read: false });
        await dispute("xpart", "lost", 2, { amount: "6.00" });
        await dispute("xlate", "won", 2);
        await dispute("xlate", "updated", 1);
        await dispute("xclosed", "created", 2, {
          disputeLifecycleState: undefined,
          providerDisputeId: undefined,
          disputeMessage: "warning_closed",
        });
        await cancel(...cancelledOnes, "xtwo", "xtwoother");
        await both("x-cancelled", "cancellation");
        // The same during a support request: a refund at once, a return's release, and two remedies. The incumbent
        // keeps these on both sides, and either runtime decides them.
        const supported = ["xfull", "xreturn", "xremedy", "xremedypart"];
        for (const of of supported) await pay(of, { [of]: "10.00" });
        for (const of of supported.slice(1)) await resolve(of, "return-for-refund");
        for (const of of supported) await dispute(of, "created", 1);
        await resolve("xfull", "full-refund");
        await deliverReturn("xreturn");
        await releaseReturn("xreturn");
        for (const of of supported.slice(2)) await remedy(of, "0.00", "4.00");
        for (const side of sides) await pass("support", side);
        note("x-supported", ...(await news()));
        await parity();
        await page("xempty", "created");
        await page("xempty", "captured");
        const withReference = (reference: string | null) =>
          each((db) =>
            db.query("UPDATE payments_payment_pages SET processor_payment_reference=$1 WHERE payment_id='pay_xother'", [
              reference,
            ]),
          );
        await withReference(null);
        await decide("x-still");
        await withReference("pi_xother");
        for (const of of ["xwon", "xstale", "xempty", "xtwo", "xfull", "xreturn"]) await dispute(of, "won", 3);
        for (const of of ["xlost", "xremedy"]) await dispute(of, "lost", 3);
        await dispute("xremedypart", "lost", 3, { amount: "7.50" });
        // One whose decision fails now no longer says that it waits for the dispute.
        await refusing("event_store_events", "INSERT", "P0001");
        await decide("x-failed");
        await willing("event_store_events");
        await decide("x-decided");
        await decide("x-left");
        await dispute("xother", "won", 3);
        await decide("x-last");
        // While the bank only asks about a payment, a refund of all of it is made at once, and one of a part waits
        // for the answer. What was made stays the only one when the bank then takes the payment.
        const asked = { disputeMessage: "warning_needs_response" };
        await pay("yall", { yall: "10.00" });
        await pay("ytwo", { ytwo: "10.00", ytwoother: "5.00" });
        await pay("yturns", { yturns: "10.00", yturnsother: "5.00" });
        await pay("yboth", { yboth: "10.00" });
        for (const of of ["yall", "ytwo", "yturns", "yboth"]) await dispute(of, "created", 1, asked);
        await dispute("yboth", "created", 1, { providerDisputeId: "dp_yboth_2" });
        await cancel("yall", "ytwo", "ytwoother", "yturns", "yturnsother", "yboth");
        await both("y-cancelled", "cancellation");
        for (const of of ["yfull", "ypart"]) {
          await pay(of, { [of]: "10.00" });
          await dispute(of, "created", 1, asked);
        }
        await resolve("yfull", "full-refund");
        await resolve("ypart", "partial-refund", "4.00");
        for (const side of sides) await pass("support", side);
        note("y-supported", ...(await news()));
        await parity();
        for (const of of ["yall", "yturns", "yfull"]) await dispute(of, "created", 2);
        await decide("y-turned");
        for (const of of ["ytwo", "ypart"]) await dispute(of, "won", 3, { disputeMessage: "warning_closed" });
        for (const of of ["yall", "yturns", "yfull"]) await dispute(of, "lost", 3);
        await dispute("yboth", "won", 3, { providerDisputeId: "dp_yboth_2" });
        await decide("y-answered");
        await recordCancellation("yall");
        await both("y-again", "cancellation");
        // Told again, and all of it told again, nothing is refunded or told an operator twice.
        await recordCancellation("xlost");
        await recordCancellation("xpart");
        await both("x-again", "cancellation");
        for (const of of ["xremedy", "xremedypart"]) await remedy(of, "0.00", "4.00");
        await both("x-again-support", "support");
        for (const group of ["cancellation", "support"] as const) {
          note("x-rebuilt-" + group, await recover(group, await probe({ group, step: "rebuild" })));
          await leased(theirs.control, leaseOf(group), worker, (ctx) =>
            rebuildProjectionGroup(incumbent(group, inc, sources), ctx),
          );
          note("x-rebuilt-news", ...(await news()));
          await parity();
        }

        // What cannot be reserved as things stand stops the order's events until an operator has looked. So does a
        // release that is not valid, a request with no name, an amount that is none and a decision with no time.
        await pay("noref", { noref: "10.00" });
        await each((db) =>
          db.query("UPDATE payments_payment_pages SET processor_payment_reference=NULL WHERE payment_id='pay_noref'"),
        );
        await cancel("noref");
        await pay("after", { after: "10.00" });
        await cancel("after");
        await both("q-cancellation", "cancellation");
        await pay("qremedy", { qremedy: "10.00" });
        await resolve("qremedy", "return-for-refund");
        await remedy("qremedy", "1.00", "2.00", { coverageId: null });
        await deliverReturn("qremedy");
        await resolve("qamount", "partial-refund", "abc", "qremedy");
        await append(
          sources["platform-operations"],
          "support.support-request-qnameless",
          "support.support-request.return-delivered",
          { deliveredAt: at, returnRefundReleaseDueAt: at },
        );
        await pay("qdecided", { qdecided: "10.00" });
        await resolve("qdecided", "return-for-refund");
        await deliverReturn("qdecided");
        await support("qdecided", "return-decided", { orderId: "ord_qdecided", outcome: "none", refundAmount: null });
        await pay("safter", { safter: "10.00" });
        await resolve("safter", "full-refund");
        await both("q-support", "support");

        // An operator's retry applies the same fact again, and settles once what it needs is there.
        const retryIncumbent = async (group: Group, key: string, stream: string) =>
          String(
            (
              await leased(theirs.control, leaseOf(group), worker, (ctx) =>
                incumbent(group, inc, sources)
                  .subscriptionRunners.find((r) => r.checkpointKey === key)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );
        const retry = async (tag: string, group: Group, retry: string) => {
          const checkpoint = groups[group].keys[0];
          note(
            tag,
            await probe({ group, checkpoint, retry }),
            await retryIncumbent(group, checkpoint, retry),
            ...(await news()),
          );
          await parity();
        };
        await retry("r-still", "cancellation", "ordering.order-noref");
        await retry("r-still-support", "support", "support.support-request-qremedy");
        await loseMarker(groups.support.keys[0]);
        note("e-steps", await recover("support"), await sync("support"));
        expect(await generation(native, "support")).toEqual(await generation(inc, "support"));
        await parity();
        await each((db) =>
          db.query(
            "UPDATE payments_payment_pages SET processor_payment_reference='pi_noref' WHERE payment_id='pay_noref'",
          ),
        );
        await retry("r-resolved", "cancellation", "ordering.order-noref");
        await both("r-after", "cancellation");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(expected);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

/**
 * A group's receipt is checkpoint:processed:blocked for each member, then the effects that changed and what was
 * appended. The job's is due, run and with nothing left waiting, then the incumbent's own count.
 */
const expected: readonly string[] = [
  "empty-cancellation=applied 0:0:0 0:0:0 |  | ",
  "contended-cancellation=contended",
  "empty-support=applied 0:0:0 0:0:0 |  | ",
  "contended-support=contended",
  "empty-job=ran 0 0 0 | 0 |  | ",
  "job-again=not due | not due",
  "job-contended=contended",
  "s-resolved=applied 2015:15:0 0:0:0 | feeless processing rfd_support_feeless 48.00; feepast processing rfd_support_feepast 58.70; feesilent processing rfd_support_feesilent 58.70; feestated processing rfd_support_feestated 58.70; full processing rfd_support_full 10.00; less skipped Order has no remaining refundable amount.; more processing rfd_support_more 10.00; nobody skipped Captured payment was not found for support refund.; part processing rfd_support_part 4.00; part2 processing rfd_support_part2 6.58; part3 skipped rfd_support_part3 10.58 Order has no remaining refundable amount while refund rfd_support_part, rfd_support_part2 has not completed.; silent skipped Support resolution did not include a refundable amount.; unpaid skipped Captured payment was not found for support refund.; zero skipped Support resolution did not include a refundable amount. | pay_feestated+refund-requested rfd_support_feestated+refund-requested pay_feesilent+refund-requested rfd_support_feesilent+refund-requested pay_feeless+refund-requested rfd_support_feeless+refund-requested pay_feepast+refund-requested rfd_support_feepast+refund-requested pay_full+refund-requested rfd_support_full+refund-requested pay_part+refund-requested rfd_support_part+refund-requested pay_part+refund-requested rfd_support_part2+refund-requested pay_more+refund-requested rfd_support_more+refund-requested",
  "c-cancelled=applied 1011:11:0 60:13:0 | full skipped rfd_cancelled_full 10.00 Order has no remaining refundable amount while refund rfd_support_full has not completed.; mixed processing rfd_cancelled_mixed 10.00; mixother refund-requested rfd_cancelled_mixother 5.00; part skipped rfd_cancelled_part 10.58 Order has no remaining refundable amount while refund rfd_support_part, rfd_support_part2 has not completed.; plain processing rfd_cancelled_plain 10.00; sh1 processing rfd_cancelled_sh1 10.15; sh3 processing rfd_cancelled_sh3 33.87; uncapped processing rfd_cancelled_uncapped 10.00; unpaid skipped Captured payment was not found for self-service cancellation.; wallet refund-requested rfd_cancelled_wallet 10.00 | pay_shared+refund-requested rfd_cancelled_sh3+refund-requested pay_shared+refund-requested rfd_cancelled_sh1+refund-requested pay_wallet+refund-requested rfd_cancelled_wallet+refund-requested rfd_cancelled_wallet+refund-issued pay_wallet+refunded pay_mixed+refund-requested rfd_cancelled_mixed+refund-requested pay_mixed+refund-requested rfd_cancelled_mixother+refund-requested rfd_cancelled_mixother+refund-issued pay_mixed+refunded pay_uncapped+refund-requested rfd_cancelled_uncapped+refund-requested pay_plain+refund-requested rfd_cancelled_plain+refund-requested",
  "c-again=applied 1011:0:0 60:0:0 |  | ",
  "c-uncaptured=applied 1012:1:0 61:0:0 | late skipped Captured payment was not found for self-service cancellation. | ",
  "c-captured=applied 1012:0:0 62:1:0 | late processing rfd_cancelled_late 10.00 | pay_late+refund-requested rfd_cancelled_late+refund-requested",
  "s-labels=applied 2015:0:0 3009:9:0 |  | ",
  "s-returns=applied 2023:8:0 3009:0:0 | rafter awaiting-return 10.00; rbefore awaiting-return 10.00; rcostly awaiting-return 10.00; rdispute awaiting-return 10.00; rkept awaiting-return 10.00; rnolabel awaiting-return 6.00; rseller awaiting-return 10.00; rvoid awaiting-return 10.00 | ",
  "s-postage=applied 2023:0:0 3015:6:0 |  | ",
  "s-delivered=applied 2033:10:0 3017:2:0 | rafter return-received 10.00; rbefore processing rfd_support_rbefore 5.88; rcostly return-received 10.00; rdispute return-condition-disputed 10.00; rkept return-received 10.00; rnolabel return-received 6.00; rseller return-received 10.00; rvoid return-received 10.00 | pay_rbefore+refund-requested rfd_support_rbefore+refund-requested",
  "s-released=applied 2043:10:0 3017:0:0 | rafter processing rfd_support_rafter 6.50; rcostly skipped 10.00 Order had no remaining refundable amount when the return refund released.; rdispute processing rfd_support_rdispute 6.50; rkept processing rfd_support_rkept 6.50; rnolabel processing rfd_support_rnolabel 6.00; rseller processing rfd_support_rseller 10.00; rvoid processing rfd_support_rvoid 10.00 | pay_rafter+refund-requested rfd_support_rafter+refund-requested pay_rseller+refund-requested rfd_support_rseller+refund-requested pay_rvoid+refund-requested rfd_support_rvoid+refund-requested pay_rkept+refund-requested rfd_support_rkept+refund-requested pay_rdispute+refund-requested rfd_support_rdispute+refund-requested pay_rnolabel+refund-requested rfd_support_rnolabel+refund-requested",
  "s-remedies=applied 2061:18:0 3017:0:0 | mended skipped Support resolution did not include a refundable amount.; mfailed processing rfd_support_mfailed 10.00; mgone awaiting-return 10.00; mheld processing rfd_support_mheld 10.00; mnone awaiting-return 10.00; mother processing rfd_support_mother 10.00; mparked awaiting-return 10.00; mplatform awaiting-return 10.00; mseller awaiting-return 10.00; msplit awaiting-return 10.00; mtoomuch awaiting-return 10.00; mtwice awaiting-return 10.00 | pay_mother+refund-requested rfd_support_mother+refund-requested pay_mheld+refund-requested rfd_support_mheld+refund-requested pay_mfailed+refund-requested rfd_support_mfailed+refund-requested",
  "s-remedied=applied 2085:24:0 3017:0:0 | mfailed failed rfd_support_mfailed 10.00; mgone failed 10.00 Captured payment was not found when the remedy refund released.; mheld manual-review rfd_support_mheld 10.00; mnone skipped 10.00 Order had no remaining refundable amount when the remedy refund released.; mparked processing rfd_rem_mparked 1.00; mplatform processing rfd_rem_mplatform 10.00; mseller processing rfd_rem_mseller 3.00; msplit processing rfd_rem_msplit 7.00; mtoomuch manual-review 10.00 Authorized remedy amount exceeds the order's remaining refundable balance.; mtwice processing rfd_rem_mtwice 1.00; rec_remedy_mother attention-required The remedy's refund was not made, because its support request already has another refund.; rec_remedy_rem_mended attention-required The remedy's refund was not made, because its support request's refund had already ended.; rec_remedy_rem_mfailed attention-required The remedy's refund was not made, because its support request's refund had already ended.; rec_remedy_rem_mgone attention-required The remedy's refund was not made, because no captured payment is recorded for it.; rec_remedy_rem_mheld attention-required The remedy's refund was not made, because its support request's refund had already ended.; rec_remedy_rem_mnone attention-required The remedy's refund was not made, because its order has nothing left to refund.; rec_remedy_rem_mtoomuch attention-required The remedy's refund was not made, because it is more than its order has left to refund.; rec_remedy_rem_stranger attention-required The remedy's refund was not made, because no captured payment is recorded for it.; rec_remedy_rem_unpaid attention-required The remedy's refund was not made, because no captured payment is recorded for it. | pay_mplatform+refund-requested rfd_rem_mplatform+refund-requested pay_mseller+refund-requested rfd_rem_mseller+refund-requested pay_msplit+refund-requested rfd_rem_msplit+refund-requested pay_mparked+refund-requested rfd_rem_mparked+refund-requested pay_mtwice+refund-requested rfd_rem_mtwice+refund-requested",
  "s-parked=applied 2087:2:0 3017:0:0 | mparked manual-review rfd_rem_mparked 1.00 | ",
  "s-captured=applied 2089:2:0 3017:0:0 |  | ",
  "w-cancelled=applied 1015:3:0 142:24:0 | behind awaiting-source 2 waiting: payments-payment-projection has not applied the capture of payment pay_behind yet.; nothing awaiting-source 2 waiting: payments-order-input-projection has not applied the cancellation of order ord_nothing yet.; pending awaiting-source 1 waiting: payments-payment-projection has not caught up with this refund: Payment is not captured yet.; unread awaiting-source 2 waiting: payments-order-input-projection has not applied the cancellation of order ord_unread yet. | ",
  "w-queued=applied 1015:0:0 143:1:0 | unread awaiting-source 3 waiting: payments-order-input-projection has not applied the cancellation of order ord_unread yet. | ",
  "w-resolved=applied 2091:2:0 3017:0:0 | sbehind awaiting-source 1 waiting: payments-payment-projection has not applied the capture of payment pay_sbehind yet.; sunread awaiting-source 1 waiting: payments-order-input-projection has not applied the creation of order ord_sunread yet. | ",
  "w-behind=applied 2093:2:0 3018:1:0 | sbehind awaiting-source 3 waiting: payments-payment-projection has not applied the capture of payment pay_sbehind yet. | ",
  "w-label=applied 2093:0:0 3019:1:0 |  | ",
  "j-still=ran 6 6 0 | 6 |  | ",
  "j-some=ran 6 6 3 | 6 | behind processing rfd_cancelled_behind 10.00; unread processing rfd_cancelled_unread 10.00; sbehind processing rfd_support_sbehind 8.75 | pay_behind+refund-requested rfd_cancelled_behind+refund-requested pay_unread+refund-requested rfd_cancelled_unread+refund-requested pay_sbehind+refund-requested rfd_support_sbehind+refund-requested",
  "j-refused=ran 3 3 0 | 3 | pending awaiting-source 1 waiting: The refund could not be reserved: Payment has no processor reference. | ",
  "j-failed=ran 3 1 0 ord_pending=record-refused sup_sunread=record-refused | 3 | pending awaiting-source 1 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; sunread awaiting-source 1 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run. | ",
  "j-failed-again=ran 3 1 0 ord_pending=record-unavailable sup_sunread=record-unavailable | 3 | pending awaiting-source 1 waiting: Deciding the refund failed unexpectedly (record-unavailable). It is tried again on every run.; sunread awaiting-source 1 waiting: Deciding the refund failed unexpectedly (record-unavailable). It is tried again on every run. | ",
  "j-decided=ran 3 3 2 | 3 | pending processing rfd_cancelled_pending 10.00; sunread processing rfd_support_sunread 10.00 | pay_pending+refund-requested rfd_cancelled_pending+refund-requested pay_sunread+refund-requested rfd_support_sunread+refund-requested",
  "d-disputed=applied 2125:32:0 3021:2:0 | dbehind awaiting-source 3 waiting: payments-payment-projection has not applied the capture of payment pay_dbehind yet.; dearly return-received 10.00; dfull return-condition-disputed 10.00; dhalf return-condition-disputed 10.00; dlabel return-condition-disputed 10.00; dnone return-condition-disputed 10.00; dnull return-condition-disputed 10.00; dopen return-condition-disputed 10.00; dpart return-condition-disputed 10.00; dtext return-condition-disputed 10.00; dzero return-condition-disputed 10.00 | ",
  "d-decided=applied 2137:12:0 3021:0:0 | dbehind awaiting-source 4 waiting: payments-payment-projection has not applied the capture of payment pay_dbehind yet.; dearly processing rfd_support_dearly 4.00; dfull processing rfd_support_dfull 10.00; dhalf manual-review 10.00 Support's decision on the return names no amount that can be refunded.; dlabel processing rfd_support_dlabel 6.50; dnone declined 10.00; dnull manual-review 10.00 Support's decision on the return names no amount that can be refunded.; dpart processing rfd_support_dpart 4.00; dtext manual-review 10.00 Support's decision on the return names no amount that can be refunded.; dzero manual-review 10.00 Support's decision on the return names no amount that can be refunded. | pay_dpart+refund-requested rfd_support_dpart+refund-requested pay_dlabel+refund-requested rfd_support_dlabel+refund-requested pay_dearly+refund-requested rfd_support_dearly+refund-requested pay_dfull+refund-requested rfd_support_dfull+refund-requested",
  "d-again=applied 2141:4:0 3021:0:0 | dnone processing rfd_rem_dnone 2.00; rec_remedy_rem_dpart attention-required The remedy's refund was not made, because its support request already has another refund. | pay_dnone+refund-requested rfd_rem_dnone+refund-requested",
  "d-job=ran 2 2 1 | 2 | dbehind processing rfd_support_dbehind 3.00 | pay_dbehind+refund-requested rfd_support_dbehind+refund-requested",
  "w-moment=applied 1016:1:0 195:14:0 | moment processing rfd_cancelled_moment 10.00 | pay_moment+refund-requested rfd_cancelled_moment+refund-requested",
  "u-refused=page refused",
  "u-again=applied 1017:1:0 199:1:0 | undone processing rfd_cancelled_undone 10.00 | pay_undone+refund-requested rfd_cancelled_undone+refund-requested",
  "h-incumbent=handed processing rfd_cancelled_handed 10.00; shanded awaiting-source 1 waiting: payments-payment-projection has not applied the capture of payment pay_shanded yet. | pay_handed+refund-requested rfd_cancelled_handed+refund-requested",
  "h-native-job=ran 2 2 1 | 2 | shanded processing rfd_support_shanded 10.00 | pay_shanded+refund-requested rfd_support_shanded+refund-requested",
  "h-native=applied 1019:1:0 209:1:0 | back awaiting-source 2 waiting: payments-payment-projection has not applied the capture of payment pay_back yet. | ",
  "h-incumbent-job=2 | 2 | back processing rfd_cancelled_back 10.00 | pay_back+refund-requested rfd_cancelled_back+refund-requested",
  "f-first=applied 1024:5:0 241:10:0 | abare processing rfd_cancelled_abare 10.00; abroke processing rfd_cancelled_abroke 10.00; aparked processing rfd_cancelled_aparked 10.00; apends processing rfd_cancelled_apends 10.00; asent processing rfd_cancelled_asent 10.00 | pay_aparked+refund-requested rfd_cancelled_aparked+refund-requested pay_asent+refund-requested rfd_cancelled_asent+refund-requested pay_apends+refund-requested rfd_cancelled_apends+refund-requested pay_abroke+refund-requested rfd_cancelled_abroke+refund-requested pay_abare+refund-requested rfd_cancelled_abare+refund-requested",
  "f-first-support=applied 2147:5:0 3021:0:0 | bbare processing rfd_support_bbare 10.00; bbroke processing rfd_support_bbroke 10.00; bparked processing rfd_support_bparked 10.00; bpends processing rfd_support_bpends 10.00; bsent processing rfd_support_bsent 10.00 | pay_bparked+refund-requested rfd_support_bparked+refund-requested pay_bsent+refund-requested rfd_support_bsent+refund-requested pay_bpends+refund-requested rfd_support_bpends+refund-requested pay_bbroke+refund-requested rfd_support_bbroke+refund-requested pay_bbare+refund-requested rfd_support_bbare+refund-requested",
  "f-steps=reset,completed 1024:24:0 253:67:0 | completed | abare refund-requested rfd_cancelled_abare 10.00; abroke manual-review rfd_cancelled_abroke 10.00 Refund rfd_cancelled_abroke failed and has no recorded submission to resume. It needs manual review.; aparked manual-review rfd_cancelled_aparked 10.00 Refund rfd_cancelled_aparked is parked until an operator resumes it.; apends processing rfd_cancelled_apends 10.00; asent refund-requested rfd_cancelled_asent 10.00; back processing rfd_cancelled_back 10.00; behind processing rfd_cancelled_behind 10.00; full skipped rfd_cancelled_full 10.00 Order has no remaining refundable amount while refund rfd_support_full has not completed.; handed processing rfd_cancelled_handed 10.00; late processing rfd_cancelled_late 10.00; mixed processing rfd_cancelled_mixed 10.00; mixother refund-requested rfd_cancelled_mixother 5.00; moment processing rfd_cancelled_moment 10.00; part skipped rfd_cancelled_part 10.58 Order has no remaining refundable amount while refund rfd_support_part, rfd_support_part2 has not completed.; pending processing rfd_cancelled_pending 10.00; plain processing rfd_cancelled_plain 10.00; sh1 processing rfd_cancelled_sh1 10.15; sh3 processing rfd_cancelled_sh3 33.87; uncapped processing rfd_cancelled_uncapped 10.00; undone processing rfd_cancelled_undone 10.00; unread processing rfd_cancelled_unread 10.00; wallet refund-requested rfd_cancelled_wallet 10.00 | ",
  "f-steps-support=reset,completed 2147:147:0 3021:21:0 | completed | bbare refund-requested rfd_support_bbare 10.00; bbroke manual-review rfd_support_bbroke 10.00 Refund rfd_support_bbroke failed and has no recorded submission to resume. It needs manual review.; bparked manual-review rfd_support_bparked 10.00 Refund rfd_support_bparked is parked until an operator resumes it.; bpends processing rfd_support_bpends 10.00; bsent refund-requested rfd_support_bsent 10.00; feeless processing rfd_support_feeless 48.00; feepast processing rfd_support_feepast 58.70; feesilent processing rfd_support_feesilent 58.70; feestated processing rfd_support_feestated 58.70; full processing rfd_support_full 10.00; more processing rfd_support_more 10.00; part processing rfd_support_part 4.00; part2 processing rfd_support_part2 6.58; part3 skipped rfd_support_part3 10.58 Order has no remaining refundable amount while refund rfd_support_part, rfd_support_part2 has not completed.; shanded processing rfd_support_shanded 10.00; sunread processing rfd_support_sunread 10.00 | ",
  "f-current=current",
  "g-cancellation=reset,completed 1024:24:0 253:67:0",
  "g-news= | ",
  "f-current=current",
  "g-support=reset,completed 2147:147:0 3021:21:0",
  "g-news= | ",
  "x-cancelled=applied 1034:10:0 285:9:0 | xclosed processing rfd_cancelled_xclosed 10.00; xempty awaiting-source 2 waiting: payments-payment-projection has not applied the capture of payment pay_xempty yet.; xlate processing rfd_cancelled_xlate 10.00; xlost awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xother awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xpart skipped rfd_cancelled_xpart 10.00 The bank returned this payment to the buyer when the dispute was lost, so it is not refunded again.; xstale awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xtwo awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xtwoother awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xwon awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; rec_lost_dispute_cancelled_xpart attention-required 4.00 The bank returned only a part of this payment, so an operator decides what the buyer is still owed. | pay_xlate+refund-requested rfd_cancelled_xlate+refund-requested pay_xclosed+refund-requested rfd_cancelled_xclosed+refund-requested",
  "x-supported=xfull awaiting-source 1 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xremedy awaiting-return 10.00 1 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xremedypart awaiting-return 10.00 1 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xreturn return-received 10.00 1 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome | ",
  "x-still=ran 12 12 0 | 12 | xempty awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xother awaiting-source 2 waiting: The refund could not be reserved: Payment has no processor reference. | ",
  "x-failed=ran 12 5 3 ord_xwon=record-refused ord_xstale=record-refused ord_xempty=record-refused ord_xtwo=record-refused ord_xtwoother=record-refused sup_xfull=record-refused sup_xreturn=record-refused | 12 | xempty awaiting-source 2 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; xlost skipped rfd_cancelled_xlost 10.00 The bank returned this payment to the buyer when the dispute was lost, so it is not refunded again.; xother awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; xstale awaiting-source 2 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; xtwo awaiting-source 2 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; xtwoother awaiting-source 2 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; xwon awaiting-source 2 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; xfull awaiting-source 1 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; xremedy skipped rfd_rem_xremedy 10.00 The bank returned this payment to the buyer when the dispute was lost, so it is not refunded again.; xremedypart skipped rfd_rem_xremedypart 10.00 The bank returned this payment to the buyer when the dispute was lost, so it is not refunded again.; xreturn return-received 10.00 1 waiting: Deciding the refund failed unexpectedly (record-refused). It is tried again on every run.; rec_lost_dispute_rem_xremedy attention-required 0.00 The bank already returned this payment, so the remedy's refund was not made.; rec_lost_dispute_rem_xremedypart attention-required 2.50 The bank returned only a part of this payment, so an operator decides what the buyer is still owed. | ",
  "x-decided=ran 9 9 7 | 9 | xempty processing rfd_cancelled_xempty 10.00; xstale processing rfd_cancelled_xstale 10.00; xtwo processing rfd_cancelled_xtwo 10.00; xtwoother processing rfd_cancelled_xtwoother 5.00; xwon processing rfd_cancelled_xwon 10.00; xfull processing rfd_support_xfull 10.00; xreturn processing rfd_support_xreturn 10.00 | pay_xwon+refund-requested rfd_cancelled_xwon+refund-requested pay_xstale+refund-requested rfd_cancelled_xstale+refund-requested pay_xempty+refund-requested rfd_cancelled_xempty+refund-requested pay_xtwo+refund-requested rfd_cancelled_xtwo+refund-requested pay_xtwo+refund-requested rfd_cancelled_xtwoother+refund-requested pay_xfull+refund-requested rfd_support_xfull+refund-requested pay_xreturn+refund-requested rfd_support_xreturn+refund-requested",
  "x-left=ran 2 2 0 | 2 |  | ",
  "x-last=ran 2 2 1 | 2 | xother processing rfd_cancelled_xother 10.00 | pay_xother+refund-requested rfd_cancelled_xother+refund-requested",
  "y-cancelled=applied 1040:6:0 338:8:0 | yall processing rfd_cancelled_yall 10.00; yboth awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; yturns awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; yturnsother awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; ytwo awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome; ytwoother awaiting-source 2 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome | pay_yall+refund-requested rfd_cancelled_yall+refund-requested",
  "y-supported=yfull processing rfd_support_yfull 10.00; ypart awaiting-source 1 waiting: This payment is disputed, so it can only be refunded once the bank has decided the dispute. dispute-outcome | pay_yfull+refund-requested rfd_support_yfull+refund-requested",
  "y-turned=ran 7 7 0 | 7 |  | ",
  "y-answered=ran 7 7 6 | 7 | yboth processing rfd_cancelled_yboth 10.00; yturns skipped rfd_cancelled_yturns 10.00 The bank returned this payment to the buyer when the dispute was lost, so it is not refunded again.; yturnsother skipped rfd_cancelled_yturnsother 5.00 The bank returned this payment to the buyer when the dispute was lost, so it is not refunded again.; ytwo processing rfd_cancelled_ytwo 10.00; ytwoother processing rfd_cancelled_ytwoother 5.00; ypart processing rfd_support_ypart 4.00 | pay_ytwo+refund-requested rfd_cancelled_ytwo+refund-requested pay_ytwo+refund-requested rfd_cancelled_ytwoother+refund-requested pay_yboth+refund-requested rfd_cancelled_yboth+refund-requested pay_ypart+refund-requested rfd_support_ypart+refund-requested",
  "y-again=applied 1041:1:0 363:2:0 |  | ",
  "x-again=applied 1043:2:0 363:0:0 |  | ",
  "x-again-support=applied 2159:2:0 3021:0:0 |  | ",
  "x-rebuilt-cancellation=reset,completed 1043:43:0 363:86:0",
  "x-rebuilt-news= | ",
  "x-rebuilt-support=reset,completed 2159:159:0 3021:21:0",
  "x-rebuilt-news= | ",
  "q-cancellation=applied 1045:2:1 | after processing rfd_cancelled_after 10.00 | pay_after+refund-requested rfd_cancelled_after+refund-requested",
  "q-support=applied 2168:9:4 | qdecided return-received 10.00; qremedy awaiting-return 10.00; safter processing rfd_support_safter 10.00 | pay_safter+refund-requested rfd_support_safter+refund-requested",
  "r-still=still blocked | still-blocked |  | ",
  "r-still-support=still blocked | still-blocked |  | ",
  "e-steps=reset,recovery stalled | Projection group 'payments.payments-support-refund-effect' cannot complete rebuild with blocked streams.",
  "r-resolved=resolved | resolved | noref processing rfd_cancelled_noref 10.00 | pay_noref+refund-requested rfd_cancelled_noref+refund-requested",
  "r-after=applied 1045:0:0 379:5:0 |  | ",
];

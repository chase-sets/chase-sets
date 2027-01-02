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
import { createIdentityAccountCreatedAtReader } from "@chase-sets/identity/server";
import { module as paymentsModule } from "@chase-sets/payments";
import { createPaymentsPrepaidSpendWait } from "@chase-sets/payments/server";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlementModule } from "../../../../index";

const name = "settlement_payment_source_runner_parity";
const projectionName = "settlement-payment-input-projection";
const key = projectionName + ":payments:v3";
const leaseName = "projection-group:settlement." + projectionName;
const eventTypes = [
  "payment-created",
  "payment-authorized",
  "payment-captured",
  "payment-failed",
  "payment-cancelled",
  "payment-refunded",
  "payment-disputed",
  "refund-requested",
  "refund-issued",
  "refund-failed",
].map((type) => "payments." + type);
const ownedTables = [
  "settlement_payment_sources",
  "settlement_refund_sources",
  "settlement_protection_reserve_facts",
  "settlement_refund_liability_allocations",
] as const;
// Every table the group writes: the account-risk projection owns the last two.
const tables = [...ownedTables, "settlement_order_trust_signal_sources", "settlement_account_risk_sources"] as const;
const channel = "platform_event_store_commits";
const roles = [
  "settlement_payment_source_source_reader",
  "settlement_payment_source_target_writer",
  "settlement_payment_source_lease_writer",
  "settlement_payment_source_identity_reader",
] as const;
const schemas = [
  "settlement_payment_source_events",
  "settlement_payment_source_native",
  "settlement_payment_source_control",
  "settlement_payment_source_identity",
  "settlement_payment_source_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SETTLEMENT_PAYMENT_SOURCE_RUNNER_URL,
    marker = process.env.SETTLEMENT_PAYMENT_SOURCE_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_PAYMENT_SOURCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_PAYMENT_SOURCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_payment_source_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_payment_source_runner_parity$/u.test(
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
    throw new Error("invalid settlement payment source runner fixture");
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

/** A pool for each database a deployment has. Their schemas share one here, and Settlement asks the other two inside a transaction. */
type Pools = Readonly<Record<"admin" | "payments" | "identity", PgTransactionalPool>>;

async function setup(pools: Pools, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(pools.admin, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "settlement-payment-source-runner-parity:" + marker, roles, major],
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
  const [source, native, control, identity, inc, otherControl] = schemas.map((schema) => {
    if (schema === "settlement_payment_source_events") return schemaPool(pools.payments, schema);
    return schemaPool(schema === "settlement_payment_source_identity" ? pools.identity : pools.admin, schema);
  }) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Payments' full schema: beside the facts it says when money added by card can
  // be spent. Identity says from its events alone when an account was created.
  await source.query(composeModuleSchemaSql(paymentsModule));
  await identity.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Settlement's full schema, its event store among it: a payment reads and
  // appends to its buyer's and sellers' wallets and to the protection reserve there.
  for (const target of [native, inc]) await bootstrapContextDatabase(settlementModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq, platform_policy_documents, payments_wallet_funding_creation_reservations TO settlement_payment_source_source_reader",
  );
  await identity.query("GRANT SELECT ON event_store_events TO settlement_payment_source_identity_reader");
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${tables.join()} TO settlement_payment_source_target_writer;
        GRANT SELECT ON settlement_account_review_sources,settlement_protection_coverage TO settlement_payment_source_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO settlement_payment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO settlement_payment_source_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO settlement_payment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO settlement_payment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO settlement_payment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO settlement_payment_source_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO settlement_payment_source_lease_writer",
  );
  return { source, native, control, identity, inc, otherControl, passwords };
}

// The worker builds the projection from Settlement's manifest, its wallets, its
// protection reserve and what Payments and Identity say of added money; the runner reads its source from a separate schema
// here so the native side can hold a read-only source role.
function incumbent(
  target: PgTransactionalPool,
  { source, identity }: Pick<Awaited<ReturnType<typeof setup>>, "source" | "identity">,
) {
  const services = settlementModule.createServices(createProjectionAwarePool(target), {
    prepaidSpendWait: createPaymentsPrepaidSpendWait(source, createIdentityAccountCreatedAtReader(identity)),
  });
  const matches = settlementModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "settlement.payment-input-projection",
    handlerKind: "projection",
    sourceContextName: "payments",
    subscriptionVersion: 3,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("settlement", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "settlement",
        pool: target,
        services,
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
  if (!result.acquired) throw new Error("incumbent could not acquire the settlement payment source lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='payments' AND subscription_version=3`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time. Of the positions
// only their order counts, because a page that is done over one fact at a time spends some.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT row_number() OVER (ORDER BY global_position) AS place,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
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

// Every column of the tables the group writes.
async function rows(db: PgQueryable) {
  const kept = [];
  for (const table of tables) kept.push((await db.query(`SELECT * FROM ${table} ORDER BY 1,2`)).rows);
  return kept;
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projectionName],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "settlement-payment-source-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control, identity] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ source, target, control, identity, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("settlement payment source runner exited without receipt");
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
  "keeps payments and moves their money natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing settlement payment source fixture");
    const pools = createMultiContextTestPools({
      admin: config.url.href,
      payments: config.url.href,
      identity: config.url.href,
    });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools, config.marker, config.major);
      const { source, native, control, identity, inc, otherControl } = fixture;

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

      const facts = createPostgresEventStore({ pool: source });
      const settlements = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_payment_source_fixture",
          audit: { performedByUserId: "usr_buyer", forAccountId: "acc_buyer" },
          ...extra,
        }) as EventStoreContext;
      const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`;
      const usd = (cents: number) => (cents / 100).toFixed(2);
      const payment = (id: string) => "payments.payment-pay_" + id;
      const refund = (id: string) => "payments.refund-rfd_" + id;
      const wallet = (account: string) => "settlement.wallet-acc_" + account;
      const appendFact = async (streamId: string, type: string, data: Record<string, unknown>, extra?: object) => {
        await facts.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType: "payments." + type, payload: JSON.parse(JSON.stringify(data)) as JsonObject }],
        });
      };
      // What a payment promises one seller for one order: the item's net in
      // cents, less the protection it funds, and what it is paid for shipping.
      const payout = (
        order: string,
        seller: string,
        net: number,
        {
          allowance = 0,
          overage = 0,
          shipping = 0,
          ...rest
        }: Record<string, unknown> & {
          allowance?: number;
          overage?: number;
          shipping?: number;
        } = {},
      ) => ({
        orderId: "ord_" + order,
        sellerAccountId: "acc_" + seller,
        sellerItemNetAmount: usd(net),
        shippingAllowanceAmount: usd(shipping),
        sellerShippingPayoutAmount: usd(shipping),
        protectionAmount: usd(allowance + overage),
        protectionAllowanceAmount: usd(allowance),
        protectionOverageAmount: usd(overage),
        sellerPayoutAmount: usd(net - allowance + shipping),
        ...rest,
      });
      // Two of a 50.00 card, for a fee of 9% and 0.50 each.
      const line = {
        quantity: 2,
        unitPriceAmount: "50.00",
        marketplaceSalesFeePercentageBps: 900,
        marketplaceSalesFeeFixedAmount: "0.50",
        marketplaceSalesFeeCapAmount: null,
        marketplaceSalesFeeUnitAmount: "5.00",
        marketplaceSalesFeeTotalAmount: "10.00",
      };
      type Payouts = readonly ReturnType<typeof payout>[];
      const created = (id: string, sellerPayouts: Payouts, data: Record<string, unknown> = {}) =>
        appendFact(payment(id), "payment-created", {
          paymentId: "pay_" + id,
          buyerAccountId: "acc_buyer",
          orderIds: sellerPayouts.map(({ orderId }) => orderId),
          sellerPayouts,
          amount: "150.00",
          marketplaceSalesFeeAmount: "10.00",
          currencyCode: "usd",
          processorName: "stripe",
          processorPaymentReference: "ref_" + id,
          processorStatus: "requires_action",
          createdAt: at(1),
          ...data,
        });
      const captured = (id: string, sellerPayouts: Payouts, data: Record<string, unknown> = {}, extra?: object) =>
        appendFact(
          payment(id),
          "payment-captured",
          {
            paymentId: "pay_" + id,
            buyerAccountId: "acc_buyer",
            sellerPayouts,
            currencyCode: "usd",
            processorStatus: "succeeded",
            capturedAt: at(2),
            ...data,
          },
          extra,
        );
      const paid = async (id: string, sellerPayouts: Payouts, data?: Record<string, unknown>) => {
        await created(id, sellerPayouts);
        await captured(id, sellerPayouts, data);
      };
      const failed = (id: string, data: Record<string, unknown> = {}) =>
        appendFact(payment(id), "payment-failed", {
          paymentId: "pay_" + id,
          buyerAccountId: "acc_buyer",
          processorStatus: "requires_payment_method",
          failureCode: "card_declined",
          failureMessage: null,
          failedAt: at(2),
          ...data,
        });
      const refunded = (id: string, cents: number, data: Record<string, unknown> = {}) =>
        appendFact(payment(id), "payment-refunded", {
          paymentId: "pay_" + id,
          amount: usd(cents),
          currencyCode: "usd",
          processorStatus: "refunded",
          refundedAt: at(5),
          ...data,
        });
      // This refund of one order, of what was refunded with it and can be.
      const attributed = (order: string, cents: number, total: number, cap: number) => {
        const one = (amount: number) => [{ orderId: "ord_" + order, amount: usd(amount) }];
        return {
          refundedAmount: usd(total),
          orderRefundAmounts: one(cents),
          refundedOrderAmounts: one(total),
          orderRefundCaps: one(cap),
        };
      };
      const disputed = (id: string, cents: number, data: Record<string, unknown> = {}) =>
        appendFact(payment(id), "payment-disputed", {
          paymentId: "pay_" + id,
          providerDisputeId: "dp-" + id,
          amount: usd(cents),
          currencyCode: "usd",
          processorStatus: "disputed",
          disputeStatus: "charge.dispute.created",
          disputeMessage: "needs_response",
          disputedAt: at(6),
          ...data,
        });
      const requested = (id: string, of: string, cents: number, causation?: object) =>
        appendFact(refund(id), "refund-requested", {
          refundId: "rfd_" + id,
          paymentId: "pay_" + of,
          orderIds: ["ord_" + of],
          amount: usd(cents),
          currencyCode: "usd",
          reason: "requested_by_customer",
          processorName: "stripe",
          requestedAt: at(4),
          causation,
        });
      // A refund the sellers and the platform share as its remedy says.
      const authorized = (id: string, of: string, seller: number, platform: number, extra: object = {}) =>
        requested(id, of, seller + platform, {
          remedyId: "rmd_" + id,
          coverageId: "cov_" + id,
          allocation: {
            sellerFundedAmount: usd(seller),
            platformFundedAmount: usd(platform),
            currencyCode: "usd",
            fundingKind: platform === 0 ? "seller-funded" : seller === 0 ? "platform-funded" : "split",
          },
          ...extra,
        });
      const completed = (id: string, of: string, cents: number, data: Record<string, unknown> = {}) =>
        refunded(of, cents, { refundId: "rfd_" + id, ...data });
      // The same stored Settlement fact in both targets.
      const stored = async (streamId: string, eventType: string, payload: object) => {
        for (const store of settlements)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context: context(),
            events: [{ eventType, payload: payload as JsonObject }],
          });
      };
      const opened = (account: string) =>
        stored(wallet(account), "settlement.wallet.opened", {
          accountId: "acc_" + account,
          currencyCode: "usd",
          openedAt: "2026-11-01T10:00:00.000Z",
        });
      const entry = (account: string, data: Record<string, unknown>) => ({
        accountId: "acc_" + account,
        ledgerEntryId: "led_" + account,
        kind: "sale",
        direction: "credit",
        amount: "100.00",
        currencyCode: "usd",
        fundsStatus: "available",
        orderId: null,
        paymentId: null,
        payoutId: null,
        description: null,
        postedAt: "2026-11-02T10:00:00.000Z",
        ...data,
      });
      const held = (id: string, amount: string, paymentId: string | null = "pay_" + id) =>
        stored(wallet("buyer"), "settlement.wallet.spend-hold-placed", {
          accountId: "acc_buyer",
          holdId: "hold_balance_credit_pay_" + id,
          paymentId,
          amount,
          currencyCode: "usd",
          placedAt: at(1),
          expiresAt: null,
        });
      // What other Settlement projections keep, the same in both targets.
      const insert = async (sql: string, values: readonly unknown[]) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const coverage = (id: string, amount: string, status = "reserved", refundId: string | null = null) =>
        insert(
          `INSERT INTO settlement_protection_coverage (coverage_id,remedy_id,support_request_id,currency_code,reserved_amount,status,refund_id,policy_version,reserved_at,updated_at)
            VALUES ($1,$2,'sup_1','usd',$3,$4,$5,'coverage-1',$6,$6)`,
          ["cov_" + id, "rmd_" + id, amount, status, refundId, at(3)],
        );
      const answered = (id: string, name: string, data: object) =>
        stored("settlement.protection-reserve-usd", "settlement.protection-coverage." + name + ".v1", {
          factSchemaVersion: 1,
          coverageId: "cov_" + id,
          remedyId: "rmd_" + id,
          supportRequestId: "sup_1",
          currencyCode: "usd",
          policyVersion: "coverage-1",
          idempotencyKey: "reserve_" + id,
          causationId: null,
          occurredAt: at(3),
          ...data,
        });
      const reserved = async (id: string, amount: string) => {
        await coverage(id, amount);
        await answered(id, "reserved", { reservedAmount: amount });
      };
      // As if these streams' events had been recorded longer ago than one waits for
      // what it needs of another projection.
      const aged = (...streams: string[]) =>
        source.query(
          "UPDATE event_store_events SET recorded_at=recorded_at-interval '16 minutes' WHERE stream_id=ANY($1::text[])",
          [streams],
        );
      const review = (id: string, order: string, seller: string, rating: number, status = "active") =>
        insert(
          `INSERT INTO settlement_account_review_sources (review_id,order_id,subject_account_id,author_role,rating,status,updated_at,revealed_at)
            VALUES ($1,$2,$3,'buyer',$4,$5,$6,$6)`,
          ["rev_" + id, "ord_" + order, "acc_" + seller, rating, status, at(1)],
        );
      const ts = (db = inc, c = otherControl, owner = "settlement-payment-source-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, fixture).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "settlement-payment-source-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, fixture).group, ctx),
        );
      // What ends the incumbent's pass when an event has to wait.
      const waits = () =>
        ts().then(
          () => "applied",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await rows(native)).toEqual(await rows(inc));
        const applied = await ledger(native);
        expect(applied).toEqual(await ledger(inc));
        // A projection's ledger records no output, whatever its handler appends.
        for (const row of applied) expect(row.output_global_positions).toBeNull();
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // Settlement's facts from an index on: the account or reserve, the kind,
      // the direction, the amount, whether the funds are pending and what came
      // out of each lot of added funds.
      const moved = async (after = 0) =>
        (await events(native)).slice(after).map((event) => {
          const data = JSON.parse(event.payload) as Record<string, unknown>;
          const portions = (data.prepaidPortions ?? []) as { fundingId: string; amount: string }[];
          return [
            event.stream_id.replace(/^settlement\.(wallet-acc_|protection-)/u, ""),
            event.event_type.split(".")[2],
            data.direction,
            data.amount ?? data.balanceAmount ?? data.availableAmount,
            data.fundsStatus === "pending" ? "pending" : undefined,
            ...portions.map(({ fundingId, amount }) => fundingId + ":" + amount),
          ]
            .filter((said) => said !== undefined)
            .join(" ");
        });
      const size = async () => (await events(native)).length;
      const told = async (sql: string) => (await native.query<{ told: string }>(sql)).rows.map((row) => row.told);
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A capture spends the buyer's reserved credit, credits each seller and
        // the authenticity fee, and funds the reserve. Refunds and disputes take
        // each order's share back, and a dispute that is won returns it.
        const trace = {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "b7ad6b7169203331",
          traceState: "vendor=1",
        };
        await opened("buyer");
        await stored(wallet("buyer"), "settlement.wallet.ledger-entry-posted", entry("buyer", {}));
        await held("a1", "20.00");
        await held("a3", "10.00");
        // One placed without its payment.
        await held("a4", "5.00", null);
        await review("1", "a1_1", "a", 5);
        await review("2", "a1_1", "a", 4);
        await review("3", "a1_1", "a", 1, "removed");
        await review("4", "elsewhere", "a", 1);
        const before = await size();
        const a1 = [
          payout("a1_1", "a", 9000, {
            allowance: 200,
            overage: 100,
            shipping: 500,
            marketplaceSalesFeeAmount: "10.00",
            marketplaceSalesFeeLines: [line],
          }),
          payout("a1_2", "b", 4500),
        ];
        await created("a1", a1, { balanceCreditAmount: "20.00", processorAmount: "130.00" });
        await appendFact(payment("a1"), "payment-authorized", {
          paymentId: "pay_a1",
          processorStatus: "requires_capture",
          authorizedAt: at(1),
        });
        await captured(
          "a1",
          a1,
          { balanceCreditAmount: "20.00", authenticityFeeAmount: "1.25", currencyCode: " USD " },
          { trace },
        );
        await requested("a1", "a1", 5400);
        await refunded("a1", 5400, { refundId: "rfd_a1", ...attributed("a1_1", 5400, 5400, 10800) });
        await appendFact(refund("a1"), "refund-issued", {
          refundId: "rfd_a1",
          processorStatus: "succeeded",
          processorRefundReference: "re_a1",
          issuedAt: at(5),
        });
        await refunded("a1", 5400, attributed("a1_1", 5400, 10800, 10800));
        await disputed("a1", 1000);
        await disputed("a1", 1000, { disputeStatus: "charge.dispute.closed", disputeMessage: "won" });
        // The next sale first pays back what its seller owes.
        await paid("a2", [payout("a2", "a", 20000)]);
        await captured("a2", [payout("a2", "a", 20000)]);
        // A payment that fails or is cancelled gives the buyer's credit back.
        await created("a3", [payout("a3", "a", 1000)], { balanceCreditAmount: "10.00" });
        await failed("a3", { balanceCreditAmount: "10.00" });
        await created("a4", [], { balanceCreditAmount: "5.00" });
        await appendFact(payment("a4"), "payment-cancelled", { paymentId: "pay_a4", cancelledAt: at(3) });
        // A refund that names no order is shared by what each payout is worth.
        const a5 = [payout("a5_1", "c", 1000), payout("a5_2", "d", 2000), payout("a5_3", "e", 1)];
        await paid("a5", a5);
        await refunded("a5", 5000);
        await created("a5", a5, { amount: "160.00", createdAt: at(7) });
        // Facts about a payment or refund this side never saw.
        await refunded("none", 500);
        await disputed("none", 500, { sellerPayouts: [payout("none", "f", 500)] });
        await appendFact(refund("none"), "refund-failed", {
          refundId: "rfd_none",
          processorStatus: "failed",
          failureCode: "expired_or_canceled_card",
          failureMessage: null,
          failedAt: at(5),
        });
        await appendFact(payment("a5"), "payment-command-snapshotted", { paymentId: "pay_a5" });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await moved(before)).toEqual([
          "buyer ledger-entry-posted debit 20.00",
          "buyer spend-hold-released 20.00",
          "a opened",
          "a ledger-entry-posted credit 88.00 pending",
          "a ledger-entry-posted credit 5.00 pending",
          "b opened",
          "b ledger-entry-posted credit 45.00 pending",
          "platform_authenticity_fee_revenue opened",
          "platform_authenticity_fee_revenue ledger-entry-posted credit 1.25",
          "a ledger-entry-posted debit 46.50 pending",
          "a ledger-entry-available-recorded 88.00",
          "a ledger-entry-available-recorded 5.00",
          "a ledger-entry-available-recorded debit 46.50",
          "a ledger-entry-posted debit 46.50",
          "a ledger-entry-posted debit 6.20",
          "a negative-balance-entered -6.20",
          "b ledger-entry-posted debit 3.00",
          "b negative-balance-entered -3.00",
          "a ledger-entry-posted credit 6.20",
          "a negative-balance-recovered 0.00",
          "b ledger-entry-posted credit 3.00",
          "b negative-balance-recovered 0.00",
          "a ledger-entry-posted credit 200.00 pending",
          "buyer spend-hold-released 10.00",
          "buyer spend-hold-released 5.00",
          "c opened",
          "c ledger-entry-posted credit 10.00 pending",
          "d opened",
          "d ledger-entry-posted credit 20.00 pending",
          "e opened",
          "e ledger-entry-posted credit 0.01 pending",
          "c ledger-entry-posted debit 3.33 pending",
          "d ledger-entry-posted debit 6.67 pending",
          "f opened",
          "f ledger-entry-posted debit 5.00",
          "f negative-balance-entered -5.00",
        ]);
        const [spent] = (await events(native)).slice(before);
        expect(spent).toMatchObject({ trace_id: trace.traceId, for_account_id: "acc_buyer" });
        console.info("a: captures, refunds, disputes, failures and cancellations");

        // A refund with an authorization is paid as it says: the seller's part
        // from the wallet and the platform's from its reservation. One whose
        // evidence disagrees moves nothing and waits for an operator.
        await created("m", [payout("m", "m", 4000)]);
        await created("n", []);
        await reserved("l1", "10.00");
        await coverage("l2", "10.00", "settled", "rfd_l2");
        await coverage("l7", "10.00", "settled", "rfd_other");
        await coverage("l8", "9.00");
        await coverage("l10", "10.00", "released");
        // Two sellers' orders in one payment.
        await created("l12", [payout("l12_1", "la", 4000), payout("l12_2", "lb", 4000)]);
        const shared = await size();
        await authorized("l1", "m", 500, 1000);
        await completed("l1", "m", 1500, { currencyCode: "USD" });
        await completed("l1", "m", 1500);
        await authorized("l2", "m", 0, 1000);
        await completed("l2", "m", 1000);
        await authorized("l3", "m", 500, 0, {
          coverageId: null,
          allocation: { sellerFundedAmount: "5.00", currencyCode: "eur", fundingKind: "seller-funded" },
        });
        await completed("l3", "m", 500);
        await authorized("l4", "m", 500, 0);
        await completed("l4", "m", 600);
        await authorized("l5", "m", 0, 1000, { coverageId: undefined });
        await completed("l5", "m", 1000);
        await authorized("l6", "m", 0, 1000);
        await completed("l6", "m", 1000);
        await authorized("l7", "m", 0, 1000);
        await completed("l7", "m", 1000);
        await authorized("l8", "m", 0, 1000);
        await completed("l8", "m", 1000);
        await authorized("l9", "n", 500, 0);
        await completed("l9", "n", 500);
        await authorized("l10", "m", 500, 1000);
        await completed("l10", "m", 1500);
        await authorized("l11", "m", 500, 0);
        // The sellers' part is at most what the refund would take without an authorization: here all of the first
        // seller's 40.00 out of 55.00 paid, and nothing of the other's, who then gives back 14.55 of 20.00. Of an order
        // whose cap is used up it is nothing, and one that no payout belongs to has no seller.
        await authorized("l12", "l12", 5500, 0);
        await completed("l12", "l12", 5500, attributed("l12_1", 5500, 5500, 5500));
        await authorized("l13", "l12", 2000, 0);
        await completed("l13", "l12", 2000, attributed("l12_2", 2000, 2000, 5500));
        await authorized("l14", "l12", 500, 0);
        await completed("l14", "l12", 500, attributed("l12_1", 500, 6000, 5500));
        await authorized("l15", "l12", 500, 0);
        await completed("l15", "l12", 500, attributed("l12_3", 500, 500, 5500));
        // None of them waits any more for a coverage nobody reserved.
        await aged(payment("m"), payment("n"), payment("l12"));
        note("l", await probe());
        await ts();
        await parity();
        expect(await moved(shared)).toEqual([
          "m opened",
          "m ledger-entry-posted debit 4.00",
          "m negative-balance-entered -4.00",
          "reserve-usd settled",
          "m ledger-entry-posted debit 4.00",
          "la opened",
          "la ledger-entry-posted debit 40.00",
          "la negative-balance-entered -40.00",
          "lb opened",
          "lb ledger-entry-posted debit 14.55",
          "lb negative-balance-entered -14.55",
        ]);
        expect
          .soft(
            await told(
              `SELECT concat_ws(' ',substr(refund_id,5),reconciliation_status,quarantine_reason,seller_posted_amount,platform_settled_amount) AS told
              FROM settlement_refund_liability_allocations ORDER BY length(refund_id),refund_id`,
            ),
          )
          .toEqual([
            "l1 reconciled 4.00 10.00",
            "l2 reconciled 0.00 10.00",
            "l3 quarantined currency-mismatch",
            "l4 quarantined amount-mismatch",
            "l5 quarantined coverage-missing",
            "l6 quarantined coverage-not-reserved",
            "l7 quarantined coverage-already-settled",
            "l8 quarantined reservation-mismatch",
            "l9 quarantined no-seller-exposure",
            "l10 quarantined coverage-not-reserved",
            "l11 authorized",
            "l12 reconciled 40.00 0.00",
            "l13 reconciled 14.55 0.00",
            "l14 reconciled 0.00 0.00",
            "l15 quarantined no-seller-exposure",
          ]);
        console.info("l: refunds paid as they were authorized, or quarantined");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each finds the entries the other posted.
        const c1 = [payout("c1", "g", 1000, { allowance: 100, shipping: 50 })];
        await paid("c1", c1);
        note("b-captured", await probe());
        await refunded("c1", 500, attributed("c1", 500, 500, 1000));
        await paid("c2", [payout("c2", "g", 700)]);
        const heldToken = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(heldToken!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-payment-source-incumbent" });
        await captured("c2", [payout("c2", "g", 700)]);
        await refunded("c1", 500, attributed("c1", 500, 1000, 1000));
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-payment-source-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Settlement as a wake context notifies as the incumbent
        // does: once for a wallet that is opened and once for each credit.
        const w1 = [payout("w1", "w", 1000, { shipping: 200 })];
        await created("w1", w1);
        const correlationId = "0af7651916cd43dd8448eb211c80319c";
        await captured("w1", w1, {}, { trace: { traceId: correlationId } });
        await refunded("w1", 15000);
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        const wake = (...types: string[]) => ({
          payload: { sourceContextName: "settlement", eventTypes: types.map((type) => "settlement.wallet." + type) },
        });
        expect(nativeWakes).toMatchObject([
          { correlationId, ...wake("opened") },
          { correlationId, ...wake("ledger-entry-posted") },
          { correlationId, ...wake("ledger-entry-posted") },
          { correlationId: "event", ...wake("ledger-entry-available-recorded", "ledger-entry-posted") },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every payment over the rows that were
        // kept, and posts nothing again. Only a seller's risk row counts it.
        const syncIncumbent = async () => {
          let settled = "completed";
          await leased(otherControl, "settlement-payment-source-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, fixture).group, ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        const dropMarkers = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        };
        const uncounted = async () => ({
          events: await events(native),
          rows: (await rows(native)).slice(0, -1),
          risks: await told(
            "SELECT concat_ws(' ',account_id,review_count,average_rating) AS told FROM settlement_account_risk_sources ORDER BY 1",
          ),
        });
        const kept = await uncounted();
        expect(kept.risks).toContain("acc_a 2 4.50");
        await dropMarkers();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect(await uncounted()).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        // Most of the tables are unlogged, so a crash empties them. The replay
        // writes them again and finds each entry in its wallet.
        for (const table of tables) await insert(`DELETE FROM ${table}`, []);
        await dropMarkers();
        note("f-lost-steps", await recoverUntilSettled(probe));
        note("f-lost-incumbent", await syncIncumbent());
        await parity();
        expect(await uncounted()).toEqual(kept);
        console.info("f: a replay posts nothing again, with the rows kept or lost");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "settlement-payment-source-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, fixture).group, ctx),
        );
        await parity();
        expect(await uncounted()).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The wallet moves between the command's load and its append. That page
        // rolls back and quarantines nothing, and the same pass applies the
        // capture again by itself: it then pays back what the seller owes.
        await opened("i");
        const i1 = [payout("i1", "i", 1000)];
        await paid("i1", i1);
        const moving = await size();
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','settlement','settlement.wallet','settlement.wallet.ledger-entry-posted',$2::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [wallet("i"), JSON.stringify(entry("i", { kind: "adjustment", direction: "debit", amount: "4.00" }))],
          );
        const rival = await native.connect();
        let raced: Promise<string>;
        try {
          await rival.query("BEGIN");
          await move(rival);
          raced = probe();
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the wallet's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await rival.query("COMMIT");
        } catch (error) {
          await rival.query("ROLLBACK");
          throw error;
        } finally {
          rival.release();
        }
        note("i-raced", await raced);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        note("i-again", await probe());
        await move(inc);
        await ts();
        await parity();
        expect(await moved(moving)).toEqual([
          "i ledger-entry-posted debit 4.00",
          "i ledger-entry-posted credit 6.00 pending",
          "i negative-balance-entered -4.00",
          "i ledger-entry-posted credit 4.00",
          "i negative-balance-recovered 0.00",
        ]);
        console.info("i: a wallet that moved under the command is decided again");

        // The ledger write after the appends fails: the payment's row, the
        // wallets, the reserve's contribution and the checkpoint roll back.
        await paid("j1", [payout("j1", "j", 1000, { allowance: 100 })]);
        const unapplied = async () => ({
          events: await events(native),
          heads: await heads(native),
          rows: await rows(native),
          at: (await checkpoint(native))?.pos,
        });
        const untouched = await unapplied();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW
          WHEN (NEW.event_type='payments.payment-captured') EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await unapplied()).toEqual(untouched);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused appends spent positions, which the incumbent did not.
        await reposition(native);
        note("j-again", await probe());
        await ts();
        await parity();
        console.info("j: a payment, its wallets and its ledger row commit together");

        // A payment's credit spends exactly what its hold set aside, of money
        // the buyer added by card and of earnings. A credit above its hold takes
        // the rest from money nothing has set aside, and so does one whose hold
        // is not there.
        const identities = createPostgresEventStore({ pool: identity });
        const buying = (account: string) => {
          const buyer = { buyerAccountId: "acc_" + account };
          const to = (type: string, data: object) =>
            stored(wallet(account), "settlement.wallet." + type, { accountId: "acc_" + account, ...data });
          const lot = async (fundingId: string, requestedAmount: string, capturedAt: string) => {
            await to("prepaid-funded.v1", {
              fundingId,
              ledgerEntryId: "led_wallet_funding_" + fundingId,
              requestedAmount,
              feeAmount: "0.50",
              grossAmount: requestedAmount.replace(".00", ".50"),
              currencyCode: "usd",
              capturedAt,
            });
            await source.query(
              "INSERT INTO payments_wallet_funding_creation_reservations (funding_id,account_id,requested_amount,created_at) VALUES ($1,$2,$3,$4)",
              [fundingId, "acc_" + account, requestedAmount, capturedAt],
            );
          };
          // An account that was there long before its payments, whose added money
          // does not wait.
          const joined = async () => {
            const streamId = "identity.account-acc_" + account;
            await identities.appendToStream({
              streamId,
              expectedVersion: 0,
              context: context(),
              events: [{ eventType: "identity.account.created", payload: { accountId: "acc_" + account } }],
            });
            await identity.query("UPDATE event_store_events SET recorded_at='2026-01-01Z' WHERE stream_id=$1", [
              streamId,
            ]);
          };
          const setAside = (id: string, amount: string, portions: Record<string, string>) =>
            to("spend-hold-placed", {
              holdId: "hold_balance_credit_pay_" + id,
              paymentId: "pay_" + id,
              amount,
              currencyCode: "usd",
              placedAt: at(3),
              expiresAt: null,
              prepaidPortions: Object.entries(portions).map(([fundingId, part]) => ({ fundingId, amount: part })),
            });
          const credited = async (id: string, balanceCreditAmount: string) => {
            const sellers = [payout(id, "v", 1000)];
            await created(id, sellers, { ...buyer, balanceCreditAmount });
            return sellers;
          };
          const pays = async (id: string, amount: string) =>
            captured(id, await credited(id, amount), { ...buyer, balanceCreditAmount: amount });
          const since = async (after: number) => (await moved(after)).filter((line) => line.startsWith(account + " "));
          return { buyer, to, lot, joined, setAside, credited, pays, since };
        };
        const payer = buying("payer");
        await opened("payer");
        await payer.joined();
        await payer.to("ledger-entry-posted", entry("payer", { amount: "20.00" }));
        await payer.lot("wfp_1", "3.00", at(1));
        await payer.lot("wfp_2", "12.00", at(2));
        await payer.setAside("p1", "12.00", { wfp_1: "3.00", wfp_2: "4.00" });
        await payer.setAside("p2", "4.00", { wfp_2: "4.00" });
        await payer.setAside("p3", "3.00", { wfp_2: "2.00" });
        let spending = await size();
        for (const [id, amount] of [
          ["p1", "12.00"],
          ["p2", "5.00"],
          ["p4", "1.00"],
        ] as const)
          await payer.pays(id, amount);
        note("p", await probe());
        await ts();
        await parity();
        expect(await payer.since(spending)).toEqual([
          "payer ledger-entry-posted debit 12.00 wfp_1:3.00 wfp_2:4.00",
          "payer spend-hold-released 12.00",
          "payer ledger-entry-posted debit 5.00 wfp_2:5.00",
          "payer spend-hold-released 4.00",
          "payer ledger-entry-posted debit 1.00 wfp_2:1.00",
        ]);
        // A lost card dispute waits for the last hold on its lot. The payment
        // that ends the hold takes the money back, below zero with its fee.
        await payer.to("prepaid-dispute-lost-recorded.v1", {
          disputeId: "dp_2",
          fundingId: "wfp_2",
          disputeAmount: "12.00",
          disputeFeeAmount: "15.00",
          currencyCode: "usd",
          recordedAt: at(6),
        });
        spending = await size();
        await payer.credited("p3", "3.00");
        await failed("p3", { ...payer.buyer, balanceCreditAmount: "3.00" });
        note("p-disputed", await probe());
        await ts();
        await parity();
        expect(await payer.since(spending)).toEqual([
          "payer spend-hold-released 3.00",
          "payer prepaid-clawed-back 10.00 wfp_2:2.00",
          "payer ledger-entry-posted debit 10.00",
          "payer ledger-entry-posted debit 15.00",
          "payer negative-balance-entered -10.00",
        ]);
        console.info("p: added funds spent as they were set aside, and taken back for a lost dispute");

        // A refund's wallet part goes back to the buyer once, however often the
        // refund is told, and to the added funds it came from first.
        const back = buying("back");
        const returned = (id: string, of: string, amount: string) =>
          completed(id, of, 1500, { ...back.buyer, balanceCreditRefundAmount: amount });
        await opened("back");
        await back.joined();
        await back.to("ledger-entry-posted", entry("back", { amount: "10.00" }));
        await back.lot("wfp_3", "8.00", at(1));
        await back.setAside("r1", "12.00", { wfp_3: "8.00" });
        spending = await size();
        await back.pays("r1", "12.00");
        for (const [id, amount] of [
          ["r1_a", "5.00"],
          ["r1_a", "5.00"],
          ["r1_b", "7.00"],
        ] as const)
          await returned(id, "r1", amount);
        note("r", await probe());
        await ts();
        await parity();
        expect(await back.since(spending)).toEqual([
          "back ledger-entry-posted debit 12.00 wfp_3:8.00",
          "back spend-hold-released 12.00",
          "back ledger-entry-posted credit 5.00 wfp_3:5.00",
          "back ledger-entry-posted credit 7.00 wfp_3:3.00",
        ]);
        // A capture is recorded after its hold ended and the balance went
        // elsewhere, so the buyer owes the rest until a refund returns it.
        await back.setAside("r2", "15.00", { wfp_3: "8.00" });
        await back.to("spend-hold-released", {
          holdId: "hold_balance_credit_pay_r2",
          paymentId: "pay_r2",
          amount: "15.00",
          reason: "expired",
          releasedAt: at(4),
        });
        const elsewhere = { ledgerEntryId: "led_elsewhere", kind: "payout", direction: "debit", amount: "9.00" };
        await back.to("ledger-entry-posted", entry("back", elsewhere));
        spending = await size();
        await back.pays("r2", "15.00");
        await returned("r2_a", "r2", "15.00");
        // For the refunds that are refused below.
        await paid("r3", [payout("r3", "v", 1000)], back.buyer);
        await back.pays("r4", "2.00");
        await returned("r4_a", "r4", "1.00");
        note("r-short", await probe());
        await ts();
        await parity();
        expect(await back.since(spending)).toEqual([
          "back ledger-entry-posted debit 15.00 wfp_3:8.00",
          "back negative-balance-entered -6.00",
          "back ledger-entry-posted credit 15.00 wfp_3:8.00",
          "back negative-balance-recovered 1.00",
          "back ledger-entry-posted debit 2.00 wfp_3:2.00",
          "back ledger-entry-posted credit 1.00 wfp_3:1.00",
        ]);
        console.info("r: applied balance returned once, and a capture its hold no longer covers");

        // Shapes this port leaves to the incumbent stall the group before the
        // fact until they are mended: a release without its time, an id and a
        // list of another type, a time only V8 reads and a payload that is no
        // object, which stalls the incumbent as well.
        const correct = (streamId: string, version: number, member: string, value: unknown) =>
          source.query(
            "UPDATE event_store_events SET payload=jsonb_set(payload,ARRAY[$3],$4::text::jsonb) WHERE stream_id=$1 AND stream_version=$2",
            [streamId, version, member, JSON.stringify(value)],
          );
        // Applied at once, because a page that stalls spends its earlier appends' positions.
        const mend = async (streamId: string, version: number, member: string, value: unknown) => {
          await correct(streamId, version, member, value);
          expect(await probe()).toMatch(/^applied /u);
        };
        await failed("s1", { balanceCreditAmount: "1.00", failedAt: undefined });
        note("s-untimed", await probe());
        await mend(payment("s1"), 1, "failedAt", at(2));
        const s2 = [payout("s2", "s", 1000)];
        await paid("s2", s2, { paymentId: 2 });
        note("s-id", await probe());
        await mend(payment("s2"), 2, "paymentId", "pay_s2");
        await refunded("s2", 100, { orderRefundCaps: {} });
        note("s-list", await probe());
        await mend(payment("s2"), 3, "orderRefundCaps", []);
        await paid("s3", [payout("s3", "s", 1000)], { capturedAt: "Dec 2, 2026 10:00:00 UTC" });
        note("s-time", await probe());
        await mend(payment("s3"), 2, "capturedAt", at(2));
        await created("s4", s2);
        const { rows: whole } = await source.query<{ payload: string }>(
          "SELECT payload::text AS payload FROM event_store_events WHERE stream_id=$1",
          [payment("s4")],
        );
        await source.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [payment("s4")]);
        note("s-data", await probe());
        let refused = "applied";
        await ts().catch(() => {
          refused = "stalled";
        });
        note("s-data-incumbent", refused);
        await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
          payment("s4"),
          whole[0]!.payload,
        ]);
        for (const db of [native, inc]) await reposition(db);
        note("s-mended", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        console.info("s: the shapes this port does not judge stall");

        // What the handlers and the commands throw, each on its own payment.
        // Payment k1 keeps moving.
        const one = (id: string, data: Record<string, unknown> = {}) => [payout(id, "q", 1000, data)];
        const thrown = await size();
        // A payout that does not add up, and no buyer, which defers the capture.
        await created("q1", one("q1", { sellerPayoutAmount: "11.00" }));
        await created("q2", one("q2"), { buyerAccountId: null });
        await captured("q2", one("q2"));
        // Another currency, the same contribution at another version, a release
        // from a wallet nobody opened, and a refund in no currency.
        await paid("q3", one("q3"), { currencyCode: "eur" });
        await paid("q4", one("q4", { allowance: 100 }));
        await captured("q4", one("q4", { allowance: 100 }));
        await failed("q5", { balanceCreditAmount: "1.00", buyerAccountId: "acc_nobody" });
        await created("q6", one("q6"));
        await authorized("q6", "q6", 500, 0);
        await completed("q6", "q6", 500, { currencyCode: "dollars" });
        // An amount and times the row or the wallet cannot hold, and fee lines
        // that do not give the fee.
        await created("q7", one("q7"), { amount: "10000000000.00" });
        await created("q8", one("q8"));
        await captured("q8", one("q8"), { capturedAt: undefined });
        await created("q9", one("q9"));
        await disputed("q9", 500, { disputedAt: "infinity" });
        await paid("q10", one("q10", { marketplaceSalesFeeAmount: "9.00", marketplaceSalesFeeLines: [line] }));
        // A wallet part of a refund without an id, above what its payment applied,
        // of a payment that applied none, and told again with another amount.
        await refunded("r1", 1500, { ...back.buyer, balanceCreditRefundAmount: "1.00" });
        await returned("r2_b", "r2", "0.01");
        await returned("r3_a", "r3", "1.00");
        await returned("r4_a", "r4", "2.00");
        await paid("k1", [payout("k1", "k", 1000)]);
        // Last, because both sides spend positions before these are refused: a
        // reservation the reserve does not know, and an order whose contribution
        // another payment made.
        await created("q11", one("q11"));
        await coverage("q11", "10.00");
        await authorized("q11", "q11", 500, 1000);
        await completed("q11", "q11", 1500);
        await insert(
          `INSERT INTO settlement_protection_reserve_facts (fact_id,fact_kind,order_id,payment_id,payment_stream_version,protection_amount,allowance_amount,overage_amount,recorded_at)
            VALUES ('protection_contribution_pay_other_ord_q12','contribution','ord_q12','pay_other',2,1,1,0,$1)`,
          [at(2)],
        );
        await paid("q12", one("q12", { allowance: 100 }));
        await aged(payment("q6"));
        note("d", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect(await moved(thrown)).toEqual([
          "q opened",
          "q ledger-entry-posted credit 9.00 pending",
          "k opened",
          "k ledger-entry-posted credit 10.00 pending",
        ]);
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(payment("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "settlement-payment-source-incumbent", (ctx) =>
                incumbent(inc, fixture).runner.retryBlockedStream(payment(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: payment("q3") }));
        note("d-retry-incumbent", await retryIncumbent("q3"));
        note("d-retry-none", await probe({ retry: payment("none_blocked") }));
        await parity();
        // The payment's buyer is corrected: a retry records it and settles the
        // deferred capture.
        await correct(payment("q2"), 1, "buyerAccountId", "acc_buyer");
        const late = await size();
        note("d-late", await probe({ retry: payment("q2") }));
        note("d-late-incumbent", await retryIncumbent("q2"));
        await parity();
        expect(await moved(late)).toEqual(["q ledger-entry-posted credit 10.00 pending"]);
        console.info("d: the throws quarantine the same payments; a retry records and credits");

        // A refund that comes before its coverage was reserved or refused waits for
        // that, with whatever comes after it. Nothing of it is kept or quarantined.
        const waiting = async (label: string) => {
          const blocked = (await quarantineDetail(native)).blocked.length;
          const at = await size();
          note(label, await probe());
          note(label + "-incumbent", await waits());
          for (const db of [native, inc]) await reposition(db);
          await parity();
          expect((await quarantineDetail(native)).blocked).toHaveLength(blocked);
          note(label + "-moved", (await moved(at)).join("; "));
        };
        const passed = async (label: string) => {
          const at = await size();
          note(label, await probe());
          await ts();
          for (const db of [native, inc]) await reposition(db);
          await parity();
          note(label + "-moved", (await moved(at)).join("; "));
        };
        const split = async (id: string) => {
          await created(id, [payout(id, "cv", 4000)]);
          await authorized(id, id, 500, 1000);
          await completed(id, id, 1500);
        };
        await paid("h0", [payout("h0", "cv", 1000)]);
        await split("h1");
        await paid("h2", [payout("h2", "cv", 2000)]);
        await waiting("c-waits");
        await waiting("c-waits-again");
        // The reserve's own event is enough: its row comes later.
        await answered("h1", "reserved", { reservedAmount: "10.00" });
        await passed("c-reserved");
        // The refund told again consumes nothing more of the reserve.
        await completed("h1", "h1", 1500);
        await passed("c-again");
        // A refusal is an answer, and so is an end without a refund.
        await answered("h3", "rejected", { requestedAmount: "10.00", reasonCode: "insufficient-reserve" });
        await split("h3");
        await answered("h4", "reserved", { reservedAmount: "10.00" });
        await answered("h4", "released", { releasedAmount: "10.00", reasonCode: "case-cancelled" });
        await split("h4");
        await passed("c-refused");
        // One that nobody answers waits until 15 minutes after it was recorded.
        await split("h5");
        await waiting("c-unanswered");
        await aged(payment("h5"));
        await passed("c-late");
        note(
          "c-allocations",
          (
            await told(
              `SELECT concat_ws(' ',substr(refund_id,5),reconciliation_status,quarantine_reason,seller_posted_amount,platform_settled_amount) AS told
                FROM settlement_refund_liability_allocations WHERE refund_id LIKE 'rfd_h%' ORDER BY refund_id`,
            )
          ).join("; "),
        );
        console.info("c: a refund waits for its coverage, for 15 minutes at most");

        // An inquiry takes nothing, and does not open a wallet. When it closes, each
        // seller gets back what their wallet says was once taken for it.
        const inquiry = (id: string, message: string, data: Record<string, unknown> = {}) =>
          disputed(id, 1000, { disputeMessage: "warning_" + message, ...data });
        const ended = { disputeStatus: "charge.dispute.closed" };
        const won = { ...ended, disputeMessage: "won", disputeLifecycleState: "won" };
        const lost = { ...ended, disputeMessage: "lost", disputeLifecycleState: "lost" };
        const wasDebited = async (account: string, order: string, amount: string) =>
          stored(
            wallet(account),
            "settlement.wallet.ledger-entry-posted",
            entry(account, {
              ledgerEntryId: `led_chargeback_dp_${order.split("_")[0]}_ord_${order}`,
              kind: "adjustment",
              direction: "debit",
              amount,
              orderId: "ord_" + order,
              paymentId: "pay_" + order.split("_")[0],
            }),
          );
        for (const account of ["xd", "xf", "xh", "xi", "xj"]) {
          await opened(account);
          await stored(wallet(account), "settlement.wallet.ledger-entry-posted", entry(account, {}));
        }
        await wasDebited("xd", "x4_1", "7.00");
        await wasDebited("xd", "x4_3", "2.50");
        await wasDebited("xf", "x5", "3.00");
        await wasDebited("xh", "x6", "1.00");
        await wasDebited("xi", "x8_1", "4.00");
        await wasDebited("xj", "x8_2", "4.00");
        await stored(wallet("xj"), "settlement.wallet.nobody-knows", {});
        const asked = await size();
        // One that is opened, looked at and closed.
        await created("x1", [payout("x1_1", "xa", 1000), payout("x1_2", "xb", 2000)]);
        await inquiry("x1", "needs_response");
        await inquiry("x1", "under_review", { disputeLifecycleState: "open" });
        await inquiry("x1", "closed", { ...ended, disputeLifecycleState: "won" });
        // One that becomes a dispute and is won, and one that is lost and told of late.
        await created("x2", [payout("x2", "xb", 1500)]);
        await inquiry("x2", "needs_response");
        await disputed("x2", 1000);
        await disputed("x2", 1000, won);
        await created("x3", [payout("x3", "xc", 1500)]);
        await inquiry("x3", "needs_response");
        await disputed("x3", 1000);
        await disputed("x3", 1000, lost);
        await inquiry("x3", "under_review");
        // One that was debited for two of three orders, closed twice. The amounts are
        // the wallet's, not the shares of the ten dollars.
        await created("x4", [payout("x4_1", "xd", 3000), payout("x4_2", "xe", 3000), payout("x4_3", "xd", 3000)]);
        await inquiry("x4", "closed", ended);
        await inquiry("x4", "closed", { ...ended, disputeLifecycleState: "won" });
        // Two more that were debited: the first is lost, the second becomes a dispute that is won.
        await created("x5", [payout("x5", "xf", 1500)]);
        await inquiry("x5", "closed", { ...ended, disputeLifecycleState: "lost" });
        await created("x6", [payout("x6", "xh", 1500)]);
        await disputed("x6", 1000);
        await disputed("x6", 1000, won);
        // A dispute whose first report is that it was won.
        await created("x7", [payout("x7", "xg", 1500)]);
        await disputed("x7", 1000, won);
        note("x", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect(await moved(asked)).toEqual([
          "xb opened",
          "xb ledger-entry-posted debit 1.00",
          "xb negative-balance-entered -1.00",
          "xb ledger-entry-posted credit 1.00",
          "xb negative-balance-recovered 0.00",
          "xc opened",
          "xc ledger-entry-posted debit 1.00",
          "xc negative-balance-entered -1.00",
          "xd ledger-entry-posted credit 7.00",
          "xd ledger-entry-posted credit 2.50",
          "xh ledger-entry-posted credit 1.00",
          "xg opened",
          "xg ledger-entry-posted debit 1.00",
          "xg negative-balance-entered -1.00",
          "xg ledger-entry-posted credit 1.00",
          "xg negative-balance-recovered 0.00",
        ]);
        // Reports of one dispute can name different amounts. What was taken is given back.
        await opened("yd");
        await stored(wallet("yd"), "settlement.wallet.ledger-entry-posted", entry("yd", {}));
        await wasDebited("yd", "y4", "7.00");
        const differing = await size();
        await created("y1", [payout("y1", "ya", 1500)]);
        await disputed("y1", 1000);
        await disputed("y1", 3000, won);
        // An inquiry told of after its dispute was lost ends nothing, unless the debit is no later.
        await created("y2", [payout("y2", "yb", 1500)]);
        await disputed("y2", 1000);
        await disputed("y2", 1000, lost);
        await inquiry("y2", "closed", { ...ended, disputedAt: at(5) });
        await created("y3", [payout("y3", "yc", 1500)]);
        await disputed("y3", 1000);
        await inquiry("y3", "closed", ended);
        // One that was debited as an inquiry, and is won as a dispute of another amount.
        await created("y4", [payout("y4", "yd", 1500)]);
        await disputed("y4", 3000, won);
        note("y", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect(await moved(differing)).toEqual([
          "ya opened",
          "ya ledger-entry-posted debit 1.00",
          "ya negative-balance-entered -1.00",
          "ya ledger-entry-posted credit 1.00",
          "ya negative-balance-recovered 0.00",
          "yb opened",
          "yb ledger-entry-posted debit 1.00",
          "yb negative-balance-entered -1.00",
          "yc opened",
          "yc ledger-entry-posted debit 1.00",
          "yc negative-balance-entered -1.00",
          "yc ledger-entry-posted credit 1.00",
          "yc negative-balance-recovered 0.00",
          "yd ledger-entry-posted credit 7.00",
        ]);
        console.info("y: a dispute gives back what it took");

        // A refund that returns the rest of what a sale credited takes the sale's own pending
        // money first, in the same append, and only the balance after it all moves the standing.
        const sold = (id: string, seller: string, data?: Parameters<typeof payout>[3]) =>
          paid(id, [payout(id, seller, 1000, data)]);
        const givesBack = (id: string, cents: number, total = cents, cap = 1000) =>
          refunded(id, cents, attributed(id, cents, total, cap));
        const posted = (account: string, name: string, data: Record<string, unknown>) =>
          stored(
            wallet(account),
            "settlement.wallet.ledger-entry-posted",
            entry(account, { ledgerEntryId: "led_" + name, ...data }),
          );
        const owes = async (account: string, amount: string) => {
          await posted(account, "owed_" + account, { kind: "adjustment", direction: "debit", amount });
          await stored(wallet(account), "settlement.wallet.negative-balance-entered", {
            accountId: "acc_" + account,
            balanceAmount: "-" + amount,
            enteredAt: at(3),
          });
        };
        // The wallet of `zc` owes 3.00 when its sale is paid, so only 7.00 waits.
        await opened("zc");
        await owes("zc", "3.00");
        await sold("z1", "za", { shipping: 200 });
        for (const [id, seller] of [
          ["z2", "zb"],
          ["z3", "zc"],
          ["z4", "zd"],
          ["z5", "ze"],
          ["z6", "zf"],
          ["z7", "zg"],
          ["z8", "zh"],
          ["z9", "zi"],
          ["z10", "zj"],
          ["z11", "zk"],
          ["z12", "zl"],
          ["z13", "zm"],
        ] as const)
          await sold(id, seller);
        note("z-sold", await probe());
        await ts();
        await parity();
        // The whole of `z5` and `z6` was debited before a refund took the sale's own money. The
        // funds of `z6` were made available since.
        const debited = { kind: "refund", direction: "debit", amount: "10.00" };
        for (const [account, id] of [
          ["ze", "z5"],
          ["zf", "z6"],
        ] as const) {
          await posted(account, "refund_before_" + id, { ...debited, orderId: "ord_" + id, paymentId: "pay_" + id });
          await stored(wallet(account), "settlement.wallet.negative-balance-entered", {
            accountId: "acc_" + account,
            balanceAmount: "-10.00",
            enteredAt: at(3),
          });
        }
        await stored(wallet("zf"), "settlement.wallet.ledger-entry-available-recorded", {
          accountId: "acc_zf",
          ledgerEntryId: "led_sale_pay_z6_ord_z6",
          amount: "10.00",
          availableAt: at(4),
        });
        await stored(wallet("zf"), "settlement.wallet.negative-balance-recovered", {
          accountId: "acc_zf",
          balanceAmount: "0.00",
          recoveredAt: at(4),
        });
        // Two that owe for something else, the second in collections.
        await owes("zg", "20.00");
        await owes("zh", "20.00");
        await stored(wallet("zh"), "settlement.wallet.negative-balance-collections-opened", {
          accountId: "acc_zh",
          balanceAmount: "-20.00",
          negativeSince: at(3),
          thresholdAmount: "20.00",
          gracePeriodDays: 1,
          openedAt: at(4),
        });
        // A support case that holds the funds of the sale, and a payout that is under way.
        await insert(
          `INSERT INTO settlement_support_holds (support_request_id,hold_id,order_id,buyer_account_id,seller_account_id,flow_type,status,active,opened_at,updated_at)
            VALUES ('sup_z9','hold_z9','ord_z9','acc_buyer','acc_zi','refund','open',true,$1,$1)`,
          [at(3)],
        );
        await posted("zj", "earned", { amount: "50.00" });
        await posted("zj", "payout", { kind: "payout", direction: "debit", amount: "50.00", payoutId: "pyt_z10" });
        await reserved("z11", "5.00");
        await reserved("z12", "6.00");
        const freeing = await size();
        await givesBack("z1", 1200, 1200, 1200);
        await givesBack("z2", 400);
        await givesBack("z2", 600, 1000);
        await givesBack("z3", 1000);
        for (const id of ["z4", "z4", "z5", "z6", "z7", "z8", "z9", "z10"]) await givesBack(id, 1000);
        // Support's refunds: the seller gives back all of one sale and a part of another, and
        // the platform pays the rest.
        await authorized("z11", "z11", 1000, 500);
        await completed("z11", "z11", 1500, attributed("z11", 1500, 1500, 1500));
        await authorized("z12", "z12", 400, 600);
        await completed("z12", "z12", 1000, attributed("z12", 1000, 1000, 1000));
        // A cent less than the sale.
        await givesBack("z13", 999);
        note("z", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        const free = " ledger-entry-available-recorded ";
        expect(await moved(freeing)).toEqual([
          "za" + free + "10.00",
          "za" + free + "2.00",
          "za ledger-entry-posted debit 12.00",
          "zb ledger-entry-posted debit 4.00 pending",
          "zb" + free + "10.00",
          "zb" + free + "debit 4.00",
          "zb ledger-entry-posted debit 6.00",
          "zc" + free + "7.00",
          "zc ledger-entry-posted debit 10.00",
          "zc negative-balance-entered -3.00",
          "zd" + free + "10.00",
          "zd ledger-entry-posted debit 10.00",
          "zd ledger-entry-posted debit 10.00",
          "zd negative-balance-entered -10.00",
          "ze" + free + "10.00",
          "ze ledger-entry-posted debit 10.00",
          "zf ledger-entry-posted debit 10.00",
          "zf negative-balance-entered -10.00",
          "zg" + free + "10.00",
          "zg ledger-entry-posted debit 10.00",
          "zh" + free + "10.00",
          "zh ledger-entry-posted debit 10.00",
          "zi" + free + "10.00",
          "zi ledger-entry-posted debit 10.00",
          "zj" + free + "10.00",
          "zj ledger-entry-posted debit 10.00",
          "zk" + free + "10.00",
          "zk ledger-entry-posted debit 10.00",
          "reserve-usd settled",
          "zl ledger-entry-posted debit 4.00 pending",
          "reserve-usd settled",
          "zm ledger-entry-posted debit 9.99 pending",
        ]);
        // The payout comes back. What the refund took stays taken.
        await posted("zj", "payout_returned", { kind: "payout", amount: "50.00" });
        await givesBack("z10", 1);
        note("z-returned", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect((await moved(freeing)).filter((line) => line.startsWith("zj ")).slice(2)).toEqual([
          "zj ledger-entry-posted credit 50.00",
          "zj ledger-entry-posted debit 0.01",
        ]);
        console.info("z: a refund of a whole sale takes the sale's own money first");

        // A dispute the processor withdrew nothing for takes nothing, however it ends, and gives
        // back what was taken for it before. Only the word that nothing was withdrawn says so.
        const spared = { fundsWithdrawn: false };
        for (const account of ["vc", "vd", "ve"]) {
          await opened(account);
          await stored(wallet(account), "settlement.wallet.ledger-entry-posted", entry(account, {}));
        }
        await wasDebited("vc", "v2", "7.00");
        await wasDebited("vd", "v3_1", "2.50");
        const withdrawn = await size();
        for (const [id, end] of [
          ["v1", lost],
          ["v4", won],
        ] as const) {
          await created(id, [payout(id, "va", 1500)]);
          await inquiry(id, "needs_response");
          await disputed(id, 1000, spared);
          await disputed(id, 1000, { ...end, ...spared });
        }
        await created("v2", [payout("v2", "vc", 1500)]);
        await disputed("v2", 1000, { ...lost, ...spared });
        await disputed("v2", 1000, { ...won, ...spared });
        await created("v3", [payout("v3_1", "vd", 1500), payout("v3_2", "ve", 1500)]);
        await disputed("v3", 1000, spared);
        // A debit of a later time than the report stays, and one of the same time does not.
        await created("v5", [payout("v5", "vf", 1500)]);
        await disputed("v5", 1000);
        await disputed("v5", 1000, { ...spared, disputedAt: at(5) });
        await created("v6", [payout("v6", "vg", 1500)]);
        await disputed("v6", 1000);
        await disputed("v6", 1000, spared);
        for (const [id, account, fundsWithdrawn] of [
          ["v7", "vh", true],
          ["v8", "vi", null],
          ["v9", "vj", "false"],
        ] as const) {
          await created(id, [payout(id, account, 1500)]);
          await disputed(id, 1000, { fundsWithdrawn });
        }
        note("v", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        const taken = (account: string) => [
          `${account} opened`,
          `${account} ledger-entry-posted debit 1.00`,
          `${account} negative-balance-entered -1.00`,
        ];
        expect(await moved(withdrawn)).toEqual([
          "vc ledger-entry-posted credit 7.00",
          "vd ledger-entry-posted credit 2.50",
          ...taken("vf"),
          ...taken("vg"),
          "vg ledger-entry-posted credit 1.00",
          "vg negative-balance-recovered 0.00",
          ...["vh", "vi", "vj"].flatMap(taken),
        ]);
        console.info("v: a dispute nothing was withdrawn for takes nothing");

        // Refunds that are still pending with the sale count towards its whole, and are freed
        // after what is pending of it, also when nothing is any more. A part is pending itself as
        // far as the sale's pending money covers it.
        const shares = [
          ["t1", "ta"],
          ["t2", "tb"],
          ["t3", "tc"],
          ["t4", "td"],
          ["t5", "te"],
          ["t6", "tf"],
        ] as const;
        for (const [id, account] of shares) await sold(id, account);
        // The wallet of `tg` owes 3.00 when its sale is paid, so only 7.00 waits.
        await opened("tg");
        await owes("tg", "3.00");
        await sold("t7", "tg");
        note("t-sold", await probe());
        await ts();
        await parity();
        await stored(wallet("tb"), "settlement.wallet.ledger-entry-available-recorded", {
          accountId: "acc_tb",
          ledgerEntryId: "led_sale_pay_t2_ord_t2",
          amount: "10.00",
          availableAt: at(4),
        });
        await owes("td", "20.00");
        for (const [id, account] of shares)
          await posted(account, "part_" + id, {
            ...{ kind: "refund", direction: "debit", amount: "4.00", fundsStatus: "pending" },
            ...{ orderId: "ord_" + id, paymentId: "pay_" + id },
            // One of another order, and one that is no refund, do not count.
            ...(id === "t5" ? { orderId: "ord_other" } : {}),
            ...(id === "t6" ? { kind: "adjustment" } : {}),
          });
        const completing = await size();
        for (const id of ["t1", "t2", "t4", "t5"]) await givesBack(id, 600);
        await givesBack("t3", 500);
        await givesBack("t6", 1000);
        await givesBack("t7", 800);
        await givesBack("t7", 200, 1000);
        note("t", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect(await moved(completing)).toEqual([
          "ta" + free + "10.00",
          "ta" + free + "debit 4.00",
          "ta ledger-entry-posted debit 6.00",
          "tb" + free + "debit 4.00",
          "tb ledger-entry-posted debit 6.00",
          "td" + free + "10.00",
          "td" + free + "debit 4.00",
          "td ledger-entry-posted debit 6.00",
          "te ledger-entry-posted debit 6.00 pending",
          "tc ledger-entry-posted debit 5.00 pending",
          "tf" + free + "10.00",
          "tf ledger-entry-posted debit 10.00",
          // The rest is an entry of its own, and only it makes a debt.
          "tg ledger-entry-posted debit 7.00 pending",
          "tg ledger-entry-posted debit 1.00",
          "tg negative-balance-entered -1.00",
          "tg" + free + "7.00",
          "tg" + free + "debit 7.00",
          "tg ledger-entry-posted debit 2.00",
        ]);
        const named = (await events(native))
          .filter((event) => event.stream_id === wallet("tg") && event.payload.includes('"refund"'))
          .map((event) => String((JSON.parse(event.payload) as { ledgerEntryId: string }).ledgerEntryId));
        expect(named).toHaveLength(3);
        expect(named[0]).toBe(named[1] + "_pending");
        console.info("t: refunds that were pending with their sale");

        // One whose second seller has a wallet nobody can read, so neither gets anything. It has
        // a pass of its own: the incumbent credits the first seller before it is refused, and
        // that spends a position.
        await created("x8", [payout("x8_1", "xi", 1500), payout("x8_2", "xj", 1500)]);
        await inquiry("x8", "closed", ended);
        // The wallet is read for a dispute that is won, though its share is nothing.
        await created("x9", [payout("x9", "xj", 1500)]);
        await disputed("x9", 0, won);
        // An amount made available that has a sign of its own is none.
        await opened("xk");
        await posted("xk", "signed", { amount: "3.00", fundsStatus: "pending" });
        await stored(wallet("xk"), "settlement.wallet.ledger-entry-available-recorded", {
          accountId: "acc_xk",
          ledgerEntryId: "led_signed",
          amount: "-3.00",
          availableAt: at(4),
        });
        const unmoved = await size();
        await created("x10", [payout("x10", "xk", 1500)]);
        await disputed("x10", 1000, won);
        note("x-unread", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect(await size()).toBe(unmoved);
        const refusedNow = (await quarantineDetail(native)).blocked.map((b) => String(b.stream_id));
        expect(refusedNow.filter((id) => id.startsWith(payment("x")))).toEqual([
          payment("x10"),
          payment("x8"),
          payment("x9"),
        ]);
        console.info("x: inquiries take nothing and give back what was taken");

        // Money a new account added by card waits before a payment can use it. What
        // a hold set aside is spent as it was, and the rest comes from money that
        // does not wait, from earnings and only then from what waits.
        const earning = async (account: string, amount: string) => {
          const buyer = buying(account);
          await opened(account);
          await buyer.to("ledger-entry-posted", entry(account, { amount }));
          return buyer;
        };
        const fresh = await earning("fresh", "3.00");
        await fresh.lot("wfp_4", "50.00", at(1));
        const keeping = await earning("keeping", "10.00");
        await keeping.lot("wfp_5", "50.00", at(1));
        await keeping.setAside("n2", "10.00", {});
        const above = await earning("above", "10.00");
        await above.lot("wfp_6", "5.00", "2026-11-20T10:00:00.000Z");
        await above.lot("wfp_7", "50.00", at(1));
        await above.setAside("n3", "12.00", { wfp_6: "5.00" });
        spending = await size();
        await fresh.pays("n1", "5.00");
        await keeping.pays("n2", "10.00");
        await above.pays("n3", "17.00");
        note("n", await probe());
        await ts();
        await parity();
        expect(await fresh.since(spending)).toEqual(["fresh ledger-entry-posted debit 5.00 wfp_4:2.00"]);
        expect(await keeping.since(spending)).toEqual([
          "keeping ledger-entry-posted debit 10.00",
          "keeping spend-hold-released 10.00",
        ]);
        expect(await above.since(spending)).toEqual([
          "above ledger-entry-posted debit 17.00 wfp_6:5.00 wfp_7:2.00",
          "above spend-hold-released 12.00",
        ]);
        // While Payments or Identity cannot say, all added money waits, however
        // old, and what a hold set aside is spent all the same.
        const unsaid = await earning("unsaid", "10.00");
        await unsaid.lot("wfp_8", "50.00", "2026-11-20T10:00:00.000Z");
        await unsaid.setAside("n5", "5.00", { wfp_8: "5.00" });
        const ageless = await earning("ageless", "10.00");
        await ageless.joined();
        await ageless.lot("wfp_9", "50.00", at(1));
        spending = await size();
        await unsaid.pays("n4", "4.00");
        await unsaid.pays("n5", "5.00");
        await source.query("ALTER TABLE platform_policy_documents RENAME TO policies_elsewhere");
        note("n-payments", await probe());
        await ts();
        await source.query("ALTER TABLE policies_elsewhere RENAME TO platform_policy_documents");
        await ageless.pays("n6", "4.00");
        await identity.query("ALTER TABLE event_store_events RENAME TO events_elsewhere");
        note("n-identity", await probe());
        await ts();
        await identity.query("ALTER TABLE events_elsewhere RENAME TO event_store_events");
        await parity();
        expect(await unsaid.since(spending)).toEqual([
          "unsaid ledger-entry-posted debit 4.00",
          "unsaid ledger-entry-posted debit 5.00 wfp_8:5.00",
          "unsaid spend-hold-released 5.00",
        ]);
        expect(await ageless.since(spending)).toEqual(["ageless ledger-entry-posted debit 4.00"]);
        console.info("n: added funds that wait pay last");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild. No wallet moves again.
        const once = await size();
        await dropMarkers();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await syncIncumbent());
        for (const db of [native, inc]) await reposition(db);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        expect(await size()).toBe(once);
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 24 23",
        "l=applied 57 33",
        "b-captured=applied 59 2",
        "b-incumbent=3",
        "b-native=applied 64 2",
        "w=applied 67 3",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 67 0",
        "f-lost-steps=reset,completed",
        "f-lost-incumbent=completed",
        "g-steps=reset,completed",
        "g-after=applied 67 0",
        "i-raced=applied 69 2",
        "i-again=applied 69 0",
        "j-refused=page refused",
        "j-again=applied 71 2",
        "p=applied 77 6",
        "p-disputed=applied 79 2",
        "r=applied 84 5",
        "r-short=applied 92 8",
        "s-untimed=page refused",
        "s-id=page refused",
        "s-list=page refused",
        "s-time=page refused",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-mended=applied 99 1",
        "d=applied 129 30",
        'd-blocked=[["q1",0],["q10",0],["q11",0],["q12",0],["q2",1],["q3",0],["q4",0],["q5",0],["q6",0],["q7",0],["q8",0],["q9",0],["r1",0],["r2",0],["r3",0],["r4",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "c-waits=page refused",
        "c-waits-incumbent=Protection coverage cov_h1 has not been reserved or rejected yet.",
        "c-waits-moved=cv opened; cv ledger-entry-posted credit 10.00 pending",
        "c-waits-again=page refused",
        "c-waits-again-incumbent=Protection coverage cov_h1 has not been reserved or rejected yet.",
        "c-waits-again-moved=",
        "c-reserved=applied 136 3",
        "c-reserved-moved=cv ledger-entry-posted debit 4.00; cv negative-balance-entered -4.00; reserve-usd settled; cv ledger-entry-posted credit 16.00 pending; cv ledger-entry-posted credit 4.00; cv negative-balance-recovered 0.00",
        "c-again=applied 137 1",
        "c-again-moved=cv ledger-entry-posted debit 4.00; cv negative-balance-entered -4.00",
        "c-refused=applied 143 6",
        "c-refused-moved=",
        "c-unanswered=page refused",
        "c-unanswered-incumbent=Protection coverage cov_h5 has not been reserved or rejected yet.",
        "c-unanswered-moved=",
        "c-late=applied 146 1",
        "c-late-moved=",
        "c-allocations=h1 reconciled 4.00 10.00; h3 quarantined coverage-not-reserved; h4 quarantined coverage-not-reserved; h5 quarantined coverage-not-reserved",
        "x=applied 169 23",
        "y=applied 181 12",
        "z-sold=applied 207 26",
        "z=applied 224 17",
        "z-returned=applied 225 1",
        "v=applied 250 25",
        "t-sold=applied 264 14",
        "t=applied 272 8",
        "x-unread=applied 278 6",
        "n=applied 284 6",
        "n-payments=applied 288 4",
        "n-identity=applied 290 2",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'settlement.settlement-payment-input-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

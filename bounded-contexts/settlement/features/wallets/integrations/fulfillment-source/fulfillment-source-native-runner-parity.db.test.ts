import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { createIdentityAccountCreatedAtReader } from "@chase-sets/identity/server";
import { module as paymentsModule } from "@chase-sets/payments";
import { createPaymentsPrepaidSpendWait } from "@chase-sets/payments/server";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as settlementModule } from "../../../../index";
import {
  MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION,
  type MarketplaceLabelPostageActivation,
} from "./label-postage-policy";

const name = "settlement_fulfillment_source_runner_parity";
const projectionName = "settlement-fulfillment-source-projection";
const key = projectionName + ":fulfillment:v2";
const leaseName = "projection-group:settlement." + projectionName;
const eventTypes = [
  "created",
  "label-attached",
  "label-voided",
  "label-refund-status-recorded",
  "dispatched",
  "delivered",
  "returned",
  "exception-raised",
].map((type) => "fulfillment.shipment." + type);
// When label postage started: the row the worker reads at its start.
const activation: MarketplaceLabelPostageActivation = {
  policyVersion: MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION,
  activatedAt: "2020-01-01T00:00:00.000Z",
};
const ownedTables = ["settlement_order_fulfillment_sources", "settlement_marketplace_label_postage"] as const;
const channel = "platform_event_store_commits";
const roles = [
  "settlement_fulfillment_source_source_reader",
  "settlement_fulfillment_source_target_writer",
  "settlement_fulfillment_source_lease_writer",
  "settlement_fulfillment_source_payments_reader",
  "settlement_fulfillment_source_identity_reader",
] as const;
const schemas = [
  "settlement_fulfillment_source_events",
  "settlement_fulfillment_source_native",
  "settlement_fulfillment_source_control",
  "settlement_fulfillment_source_payments",
  "settlement_fulfillment_source_identity",
  "settlement_fulfillment_source_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.SETTLEMENT_FULFILLMENT_SOURCE_RUNNER_URL,
    marker = process.env.SETTLEMENT_FULFILLMENT_SOURCE_RUNNER_MARKER,
    binary = process.env.SETTLEMENT_FULFILLMENT_SOURCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.SETTLEMENT_FULFILLMENT_SOURCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/settlement_fulfillment_source_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/settlement_fulfillment_source_runner_parity$/u.test(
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
    throw new Error("invalid settlement fulfillment source runner fixture");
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
          [name, "settlement-fulfillment-source-runner-parity:" + marker, roles, major],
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
  const [source, native, control, payments, identity, inc, otherControl] = schemas.map((schema) => {
    if (schema === "settlement_fulfillment_source_payments") return schemaPool(pools.payments, schema);
    return schemaPool(schema === "settlement_fulfillment_source_identity" ? pools.identity : pools.admin, schema);
  }) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Identity answers from its events alone, Payments from two of its tables.
  for (const store of [source, identity]) await store.query(composeModuleSchemaSql({ schemaSql: "" }));
  await payments.query(composeModuleSchemaSql(paymentsModule));
  // Settlement's full schema, its event store among it: a label's postage reads
  // and appends to its seller's wallet there.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(settlementModule));
    await target.query(
      "INSERT INTO settlement_marketplace_label_postage_activation (singleton,policy_version,activated_at) VALUES (true,$1,$2)",
      [activation.policyVersion, activation.activatedAt],
    );
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO settlement_fulfillment_source_source_reader",
  );
  await payments.query(
    "GRANT SELECT ON platform_policy_documents,payments_wallet_funding_creation_reservations TO settlement_fulfillment_source_payments_reader",
  );
  await identity.query("GRANT SELECT ON event_store_events TO settlement_fulfillment_source_identity_reader");
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ${ownedTables.join()} TO settlement_fulfillment_source_target_writer;
        GRANT SELECT ON settlement_marketplace_label_postage_activation TO settlement_fulfillment_source_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO settlement_fulfillment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO settlement_fulfillment_source_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO settlement_fulfillment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO settlement_fulfillment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO settlement_fulfillment_source_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO settlement_fulfillment_source_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO settlement_fulfillment_source_lease_writer",
  );
  return { source, native, control, payments, identity, inc, otherControl, passwords };
}

// The worker builds the projection from Settlement's manifest, its wallets, the
// activation it read and what Payments and Identity say of added money; the runner reads its source from a separate schema
// here so the native side can hold a read-only source role.
function incumbent(
  target: PgTransactionalPool,
  { source, payments, identity }: Pick<Awaited<ReturnType<typeof setup>>, "source" | "payments" | "identity">,
) {
  const services = settlementModule.createServices(createProjectionAwarePool(target), {
    marketplaceLabelPostageActivation: activation,
    prepaidSpendWait: createPaymentsPrepaidSpendWait(payments, createIdentityAccountCreatedAtReader(identity)),
  });
  const matches = settlementModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "settlement.fulfillment-source-projection",
    handlerKind: "projection",
    sourceContextName: "fulfillment",
    subscriptionVersion: 2,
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
  if (!result.acquired) throw new Error("incumbent could not acquire the settlement fulfillment source lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='fulfillment' AND subscription_version=2`,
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

// Every column of the tables the group owns.
async function rows(db: PgQueryable) {
  const kept = [];
  for (const table of ownedTables) kept.push((await db.query(`SELECT * FROM ${table} ORDER BY 1,2`)).rows);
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
  const dir = await mkdtemp(join(tmpdir(), "settlement-fulfillment-source-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control, payments, identity] = roles.map((role, i) => {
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
        proc.stdin.end(
          JSON.stringify({ source, target, control, payments, identity, marker: config.marker, ...input }),
        );
        if (!(await done)) throw new Error("settlement fulfillment source runner exited without receipt");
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
  "keeps shipments and posts label postage natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing settlement fulfillment source fixture");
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
      const { source, native, control, payments, identity, inc, otherControl } = fixture;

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

      const shipments = createPostgresEventStore({ pool: source });
      const wallets = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_fulfillment_source_fixture",
          audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
          ...extra,
        }) as EventStoreContext;
      const shipment = (id: string) => "fulfillment.shipment-shp_" + id;
      const wallet = (seller: string) => "settlement.wallet-acc_" + seller;
      const appendFact = async (id: string, type: string, data: Record<string, unknown> = {}, extra?: object) => {
        await shipments.appendToStream({
          streamId: shipment(id),
          expectedVersion: "any",
          context: context(extra),
          events: [
            {
              eventType: "fulfillment.shipment." + type,
              payload: JSON.parse(JSON.stringify({ shipmentId: "shp_" + id, ...data })) as JsonObject,
            },
          ],
        });
      };
      const created = (id: string, seller = "a", data: Record<string, unknown> = {}) =>
        appendFact(id, "created", {
          orderId: "ord_" + id,
          buyerAccountId: "acc_buyer",
          sellerAccountId: "acc_" + seller,
          createdAt: "2026-12-01T10:00:00.000Z",
          ...data,
        });
      const attached = (id: string, cents: unknown = 725, data: Record<string, unknown> = {}, extra?: object) =>
        appendFact(
          id,
          "label-attached",
          {
            postageProviderLabelId: "lbl_" + id,
            postageAmountCents: cents,
            postageCurrency: "usd",
            attachedAt: "2026-12-02T10:00:00.000Z",
            ...data,
          },
          extra,
        );
      const refund = (id: string, refundStatus: unknown = "refunded", data: Record<string, unknown> = {}) =>
        appendFact(id, "label-refund-status-recorded", {
          postageProviderLabelId: "lbl_" + id,
          refundStatus,
          refundReference: "ref_" + id,
          resolvedAt: "2026-12-05T10:00:00.000Z",
          ...data,
        });
      const labelled = async (id: string, seller?: string, cents?: unknown, data?: Record<string, unknown>) => {
        await created(id, seller);
        await attached(id, cents, data);
      };
      // The same stored fact on a seller's wallet of both targets.
      const stored = async (seller: string, type: string, data: Record<string, unknown> = {}) => {
        for (const store of wallets)
          await store.appendToStream({
            streamId: wallet(seller),
            expectedVersion: "any",
            context: context(),
            events: [
              {
                eventType: "settlement.wallet." + type,
                payload: { accountId: "acc_" + seller, ...data } as JsonObject,
              },
            ],
          });
      };
      const opened = (seller: string, currencyCode = "usd") =>
        stored(seller, "opened", { currencyCode, openedAt: "2026-11-01T10:00:00.000Z" });
      const entry = (data: Record<string, unknown>) => ({
        kind: "sale-credit",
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
      const lotOf = (seller: string, fundingId: string, requestedAmount: string, capturedAt: string) =>
        stored(seller, "prepaid-funded.v1", {
          fundingId,
          ledgerEntryId: "led_wallet_funding_" + fundingId,
          requestedAmount,
          feeAmount: "0.50",
          grossAmount: requestedAmount.replace(".00", ".50"),
          currencyCode: "usd",
          capturedAt,
        });
      const entryId = (kind: "debit" | "refund", id: string) =>
        "led_postage_" +
        kind +
        "_" +
        createHash("sha256").update(`shp_${id}\u0000lbl_${id}`).digest("hex").slice(0, 26);
      const ts = (db = inc, c = otherControl, owner = "settlement-fulfillment-source-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, fixture).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "settlement-fulfillment-source-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, fixture).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // Each wallet's facts from an index on: the seller, the kind, the entry's
      // direction and amount or the balance, and what came out of each lot.
      const facts = async (after = 0) =>
        (await events(native)).slice(after).map((event) => {
          const data = JSON.parse(event.payload) as Record<string, unknown>;
          const portions = (data.prepaidPortions ?? []) as { fundingId: string; amount: string }[];
          return [
            event.stream_id.slice(wallet("").length),
            event.event_type.split(".")[2],
            ...[data.direction, data.amount ?? data.balanceAmount ?? data.availableAmount].filter(
              (said) => said !== undefined,
            ),
            ...portions.map(({ fundingId, amount }) => fundingId + ":" + amount),
          ].join(" ");
        });
      const size = async () => (await events(native)).length;
      // What each shipment's label came to.
      const labels = async (ids: readonly string[]) =>
        (
          await native.query<{ told: string }>(
            `SELECT concat_ws(' ',substr(shipment_id,5),outcome,refusal_reason,CASE WHEN operator_review_required THEN 'review' END,refund_status,
              CASE WHEN refund_ledger_entry_id IS NOT NULL THEN 'credited' END) AS told
              FROM settlement_marketplace_label_postage WHERE shipment_id=ANY($1::text[]) ORDER BY shipment_id`,
            [ids.map((id) => "shp_" + id)],
          )
        ).rows.map(({ told }) => told);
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
        // A label's postage is debited from its seller's wallet, which is opened
        // for it when nobody has, and credited back once it is refunded. An
        // amount that is missing or was attached before postage started is
        // skipped, and one the wallet cannot take is refused for an operator.
        const trace = {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "b7ad6b7169203331",
          traceState: "vendor=1",
        };
        await opened("rich");
        await stored("rich", "ledger-entry-posted", entry({ ledgerEntryId: "led_rich_1" }));
        await stored("rich", "ledger-entry-posted", entry({ ledgerEntryId: "led_rich_2", fundsStatus: "pending" }));
        await stored("rich", "ledger-entry-available-recorded", {
          ledgerEntryId: "led_rich_2",
          amount: "100.00",
          availableAt: "2026-11-03T10:00:00.000Z",
        });
        await opened("euro", "eur");
        const before = await size();
        await created("a1");
        await attached("a1", 725, {}, { trace });
        await refund("a1");
        await created("a2");
        await attached("a2", 100, { postageProviderLabelId: "\ufeff lbl_a2 ", postageCurrency: " USD " });
        await refund("a2", " Denied\n", { refundReference: null });
        await labelled("a3", "a", null);
        await refund("a3");
        await labelled("a4", "a", 50, { postageProviderLabelId: null });
        await labelled("a5", "a", 0);
        await labelled("a6", "a", 50, { postageCurrency: "eur" });
        await labelled("a7", "a", "250");
        await labelled("a8", "a", 50);
        await source.query(
          "UPDATE event_store_events SET recorded_at='2019-12-31T23:59:59.999Z' WHERE stream_id=$1 AND stream_version=2",
          [shipment("a8")],
        );
        await labelled("b1", "rich", 19999);
        await labelled("b2", "rich", 1);
        await labelled("b4", "euro", 50);
        // The same label told again changes nothing, and one that says
        // something else is marked for an operator.
        await attached("a1");
        await attached("a2", 200);
        await attached("a7", "250");
        // The rest of a shipment's life, in and out of order.
        await appendFact("a1", "label-voided", { voidedAt: "2026-12-03T10:00:00.000Z" });
        await appendFact("a1", "dispatched", { dispatchedAt: "2026-12-03T10:00:00.5+02:00" });
        await appendFact("a1", "delivered", { deliveredAt: "2026-12-04T10:00:00Z", trackingIdentifier: "track_a1" });
        await appendFact("a2", "delivered", { deliveredAt: "2026-12-04T10:00:00Z" });
        await appendFact("a2", "returned", { returnedAt: "2026-12-05T10:00:00Z" });
        await appendFact("a3", "exception-raised", { raisedAt: "2026-12-05T10:00:00Z" });
        await appendFact("a3", "tracking-updated", { updatedAt: "2026-12-05T10:00:00Z" });
        await appendFact("none", "dispatched", { dispatchedAt: "2026-12-05T10:00:00Z" });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await facts(before)).toEqual([
          "a opened",
          "a ledger-entry-posted debit 7.25",
          "a negative-balance-entered -7.25",
          "a ledger-entry-posted credit 7.25",
          "a negative-balance-recovered 0.00",
          "a ledger-entry-posted debit 1.00",
          "a negative-balance-entered -1.00",
          "rich ledger-entry-posted debit 199.99",
          "rich ledger-entry-posted debit 0.01",
        ]);
        expect(await labels(["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "b1", "b2", "b4"])).toEqual([
          "a1 debit-posted refunded credited",
          "a2 debit-posted conflicting-label-fact review denied",
          "a3 skipped-null-amount null-amount refunded",
          "a4 refused-missing-provider-label-id missing-provider-label-id review",
          "a5 refused-invalid-amount invalid-amount review",
          "a6 refused-currency-mismatch currency-mismatch review",
          "a7 refused-invalid-amount conflicting-label-fact review",
          "a8 skipped-historical historical",
          "b1 debit-posted",
          "b2 debit-posted",
          "b4 refused-currency-mismatch currency-mismatch review",
        ]);
        const [debited, , credited] = (await events(native)).slice(before + 1);
        expect(debited).toMatchObject({ trace_id: trace.traceId, for_account_id: "acc_seller" });
        expect(JSON.parse(debited!.payload)).toEqual({
          accountId: "acc_a",
          ledgerEntryId: entryId("debit", "a1"),
          kind: "platform-purchase",
          direction: "debit",
          amount: "7.25",
          currencyCode: "usd",
          fundsStatus: "available",
          orderId: "ord_a1",
          paymentId: null,
          payoutId: null,
          description: "Marketplace label postage for shipment shp_a1",
          postedAt: "2026-12-02T10:00:00.000Z",
        });
        expect(JSON.parse(credited!.payload)).toMatchObject({
          ledgerEntryId: entryId("refund", "a1"),
          description: `Refund of marketplace label postage for shipment shp_a1; reverses ${entryId("debit", "a1")}`,
        });
        // A projection's ledger records no output, whatever its handler appends.
        for (const row of await ledger(native)) expect(row.output_global_positions).toBeNull();
        console.info("a: labels debited, refunded, skipped, refused and told again");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each finds the entry the other posted.
        await labelled("c1", "c");
        note("b-debited", await probe());
        await refund("c1");
        await labelled("c2", "c");
        const held = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(held!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-fulfillment-source-incumbent" });
        await refund("c1");
        await refund("c2");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "settlement-fulfillment-source-native" });
        await ts();
        await parity();
        expect(await labels(["c1", "c2"])).toEqual([
          "c1 debit-posted refunded credited",
          "c2 debit-posted refunded credited",
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Settlement as a wake context notifies as the incumbent
        // does: once for a wallet that is opened and once for its entry.
        await created("w1", "w");
        await attached("w1", 725, {}, { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await refund("w1");
        await refund("w1");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        const correlationId = "0af7651916cd43dd8448eb211c80319c";
        const told = (...types: string[]) => ({
          payload: { sourceContextName: "settlement", eventTypes: types.map((type) => "settlement.wallet." + type) },
        });
        expect(nativeWakes).toMatchObject([
          { correlationId, ...told("opened") },
          { correlationId, ...told("ledger-entry-posted", "negative-balance-entered") },
          { correlationId: "event", ...told("ledger-entry-posted", "negative-balance-recovered") },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every shipment over the rows that were
        // kept, and posts nothing again.
        await labelled("f1", "f");
        note("f-debited", await probe());
        await ts();
        const syncIncumbent = async () => {
          let settled = "completed";
          await leased(otherControl, "settlement-fulfillment-source-incumbent", (ctx) =>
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
        const kept = { events: await events(native), rows: await rows(native) };
        await dropMarkers();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect({ events: await events(native), rows: await rows(native) }).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        // The labels' table is unlogged, so a crash empties it. The replay
        // records each label again and finds its entries in the wallet.
        for (const db of [native, inc]) await db.query("DELETE FROM settlement_marketplace_label_postage");
        await dropMarkers();
        note("f-lost-steps", await recoverUntilSettled(probe));
        note("f-lost-incumbent", await syncIncumbent());
        await parity();
        expect({ events: await events(native), rows: await rows(native) }).toEqual(kept);
        console.info("f: a replay posts nothing again, with the labels kept or lost");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect({ events: await events(native), rows: await rows(native) }).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The wallet moves between the command's load and its append. That page
        // rolls back and quarantines nothing, and the same pass applies the
        // label again by itself: the credit it finds then covers the postage.
        await opened("i");
        await labelled("i1", "i");
        const moving = await size();
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','settlement','settlement.wallet','settlement.wallet.ledger-entry-posted',$2::jsonb,h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [wallet("i"), JSON.stringify({ accountId: "acc_i", ...entry({ ledgerEntryId: "led_i" }) })],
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
        expect(await facts(moving)).toEqual([
          "i ledger-entry-posted credit 100.00",
          "i ledger-entry-posted debit 7.25",
        ]);
        console.info("i: a wallet that moved under the command is decided again");

        // The ledger write after the appends fails: the label, the wallet's
        // opening, its entry and the checkpoint all roll back with it.
        await labelled("j1", "j");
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
          WHEN (NEW.event_type='fulfillment.shipment.label-attached') EXECUTE FUNCTION refuse_completion()`);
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
        console.info("j: a label, its wallet and its ledger row commit together");

        // A label uses the money its seller added by card before earnings, oldest
        // lot first and never what a hold has set aside, and a refund gives each
        // lot back what the label took from it.
        const lot = (fundingId: string, requestedAmount: string, day: string) =>
          lotOf("p", fundingId, requestedAmount, `2026-11-${day}T10:00:00.000Z`);
        await opened("p");
        await stored("p", "ledger-entry-posted", entry({ ledgerEntryId: "led_p", amount: "20.00" }));
        await lot("wfp_1", "3.00", "03");
        await lot("wfp_2", "10.00", "04");
        const spendHold = { holdId: "hold_p", paymentId: "pay_p", amount: "1.00" };
        await stored("p", "spend-hold-placed", {
          ...spendHold,
          currencyCode: "usd",
          placedAt: "2026-11-05T10:00:00.000Z",
          expiresAt: null,
          prepaidPortions: [{ fundingId: "wfp_1", amount: "1.00" }],
        });
        let spending = await size();
        await labelled("p1", "p", 725);
        await labelled("p2", "p", 900);
        await refund("p2");
        note("p", await probe());
        await ts();
        await parity();
        expect(await facts(spending)).toEqual([
          "p ledger-entry-posted debit 7.25 wfp_1:2.00 wfp_2:5.25",
          "p ledger-entry-posted debit 9.00 wfp_2:4.75",
          "p ledger-entry-posted credit 9.00 wfp_2:4.75",
        ]);
        // Two lost card disputes close their lots to new spending. Opening the
        // wallet for the next label takes one back, below zero with its fee;
        // the other waits for the hold on its lot, until the label after that.
        const lost = (disputeId: string, fundingId: string, disputeAmount: string, disputeFeeAmount: string) =>
          stored("p", "prepaid-dispute-lost-recorded.v1", {
            disputeId,
            fundingId,
            disputeAmount,
            disputeFeeAmount,
            currencyCode: "usd",
            recordedAt: "2026-11-06T10:00:00.000Z",
          });
        await lost("dp_2", "wfp_2", "6.00", "20.00");
        await lost("dp_1", "wfp_1", "3.00", "15.00");
        spending = await size();
        await labelled("p3", "p", 100);
        await refund("p1");
        note("p-disputed", await probe());
        await ts();
        await parity();
        expect(await facts(spending)).toEqual([
          "p prepaid-clawed-back 1.25 wfp_2:4.75",
          "p ledger-entry-posted debit 1.25",
          "p ledger-entry-posted debit 20.00",
          "p negative-balance-entered -1.25",
          "p ledger-entry-posted debit 1.00",
          "p ledger-entry-posted credit 7.25 wfp_1:2.00 wfp_2:5.25",
        ]);
        await stored("p", "spend-hold-released", {
          ...spendHold,
          reason: "payment-cancelled",
          releasedAt: "2026-11-07T10:00:00.000Z",
        });
        spending = await size();
        await labelled("p4", "p", 100);
        note("p-freed", await probe());
        await ts();
        await parity();
        expect(await facts(spending)).toEqual([
          "p prepaid-clawed-back 0.00 wfp_1:3.00",
          "p ledger-entry-posted debit 15.00",
          "p ledger-entry-posted debit 1.00 wfp_2:1.00",
        ]);
        // A refund to the card that was refused, and one that failed after it was
        // paid, leave their money in the lot for the next label.
        const cardRefund = (kind: string, refundId: string, amount: string, said: Record<string, unknown>) =>
          stored("p", `prepaid-refund-${kind}.v1`, {
            reservationId: "prr_wfp_2_" + refundId,
            fundingId: "wfp_2",
            refundId,
            amount,
            ...said,
          });
        await cardRefund("reserved", "wfr_1", "1.00", { currencyCode: "usd", reservedAt: "2026-11-08T10:00:00.000Z" });
        await cardRefund("released", "wfr_1", "1.00", {
          evidence: "create-rejected",
          providerRequestId: "req_1",
          rejectionCode: "charge_disputed",
          absenceEvidenceId: "req_2",
          releasedAt: "2026-11-08T10:01:00.000Z",
        });
        await cardRefund("reserved", "wfr_2", "4.00", { currencyCode: "usd", reservedAt: "2026-11-08T10:02:00.000Z" });
        await cardRefund("committed", "wfr_2", "4.00", {
          ledgerEntryId: "led_wallet_funding_refund_wfp_2_wfr_2",
          currencyCode: "usd",
          factId: "fact_paid",
          committedAt: "2026-11-08T10:03:00.000Z",
          processorRefundReference: "re_2",
        });
        await cardRefund("failure-credited", "wfr_2", "4.00", {
          ledgerEntryId: "led_wallet_funding_refund_failure_wfp_2_wfr_2",
          currencyCode: "usd",
          processorRefundReference: "re_2",
          failureReason: "declined",
          failureBalanceTransactionReference: null,
          factId: "fact_failed",
          creditedAt: "2026-11-08T10:04:00.000Z",
        });
        spending = await size();
        await labelled("p5", "p", 500);
        note("p-refunded", await probe());
        await ts();
        await parity();
        expect(await facts(spending)).toEqual(["p ledger-entry-posted debit 5.00 wfp_2:4.25"]);
        console.info("p: added funds spent, returned, refunded and taken back for a lost dispute");

        // A time the port cannot say JavaScript reads, a payload that is no
        // object and a missing activation stall the group before the fact until
        // they are mended. The incumbent stalls on the second, and does not
        // start without the third.
        const mend = (id: string, member: string, value: unknown) =>
          source.query(
            "UPDATE event_store_events SET payload=jsonb_set(payload,ARRAY[$2],$3::text::jsonb) WHERE stream_id=$1 AND stream_version=2",
            [shipment(id), member, JSON.stringify(value)],
          );
        await labelled("s1", "s", 725, { attachedAt: "Dec 2, 2026 10:00:00 UTC" });
        note("s-time", await probe());
        await mend("s1", "attachedAt", "2026-12-02T10:00:00.000Z");
        await created("s2", "s");
        const { rows: whole } = await source.query<{ payload: string }>(
          "SELECT payload::text AS payload FROM event_store_events WHERE stream_id=$1",
          [shipment("s2")],
        );
        await source.query("UPDATE event_store_events SET payload='[]' WHERE stream_id=$1", [shipment("s2")]);
        note("s-data", await probe());
        let refused = "applied";
        await ts().catch(() => {
          refused = "stalled";
        });
        note("s-data-incumbent", refused);
        await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
          shipment("s2"),
          whole[0]!.payload,
        ]);
        await native.query("DELETE FROM settlement_marketplace_label_postage_activation");
        note("s-inactive", await probe());
        await native.query(
          "INSERT INTO settlement_marketplace_label_postage_activation (singleton,policy_version,activated_at) VALUES (true,$1,$2)",
          [activation.policyVersion, activation.activatedAt],
        );
        for (const db of [native, inc]) await reposition(db);
        note("s-mended", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect(await labels(["s1"])).toEqual(["s1 debit-posted"]);
        console.info("s: a time this port does not judge, a payload that is no object and no activation stall");

        // What the handlers and the wallet throw, each on its own shipment: a
        // label without its shipment, no time (deferring the refund), a refund
        // status that names no label, an unknown label or another status than
        // before, a shipment without its order, an amount and a time the label's
        // row or the wallet cannot hold, a wallet fact the aggregate does not
        // know, an entry of that name for another amount, no status, a
        // refund without its time and postage in the currency of a wallet that
        // cannot take it. Shipment k1 keeps moving.
        await stored("odd", "archived");
        await opened("taken");
        await stored(
          "taken",
          "ledger-entry-posted",
          entry({
            ledgerEntryId: entryId("debit", "q10"),
            kind: "platform-purchase",
            direction: "debit",
            orderId: "ord_q10",
          }),
        );
        await attached("q1");
        await created("q1");
        await labelled("q2", "q", 725, { attachedAt: null });
        await refund("q2");
        await labelled("q3", "q", null);
        await refund("q3", "refunded", { postageProviderLabelId: " " });
        await created("q4", "q");
        await refund("q4");
        await labelled("q5", "q", null);
        await refund("q5", "denied");
        await refund("q5", "refunded");
        await created("q6", "q", { orderId: null });
        await labelled("q7", "q", 3_000_000_000);
        await labelled("q8", "q", 725, { attachedAt: "infinity" });
        await labelled("q9", "odd");
        await labelled("q10", "taken");
        await labelled("q11", "q", null);
        await refund("q11", null);
        await labelled("q12", "q");
        await labelled("q13", "euro", 50, { postageCurrency: "eur" });
        await labelled("k1", "k");
        // Last, because the incumbent spends positions on it before its row refuses.
        await refund("q12", "refunded", { resolvedAt: undefined });
        const thrown = await size();
        note("d", await probe());
        await ts();
        for (const db of [native, inc]) await reposition(db);
        await parity();
        expect(await facts(thrown)).toEqual(
          ["q", "k"].flatMap((seller) => [
            seller + " opened",
            seller + " ledger-entry-posted debit 7.25",
            seller + " negative-balance-entered -7.25",
          ]),
        );
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(shipment("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "settlement-fulfillment-source-incumbent", (ctx) =>
                incumbent(inc, fixture).runner.retryBlockedStream(shipment(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: shipment("q4") }));
        note("d-retry-incumbent", await retryIncumbent("q4"));
        note("d-retry-none", await probe({ retry: shipment("none_blocked") }));
        await parity();
        // The label's time is corrected: a retry debits it and settles the
        // deferred refund, which credits it back.
        await mend("q2", "attachedAt", "2026-12-02T10:00:00.000Z");
        const late = await size();
        note("d-late", await probe({ retry: shipment("q2") }));
        note("d-late-incumbent", await retryIncumbent("q2"));
        await parity();
        expect(await facts(late)).toEqual(["q ledger-entry-posted debit 7.25", "q ledger-entry-posted credit 7.25"]);
        console.info("d: the throws quarantine the same shipments; a retry debits and credits");

        // Money added by card waits for a while before a label can use it: the
        // earnings pay first, and what waits pays only the rest. A new account's
        // waits for 72 hours, and how old the account was when it started the
        // payment decides. A start or an account nobody knows counts as new.
        const identities = createPostgresEventStore({ pool: identity });
        const joined = async (seller: string, recordedAt: string) => {
          const streamId = "identity.account-acc_" + seller;
          await identities.appendToStream({
            streamId,
            expectedVersion: 0,
            context: context(),
            events: [{ eventType: "identity.account.created", payload: { accountId: "acc_" + seller } }],
          });
          await identity.query("UPDATE event_store_events SET recorded_at=$2 WHERE stream_id=$1", [
            streamId,
            recordedAt,
          ]);
        };
        const began = (seller: string, startedAt: string) =>
          payments.query(
            "INSERT INTO payments_wallet_funding_creation_reservations (funding_id,account_id,requested_amount,created_at) VALUES ($1,$2,'50.00',$3)",
            ["wfp_" + seller, "acc_" + seller, startedAt],
          );
        const earned = async (seller: string, amount: string) => {
          await opened(seller);
          await stored(seller, "ledger-entry-posted", entry({ ledgerEntryId: "led_" + seller, amount }));
        };
        // A seller with earnings and one lot, whose label is paid on December 2 at 10:00.
        const recent = "2026-12-01T10:00:00.000Z";
        const sellers = async (names: readonly string[], captured: Record<string, string> = {}) => {
          for (const seller of names) {
            await earned(seller, "10.00");
            await lotOf(seller, "wfp_" + seller, "50.00", captured[seller] ?? recent);
          }
        };
        const posts = (seller: string, ...lots: string[]) =>
          [seller, "ledger-entry-posted debit 7.25", ...lots.map((amount) => `wfp_${seller}:${amount}`)].join(" ");
        await earned("n1", "3.00");
        await lotOf("n1", "wfp_n1_old", "1.00", "2026-11-20T10:00:00.000Z");
        await lotOf("n1", "wfp_n1", "50.00", recent);
        await opened("n2");
        await lotOf("n2", "wfp_n2", "50.00", recent);
        await sellers(["n3", "n4", "n5", "n6", "n7", "n8"], {
          // 72 hours ago to the millisecond, and one later.
          n3: "2026-11-29T10:00:00.000Z",
          n4: "2026-11-29T10:00:00.001Z",
        });
        // Started when the account was 30 days old, and one millisecond before.
        for (const seller of ["n5", "n6"]) await joined(seller, "2026-11-01T09:00:00.000Z");
        await began("n5", "2026-12-01T09:00:00.000Z");
        await began("n6", "2026-12-01T08:59:59.999Z");
        await began("n7", recent);
        await joined("n8", "2026-01-01T10:00:00.000Z");
        let waiting = await size();
        await labelled("n1", "n1", 600);
        await labelled("n2", "n2", 400);
        for (const seller of ["n3", "n4", "n5", "n6", "n7", "n8"]) await labelled(seller, seller);
        note("n", await probe());
        await ts();
        await parity();
        expect(await facts(waiting)).toEqual([
          "n1 ledger-entry-posted debit 6.00 wfp_n1_old:1.00 wfp_n1:2.00",
          "n2 ledger-entry-posted debit 4.00 wfp_n2:4.00",
          posts("n3", "7.25"),
          posts("n4"),
          posts("n5", "7.25"),
          posts("n6"),
          posts("n7"),
          posts("n8"),
        ]);
        // With no days to be new in, only a payment whose start nobody knows waits.
        const limits = async (value: object) => {
          await payments.query("DELETE FROM platform_policy_documents");
          await payments.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
              VALUES ('limits','payments.wallet-funding-account-limits','payments','','active',$1::jsonb,'2020-01-01Z','2020-01-01Z','2020-01-01Z')`,
            [JSON.stringify(value)],
          );
        };
        await limits({ newAccountDays: 0 });
        await sellers(["n9", "n10"]);
        await began("n9", recent);
        waiting = await size();
        for (const seller of ["n9", "n10"]) await labelled(seller, seller);
        note("n-days", await probe());
        await ts();
        await parity();
        expect(await facts(waiting)).toEqual([posts("n9", "7.25"), posts("n10")]);
        // While Payments or Identity cannot say, all added money waits, however
        // old, and a label is paid all the same.
        await limits({ newAccountDays: 0, other: 1 });
        await sellers(["n11"], { n11: "2026-11-01T10:00:00.000Z" });
        waiting = await size();
        await labelled("n11", "n11");
        note("n-payments", await probe());
        await ts();
        await limits({});
        await sellers(["n12"]);
        await began("n12", recent);
        await joined("n12", "2026-01-01T10:00:00.000Z");
        await identity.query("ALTER TABLE event_store_events RENAME TO events_elsewhere");
        await labelled("n12", "n12");
        note("n-identity", await probe());
        await ts();
        await identity.query("ALTER TABLE events_elsewhere RENAME TO event_store_events");
        await parity();
        expect((await facts(waiting)).filter((fact) => fact.includes(" debit "))).toEqual([posts("n11"), posts("n12")]);
        // One that gives no answer at all is waited for a few seconds, and never in a
        // transaction in which an earlier label of the same page has been paid.
        await earned("n13", "10.00");
        await sellers(["n14"]);
        await began("n14", recent);
        await joined("n14", "2026-01-01T10:00:00.000Z");
        waiting = await size();
        await labelled("n13", "n13");
        await labelled("n14", "n14");
        const silent = await identity.connect();
        try {
          await silent.query("BEGIN; LOCK TABLE event_store_events IN ACCESS EXCLUSIVE MODE");
          const unheard = probe();
          await vi.waitFor(
            async () => {
              const asked = await pools.admin.query(
                "SELECT FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
                [roles[4]],
              );
              expect(asked.rows).toHaveLength(1);
            },
            { timeout: 20_000, interval: 20 },
          );
          const held = await pools.admin.query(
            "SELECT FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE a.usename=$1 AND l.locktype='advisory'",
            [roles[1]],
          );
          expect(held.rows).toHaveLength(0);
          note("n-silent", await unheard);
        } finally {
          await silent.query("ROLLBACK");
          silent.release();
        }
        await identity.query("ALTER TABLE event_store_events RENAME TO events_elsewhere");
        await ts();
        await identity.query("ALTER TABLE events_elsewhere RENAME TO event_store_events");
        await parity();
        expect(await facts(waiting)).toEqual(["n13 ledger-entry-posted debit 7.25", posts("n14")]);
        console.info("n: added money that waits pays last");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        await dropMarkers();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 36 35",
        "b-debited=applied 38 2",
        "b-incumbent=3",
        "b-native=applied 43 2",
        "w=applied 47 4",
        "f-debited=applied 49 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 49 0",
        "f-lost-steps=reset,completed",
        "f-lost-incumbent=completed",
        "g-steps=reset,completed",
        "g-after=applied 49 0",
        "i-raced=applied 51 2",
        "i-again=applied 51 0",
        "j-refused=page refused",
        "j-again=applied 53 2",
        "p=applied 58 5",
        "p-disputed=applied 61 3",
        "p-freed=applied 63 2",
        "p-refunded=applied 65 2",
        "s-time=page refused",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-inactive=page refused",
        "s-mended=applied 68 2",
        "d=applied 101 33",
        'd-blocked=[["q1",1],["q10",0],["q11",0],["q12",0],["q13",0],["q2",1],["q3",0],["q4",0],["q5",0],["q6",0],["q7",0],["q8",0],["q9",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "n=applied 117 16",
        "n-days=applied 121 4",
        "n-payments=applied 123 2",
        "n-identity=applied 125 2",
        "n-silent=applied 129 4",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'settlement.settlement-fulfillment-source-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

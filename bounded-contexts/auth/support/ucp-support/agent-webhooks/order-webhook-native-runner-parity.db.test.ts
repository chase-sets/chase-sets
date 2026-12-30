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
import { module as identityModule } from "@chase-sets/identity";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { readShipmentOrderId } from "../../../../fulfillment/features/shipments/api/shipment-order";
import { readOrderBuyer } from "../../../../ordering/features/orders/api/order-buyer";
import { module as authModule } from "../../../index";
import { createAgentWebhookOrderResolvers } from "../../runtime-support/worker-jobs";
import { AGENT_ORDER_WEBHOOK_PROJECTION as projection, AGENT_WEBHOOK_ORDER_SCOPE as orderRead } from "./index";

const name = "auth_agent_order_webhook_runner_parity";
const leaseName = "projection-group:auth." + projection;
// The group's members in the order it runs them, each with its own source schema and reader.
const members = ["ordering", "fulfillment", "payments"] as const;
type Source = (typeof members)[number];
const keys = members.map((source) => `${projection}:${source}:v1`);
const roles = [
  "webhook_ordering_reader",
  "webhook_fulfillment_reader",
  "webhook_payments_reader",
  "webhook_target_writer",
  "webhook_lease_writer",
  "webhook_orders_reader",
  "webhook_shipments_reader",
  "webhook_grants_reader",
] as const;
/** What the fixture calls the login of each role. */
const logins = [...members, "target", "control", "orders", "shipments", "grants"] as const;
type Login = (typeof logins)[number];
/** The logins of the contexts whose stores a fact's handler reads. */
const lookedUp = ["orders", "shipments", "grants"] as const satisfies readonly Login[];
const schemas = [
  "webhook_ordering_events",
  "webhook_fulfillment_events",
  "webhook_payments_events",
  "webhook_native",
  "webhook_control",
  "webhook_orders",
  "webhook_shipments",
  "webhook_grants",
  "webhook_incumbent",
  "incumbent_control",
] as const;
/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.AUTH_AGENT_ORDER_WEBHOOK_RUNNER_URL,
    marker = process.env.AUTH_AGENT_ORDER_WEBHOOK_RUNNER_MARKER,
    binary = process.env.AUTH_AGENT_ORDER_WEBHOOK_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.AUTH_AGENT_ORDER_WEBHOOK_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_agent_order_webhook_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_agent_order_webhook_runner_parity$/u.test(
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
    throw new Error("invalid agent order webhook runner fixture");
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

type Reads = Readonly<{
  sources: Record<Source, PgTransactionalPool>;
  orders: PgTransactionalPool;
  shipments: PgTransactionalPool;
  grants: PgTransactionalPool;
  /** Where the platforms of a target are looked up. */
  clients: ReadonlyMap<PgTransactionalPool, PgTransactionalPool>;
}>;

// The incumbent looks an order and its buyer's platforms up while the target's transaction is open, so `lookups` is
// another pool of the same database.
async function setup(raw: PgTransactionalPool, lookups: PgTransactionalPool, marker: string, major: number) {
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
          [name, "auth-agent-order-webhook-runner-parity:" + marker, roles, major],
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
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const sources = {
    ordering: pool("webhook_ordering_events"),
    fulfillment: pool("webhook_fulfillment_events"),
    payments: pool("webhook_payments_events"),
  };
  for (const [i, source] of members.entries()) {
    await sources[source].query(composeModuleSchemaSql({ schemaSql: "" }));
    // Each source's positions start in their own thousand, so a checkpoint names the source its member read.
    await sources[source].query(
      `ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH ${(i + 1) * 1000 + 1}`,
    );
    await sources[source].query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ${roles[i]}`,
    );
  }
  // The orders and shipments a fact's buyer is looked up in: their events, and no read model of either context.
  const orders = schemaPool(lookups, "webhook_orders"),
    shipments = schemaPool(lookups, "webhook_shipments");
  for (const [store, reader] of [
    [orders, "webhook_orders_reader"],
    [shipments, "webhook_shipments_reader"],
  ] as const) {
    await store.query(composeModuleSchemaSql({ schemaSql: "" }));
    await store.query(`GRANT SELECT ON event_store_events TO ${reader}`);
  }
  const grants = schemaPool(lookups, "webhook_grants");
  await grants.query(composeModuleSchemaSql(identityModule));
  await grants.query("GRANT SELECT ON identity_linked_platform_authorizations TO webhook_grants_reader");
  const native = pool("webhook_native"),
    control = pool("webhook_control"),
    inc = pool("webhook_incumbent"),
    otherControl = pool("incumbent_control");
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(authModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // A pass reads the platforms and queues deliveries, and changes neither. A
  // reset clears the subscriptions' ledger, checkpoints and markers.
  await native.query(`GRANT SELECT ON identity_ucp_oauth_clients TO webhook_target_writer;
        GRANT SELECT,INSERT ON identity_agent_webhook_deliveries TO webhook_target_writer;
        GRANT USAGE ON SEQUENCE identity_agent_webhook_deliveries_outbox_id_seq TO webhook_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO webhook_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO webhook_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO webhook_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO webhook_lease_writer",
  );
  const clients = new Map([
    [native, schemaPool(lookups, "webhook_native")],
    [inc, schemaPool(lookups, "webhook_incumbent")],
  ]);
  return { reads: { sources, orders, shipments, grants, clients }, native, control, inc, otherControl, passwords };
}

// The worker builds the subscriptions and the group from Auth's manifest, and
// gives Auth the lookups of an order's buyer and of that buyer's platforms.
function incumbent(target: PgTransactionalPool, { sources, orders, shipments, grants, clients }: Reads) {
  const orderEvents = createPostgresEventStore({ pool: orders }),
    shipmentEvents = createPostgresEventStore({ pool: shipments });
  const services = authModule.createServices(createProjectionAwarePool(target), {
    agentWebhookOrderResolvers: createAgentWebhookOrderResolvers({
      ordering: {
        resolveOrderRecipient: (orderId) => readOrderBuyer(orderEvents, orderId),
        resolveShipmentOrderId: (shipmentId) => readShipmentOrderId(shipmentEvents, shipmentId),
      },
      linkedAuthorizations: grants,
      oauthClients: clients.get(target)!,
    }),
  });
  const runners = authModule.buildSubscriptions!(services)
    .filter((s) => s.projectionName === projection)
    .map((s) => createSubscriptionRunner("auth", target, sources[s.sourceContextName as Source], s));
  const resolved = resolveModuleProjectionGroups(
    [
      // The group mounts only where all of its sources do, which count by name.
      ...members.map((contextName) => ({
        contextName,
        mountRole: "source-only" as const,
        module: authModule,
        services,
        pool: sources[contextName],
        projectionHandlerSets: [],
      })),
      {
        contextName: "auth",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...authModule,
          eventSubscriptions: authModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: authModule.projectionGroups?.filter((g) => g.projectionName === projection),
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "append-only-no-reset", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the agent order webhook lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const checkpoints = (db: PgQueryable) =>
  all(
    db,
    `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
    [projection],
  );
// Every column of a delivery. Each side stamps its times from its own clock,
// so those are checked for agreement, and numbers its rows from its own sequence.
const deliveries = (db: PgQueryable) =>
  all(
    db,
    `SELECT delivery_id,idempotency_key,client_id,account_id,callback_url,source_event_id,event_type,order_id,order_status,payload_json,
        grant_ids,status,attempt_count,max_attempts,claim_owner_id,claimed_until,last_error,last_response_status,delivered_at::text AS delivered_at,
        next_attempt_at=created_at AND updated_at=created_at AND date_trunc('milliseconds',created_at)=created_at AS one_time,
        created_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM identity_agent_webhook_deliveries ORDER BY delivery_id`,
  );
/** Whom the deliveries queued after `after` tell of what, in the order they were queued. */
const queued = async (db: PgQueryable, after = 0) =>
  (
    await all(
      db,
      "SELECT client_id,order_id,order_status FROM identity_agent_webhook_deliveries WHERE outbox_id>$1 ORDER BY outbox_id",
      [after],
    )
  ).map((row) => [row.client_id, row.order_id, row.order_status].join(" "));
const last = async (db: PgQueryable) =>
  Number((await all(db, "SELECT coalesce(max(outbox_id),0) AS last FROM identity_agent_webhook_deliveries"))[0]!.last);
const ledger = (db: PgQueryable) =>
  all(
    db,
    "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
  );
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent the message of its error.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
  ),
  poison: await all(
    db,
    "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
  ),
});
const generation = async (db: PgQueryable) =>
  (
    await all(
      db,
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  )[0];
// The row count of every table: a handler that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}

/** `without` leaves out logins of contexts a handler reads; `second` is another worker's pass. */
type ProbeInput = {
  step?: "recover" | "rebuild";
  retry?: string;
  checkpoint?: string;
  without?: readonly (typeof lookedUp)[number][];
  second?: true;
};
/** `killed` ends the process where it stands. */
type Probe = (input?: ProbeInput, killed?: AbortSignal) => Promise<string>;

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "auth-agent-order-webhook-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const endpoints = roles.map((role, i) => {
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
        return [logins[i]!, u.href] as const;
      });
      const probe: Probe = async (input = {}, killed) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
          killSignal: "SIGKILL",
          ...(killed ? { signal: killed } : {}),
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
        const named = endpoints.filter(([login]) => !input.without?.some((left) => left === login));
        proc.stdin.end(JSON.stringify({ ...Object.fromEntries(named), marker: config.marker, ...input }));
        if (!(await done)) {
          if (killed?.aborted) return "killed";
          throw new Error("agent order webhook runner exited without receipt");
        }
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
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

const at = "2026-12-01T10:00:00.000Z";
type Fact = readonly [type: string, payload: Record<string, unknown>, stream?: string | undefined];
const created = (payload: Record<string, unknown> = {}): Fact => [
  "ordering.order.created",
  { orderId: "ord_1", buyerAccountId: "acc_b", totalAmount: "12.50", sellerAccountId: "acc_s", ...payload },
];
const cancelled = (payload: Record<string, unknown> = {}): Fact => [
  "ordering.order.cancelled",
  { orderId: "ord_1", reason: "buyer-requested", cancelledAt: at, ...payload },
];
/** A dispatch that names its shipment alone, as older ones do. */
const shipped = (payload: Record<string, unknown> = {}): Fact => [
  "fulfillment.shipment.dispatched",
  { shipmentId: "shp_1", dispatchedAt: at, ...payload },
];
const dispatched = (payload: Record<string, unknown> = {}): Fact =>
  shipped({
    orderId: "ord_1",
    buyerAccountId: "acc_b",
    sellerAccountId: "acc_s",
    trackingIdentifier: "1Z",
    ...payload,
  });
const delivered = (payload: Record<string, unknown> = {}): Fact => [
  "fulfillment.shipment.delivered",
  {
    shipmentId: "shp_1",
    orderId: "ord_1",
    buyerAccountId: "acc_b",
    trackingIdentifier: "1Z",
    deliveredAt: at,
    ...payload,
  },
];
const refunded = (payload: Record<string, unknown> = {}, stream?: string): Fact => [
  "payments.refund-issued",
  { refundId: "ref_1", orderIds: ["ord_1"], amount: "3.00", currencyCode: "USD", issuedAt: at, ...payload },
  stream,
];

// Every branch of the mapping, and whom each fact tells: the platforms of the
// order's buyer, in the order of their ids. Buyer b linked two platforms that
// can be told and buyer c one of them.
const both = (order: string, status: string) => [`agent_a ${order} ${status}`, `agent_b ${order} ${status}`];
const facts: Record<Source, readonly (readonly [Fact, readonly string[]])[]> = {
  ordering: [
    [created(), both("ord_1", "created")],
    [
      created({ totalAmount: null, sellerAccountId: 'line\n"two" \u001f\u2028\u00e9\ud83c\udccf' }),
      both("ord_1", "created"),
    ],
    [created({ totalAmount: undefined, sellerAccountId: undefined }), both("ord_1", "created")],
    // An order that names no buyer is looked up; a blank buyer is nobody.
    [created({ orderId: "ord_2", buyerAccountId: undefined }), ["agent_b ord_2 created"]],
    [created({ orderId: "ord_2", buyerAccountId: null }), ["agent_b ord_2 created"]],
    [created({ buyerAccountId: "" }), []],
    [created({ orderId: "ord_unknown", buyerAccountId: undefined }), []],
    [created({ orderId: "ord_nobody", buyerAccountId: undefined }), []],
    [created({ orderId: undefined }), []],
    [created({ orderId: "" }), []],
    // The order need not be known to Ordering when the fact names its buyer.
    [created({ orderId: "ord:new&1" }), both("ord:new&1", "created")],
    // One platform holds more grants of this buyer than a delivery may rest on.
    [created({ orderId: "ord_bulk", buyerAccountId: "acc_bulk" }), ["agent_a ord_bulk created"]],
    // Buyers whose grants are revoked or of another kind, and one who has none.
    [created({ buyerAccountId: "acc_revoked" }), []],
    [created({ buyerAccountId: "acc_scoped" }), []],
    [created({ buyerAccountId: "acc_none" }), []],
    [cancelled(), both("ord_1", "cancelled")],
    // A cancellation's buyer is always the one Ordering holds.
    [cancelled({ orderId: "ord_2", buyerAccountId: "acc_b", reason: null }), ["agent_b ord_2 cancelled"]],
    [cancelled({ reason: undefined, cancelledAt: undefined }), both("ord_1", "cancelled")],
    [cancelled({ orderId: "ord_unknown" }), []],
    // An order whose own first event names nobody, or is no creation, has no buyer.
    [cancelled({ orderId: "ord_unnamed" }), []],
    [cancelled({ orderId: "ord_number" }), []],
    [cancelled({ orderId: "ord_late" }), []],
    [cancelled({ orderId: null }), []],
  ],
  fulfillment: [
    [dispatched(), both("ord_1", "shipped")],
    [dispatched({ trackingIdentifier: null, dispatchedAt: undefined }), both("ord_1", "shipped")],
    [dispatched({ shipmentId: undefined }), both("ord_1", "shipped")],
    [dispatched({ shipmentId: null, orderId: "ord_2", buyerAccountId: "acc_c" }), ["agent_b ord_2 shipped"]],
    // A dispatch routes by all four of its members or not at all.
    [dispatched({ trackingIdentifier: 7 }), []],
    [dispatched({ sellerAccountId: "" }), []],
    [dispatched({ buyerAccountId: undefined }), []],
    [shipped(), both("ord_1", "shipped")],
    [shipped({ shipmentId: "shp_2" }), ["agent_b ord_2 shipped"]],
    [shipped({ shipmentId: "shp_unread" }), []],
    [shipped({ shipmentId: "shp_unknown" }), []],
    [shipped({ shipmentId: "shp_number" }), []],
    [shipped({ shipmentId: "shp_late" }), []],
    [shipped({ shipmentId: undefined }), []],
    [delivered(), both("ord_1", "delivered")],
    [delivered({ buyerAccountId: undefined, trackingIdentifier: undefined }), both("ord_1", "delivered")],
    [delivered({ shipmentId: null, orderId: "ord_2", buyerAccountId: null }), ["agent_b ord_2 delivered"]],
    [delivered({ orderId: undefined }), []],
  ],
  payments: [
    [refunded(), both("ord_1", "refunded")],
    // A refund tells of each order it names, and once of one it names twice.
    [
      refunded({ orderIds: ["ord_2", "ord_unknown", "ord_1"], amount: null }),
      ["agent_b ord_2 refunded", ...both("ord_1", "refunded")],
    ],
    [refunded({ orderIds: [7, "", null, "ord_2", "ord_2"] }), ["agent_b ord_2 refunded"]],
    [refunded({ refundId: undefined, currencyCode: undefined, issuedAt: undefined }), both("ord_1", "refunded")],
    [refunded({ orderIds: [] }), []],
    [refunded({ orderIds: null }), []],
    [refunded({ orderIds: undefined }), []],
  ],
};
// Members with values the native runner does not evaluate, each with its fact
// and with how many deliveries the incumbent queues of it.
const unread: readonly (readonly [string, Source, Fact, number])[] = [
  ["orderId", "ordering", created({ orderId: 7 }), 2],
  ["buyerAccountId", "ordering", created({ buyerAccountId: ["acc_b"] }), 0],
  ["totalAmount", "ordering", created({ totalAmount: 12.5 }), 2],
  ["trackingIdentifier", "fulfillment", delivered({ trackingIdentifier: 7 }), 2],
  ["amount", "payments", refunded({ amount: 3 }), 2],
];

const config = configuration();
it.skipIf(!config)(
  "queues agent platforms' order updates natively with the incumbent's deliveries, checkpoints, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing agent order webhook fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href, lookups: config.url.href });
    try {
      const { reads, native, control, inc, otherControl, passwords } = await setup(
        pools.admin,
        pools.lookups,
        config.marker,
        config.major,
      );
      const { sources, grants } = reads;
      const context = {
        tenantId: "tnt_webhook_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stores = Object.fromEntries(
        members.map((source) => [source, createPostgresEventStore({ pool: sources[source] })]),
      ) as Record<Source, ReturnType<typeof createPostgresEventStore>>;
      let streams = 0;
      // Appends a fact, to its own stream unless it names one.
      async function append(source: Source, [eventType, payload, streamId]: Fact) {
        const [fact] = await stores[source].appendToStream({
          streamId: streamId ?? `${source}.told-${++streams}`,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload: payload as JsonObject }],
        });
        return fact!;
      }

      // What each order and shipment began with, and what came after, which decides nothing.
      const begun = async (pool: PgTransactionalPool, streamId: string, ...events: [string, JsonObject][]) => {
        await createPostgresEventStore({ pool }).appendToStream({
          streamId,
          expectedVersion: "no_stream",
          context,
          events: events.map(([eventType, payload]) => ({ eventType, payload })),
        });
      };
      const orderCreated = (more: JsonObject): [string, JsonObject] => ["ordering.order.created", more];
      for (const [id, ...events] of [
        ["ord_1", orderCreated({ buyerAccountId: "acc_b" }), orderCreated({ buyerAccountId: "acc_c" })],
        ["ord_2", orderCreated({ buyerAccountId: "acc_c" })],
        ["ord_nobody", orderCreated({ buyerAccountId: "" })],
        ["ord_unnamed", orderCreated({})],
        ["ord_number", orderCreated({ buyerAccountId: 7 })],
        ["ord_late", ["ordering.order.cancelled", {}], orderCreated({ buyerAccountId: "acc_b" })],
      ] satisfies [string, ...[string, JsonObject][]][])
        await begun(reads.orders, `ordering.order-${id}`, ...events);
      const shipmentCreated = (more: JsonObject): [string, JsonObject] => ["fulfillment.shipment.created", more];
      for (const [id, ...events] of [
        ["shp_1", shipmentCreated({ orderId: "ord_1" }), shipmentCreated({ orderId: "ord_2" })],
        ["shp_2", shipmentCreated({ orderId: "ord_2" })],
        ["shp_unread", shipmentCreated({ orderId: "ord_unread" })],
        ["shp_number", shipmentCreated({ orderId: 7 })],
        ["shp_late", ["fulfillment.shipment.delivered", {}], shipmentCreated({ orderId: "ord_1" })],
      ] satisfies [string, ...[string, JsonObject][]][])
        await begun(reads.shipments, `fulfillment.shipment-${id}`, ...events);
      const link = async () => {
        for (const db of [native, inc])
          await db.query(`INSERT INTO identity_ucp_oauth_clients (client_id,platform_profile_url,webhook_callback_url,webhook_signing_secret)
            SELECT client,'https://agent.example.test/profile',callback,secret FROM (VALUES
              ('agent_a','https://a.example.test/updates?x=1&y=2','secret_a'),('agent_b','https://b.example.test/updates','secret_b'),
              ('agent_bulk','https://bulk.example.test/updates','secret_bulk'),('agent_deaf',NULL,'secret_deaf'),
              ('agent_unsigned','https://unsigned.example.test/updates',NULL)) AS c(client,callback,secret)`);
        const grant = (id: string, account: string, client: string, more: object = {}) => ({
          id,
          account,
          client,
          status: "active",
          scopes: [orderRead],
          ...more,
        });
        const other = ["dev.ucp.shopping.checkout:write"];
        const given = [
          // Buyer b let one platform read orders twice, and once more do something else.
          grant("lpa_b", "acc_b", "agent_a", { scopes: [...other, orderRead] }),
          grant("lpa_B", "acc_b", "agent_a"),
          grant("lpa_b_checkout", "acc_b", "agent_a", { scopes: other }),
          grant("lpa_b_past", "acc_b", "agent_b", { status: "revoked" }),
          grant("lpa_b_now", "acc_b", "agent_b"),
          // Platforms that gave no callback, hold no secret or are not known.
          grant("lpa_b_deaf", "acc_b", "agent_deaf"),
          grant("lpa_b_unsigned", "acc_b", "agent_unsigned"),
          grant("lpa_b_unknown", "acc_b", "agent_unknown"),
          grant("lpa_c", "acc_c", "agent_b"),
          grant("lpa_revoked", "acc_revoked", "agent_a", { status: "revoked" }),
          grant("lpa_scoped", "acc_scoped", "agent_a", { scopes: other }),
          grant("lpa_bulk", "acc_bulk", "agent_a"),
          ...Array.from({ length: 501 }, (_, i) => grant(`lpa_bulk_${i}`, "acc_bulk", "agent_bulk")),
        ];
        await grants.query(
          `INSERT INTO identity_linked_platform_authorizations (authorization_id,platform_profile_url,client_id,user_id,account_id,scopes,status,
              access_token_hash,access_token_expires_at,granted_at)
            SELECT g->>'id','https://agent.example.test/profile',g->>'client','usr_1',g->>'account',g->'scopes',g->>'status','hash_'||(g->>'id'),now(),now()
            FROM jsonb_array_elements($1::jsonb) AS g`,
          [JSON.stringify(given)],
        );
      };

      const ts = (db = inc, c = otherControl, given: Reads = reads) =>
        leased(c, "webhook-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, given)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "webhook-setup", (ctx) => rebuildProjectionGroup(incumbent(db, reads), ctx));

      const reached = async (db: PgQueryable) => (await checkpoints(db)).map(({ owner: _, ...row }) => row);
      async function parity() {
        expect(await deliveries(native)).toEqual(await deliveries(inc));
        expect(await reached(native)).toEqual(await reached(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settled = (step: string) =>
        step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = () =>
        leased(otherControl, "webhook-incumbent", (ctx) => syncProjectionGroup(incumbent(inc, reads), ctx)).then(
          () => "completed",
          (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
      const lost = async (key: string) => {
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
      };
      const unapplied = async () => ({ deliveries: await deliveries(native), reached: await reached(native) });

      await withProbe(config, passwords, async (probe) => {
        const run = async (tag: string) => {
          note(tag, await probe());
          await ts();
          await parity();
        };
        await run("empty");

        // A pass of the incumbent while one of the stores it looks things up in can't be read.
        const refuse = async () => {
          throw new Error("unavailable");
        };
        const unavailable = { query: refuse, connect: refuse } as unknown as PgTransactionalPool;
        const tsWithout = (store: "orders" | "shipments") => ts(inc, otherControl, { ...reads, [store]: unavailable });

        // While no platform can be told anything, no other context is read.
        await append("ordering", cancelled({ orderId: "ord_unknown" }));
        note("q", await probe({ without: lookedUp }));
        await ts();
        await parity();
        await link();
        // Once one can, a fact whose reads are unavailable waits for them on both sides.
        for (const [tag, source, fact, store, told] of [
          ["u", "ordering", cancelled(), "orders", both("ord_1", "cancelled")],
          ["v", "fulfillment", shipped(), "shipments", both("ord_1", "shipped")],
        ] as const) {
          await append(source, fact);
          const waiting = await unapplied();
          note(tag, await probe({ without: [store] }));
          note(
            tag + "-incumbent",
            await tsWithout(store).then(
              () => "applied",
              () => "waiting",
            ),
          );
          expect(await unapplied()).toEqual(waiting);
          expect({ deliveries: await deliveries(inc), reached: await reached(inc) }).toEqual(waiting);
          for (const db of [native, inc]) expect(await quarantine(db)).toEqual({ blocked: [], poison: [] });
          await run(tag + "-available");
          expect((await queued(native)).slice(-2)).toEqual(told);
        }
        // Ordering is not asked about a shipment that names no order.
        await append("fulfillment", shipped({ shipmentId: "shp_unknown" }));
        note("w", await probe({ without: ["orders"] }));
        await tsWithout("orders");
        await parity();
        console.info("q, u, v, w: what is read elsewhere, and what waits for it");

        const before = await last(native);
        for (const source of members) for (const [fact] of facts[source]) await append(source, fact);
        await run("a");
        expect(await queued(native, before)).toEqual(
          members.flatMap((source) => facts[source].flatMap(([, told]) => told)),
        );
        const made = await deliveries(native);
        for (const delivery of made)
          expect(delivery).toMatchObject({ one_time: true, recent: true, status: "pending", attempt_count: 0 });
        // Each delivery rests on every grant that lets its platform be told.
        const resting = (client: string) =>
          new Set(
            made
              .filter((delivery) => delivery.client_id === client && delivery.account_id === "acc_b")
              .map((delivery) => [...(delivery.grant_ids as string[])].sort().join()),
          );
        expect([...resting("agent_a"), ...resting("agent_b")]).toEqual(["lpa_B,lpa_b", "lpa_b_now"]);
        console.info("a: every fact tells its buyer's platforms");

        // Hand every leased checkpoint to the incumbent on the native target and back.
        const owned = async (by: string) =>
          (await checkpoints(native)).filter((c) => c.owner === by).map((c) => String(c.checkpoint_key).split(":")[1]);
        await append("ordering", created({ orderId: "ord_b1" }));
        note("b-incumbent", String((await ts(native, control)).processed));
        note("b-incumbent-owns", (await owned("webhook-incumbent")).join());
        await append("fulfillment", delivered({ orderId: "ord_b2" }));
        note("b-native", await probe());
        note("b-native-owns", (await owned("webhook-native")).join());
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // Another worker's lease keeps a pass away, and of two workers at once one applies.
        await append("payments", refunded({ refundId: "ref_pair" }));
        await leased(control, "webhook-other", async () => {
          note("x", await probe());
        });
        const pair = await Promise.all([probe(), probe({ second: true })]);
        expect(pair.filter((receipt) => / 3\d+:1:0$/u.test(receipt))).toHaveLength(1);
        expect(pair.filter((receipt) => /^contended$| 3\d+:0:0$/u.test(receipt))).toHaveLength(1);
        await ts();
        await parity();
        console.info("x: one worker at a time");

        const until = async (what: string, state: () => Promise<boolean>) => {
          for (let waited = 0; !(await state()); waited++) {
            if (waited > 1500) throw new Error(what);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const sessions = (state: string) =>
          all(pools.admin, `SELECT 1 FROM pg_stat_activity WHERE usename='webhook_target_writer' AND ${state}`);
        // A pass that dies once it has queued a fact's first delivery, before it
        // could record the fact, leaves none. The next one waits until the lease
        // of the dead pass runs out, then queues each delivery once.
        const fact = await append("ordering", created({ orderId: "ord_killed" }));
        const kept = await unapplied();
        const held = await native.connect();
        try {
          await held.query("BEGIN");
          await held.query(
            `INSERT INTO identity_agent_webhook_deliveries (delivery_id,idempotency_key,client_id,account_id,callback_url,source_event_id,event_type,
                order_id,order_status,payload_json,status,next_attempt_at,created_at,updated_at)
              VALUES ($1,$1,'agent_b','acc_b','','','','','','{}','pending',now(),now(),now())`,
            [`agent_b:${fact.eventId}:ord_killed`],
          );
          const killed = new AbortController();
          const pass = probe({}, killed.signal);
          await until(
            "the native pass never waited",
            async () => (await sessions("wait_event_type='Lock'")).length > 0,
          );
          killed.abort();
          note("k-killed", await pass);
        } finally {
          await held.query("ROLLBACK");
          held.release();
        }
        await until("the killed pass kept its session", async () => (await sessions("true")).length === 0);
        expect(await unapplied()).toEqual(kept);
        note("k-leased", await probe({ second: true }));
        await control.query(
          "UPDATE platform_control_leases SET expires_at=now()-interval '1 second' WHERE lease_name=$1",
          [leaseName],
        );
        await run("k");
        expect((await queued(native)).slice(-2)).toEqual(both("ord_killed", "created"));
        console.info("k: a pass that dies leaves nothing behind");

        // The ledger write after the deliveries fails: they roll back with it.
        await append("fulfillment", dispatched({ orderId: "ord_ledger" }));
        const unrecorded = await unapplied();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await unapplied()).toEqual(unrecorded);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        await run("j");
        expect((await queued(native)).slice(-2)).toEqual(both("ord_ledger", "shipped"));
        console.info("j: a delivery commits only with its fact's ledger row");

        // A lost recovery marker on one member replays all three subscriptions
        // over the kept rows. A delivery that was sent, one that failed and one
        // that is being sent stay as they are; one that is gone is queued again.
        const [sent, failed, claimed, gone] = made.map((delivery) => delivery.delivery_id);
        for (const db of [native, inc]) {
          await db.query(
            `UPDATE identity_agent_webhook_deliveries SET status='sent',attempt_count=1,last_response_status=200,delivered_at='2026-12-09T00:00:00Z',
                updated_at='2026-12-09T00:00:00Z' WHERE delivery_id=$1`,
            [sent],
          );
          await db.query(
            "UPDATE identity_agent_webhook_deliveries SET status='failed',attempt_count=8,last_error='callback responded 500',last_response_status=500 WHERE delivery_id=$1",
            [failed],
          );
          await db.query(
            "UPDATE identity_agent_webhook_deliveries SET status='sending',attempt_count=2,claim_owner_id='dispatcher',claimed_until='2026-12-09T00:00:00Z' WHERE delivery_id=$1",
            [claimed],
          );
        }
        const standing = await deliveries(native);
        const remove = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM identity_agent_webhook_deliveries WHERE delivery_id=$1", [gone]);
          expect(await deliveries(native)).toHaveLength(standing.length - 1);
        };
        await remove();
        await lost(keys[1]!);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await deliveries(native)).toEqual(standing);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        // An operator's rebuild replays even a current group over its rows.
        await remove();
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "webhook-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, reads), ctx));
        await parity();
        expect(await deliveries(native)).toEqual(standing);
        note("g-after", await probe());
        console.info("f, g: a replay and an operator's rebuild keep every delivery");

        // Values the native runner does not evaluate stall their member without
        // writing, and the incumbent applies each on handback.
        const stalled: (readonly [source: Source, event: string, member: string])[] = [];
        for (const [member, source, stalling, tells] of unread) {
          const state = async () => ({ deliveries: await deliveries(native), quarantine: await quarantine(native) });
          const unmoved = await state();
          const { eventId, globalPosition } = await append(source, stalling);
          const position = Number(globalPosition);
          stalled.push([source, eventId, member]);
          note("s-" + member, await probe());
          const key = keys[members.indexOf(source)];
          expect((await checkpoints(native)).find((c) => c.checkpoint_key === key)?.pos).toBe(String(position - 1));
          expect((await ledger(native)).filter((l) => l.status === "transient")).toMatchObject([
            { projection_key: key, global_position: String(position) },
          ]);
          expect(await state()).toEqual(unmoved);
          note("s-" + member + "-incumbent", String((await ts(native, control)).processed));
          expect((await deliveries(native)).length - unmoved.deliveries.length, member).toBe(tells);
          expect((await probe()).startsWith("applied ")).toBe(true);
          await ts();
          await parity();
        }
        // A payload that is no object stalls either side until its source is mended.
        const spoiled = await append("payments", refunded({ refundId: "ref_spoiled" }));
        const each = (payload: string) =>
          sources.payments.query(`UPDATE event_store_events SET payload=${payload} WHERE event_id=$1`, [
            spoiled.eventId,
          ]);
        await each("to_jsonb(payload::text)");
        note("s-data", await probe());
        note(
          "s-data-incumbent",
          await ts().then(
            () => "applied",
            () => "stalled",
          ),
        );
        await each("(payload#>>'{}')::jsonb");
        await run("s-data-mended");
        console.info("s: what the native runner does not evaluate stalls it and hands back");

        // Orders that are no list make the handler throw, which quarantines the
        // refund's stream, with the refund behind it, while others keep moving.
        const stream = (refund: string) => "payments.refund-" + refund;
        await append("payments", refunded({ orderIds: "ord_1" }, stream("text")));
        await append("payments", refunded({ refundId: "ref_behind" }, stream("text")));
        await append("payments", refunded({ orderIds: { 0: "ord_1" } }, stream("object")));
        await append("payments", refunded({ orderIds: false }, stream("flag")));
        await append("payments", refunded({ refundId: "ref_other" }, stream("other")));
        await run("d");
        note(
          "d-blocked",
          (await quarantine(native)).blocked
            .map((b) => `${String(b.stream_id).slice(stream("").length)}:${String(b.deferred_event_count)}`)
            .join(),
        );
        const retry = async (tag: string, streamId: string) => {
          note(tag, await probe({ retry: streamId, checkpoint: keys[2]! }));
          const { state } = await leased(otherControl, "webhook-incumbent", (ctx) =>
            incumbent(inc, reads)
              .subscriptionRunners.find((r) => r.checkpointKey === keys[2])!
              .retryBlockedStream(streamId, ctx),
          );
          note(tag + "-incumbent", String(state));
        };
        await retry("r-text", stream("text"));
        // The orders are corrected: a retry tells of the refund and of the one behind it.
        await sources.payments.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{orderIds}','["ord_1"]') WHERE stream_id=$1 AND stream_version=1`,
          [stream("text")],
        );
        const waited = await last(native);
        await retry("r-corrected", stream("text"));
        expect(await queued(native, waited)).toEqual([...both("ord_1", "refunded"), ...both("ord_1", "refunded")]);
        note("r-foreign", await probe({ retry: stream("flag"), checkpoint: "other:payments:v1" }));
        await parity();
        console.info("d, r: throws quarantine the same streams; a retry queues what waited");

        // A lost marker with blocked streams in the history. The native replay
        // stops at the first value it does not evaluate until those are texts.
        // Then neither side completes its rebuild.
        await lost(keys[0]!);
        note("h-stalled", await recoverUntilSettled(probe));
        for (const [source, event, member] of stalled)
          await sources[source].query(
            "UPDATE event_store_events SET payload=jsonb_set(payload,ARRAY[$2::text],to_jsonb(payload->>$2::text)) WHERE event_id=$1",
            [event, member],
          );
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        note("h-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("h: a replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, in the group's order.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0",
        "q=applied 1001:1:0 0:0:0 0:0:0",
        "u=page refused",
        "u-incumbent=waiting",
        "u-available=applied 1002:1:0 0:0:0 0:0:0",
        "v=page refused",
        "v-incumbent=waiting",
        "v-available=applied 1002:0:0 2001:1:0 0:0:0",
        "w=applied 1002:0:0 2002:1:0 0:0:0",
        "a=applied 1025:23:0 2020:18:0 3007:7:0",
        "b-incumbent=1",
        "b-incumbent-owns=ordering",
        "b-native=applied 1026:0:0 2021:1:0 3007:0:0",
        "b-native-owns=fulfillment,payments",
        "x=contended",
        "k-killed=killed",
        "k-leased=contended",
        "k=applied 1027:1:0 2021:0:0 3008:0:0",
        "j-refused=page refused",
        "j=applied 1027:0:0 2022:1:0 3008:0:0",
        "f-steps=reset,completed 1027:27:0 2022:22:0 3008:8:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "g-steps=reset,completed 1027:27:0 2022:22:0 3008:8:0",
        "g-after=applied 1027:0:0 2022:0:0 3008:0:0",
        "s-orderId=page refused",
        "s-orderId-incumbent=1",
        "s-buyerAccountId=page refused",
        "s-buyerAccountId-incumbent=1",
        "s-totalAmount=page refused",
        "s-totalAmount-incumbent=1",
        "s-trackingIdentifier=page refused",
        "s-trackingIdentifier-incumbent=1",
        "s-amount=page refused",
        "s-amount-incumbent=1",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-data-mended=applied 1030:0:0 2023:0:0 3010:1:0",
        "d=applied 1030:0:0 2023:0:0 3015:5:3",
        "d-blocked=flag:0,object:0,text:1",
        "r-text=still blocked",
        "r-text-incumbent=still-blocked",
        "r-corrected=resolved",
        "r-corrected-incumbent=resolved",
        "r-foreign=retry refused",
        "h-stalled=reset,recovery database error",
        "h-steps=recovery stalled",
        `h-incumbent=Projection group 'auth.${projection}' cannot complete rebuild with blocked streams.`,
        'h-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

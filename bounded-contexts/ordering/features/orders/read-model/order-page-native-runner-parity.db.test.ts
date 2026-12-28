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
import { module as orderingModule } from "../../../index";

const name = "ordering_order_page_runner_parity";
const groups = {
  orders: {
    projectionName: "ordering-order-projection",
    source: "ordering",
    eventTypes: [
      "ordering.order.cancelled",
      "ordering.order.created",
      "ordering.order.pending-payment-recorded",
      "ordering.order.ready-for-fulfillment-recorded",
      "ordering.order.reservation-confirmed",
      "ordering.order.reservation-released",
    ],
  },
  shipments: {
    projectionName: "ordering-fulfillment-cancellation-inputs",
    source: "fulfillment",
    eventTypes: [
      "fulfillment.shipment.created",
      "fulfillment.shipment.packing-started",
      "fulfillment.shipment.package-prepared",
      "fulfillment.shipment.label-attached",
      "fulfillment.shipment.dispatched",
      "fulfillment.shipment.cancelled",
    ],
  },
} as const;
type Group = keyof typeof groups;
const GROUPS = ["orders", "shipments"] as const;
const keyOf = (group: Group) => `${groups[group].projectionName}:${groups[group].source}:v1`;
const leaseOf = (group: Group) => "projection-group:ordering." + groups[group].projectionName;
const channel = "platform_event_store_commits";
const schemas = [
  "ordering_order_page_events",
  "ordering_order_page_native",
  "ordering_order_page_control",
  "ordering_order_page_incumbent",
  "incumbent_control",
] as const;
// The order group reads the store it appends to, as it is deployed.
const roleSchemas = {
  ordering_order_page_order_reader: "ordering_order_page_native",
  ordering_order_page_shipment_reader: "ordering_order_page_events",
  ordering_order_page_target_writer: "ordering_order_page_native",
  ordering_order_page_lease_writer: "ordering_order_page_control",
} as const;
type Role = keyof typeof roleSchemas;
const roles = Object.keys(roleSchemas) as Role[];
const pageTables = {
  ordering_order_pages: "order_id",
  ordering_order_line_pages: "order_id,line_index",
  ordering_order_hold_pages: "hold_id",
  ordering_fulfillment_cancellation_inputs: "order_id",
  ordering_seller_open_order_claims: "order_id",
} as const;

function configuration() {
  const url = process.env.ORDERING_ORDER_PAGE_RUNNER_URL,
    marker = process.env.ORDERING_ORDER_PAGE_RUNNER_MARKER,
    binary = process.env.ORDERING_ORDER_PAGE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_ORDER_PAGE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_order_page_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_order_page_runner_parity$/u.test(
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
    throw new Error("invalid ordering order page runner fixture");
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
  const passwords = Object.fromEntries(roles.map((role) => [role, randomBytes(32).toString("hex")])) as Record<
    Role,
    string
  >;
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "ordering-order-page-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const role of roles) {
      const schema = roleSchemas[role];
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[role]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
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
  // Ordering's full schema, its event store among it: the seller's signal is
  // read and appended there. The display reference's index is a migration's.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(orderingModule));
    await target.query(
      "CREATE UNIQUE INDEX ordering_order_pages_display_reference_key ON ordering_order_pages (display_reference) WHERE display_reference <> ''",
    );
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ordering_order_page_shipment_reader",
  );
  await native.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ordering_order_page_order_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The claims are only ever released here, never made.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ordering_order_pages,ordering_fulfillment_cancellation_inputs TO ordering_order_page_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON ordering_order_line_pages,ordering_order_hold_pages TO ordering_order_page_target_writer;
        GRANT SELECT,UPDATE ON ordering_seller_open_order_claims TO ordering_order_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON ordering_seller_order_capacity_inputs TO ordering_order_page_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO ordering_order_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ordering_order_page_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ordering_order_page_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO ordering_order_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO ordering_order_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO ordering_order_page_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ordering_order_page_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds both subscriptions from Ordering's module, each with the
// seller's capacity signal. Fulfillment's facts come from a schema of their own;
// the order group reads its target's own store.
function incumbent(name: Group, target: PgTransactionalPool, fulfillment: PgTransactionalPool) {
  const { projectionName, eventTypes, source } = groups[name];
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const sets =
    name === "orders"
      ? orderingModule.projectionHandlerSets!(services).filter((s) => s.projectionName === projectionName)
      : [];
  const subscriptions = orderingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  if (name === "orders") {
    const set = sets[0]!;
    expect([sets.length, subscriptions.length]).toEqual([1, 0]);
    expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
    expect(set.inlineApply).not.toBe(true);
    expect(set.streamPrefixes).toBeUndefined();
    subscriptions.push({
      subscriptionName: "ordering." + projectionName,
      handlerKind: "projection",
      sourceContextName: "ordering",
      projectionName,
      subscriptionVersion: 1,
      handlers: set.handlers,
      inlineApply: false,
      eventTypes,
      streamPrefixes: ["ordering."],
      errorPolicy: set.errorPolicy,
      batchSize: set.batchSize,
      checkpointBatchSize: set.checkpointBatchSize,
      order: 2,
    });
    expect(localProjectionCheckpointKey("ordering", projectionName)).toBe(keyOf(name));
  }
  expect(subscriptions).toHaveLength(1);
  const subscription = subscriptions[0]!;
  expect(subscription).toMatchObject({ sourceContextName: source, subscriptionVersion: 1, eventTypes });
  const runner = createSubscriptionRunner("ordering", target, name === "orders" ? target : fulfillment, subscription);
  expect(runner).toMatchObject({
    checkpointKey: keyOf(name),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  const built = orderingModule.buildProjectionGroups().filter((g) => g.projectionName === projectionName);
  expect(built).toHaveLength(1);
  expect(built[0]!.reset).toBeUndefined();
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: sets,
        module: {
          ...orderingModule,
          eventSubscriptions: orderingModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          buildProjectionGroups: () => built,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  group: Group,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: leaseOf(group), ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the ordering order page lease");
  return result.result;
}
async function token(db: PgQueryable, group: Group) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseOf(group)],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, group: Group) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=1`,
    [keyOf(group), groups[group].projectionName, groups[group].source],
  );
  return rows[0];
}
// Every column of the pages and of the claims the command side made, as text.
async function pages(db: PgQueryable) {
  const all: Record<string, string[]> = {};
  for (const [table, order] of Object.entries(pageTables))
    all[table] = (await db.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t ORDER BY ${order}`)).rows.map(
      ({ row }) => row,
    );
  // A capacity row the handler seeds is stamped with the database's clock.
  all.capacity = (
    await db.query<{ row: string }>(
      `SELECT concat_ws(' ',seller_account_id,max_open_orders,CASE WHEN max_open_orders IS NOT NULL THEN updated_at END) AS row
        FROM ordering_seller_order_capacity_inputs ORDER BY seller_account_id`,
    )
  ).rows.map(({ row }) => row);
  return all;
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT global_position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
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
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=ANY($1) ORDER BY projection_key,stream_id",
        [GROUPS.map(keyOf)],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=ANY($1) ORDER BY projection_key,global_position",
        [GROUPS.map(keyOf)],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable, group: Group) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [groups[group].projectionName],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };
type Probe = (group: Group, input?: ProbeInput) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: Record<Role, string>,
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "ordering-order-page-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const login = (role: Role) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[role];
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      };
      const target = login("ordering_order_page_target_writer");
      const control = login("ordering_order_page_lease_writer");
      const probe: Probe = async (group, input = {}) => {
        const source = login(
          group === "orders" ? "ordering_order_page_order_reader" : "ordering_order_page_shipment_reader",
        );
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
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, group, ...input }));
        if (!(await done)) throw new Error("ordering order page runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe("orders")).toBe("pass refused");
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
  "projects Ordering's order pages and shipment cancellation inputs natively with the incumbent's pages, claims, capacity signals, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing ordering order page fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;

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

      const targets = [native, inc] as const;
      const fulfillment = createPostgresEventStore({ pool: source });
      const ordering = createPostgresEventStore({ pool: native });
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_order_page_fixture",
          audit: { performedByUserId: "usr_buyer", forAccountId: "acc_buyer" },
          ...extra,
        }) as EventStoreContext;
      const order = (id: string) => "ordering.order-" + id;
      const shipment = (id: string) => "fulfillment.shipment-" + id;
      const signals = (seller: string) => "ordering.seller-capacity-" + seller;
      type Fact = [string, Record<string, unknown>];
      const eventsOf = (prefix: string, facts: Fact[]) =>
        facts.map(([type, payload]) => ({ eventType: prefix + type, payload: payload as JsonObject }));
      // Ordering's own facts are appended to the native target's store, and the
      // same rows copied to the incumbent's, so both allocate the same positions
      // to the signals they append next.
      const own = async (streamId: string, events: ReturnType<typeof eventsOf>, extra?: object) => {
        await ordering.appendToStream({ streamId, expectedVersion: "any", context: context(extra), events });
        await pools.admin.query(
          `INSERT INTO ordering_order_page_incumbent.event_store_streams SELECT * FROM ordering_order_page_native.event_store_streams WHERE stream_id=$1
            ON CONFLICT (stream_id) DO UPDATE SET current_version=EXCLUDED.current_version,updated_at=EXCLUDED.updated_at`,
          [streamId],
        );
        await pools.admin.query(
          `INSERT INTO ordering_order_page_incumbent.event_store_events SELECT * FROM ordering_order_page_native.event_store_events e WHERE stream_id=$1
            AND NOT EXISTS (SELECT FROM ordering_order_page_incumbent.event_store_events o WHERE o.stream_id=e.stream_id AND o.stream_version=e.stream_version)`,
          [streamId],
        );
        await pools.admin.query(
          "SELECT setval('ordering_order_page_incumbent.event_store_events_global_position_seq',(SELECT last_value FROM ordering_order_page_native.event_store_events_global_position_seq))",
        );
      };
      const placed = (id: string, facts: Fact[], extra?: object) =>
        own(order(id), eventsOf("ordering.order.", facts), extra);
      const signalled = (seller: string, type: string) =>
        own(signals(seller), eventsOf("ordering.seller-capacity.", [[type, { accountId: seller }]]));
      const shipped = (id: string, facts: Fact[], extra?: object) =>
        fulfillment.appendToStream({
          streamId: shipment(id),
          expectedVersion: "any",
          context: context(extra),
          events: eventsOf("fulfillment.shipment.", facts),
        });
      // What Marketplace's setting and the checkout command leave behind.
      const capped = async (seller: string, cap: number) => {
        for (const db of targets)
          await db.query("INSERT INTO ordering_seller_order_capacity_inputs VALUES ($1,$2,'2026-12-01T00:00:00Z')", [
            seller,
            cap,
          ]);
      };
      const claimed = async (seller: string, ...ids: string[]) => {
        for (const db of targets)
          for (const id of ids)
            await db.query(
              "INSERT INTO ordering_seller_open_order_claims VALUES ($1,$2,'claimed','2026-12-01T00:00:00Z',NULL)",
              [id, seller],
            );
      };
      const line = (id: string, data: object = {}) => ({
        lineId: id,
        listingId: "lst_1",
        inventoryItemId: "itm_1",
        catalogItemId: "cat_1",
        productId: "cat_1::finish:foil",
        itemTitle: "Card \u00e9\u2028",
        itemSubtitle: null,
        productSummary: "Foil",
        cardVariant: "Reverse Foil",
        unitPriceAmount: "4.50",
        quantity: 2,
        lineTotalAmount: "9.00",
        marketplaceSalesFeeUnitAmount: "0.45",
        marketplaceSalesFeeTotalAmount: "0.90",
        sellerNetUnitAmount: "4.05",
        sellerNetTotalAmount: "8.10",
        ...data,
      });
      // Only what every created order has: each fallback applies.
      const created = (id: string, data: object = {}): Fact => [
        "created",
        {
          orderId: id,
          sourceType: "checkout-session",
          sourceReferenceId: null,
          buyerAccountId: "acc_buyer",
          sellerAccountId: "acc_seller",
          shippingOption: "standard",
          itemSubtotalAmount: "9.00",
          shippingBaseAmount: "5.00",
          shippingDiscountAmount: "0.00",
          shippingChargeAmount: "5.00",
          totalAmount: "14.70",
          salesTaxAmount: "0.70",
          taxSnapshot: {
            taxableAmount: "9.00",
            salesTaxAmount: "0.70",
            jurisdictionCountry: "US",
            jurisdictionState: null,
            rateBps: 775,
            providerName: "local-stub",
            providerQuoteReference: null,
            quotedAt: "2026-12-01T00:00:00.123Z",
          },
          commercialTermsSnapshot: {
            marketplaceSalesFeeAmount: "0.90",
            sellerNetAmount: "8.10",
            termsScheduleId: null,
            termsAgreementId: null,
            termsResolvedAt: "2026-12-01T00:00:00Z",
          },
          shippingDestinationSnapshot: { name: "A Buyer", b: 1, a: [1, null] },
          shippingOriginSnapshot: null,
          lines: [line("l1")],
          reservationRequests: [],
          ...data,
        },
      ];
      const held = (id: string, hold: string, quantity = 1): Fact => [
        "reservation-confirmed",
        {
          orderId: id,
          reservationRequestId: "r1",
          inventoryItemId: "itm_1",
          sellerAccountId: "acc_seller",
          quantity,
          holdId: hold,
        },
      ];
      const cancelled = (id: string, cancelledAt = "2026-12-03T00:00:00Z"): Fact => [
        "cancelled",
        { orderId: id, cancelledAt, reason: "buyer-cancel" },
      ];
      const dispatched = (id: string): Fact => ["dispatched", { shipmentId: id, dispatchedAt: "2026-12-04T00:00:00Z" }];
      const opened = (id: string, orderId: string | null = "ord_" + id): Fact => [
        "created",
        { shipmentId: id, orderId, createdAt: "2026-12-02T00:00:00Z" },
      ];

      const ts = (group: Group, db = inc, c = otherControl) =>
        leased(c, group, "ordering-order-page-incumbent", (ctx) =>
          incumbent(group, db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const group of GROUPS)
        for (const [db, c] of [
          [inc, otherControl],
          [native, control],
        ] as const)
          await leased(c, group, "ordering-order-page-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(group, db, source).group, ctx),
          );
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        const applied = await ledger(native);
        expect(applied).toEqual(await ledger(inc));
        // A projection's row records no positions, whatever it appended.
        for (const row of applied) expect(row).toMatchObject({ output_global_positions: null });
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
        for (const group of GROUPS)
          expect((await checkpoint(native, group))?.pos).toEqual((await checkpoint(inc, group))?.pos);
      }
      // The signals so far, in order.
      const signalsSoFar = async () =>
        (await events(native))
          .filter((event) => event.event_type.startsWith("ordering.seller-capacity."))
          .map((event) => [
            event.stream_id.slice("ordering.seller-capacity-".length),
            event.event_type.slice("ordering.seller-capacity.".length),
          ]);
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: Probe, group: Group, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe(group, { step: "recover" }));
        return steps.join(",");
      };
      const loseMarkers = async (group: Group) => {
        for (const db of targets)
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf(group)]);
      };
      const synced = async (group: Group) => {
        let settled = "completed";
        await leased(otherControl, group, "ordering-order-page-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(group, inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const retryIncumbent = async (group: Group, stream: string) =>
        String(
          (
            await leased(otherControl, group, "ordering-order-page-incumbent", (ctx) =>
              incumbent(group, inc, source).runner.retryBlockedStream(stream, ctx),
            )
          ).state,
        );
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", `${await probe("orders")},${await probe("shipments")}`);
        for (const group of GROUPS) await ts(group);

        // A full payload with values JavaScript renders its own way; one whose
        // every optional member falls back; one created again over its lines and
        // holds; and one whose empty and zero members stand. A rejected
        // reservation passes by, and a fact for an order with no page changes none.
        const a = "ord_01JFXYZ8ABCDEFGHJKMNPQRSTV";
        await placed(a, [
          created(a, {
            sourceReferenceId: "chk_1",
            shippingAllowanceAmount: "0.25",
            shippingOverageAmount: "4.75",
            protectionAmount: "1.10",
            protectionAllowanceAmount: "0.60",
            protectionOverageAmount: "0.50",
            shippingPlanSnapshot: { packages: [{ weight: 1e21, tiny: 1e-7 }] },
            commercialTermsSnapshot: {
              marketplaceSalesFeeAmount: "0.90",
              sellerNetAmount: "8.10",
              sellerItemNetAmount: "8.05",
              sellerPayoutAmount: "7.95",
              shippingAllowancePercentageBps: 0,
              termsScheduleId: "sch_1",
              termsAgreementId: "agr_1",
              termsResolvedAt: "2026-12-01T05:00:00+02:00",
            },
            lines: [
              line("l1", {
                selectedOptions: [{ optionId: "foil", dimensionId: "finish" }],
                marketplaceSalesFeePercentageBps: 1000,
                marketplaceSalesFeeFixedAmount: "0.30",
                marketplaceSalesFeeCapAmount: "50.00",
                listingEvidenceSnapshot: { photos: ["\u2028"], capturedAt: null },
              }),
              line("l2", { itemSubtitle: "Second", quantity: 1, unitPriceAmount: 4.5 }),
            ],
          }),
          held(a, "hld_1", 2),
          ["reservation-rejected", { orderId: a, reservationRequestId: "r2", reason: "none left" }],
          held(a, "hld_2"),
          [
            "pending-payment-recorded",
            {
              orderId: a,
              pendingPaymentAt: "2026-12-01T01:00:00Z",
              paymentDeadlineAt: "2026-12-02T01:00:00Z",
              paymentDeadlinePolicy: "24h",
            },
          ],
          ["ready-for-fulfillment-recorded", { orderId: a, readyForFulfillmentAt: "2026-12-01T02:00:00Z" }],
          ["reservation-released", { orderId: a, holdId: "hld_2", releasedAt: "2026-12-01T03:00:00Z" }],
        ]);
        await placed("ord_seed_b", [created("ord_seed_b", { lines: [line("l1", { selectedOptions: { "0": 1 } })] })]);
        await placed("ord_seed_c", [
          created("ord_seed_c", { lines: [line("l1"), line("l2")] }),
          held("ord_seed_c", "hld_3"),
          created("ord_seed_c", { buyerAccountId: "acc_other", lines: [line("l3")] }),
          held("ord_seed_c", "hld_4"),
        ]);
        await placed("ord_seed_d", [
          created("ord_seed_d", {
            shippingAllowanceAmount: 0,
            protectionAmount: null,
            commercialTermsSnapshot: {
              marketplaceSalesFeeAmount: "0.90",
              sellerNetAmount: "8.10",
              protectionAmount: "0.40",
              sellerPayoutAmount: null,
              termsResolvedAt: "2026-12-01T00:00:00Z",
            },
            lines: [],
          }),
          ["ready-for-fulfillment-recorded", { orderId: "ord_none", readyForFulfillmentAt: "2026-12-01T02:00:00Z" }],
        ]);
        await drainWakes();
        note("a", await probe("orders"));
        expect(await drainWakes()).toEqual([]);
        await ts("orders");
        await parity();
        note("a-pages", JSON.stringify(Object.values(await pages(native)).map((rows) => rows.length)));
        console.info("a: order pages, lines and holds with each fallback");

        // A cancellation releases its order's claim and reconciles the seller:
        // one leaves capacity, one is only now found at it and then leaves it,
        // one has no cap, one order has no claim, one claim was already
        // released, and one order has a claim but no page.
        await capped("acc_capped", 2);
        await capped("acc_full", 1);
        await claimed("acc_capped", "ord_e1", "ord_e2");
        await signalled("acc_capped", "reached");
        await claimed("acc_full", "ord_f1", "ord_f2");
        await claimed("acc_uncapped", "ord_g1");
        await placed("ord_e1", [created("ord_e1"), cancelled("ord_e1")]);
        const traced = "4bf92f3577b34da6a3ce929d0e0e4736";
        await placed("ord_f1", [cancelled("ord_f1")], {
          trace: {
            traceId: traced,
            spanId: "00f067aa0ba902b7",
            parentSpanId: "b7ad6b7169203331",
            traceState: "vendor=1",
          },
        });
        await placed("ord_f2", [created("ord_f2"), cancelled("ord_f2"), cancelled("ord_f2", "2026-12-05T00:00:00Z")]);
        await placed("ord_g1", [created("ord_g1"), cancelled("ord_g1")]);
        await placed("ord_seed_b", [cancelled("ord_seed_b")]);
        await drainWakes();
        note("b", await probe("orders"));
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts("orders");
        await parity();
        expect(await signalsSoFar()).toEqual([
          ["acc_capped", "reached"],
          ["acc_capped", "cleared"],
          ["acc_full", "reached"],
          ["acc_full", "cleared"],
        ]);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toMatchObject([
          { stream_id: order("ord_f1"), trace_id: traced },
          { stream_id: signals("acc_full"), trace_id: traced },
        ]);
        console.info("b: cancellations end Open Orders and signal each crossing once");

        // The other group: a shipment's life, one created again, one cancelled,
        // facts for no page, and dispatches with a claim, without one and
        // without a page. A dispatch clears the seller as a cancellation does.
        await capped("acc_ships", 1);
        await claimed("acc_ships", "ord_s1");
        await signalled("acc_ships", "reached");
        await shipped("s1", [
          opened("s1"),
          ["packing-started", { shipmentId: "s1", startedAt: "2026-12-02T01:00:00Z" }],
          ["package-prepared", { shipmentId: "s1", preparedAt: "2026-12-02T02:00:00Z" }],
          ["label-attached", { shipmentId: "s1", attachedAt: "2026-12-02T03:00:00Z" }],
          dispatched("s1"),
          ["delivered", { shipmentId: "s1" }],
        ]);
        await shipped("s2", [
          opened("s2"),
          ["packing-started", { shipmentId: "s2", startedAt: "2026-12-02T01:00:00Z" }],
          opened("s2"),
          ["cancelled", { shipmentId: "s2", cancelledAt: "2026-12-02T04:00:00Z" }],
        ]);
        await shipped("s3", [opened("s3"), dispatched("s3")]);
        await shipped("s4", [
          dispatched("s4"),
          ["label-attached", { shipmentId: "s4", attachedAt: "2026-12-02T03:00:00Z" }],
        ]);
        note("s", await probe("shipments"));
        await ts("shipments");
        note("s-orders", await probe("orders"));
        await ts("orders");
        await parity();
        expect((await signalsSoFar()).slice(4)).toEqual([
          ["acc_ships", "reached"],
          ["acc_ships", "cleared"],
        ]);
        console.info("s: shipments, and a dispatch that ends an Open Order");

        // Hand each leased checkpoint to the incumbent on the native target and
        // back; each side signals the crossing that follows the other's.
        await claimed("acc_capped", "ord_h1", "ord_h2", "ord_h3");
        await claimed("acc_ships", "ord_s5", "ord_s6");
        for (const [group, first, next] of [
          [
            "orders",
            () => placed("ord_h1", [cancelled("ord_h1")]),
            () => placed("ord_h2", [cancelled("ord_h2"), cancelled("ord_h2")]),
          ],
          [
            "shipments",
            () => shipped("s5", [opened("s5"), dispatched("s5")]),
            () => shipped("s6", [opened("s6"), dispatched("s6")]),
          ],
        ] as const) {
          await first();
          const before = await token(control, group);
          note(`h-${group}-incumbent`, String((await ts(group, native, control)).processed));
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(before!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "ordering-order-page-incumbent" });
          await ts(group);
          await next();
          const handedBack = await token(control, group);
          note(`h-${group}-native`, await probe(group));
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(handedBack!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "ordering-order-page-native" });
          await ts(group);
        }
        note("h-orders-after", await probe("orders"));
        await ts("orders");
        await parity();
        note("h-signals", JSON.stringify((await signalsSoFar()).slice(6)));
        console.info("h: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Ordering as a wake context notifies as the incumbent does.
        await claimed("acc_full", "ord_w1", "ord_w2");
        await placed("ord_w1", [cancelled("ord_w1")]);
        await placed("ord_w2", [cancelled("ord_w2")], { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await drainWakes();
        note("w", await probe("orders", { wakes: true }));
        const nativeWakes = await drainWakes();
        await ts("orders");
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toMatchObject([
          { correlationId: "event", emitted: "string", payload: { eventTypes: ["ordering.seller-capacity.reached"] } },
          { correlationId: "0af7651916cd43dd8448eb211c80319c", payload: { sourceContextName: "ordering" } },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every fact over the kept rows. Each
        // claim is already released, so neither side signals again. An
        // operator's rebuild does the same to a current group.
        const kept = await events(native);
        for (const group of GROUPS) {
          await loseMarkers(group);
          note(`f-${group}`, await recoverUntilSettled(probe, group));
          note(`f-${group}-incumbent`, await synced(group));
          await parity();
          expect(await generation(native, group)).toEqual(await generation(inc, group));
          note(`f-${group}-generation`, JSON.stringify(await generation(native, group)));
          note(`f-${group}-current`, await probe(group, { step: "recover" }));
          note(`f-${group}-after`, await probe(group));
          note(`g-${group}`, await recoverUntilSettled(probe, group, await probe(group, { step: "rebuild" })));
          note(`g-${group}-after`, await probe(group));
          await parity();
        }
        expect(await events(native)).toEqual(kept);
        console.info("f, g: replay and an operator's rebuild signal nothing again");

        // The seller's stream moves between the read and the append. The page
        // rolls back and quarantines nothing, and the same pass applies the
        // cancellation again: it reads the moved stream and signals at its new
        // version.
        await claimed("acc_race", "ord_i1");
        await capped("acc_race", 1);
        await signalled("acc_race", "reached");
        await placed("ord_i1", [created("ord_i1"), cancelled("ord_i1")]);
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_other','ordering','ordering.seller-capacity','ordering.seller-capacity.reached','{"accountId":"acc_race"}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [signals("acc_race")],
          );
        const holder = await native.connect();
        let raced: Promise<string>;
        try {
          await holder.query("BEGIN");
          await move(holder);
          raced = probe("orders");
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename='ordering_order_page_target_writer' AND wait_event_type='Lock'",
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the seller's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await holder.query("COMMIT");
        } catch (error) {
          await holder.query("ROLLBACK");
          throw error;
        } finally {
          holder.release();
        }
        note("i-raced", await raced);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        note("i-again", await probe("orders"));
        await move(inc);
        // Its second pass settles past its own signal, as the native one did.
        await ts("orders");
        await ts("orders");
        await parity();
        expect((await signalsSoFar()).slice(-3)).toEqual([
          ["acc_race", "reached"],
          ["acc_race", "reached"],
          ["acc_race", "cleared"],
        ]);
        console.info("i: a stream that moved under the signal is read again");

        // The ledger write after the signal fails: the page, the claim, the
        // event, the head and the checkpoint all roll back with it.
        await claimed("acc_race", "ord_j1");
        await signalled("acc_race", "reached");
        await placed("ord_j1", [cancelled("ord_j1")]);
        const state = async () => ({
          pages: await pages(native),
          events: await events(native),
          heads: await heads(native),
          at: (await checkpoint(native, "orders"))?.pos,
        });
        const unapplied = await state();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe("orders"));
        expect(await state()).toEqual(unapplied);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        // The refused append spent positions, which the incumbent did not.
        await native.query(
          "SELECT setval('event_store_events_global_position_seq',(SELECT max(global_position) FROM event_store_events))",
        );
        note("j-again", await probe("orders"));
        await ts("orders");
        await parity();
        console.info("j: a signal commits only with its page, claim and ledger row");

        // What each side refuses, on its own stream: no tax snapshot (deferring
        // a later fact), no lines, no buyer, a display reference another order
        // holds, a line that fails after its page is written, a time that is not
        // one, a seller stream with an event the signal does not know, and a
        // blank seller. An order after them all still applies.
        const twin = "ord_01JFXYZ9ABCDEFGHJKMNPQRSTV";
        await placed("ord_q1", [created("ord_q1", { taxSnapshot: null }), held("ord_q1", "hld_q1")]);
        await placed("ord_q2", [created("ord_q2", { lines: null })]);
        await placed("ord_q3", [created("ord_q3", { buyerAccountId: null })]);
        await placed(twin, [created(twin), held(twin, "hld_twin")]);
        await placed("ord_q5", [created("ord_q5", { lines: [line("l1"), line("l2", { quantity: 0 })] })]);
        await placed("ord_q6", [cancelled("ord_q6", "soon")]);
        await claimed("acc_odd", "ord_q7", "ord_t2");
        await signalled("acc_odd", "paused");
        await placed("ord_q7", [created("ord_q7"), cancelled("ord_q7")]);
        await claimed(" ", "ord_q8");
        await placed("ord_q8", [cancelled("ord_q8")]);
        await placed("ord_last", [created("ord_last")]);
        note("d", await probe("orders"));
        await ts("orders");
        await parity();
        await shipped("t1", [opened("t1", null), dispatched("t1")]);
        await shipped("t2", [opened("t2"), dispatched("t2")]);
        await shipped("t3", [opened("t3")]);
        note("d-shipments", await probe("shipments"));
        await ts("shipments");
        await parity();
        const blocked = (await quarantineDetail(native)).blocked as {
          stream_id: string;
          deferred_event_count: number;
        }[];
        note(
          "d-blocked",
          JSON.stringify(blocked.map((b) => [b.stream_id.replace(/^.*?-/u, ""), b.deferred_event_count])),
        );
        note("d-retry", await probe("orders", { retry: order("ord_q1") }));
        note("d-retry-incumbent", await retryIncumbent("orders", order("ord_q1")));
        note("d-retry-none", await probe("orders", { retry: order("ord_none") }));
        await parity();
        // The order that held the reference goes, and the seller's odd event
        // becomes the one it should have been: retries settle the twin with its
        // deferred hold, the cancellation and the dispatch.
        for (const db of targets) {
          await db.query("DELETE FROM ordering_order_pages WHERE order_id=$1", [a]);
          await db.query(
            "UPDATE event_store_events SET event_type='ordering.seller-capacity.reached' WHERE stream_id=$1",
            [signals("acc_odd")],
          );
        }
        for (const [group, stream] of [
          ["orders", order(twin)],
          ["orders", order("ord_q7")],
          ["shipments", shipment("t2")],
        ] as const) {
          note("d-late", await probe(group, { retry: stream }));
          note("d-late-incumbent", await retryIncumbent(group, stream));
        }
        await parity();
        expect((await signalsSoFar()).at(-1)).toEqual(["acc_odd", "cleared"]);
        console.info("d: each refusal quarantines the same streams; a retry settles and signals");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild. The twin's page goes, so both replays meet the
        // same collision.
        for (const db of targets) await db.query("DELETE FROM ordering_order_pages WHERE order_id=$1", [twin]);
        for (const group of GROUPS) {
          await loseMarkers(group);
          note(`e-${group}`, await recoverUntilSettled(probe, group));
          note(`e-${group}-incumbent`, await synced(group));
          note(`e-${group}-generation`, JSON.stringify(await generation(native, group)));
          expect(await generation(native, group)).toEqual(await generation(inc, group));
          await parity();
        }
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0,applied 0 0",
        "a=applied 14 13",
        "a-pages=[4,4,3,0,0,0]",
        "b=applied 24 9",
        "s=applied 14 13",
        "s-orders=applied 29 0",
        "h-orders-incumbent=1",
        "h-orders-native=applied 33 2",
        "h-shipments-incumbent=2",
        "h-shipments-native=applied 18 2",
        "h-orders-after=applied 35 0",
        'h-signals=[["acc_capped","reached"],["acc_ships","reached"],["acc_ships","cleared"]]',
        "w=applied 37 2",
        "f-orders=reset,completed",
        "f-orders-incumbent=completed",
        'f-orders-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-orders-current=current",
        "f-orders-after=applied 39 0",
        "g-orders=reset,completed",
        "g-orders-after=applied 39 0",
        "f-shipments=reset,completed",
        "f-shipments-incumbent=completed",
        'f-shipments-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-shipments-current=current",
        "f-shipments-after=applied 18 0",
        "g-shipments=reset,completed",
        "g-shipments-after=applied 18 0",
        "i-raced=applied 43 2",
        "i-again=applied 44 0",
        "j-refused=page refused",
        "j-again=applied 46 1",
        "d=applied 60 12",
        "d-shipments=applied 23 5",
        'd-blocked=[["t1",1],["t2",0],["ord_01JFXYZ9ABCDEFGHJKMNPQRSTV",1],["ord_q1",1],["ord_q2",0],["ord_q3",0],["ord_q5",0],["ord_q6",0],["ord_q7",0],["ord_q8",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "e-orders=reset,recovery stalled",
        "e-orders-incumbent=Projection group 'ordering.ordering-order-projection' cannot complete rebuild with blocked streams.",
        'e-orders-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "e-shipments=reset,recovery stalled",
        "e-shipments-incumbent=Projection group 'ordering.ordering-fulfillment-cancellation-inputs' cannot complete rebuild with blocked streams.",
        'e-shipments-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

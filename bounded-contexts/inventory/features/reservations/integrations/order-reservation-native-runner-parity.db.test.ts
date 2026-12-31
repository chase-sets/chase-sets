import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as inventoryModule } from "../../../index";

const name = "inventory_order_reservation_runner_parity";
const eventTypes = ["ordering.order.created", "ordering.order.cancelled"] as const;
const shipmentTypes = [
  "fulfillment.shipment.created",
  "fulfillment.shipment.dispatched",
  "fulfillment.shipment.delivered",
  "fulfillment.shipment.returned",
] as const;
const group = <Types extends readonly string[]>(workflow: string, sourceContextName: string, types: Types) => ({
  projection: `inventory-${workflow}`,
  subscriptionName: `inventory.${workflow}`,
  key: `inventory-${workflow}:${sourceContextName}:v1`,
  leaseName: `projection-group:inventory.inventory-${workflow}`,
  sourceContextName,
  eventTypes: types as readonly string[],
});
type Group = ReturnType<typeof group>;
/** The runner's two groups. The second takes a shipped order's units out of stock. */
const reservations = group("order-reservation-workflow", "ordering", eventTypes);
const dispatches = group("order-dispatch-workflow", "fulfillment", shipmentTypes);
const channel = "platform_event_store_commits";
const roles = [
  "inventory_order_reservation_source_reader",
  "inventory_order_reservation_target_writer",
  "inventory_order_reservation_lease_writer",
  "inventory_order_reservation_terminal_writer",
] as const;
// Each side settles requests in a Marketplace of its own.
const schemas = [
  "inventory_order_reservation_events",
  "inventory_order_reservation_native",
  "inventory_order_reservation_control",
  "inventory_order_reservation_marketplace",
  "inventory_order_reservation_incumbent",
  "incumbent_control",
  "incumbent_marketplace",
] as const;

function configuration() {
  const url = process.env.INVENTORY_ORDER_RESERVATION_RUNNER_URL,
    marker = process.env.INVENTORY_ORDER_RESERVATION_RUNNER_MARKER,
    binary = process.env.INVENTORY_ORDER_RESERVATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_ORDER_RESERVATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/inventory_order_reservation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/inventory_order_reservation_runner_parity$/u.test(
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
    throw new Error("invalid inventory order reservation runner fixture");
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

// An Inventory transaction settles Marketplace requests while it is open, over
// the pool a context with its own database URL gets.
async function setup(raw: PgTransactionalPool, requests: PgTransactionalPool, marker: string, major: number) {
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
          [name, "inventory-order-reservation-runner-parity:" + marker, roles, major],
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
  const [source, native, control, marketplace, inc, otherControl, otherMarketplace] = schemas.map((schema) =>
    schemaPool(schema.endsWith("_marketplace") ? requests : raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [source, marketplace, otherMarketplace])
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Inventory's full schema, its event store among it: the commands read and
  // append to its item, hold, reservation and decision streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(inventoryModule));
  // Migrations, not those schemas, create the owner streams' tables and the store's identity.
  for (const db of [marketplace, otherMarketplace, native, inc])
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await db.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
  for (const db of [marketplace, otherMarketplace])
    await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO inventory_order_reservation_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The holds are Inventory's own projection, which this group reads.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO inventory_order_reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO inventory_order_reservation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO inventory_order_reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON inventory_mutation_attempts TO inventory_order_reservation_target_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations TO inventory_order_reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO inventory_order_reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO inventory_order_reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO inventory_order_reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO inventory_order_reservation_target_writer`);
  // The requests that reserve an item's stock have their terminals in Marketplace.
  await marketplace.query(`GRANT SELECT ON event_configuration_store_identity TO inventory_order_reservation_terminal_writer;
        GRANT SELECT,UPDATE ON event_request_terminals TO inventory_order_reservation_terminal_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO inventory_order_reservation_lease_writer",
  );
  return { source, native, control, marketplace, inc, otherControl, otherMarketplace, passwords };
}

// The worker builds the projection from Inventory's manifest and services; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(
  target: PgTransactionalPool,
  source: PgTransactionalPool,
  marketplace: PgTransactionalPool,
  { projection, subscriptionName, key, sourceContextName, eventTypes }: Group = reservations,
) {
  const services = inventoryModule.createServices(createProjectionAwarePool(target), {
    stockReservationConsumerPool: marketplace,
  });
  const matches = inventoryModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
    handlerKind: "projection",
    sourceContextName,
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("inventory", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = inventoryModule.buildProjectionGroups().filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "inventory",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...inventoryModule,
          eventSubscriptions: inventoryModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          eventReactions: [],
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only" });
  expect(group?.handlerKind).not.toBe("reaction");
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  { leaseName }: Group = reservations,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the inventory order reservation lease");
  return result.result;
}
async function token(db: PgQueryable, { leaseName }: Group = reservations) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return BigInt(r.rows[0]?.fencing_token ?? "0");
}
async function checkpoint(db: PgQueryable, { key }: Group = reservations) {
  const { rows } = await db.query<{ pos: string; owner: string }>(
    "SELECT last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints WHERE checkpoint_key=$1 AND subscription_version=1",
    [key],
  );
  return rows[0];
}
const all = async (db: PgQueryable, sql: string, values?: readonly unknown[]) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
type Stored = { stream_id: string; stream_version: unknown; event_type: string; payload: string; metadata: string };
// Every column of the target's events but the ids and times, which are the
// appender's own, as is the time a hold converts or releases at: an id must
// have the store's shape, an event one time, and a hold's time that form. A
// rolled back append spends positions, so an event is known by its order.
async function events(db: PgQueryable) {
  return (
    await db.query<Stored>(
      `SELECT row_number() OVER (ORDER BY global_position) AS at,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        (CASE WHEN event_type IN ('inventory.hold.converted','inventory.hold.released') THEN payload-'convertedAt'-'releasedAt' ELSE payload END)::text AS payload,
        CASE WHEN event_type IN ('inventory.hold.converted','inventory.hold.released')
          THEN COALESCE(payload->>'convertedAt',payload->>'releasedAt') ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$'
            AND COALESCE(payload->>'convertedAt',payload->>'releasedAt')::timestamptz BETWEEN recorded_at-interval '10 seconds' AND recorded_at ELSE true END AS clocked,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
  );
// Every column of the receipts but the time they were completed at.
const attempts = (db: PgQueryable) =>
  all(
    db,
    `SELECT (to_jsonb(a)-'completed_at')::text AS receipt,completed_at>now()-interval '10 minutes' AS recent
        FROM inventory_mutation_attempts a ORDER BY attempt_key`,
  );
// What closing an item's stock leaves in Inventory, and in Marketplace of the
// requests that held it.
const owners = async (db: PgQueryable, marketplace: PgQueryable) => ({
  reservations: await all(
    db,
    "SELECT reservation_id,owner_stream_id,status,release_status,released_at>created_at AS released FROM event_owner_stream_reservations ORDER BY reservation_id",
  ),
  invalidations: await all(
    db,
    "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY owner_stream_id",
  ),
  terminals: await all(
    marketplace,
    "SELECT request_id,status,binding,updated_at>created_at AS moved FROM event_request_terminals ORDER BY request_id",
  ),
});
// The row count of every table: a command that wrote anywhere else would show.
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
const ledger = (db: PgQueryable) =>
  all(
    db,
    "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
  );
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent its error's message.
const quarantine = async (db: PgQueryable, { key }: Group = reservations) => ({
  blocked: await all(
    db,
    "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
    [key],
  ),
  poison: await all(
    db,
    "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
    [key],
  ),
});
const generation = async (db: PgQueryable, { projection }: Group = reservations) =>
  (
    await all(
      db,
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  )[0];

type ProbeInput = {
  group?: "dispatch";
  step?: "recover" | "rebuild";
  retry?: string;
  wakes?: true;
  /** The host was given no Marketplace. */
  unbound?: true;
};

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "inventory-order-reservation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control, terminals] = roles.map((role, i) => {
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
      const probe = async ({ unbound, ...input }: ProbeInput = {}) => {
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
        const bound = unbound ? {} : { terminals };
        proc.stdin.end(JSON.stringify({ source, target, control, ...bound, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("inventory order reservation runner exited without receipt");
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
  "reserves and releases an order's stock natively with the incumbent's events, stream heads, receipts, owner keys, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing inventory order reservation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href, marketplace: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, pools.marketplace, config.marker, config.major);
      const { source, native, control, marketplace, inc, otherControl, otherMarketplace } = fixture;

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
      const inventories = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_order_reservation_fixture",
          audit: { performedByUserId: "usr_buyer", forAccountId: "acc_buyer" },
          ...extra,
        }) as EventStoreContext;
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z`;
      // A member given as undefined is one the fact does not have.
      const fact = (eventType: string, payload: object) => ({
        eventType,
        payload: JSON.parse(JSON.stringify(payload)) as JsonObject,
      });
      const orderStream = (id: string) => "ordering.order-ord_" + id;
      const append = async (id: string, eventType: string, payload: object, extra?: object) => {
        await facts.appendToStream({
          streamId: orderStream(id),
          expectedVersion: "any",
          context: context(extra),
          events: [fact(eventType, payload)],
        });
      };
      type Asked = { reservationRequestId: string; holdId: string | null };
      const asked = (id: string, item: string, quantity: unknown = 1, extra: object = {}) =>
        ({
          reservationRequestId: "rsv_" + id,
          sellerAccountId: "acc_seller",
          inventoryItemId: "itm_" + item,
          quantity,
          holdId: null,
          status: "pending",
          ...extra,
        }) as Asked;
      const created = (id: string, reservationRequests: unknown, extra?: object) =>
        append(id, eventTypes[0], { orderId: "ord_" + id, reservationRequests }, extra);
      const derived = (id: string) => "hld_order_reservation_rsv_" + id;
      // The order's requests as Ordering records them once each is confirmed.
      const cancelled = (id: string, requests: readonly Asked[], data: object = {}, extra?: object) =>
        append(
          id,
          eventTypes[1],
          {
            orderId: "ord_" + id,
            cancelledAt: day(5),
            reason: "buyer-request",
            reservationRequests: requests.map((request) => ({
              ...request,
              status: "confirmed",
              holdId: request.holdId ?? "hld_order_reservation_" + request.reservationRequestId,
            })),
            ...data,
          },
          extra,
        );
      // The same stored fact on an Inventory stream of both targets.
      const stored = async (streamId: string, eventType: string, payload: object, extra?: object) => {
        for (const store of inventories)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context: context(extra),
            events: [fact(eventType, payload)],
          });
      };
      const stocked = (item: string, totalQuantity: number, extra?: object) =>
        stored(
          "inventory.item-itm_" + item,
          "inventory.item.created",
          {
            itemId: "itm_" + item,
            accountId: "acc_seller",
            catalogItemId: "cat_1",
            productId: "prod_1",
            selectedOptions: [],
            gradedCard: null,
            storageLocationId: "loc_1",
            totalQuantity,
            acquisitionCost: null,
          },
          extra,
        );
      const checkoutHold = (id: string, item: string, quantity: number, data: object = {}) =>
        stored("inventory.hold-hld_" + id, "inventory.hold.placed", {
          holdId: "hld_" + id,
          accountId: "acc_seller",
          itemId: "itm_" + item,
          quantity,
          reason: "Checkout",
          notes: null,
          purpose: "checkout",
          sourceRef: { checkoutSessionId: "chk_1", lineKey: id },
          expiresAt: day(28),
          ...data,
        });
      // What Inventory's own projections keep of the items each target stores.
      // Neither side reads the holds' read model, so it stays empty.
      const caughtUp = async () => {
        for (const db of [native, inc]) {
          await db.query(
            "INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code) VALUES ('loc_1','acc_seller','Shelf','US') ON CONFLICT DO NOTHING",
          );
          await db.query(`INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity)
            SELECT payload->>'itemId',payload->>'accountId','cat_1','prod_1','loc_1',(payload->>'totalQuantity')::int
            FROM event_store_events WHERE event_type='inventory.item.created' ON CONFLICT DO NOTHING`);
        }
      };
      const consumed = (id: string, orderId: string) =>
        stored("inventory.hold-" + derived(id), "inventory.hold.consumed", {
          holdId: derived(id),
          consumedAt: day(4),
          consumptionReason: "shipment-dispatched",
          sourceRef: ref(id, orderId),
        });
      const ref = (id: string, order = "a") => ({ orderId: "ord_" + order, reservationRequestId: "rsv_" + id });
      const decision = (orderId: string, itemId: string) =>
        "rstk_" + createHash("sha256").update(`${orderId}:${itemId}`).digest("hex").slice(0, 24);
      // An exact repricing request's hold on an owner key, and that request's
      // terminal in Marketplace unless it has none yet.
      const reserved = async (ownerStreamId: string, request: string, status?: "OPEN" | "COMMITTED") => {
        const input = {
          reservationId: "res_" + request,
          operationId: "op_" + request,
          ownerStreamId,
          purpose: "repricing-stock",
          resourceKey: ownerStreamId,
          consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request },
          seal: { version: 2, storeIncarnation: "inventory-fixture" },
          target: { ownerStreamId },
          commandFingerprint: "print_" + request,
        };
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ($1,$2,$3,$4,$3,'marketplace','fixture',$5,2,'inventory-fixture',$6::text::jsonb,$7,'OPEN',now()-interval '1 day')`,
            [
              input.reservationId,
              input.operationId,
              ownerStreamId,
              input.purpose,
              request,
              JSON.stringify(input.target),
              input.commandFingerprint,
            ],
          );
        const settledAs = async (outcome: string) => {
          const binding = {
            consumerStoreId: "marketplace",
            consumerIncarnation: "fixture",
            requestId: request,
            commandFingerprint: input.commandFingerprint,
            target: input.target,
            reservations: [input],
            preparationDeadline: "2026-12-02T10:01:00.000Z",
          };
          for (const db of [marketplace, otherMarketplace])
            await db.query(
              "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now()-interval '1 day',now()-interval '1 day')",
              [request, outcome, JSON.stringify(binding)],
            );
        };
        if (status) await settledAs(status);
        return settledAs;
      };

      const owner = "inventory-order-reservation-incumbent";
      const ts = async (db = inc, c = otherControl, m = otherMarketplace, of = reservations) =>
        (
          await leased(
            c,
            owner,
            (ctx) => incumbent(db, source, m, of).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
            of,
          )
        ).processed;
      for (const [db, c, m] of [
        [inc, otherControl, otherMarketplace],
        [native, control, marketplace],
      ] as const)
        for (const of of [reservations, dispatches])
          await leased(
            c,
            "inventory-order-reservation-setup",
            (ctx) => rebuildProjectionGroup(incumbent(db, source, m, of).group, ctx),
            of,
          );
      async function parity() {
        expect(await events(native)).toEqual(await events(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        const receipts = await attempts(native);
        expect(receipts).toEqual(await attempts(inc));
        for (const receipt of receipts) expect(receipt.recent).toBe(true);
        const kept = await owners(native, marketplace);
        expect(kept).toEqual(await owners(inc, otherMarketplace));
        for (const intent of kept.invalidations) expect(intent.recent).toBe(true);
        // A projection's ledger records no output, whatever its handler appends.
        const applied = await ledger(native);
        expect(applied).toEqual(await ledger(inc));
        for (const entry of applied) expect(entry.output_global_positions).toBeNull();
        for (const of of [reservations, dispatches]) {
          expect(await quarantine(native, of)).toEqual(await quarantine(inc, of));
          expect((await checkpoint(native, of))?.pos).toEqual((await checkpoint(inc, of))?.pos);
        }
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const payload = (event: Stored) => JSON.parse(event.payload) as Record<string, unknown>;
      // What the target's events from an index on are, and the stream of each.
      const told = async (after = 0) =>
        (await events(native))
          .slice(after)
          .map((event) => `${event.event_type.replace("inventory.", "")} ${event.stream_id.split("-").at(-1)!}`);
      const size = async () => (await events(native)).length;
      const receipts: string[] = [];
      const note = (label: string, receipt: string | number) => {
        receipts.push(label + "=" + String(receipt));
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      await withProbe(config, fixture.passwords, async (probe) => {
        const chosen = (input?: ProbeInput) => (input?.group ? dispatches : reservations);
        // One pass of each side, which must leave the same.
        const both = async (label: string, input?: ProbeInput) => {
          note(label, await probe(input));
          note(label + "-incumbent", await ts(inc, otherControl, otherMarketplace, chosen(input)));
          await parity();
        };
        // Recovery steps until one settles or refuses.
        const recoverUntilSettled = async (step: "recover" | "rebuild", input?: ProbeInput) => {
          const steps = [await probe({ ...input, step })];
          for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ ...input, step: "recover" }));
          return steps.join(",");
        };
        const dropMarkers = async ({ key } = reservations) => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        };
        const syncIncumbent = async (of = reservations) => {
          let settled = "completed";
          await leased(
            otherControl,
            owner,
            (ctx) => syncProjectionGroup(incumbent(inc, source, otherMarketplace, of).group, ctx),
            of,
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        const generations = async (of = reservations) => {
          const ours = await generation(native, of);
          expect(ours).toEqual(await generation(inc, of));
          return JSON.stringify(ours);
        };
        const unblocked = async (of = reservations) => expect((await quarantine(native, of)).poison).toEqual([]);

        note("empty", await probe());
        // An order places a hold for each request without one and converts its
        // checkout's. Stock the seller does not have, too little of it and
        // another seller's are each a rejection. A second order fact with the
        // same requests finds them resolved.
        await stocked("a1", 5);
        await stocked("a2", 2);
        await checkoutHold("chk_a2", "a2", 2);
        const seeded = await size();
        const trace = {
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          parentSpanId: "b7ad6b7169203331",
          traceState: "vendor=1",
        };
        const a = [asked("a1", "a1", 2), asked("a2", "a2", 2, { holdId: "hld_chk_a2" })];
        await created("a", a, { trace });
        await created("short", [
          asked("a3", "a1", 4),
          asked("a4", "none"),
          asked("a5", "a1", 1, { sellerAccountId: "acc_other" }),
        ]);
        await created("bare", undefined);
        await created("free", []);
        await created("again", [a[0], asked("a3", "a1", 4)]);
        await both("a");
        expect(await told(seeded)).toEqual([
          "item.stock-authority-claimed itm_a1",
          "hold.placed " + derived("a1"),
          "reservation.confirmed rsv_a1",
          "hold.converted hld_chk_a2",
          "reservation.confirmed rsv_a2",
          "reservation.rejected rsv_a3",
          "reservation.rejected rsv_a4",
          "reservation.rejected rsv_a5",
        ]);
        const first = (await events(native)).slice(seeded);
        for (const event of first)
          expect(event).toMatchObject({ minted: true, one_time: true, recent: true, clocked: true });
        expect(first[1]).toMatchObject({
          tenant_id: "tnt_order_reservation_fixture",
          stream_category: "inventory.hold",
          for_account_id: "acc_seller",
          performed_by_user_id: "usr_buyer",
          trace_id: trace.traceId,
          parent_span_id: trace.parentSpanId,
        });
        const seller = { sellerAccountId: "acc_seller" };
        expect(first.slice(0, 6).map(payload)).toEqual([
          { itemId: "itm_a1", authorityRef: derived("a1"), operation: "hold-placement", quantity: 2 },
          {
            holdId: derived("a1"),
            accountId: "acc_seller",
            itemId: "itm_a1",
            quantity: 2,
            reason: "Ordering commitment",
            notes: null,
            purpose: "order",
            sourceRef: ref("a1"),
            expiresAt: null,
          },
          { ...ref("a1"), ...seller, inventoryItemId: "itm_a1", quantity: 2, holdId: derived("a1") },
          { holdId: "hld_chk_a2", purpose: "order", sourceRef: ref("a2"), expiresAt: null },
          { ...ref("a2"), ...seller, inventoryItemId: "itm_a2", quantity: 2, holdId: "hld_chk_a2" },
          {
            ...ref("a3", "short"),
            ...seller,
            inventoryItemId: "itm_a1",
            quantity: 4,
            reason: "Holds cannot exceed the available quantity for an inventory item.",
          },
        ]);
        // Two receipts for each request of each fact.
        expect(await attempts(native)).toHaveLength(14);
        console.info("a: stock is held, converted or refused");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each decides over the events the other left.
        await stocked("b", 4);
        await created("b1", [asked("b1", "b", 3)]);
        const before = await token(control);
        note("b-taken", await ts(native, control, marketplace));
        await ts();
        await parity();
        const taken = await token(control);
        expect(taken).toBeGreaterThan(before);
        expect(await checkpoint(native)).toMatchObject({ owner });
        await created("b2", [asked("b2", "b", 2), asked("b3", "b", 1)]);
        await both("b-returned");
        expect(await token(control)).toBeGreaterThan(taken);
        expect(await checkpoint(native)).toMatchObject({ owner: "inventory-order-reservation-native" });
        expect((await told()).slice(-4)).toEqual([
          "reservation.rejected rsv_b2",
          "item.stock-authority-claimed itm_b",
          "hold.placed " + derived("b3"),
          "reservation.confirmed rsv_b3",
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Inventory as a wake context notifies as the incumbent does.
        await created("w1", [asked("w1", "a1", 1)], { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await created("w2", [asked("w2", "none")]);
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        note("w-wakes", nativeWakes.length);
        expect(nativeWakes[0]).toMatchObject({
          correlationId: "0af7651916cd43dd8448eb211c80319c",
          emitted: "string",
        });
        expect(nativeWakes.at(-1)).toMatchObject({
          correlationId: "event",
          payload: { sourceContextName: "inventory", eventTypes: ["inventory.reservation.rejected"] },
        });
        await parity();
        console.info("w: commit wakes");

        // A cancelled order releases its holds and reservations. A hold that
        // was consumed has left, so its stock is a decision for the seller, and
        // a request without a hold, or one never confirmed, asks for nothing.
        // What the order's own snapshot says of a request decides nothing.
        // This host was given no Marketplace, which no reservation needs here.
        await stocked("c", 9);
        const c = [asked("c1", "c", 1), asked("c2", "c", 2), asked("c3", "c", 3)];
        await created("c", c);
        await created("late", [asked("c4", "c", 1)]);
        await both("c-orders", { unbound: true });
        await consumed("c3", "c");
        await caughtUp();
        const open = await size();
        const misread = { ...c[2]!, quantity: 9, inventoryItemId: "itm_a1", holdId: "hld_other" };
        const recorded = [c[0]!, c[1]!, misread, asked("a3", "a1", 4), asked("never", "c")];
        await cancelled("c", recorded, {}, { trace });
        await cancelled("late", [asked("c4", "c", 1)], { reason: "payment-deadline" });
        await cancelled("free", [], {
          reservationRequests: [
            asked("a3", "a1", 4),
            asked("never", "c", 1, { status: "confirmed" }),
            asked("never", "c", 1, { status: "confirmed", holdId: "" }),
          ],
        });
        await both("c", { unbound: true });
        expect(await told(open)).toEqual([
          "hold.released " + derived("c1"),
          "reservation.released rsv_c1",
          "hold.released " + derived("c2"),
          "reservation.released rsv_c2",
          "restock-decision.pending " + decision("ord_c", "itm_c"),
          "hold.released " + derived("c4"),
          "reservation.released rsv_c4",
        ]);
        const closed = (await events(native)).slice(open);
        for (const event of closed) expect(event).toMatchObject({ clocked: true, recent: true });
        expect(payload(closed[0]!)).toEqual({ holdId: derived("c1"), releaseReason: "order-cancelled" });
        expect(payload(closed[1]!)).toEqual({
          ...ref("c1", "c"),
          ...seller,
          holdId: derived("c1"),
          releasedAt: day(5),
          releaseReason: "order-cancelled",
        });
        // The decision keeps the account the cancellation was made for.
        expect(closed[4]).toMatchObject({ for_account_id: "acc_buyer", trace_id: trace.traceId });
        expect(payload(closed[4]!)).toEqual({
          decisionId: decision("ord_c", "itm_c"),
          accountId: "acc_seller",
          orderId: "ord_c",
          itemId: "itm_c",
          quantity: 3,
          source: "order-cancelled-after-dispatch",
          sourceRef: ref("c3", "c"),
          shipmentId: null,
          returnReason: "buyer-request",
          pendingAt: day(5),
        });
        expect(payload(closed[5]!)).toMatchObject({ releaseReason: "payment-deadline" });
        await cancelled("c", c);
        await both("c-again");
        expect(await size()).toBe(open + 7);
        console.info("c: a cancellation releases, or asks about stock that has left");

        // An order cancelled as soon as it was created gives its stock back to
        // the next one, though it never recorded the confirmation and no read
        // model has its hold.
        await stocked("l", 1);
        await created("l1", [asked("l1", "l")]);
        await cancelled("l1", [], { reservationRequests: [asked("l1", "l")] });
        await created("l2", [asked("l2", "l")]);
        const returned = await size();
        await both("l");
        expect(await told(returned)).toEqual([
          "item.stock-authority-claimed itm_l",
          "hold.placed " + derived("l1"),
          "reservation.confirmed rsv_l1",
          "hold.released " + derived("l1"),
          "reservation.released rsv_l1",
          "item.stock-authority-claimed itm_l",
          "hold.placed " + derived("l2"),
          "reservation.confirmed rsv_l2",
        ]);
        // A hold that already ended, or that another seller placed, keeps none
        // of this reservation's stock: only the reservation is released. The
        // seller an order names is not asked.
        await stored("inventory.hold-" + derived("l2"), "inventory.hold.released", {
          holdId: derived("l2"),
          releasedAt: day(4),
          releaseReason: "order-cancelled",
        });
        await stocked("y", 1);
        await created("y1", [asked("y1", "y")]);
        await both("l-order");
        await stored("inventory.reservation-rsv_y2", "inventory.reservation.confirmed", {
          ...ref("y2", "y2"),
          sellerAccountId: "acc_other",
          inventoryItemId: "itm_y",
          quantity: 1,
          holdId: derived("y1"),
        });
        const ended = await size();
        await cancelled("l2", [asked("l2", "l")]);
        await cancelled("y2", [asked("y2", "y")]);
        await cancelled("y1", [asked("y1", "y", 1, { sellerAccountId: "acc_other" })]);
        await both("l-ended");
        expect(await told(ended)).toEqual([
          "reservation.released rsv_l2",
          "reservation.released rsv_y2",
          "hold.released " + derived("y1"),
          "reservation.released rsv_y1",
        ]);
        console.info("l: a cancellation decides from the hold's own stream");

        // Lost recovery markers replay every fact. Each request finds its
        // receipt, or without one the reservation its stream already resolved.
        await dropMarkers();
        for (const db of [native, inc])
          await db.query("DELETE FROM inventory_mutation_attempts WHERE target_id=ANY($1::text[])", [
            [derived("a1"), derived("a3"), derived("c1")],
          ]);
        const kept = await events(native);
        note("f-steps", await recoverUntilSettled("recover"));
        note("f-incumbent", await syncIncumbent());
        await parity();
        expect(await events(native)).toEqual(kept);
        note("f-generation", await generations());
        note("f-current", await probe({ step: "recover" }));
        await created("f", [asked("f1", "c", 1)]);
        await both("f-after");
        console.info("f: a replay reserves nothing twice");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled("rebuild"));
        await leased(otherControl, owner, (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source, otherMarketplace).group, ctx),
        );
        await parity();
        await both("g-after");
        console.info("g: operator rebuild");

        // Stock an exact repricing request still holds, under each of the keys
        // an append of it closes. The write settles that request in Marketplace
        // first: an open one is aborted and a committed one released.
        for (const item of ["T1", "T2", "T3", "T4"]) await stocked(item, 5);
        await reserved("inventory.item-itm_T1", "t1", "OPEN");
        await reserved("inventory.channel-stock-allocation-itm_T2", "t2", "COMMITTED");
        await reserved('predicate:["repricing-stock","acc_seller","itm_T3"]', "t3", "OPEN");
        const settling = await size();
        for (const item of ["T1", "T2", "T3"]) await created(item, [asked(item, item)]);
        note("t-unbound", await probe({ unbound: true }));
        expect(await size()).toBe(settling);
        await unblocked();
        await both("t");
        expect(await size()).toBe(settling + 9);
        const settled = await owners(native, marketplace);
        expect(settled.reservations.map((r) => [r.reservation_id, r.status, r.release_status])).toEqual([
          ["res_t1", "RELEASED", "ABORTED"],
          ["res_t2", "RELEASED", "COMMITTED"],
          ["res_t3", "RELEASED", "ABORTED"],
        ]);
        expect(settled.terminals.map((t) => [t.request_id, t.status])).toEqual([
          ["t1", "ABORTED"],
          ["t2", "COMMITTED"],
          ["t3", "ABORTED"],
        ]);
        // T4's request has no terminal, so nobody can say how it ends. The
        // group tries again for a minute before it quarantines the stream, and
        // goes on if the request has one by then.
        const settledAs = await reserved("inventory.item-itm_T4", "t4");
        await created("T4", [asked("T4", "T4")]);
        note("t-pending", await probe());
        await unblocked();
        expect((await owners(native, marketplace)).invalidations).toContainEqual(
          expect.objectContaining({ owner_stream_id: "inventory.item-itm_T4", status: "ABORT-REQUESTED" }),
        );
        await settledAs("COMMITTED");
        await both("t-settled");
        console.info("t: a request that holds an item's stock is settled in Marketplace first");

        // Another writer changes the item between the command's load and its
        // append. The page rolls back and quarantines nothing, and the same
        // pass decides over what the item is by then.
        await stocked("m", 1);
        await created("m", [asked("m1", "m", 1)]);
        await created("m2", [asked("m2", "m", 2)]);
        const move = (db: PgQueryable, stream: string, eventType: string, data: object) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=2,updated_at='2026-12-05T00:00:00Z' WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S4'||upper(left(md5($1),17)),$1,current_version,'tnt_order_reservation_fixture','inventory',split_part($1,'-',1),$2,
                $3::text::jsonb,now(),now(),'usr_other','acc_other' FROM moved`,
            [stream, eventType, JSON.stringify(data)],
          );
        // The native pass, while a rival's open transaction makes it wait and
        // then changes a stream it has read.
        const against = async (
          change: (rival: PgQueryable) => Promise<unknown>,
          before?: string,
          input?: ProbeInput,
        ) => {
          const rival = await native.connect();
          let raced: Promise<string>;
          try {
            await rival.query("BEGIN");
            if (before) await rival.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [before]);
            else await change(rival);
            raced = probe(input);
            for (let waited = 0; ; waited++) {
              const { rows } = await pools.admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
                [roles[1]],
              );
              if (rows.length > 0) break;
              if (waited > 400) throw new Error("the native pass never waited for the rival");
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            if (before) await change(rival);
            await rival.query("COMMIT");
          } catch (error) {
            await rival.query("ROLLBACK");
            throw error;
          } finally {
            rival.release();
          }
          return await raced;
        };
        const recounted = (db: PgQueryable) =>
          move(db, "inventory.item-itm_m", "inventory.item.adjusted", {
            itemId: "itm_m",
            quantityDelta: 4,
            reason: "recount",
          });
        const moving = await size();
        note("m-raced", await against(recounted));
        await unblocked();
        note("m-again", await probe());
        await recounted(inc);
        await ts();
        await parity();
        expect(await told(moving)).toEqual([
          "item.adjusted itm_m",
          ...["m1", "m2"].flatMap((id) => [
            "item.stock-authority-claimed itm_m",
            "hold.placed " + derived(id),
            "reservation.confirmed rsv_" + id,
          ]),
        ]);
        // The hold ends after a cancellation read it as active and before the
        // command loads it. The same pass then releases only the reservation.
        await created("m3", [asked("m3", "m", 1)]);
        await both("m-order");
        await cancelled("m3", [asked("m3", "m", 1)]);
        const ending = await size();
        const lapsed = (db: PgQueryable) =>
          move(db, "inventory.hold-" + derived("m3"), "inventory.hold.released", {
            holdId: derived("m3"),
            releasedAt: day(4),
            releaseReason: "superseded",
          });
        const target = `inventory-target:tnt_order_reservation_fixture:acc_seller:hold-release:${derived("m3")}`;
        note("m-ended", await against(lapsed, target));
        await unblocked();
        await lapsed(inc);
        await ts();
        await parity();
        expect(await told(ending)).toEqual(["hold.released " + derived("m3"), "reservation.released rsv_m3"]);
        console.info("m: an item or a hold that moved is decided again");

        // The ledger write after the appends fails: the facts, the heads, the
        // receipts and the checkpoint all roll back with it.
        await created("j", [asked("j1", "c", 1)]);
        const state = async () => ({
          events: await events(native),
          heads: await heads(native),
          attempts: await attempts(native),
          owners: await owners(native, marketplace),
          at: (await checkpoint(native))?.pos,
        });
        const unapplied = await state();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await state()).toEqual(unapplied);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        await both("j");
        console.info("j: an append commits only with its ledger row");

        // A fact that is no object stalls both sides.
        await created("s1", [asked("s1", "c", 1)]);
        const factOf = async (id: string) =>
          (
            await source.query<{ payload: { reservationRequests: object[] } }>(
              "SELECT payload FROM event_store_events WHERE stream_id=$1 AND stream_version=1",
              [orderStream(id)],
            )
          ).rows[0]!.payload;
        const rewrite = (id: string, data: unknown) =>
          source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1 AND stream_version=1", [
            orderStream(id),
            JSON.stringify(data),
          ]);
        const whole = await factOf("s1");
        await rewrite("s1", []);
        note("s", await probe());
        const listed = await ts().then(
          () => "applied",
          () => "stalled",
        );
        note("s-incumbent", listed);
        await parity();
        await rewrite("s1", whole);
        await both("s-mended");
        // A stored hold's day that no month has is a time this port does not
        // evaluate, so its group stops there and quarantines nothing. The
        // incumbent reads it as a day of the next month, on handback too.
        await stocked("s", 3);
        await checkoutHold("s", "s", 1, { expiresAt: "2026-02-30T00:00:00Z" });
        await created("s2", [asked("s2", "s", 2)]);
        note("s-unread", await probe());
        await unblocked();
        note("s-taken", await ts(native, control, marketplace));
        await ts();
        await parity();
        await both("s-after");
        console.info("s: a list stalls both, and an unread time hands back");

        // What the handler and its commands throw, each on its own stream: no
        // quantity (deferring its cancellation), an id no stream could have, a
        // second request that takes the first one's back, an account with a
        // space, an item with less stock than its holds and a decision for
        // another quantity. The k stream keeps moving, and so does a
        // cancellation whose hold ended before its projection read that. An
        // order whose checkout hold is not there, keeps another quantity or has
        // expired takes free stock instead.
        await stocked("d", 20);
        await stocked("d7", 1);
        await checkoutHold("d3", "d", 2);
        await checkoutHold("d7", "d7", 2);
        await checkoutHold("d10", "d", 1, { expiresAt: day(3) });
        await stored("inventory.hold-hld_d10", "inventory.hold.expired", { holdId: "hld_d10", expiredAt: day(4) });
        await created("d8", [asked("d8", "d", 1)]);
        await created("d9", [asked("d9", "d", 1)]);
        await both("d-orders");
        await consumed("d8", "d8");
        await caughtUp();
        await stored("inventory.hold-" + derived("d9"), "inventory.hold.released", {
          holdId: derived("d9"),
          releasedAt: day(4),
          releaseReason: "superseded",
        });
        await stored(
          "inventory.restock-decision-" + decision("ord_d8", "itm_d"),
          "inventory.restock-decision.pending",
          { accountId: "acc_seller", orderId: "ord_d8", itemId: "itm_d", quantity: 7 },
        );
        await created("d1", [asked("d1", "d", 0)]);
        await cancelled("d1", [asked("d1", "d", 1)]);
        await created("d2", [asked("d2", "d", 1, { holdId: "hld_absent" })]);
        await created("d3", [asked("d3", "d", 3, { holdId: "hld_d3" })]);
        await created("d4", [asked("d4", "d", 1, { reservationRequestId: "rsv-d4" })]);
        await created("d5", [asked("d5", "d", 1), asked("d5b", "d", "2")]);
        await created("d6", [asked("d6", "d", 1, { sellerAccountId: " acc_seller" })]);
        await created("d7", [asked("d7", "d7", 1)]);
        await cancelled("d8", [asked("d8", "d", 1)]);
        await cancelled("d9", [asked("d9", "d", 1)]);
        await created("d10", [asked("d10", "d", 1, { holdId: "hld_d10" })]);
        await created("k", [asked("k1", "d", 1)]);
        const thrown = await size();
        await both("d");
        const free = (id: string) => [
          "item.stock-authority-claimed itm_d",
          "hold.placed " + derived(id),
          "reservation.confirmed rsv_" + id,
        ];
        expect(await told(thrown)).toEqual([
          ...free("d2"),
          ...free("d3"),
          "reservation.released rsv_d9",
          ...free("d10"),
          ...free("k1"),
        ]);
        const blocked = (await quarantine(native)).blocked;
        note(
          "d-blocked",
          JSON.stringify(
            blocked.map((b) => [String(b.stream_id).slice(orderStream("").length), b.deferred_event_count]),
          ),
        );
        const retry = async (label: string, id: string) => {
          note(label, await probe({ retry: orderStream(id) }));
          const { state } = await leased(otherControl, owner, (ctx) =>
            incumbent(inc, source, otherMarketplace).runner.retryBlockedStream(orderStream(id), ctx),
          );
          note(label + "-incumbent", state);
          await parity();
        };
        await retry("d-retry", "d6");
        note("d-retry-none", await probe({ retry: orderStream("none_blocked") }));
        // The fact or the item's stock is right by now: a retry decides it and
        // the fact it had deferred.
        const wrong = await factOf("d1");
        await rewrite("d1", {
          ...wrong,
          reservationRequests: wrong.reservationRequests.map((request) => ({ ...request, quantity: 1 })),
        });
        await stored("inventory.item-itm_d7", "inventory.item.adjusted", {
          itemId: "itm_d7",
          quantityDelta: 4,
          reason: "recount",
        });
        const late = await size();
        await retry("d-late-fact", "d1");
        await retry("d-late-stock", "d7");
        expect(await told(late)).toEqual([
          "item.stock-authority-claimed itm_d",
          "hold.placed " + derived("d1"),
          "reservation.confirmed rsv_d1",
          "hold.released " + derived("d1"),
          "reservation.released rsv_d1",
          "item.stock-authority-claimed itm_d7",
          "hold.placed " + derived("d7"),
          "reservation.confirmed rsv_d7",
        ]);
        console.info("d: the throws quarantine the same streams; a retry decides");

        // The changes of an item's stock may carry a Channels label for the
        // seller's account, and count. Its creation, an offline sale, another
        // account's change, any other tenant's and a hold's end may not.
        const label = (tenantId = "tnt_channels_worker", forAccountId = "acc_seller") => ({
          tenantId,
          audit: { performedByUserId: "usr_channels_worker", forAccountId },
        });
        const change = (item: string, name: string, data: object, extra: object) =>
          stored("inventory.item-itm_" + item, "inventory.item." + name, { itemId: "itm_" + item, ...data }, extra);
        const less = (item: string, extra: object) =>
          change(item, "adjusted", { quantityDelta: -1, reason: "recount" }, extra);
        for (const item of ["n1", "n2", "n4", "n5", "n6"]) await stocked(item, 5);
        await stocked("n3", 5, label());
        const claim = { authorityRef: "ref_n1", operation: "stock-reduction", quantity: 1 };
        for (const tenant of ["tnt_channels_worker", "tnt_channels_api"]) {
          await change("n1", "stock-authority-claimed", claim, label(tenant));
          await less("n1", label(tenant));
        }
        await less("n2", label(undefined, "acc_other"));
        await change("n4", "offline-sale-recorded", { quantity: 1 }, label());
        await less("n5", label("tnt_other"));
        await checkoutHold("n6", "n6", 1);
        await stored(
          "inventory.hold-hld_n6",
          "inventory.hold.released",
          { holdId: "hld_n6", releasedAt: day(4), releaseReason: "superseded" },
          label(),
        );
        await created("n1", [asked("n1", "n1", 3), asked("n1b", "n1", 1)]);
        for (const id of ["n2", "n3", "n4", "n5", "n6"]) await created(id, [asked(id, id, 1)]);
        const labelled = await size();
        await both("n");
        expect(await told(labelled)).toEqual([
          "item.stock-authority-claimed itm_n1",
          "hold.placed " + derived("n1"),
          "reservation.confirmed rsv_n1",
          "reservation.rejected rsv_n1b",
        ]);
        note(
          "n-blocked",
          (await quarantine(native)).blocked
            .map((b) => String(b.stream_id).slice(orderStream("").length))
            .filter((id) => id.startsWith("n"))
            .join(),
        );
        console.info("n: an item's history is read when it carries a Channels label");

        // The dispatch group. A shipment that left takes each hold its order still
        // has out of stock, in pairs that name each other, whoever recorded it
        // and whatever form its time has.
        const dispatch = { group: "dispatch" } as const;
        const shipped = (label: string, input?: ProbeInput) => both(label, { ...dispatch, ...input });
        const shipmentStream = (id: string) => "fulfillment.shipment-shp_" + id;
        const ship = async (id: string, stages: readonly [string, object][], extra?: object) => {
          await facts.appendToStream({
            streamId: shipmentStream(id),
            expectedVersion: "any",
            context: context(extra),
            events: stages.map(([eventType, data]) =>
              fact("fulfillment.shipment." + eventType, { shipmentId: "shp_" + id, ...data }),
            ),
          });
        };
        const made = (id: string, data: object = {}): [string, object] => [
          "created",
          { orderId: "ord_" + id, buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller", ...data },
        ];
        const gone = (id: string, dispatchedAt: unknown = day(6)): [string, object][] => [
          made(id),
          ["packing-started", {}],
          ["dispatched", { dispatchedAt }],
        ];
        const consumes = (item: string, hold: string) => ["item.adjusted itm_" + item, "hold.consumed " + hold];
        await shipped("x-empty");
        await stocked("x1", 9);
        await stocked("x2", 4);
        await checkoutHold("chk_x2", "x2", 2);
        await created("x", [
          asked("x1", "x1", 2),
          asked("x1b", "x1", 1),
          asked("x2", "x2", 2, { holdId: "hld_chk_x2" }),
        ]);
        for (const id of ["x3", "x4", "x5", "x6"]) await created(id, [asked(id, "x1", 1)]);
        await cancelled("x5", [asked("x5", "x1", 1)]);
        await both("x-orders");
        await ship("x", gone("x", "2026-12-06T05:00:00-05:00"), { trace });
        const leaving = await size();
        await shipped("x");
        expect(await told(leaving)).toEqual([
          ...consumes("x2", "hld_chk_x2"),
          ...consumes("x1", derived("x1")),
          ...consumes("x1", derived("x1b")),
        ]);
        const pair = (await events(native)).slice(leaving + 2, leaving + 4);
        for (const event of pair)
          expect(event).toMatchObject({
            for_account_id: "acc_seller",
            performed_by_user_id: "usr_buyer",
            trace_id: trace.traceId,
            one_time: true,
            minted: true,
          });
        expect(pair.map(payload)).toEqual([
          {
            itemId: "itm_x1",
            quantityDelta: -2,
            reason: "Stock consumed",
            reasonCode: "sale-consumed",
            sourceRef: ref("x1", "x"),
          },
          {
            holdId: derived("x1"),
            consumedAt: day(6),
            consumptionReason: "Order shipped",
            sourceRef: ref("x1", "x"),
          },
        ]);
        const pairs = pair.map(
          (event) => (JSON.parse(event.metadata) as { inventoryConsumptionPair: JsonObject }).inventoryConsumptionPair,
        );
        expect(pairs[0]!.pairId).toBe(pairs[1]!.pairId);
        expect(pairs.map((one) => [one.pairedStreamId, one.pairedStreamVersion])).toEqual(
          [
            ["inventory.hold-" + derived("x1"), 2],
            ["inventory.item-itm_x1", pair[0]!.stream_version],
          ].map(([stream, version]) => [stream, Number(version)]),
        );
        // A delivery after its dispatch finds nothing left; without one, it and a
        // return take the units out. A released hold and an order without holds
        // have none, and another seller's shipment does not reach this one's.
        await ship("x", [["delivered", { deliveredAt: day(7) }]]);
        await ship("x3", [made("x3"), ["delivered", { orderId: "ord_other", deliveredAt: day(7) }]]);
        await ship("x4", [made("x4"), ["returned", { reason: null, returnedAt: day(7) }]]);
        await ship("x5", gone("x5"));
        await ship("x_none", gone("x_none"));
        await ship("x6", [made("x6", { sellerAccountId: "acc_other" }), ["dispatched", { dispatchedAt: day(7) }]]);
        const later = await size();
        await shipped("x-later");
        expect(await told(later)).toEqual([...consumes("x1", derived("x3")), ...consumes("x1", derived("x4"))]);
        console.info("x: a shipment takes its order's holds out of stock");

        // Handback on one fenced target, and the notifications of each side.
        for (const id of ["y3", "y4", "y5"]) await created(id, [asked(id, "x1", 1)]);
        await stocked("x7", 9);
        for (const id of ["z1", "z2", "z3", "z4"]) await created(id, [asked(id, "x7", 1)]);
        await both("y-orders");
        await ship("y3", gone("y3"));
        const fenced = await token(control, dispatches);
        note("y-taken", await ts(native, control, marketplace, dispatches));
        await ts(inc, otherControl, otherMarketplace, dispatches);
        await parity();
        expect(await token(control, dispatches)).toBeGreaterThan(fenced);
        await ship("y4", gone("y4"));
        await shipped("y-returned");
        await ship("y5", gone("y5"), { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await drainWakes();
        note("y", await probe({ ...dispatch, wakes: true }));
        // The passes that rolled back above spent positions on one side only.
        const unplaced = async () =>
          (await drainWakes()).map((wake) =>
            JSON.parse(
              JSON.stringify(wake, (name, value: unknown) => (/^(first|last)GlobalPosition$/u.test(name) ? "" : value)),
            ),
          ) as unknown[];
        const woken = await unplaced();
        await ts(inc, otherControl, otherMarketplace, dispatches);
        expect(woken).toEqual(await unplaced());
        note("y-wakes", woken.length);
        await parity();
        console.info("y: handback and commit wakes of a shipment");

        // A repricing request that holds the item is settled first, and an item
        // that moves under the command is read again in the same pass.
        await reserved("inventory.item-itm_x7", "x7", "OPEN");
        await ship("z1", gone("z1"));
        const held = await size();
        note("z-unbound", await probe({ ...dispatch, unbound: true }));
        expect(await size()).toBe(held);
        await shipped("z");
        expect((await owners(native, marketplace)).terminals).toContainEqual(
          expect.objectContaining({ request_id: "x7", status: "ABORTED" }),
        );
        await ship("z2", gone("z2"));
        const recount = async (db: PgQueryable) => {
          const { rows } = await db.query<{ next: number }>(
            "SELECT current_version::int+1 AS next FROM event_store_streams WHERE stream_id='inventory.item-itm_x7'",
          );
          await db.query(
            "UPDATE event_store_streams SET current_version=$1,updated_at='2026-12-05T00:00:00Z' WHERE stream_id='inventory.item-itm_x7'",
            [rows[0]!.next],
          );
          await db.query(
            `INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              VALUES ('evt_01ARYZ6S41TSV4RRFFQ69G5FAV','inventory.item-itm_x7',$1,'tnt_order_reservation_fixture','inventory','inventory.item','inventory.item.adjusted',
                $2::text::jsonb,now(),now(),'usr_other','acc_other')`,
            [rows[0]!.next, JSON.stringify({ itemId: "itm_x7", quantityDelta: 4, reason: "recount" })],
          );
        };
        const recounting = await size();
        note("z-raced", await against(recount, undefined, dispatch));
        await unblocked(dispatches);
        await recount(inc);
        await ts(inc, otherControl, otherMarketplace, dispatches);
        await parity();
        expect(await told(recounting)).toEqual(["item.adjusted itm_x7", ...consumes("x7", derived("z2"))]);
        console.info("z: a settled request and an item that moved");

        // What the handler throws: no creation, no seller, no time, a blank one,
        // and an order with one hold on stock that is not there, of which none
        // is taken. The stream after them moves on.
        await stocked("p", 1);
        await created("p", [asked("p1", "x7", 1), asked("p2", "p", 1)]);
        await both("p-orders");
        const adrift = (delta: number) =>
          stored("inventory.item-itm_p", "inventory.item.adjusted", {
            itemId: "itm_p",
            quantityDelta: delta,
            reason: "recount",
          });
        await adrift(-1);
        await ship("p", gone("p"));
        await ship("p_uncreated", [["dispatched", { dispatchedAt: day(8) }]]);
        await ship("p_unsold", [made("z3", { sellerAccountId: null }), ["dispatched", { dispatchedAt: day(8) }]]);
        await ship("p_untimed", [made("z3"), ["dispatched", {}], ["delivered", { deliveredAt: day(9) }]]);
        await ship("p_blank", [made("z3"), ["returned", { returnedAt: "" }]]);
        await ship("z3", gone("z3"));
        const refused = await size();
        await shipped("p");
        expect(await told(refused)).toEqual(consumes("x7", derived("z3")));
        note(
          "p-blocked",
          JSON.stringify(
            (await quarantine(native, dispatches)).blocked.map((b) => [
              String(b.stream_id).slice(shipmentStream("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retried = async (label: string, id: string) => {
          note(label, await probe({ ...dispatch, retry: shipmentStream(id) }));
          const { state } = await leased(
            otherControl,
            owner,
            (ctx) =>
              incumbent(inc, source, otherMarketplace, dispatches).runner.retryBlockedStream(shipmentStream(id), ctx),
            dispatches,
          );
          note(label + "-incumbent", state);
          await parity();
        };
        await retried("p-retry", "p");
        await adrift(1);
        const repaired = await size();
        await retried("p-repaired", "p");
        expect(await told(repaired)).toEqual([...consumes("x7", derived("p1")), ...consumes("p", derived("p2"))]);
        console.info("p: the throws quarantine the same shipments; a retry takes all of one");

        // A time this port does not read stalls it and quarantines nothing. The
        // incumbent reads it, on handback too.
        await ship("z4", gone("z4", "Dec 8, 2026 10:00:00 GMT"));
        note("q-unread", await probe(dispatch));
        note("q-taken", await ts(native, control, marketplace, dispatches));
        await ts(inc, otherControl, otherMarketplace, dispatches);
        await parity();
        await shipped("q-after");
        console.info("q: an unread time hands back");

        // An item's change and a hold of it that say no reason, as earlier
        // releases stored them, still count.
        await stocked("u1", 3);
        await change("u1", "adjusted", { quantityDelta: 1, reason: " " }, {});
        await checkoutHold("u1", "u1", 1, { reason: "" });
        await created("u1", [asked("u1", "u1", 3), asked("u1b", "u1", 1)]);
        const unsaid = await size();
        await both("u");
        expect(await told(unsaid)).toEqual([
          "item.stock-authority-claimed itm_u1",
          "hold.placed " + derived("u1"),
          "reservation.confirmed rsv_u1",
          "reservation.rejected rsv_u1b",
        ]);
        console.info("u: a blank reason changes nothing");

        // An order whose payment was lost in a dispute after its seller had begun to pack it keeps its units
        // off sale: they are taken out of stock, and the seller is asked whether they are back. Before that,
        // and for a hold that has ended, it ends as any cancelled order does.
        await stocked("v1", 5);
        await stocked("v2", 5);
        const packed = [asked("v1", "v1", 2), asked("v2", "v2", 1)];
        await created("v1", packed);
        await created("v3", [asked("v3", "v1", 1)]);
        await created("v4", [asked("v4", "v2", 1)]);
        await both("v-orders");
        await stored("inventory.hold-" + derived("v4"), "inventory.hold.released", {
          holdId: derived("v4"),
          releasedAt: day(4),
          releaseReason: "order-cancelled",
        });
        await caughtUp();
        const beforeLost = await size();
        const lost = { reason: "payment-dispute-lost", cancelledAt: "2026-12-05T10:00:00Z" };
        await cancelled("v1", packed, { ...lost, packingStartedAt: day(4) });
        await cancelled("v3", [asked("v3", "v1", 1)], lost);
        await cancelled("v4", [asked("v4", "v2", 1)], { ...lost, packingStartedAt: day(4) });
        await both("v");
        expect(await told(beforeLost)).toEqual([
          "item.adjusted itm_v1",
          "hold.consumed " + derived("v1"),
          "restock-decision.pending " + decision("ord_v1", "itm_v1"),
          "item.adjusted itm_v2",
          "hold.consumed " + derived("v2"),
          "restock-decision.pending " + decision("ord_v1", "itm_v2"),
          "hold.released " + derived("v3"),
          "reservation.released rsv_v3",
          "reservation.released rsv_v4",
        ]);
        const offSale = (await events(native)).slice(beforeLost);
        expect(payload(offSale[0]!)).toMatchObject({ quantityDelta: -2 });
        expect(payload(offSale[1]!)).toMatchObject({
          consumedAt: day(5),
          consumptionReason: "Order ended while packed",
          sourceRef: ref("v1", "v1"),
        });
        expect(payload(offSale[2]!)).toMatchObject({ quantity: 2, returnReason: "payment-dispute-lost" });
        await cancelled("v1", packed, { ...lost, packingStartedAt: day(4) });
        await both("v-again");
        expect(await size()).toBe(beforeLost + 9);
        console.info("v: an order lost to a dispute while it was packed");

        // Lost recovery markers and blocked streams: both replay every shipment
        // and take nothing out twice. The native replay stops at an unread time
        // until the fact is corrected.
        await source.query(
          "UPDATE event_store_events SET payload=payload||jsonb_build_object('dispatchedAt',$2::text) WHERE stream_id=$1 AND payload ? 'dispatchedAt'",
          [shipmentStream("z4"), day(8)],
        );
        await dropMarkers(dispatches);
        const spent = await events(native);
        note("r-steps", await recoverUntilSettled("recover", dispatch));
        note("r-incumbent", await syncIncumbent(dispatches));
        note("r-generation", await generations(dispatches));
        await parity();
        expect(await events(native)).toEqual(spent);
        console.info("r: a replay takes nothing out twice");

        // Lost recovery markers with blocked streams: both replay and complete
        // no rebuild.
        await dropMarkers();
        note("e-steps", await recoverUntilSettled("recover"));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", await generations());
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      }).finally(() => console.info("receipts", JSON.stringify(receipts)));
      // Each native receipt is the checkpoint and the processed count, each
      // incumbent one the processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 5 5",
        "a-incumbent=5",
        "b-taken=1",
        "b-returned=applied 7 1",
        "b-returned-incumbent=1",
        "w=applied 9 2",
        "w-wakes=4",
        "c-orders=applied 11 2",
        "c-orders-incumbent=2",
        "c=applied 14 3",
        "c-incumbent=3",
        "c-again=applied 15 1",
        "c-again-incumbent=1",
        "l=applied 18 3",
        "l-incumbent=3",
        "l-order=applied 19 1",
        "l-order-incumbent=1",
        "l-ended=applied 22 3",
        "l-ended-incumbent=3",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 23 1",
        "f-after-incumbent=1",
        "g-steps=reset,completed",
        "g-after=applied 23 0",
        "g-after-incumbent=0",
        "t-unbound=page refused",
        "t=applied 26 3",
        "t-incumbent=3",
        "t-pending=page refused",
        "t-settled=applied 27 1",
        "t-settled-incumbent=1",
        "m-raced=applied 29 2",
        "m-again=applied 29 0",
        "m-order=applied 30 1",
        "m-order-incumbent=1",
        "m-ended=applied 31 1",
        "j-refused=page refused",
        "j=applied 32 1",
        "j-incumbent=1",
        "s=source refused",
        "s-incumbent=stalled",
        "s-mended=applied 33 1",
        "s-mended-incumbent=1",
        "s-unread=page refused",
        "s-taken=1",
        "s-after=applied 34 0",
        "s-after-incumbent=0",
        "d-orders=applied 36 2",
        "d-orders-incumbent=2",
        "d=applied 48 12",
        "d-incumbent=12",
        'd-blocked=[["d1",1],["d4",0],["d5",0],["d6",0],["d7",0],["d8",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late-fact=resolved",
        "d-late-fact-incumbent=resolved",
        "d-late-stock=resolved",
        "d-late-stock-incumbent=resolved",
        "n=applied 54 6",
        "n-incumbent=6",
        "n-blocked=n2,n3,n4,n5,n6",
        "x-empty=applied 54 0",
        "x-empty-incumbent=0",
        "x-orders=applied 60 6",
        "x-orders-incumbent=6",
        "x=applied 63 2",
        "x-incumbent=2",
        "x-later=applied 76 11",
        "x-later-incumbent=11",
        "y-orders=applied 83 7",
        "y-orders-incumbent=7",
        "y-taken=2",
        "y-returned=applied 89 2",
        "y-returned-incumbent=2",
        "y=applied 92 2",
        "y-wakes=2",
        "z-unbound=page refused",
        "z=applied 95 2",
        "z-incumbent=2",
        "z-raced=applied 98 2",
        "p-orders=applied 99 1",
        "p-orders-incumbent=1",
        "p=applied 113 12",
        "p-incumbent=12",
        'p-blocked=[["p",0],["p_blank",0],["p_uncreated",0],["p_unsold",0],["p_untimed",1]]',
        "p-retry=still blocked",
        "p-retry-incumbent=still-blocked",
        "p-repaired=resolved",
        "p-repaired-incumbent=resolved",
        "q-unread=page refused",
        "q-taken=1",
        "q-after=applied 116 0",
        "q-after-incumbent=0",
        "u=applied 117 1",
        "u-incumbent=1",
        "v-orders=applied 120 3",
        "v-orders-incumbent=3",
        "v=applied 123 3",
        "v-incumbent=3",
        "v-again=applied 124 1",
        "v-again-incumbent=1",
        "r-steps=reset,recovery stalled",
        "r-incumbent=Projection group 'inventory.inventory-order-dispatch-workflow' cannot complete rebuild with blocked streams.",
        'r-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'inventory.inventory-order-reservation-workflow' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

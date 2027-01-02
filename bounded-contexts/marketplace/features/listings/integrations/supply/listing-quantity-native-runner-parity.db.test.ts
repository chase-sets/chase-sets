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
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplaceModule } from "../../../../index";

const name = "marketplace_listing_quantity_runner_parity";
const projection = "marketplace-listing-quantity-reaction";
const keys = [projection + ":ordering:v1", projection + ":inventory:v1"] as const;
const leaseName = "projection-group:marketplace." + projection;
/** The runner's other reaction, which counts what channels sell. */
const saleProjection = "marketplace-channel-sale-quantity-reaction";
const saleKey = saleProjection + ":inventory:v2";
const saleLease = "projection-group:marketplace." + saleProjection;
/** The projection the reaction reads holds and stock from, which TypeScript runs on both targets here. */
const supplyProjection = "marketplace-inventory-supply-projection";
const roles = [
  "listing_quantity_order_reader",
  "listing_quantity_stock_reader",
  "listing_quantity_target_writer",
  "listing_quantity_lease_writer",
] as const;
/** The first four are what each role reads or writes. */
const schemas = [
  "listing_quantity_order_events",
  "listing_quantity_stock_events",
  "listing_quantity_native",
  "listing_quantity_control",
  "listing_quantity_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_LISTING_QUANTITY_RUNNER_URL,
    marker = process.env.MARKETPLACE_LISTING_QUANTITY_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_LISTING_QUANTITY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_LISTING_QUANTITY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_listing_quantity_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_listing_quantity_runner_parity$/u.test(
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
    throw new Error("invalid marketplace listing quantity runner fixture");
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
          [name, "marketplace-listing-quantity-runner-parity:" + marker, roles, major],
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
  const [orders, stock, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const source of [orders, stock]) await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions do not overlap, so each checkpoint names the source its member read.
  await stock.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // Marketplace's full schema, its event store among it: the commands read and
  // append to listing streams there. Migrations, not that schema, create the
  // owner predicates' tables and the store's identity.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(marketplaceModule));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await target.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await target.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  for (const [store, reader] of [
    [orders, roles[0]],
    [stock, roles[1]],
  ] as const)
    await store.query(`GRANT SELECT ON event_store_events,event_store_events_global_position_seq TO ${reader}`);
  // The reaction records orders, reads the stock and the holds the supply
  // projection keeps, and writes no projected row. A listing that goes back on
  // sale reads the policy, the Catalog Item and the seller's account.
  await native.query(`GRANT SELECT,INSERT ON event_store_events,marketplace_order_listing_quantities TO listing_quantity_target_writer;
        GRANT SELECT ON marketplace_listing_quantity_start,marketplace_supply_items,marketplace_supply_holds,marketplace_supply_locations TO listing_quantity_target_writer;
        GRANT SELECT ON marketplace_catalog_items,marketplace_account_pages,platform_policy_documents,platform_policy_document_history TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO listing_quantity_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO listing_quantity_target_writer;
        GRANT SELECT ON event_configuration_store_identity TO listing_quantity_target_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO listing_quantity_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO listing_quantity_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO listing_quantity_lease_writer",
  );
  return { orders, stock, native, control, inc, otherControl, passwords };
}

type Stores = Readonly<{ orders: PgTransactionalPool; stock: PgTransactionalPool }>;
// The worker builds each subscription from Marketplace's manifest and its
// listing services; each source is read from a schema of its own here, so the
// native side can hold read-only roles.
function incumbent(target: PgTransactionalPool, { orders, stock }: Stores) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const subscriptions = marketplaceModule.buildSubscriptions!(services);
  const reaction = (name: string, ...members: (readonly [source: "ordering" | "inventory", key: string])[]) => {
    const matches = subscriptions.filter((s) => s.projectionName === name);
    expect(matches.map((s) => [s.sourceContextName, s.handlerKind])).toEqual(
      members.map(([source]) => [source, "reaction"]),
    );
    const runners = matches.map((s) =>
      createSubscriptionRunner("marketplace", target, s.sourceContextName === "ordering" ? orders : stock, s),
    );
    expect(runners.map((r) => [r.checkpointKey, r.checkpointBatchSize, r.errorPolicy])).toEqual(
      members.map(([, key]) => [key, 1, "strict-per-stream"]),
    );
    const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === name);
    expect(groups).toHaveLength(1);
    const group = resolveModuleProjectionGroups(
      [
        {
          contextName: "marketplace",
          pool: target,
          services,
          projectionHandlerSets: [],
          module: {
            ...marketplaceModule,
            eventSubscriptions: [],
            eventReactions: marketplaceModule.eventReactions?.filter((r) => r.reactionName === name),
            buildProjectionGroups: () => groups,
          },
        },
      ],
      runners,
    ).find((g) => g.projectionName === name);
    expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(members.map(([, key]) => key));
    expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1, handlerKind: "reaction" });
    return group!;
  };
  const [supply, ...others] = subscriptions.filter((s) => s.projectionName === supplyProjection);
  expect(others).toEqual([]);
  return {
    group: reaction(projection, ["ordering", keys[0]], ["inventory", keys[1]]),
    sales: reaction(saleProjection, ["inventory", saleKey]),
    supply: createSubscriptionRunner("marketplace", target, stock, supply!),
  };
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  lease = leaseName,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: lease, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the listing quantity lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const token = async (db: PgQueryable) =>
  String(
    (
      await all(db, "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1", [leaseName])
    )[0]?.fencing_token,
  );
const checkpoints = (db: PgQueryable, name = projection) =>
  all(
    db,
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE projection_name=$1 ORDER BY c.checkpoint_key`,
    [name],
  );
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time. The
// time a recovery evaluates and publishes at is the command's too, so it is
// masked where the run made it. Both append in one order; a position itself also
// counts appends that were rolled back.
const stamp = "COALESCE(payload#>>'{evidenceRequirements,evaluatedAt}',payload->>'publishedAt')";
async function events(db: PgQueryable) {
  return (
    await db.query<{
      stream_id: string;
      event_type: string;
      payload: string;
      performed_by_user_id: string;
      trace_id: string | null;
    }>(
      `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN NOT made THEN payload WHEN payload ? 'publishedAt' THEN jsonb_set(payload,'{publishedAt}','"made"')
          ELSE jsonb_set(payload,'{evidenceRequirements,evaluatedAt}','"made"') END::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events
          CROSS JOIN LATERAL (SELECT COALESCE(${stamp} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}[.][0-9]{3}Z$'
            AND (${stamp})::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at,false) AS made) m
        ORDER BY global_position`,
    )
  ).rows;
}
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
const predicates = (db: PgQueryable) =>
  all(
    db,
    "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY owner_stream_id",
  );
// The row count of every table: a raise that wrote anywhere else would show. The
// incumbent also keeps a listing's snapshot, a cache the port does not write.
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
/** What each order takes from each listing, and since when orders count. */
const ordersKept = async (db: PgQueryable) => ({
  orders: await all(
    db,
    "SELECT to_jsonb(q)::text AS row FROM marketplace_order_listing_quantities q ORDER BY order_id",
  ),
  start: await all(db, "SELECT started_at::text FROM marketplace_listing_quantity_start"),
});
/** An application names what it appended by position, shown here as streams and versions. */
const ledger = (db: PgQueryable) =>
  all(
    db,
    `SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions IS NULL AS unsaid,
        (SELECT array_agg(e.stream_id||' '||e.stream_version ORDER BY e.global_position) FROM event_store_events e WHERE e.global_position::text=ANY(output_global_positions::text[])) AS outputs
        FROM event_subscription_applications ORDER BY projection_key,global_position`,
  );
// Every deterministic column. Only error_message differs by design.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
  ),
  poison: await all(
    db,
    "SELECT projection_key,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,event_id,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
  ),
});
const generation = async (db: PgQueryable, name = projection) =>
  (
    await all(
      db,
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [name],
    )
  )[0];

const address = {
  name: "Shop",
  company: null,
  line1: "1 Main St",
  line2: null,
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
  phone: null,
  email: null,
};
type ProbeInput = { sales?: true; step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-listing-quantity-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [ordering, inventory, target, control] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ ordering, inventory, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("marketplace listing quantity runner exited without receipt");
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

const config = configuration();
it.skipIf(!config)(
  "uses up a seller's typed quantity as orders and channels sell it and gives it back as they cancel natively with the incumbent's records, events, stream heads, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace listing quantity fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords, ...stores } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const ordering = createPostgresEventStore({ pool: stores.orders });
      const inventory = createPostgresEventStore({ pool: stores.stock });
      const listings = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = {
        tenantId: "tnt_listing_quantity_fixture",
        audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
      } as EventStoreContext;
      const at = "2026-12-01T03:00:00.000Z";
      type Data = Record<string, unknown>;
      type StoredFact = readonly [string, Data];
      const lst = (label: string) => "lst_01ARZ3NDEKTSV4RRFFQ69G" + label.padStart(4, "0");
      const listing = (label: string) => "marketplace.listing-" + lst(label);
      const inv = (label: string) => "inv_" + label;

      // Ordering's and Inventory's facts, which both sides read.
      const stored = (store: typeof ordering, streamId: string, eventType: string, payload: Data, extra: object = {}) =>
        store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: { ...context, ...extra },
          events: [{ eventType, payload: payload as JsonObject }],
        });
      const stocked = (label: string, totalQuantity: number, accountId = "acc_seller") =>
        stored(inventory, "inventory.item-" + inv(label), "inventory.item.created", {
          itemId: inv(label),
          accountId,
          catalogItemId: "cat_1",
          productId: "cat_1::",
          selectedOptions: [],
          gradedCard: null,
          storageLocationId: "loc_1",
          totalQuantity,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
        });
      type Line = readonly [listing: string | null, stock: string, units: unknown];
      const request = (order: string, stockLabel: string) => ["res", order, stockLabel].join("_");
      const reservation = (order: string, stockLabel: string) => ["inventory.reservation", order, stockLabel].join("-");
      /** An order with one reservation for each stock item it takes from. */
      const ordered = (order: string, lines: readonly Line[], data: Data = {}) =>
        stored(ordering, "ordering.order-" + order, "ordering.order.created", {
          orderId: "ord_" + order,
          lines: lines.map(([label, stockLabel, quantity], i) => ({
            lineId: "line_" + i,
            ...(label === null ? {} : { listingId: lst(label) }),
            inventoryItemId: inv(stockLabel),
            quantity,
          })),
          reservationRequests: [...new Set(lines.map(([, stockLabel]) => stockLabel))].map((stockLabel) => ({
            reservationRequestId: request(order, stockLabel),
            inventoryItemId: inv(stockLabel),
          })),
          ...data,
        });
      const held = (order: string, stockLabel: string, quantity: number) =>
        stored(inventory, ["inventory.hold", order, stockLabel].join("-"), "inventory.hold.placed", {
          holdId: ["hold", order, stockLabel].join("_"),
          accountId: "acc_seller",
          itemId: inv(stockLabel),
          quantity,
          purpose: "order",
          notes: null,
        });
      const freed = (order: string, stockLabel: string, releaseReason: string) =>
        stored(inventory, ["inventory.hold", order, stockLabel].join("-"), "inventory.hold.released", {
          holdId: ["hold", order, stockLabel].join("_"),
          releasedAt: at,
          releaseReason,
        });
      const confirmed = (order: string, stockLabel: string, extra?: object) =>
        stored(
          inventory,
          reservation(order, stockLabel),
          "inventory.reservation.confirmed",
          {
            orderId: "ord_" + order,
            reservationRequestId: request(order, stockLabel),
            holdId: ["hold", order, stockLabel].join("_"),
          },
          extra,
        );
      const released = (order: string, stockLabel: string, releaseReason: string) =>
        stored(inventory, reservation(order, stockLabel), "inventory.reservation.released", {
          orderId: "ord_" + order,
          reservationRequestId: request(order, stockLabel),
          holdId: ["hold", order, stockLabel].join("_"),
          sellerAccountId: "acc_seller",
          releasedAt: at,
          releaseReason,
        });
      /** An order whose units Inventory holds. Its lines name whole units unless a case says otherwise. */
      const sells = async (order: string, ...lines: Line[]) => {
        await ordered(order, lines);
        for (const stockLabel of new Set(lines.map(([, label]) => label))) {
          const units = lines
            .filter(([, label]) => label === stockLabel)
            .map(([, , quantity]) => Number(quantity) || 1);
          await held(
            order,
            stockLabel,
            units.reduce((sum, quantity) => sum + quantity, 0),
          );
          await confirmed(order, stockLabel);
        }
      };
      const cancels = async (order: string, stockLabel: string, reason = "order-cancelled") => {
        await freed(order, stockLabel, reason);
        await released(order, stockLabel, reason);
      };

      // Marketplace's facts, the same on both targets.
      const wrote = async (streamId: string, prefix: string, ...facts: StoredFact[]) => {
        for (const store of listings)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events: facts.map(([type, payload]) => ({ eventType: prefix + type, payload: payload as JsonObject })),
          });
      };
      const did = (label: string, ...facts: StoredFact[]) => wrote(listing(label), "marketplace.listing.", ...facts);
      const registered = (stockLabel: string, ...labels: string[]) =>
        wrote("marketplace.inventory-listing-capacity-" + inv(stockLabel), "marketplace.", [
          "inventory-listings.registered",
          { inventoryItemId: inv(stockLabel), listingIds: labels.map(lst) },
        ]);
      const unlimited = { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null };
      /** Units whose fees were locked under a schedule: 5 percent and, under all but the first, a fixed part. */
      const lock = (unitCount: number, schedule = 1, price = 10, fixed = schedule === 1 ? 0 : 0.3) => {
        const fee = price * 0.05 + fixed;
        const [amount, net] = [fee, price - fee].map((value) => value.toFixed(2));
        return {
          unitCount,
          terms: {
            marketplaceSalesFeePercentageBps: 500,
            marketplaceSalesFeeFixedAmount: fixed.toFixed(2),
            marketplaceSalesFeeCapAmount: schedule === 1 ? null : "50.00",
            shippingAllowancePercentageBps: 0,
            termsScheduleId: "cts_" + schedule,
            termsAgreementId: null,
            termsResolvedAt: at,
          },
          marketplaceSalesFeeUnitAmount: amount,
          sellerNetUnitAmount: net,
          feeQuoteFingerprint: [price.toFixed(2), amount, net, 0, "cts_" + schedule, ""].join("|"),
        };
      };
      type Lock = ReturnType<typeof lock>;
      /** What an event tells of the units on offer: the newest lock's terms stand for all. */
      const offers = (...feeLocks: Lock[]) => {
        const { terms, unitCount: _, ...quote } = feeLocks.at(-1)!;
        return {
          ...quote,
          shippingAllowancePercentageBps: terms.shippingAllowancePercentageBps,
          termsScheduleId: terms.termsScheduleId,
          termsAgreementId: terms.termsAgreementId,
          termsResolvedAt: terms.termsResolvedAt,
          feeLocks,
          quantityCap: feeLocks.reduce((sum, { unitCount }) => sum + unitCount, 0),
        };
      };
      const measure = {
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        measureVersion: "pm_1",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "measured",
      };
      const created = (label: string, stockLabel: string, feeLocks: Lock[], data: Data = {}): StoredFact => [
        "created",
        {
          listingId: lst(label),
          accountId: "acc_seller",
          inventoryItemId: inv(stockLabel),
          catalogItemId: "cat_1",
          productId: "cat_1::",
          itemLanguageCode: "en",
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          productMeasureSnapshot: measure,
          gradedCard: null,
          storageLocationName: "Main",
          shipFromCode: "AUS",
          shipFromAddress: address,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          ...offers(...feeLocks),
          purchaseLimits: unlimited,
          evidenceRequirements: null,
          evidence: [],
          ...data,
        },
      ];
      const published = (label: string, sellerAccountId = "acc_seller"): StoredFact => [
        "published",
        { listingId: lst(label), sellerAccountId, publishedAt: at },
      ];
      const typedAgain = (...feeLocks: Lock[]): StoredFact => [
        "quantity-cap-updated",
        { purchaseLimits: unlimited, ...offers(...feeLocks) },
      ];
      /** A listing on sale of an item with `total` in stock, which it is the only one to sell. */
      const alone = async (label: string, total: number, feeLocks: Lock[], data: Data = {}, ...facts: StoredFact[]) => {
        const accountId = (data.accountId as string | undefined) ?? "acc_seller";
        await did(label, created(label, label, feeLocks, data), published(label, accountId), ...facts);
        await registered(label, label);
        await stocked(label, total, accountId);
      };

      // The supply projection both sides read holds and stock from.
      const supplies = async () => {
        for (const [db, c] of [
          [native, control],
          [inc, otherControl],
        ] as const)
          await leased(
            c,
            "listing-quantity-supply",
            (ctx) => incumbent(db, stores).supply.runOnce({ ...ctx, settleIdleCheckpoints: true }),
            "projection-group:marketplace." + supplyProjection,
          );
      };
      const ts = (db = inc, c = otherControl) =>
        leased(c, "listing-quantity-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, stores).group).runOnce({
            ...ctx,
            settleIdleCheckpoints: true,
          }),
        );
      const reached = async (db: PgQueryable) =>
        [...(await checkpoints(db)), ...(await checkpoints(db, saleProjection))].map(({ owner: _, ...row }) => row);
      /** The incumbent runs its two subscriptions at once, so a reservation may wait for its order until a later pass. */
      const follows = async (db = inc, c = otherControl, until = native) => {
        for (let i = 0; i < 6; i++) {
          await ts(db, c).catch(() => undefined);
          if (JSON.stringify(await reached(db)) === JSON.stringify(await reached(until))) return;
        }
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const) {
        await leased(c, "listing-quantity-setup", (ctx) => rebuildProjectionGroup(incumbent(db, stores).group, ctx));
        await leased(
          c,
          "listing-quantity-setup",
          (ctx) => rebuildProjectionGroup(incumbent(db, stores).sales, ctx),
          saleLease,
        );
      }

      async function parity() {
        expect(await ordersKept(native)).toEqual(await ordersKept(inc));
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await predicates(native)).toEqual(await predicates(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await reached(native)).toEqual(await reached(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      /** Each listing's units by schedule, and "on" or what keeps it off sale. */
      const shows = async (...labels: string[]) => {
        const stood = new Map<string, { units: string; standing: string }>();
        for (const event of await events(native)) {
          const data = JSON.parse(event.payload) as {
            reason?: string;
            reasonBeforeSold?: string;
            inventoryCapacityRecoveryBlock?: string;
            feeLocks?: Lock[];
          };
          const now = stood.get(event.stream_id) ?? { units: "", standing: "draft" };
          const locks = data.feeLocks?.map(({ unitCount, terms }) => unitCount + "@" + terms.termsScheduleId.slice(4));
          const kind = event.event_type.replace("marketplace.listing.", "");
          if (kind === "published") now.standing = "on";
          if (kind === "withdrawn" || kind === "operator-unlisted") now.standing = kind;
          if (kind === "paused")
            now.standing = [data.reason, data.reasonBeforeSold, data.inventoryCapacityRecoveryBlock]
              .filter(Boolean)
              .join(" over ");
          else if (locks && kind !== event.event_type) now.units = locks.join("+");
          stood.set(event.stream_id, now);
        }
        return labels.map((label) => {
          const now = stood.get(listing(label));
          return now && now.units + " " + now.standing;
        });
      };
      const system = async () =>
        (await events(native)).filter((event) => event.performed_by_user_id === "usr_marketplace_system").length;
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
        return receipt;
      };
      await withProbe(config, passwords, async (probe) => {
        const both = async (tag: string) => {
          await supplies();
          note(tag, await probe());
          await follows();
          await parity();
        };
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          const settled = (step: string) =>
            step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
          for (let i = 0; i < 8 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        const incumbentSync = async () => {
          let settled = "completed";
          // Its two subscriptions replay at once, so a reservation can wait for its order here too.
          for (let i = 0; i < 6; i++) {
            settled = "completed";
            await leased(otherControl, "listing-quantity-incumbent", (ctx) =>
              syncProjectionGroup(incumbent(inc, stores).group, ctx),
            ).catch((error: unknown) => {
              settled = error instanceof Error ? error.message : "rejected";
            });
            if (!settled.includes(" waits: ")) break;
          }
          return settled;
        };
        const retryIncumbent = async (checkpoint: string, stream: string) =>
          String(
            (
              await leased(otherControl, "listing-quantity-incumbent", (ctx) =>
                incumbent(inc, stores)
                  .group.subscriptionRunners.find((r) => r.checkpointKey === checkpoint)!
                  .retryBlockedStream(stream, ctx),
              )
            ).state,
          );

        // A sale from before the quantities were first counted uses up nothing, and
        // its order gives nothing back.
        await stored(inventory, "inventory.storage-location-loc_1", "inventory.storage-location.created", {
          storageLocationId: "loc_1",
          accountId: "acc_seller",
          name: "Main",
          shipFromCode: "AUS",
          shipFromAddress: address,
        });
        await alone("Z", 5, [lock(5)]);
        await sells("z", ["Z", "Z", 2]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const started = new Date().toISOString();
        for (const db of [native, inc])
          await db.query("UPDATE marketplace_listing_quantity_start SET started_at=$1", [started]);
        await both("z");
        await cancels("z", "Z");
        await both("z-back");
        expect(await shows("Z")).toEqual(["5@1 on"]);
        expect(await system()).toBe(0);
        console.info("z: sales from before the start");

        // An order takes the newest units first, once, however often its reservation
        // is told of. More than is left sells the listing out, and an order after that
        // takes nothing. The command leaves a fact's trace behind.
        await alone("A", 20, [lock(3), lock(2, 2)]);
        await sells("a1", ["A", "A", 1]);
        await both("a");
        expect(await shows("A")).toEqual(["3@1+1@2 on"]);
        await sells("a2", ["A", "A", 1], ["A", "A", 1]);
        await confirmed("a1", "A", {
          trace: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" },
        });
        await both("a-more");
        expect(await shows("A")).toEqual(["2@1 on"]);
        await sells("a3", ["A", "A", 5]);
        await both("a-out");
        expect(await shows("A")).toEqual(["2@1 quantity-sold"]);
        const sold = await system();
        await sells("a4", ["A", "A", 1]);
        await confirmed("a3", "A");
        await cancels("a4", "A");
        await both("a-after");
        expect(await system()).toBe(sold);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toEqual([]);
        console.info("a: orders use up a quantity, newest units first");

        // A cancelled order gives its units back once, at the terms they were locked
        // under and the price of now. Units on the newest lock's terms join it.
        await alone("B", 9, [lock(2), lock(2, 2)]);
        await sells("b1", ["B", "B", 3]);
        await alone("C", 9, [lock(3, 2)]);
        await sells("c1", ["C", "C", 1]);
        await both("b");
        expect(await shows("B", "C")).toEqual(["1@1 on", "2@2 on"]);
        await did("C", [
          "price-updated",
          { priceAmount: "20.00", priceCurrencyCode: "USD", ...offers(lock(2, 2, 20)) },
        ]);
        await cancels("b1", "B");
        await cancels("c1", "C", "payment-deadline");
        await both("b-back");
        expect(await shows("B", "C")).toEqual(["2@1+2@2 on", "3@2 on"]);
        const back = await system();
        await released("b1", "B", "payment-deadline");
        await confirmed("b1", "B");
        await both("b-again");
        expect(await system()).toBe(back);
        // Another order's units come back beside units on other terms.
        await sells("b2", ["B", "B", 2]);
        await both("b-sold");
        await did("B", typedAgain(lock(2), lock(1, 3)));
        await cancels("b2", "B");
        await both("b-beside");
        expect(await shows("B")).toEqual(["2@1+1@3+2@2 on"]);
        console.info("b: a cancelled order gives back what it took");

        // What a listing goes on with once units come back: on sale where stock alone
        // kept it off, else the pause it had. Removal counts as its seller's pause, and
        // one that still lacks something says what. Without a price nothing returns.
        await wrote("marketplace.seller-listing-availability-acc_away", "marketplace.seller-listing-availability.", [
          "disabled",
          {
            accountId: "acc_away",
            reasonCategory: null,
            availableAgainOn: null,
            availableAgainAt: null,
            disabledAt: at,
          },
        ]);
        await alone("D1", 3, [lock(1)]);
        await alone("D2", 3, [lock(1)], {}, ["paused", { reason: "seller" }]);
        await alone("D3", 3, [lock(1)], {}, [
          "operator-unlisted",
          {
            listingEnforcement: {
              version: 1,
              listingEnforcementActionId: "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV",
              accountId: "acc_seller",
              occurredAt: at,
              source: "operator-unlist",
              sourceActionId: "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            },
          },
        ]);
        await alone("D4", 1, [lock(1)]);
        await alone("D5", 3, [lock(1)], { accountId: "acc_away" });
        await alone("D6", 3, [lock(1)], { productMeasureSnapshot: null });
        await alone("D7", 3, [lock(1)], { priceAmount: null, priceCurrencyCode: null });
        const kept = ["D1", "D2", "D3", "D4", "D5", "D6", "D7"];
        await both("c");
        for (const label of kept) await sells("c-" + label, [label, label, 1]);
        await both("c-out");
        expect(await shows(...kept)).toEqual([
          "1@1 quantity-sold",
          "1@1 quantity-sold over seller",
          "1@1 quantity-sold over seller",
          "1@1 quantity-sold",
          "1@1 quantity-sold",
          "1@1 quantity-sold",
          "1@1 quantity-sold",
        ]);
        for (const label of kept) await cancels("c-" + label, label);
        await both("c-back");
        expect(await shows(...kept)).toEqual([
          "1@1 on",
          "1@1 seller",
          "1@1 seller",
          "1@1 on",
          "1@1 inventory-capacity over seller-away",
          "1@1 inventory-capacity over shipping-measure-missing",
          "1@1 quantity-sold",
        ]);
        console.info("c: what a sold-out listing goes on with");

        // Two listings of one item: an order takes from both under one reservation, a
        // shortage takes one off sale until the other's sale is counted, and returned
        // units that another listing offers by now stay away or wait for stock.
        const beside = async (stockLabel: string, total: number, ...sides: (readonly [string, number])[]) => {
          for (const [label, cap] of sides) await did(label, created(label, stockLabel, [lock(cap)]), published(label));
          await registered(stockLabel, ...sides.map(([label]) => label));
          await stocked(stockLabel, total);
        };
        await beside("S", 5, ["E", 2], ["F", 3]);
        await beside("T", 4, ["G", 2], ["H", 2]);
        await beside("V", 6, ["J", 3], ["K", 3]);
        await beside("Y", 4, ["M", 2], ["N", 2]);
        await sells("d1", ["E", "S", 1], ["F", "S", 1]);
        await sells("d2", ["G", "T", 2]);
        await sells("d3", ["J", "V", 2]);
        await sells("d4", ["M", "Y", 2], ["B", "B", 1]);
        await both("d");
        expect(await shows("E", "F", "G", "H", "J", "K", "M", "N")).toEqual([
          "1@1 on",
          "2@1 on",
          "2@1 quantity-sold",
          "2@1 on",
          "1@1 on",
          "3@1 on",
          "2@1 quantity-sold",
          "2@1 on",
        ]);
        await did("K", typedAgain(lock(4)));
        await did("N", typedAgain(lock(4)));
        await cancels("d2", "T");
        await cancels("d3", "V");
        await cancels("d4", "Y");
        await both("d-back");
        expect(await shows("G", "H", "J", "K", "M", "N")).toEqual([
          "2@1 on",
          "2@1 on",
          "2@1 on",
          "4@1 on",
          "2@1 inventory-capacity",
          "4@1 on",
        ]);
        await sells("d5", ["J", "V", 1]);
        await both("d-again");
        await did("K", typedAgain(lock(5)));
        await cancels("d5", "V");
        await both("d-full");
        expect(await shows("J", "K")).toEqual(["1@1 on", "5@1 on"]);
        console.info("d: listings beside each other");

        // One that waits for photos sells on its seller's channels. Units that come back have to fit beside the
        // item's others, whichever of them waits, and one that was sold out waits for stock where they do not.
        const waits = async (...labels: string[]) => {
          for (const label of labels) await did(label, ["paused", { reason: "photos-missing" }]);
        };
        await alone("M1", 4, [lock(4)]);
        await beside("M2", 4, ["M2", 2], ["M3", 2]);
        await beside("M4", 4, ["M4", 2], ["M5", 2]);
        await beside("M6", 6, ["M6", 3], ["M7", 3]);
        await beside("M8", 6, ["M8", 3], ["M9", 3]);
        await waits("M1", "M2", "M4", "M6", "M8");
        await sells("m1", ["M1", "M1", 1]);
        await sells("m2", ["M2", "M2", 2]);
        await sells("m3", ["M4", "M4", 2]);
        await sells("m4", ["M7", "M6", 2]);
        await sells("m5", ["M8", "M8", 2]);
        await both("m");
        const waiting = ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9"];
        expect(await shows(...waiting)).toEqual([
          "3@1 photos-missing",
          "2@1 quantity-sold over photos-missing",
          "2@1 on",
          "2@1 quantity-sold over photos-missing",
          "2@1 on",
          "3@1 photos-missing",
          "1@1 on",
          "1@1 photos-missing",
          "3@1 on",
        ]);
        for (const label of ["M5", "M6", "M9"]) await did(label, typedAgain(lock(4)));
        for (const [order, stockLabel] of [
          ["m1", "M1"],
          ["m2", "M2"],
          ["m3", "M4"],
          ["m4", "M6"],
          ["m5", "M8"],
        ] as const)
          await cancels(order, stockLabel);
        await both("m-back");
        expect(await shows(...waiting)).toEqual([
          "4@1 photos-missing",
          "2@1 photos-missing",
          "2@1 on",
          "2@1 inventory-capacity",
          "4@1 on",
          "4@1 photos-missing",
          "2@1 on",
          "2@1 photos-missing",
          "4@1 on",
        ]);
        console.info("m: listings that wait for photos");

        // Nothing is used up of a listing that follows stock, is withdrawn, sells on a
        // channel only or was never created, nor by a line without a listing. A release
        // for another reason gives nothing back. A listing its item's registry misses is
        // registered, and an order's first record stands.
        await alone("R", 9, [lock(3)], { followsStock: true });
        await alone("Q", 9, [lock(3)], {}, ["withdrawn", {}]);
        await alone("P", 9, [lock(3)], {
          schemaVersion: 2,
          publicationScope: "channel-only",
          nativeVisibility: "disabled",
          nativeFeeState: "not-enrolled",
          marketplaceSalesFeeUnitAmount: null,
          sellerNetUnitAmount: null,
          shippingAllowancePercentageBps: 0,
          termsScheduleId: null,
          termsAgreementId: null,
          termsResolvedAt: null,
          feeQuoteFingerprint: null,
          feeLocks: [],
        });
        await did("X", created("X", "X", [lock(3)]), published("X"));
        await stocked("X", 9);
        await sells("e1", ["R", "R", 1], ["Q9", "R", 1], [null, "R", 1]);
        await sells("e2", [null, "R", 1]);
        await sells("e3", ["Q", "Q", 1]);
        await sells("e4", ["P", "P", 1]);
        await sells("e5", ["X", "X", 1]);
        await sells("e6", ["Z", "Z", 1]);
        await cancels("e6", "Z", "manual");
        await ordered("e7", [["Z", "Z", 1]]);
        await ordered("e7", [["Z", "Z", 3]]);
        await held("e7", "Z", 1);
        await confirmed("e7", "Z");
        await both("e");
        expect(await shows("R", "Q", "P", "X", "Z")).toEqual(["3@1 on", "3@1 withdrawn", " on", "2@1 on", "3@1 on"]);
        console.info("e: what no order uses up");

        // A reservation waits for its order, for the hold and for the hold's end, each
        // without a quarantine.
        await alone("W", 20, [lock(12)]);
        await both("w");
        const waits = async (tag: string) => {
          const before = [await events(native), await ordersKept(native)];
          note(tag, await probe());
          expect([await events(native), await ordersKept(native)]).toEqual(before);
          expect((await quarantine(native)).poison).toEqual([]);
        };
        await held("w1", "W", 1);
        await confirmed("w1", "W");
        await supplies();
        await waits("w-order");
        await ordered("w1", [["W", "W", 1]]);
        await both("w-ordered");
        await ordered("w3", [["W", "W", 1]]);
        await both("w-recorded");
        await held("w3", "W", 1);
        await confirmed("w3", "W");
        await waits("w-hold");
        await both("w-held");
        await released("w3", "W", "order-cancelled");
        await supplies();
        await waits("w-end");
        await freed("w3", "W", "order-cancelled");
        await both("w-ended");
        expect(await shows("W")).toEqual(["11@1 on"]);
        console.info("w: what a reservation waits for");

        // Hand the leased checkpoints to the incumbent on the native target and back.
        const before = await token(control);
        await sells("i1", ["W", "W", 1]);
        await supplies();
        for (let i = 0; i < 4; i++) {
          await ts(native, control).catch(() => undefined);
          await ts().catch(() => undefined);
        }
        await parity();
        expect(await shows("W")).toEqual(["10@1 on"]);
        expect(BigInt(await token(control))).toBeGreaterThan(BigInt(before));
        for (const row of await checkpoints(native)) expect(row.owner).toBe("listing-quantity-incumbent");
        const handedBack = await token(control);
        await cancels("i1", "W");
        await sells("i2", ["W", "W", 2]);
        await both("i");
        expect(await shows("W")).toEqual(["9@1 on"]);
        expect(BigInt(await token(control))).toBeGreaterThan(BigInt(handedBack));
        for (const row of await checkpoints(native)) expect(row.owner).toBe("listing-quantity-native");
        console.info("i: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker replays every fact, which takes and returns nothing
        // again, and so does an operator's rebuild.
        const lost = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=ANY($1::text[])", [
              keys,
            ]);
        };
        const settled = [await events(native), await ordersKept(native)];
        await lost();
        note("f-steps", await recoverUntilSettled());
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("g-steps", await recoverUntilSettled(await probe({ step: "rebuild" })));
        expect([await events(native), await ordersKept(native)]).toEqual(settled);
        note("g-after", await probe());
        console.info("f, g: a replay and an operator's rebuild take and return nothing again");

        // The ledger write after the appends fails: the listing's event, its item's
        // registry and the checkpoint roll back with it.
        await sells("j1", ["W", "W", 1]);
        await supplies();
        const unapplied = await events(native);
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await events(native)).toEqual(unapplied);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        await both("j-again");
        expect(await shows("W")).toEqual(["8@1 on"]);
        console.info("j: a sale is counted with its checkpoint or not at all");

        // A value no command writes stops the native group and quarantines nothing.
        await ordered("s1", [["W", "W", { units: 1 }]]);
        note("s", await probe());
        expect((await quarantine(native)).poison).toEqual([]);
        await stores.orders.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{lines,0,quantity}','1') WHERE stream_id='ordering.order-s1'`,
        );
        await held("s1", "W", 1);
        await confirmed("s1", "W");
        await both("s-corrected");
        expect(await shows("W")).toEqual(["7@1 on"]);
        console.info("s: a value this port does not bind stalls without a quarantine");

        // What the incumbent refuses quarantines the reservation's stream on both sides:
        // an order for no units, an item Marketplace has no stock of, fee locks that miss
        // some units, and a price below the fees of units that come back.
        await did("1", created("1", "gone", [lock(3)]), published("1"));
        await alone("2", 9, [lock(1)], { quantityCap: 5 });
        await alone("3", 9, [lock(3, 4, 10, 5)]);
        await sells("r3", ["3", "3", 1]);
        await both("r");
        await did("3", ["price-updated", { priceAmount: "4.00", priceCurrencyCode: "USD", ...offers(lock(2, 1, 4)) }]);
        await cancels("r3", "3");
        await sells("r0", ["W", "W", 0]);
        await sells("r1", ["1", "W", 1]);
        await sells("r2", ["2", "2", 3]);
        await both("r-refused");
        expect(await shows("1", "2", "3")).toEqual(["3@1 on", "1@1 on", "2@1 on"]);
        const refused = [
          reservation("r0", "W"),
          reservation("r1", "W"),
          reservation("r2", "2"),
          reservation("r3", "3"),
        ];
        const quarantined = async () =>
          (await quarantine(native)).blocked.filter((row) => row.state === "blocked").map((row) => row.stream_id);
        expect(await quarantined()).toEqual(refused);
        // Once the item is there, a retry applies the sale and what it deferred.
        await stocked("gone", 9);
        await cancels("r1", "W");
        await both("r-deferred");
        for (const stream of [refused[0]!, refused[1]!, reservation("w1", "W")]) {
          note("r-retry-" + stream.slice(22), await probe({ retry: stream, checkpoint: keys[1] }));
          note("r-retry-incumbent-" + stream.slice(22), await retryIncumbent(keys[1], stream));
        }
        await parity();
        expect(await shows("1")).toEqual(["3@1 on"]);
        expect(await quarantined()).toEqual(refused.filter((stream) => stream !== refused[1]));
        // An order without its reservations blocks its own stream.
        await ordered("r5", [["W", "W", 1]], { reservationRequests: undefined });
        await both("r-order");
        expect(await quarantined()).toContain("ordering.order-r5");
        console.info("r: refusals quarantine the same streams; a retry applies the fact and what it deferred");

        // A lost recovery marker with blocked streams.
        await lost();
        note("x-steps", await recoverUntilSettled());
        note("x-incumbent", await incumbentSync());
        note("x-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("x: replay with blocked streams settles the same on both");

        // The other reaction: what a channel sells leaves the quantity too, once, and
        // the listing's own orders and sales don't count as its seller setting it.
        const tsSales = (db = inc, c = otherControl) =>
          leased(
            c,
            "listing-quantity-incumbent",
            (ctx) =>
              createProjectionGroupWorkerRunner(incumbent(db, stores).sales).runOnce({
                ...ctx,
                settleIdleCheckpoints: true,
              }),
            saleLease,
          );
        const salesBoth = async (tag: string) => {
          await supplies();
          note(tag, await probe({ sales: true }));
          await tsSales();
          await parity();
        };
        const adjusted = (stockLabel: string, quantityDelta: unknown, data: Data = {}, extra?: object) =>
          stored(
            inventory,
            "inventory.item-" + inv(stockLabel),
            "inventory.item.adjusted",
            { itemId: inv(stockLabel), quantityDelta, reason: "channel", ...data },
            extra,
          );
        const channelSold = (sale: string, stockLabel: string, label: string, units: number, soldAt?: string) =>
          adjusted(stockLabel, -units, {
            channelSale: {
              saleId: "inventory.external-channel-sale-v1-" + sale,
              listingId: lst(label),
              ...(soldAt === undefined ? {} : { soldAt }),
            },
          });
        const moment = async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const now = new Date().toISOString();
          await new Promise((resolve) => setTimeout(resolve, 10));
          return now;
        };
        const early = await moment();
        await alone("4", 20, [lock(4), lock(2, 2)]);
        const listedAt = await moment();
        await channelSold("n1", "4", "4", 1);
        await channelSold("n1", "4", "4", 1);
        await channelSold("n2", "4", "4", 1, early);
        await adjusted("4", -1);
        await adjusted("4", 1, {
          channelSale: { saleId: "inventory.external-channel-sale-v1-n3", listingId: lst("4") },
        });
        await salesBoth("n");
        expect(await shows("4")).toEqual(["4@1+1@2 on"]);
        await channelSold("n4", "4", "4", 2, listedAt);
        await salesBoth("n-late");
        expect(await shows("4")).toEqual(["3@1 on"]);
        await did("4", typedAgain(lock(3)));
        await channelSold("n5", "4", "4", 1, listedAt);
        await channelSold("n6", "4", "4", 1);
        await adjusted("4", -1, {
          channelSale: { saleId: "inventory.external-channel-sale-v1-n7", listingId: lst("4"), soldAt: null },
        });
        await salesBoth("n-typed");
        expect(await shows("4")).toEqual(["1@1 on"]);
        console.info("n: channel sales use up a quantity unless it was typed after them");

        // Beside another listing of the item: a sale that sells one out puts back the
        // other, which its missing stock took off sale. Nothing is taken from a listing
        // that follows stock or was never created.
        await beside("O", 4, ["5", 2], ["6", 2]);
        await alone("7", 9, [lock(3)], { followsStock: true });
        await channelSold("o1", "O", "5", 3);
        await channelSold("o2", "7", "7", 1);
        await channelSold("o3", "7", "Q9", 1);
        await salesBoth("o");
        expect(await shows("5", "6", "7")).toEqual(["2@1 quantity-sold", "2@1 on", "3@1 on"]);
        console.info("o: what else a channel sale does");

        // A sale waits for its stock, without a quarantine.
        await channelSold("p1", "7", "7", 1);
        await channelSold("p2", "4", "4", 1);
        const unsold = await events(native);
        note("p", await probe({ sales: true }));
        expect(await events(native)).toEqual(unsold);
        const blockedSales = async () =>
          (await quarantine(native)).blocked
            .filter((row) => row.projection_key === saleKey && row.state === "blocked")
            .map((row) => row.stream_id);
        expect(await blockedSales()).toEqual([]);
        await salesBoth("p-supplied");
        expect(await shows("4")).toEqual(["1@1 quantity-sold"]);
        console.info("p: a sale waits for its stock");

        // Handed to the incumbent on the native target and back, then replayed.
        await did("4", typedAgain(lock(5)), published("4"));
        await channelSold("q1", "4", "4", 1);
        await supplies();
        await tsSales(native, control);
        await tsSales();
        await parity();
        for (const row of await checkpoints(native, saleProjection))
          expect(row.owner).toBe("listing-quantity-incumbent");
        await channelSold("q2", "4", "4", 1);
        await salesBoth("q");
        expect(await shows("4")).toEqual(["3@1 on"]);
        const unmoved = await events(native);
        const lostSales = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [saleKey]);
        };
        const recoverSales = async (first?: string) => {
          const steps = first ? [first] : [];
          for (let i = 0; i < 8 && !/^(current|completed|recovery )/u.test(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ sales: true, step: "recover" }));
          return steps.join(",");
        };
        const syncSales = async () => {
          let ended = "completed";
          await leased(
            otherControl,
            "listing-quantity-incumbent",
            (ctx) => syncProjectionGroup(incumbent(inc, stores).sales, ctx),
            saleLease,
          ).catch((error: unknown) => {
            ended = error instanceof Error ? error.message : "rejected";
          });
          return ended;
        };
        await lostSales();
        note("q-steps", await recoverSales());
        note("q-incumbent", await syncSales());
        await parity();
        expect(await generation(native, saleProjection)).toEqual(await generation(inc, saleProjection));
        note("q-rebuilt", await recoverSales(await probe({ sales: true, step: "rebuild" })));
        expect(await events(native)).toEqual(unmoved);
        console.info("q: handback, a replay and a rebuild take nothing again");

        // A sale its channel cancelled gives its units back, once: at the terms they were
        // locked under, on sale again where there is stock, not to a quantity its seller
        // has set since, and beside another listing only as many as fit.
        type Change = Awaited<ReturnType<typeof channelSold>>;
        const cancellation = (sale: string) => "inventory.external-channel-sale-cancellation-v1-" + sale;
        const channelCancelled = (sale: string, stockLabel: string, label: string, [change]: Change) =>
          stored(inventory, cancellation(sale), "inventory.external-channel-sale.cancelled", {
            eventVersion: 1,
            saleId: "inventory.external-channel-sale-v1-" + sale,
            accountId: "acc_seller",
            inventoryItemId: inv(stockLabel),
            listingId: lst(label),
            stockChange: { eventId: change!.eventId, globalPosition: String(change!.globalPosition) },
          });
        await alone("U1", 20, [lock(4), lock(2, 2)]);
        await alone("U2", 3, [lock(2)]);
        await alone("U3", 2, [lock(2)]);
        await alone("U4", 9, [lock(3)]);
        await beside("U", 7, ["U5", 3], ["U6", 3]);
        const taken: readonly Parameters<typeof channelCancelled>[] = [
          ["u1", "U1", "U1", await channelSold("u1", "U1", "U1", 3)],
          ["u2", "U2", "U2", await channelSold("u2", "U2", "U2", 2)],
          ["u3", "U3", "U3", await channelSold("u3", "U3", "U3", 2)],
          ["u4", "U4", "U4", await channelSold("u4", "U4", "U4", 1)],
          ["u5", "U", "U5", await channelSold("u5", "U", "U5", 2)],
        ];
        await salesBoth("u");
        const cancelledOnes = ["U1", "U2", "U3", "U4", "U5", "U6"];
        expect(await shows(...cancelledOnes)).toEqual([
          "3@1 on",
          "2@1 quantity-sold",
          "2@1 quantity-sold",
          "2@1 on",
          "1@1 on",
          "3@1 on",
        ]);
        await did("U4", typedAgain(lock(5)));
        for (const sale of taken) await channelCancelled(...sale);
        await salesBoth("u-back");
        expect(await shows(...cancelledOnes)).toEqual([
          "4@1+2@2 on",
          "2@1 on",
          "2@1 inventory-capacity",
          "5@1 on",
          "2@1 on",
          "3@1 on",
        ]);
        const given = await system();
        await channelCancelled(...taken[0]!);
        await salesBoth("u-again");
        expect(await system()).toBe(given);
        console.info("u: a cancelled channel sale gives back what it took");

        // A cancellation waits for the stock change it names, without a quarantine.
        await channelCancelled("v1", "U1", "U1", await adjusted("U1", -1));
        const waiting = await events(native);
        note("v", await probe({ sales: true }));
        expect(await events(native)).toEqual(waiting);
        expect(await blockedSales()).toEqual([]);
        await salesBoth("v-supplied");
        expect(await shows("U1")).toEqual(["4@1+2@2 on"]);
        console.info("v: a cancellation waits for the stock change");

        // An item's stream that stopped at the sale blocks its cancellation alone, and one
        // that stopped later holds nothing. The item is retried first, then the cancellation.
        const retrySales = async (tag: string, label: string, stream: string) => {
          note(tag + "-retry-" + label, await probe({ sales: true, retry: stream }));
          const { state } = await leased(
            otherControl,
            "listing-quantity-incumbent",
            (ctx) => incumbent(inc, stores).sales.subscriptionRunners[0]!.retryBlockedStream(stream, ctx),
            saleLease,
          );
          note(tag + "-retry-incumbent-" + label, String(state));
        };
        await did("U8", created("U8", "absent", [lock(3)]), published("U8"));
        const [counted, uncounted] = [await channelSold("y1", "U1", "U1", 1), await channelSold("y2", "U1", "U8", 1)];
        await channelCancelled("y1", "U1", "U1", counted);
        await channelCancelled("y2", "U1", "U8", uncounted);
        await salesBoth("y");
        const item = "inventory.item-" + inv("U1");
        expect(await blockedSales()).toEqual([cancellation("y2"), item]);
        expect(await shows("U1", "U8")).toEqual(["4@1+2@2 on", "3@1 on"]);
        await stocked("absent", 9);
        await salesBoth("y-stocked");
        await retrySales("y", "early", cancellation("y2"));
        await parity();
        await retrySales("y", "item", item);
        await parity();
        expect(await shows("U8")).toEqual(["2@1 on"]);
        await retrySales("y", "after", cancellation("y2"));
        await parity();
        expect(await shows("U8")).toEqual(["3@1 on"]);
        expect(await blockedSales()).toEqual([]);
        const allGiven = await events(native);
        await lostSales();
        note("y-steps", await recoverSales());
        note("y-incumbent", await syncSales());
        await parity();
        expect(await events(native)).toEqual(allGiven);
        console.info("y: a cancellation is blocked with its sale and goes on after it");

        // A value no command writes stalls. What the incumbent refuses blocks the
        // item's stream on both sides until a retry finds it mended.
        await adjusted("7", { units: -1 }, { channelSale: { saleId: "s", listingId: lst("7") } });
        note("t", await probe({ sales: true }));
        expect(await blockedSales()).toEqual([]);
        await stores.stock.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{quantityDelta}','-1') WHERE stream_id=$1 AND jsonb_typeof(payload->'quantityDelta')='object'`,
          ["inventory.item-" + inv("7")],
        );
        await did("8", created("8", "missing", [lock(3)]), published("8"));
        await alone("9", 9, [lock(1)], { quantityCap: 5 });
        await channelSold("t1", "7", "8", 1);
        await channelSold("t2", "9", "9", 3);
        await salesBoth("t-refused");
        expect(await blockedSales()).toEqual(["7", "9"].map((label) => "inventory.item-" + inv(label)));
        await stocked("missing", 9);
        await channelSold("t3", "7", "8", 1);
        await salesBoth("t-deferred");
        for (const label of ["7", "9", "4"]) {
          await retrySales("t", label, "inventory.item-" + inv(label));
        }
        await parity();
        expect(await shows("8")).toEqual(["1@1 on"]);
        await lostSales();
        note("t-steps", await recoverSales());
        note("t-incumbent", await syncSales());
        expect(await generation(native, saleProjection)).toEqual(await generation(inc, saleProjection));
        await parity();
        console.info("t: channel sales refused, retried and replayed the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual([
        "z=applied 1:1:0 1004:1:0",
        "z-back=applied 1:0:0 1006:1:0",
        "a=applied 2:1:0 1009:1:0",
        "a-more=applied 3:1:0 1012:2:0",
        "a-out=applied 4:1:0 1014:1:0",
        "a-after=applied 5:1:0 1019:3:0",
        "b=applied 7:2:0 1025:2:0",
        "b-back=applied 7:0:0 1029:2:0",
        "b-again=applied 7:0:0 1031:2:0",
        "b-sold=applied 8:1:0 1033:1:0",
        "b-beside=applied 8:0:0 1035:1:0",
        "c=applied 8:0:0 1042:0:0",
        "c-out=applied 15:7:0 1056:7:0",
        "c-back=applied 15:0:0 1070:7:0",
        "d=applied 19:4:0 1084:5:0",
        "d-back=applied 19:0:0 1090:3:0",
        "d-again=applied 20:1:0 1092:1:0",
        "d-full=applied 20:0:0 1094:1:0",
        "m=applied 25:5:0 1109:5:0",
        "m-back=applied 25:0:0 1119:5:0",
        "e=applied 33:8:0 1139:8:0",
        "w=applied 33:0:0 1140:0:0",
        "w-order=waiting",
        "w-ordered=applied 34:1:0 1142:1:0",
        "w-recorded=applied 35:1:0 1142:0:0",
        "w-hold=waiting",
        "w-held=applied 35:0:0 1144:1:0",
        "w-end=waiting",
        "w-ended=applied 35:0:0 1146:1:0",
        "i=applied 37:1:0 1152:2:0",
        "f-steps=reset,completed 37:37:0 1152:65:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "g-steps=reset,completed 37:37:0 1152:65:0",
        "g-after=applied 37:0:0 1152:0:0",
        "j-refused=page refused",
        "j-again=applied 38:1:0 1154:1:0",
        "s=page refused",
        "s-corrected=applied 39:1:0 1156:1:0",
        "r=applied 40:1:0 1160:1:0",
        "r-refused=applied 43:3:0 1168:4:4",
        "r-deferred=applied 43:0:0 1171:1:4",
        "r-retry-r0-W=still blocked",
        "r-retry-incumbent-r0-W=still-blocked",
        "r-retry-r1-W=resolved",
        "r-retry-incumbent-r1-W=resolved",
        "r-retry-w1-W=already resolved",
        "r-retry-incumbent-w1-W=already-resolved",
        "r-order=applied 39:1:1",
        "x-steps=reset,recovery stalled",
        "x-incumbent=Projection group 'marketplace.marketplace-listing-quantity-reaction' cannot complete rebuild with blocked streams.",
        'x-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "n=applied 1177 5",
        "n-late=applied 1178 1",
        "n-typed=applied 1181 3",
        "o=applied 1186 3",
        "p=waiting",
        "p-supplied=applied 1188 2",
        "q=applied 1190 1",
        "q-steps=reset,completed",
        "q-incumbent=completed",
        "q-rebuilt=reset,completed",
        "u=applied 1200 5",
        "u-back=applied 1205 5",
        "u-again=applied 1206 1",
        "v=waiting",
        "v-supplied=applied 1208 1",
        "y=applied 1212 4",
        "y-stocked=applied 1213 0",
        "y-retry-early=still blocked",
        "y-retry-incumbent-early=still-blocked",
        "y-retry-item=resolved",
        "y-retry-incumbent-item=resolved",
        "y-retry-after=resolved",
        "y-retry-incumbent-after=resolved",
        "y-steps=reset,completed",
        "y-incumbent=completed",
        "t=page refused",
        "t-refused=applied 1217 3",
        "t-deferred=applied 1219 1",
        "t-retry-7=resolved",
        "t-retry-incumbent-7=resolved",
        "t-retry-9=still blocked",
        "t-retry-incumbent-9=still-blocked",
        "t-retry-4=already resolved",
        "t-retry-incumbent-4=already-resolved",
        "t-steps=reset,recovery stalled",
        "t-incumbent=Projection group 'marketplace.marketplace-channel-sale-quantity-reaction' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

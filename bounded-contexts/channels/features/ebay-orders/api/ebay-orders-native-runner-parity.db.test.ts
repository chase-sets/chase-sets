import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as inventoryModule } from "@chase-sets/inventory";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import {
  createChannelsWorkerExternalChannelSaleCanceller,
  createChannelsWorkerExternalChannelSaleRecorder,
} from "../../../support/runtime-support/worker-jobs";
import { buildChannelConnectionProjectionHandlers } from "../../connections/read-model/projection";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import type { ChannelOAuthTokenSet } from "../../credentials/domain/contracts";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { recordEbayLink } from "../../ebay-connection/api/listing-matches";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { startEbayStandIn, type EbayAsked, type EbayReply } from "../../ebay-connection/tests/ebay-stand-in";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { deriveChannelListingId } from "../../listing-composition/domain/canonical";
import { buildChannelConnectionFactsProjectionHandlers } from "../../listing-composition/read-model/facts-projection";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { buildChannelOutboundOperationReactionHandlers } from "../../outbound-sync/integrations/listing-composition";
import { sellerInventoryTenantId } from "../../reconciliation/api/sale-recorder";
import { queueEbayShipment } from "../read-model/shipped";
import { forgetEbayOrders, startEbayListingSales } from "../read-model/store";
import { ebayOrder } from "../tests/ebay-order-fixtures";

const name = "channels_ebay_orders_parity";
const job = "channels-ebay-orders";
const channel = "platform_event_store_commits";
const intervalMs = 60_000;
const roles = [
  "ebay_orders_target_writer",
  "ebay_orders_lease_writer",
  "ebay_orders_inventory_writer",
  "ebay_orders_terminal_writer",
] as const;
// Each side has every database of its own.
const schemas = [
  "ebay_orders_native",
  "ebay_orders_control",
  "ebay_orders_native_inventory",
  "ebay_orders_marketplace",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_inventory",
  "incumbent_marketplace",
] as const;
type Side = Readonly<Record<"channels" | "control" | "stock" | "terminals", PgTransactionalPool>>;
// Made for this run and thrown away with it.
const application = { id: "throwaway-app", secret: randomBytes(24).toString("hex"), ruName: "throwaway-runame" };
const keyring = {
  activeKeyId: "sealed",
  keys: new Map([
    ["sealed", randomBytes(32)],
    [ebaySubjectRootKeyId, randomBytes(32)],
  ]),
};

function configuration() {
  const url = process.env.CHANNELS_EBAY_ORDERS_URL,
    marker = process.env.CHANNELS_EBAY_ORDERS_MARKER,
    binary = process.env.CHANNELS_EBAY_ORDERS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_ORDERS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_orders_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_orders_parity$/u.test(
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
    throw new Error("invalid channels ebay orders fixture");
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
          [name, "channels-ebay-orders-parity:" + marker, roles, major],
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
  const databases = schemas.map((schema) => schemaPool(raw, schema));
  const side = (from: number): Side => ({
    channels: databases[from]!,
    control: databases[from + 1]!,
    stock: databases[from + 2]!,
    terminals: databases[from + 3]!,
  });
  const [native, inc] = [side(0), side(4)];
  for (const { channels: target, control, stock, terminals } of [native, inc]) {
    // Channels' and Inventory's whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, target);
    await bootstrapContextDatabase(inventoryModule, stock);
    await control.query(platformControlPlaneSchemaSql);
    // Of Marketplace's, what says how a request that reserved stock ended.
    await terminals.query(composeModuleSchemaSql({ schemaSql: "" }));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await terminals.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
    await terminals.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
  }
  // The lock on a binding needs UPDATE. None is written.
  await native.channels
    .query(`GRANT SELECT ON channel_connections,channels_connection_credentials,channels_ebay_disconnect_records,channels_channel_listing_links,
          channels_listing_publication_facts,channels_inventory_item_facts,channels_inventory_hold_facts,channel_fulfillment_item_facts,
          channel_order_observations,channels_ebay_listing_stock,
          channel_fulfillment_observations TO ebay_orders_target_writer;
        GRANT SELECT,UPDATE ON channels_ebay_seller_bindings,channels_ebay_order_reads,channels_ebay_shipments,channels_ebay_card_origins TO ebay_orders_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channels_ebay_sale_links TO ebay_orders_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON channels_ebay_order_lines TO ebay_orders_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_order_attention,channel_fulfillment_orders,channel_outbound_lanes,channel_outbound_operations,
          event_store_streams TO ebay_orders_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO ebay_orders_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_orders_target_writer`);
  await native.stock
    .query(`GRANT SELECT,INSERT,UPDATE ON inventory_item_adjustment_idempotency,event_owner_stream_inbound_evidence,event_owner_stream_invalidations,
          event_store_streams TO ebay_orders_inventory_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations TO ebay_orders_inventory_writer;
        GRANT SELECT,INSERT ON event_store_events TO ebay_orders_inventory_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_orders_inventory_writer`);
  await native.terminals.query(`GRANT SELECT ON event_configuration_store_identity TO ebay_orders_terminal_writer;
        GRANT SELECT,UPDATE ON event_request_terminals TO ebay_orders_terminal_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_orders_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_orders_lease_writer`);
  return { native, inc, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Makes each database of the native job's, but for the leases, an exact copy of the incumbent's. */
async function mirror(raw: PgTransactionalPool) {
  await withPgTransaction(raw, async (db) => {
    // A copy needs no triggers, and no order among tables that refer to each other.
    await db.query("SET LOCAL session_replication_role = replica");
    for (const [from, to] of [
      ["incumbent_channels", "ebay_orders_native"],
      ["incumbent_inventory", "ebay_orders_native_inventory"],
      ["incumbent_marketplace", "ebay_orders_marketplace"],
    ]) {
      const tables = await all(
        db,
        `SELECT c.relname AS name,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns
            FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
            WHERE c.relnamespace=$1::text::regnamespace AND c.relkind='r' GROUP BY c.relname`,
        [from],
      );
      await db.query("TRUNCATE " + tables.map(({ name }) => `${to}."${String(name)}"`).join(","));
      for (const { name, columns } of tables)
        await db.query(
          `INSERT INTO ${to}."${String(name)}" (${String(columns)}) OVERRIDING SYSTEM VALUE SELECT ${String(columns)} FROM ${from}."${String(name)}"`,
        );
      const sequences = await all(
        db,
        "SELECT relname AS name FROM pg_class WHERE relnamespace=$1::text::regnamespace AND relkind='S'",
        [from],
      );
      for (const { name } of sequences)
        await db.query(`SELECT setval('${to}."${String(name)}"',last_value,is_called) FROM ${from}."${String(name)}"`);
    }
  });
}

/** What a deployment has: an application, unless it lacks one, and a keyring. */
type Host = Readonly<{ application?: false; keyring?: false; environment?: "production"; wakes?: true }>;

function services({ channels: target, stock, terminals }: Side, host: Host = {}) {
  const { id, secret, ruName } = application;
  const environment = host.environment ?? "sandbox";
  return channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: createChannelsWorkerExternalChannelSaleRecorder(stock, terminals),
    channelSaleCanceller: createChannelsWorkerExternalChannelSaleCanceller(stock, terminals),
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration(environment, id, secret, ruName, true),
    channelCredentialKeyring: host.keyring === false ? null : keyring,
  });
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

/** One run of the incumbent's job, by its own count or what it threw. */
async function incumbent(side: Side, host: Host = {}) {
  const runners = channels.workerJobFactories.createChannelsScheduledReconciliationRunners({
    services: { channels: services(side, host) },
    controlPlane: createPostgresPlatformControlPlane(side.control),
  });
  const [runner, ...others] = runners.filter((runner) => runner.name === job);
  expect(others).toEqual([]);
  expect(runner).toMatchObject({ kind: "job" });
  expect(runner!.leaseName).toBeUndefined();
  try {
    return await leased(side.control, "job:" + job, "ebay-orders-incumbent", async () => {
      const { processed } = await runner!.runOnce({} as never);
      return "processed " + processed;
    });
  } catch (error) {
    return "failed: " + (error instanceof Error ? error.message : "without a reason");
  }
}

const minute = 60_000;
const day = 1440 * minute;
type Order = ReturnType<typeof ebayOrder>;
const usd = (value: string) => ({ value, currency: "USD" });

/** eBay as this job knows it: each seller's orders by either date or all not shipped, and the shipments it took. */
async function startEbay() {
  const sold = new Map<string, readonly Order[]>();
  /** How eBay answers a shipment of an order that it does not take. */
  const refuses = new Map<string, number>();
  let taken: readonly (readonly [order: string, trackingNumber: string])[] = [];
  const ebay = await startEbayStandIn(({ method, url, headers, body }) => {
    const shipped = /^\/sell\/fulfillment\/v1\/order\/([^/]+)\/shipping_fulfillment$/u.exec(url.pathname)?.[1];
    if (shipped !== undefined) {
      const order = decodeURIComponent(shipped);
      const known = taken.filter(([of]) => of === order).map(([, number]) => ({ shipmentTrackingNumber: number }));
      if (method === "GET") return ["known " + order, { gives: { fulfillments: known, total: known.length } }];
      const status = refuses.get(order) ?? 201;
      if (status === 201) taken = [...taken, [order, (JSON.parse(body) as { trackingNumber: string }).trackingNumber]];
      return ["tell " + order, { status }];
    }
    if (url.pathname !== "/sell/fulfillment/v1/order") return undefined;
    const seller = /^Bearer access-for-refresh-([a-z\d-]+)/u.exec(headers.authorization ?? "")?.[1] ?? "nobody";
    const filter = url.searchParams.get("filter") ?? "";
    const [, from, to] = /\[(.+?)\.\.(.+?)\]/u.exec(filter) ?? [];
    const changed = filter.startsWith("lastmodifieddate");
    const dated = (order: Order) => String((changed && order.lastModifiedDate) || order.creationDate);
    const found = (sold.get(seller) ?? []).filter((order) =>
      from && to ? dated(order) >= from && dated(order) <= to : order.orderFulfillmentStatus !== "FULFILLED",
    );
    const offset = Number(url.searchParams.get("offset"));
    const orders = found.slice(offset, offset + Number(url.searchParams.get("limit")));
    const list = from ? (changed ? "changed " : "created ") : "open ";
    return [list + seller, { gives: { total: found.length, ...(orders.length ? { orders } : {}) } }];
  });
  return {
    ...ebay,
    refuses,
    /** What a seller sold there, from now on. */
    sells: (seller: string, ...orders: readonly Order[]) => {
      sold.set(seller, orders);
    },
    taken: () => taken,
    /** Which shipments it has taken, to begin another pass with. */
    took: (known: typeof taken) => {
      taken = known;
    },
  };
}
type Ebay = Awaited<ReturnType<typeof startEbay>>;

/** Requests for orders in the order they came, then each order's shipments in theirs, as five go at once. */
function arranged(asked: readonly EbayAsked[]) {
  const of = ({ about }: EbayAsked) => /\/order\/([^/]+)\/shipping_fulfillment$/u.exec(about)?.[1] ?? "";
  return asked
    .map((request, n) => [of(request), n, request] as const)
    .sort(([a, m], [b, n]) => (a === b ? m - n : a < b ? -1 : 1))
    .map(([, , request]) => request);
}
/** Requests in short. A stretch of orders is given in days before now. */
function sought(asked: readonly EbayAsked[]) {
  const ago = (at: string) => ((Date.now() - Date.parse(at)) / day).toFixed(1);
  const short = arranged(asked).map(({ about, headers }) => {
    const url = new URL(about.slice(about.indexOf(" ") + 1), "http://127.0.0.1");
    const shipped = /\/order\/([^/]+)\/shipping_fulfillment$/u.exec(url.pathname)?.[1];
    if (shipped) return (about.startsWith("GET") ? "known " : "tell ") + decodeURIComponent(shipped);
    const seller = String(headers.authorization).replace("Bearer access-for-refresh-", "");
    const filter = url.searchParams.get("filter") ?? "";
    const [, from, to] = /\[(.+?)\.\.(.+?)\]/u.exec(filter) ?? [];
    const list =
      from && to ? (filter.startsWith("last") ? "changed " : "created ") + ago(from) + ".." + ago(to) : "open";
    const offset = url.searchParams.get("offset");
    return seller + " " + list + (offset === "0" ? "" : " from " + String(offset));
  });
  return short.length > 12 ? short.length + " requests" : short.join(", ");
}

/** When each pass of one side began and ended. */
type Pass = readonly [start: number, end: number];
/** How far from a pass a time lies that it writes or asks with, however long after it began. */
const distances = [
  ...[0, 1, 2, 3, 4, 5, 8, 16, 32, 60].map((minutes) => minutes * minute),
  ...[1, 30, 120].map((days) => -days * day),
];
const instants = /\d{4}-\d\d-\d\dT\d\d(?::|%3A)\d\d(?::|%3A)\d\d(?:\.\d{1,6})?(?:Z|\+00:00)/gu;
/** A text without the times in it, which keep their form where a runtime wrote them, and those times. */
function parted(text: string) {
  const times: number[] = [];
  const plain = text.replace(instants, (at) => {
    times.push(Date.parse(at.replaceAll("%3A", ":")));
    return at.endsWith("Z") ? at.replace(/\d/gu, "0") : "a time";
  });
  return { plain, times };
}
/** Expects the same texts, and each time in them to be the same or as far from the same pass of its own side. */
function alike(
  tag: string,
  [ours, theirs]: readonly [readonly string[], readonly string[]],
  [mine, others]: readonly [readonly Pass[], readonly Pass[]],
) {
  const [a, b] = [ours.map(parted), theirs.map(parted)];
  expect(
    a.map(({ plain }) => plain),
    tag,
  ).toEqual(b.map(({ plain }) => plain));
  const within = (at: number, [start, end]: Pass, distance: number) =>
    at - distance >= start - 5 && at - distance <= end + 5;
  for (const [n, { plain, times }] of a.entries())
    for (const [m, at] of times.entries()) {
      const other = b[n]!.times[m]!;
      if (at === other) continue;
      const placed = mine.some((pass, k) =>
        distances.some((distance) => within(at, pass, distance) && within(other, others[k]!, distance)),
      );
      if (!placed)
        throw new Error(
          tag + ": " + new Date(at).toISOString() + " and " + new Date(other).toISOString() + " in " + plain,
        );
    }
}

// What a store or chance decides. Every other column of every table is compared.
const decided: Readonly<Record<string, readonly string[]>> = {
  event_store_events: ["global_position"],
  channels_ebay_order_reads: ["lease_id"],
};
/** Everything a side holds, with what each runtime makes for itself named by what it is. */
async function kept(side: Side) {
  const named = new Map<string, string>();
  const plain = (text: string) =>
    text
      .replace(/\b(?:evt|ihc)_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
      .replace(/\biaj_[0-9A-HJKMNP-TV-Z]{26}\b/gu, "a claim");
  for (const { id, name } of await all(
    side.stock,
    `SELECT payload->>'collisionId' AS id,'collision '||(payload->>'itemId')||' '||row_number() OVER (PARTITION BY payload->>'itemId'
        ORDER BY global_position) AS name FROM event_store_events WHERE event_type='inventory.hold-collision-recorded'`,
  ))
    named.set(String(id), String(name));
  for (const db of [side.stock, side.channels])
    for (const { id, name } of await all(
      db,
      "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
    ))
      named.set(String(id), plain(String(name)));
  const found: string[] = [];
  for (const database of ["channels", "stock", "terminals"] as const) {
    const db = side[database];
    const tables = await all(
      db,
      "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
    );
    const each = tables.map(({ name }) => {
      const left = (decided[String(name)] ?? []).map((column) => "'" + column + "'").join();
      // The incumbent claims a sale's journal row before it knows that the sale commits.
      const only = name === "inventory_item_adjustment_idempotency" ? " WHERE status='completed'" : "";
      // A cancellation names the position of its own store's stock change, which is looked at on its own.
      const own = name === "event_store_events" ? " #- '{payload,stockChange,globalPosition}'" : "";
      return `SELECT '${String(name)}' AS name,((to_jsonb(t)-ARRAY[${left}]::text[])${own})::text AS row FROM "${String(name)}" t${only}`;
    });
    for (const { name, row } of await all(db, each.join(" UNION ALL ")))
      found.push([database, String(name), plain(String(row))].join(" "));
  }
  // By what they say, and only then by when.
  const rows = found.map((row) => [parted(row), row] as const);
  rows.sort(([a], [b]) =>
    a.plain === b.plain ? (String(a.times) < String(b.times) ? -1 : 1) : a.plain < b.plain ? -1 : 1,
  );
  expect(
    await all(
      side.stock,
      `SELECT told.stream_id FROM event_store_events told WHERE told.payload ? 'stockChange' AND NOT EXISTS (
          SELECT FROM event_store_events change WHERE change.event_id=told.payload->'stockChange'->>'eventId'
            AND change.global_position::text=told.payload->'stockChange'->>'globalPosition')`,
    ),
  ).toEqual([]);
  // One seller's sales reach Inventory one after another.
  const sales = await all(
    side.stock,
    "SELECT stream_id||' '||event_type AS sale FROM event_store_events ORDER BY global_position",
  );
  return [...rows.map(([, row]) => row), ...sales.map(({ sale }) => plain(String(sale)))];
}

const schedule = async (db: PgQueryable) =>
  (
    await all(
      db,
      `SELECT CASE WHEN next_run_at-last_started_at=interval_ms*interval '1 millisecond' THEN 'interval' ELSE 'other' END||
          CASE WHEN last_completed_at>=last_started_at THEN ' completed' ELSE ' unfinished' END AS is
        FROM platform_scheduled_runners WHERE runner_name=$1`,
      [job],
    )
  )
    .map((row) => String(row.is))
    .join();

type Probe = (host?: Host) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  ebay: Ebay,
  work: (probe: Probe, kill: () => void) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-orders-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, inventory, marketplace] = roles.map((role, i) => {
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
      const sealing = JSON.stringify({
        activeKeyId: keyring.activeKeyId,
        keys: [...keyring.keys].map(([keyId, bytes]) => ({ keyId, keyBase64: bytes.toString("base64") })),
      });
      let running: ChildProcess | undefined;
      const probe: Probe = async (host = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          // Longer than the pass, which ends itself.
          timeout: 90_000,
          windowsHide: true,
        });
        running = proc;
        let result = "";
        let complained = false;
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        proc.stderr.on("data", () => {
          complained = true;
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        const { id: client, secret, ruName } = application;
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            inventory,
            marketplace,
            marker: config.marker,
            interval: intervalMs,
            owner: "ebay-orders-native",
            base: ebay.base,
            ...(host.application === false ? {} : { client, secret, ruName }),
            ...(host.keyring === false ? {} : { keyring: sealing }),
            ...(host.wakes ? { wakes: true } : {}),
          }),
        );
        if (!(await done)) throw new Error("channels ebay orders runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        // Counts and fixed codes only: nothing of a seller's or a buyer's.
        if (complained || typeof receipt !== "string" || !/^(?:[a-z ]+|ran \d+ \d+ \d+)$/u.test(receipt))
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe, () => running?.kill("SIGKILL"));
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Whoever connected the sellers before either job ran. */
const context = (account: string) =>
  ({
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: account },
  }) as unknown as EventStoreContext;
const digest = (sku: string) => createHash("sha256").update(sku).digest("hex");
/** Nothing of a buyer's, and no token. */
const secrets = /synthetic-buyer|Synthetic Buyer|x@y\.test|555-0100|1 Test St|access-for-/u;

const config = configuration();
it.skipIf(!config)(
  "reads and ships a seller's eBay orders natively with the incumbent's requests, sales, facts, schedule and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay orders fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [native, inc] as const;
      const passes = new Map<Side, readonly Pass[]>(sides.map((side) => [side, []]));
      /** Whose pass is asking eBay. */
      let asking: Side = native;
      const timed = async <T>(side: Side, work: () => Promise<T>) => {
        const start = Date.now();
        asking = side;
        try {
          return await work();
        } finally {
          passes.set(side, [...passes.get(side)!, [start, Date.now()]]);
        }
      };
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
        // An untraced append's correlation is its first event's id, and a position is the store's own.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        const { firstGlobalPosition, lastGlobalPosition, ...payload } = rest.payload as Record<string, unknown>;
        wakes.push({
          ...rest,
          correlationId: minted ? "event" : rest.correlationId,
          emitted: typeof emittedAt,
          payload,
          span: Number(lastGlobalPosition) - Number(firstGlobalPosition) + 1,
        });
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

      const began = Date.now();
      /** A time of the fixture's own, the same on both sides. */
      const ago = (minutes: number) => new Date(began - minutes * minute);
      const sold = (orderId: string, minutes: number, changes: Parameters<typeof ebayOrder>[1] = {}) =>
        ebayOrder(orderId, { creationDate: ago(minutes).toISOString(), ...changes });
      /** These orders, with others of theirs as they are now. */
      const changed = (orders: readonly Order[], ...now: readonly Order[]) => [
        ...orders.filter(({ orderId }) => !now.some((order) => order.orderId === orderId)),
        ...now,
      ];
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side.channels.query(sql, values);
      };
      /** Something that happens to each side between two passes. */
      const everywhere = async (work: (side: Side) => Promise<unknown>) => {
        for (const side of sides) await timed(side, () => work(side));
      };
      /** What was arranged for the incumbent is so for the native job too. */
      const copy = async () => {
        await mirror(pools.admin);
        passes.set(native, passes.get(inc)!);
      };

      /** Each seller's Connection. */
      const sellers = new Map<string, string>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      const idsOf = (names: readonly string[]) => names.map((seller) => sellers.get(seller));
      /** The seller signs in at eBay, allows their orders to be read or not, and sells from one place of theirs. */
      const connected = async (seller: string, { orders = true, host = {} as Host } = {}) => {
        const account = "acc_" + seller;
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const ebayConnection = services(inc, host).ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(account, orders);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection.callback(account, state, "code", context(account));
        sellers.set(seller, connectionId);
        const { channels: db } = inc;
        const eventStore = createPostgresEventStore({ pool: db });
        const storageLocationAuthority: Parameters<typeof createEbaySellerSetupRuntime>[0]["storageLocationAuthority"] =
          {
            resolve: async (input) => ({ ...input, revision: 1, status: "active" }),
          };
        const setups = { db, eventStore, ebayConnection, read: setupRead, storageLocationAuthority };
        await createEbaySellerSetupRuntime(setups).select(targetOf(seller), choice(0), context(account));
        const kept = [buildChannelConnectionProjectionHandlers(db), buildChannelConnectionFactsProjectionHandlers(db)];
        for (const event of await eventStore.readStream({ streamId: "channels.connection-" + connectionId }))
          for (const handlers of kept) await handlers[event.eventType]?.(toTransportEvent(event));
      };
      type Sells = Readonly<{
        listing?: string;
        item?: string;
        sku?: string;
        /** How many of it Inventory has. */
        total?: number;
        /** How long ago the seller's count began, and had read eBay's quantities. */
        counted?: number;
        sales?: number;
        /** Where it is, as Channels knows it. */
        place?: string | null;
        account?: string;
        /** Where Inventory has it. Null where Inventory never heard of it. */
        held?: string | null;
        /** False while Channels has not heard of the item. */
        heard?: boolean;
        title?: string | null;
      }>;
      /** One listing of a seller's whose stock is managed here. */
      const sells = async (seller: string, given: Sells = {}) => {
        const { accountId, connectionId } = targetOf(seller);
        const { listing = "123", item = "item-" + seller, sku = "test", total = 10, counted = 120, sales = 60 } = given;
        const { place = "storage-1", account = accountId, heard = true, title = "Card " + item } = given;
        const { held = "storage-1" } = given;
        const listingId = "listing " + connectionId + " " + listing;
        const { channels: db, stock } = inc;
        if (held !== null)
          await createPostgresEventStore({ pool: stock }).appendToStream({
            streamId: "inventory.item-" + item,
            expectedVersion: "no_stream",
            context: {
              tenantId: sellerInventoryTenantId,
              audit: { performedByUserId: "usr_seller", forAccountId: accountId },
            } as EventStoreContext,
            events: [
              {
                eventType: "inventory.item.created",
                payload: {
                  itemId: item,
                  accountId,
                  catalogItemId: "catalog-1",
                  productId: "catalog-1::raw",
                  selectedOptions: [],
                  gradedCard: null,
                  storageLocationId: held,
                  totalQuantity: total,
                  acquisitionCostAmount: null,
                  acquisitionCostCurrencyCode: null,
                  acquisitionOccurrence: { kind: "unknown" },
                },
              },
            ],
          });
        if (heard)
          await db.query(
            `INSERT INTO channels_inventory_item_facts
              (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
              VALUES ($1,$2,'catalog-1',$3,$4,$5,1)`,
            [item, account, place, total, ago(200)],
          );
        await db.query(
          "INSERT INTO channel_fulfillment_item_facts (item_id,account_id,product_id) VALUES ($1,$2,'catalog-1::raw')",
          [item, accountId],
        );
        await db.query(
          `INSERT INTO channels_listing_publication_facts
            (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
              selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
            VALUES ($1,$2,$3,'catalog-1','15.00','USD',10,'[]','','active',$4,$5,1)`,
          [listingId, accountId, item, title, ago(200)],
        );
        const link = {
          accountId,
          connectionId,
          externalListingId: listing,
          variation: digest(sku),
          listingId,
          inventoryItemId: item,
          countedFrom: ago(counted),
          salesFrom: ago(sales),
          soldBefore: 0,
        };
        await withPgTransaction(db, (tx) => startEbayListingSales(tx, link, ago(0).toISOString()));
        return link;
      };
      /** Nobody's orders are read, and no shipment is told of, until they are due again. */
      const rest = async () => {
        const tomorrow = [new Date(Date.now() + day)];
        await onBoth("UPDATE channels_ebay_order_reads SET due_at=$1,lease_id=NULL,lease_until=NULL", tomorrow);
        await onBoth("UPDATE channels_ebay_shipments SET due_at=$1 WHERE due_at IS NOT NULL", tomorrow);
      };
      /** These sellers' orders are due, as if ten minutes had passed since the last read. */
      const later = (...names: string[]) =>
        onBoth(
          `UPDATE channels_ebay_order_reads SET due_at=$2,read_through=CASE WHEN read_through IS NOT NULL THEN $2::timestamptz END
            WHERE connection_id=ANY($1::text[])`,
          [idsOf(names), new Date(Date.now() - 10 * minute)],
        );
      const answered = (seller: string, orderId: string, outcome: "handled" | "record") =>
        everywhere((side) =>
          services(side).ebayOrders.answerOrder(targetOf(seller), { orderId, lineItemId: orderId + "-line", outcome }),
        );
      /** Gives a seller an access token that is theirs for so many seconds yet. */
      const supply = async (side: Side, seller: string, accessToken: string, seconds: number) => {
        const [held] = await all(
          side.channels,
          "SELECT token_generation::int AS generation FROM channels_connection_credentials WHERE connection_id=$1",
          [targetOf(seller).connectionId],
        );
        const generation = Number(held!.generation);
        const { withCurrentCredential } = services(side).ebayConnection!;
        await withCurrentCredential(targetOf(seller), generation, async (db, envelope, before) => {
          const now = Date.now();
          const tokens: ChannelOAuthTokenSet = {
            ...before,
            accessToken,
            issuedAt: new Date(now - 7_200_000).toISOString(),
            accessExpiresAt: new Date(now + seconds * 1000).toISOString(),
          };
          await createChannelCredentialRuntime(keyring).supersede(db, envelope, tokens, new Date(now).toISOString());
        });
      };
      /** A package with one order of a seller's in it, which eBay is to hear of. */
      const ships = (
        seller: string,
        order: string,
        given: Partial<Pick<Parameters<typeof queueEbayShipment>[1], "carrier" | "trackingNumber" | "lines">> = {},
      ) =>
        queueEbayShipment(inc.channels, {
          tenantId: "tnt_fulfillment",
          ...targetOf(seller),
          packageId: "pkg-" + order,
          recordId: "record-" + order,
          orderId: order,
          labelReference: "label-" + order,
          attemptKey: "first:record-" + order,
          carrier: "USPS",
          trackingNumber: "9400 " + order,
          shippedAt: ago(20).toISOString(),
          lines: [{ lineItemId: order + "-line", quantity: 1 }],
          ...given,
        });

      const told = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
        (await all(db, sql, values)).map((row) => String(row.is));
      const short = (what: string, lines: readonly string[]) =>
        lines.length > 24 ? lines.length + " " + what : lines.join(", ");
      /** How a seller's orders stand: when they are read next, each line, what shipping makes of each order and what is asked. */
      const stands = async (side: Side, seller: string) => {
        const ids = [targetOf(seller).connectionId];
        const read = await told(
          side.channels,
          `SELECT concat_ws(' ',CASE WHEN lease_until>now() THEN 'held' WHEN lease_id IS NOT NULL THEN 'lapsed' END,
              CASE WHEN read_through IS NULL THEN 'unread' END,'due in '||ceil(extract(epoch FROM due_at-now())/60)||' min',
              CASE WHEN failures>0 THEN 'after '||failures||' '||problem END) AS is
            FROM channels_ebay_order_reads WHERE connection_id=$1`,
          ids,
        );
        const lines = await told(
          side.channels,
          `SELECT concat_ws(' ',order_id,CASE WHEN line_item_id<>order_id||'-line' THEN line_item_id END,state,detail,
              CASE WHEN cancelled THEN 'cancelled' END,CASE WHEN checked_at IS NOT NULL THEN 'answered' END,
              'refunded '||nullif(order_totals->>'refund','0')) AS is
            FROM channels_ebay_order_lines WHERE connection_id=$1 ORDER BY order_id,line_item_id`,
          ids,
        );
        const orders = await told(
          side.channels,
          `SELECT concat_ws(' ',order_reference,provider_order_status->>'value',CASE WHEN status<>'active' THEN status END,
              CASE WHEN accepted_at IS NOT NULL THEN 'accepted' END) AS is
            FROM channel_fulfillment_orders WHERE connection_id=$1 ORDER BY order_reference`,
          ids,
        );
        const unsent = await told(
          side.channels,
          `SELECT concat_ws(' ',order_id,'due in '||ceil(extract(epoch FROM due_at-now())/60)||' min',
              CASE WHEN failures>0 THEN 'after '||failures END) AS is
            FROM channels_ebay_shipments WHERE connection_id=$1 AND due_at IS NOT NULL ORDER BY order_id`,
          ids,
        );
        const asks = await told(
          side.channels,
          `SELECT order_reference||' '||reason AS is FROM channel_order_attention WHERE connection_id=$1 AND resolved_at IS NULL
            ORDER BY 1`,
          ids,
        );
        return [
          ...read,
          short("lines", lines),
          short("orders", orders),
          unsent.length ? "unsent: " + short("shipments", unsent) : "",
          asks.length ? "asks: " + short("things", asks) : "",
        ];
      };
      const position = async (db: PgQueryable) =>
        (await told(db, "SELECT coalesce(max(global_position),0)::text AS is FROM event_store_events"))[0]!;
      /** What Inventory recorded and Channels said since. */
      const happened = async (side: Side, from: Readonly<Record<"stock" | "channels", string>>) => {
        const found: string[][] = [];
        for (const database of ["stock", "channels"] as const) {
          const events = await all(
            side[database],
            "SELECT event_type AS type,payload FROM event_store_events WHERE global_position>$1::bigint ORDER BY global_position",
            [from[database]],
          );
          found.push(
            events.map(({ type, payload }) => {
              const says = payload as Record<string, unknown>;
              switch (type) {
                case "inventory.item.adjusted":
                  return says.itemId + " " + says.quantityDelta;
                case "inventory.hold-collision-recorded":
                  return says.refusedQuantity + " short";
                case "inventory.external-channel-sale.recorded": {
                  const { orderLineIdentity } = says.saleKey as { orderLineIdentity: string };
                  const { appliedQuantity } = says.result as { appliedQuantity: number };
                  const [, order] = JSON.parse(orderLineIdentity) as string[];
                  return (
                    order + " sold " + appliedQuantity + " of " + says.requestedQuantity + " at " + says.unitPriceAmount
                  );
                }
                case "inventory.external-channel-sale.cancelled":
                  return says.inventoryItemId + " given back";
                case "channels.order-fulfillment-observation.accepted": {
                  const { externalOrderReference: order, productAmount, shippingAmount, shippingOption, label } = says;
                  return "accepted " + [order, productAmount + "+" + shippingAmount, shippingOption, label].join(" ");
                }
                case "channels.order-fulfillment-observation.status-changed":
                  return says.externalOrderReference + " " + says.status;
                case "channels.tracking-writeback.reported":
                  return ["told of", says.externalOrderReference, says.state, says.reason].filter(Boolean).join(" ");
                default:
                  return String(type).replace(/^(?:channels|inventory)\./u, "");
              }
            }),
          );
        }
        // Shipments are told of at the same time, so in no order.
        return [short("events", found[0]!), short("facts", found[1]!.sort())];
      };

      const comeDue = async () => {
        for (const { control } of sides)
          await control.query(
            `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
              WHERE runner_name=$1 AND next_run_at>now()`,
            [job],
          );
      };
      const said: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        said.push(tag + "=" + receipt.filter(Boolean).join(" | "));
        console.info(said.at(-1));
      };

      await withProbe(config, passwords, ebay, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        // The order of a request's headers says nothing.
        const texts = (asked: readonly EbayAsked[]) =>
          arranged(asked).map(({ about, headers, body }) =>
            [about, JSON.stringify(Object.entries(headers).sort()), body].join(" "),
          );
        const parity = async (tag: string) => {
          const times = [passes.get(native)!, passes.get(inc)!] as const;
          const [ours, theirs] = [await kept(native), await kept(inc)];
          alike(tag, [ours, theirs], times);
          expect(ours.join("\n"), tag).not.toMatch(secrets);
        };
        /** What happens to a side while its job runs. */
        type Happens = (side: Side, run: () => Promise<string>) => Promise<string>;
        const nothing: Happens = (_, run) => run();
        /** The native job and the incumbent's over the same rows, and eBay as each finds it. */
        const pass = async (
          tag: string,
          seller: string | readonly string[] = [],
          host: Host = {},
          happens = nothing,
        ) => {
          await comeDue();
          const marks = { stock: await position(native.stock), channels: await position(native.channels) };
          const known = ebay.taken();
          const ran = await timed(native, () => happens(native, () => probe(host)));
          const asked = ebay.asked();
          const took = ebay.taken();
          ebay.took(known);
          const processed = await timed(inc, () => happens(inc, () => incumbent(inc, host)));
          const askedToo = ebay.asked();
          alike(tag + " requests", [texts(asked), texts(askedToo)], [passes.get(native)!, passes.get(inc)!]);
          expect([...ebay.taken()].sort(), tag).toEqual([...took].sort());
          await parity(tag);
          expect(await schedule(native.control), tag).toBe(await schedule(inc.control));
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(
            tag,
            ran,
            await schedule(native.control),
            sought(asked),
            processed,
            ...about,
            ...(await happened(native, marks)),
          );
          return asked;
        };
        /** The native job by itself. */
        const alone = async (
          tag: string,
          seller: string | readonly string[] = [],
          host: Host = {},
          happens = nothing,
        ) => {
          await comeDue();
          const marks = { stock: await position(native.stock), channels: await position(native.channels) };
          const ran = await timed(native, () => happens(native, () => probe(host)));
          const asked = ebay.asked();
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(tag, ran, await schedule(native.control), sought(asked), ...about, ...(await happened(native, marks)));
          return asked;
        };

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        await copy();
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await pass("a-nobody");
        note("a-not-due", await probe(), await incumbent(native));
        // Without an eBay application there is nobody to ask, and only sellers who sell with one of its kind, whose
        // orders may be read and whose listings are managed here have orders to read.
        await connected("early");
        await sells("early");
        ebay.sells("early", sold("early-1", 30));
        await copy();
        await pass("a-no-application", "early", { application: false });
        await connected("private", { orders: false });
        await sells("private");
        await connected("live", { host: { environment: "production" } });
        await sells("live");
        await connected("idle");
        for (const [seller, days] of [
          ["long-over", 31],
          ["just-over", 29],
        ] as const) {
          await connected(seller);
          await sells(seller);
          await inc.channels.query("UPDATE channels_ebay_sale_links SET ended_at=$2 WHERE connection_id=$1", [
            targetOf(seller).connectionId,
            ago(days * 1440),
          ]);
        }
        await copy();
        await pass("a-sellers", ["early", "private", "live", "idle", "long-over", "just-over"]);
        await rest();
        // A seller's orders are one worker's to read until its claim lapses.
        const claims = (seller: string, minutes: number) =>
          onBoth(
            `UPDATE channels_ebay_order_reads SET lease_id='00000000-0000-4000-8000-000000000001',lease_until=$2
              WHERE connection_id=$1`,
            [targetOf(seller).connectionId, ago(minutes)],
          );
        await later("early");
        await claims("early", -30);
        await pass("a-held", "early");
        await claims("early", 1);
        await pass("a-lapsed", "early");
        await rest();
        console.info("a: schedule and claims");

        // What sold stock managed here reaches Inventory once, at what was paid for one.
        await connected("b");
        await sells("b", { total: 20 });
        await sells("b", { listing: "124", item: "item-b2", total: 1, counted: 90, sales: 30 });
        await copy();
        const listed = (line: string, legacyItemId: string, quantity: number, value: string) => ({
          lineItemId: line,
          legacyItemId,
          sku: "test",
          quantity,
          lineItemCost: usd(value),
        });
        const early = [
          sold("b-once", 50),
          sold("b-counted", 100, { line: { legacyItemId: "124" } }),
          sold("b-elsewhere", 50, { line: { legacyItemId: "999" } }),
          sold("b-other-sku", 50, { line: { sku: "other" } }),
          sold("b-cancelled", 50, { cancelStatus: { cancelState: "CANCELED" } }),
          sold("b-asked", 100),
          sold("b-asked-too", 99),
          sold("b-asked-in-vain", 98, { line: { quantity: 0 } }),
          sold("b-short", 20, { line: { legacyItemId: "124", quantity: 3, lineItemCost: usd("10.00") } }),
          sold("b-both", 48, {
            lineItems: [listed("b-both-1", "123", 1, "4.00"), listed("b-both-2", "124", 1, "5.00")],
          }),
          sold("b-unnamed", 47, { line: { sku: undefined } }),
          sold("b-euros", 46, { line: { lineItemCost: { value: "15.00", currency: "EUR" } } }),
          sold("b-discount", 45, { line: { discountedLineItemCost: usd("12.50") } }),
        ];
        ebay.sells("b", ...early);
        await pass("b-sold", "b");
        await answered("b", "b-asked", "record");
        await answered("b", "b-asked-too", "handled");
        await answered("b", "b-asked-in-vain", "record");
        await answered("b", "b-euros", "handled");
        await pass("b-answered", "b");
        // What eBay says of an order later: its SKU, another count, that it was cancelled, or that money went back.
        const refund = { refundId: "refund-1", amount: usd("5.00"), refundStatus: "REFUNDED" };
        const since = changed(
          early,
          sold("b-unnamed", 47),
          sold("b-once", 50, { line: { quantity: 2, lineItemCost: usd("30.00") } }),
          sold("b-discount", 45, {
            line: { discountedLineItemCost: usd("12.50") },
            orderPaymentStatus: "PARTIALLY_REFUNDED",
            paymentSummary: { refunds: [refund] },
            pricingSummary: { priceSubtotal: usd("12.50"), deliveryCost: usd("4.00"), total: usd("16.50") },
            totalMarketplaceFee: usd("1.75"),
          }),
          sold("b-short", 20, {
            line: { legacyItemId: "124", quantity: 3, lineItemCost: usd("10.00") },
            cancelStatus: { cancelState: "CANCELED" },
          }),
          sold("b-euros", 46),
        );
        ebay.sells("b", ...since);
        await later("b");
        await pass("b-changed", "b");
        await answered("b", "b-once", "handled");
        await answered("b", "b-short", "handled");
        await later("b");
        await pass("b-settled", "b");
        await rest();
        const saleListings = await all(
          native.stock,
          `SELECT DISTINCT payload->>'itemId'||' from '||COALESCE(regexp_replace(payload->'channelSale'->>'listingId',' chn_\\w+',''),'no listing')
              COLLATE "C" AS is FROM event_store_events
            WHERE event_type='inventory.item.adjusted' AND payload->>'itemId' LIKE 'item-b%' ORDER BY 1`,
        );
        note("b-listings", saleListings.map(({ is }) => String(is)).join(", "));
        console.info("b: sales");

        // A sale waits while nobody can say what stock it was, and is recorded once somebody can.
        const strays = {
          unheard: { heard: false },
          "of-another": { account: "acc_another" },
          nowhere: { place: null },
          elsewhere: { place: "storage-2" },
          unlinked: {},
        };
        await connected("stray");
        for (const [n, [item, given]] of Object.entries(strays).entries())
          await sells("stray", { listing: String(200 + n), item, ...given });
        await copy();
        ebay.sells(
          "stray",
          ...Object.keys(strays).map((item, n) =>
            sold("b-" + item, 40 - n, { line: { legacyItemId: String(200 + n) } }),
          ),
        );
        const unlinks = `WITH gone AS (DELETE FROM channels_ebay_sale_links WHERE inventory_item_id='unlinked' RETURNING *)
          INSERT INTO kept_links SELECT * FROM gone`;
        await onBoth("CREATE TABLE kept_links (LIKE channels_ebay_sale_links)");
        ebay.says({ "created stray": [{ status: 500 }] });
        await onBoth(
          `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,
              quantity,unit_price_amount,sold_at,state)
            SELECT connection_id,'b-unlinked','b-unlinked-line',account_id,external_listing_id,variation,1,'15.00',$1,'pending'
              FROM channels_ebay_sale_links WHERE inventory_item_id='unlinked'`,
          [ago(36)],
        );
        await onBoth(unlinks);
        await pass("b-unlinked", "stray");
        ebay.says({});
        await onBoth("INSERT INTO channels_ebay_sale_links SELECT * FROM kept_links");
        await onBoth("DROP TABLE kept_links");
        await later("stray");
        await pass("b-strays", "stray");
        await later("stray");
        await pass("b-strays-again", "stray");
        await onBoth(
          `INSERT INTO channels_inventory_item_facts
              (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
            VALUES ('unheard',$1,'catalog-1','storage-1',10,$2,1)`,
          ["acc_stray", ago(200)],
        );
        await onBoth(
          "UPDATE channels_inventory_item_facts SET account_id=$1,storage_location_id='storage-1' WHERE item_id=ANY($2::text[])",
          ["acc_stray", ["of-another", "nowhere", "elsewhere"]],
        );
        await later("stray");
        await pass("b-strays-found", "stray");
        await rest();
        // Five hundred are taken up at a time, and those nobody can place never keep one that can be recorded waiting.
        await connected("crowded");
        await sells("crowded", { counted: 3000, sales: 2900 });
        await sells("crowded", {
          listing: "124",
          item: "item-elsewhere",
          place: "storage-2",
          counted: 3000,
          sales: 2900,
        });
        await inc.channels.query(
          `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,
              quantity,unit_price_amount,sold_at,state,detail)
            SELECT $1,'b-crowd-'||n,'b-crowd-'||n||'-line','acc_crowded','124',$2,1,'15.00',$3,'unmapped','storage-location-not-bound'
              FROM generate_series(1,501) n`,
          [targetOf("crowded").connectionId, digest("test"), ago(2800)],
        );
        await copy();
        ebay.sells("crowded", sold("b-last", 30));
        await later("crowded");
        await pass("b-crowded", "crowded");
        await rest();
        console.info("b: sales nobody can place");

        // A count that began days ago is caught up with two days at a time, a turn for each. Then the days up to
        // yesterday are looked over once more, also for what eBay changed since.
        const days = (count: number) => count * 1440;
        await connected("c");
        await sells("c", { total: 50, counted: days(4.5), sales: days(4.4) });
        await copy();
        ebay.sells("c", sold("c-1", days(4.3)), sold("c-2", days(3)), sold("c-3", days(1.2)), sold("c-4", 30));
        await pass("c-past", "c");
        await rest();
        // Of an order sold up to ninety days ago, a later change is found when it is made.
        await connected("changed");
        await sells("changed", { counted: days(100), sales: days(99) });
        const returned = (order: string, minutes: number) =>
          sold(order, minutes, {
            lastModifiedDate: ago(days(2.5)).toISOString(),
            orderPaymentStatus: "FULLY_REFUNDED",
            paymentSummary: { refunds: [{ refundId: order, amount: usd("15.00"), refundStatus: "REFUNDED" }] },
          });
        const old = { "c-late": days(60), "c-older": days(95) };
        for (const [order, minutes] of Object.entries(old))
          await inc.channels.query(
            `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,
                quantity,unit_price_amount,sold_at,state) VALUES ($1,$2,$2||'-line','acc_changed','123',$3,1,'15.00',$4,'recorded')`,
            [targetOf("changed").connectionId, order, digest("test"), ago(minutes)],
          );
        const lately = (minutes: number) => new Date(Date.now() - minutes * minute);
        await inc.channels.query(
          "UPDATE channels_ebay_order_reads SET read_through=$2,recheck_through=$3,recheck_started_at=$4 WHERE connection_id=$1",
          [targetOf("changed").connectionId, lately(1), lately(days(3)), lately(180)],
        );
        await copy();
        ebay.sells("changed", ...Object.entries(old).map(([order, minutes]) => returned(order, minutes)));
        await pass("c-changed", "changed");
        await rest();
        console.info("c: the past");

        // What eBay does not answer as it should is asked for again, after a longer wait each time. A sale that is
        // known already is recorded meanwhile.
        await connected("d");
        await sells("d", { total: 50 });
        await copy();
        const asked = [sold("d-1", 50), sold("d-2", 100)];
        ebay.sells("d", ...asked);
        await pass("d-read", "d");
        await answered("d", "d-2", "record");
        const unwell = async (tag: string, ...replies: readonly EbayReply[]) => {
          ebay.says({ "created d": replies });
          await later("d");
          await pass("d-" + tag, "d");
          ebay.says({});
        };
        await unwell("denied", { status: 401 });
        await unwell("forbidden", { status: 403 });
        await unwell("busy", { status: 429 });
        await unwell("failing", { status: 500 });
        await unwell("moved", { status: 302, headers: { location: ebay.base + "/sell/fulfillment/v1/order" } });
        await unwell("unreadable", { gives: "{" });
        await unwell("nameless", { gives: { total: 1, orders: [{}] } });
        await unwell("vast", { gives: " ".repeat(8 * 1024 * 1024 + 1) });
        await unwell("cut-off", { hangsUp: true });
        const page = (total: number, ...orders: readonly Order[]) => ({ gives: { total, orders } });
        const others = (count: number) =>
          Array.from({ length: count }, (_, n) => sold("d-other-" + n, 40, { line: { legacyItemId: "999" } }));
        await unwell("too-many", page(10_001, ...others(200)));
        await unwell("shrinking", page(201, ...others(200)), page(200));
        await unwell("short", page(3, ...others(2)));
        await unwell("repeated", page(2, ...others(1), ...others(1)));
        ebay.sells("d", ...asked, ...others(448), sold("d-3", 35));
        await later("d");
        await pass("d-pages", "d");
        // Its sales stay read where only what is left to ship was not answered.
        ebay.sells("d", ...asked, sold("d-4", 25));
        ebay.says({ "open d": [{ status: 403 }] });
        await later("d");
        await pass("d-open-refused", "d");
        ebay.says({});
        await later("d");
        await pass("d-well", "d");
        await rest();
        console.info("d: eBay's answers");

        // While a seller's grant is no good, eBay is not asked with it.
        const retold = () =>
          onBoth("UPDATE channels_ebay_shipments SET due_at=$1 WHERE due_at IS NOT NULL", [lately(1)]);
        await connected("e");
        await sells("e");
        await ships("e", "e-shipped");
        ebay.sells("e", sold("e-1", 40));
        /** The same grant for both jobs. */
        const renews = async (accessToken: string, seconds: number) => {
          await timed(inc, () => supply(inc, "e", accessToken, seconds));
          await copy();
        };
        await renews("access-that-ended", 0);
        await pass("e-lapsed", "e");
        await renews("access-for-refresh-e", 7200);
        await later("e");
        await retold();
        await pass("e-renewed", "e");
        // One that does not open here is no better.
        const spoils = async (tag: string, change: string, host: Host = {}) => {
          await later("e");
          if (change)
            await native.channels.query(
              "UPDATE channels_connection_credentials SET " + change + " WHERE connection_id=$1",
              [targetOf("e").connectionId],
            );
          await alone("e-" + tag, "e", host);
          await copy();
        };
        await spoils("lost-key", "key_id='another'");
        await spoils("spoiled", "ciphertext=ciphertext||'\\x00'::bytea");
        await spoils("keyless", "", { keyring: false });
        await rest();
        console.info("e: grants");

        // An order whose every sale is recorded is handed to Fulfillment once, when eBay waits for it to ship. Until
        // then, and where Chase Sets cannot prepare it, it says why.
        await connected("f");
        await sells("f", { total: 50 });
        await sells("f", { listing: "124", item: "item-untitled", title: null });
        await sells("f", { listing: "125", item: "item-unplaced", place: "storage-2" });
        await copy();
        const ship = (step: object = {}, changes: object = {}) => ({
          fulfillmentInstructionsType: "SHIP_TO",
          ebaySupportedFulfillment: false,
          shippingStep: {
            shippingServiceCode: "USPSParcel",
            shipTo: { fullName: "Synthetic Buyer", contactAddress: { countryCode: "US" } },
            ...step,
          },
          ...changes,
        });
        const by = (code: string) => ({ fulfillmentStartInstructions: [ship({ shippingServiceCode: code })] });
        const waiting = [
          sold("f-abroad", 50, {
            fulfillmentStartInstructions: [ship({ shipTo: { contactAddress: { countryCode: "CA" } } })],
          }),
          sold("f-asked", 100),
          sold("f-begun", 49, { orderFulfillmentStatus: "IN_PROGRESS" }),
          sold("f-cancelling", 48, { cancelStatus: { cancelState: "IN_PROGRESS" } }),
          sold("f-envelope", 47, by("US_eBayStandardEnvelope")),
          sold("f-fast", 46, by("USPSPriority")),
          sold("f-mixed", 45, {
            lineItems: [listed("f-mixed-1", "123", 1, "15.00"), listed("f-mixed-2", "999", 1, "15.00")],
          }),
          sold("f-pair", 44, {
            lineItems: [listed("f-pair-1", "123", 2, "10.00"), listed("f-pair-2", "123", 1, "7.00")],
            pricingSummary: { deliveryCost: usd("5.00"), deliveryDiscount: usd("-1.50") },
          }),
          sold("f-part", 43, { orderPaymentStatus: "PARTIALLY_REFUNDED" }),
          sold("f-pickup", 42, {
            fulfillmentStartInstructions: [ship({}, { fulfillmentInstructionsType: "PREPARE_FOR_PICKUP" })],
          }),
          sold("f-program", 41, { program: { authenticityVerification: { status: "PENDING" } } }),
          sold("f-refunded", 40, { orderPaymentStatus: "FULLY_REFUNDED" }),
          sold("f-supported", 39, { fulfillmentStartInstructions: [ship({}, { ebaySupportedFulfillment: true })] }),
          sold("f-two-places", 38, { fulfillmentStartInstructions: [ship(), ship()] }),
          sold("f-unpaid", 37, { orderPaymentStatus: "PENDING" }),
          sold("f-unplaced", 36, { line: { legacyItemId: "125" } }),
          sold("f-untitled", 35, { line: { legacyItemId: "124" } }),
        ];
        ebay.sells("f", ...waiting);
        await pass("f-orders", "f");
        await later("f");
        await pass("f-again", "f");
        await answered("f", "f-asked", "record");
        await onBoth(
          "UPDATE channels_listing_publication_facts SET item_title='Card at last' WHERE inventory_item_id='item-untitled'",
        );
        await onBoth(
          "UPDATE channels_inventory_item_facts SET storage_location_id='storage-1' WHERE item_id='item-unplaced'",
        );
        const cancelled = { cancelStatus: { cancelState: "CANCELED" } };
        const shipped = { orderFulfillmentStatus: "FULFILLED" };
        const moved = changed(
          waiting,
          sold("f-abroad", 50, { ...cancelled, ...shipped }),
          sold("f-cancelling", 48),
          sold("f-envelope", 47, { orderPaymentStatus: "FULLY_REFUNDED" }),
          sold("f-fast", 46, cancelled),
          sold("f-pair", 44, shipped),
          sold("f-unpaid", 37),
        );
        ebay.sells("f", ...moved);
        await later("f");
        await pass("f-moved", "f");
        // What was cancelled or refunded stays so, whatever eBay lists.
        ebay.sells(
          "f",
          ...changed(moved, sold("f-abroad", 50), sold("f-envelope", 47), sold("f-fast", 46), sold("f-pair", 44)),
        );
        await later("f");
        await pass("f-back", "f");
        await rest();
        console.info("f: orders to ship");

        // A buyer who got all their money back leaves the seller with a question about the stock, once. It is taken back
        // when the refund did not go through, unless the seller or shipping may have acted on it.
        await connected("r");
        await sells("r", { total: 50, counted: days(3), sales: days(2.9) });
        await copy();
        const paid = { "r-card": 60, "r-done": 59, "r-whole": 58, "r-left": 57, "r-both": 55, "r-unsaid": 54 };
        const pair = (...refunds: readonly object[]) =>
          sold("r-pair", 56, {
            lineItems: [listed("r-pair-line", "123", 1, "15.00"), { ...listed("r-pair-2", "123", 1, "5.00"), refunds }],
            ...(refunds.length ? { orderPaymentStatus: "PARTIALLY_REFUNDED" } : {}),
          });
        const first = [
          ...Object.entries(paid).map(([order, minutes]) => sold(order, minutes)),
          pair(),
          sold("r-slow", 53),
          sold("r-midway", 52),
          sold("r-older", days(2)),
        ];
        ebay.sells("r", ...first);
        await pass("f-paid", "r");
        // Nobody knows yet that Inventory has this sale.
        await onBoth(
          "UPDATE channels_ebay_order_lines SET state='recording',committed_sale=NULL WHERE order_id='r-midway'",
        );
        const issued = { refundDate: ago(5).toISOString() };
        /** An order whose card was refunded, and not its delivery. Only its line says so, or its own list says more. */
        const cardBack = (order: string, minutes: number, more: object, whole: unknown = []) =>
          sold(order, minutes, {
            line: { refunds: [{ refundId: order, amount: usd("15.00"), ...more }] },
            orderPaymentStatus: "PARTIALLY_REFUNDED",
            paymentSummary: { refunds: whole },
          });
        const inFull = { orderPaymentStatus: "FULLY_REFUNDED" };
        const refundedNow = changed(
          first,
          cardBack("r-card", 60, issued),
          cardBack("r-done", 59, issued),
          sold("r-whole", 58, inFull),
          sold("r-left", 57, { ...inFull, ...shipped }),
          pair({ refundId: "r-pair", amount: usd("5.00"), ...issued }),
          cardBack("r-both", 55, issued),
          cardBack("r-unsaid", 54, issued),
          cardBack("r-slow", 53, {}),
          cardBack("r-midway", 52, issued),
          sold("r-older", days(2), inFull),
          sold("r-first", 51, inFull),
        );
        ebay.sells("r", ...refundedNow);
        await later("r");
        await pass("f-refunds", "r");
        await answered("r", "r-done", "handled");
        await answered("r", "r-left", "handled");
        // An answer that does not say what became of a refund changes nothing.
        const unclear = changed(
          refundedNow,
          cardBack("r-done", 59, issued, "?"),
          sold("r-whole", 58, { orderPaymentStatus: "PARTIALLY_REFUNDED" }),
          sold("r-both", 55, cancelled),
          cardBack("r-unsaid", 54, { ...issued, refundStatus: "HELD" }),
          cardBack("r-slow", 53, issued, [{ amount: usd("15.00"), refundStatus: "PENDING" }]),
        );
        ebay.sells("r", ...unclear);
        await later("r");
        await pass("f-refunds-unsaid", "r");
        // Some did not go through. One failed before the sale it was for was read again, as that is read once a day.
        const undone = changed(
          unclear,
          cardBack("r-card", 60, { ...issued, refundStatus: "FAILED" }),
          cardBack("r-done", 59, issued, [{ refundId: "r-done", amount: usd("15.00"), refundStatus: "FAILED" }]),
          sold("r-whole", 58),
          { ...pair({ refundId: "r-pair", amount: usd("5.00"), ...issued }), ...shipped },
          sold("r-unsaid", 54),
          cardBack("r-slow", 53, issued, [{ refundId: "r-slow", amount: usd("15.00"), refundStatus: "REFUNDED" }]),
          sold("r-older", days(2)),
        );
        ebay.sells("r", ...undone);
        const daily = async () => {
          await later("r");
          await onBoth("UPDATE channels_ebay_order_reads SET recheck_started_at=$2 WHERE connection_id=$1", [
            targetOf("r").connectionId,
            lately(days(1.1)),
          ]);
        };
        await daily();
        await pass("f-refunds-undone", "r");
        for (const order of ["r-done", "r-whole", "r-older"]) await answered("r", order, "handled");
        await daily();
        await pass("f-refunds-settled", "r");
        await rest();
        console.info("f: refunds");

        // eBay is told once that an order shipped, after it was asked whether it knows already.
        const queued = (seller: string, order: string, daysAgo: number) =>
          inc.channels.query("UPDATE channels_ebay_shipments SET queued_at=$3 WHERE connection_id=$1 AND order_id=$2", [
            targetOf(seller).connectionId,
            order,
            ago(days(daysAgo)),
          ]);
        await connected("g");
        await connected("gone");
        await ships("g", "g-told");
        await ships("g", "g/odd id?");
        await ships("g", "g-known", { carrier: "UPS", trackingNumber: "1z 999-aa1" });
        await ships("g", "g-part", {
          carrier: "FedEx",
          lines: [
            { lineItemId: "g-part-1", quantity: 2 },
            { lineItemId: "g-part-2", quantity: 1 },
          ],
        });
        await ships("g", "g-empty", { lines: [] });
        const refusals = {
          "g-wrong": 400,
          "g-denied": 403,
          "g-missing": 404,
          "g-taken": 409,
          "g-busy": 429,
          "g-down": 503,
        };
        for (const [order, status] of Object.entries({ ...refusals, "g-down-for-days": 503 })) {
          await ships("g", order);
          ebay.refuses.set(order, status);
        }
        await queued("g", "g-down-for-days", 4);
        await ships("g", "g-lost");
        await ships("gone", "g-disconnected");
        await inc.channels.query(
          "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL WHERE current_connection_id=$1",
          [targetOf("gone").connectionId],
        );
        await copy();
        ebay.took([["g-known", "1Z999AA1"]]);
        // One answer never comes, though eBay took what it was told.
        ebay.says({
          "tell g-lost": [{ hangsUp: true }],
          "known g-told": [{ gives: {} }],
          "known g-missing": [{ gives: { fulfillments: [{ shipmentTrackingNumber: 5 }, {}] } }],
        });
        await pass("g-shipped", ["g", "gone"]);
        ebay.says({
          "known g-busy": [{ status: 401 }],
          "known g-down": [{ gives: "[" }],
          "known g-taken": [{ gives: { fulfillments: {} } }],
        });
        await retold();
        await pass("g-again", "g");
        ebay.says({});
        ebay.refuses.clear();
        await retold();
        await pass("g-at-last", "g");
        await ships("g", "g-later");
        await copy();
        ebay.says({ "known g-later": [{ status: 403 }] });
        await pass("g-unknowable", "g");
        ebay.says({});
        await rest();
        console.info("g: shipments");

        // A listing whose last change failed is sent again after a while, or goes on to something newer at once. One
        // held back for a sale nobody had read is sent again when it is due.
        let followed = await position(inc.channels);
        /** The incumbent's listings, and the changes it is to send, follow what is recorded of them. */
        const follow = async (host: Host = {}) => {
          const { channels: db } = inc;
          const eventStore = createPostgresEventStore({ pool: db });
          const kept = [
            buildChannelListingStateProjectionHandlers(db),
            buildChannelOutboundOperationReactionHandlers(services(inc, host).outboundSync),
          ];
          const since = await all(
            db,
            `SELECT global_position::text AS at,stream_id AS stream,stream_version::int AS version FROM event_store_events
              WHERE global_position>$1::bigint AND event_type LIKE 'channels.channel-listing.%' ORDER BY global_position`,
            [followed],
          );
          for (const { at, stream, version } of since) {
            const [event] = await eventStore.readStream({
              streamId: String(stream),
              fromVersion: Number(version),
              limit: 1,
            });
            for (const handlers of kept) await handlers[event!.eventType]?.(toTransportEvent(event!));
            followed = String(at);
          }
        };
        const listings = new Map<string, string>();
        const listingsOf = (names: readonly string[]) => names.map((name) => listings.get(name)!);
        /** What eBay should show of these listings is decided again, and is to be sent. */
        const wants = async (seller: string, names: readonly string[], host: Host = {}) => {
          const { accountId, connectionId } = targetOf(seller);
          const { listingComposition } = services(inc, host);
          for (const listingId of listingsOf(names)) {
            const input = { connectionId, listingId };
            const { kind } = await listingComposition.recordChannelListingDesiredState(input, context(accountId));
            expect(kind).toBe("applied");
          }
          await follow(host);
        };
        /** Listings of a seller's whose price and quantity at eBay are kept as they are here. */
        const managing = async (seller: string, names: readonly string[], host: Host = {}) => {
          await connected(seller, { host });
          const { accountId, connectionId } = targetOf(seller);
          const { channels: db } = inc;
          const eventStore = createPostgresEventStore({ pool: db });
          const [binding] = await all(
            db,
            "SELECT binding_id AS id FROM channels_ebay_seller_bindings WHERE current_connection_id=$1",
            [connectionId],
          );
          const bindingId = String(binding!.id);
          const scan = { connectionId, bindingId, setupGeneration: 1, heldItems: [], heldProducts: [], assigned: [] };
          await eventStore.appendToStream({
            streamId: "channels.ebay-listing-scan-" + bindingId,
            expectedVersion: "no_stream",
            context: context(accountId),
            events: [
              {
                eventType: "channels.ebay-listing-scan.completed",
                payload: { ...scan, unidentified: false, legacy: "complete" },
              },
            ],
          });
          await db.query(
            `INSERT INTO channels_connection_publication_settings (connection_id,title_prefix,title_suffix,description_footer,
                category_allowlist,excluded_listing_ids,updated_at,last_stream_version) VALUES ($1,'','','','null','[]',$2,1)`,
            [connectionId, ago(200)],
          );
          for (const name of names) {
            const listing = String(3001 + listings.size);
            const { listingId, inventoryItemId, externalListingId, variation } = await sells(seller, {
              listing,
              item: name,
            });
            listings.set(name, listingId);
            const link = {
              connectionId,
              bindingId,
              channelListingId: deriveChannelListingId(connectionId, listingId),
              listingId,
              inventoryItemId,
              externalListingId,
              externalOfferId: "offer-" + listing,
              variation,
            };
            await withPgTransaction(db, (tx) => recordEbayLink(eventStore, tx, context(accountId), link, false));
          }
          await follow(host);
          await wants(seller, names, host);
        };
        /** What these listings were to be sent ended so, at that time. */
        const stopped = (names: readonly string[], at: Date, reason: string) =>
          inc.channels.query(
            `WITH failed AS (UPDATE channel_outbound_operations SET status='failed',terminal_reason=$3,terminal_at=$2,revision=revision+1
                WHERE listing_id=ANY($1::text[]) AND status='pending' RETURNING operation_id,channel_listing_id)
              UPDATE channel_outbound_lanes AS lane SET blocked_operation_id=failed.operation_id,blocked_reason=$3,blocked_at=$2,
                revision=revision+1 FROM failed WHERE lane.channel_listing_id=failed.channel_listing_id`,
            [listingsOf(names), at, reason],
          );
        const linked = (change: string, ...names: string[]) =>
          inc.channels.query(
            "UPDATE channels_channel_listing_links AS link SET " + change + " WHERE link.listing_id=ANY($1::text[])",
            [listingsOf(names)],
          );
        /** eBay shows what these listings were to be sent. */
        const shown = async (...names: string[]) => {
          await inc.channels.query(
            `UPDATE channel_outbound_operations SET status='succeeded',terminal_at=$2,revision=revision+1
              WHERE listing_id=ANY($1::text[]) AND status='pending'`,
            [listingsOf(names), lately(1)],
          );
          await linked("publish_state='published'", ...names);
        };
        /** These listings are to be looked at again at that time. */
        const looksAgain = (at: Date, ...names: string[]) =>
          inc.channels.query("UPDATE channels_ebay_sale_links SET check_due_at=$2 WHERE listing_id=ANY($1::text[])", [
            listingsOf(names),
            at,
          ]);
        const stocked = (quantity: number, ...names: string[]) =>
          inc.channels.query(
            "UPDATE channels_inventory_item_facts SET total_quantity=$2 WHERE item_id=ANY($1::text[])",
            [names, quantity],
          );
        /** Nothing is stopped or to be looked at again. */
        const settled = async () => {
          await inc.channels.query(
            "UPDATE channel_outbound_lanes SET blocked_operation_id=NULL,blocked_reason=NULL,blocked_at=NULL",
          );
          await inc.channels.query("UPDATE channels_ebay_sale_links SET check_due_at=NULL");
        };
        /** Each of a seller's listings: what was to be sent of it, whether it is stopped or is looked at again. */
        const lanes = (side: Side, seller: string) =>
          told(
            side.channels,
            `SELECT concat_ws(' ',sale.inventory_item_id,
                (SELECT string_agg(CASE operation_origin WHEN 'desired-state' THEN 'wanted' ELSE 'again' END||':'||status,'+'
                    ORDER BY source_desired_state_sequence,enqueued_at,operation_id)
                  FROM channel_outbound_operations AS operation WHERE operation.listing_id=sale.listing_id),
                CASE WHEN lane.blocked_operation_id IS NOT NULL THEN 'stopped' END,
                CASE WHEN check_due_at IS NOT NULL THEN 'looked at again' END) AS is
              FROM channels_ebay_sale_links AS sale LEFT JOIN channels_channel_listing_links AS link USING (connection_id,listing_id)
              LEFT JOIN channel_outbound_lanes AS lane USING (connection_id,channel_listing_id) WHERE connection_id=$1 ORDER BY 1`,
            [targetOf(seller).connectionId],
          );
        const lanesOf = async (tag: string, ...names: string[]) => {
          for (const name of names) note(tag + "-of-" + name, ...(await lanes(native, name)));
        };
        const hours = (count: number) => lately(count * 60);
        const refused = ["h-refused", "h-hidden", "h-unwanted", "h-ended", "h-unreadable", "h-both"];
        const various = ["h-refused-lately", "h-gone", "h-newer", "h-unsure", "h-unsure-lately"];
        const due = ["h-due", "h-due-waiting", "h-due-unshown", "h-due-later", "h-due-over"];
        const production: Host = { environment: "production" };
        await managing("h", [...refused, ...various, ...due]);
        await managing("h-away", ["h-away-refused", "h-away-due"]);
        await managing("h-live", ["h-live-refused", "h-live-due"], production);
        await shown("h-both", "h-due", "h-due-unshown", "h-due-later", "h-due-over", "h-away-due", "h-live-due");
        await stocked(9, "h-both", "h-newer");
        await wants("h", ["h-both"]);
        await stopped([...refused, "h-away-refused", "h-live-refused"], hours(7), "validation");
        await stopped(["h-refused-lately"], hours(5), "validation");
        await stopped(["h-gone"], hours(48), "not-found");
        await stopped(["h-newer"], hours(1), "validation");
        await wants("h", ["h-newer"]);
        await stopped(["h-unsure"], lately(6), "outcome-unknown");
        await stopped(["h-unsure-lately"], lately(1), "outcome-unknown");
        await linked("publish_state='published'", "h-both", "h-due-waiting");
        await linked("publish_state='failed'", "h-refused", "h-due-unshown");
        await linked("publish_state='blocked'", "h-hidden");
        await linked("last_desired_state_sequence=NULL", "h-unwanted");
        await linked("last_desired_intent='delist',publish_state='delisted'", "h-ended");
        await linked("last_desired_state_hash=repeat('0',64)", "h-unreadable");
        const then = lately(2);
        await looksAgain(then, ...due, "h-both", "h-away-due", "h-live-due");
        await looksAgain(lately(-600), "h-due-later");
        await inc.channels.query("UPDATE channels_ebay_sale_links SET ended_at=$2 WHERE listing_id=$1", [
          listings.get("h-due-over"),
          ago(1),
        ]);
        await inc.channels.query("UPDATE channel_connections SET status='paused' WHERE connection_id=$1", [
          targetOf("h-away").connectionId,
        ]);
        await copy();
        await rest();
        await lanesOf("h-before", "h");
        await pass("h-again");
        await lanesOf("h-again", "h", "h-away", "h-live");
        await pass("h-nothing");
        // Where a lane moved on while a change was sent again, the next pass lets it go.
        await settled();
        await shown("h-refused");
        await stocked(8, "h-refused");
        await wants("h", ["h-refused"]);
        await stopped(["h-refused"], hours(8), "validation");
        await copy();
        await rest();
        await onBoth(`CREATE FUNCTION moved_on() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
            UPDATE channel_outbound_lanes SET revision=revision+1 WHERE channel_listing_id=NEW.channel_listing_id; RETURN NEW; END $$;
          CREATE TRIGGER moved_on AFTER INSERT ON channel_outbound_operations FOR EACH ROW EXECUTE FUNCTION moved_on()`);
        await pass("h-moved");
        await lanesOf("h-moved", "h");
        await onBoth("DROP TRIGGER moved_on ON channel_outbound_operations; DROP FUNCTION moved_on()");
        await pass("h-moved-on");
        await lanesOf("h-moved-on", "h");
        // What was sent last is newer than what the listing is known to want.
        await settled();
        await shown("h-refused");
        await inc.channels.query("CREATE TABLE known_links AS SELECT * FROM channels_channel_listing_links");
        await stocked(7, "h-refused");
        await wants("h", ["h-refused"]);
        await stopped(["h-refused"], hours(8), "validation");
        const wanted = ["sequence", "hash"].map((column) => "last_desired_state_" + column).join();
        await linked(
          `(${wanted},last_desired_listing_revision,last_desired_payload)=(SELECT ${wanted},last_desired_listing_revision,
            last_desired_payload FROM known_links WHERE known_links.listing_id=link.listing_id)`,
          "h-refused",
        );
        await inc.channels.query("DROP TABLE known_links");
        await copy();
        await rest();
        await pass("h-behind");
        await lanesOf("h-behind", "h");
        // One look at a listing sends it once. The same look does not send what is wanted since.
        await settled();
        await shown("h-refused", "h-due");
        await looksAgain(then, "h-due");
        await copy();
        await rest();
        await pass("h-looked");
        await lanesOf("h-looked", "h");
        await stocked(7, "h-due");
        await wants("h", ["h-due"]);
        await shown("h-due");
        await looksAgain(then, "h-due");
        await copy();
        await rest();
        await pass("h-looked-since");
        await lanesOf("h-looked-since", "h");
        await settled();
        // A listing whose change eBay refused goes at once when nothing of its item is left. Each row says why it was
        // stopped and when, how much the item has, how much of that is held, and when the stock last changed.
        const [refusal, unsure] = ["validation", "outcome-unknown"];
        const left = {
          "h-out-sold": [refusal, 60, 0, 0, 3],
          "h-out-held": [refusal, 60, 4, 4, 3],
          "h-out-part-held": [refusal, 60, 4, 3, 3],
          "h-out-released": [refusal, 60, 4, 4, 3],
          "h-out-sold-before": [refusal, 5, 0, 0, 12],
          "h-out-sold-long-before": [refusal, 5, 0, 0, 20],
          "h-out-elsewhere": [refusal, 60, 0, 0, 3],
          "h-out-unsure": [unsure, 2, 0, 0, 1],
          "h-out-hidden": [refusal, 60, 0, 0, 3],
        } as const;
        await managing("h-out", Object.keys(left));
        for (const [name, [reason, since, total, held, changed]] of Object.entries(left)) {
          await stopped([name], lately(since), reason);
          await inc.channels.query(
            "UPDATE channels_inventory_item_facts SET total_quantity=$2,updated_at=$3 WHERE item_id=$1",
            [name, total, lately(held ? 200 : changed)],
          );
          for (const part of held ? [1, held - 1] : [])
            await inc.channels.query("INSERT INTO channels_inventory_hold_facts VALUES ($1,$2,$3,$4,$5,1)", [
              name + "-" + part,
              name,
              part,
              name === "h-out-released" && part > 1 ? "released" : "active",
              lately(changed + (part > 1 ? 30 : 0)),
            ]);
        }
        await inc.channels.query(
          "UPDATE channels_inventory_item_facts SET account_id='acc_h' WHERE item_id='h-out-elsewhere'",
        );
        await linked("publish_state='failed'", ...Object.keys(left));
        await linked("publish_state='blocked'", "h-out-hidden");
        await copy();
        await rest();
        await pass("h-out");
        await lanesOf("h-out", "h-out");
        await pass("h-out-nothing");
        await settled();
        // What a listing sold long ago is kept as a count, before its orders are deleted.
        await connected("h-old");
        await sells("h-old", { counted: days(201), sales: days(200) });
        await sells("h-old", { listing: "124", item: "h-younger", counted: days(150), sales: days(149) });
        for (const [order, listing, daysAgo] of [
          ["h-140", "123", 140],
          ["h-130", "123", 130],
          ["h-10", "123", 10],
          ["h-145", "124", 145],
        ] as const)
          await inc.channels.query(
            `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,
                quantity,unit_price_amount,sold_at,state) VALUES ($1,$2,$2||'-line','acc_h-old',$3,$4,2,'15.00',$5,'recorded')`,
            [targetOf("h-old").connectionId, order, listing, digest("test"), ago(days(daysAgo))],
          );
        await copy();
        await rest();
        const counts = () =>
          told(
            native.channels,
            `SELECT concat_ws(' ',inventory_item_id,'base '||sold_base,'since '||round(extract(epoch FROM now()-sold_from)/86400)||' days') AS is
              FROM channels_ebay_sale_links WHERE connection_id=$1 ORDER BY 1`,
            [targetOf("h-old").connectionId],
          );
        note("h-counts-before", ...(await counts()));
        await pass("h-counted");
        note("h-counts", ...(await counts()));
        await pass("h-counted-once");
        note("h-counts-after", ...(await counts()));
        console.info("h: listings sent again");

        // A sale waits while Inventory cannot take it, or cannot be made of the stock Channels knows. Neither keeps the
        // others of the seller from being recorded.
        const inBoth = async (database: "stock" | "terminals", sql: string, values: readonly unknown[]) => {
          for (const side of sides) await side[database].query(sql, values);
        };
        /** An exact repricing request's hold on an owner key, and how that request ended unless nobody can say yet. */
        const reserved = async (ownerStreamId: string, request: string, status?: "OPEN" | "COMMITTED") => {
          const [reservationId, operationId] = ["res_" + request, "op_" + request];
          const commandFingerprint = "print_" + request;
          const target = { ownerStreamId };
          await inBoth(
            "stock",
            `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,
                consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ($1,$2,$3,'repricing-stock',$3,'marketplace','fixture',$4,2,'inventory-fixture',$5::text::jsonb,$6,'OPEN',$7)`,
            [
              reservationId,
              operationId,
              ownerStreamId,
              request,
              JSON.stringify(target),
              commandFingerprint,
              ago(days(1)),
            ],
          );
          const settledAs = async (outcome: string) => {
            const reservation = {
              reservationId,
              operationId,
              ownerStreamId,
              purpose: "repricing-stock",
              resourceKey: ownerStreamId,
              consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request },
              seal: { version: 2, storeIncarnation: "inventory-fixture" },
              target,
              commandFingerprint,
            };
            const binding = {
              consumerStoreId: "marketplace",
              consumerIncarnation: "fixture",
              requestId: request,
              commandFingerprint,
              target,
              reservations: [reservation],
              preparationDeadline: ago(days(0.9)).toISOString(),
            };
            await inBoth(
              "terminals",
              `INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at)
                VALUES ('marketplace',$1,$2,$3::text::jsonb,$4,$4)`,
              [request, outcome, JSON.stringify(binding), ago(days(1))],
            );
          };
          if (status) await settledAs(status);
          return settledAs;
        };
        const stock = {
          "i-unsettled": {},
          "i-moved": { held: "storage-2" },
          "i-unread": { total: 0 },
          "i-lost": { held: null },
          "i-open": {},
          "i-committed": {},
          "i-keyed": {},
          "i-free": {},
        };
        await connected("i");
        for (const [n, [item, given]] of Object.entries(stock).entries())
          await sells("i", { listing: String(300 + n), item, ...given });
        await copy();
        const settlesAs = await reserved("inventory.item-i-unsettled", "i-unsettled");
        await reserved("inventory.item-i-open", "i-open", "OPEN");
        await reserved("inventory.channel-stock-allocation-i-committed", "i-committed", "COMMITTED");
        await reserved('predicate:["repricing-stock","acc_i","i-keyed"]', "i-keyed", "OPEN");
        const stocks = Object.keys(stock).map((item, n) =>
          sold(item, 50 - n, { line: { legacyItemId: String(300 + n) } }),
        );
        ebay.sells("i", ...stocks);
        await pass("i-sold", "i");
        const ends = () =>
          told(
            native.stock,
            "SELECT concat_ws(' ',request_id,status,release_status) AS is FROM event_owner_stream_reservations ORDER BY request_id",
          );
        note("i-requests", ...(await ends()));
        await settlesAs("COMMITTED");
        await later("i");
        await pass("i-settled", "i");
        note("i-requests-settled", ...(await ends()));
        // The oldest that fails is the one the incumbent names.
        for (const order of ["i-moved", "i-unread", "i-lost"]) {
          await onBoth("UPDATE channels_ebay_order_lines SET checked_at=$2 WHERE order_id=$1", [order, ago(1)]);
          await later("i");
          await pass("i-without-" + order.slice(2), "i");
        }
        // Inventory keeps one sale per key. The same key never stands for another sale.
        await onBoth("DELETE FROM channels_ebay_order_lines WHERE order_id='i-free'");
        ebay.sells(
          "i",
          ...changed(
            stocks,
            sold("i-free", 43, { line: { legacyItemId: "307", quantity: 2, lineItemCost: usd("30.00") } }),
          ),
        );
        await later("i");
        await pass("i-reused", "i");
        await rest();
        console.info("i: stock that cannot be sold yet");

        // What changes while a pass waits for eBay or for Inventory is respected.
        const until = async (what: string, sql: string, values: readonly unknown[] = []) => {
          const last = Date.now() + 30_000;
          while ((await all(pools.admin, sql, values)).length === 0) {
            if (Date.now() > last) throw new Error("never saw " + what);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        type Rival = (rival: PgQueryable) => Promise<unknown>;
        const stockLock =
          (seller: string, item: string): Rival =>
          (rival) =>
            rival.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
              "owner_resource:stock/acc_" + seller + "/" + item,
            ]);
        const headLock =
          (item: string): Rival =>
          (rival) =>
            rival.query("SELECT FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", ["inventory.item-" + item]);
        /** A pass that a rival makes wait for a lock in Inventory, and what changes before it lets go. */
        const against = async (
          side: Side,
          locked: Rival,
          run: () => Promise<string>,
          change: () => Promise<unknown>,
        ) => {
          const rival = await side.stock.connect();
          try {
            await rival.query("BEGIN");
            await locked(rival);
            const raced = run();
            raced.catch(() => undefined);
            await until("the pass wait", "SELECT FROM pg_locks WHERE NOT granted");
            await change();
            await rival.query("COMMIT");
            return await raced;
          } catch (error) {
            await rival.query("ROLLBACK");
            throw error;
          } finally {
            rival.release();
          }
        };
        await connected("j");
        await sells("j", { item: "item-first" });
        await sells("j", { listing: "124", item: "item-late", place: null });
        await connected("j-left");
        await sells("j-left");
        await connected("j-taken");
        await sells("j-taken");
        await ships("j", "j-moved");
        await copy();
        const late = sold("j-late", 40, { line: { legacyItemId: "124" } });
        ebay.sells("j", late);
        ebay.sells("j-left", sold("j-left-1", 40));
        ebay.sells("j-taken", sold("j-taken-1", 40));
        const elsewhere = [lately(-30)];
        ebay.says({
          // The seller disconnects.
          "created j-left": [
            {
              first: () =>
                withPgTransaction(asking.channels, (db) => forgetEbayOrders(db, targetOf("j-left").connectionId)),
            },
          ],
          // The claim lapsed, and another worker has it.
          "created j-taken": [
            {
              first: () =>
                asking.channels.query(
                  `UPDATE channels_ebay_order_reads SET lease_id='00000000-0000-4000-8000-000000000002',lease_until=$1
                    WHERE connection_id=$2`,
                  [...elsewhere, targetOf("j-taken").connectionId],
                ),
            },
          ],
          "tell j-moved": [
            {
              first: () =>
                asking.channels.query(
                  "UPDATE channels_ebay_shipments SET due_at=$1 WHERE order_id='j-moved'",
                  elsewhere,
                ),
            },
          ],
        });
        await pass("j-overtaken", ["j", "j-left", "j-taken"]);
        ebay.says({});
        await claims("j-taken", 1);
        await retold();
        await pass("j-taken-back", ["j", "j-left", "j-taken"]);
        // The seller says that a sale is dealt with while one before it waits.
        await onBoth(
          "UPDATE channels_inventory_item_facts SET storage_location_id='storage-1' WHERE item_id='item-late'",
        );
        ebay.sells("j", late, sold("j-first", 50));
        await later("j");
        await pass("j-answered", "j", {}, (side, run) =>
          against(side, stockLock("j", "item-first"), run, () =>
            services(side).ebayOrders.answerOrder(targetOf("j"), {
              orderId: "j-late",
              lineItemId: "j-late-line",
              outcome: "handled",
            }),
          ),
        );
        await rest();
        // A write that its database refuses is made by a later pass, and nothing before it is done twice.
        const refusing = async (db: PgQueryable, table: string, when: string, event = "INSERT OR UPDATE") => {
          await db.query(`CREATE FUNCTION refuse_${table}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the fixture'; END $$;
            CREATE TRIGGER refuse BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION refuse_${table}()`);
          return () => db.query(`DROP TRIGGER refuse ON ${table}; DROP FUNCTION refuse_${table}()`);
        };
        await connected("j-refused");
        await sells("j-refused", { item: "item-event" });
        await sells("j-refused", { listing: "124", item: "item-row" });
        await connected("j-unkept");
        await sells("j-unkept");
        await ships("j-refused", "j-end");
        await copy();
        ebay.sells("j-refused", sold("j-event", 50), sold("j-row", 49, { line: { legacyItemId: "124" } }));
        ebay.sells("j-unkept", sold("j-kept", 48));
        const allow: (() => Promise<unknown>)[] = [];
        for (const { stock, channels: db } of sides)
          allow.push(
            await refusing(stock, "event_store_events", "position('j-event' in NEW.payload::text)>0"),
            await refusing(db, "event_store_events", "NEW.event_type='channels.tracking-writeback.reported'"),
            await refusing(db, "channels_ebay_order_lines", "NEW.order_id='j-row' AND NEW.state='recorded'"),
            await refusing(db, "channel_fulfillment_orders", "NEW.order_reference='j-kept'"),
          );
        await pass("j-refused", ["j-refused", "j-unkept"]);
        for (const drop of allow.splice(0)) await drop();
        await later("j-refused", "j-unkept");
        await retold();
        await pass("j-allowed", ["j-refused", "j-unkept"]);
        await rest();
        console.info("j: changes in the middle");

        // Inventory is told once of a recorded sale that eBay cancelled, so that the listing gets its units back. One
        // whose sale still waits is told of after it, and one that cannot be told of holds back no other.
        await connected("o");
        await sells("o", { total: 20 });
        await copy();
        const cancelling = ["o-told", "o-late", "o-refused", "o-unsettled"];
        const standing = [...cancelling, "o-stays"].map((order, n) => sold(order, 50 - n));
        ebay.sells("o", ...standing);
        for (const { stock } of sides)
          allow.push(await refusing(stock, "event_store_events", "position('o-late' in NEW.payload::text)>0"));
        await pass("o-sold", "o");
        for (const drop of allow.splice(0)) await drop();
        const taken = { cancelStatus: { cancelState: "CANCELED" } };
        ebay.sells("o", ...changed(standing, ...cancelling.map((order, n) => sold(order, 50 - n, taken))));
        const [refusedSale] = await all(
          native.stock,
          `SELECT stream_id AS id FROM event_store_events WHERE event_type='inventory.external-channel-sale.recorded'
            AND payload->'saleKey'->>'orderLineIdentity' LIKE '%"o-refused"%'`,
        );
        for (const { stock, channels: db } of sides)
          allow.push(
            await refusing(stock, "event_store_events", `NEW.payload->>'saleId'='${String(refusedSale!.id)}'`),
            await refusing(
              db,
              "channels_ebay_order_lines",
              "NEW.order_id='o-unsettled' AND OLD.cancellation_untold AND NOT NEW.cancellation_untold",
              "UPDATE",
            ),
          );
        await later("o");
        await pass("o-cancelled", "o");
        for (const drop of allow.splice(0)) await drop();
        await later("o");
        await pass("o-mended", "o");
        await later("o");
        await pass("o-again", "o");
        await rest();
        console.info("o: cancelled sales");

        // A worker that dies, or loses its lease or a session, leaves nothing half done: the next one sells each piece of
        // stock once and tells eBay of each shipment once.
        const leaseName = "job:" + job;
        const died = (run: Promise<string>) =>
          run.catch((error: Error) => {
            if (error.message !== "channels ebay orders runner exited without receipt") throw error;
            return "died";
          });
        /** Whoever ran before is gone, with its sessions and its lease. */
        const gone = async () => {
          await until(
            "the sessions end",
            "SELECT WHERE NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename=ANY($1::text[]))",
            [roles],
          );
          await native.control.query("DELETE FROM platform_control_leases WHERE lease_name=$1", [leaseName]);
          ebay.says({});
        };
        /** A worker that dies while a write of its own takes a while. */
        const during = async (
          db: PgQueryable,
          [event, table, when]: readonly [event: string, table: string, when: string],
          run: () => Promise<string>,
        ) => {
          await db.query(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$;
            CREATE TRIGGER slow BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION slow()`);
          const ran = died(run());
          await until("the write", "SELECT FROM pg_stat_activity WHERE wait_event='PgSleep'");
          kill();
          const came = await ran;
          await db.query(`DROP TRIGGER slow ON ${table}; DROP FUNCTION slow()`);
          return came;
        };
        const dies = async () => kill();
        const stealing = async () => {
          await native.control.query(
            `UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'
              WHERE lease_name=$1`,
            [leaseName],
          );
          // The holder renews every second.
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        };
        const cutting = (which: string) => () =>
          pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1", [which]);
        let released: Promise<unknown> = Promise.resolve();
        /** Keeps Channels' order lines from everybody for so long. */
        const holding = (milliseconds: number) => async () => {
          const rival = await native.channels.connect();
          await rival.query("BEGIN");
          await rival.query("LOCK TABLE channels_ebay_order_lines IN ACCESS EXCLUSIVE MODE");
          released = new Promise((resolve) => setTimeout(resolve, milliseconds)).then(async () => {
            await rival.query("COMMIT");
            rival.release();
          });
        };
        await connected("k");
        await sells("k", { total: 50 });
        for (const order of ["k-taken", "k-unkept", "k-stolen"]) await ships("k", order);
        await managing("k-lane", ["k-resent"]);
        await linked("publish_state='failed'", "k-resent");
        await stopped(["k-resent"], hours(7), "validation");
        await copy();
        await rest();
        // Between sending a listing again and letting its lane go.
        await alone("k-resent", [], {}, (side, run) =>
          during(side.channels, ["UPDATE", "channel_outbound_lanes", "NEW.blocked_operation_id IS NULL"], run),
        );
        await gone();
        await lanesOf("k-resent", "k-lane");
        await alone("k-resent-mended");
        await lanesOf("k-resent-mended", "k-lane");
        let sales: readonly Order[] = [];
        /** One more order is sold, something happens to the pass that reads it, and the next pass ends what is left. */
        const stops = async (order: string, happens: Happens) => {
          sales = [...sales, sold(order, 50 - sales.length)];
          ebay.sells("k", ...sales);
          await later("k");
          await alone(order, "k", {}, happens);
          await released;
          await gone();
          await native.channels.query(
            "UPDATE channels_ebay_order_reads SET lease_until=CASE WHEN lease_id IS NOT NULL THEN $1::timestamptz END,due_at=$1 WHERE connection_id=$2",
            [lately(1), targetOf("k").connectionId],
          );
          await alone(order + "-mended", "k");
          await rest();
        };
        const whileAsked =
          (first: () => Promise<unknown>): Happens =>
          (_, run) => {
            ebay.says({ "created k": [{ first }] });
            return died(run());
          };
        const whileWaiting =
          (locked: Rival, change: () => Promise<unknown>): Happens =>
          (side, run) =>
            against(side, locked, () => died(run()), change);
        await stops("k-asked", whileAsked(dies));
        await stops("k-waiting", whileWaiting(stockLock("k", "item-k"), dies));
        await stops("k-recording", whileWaiting(headLock("item-k"), dies));
        await stops("k-recorded", (side, run) =>
          during(side.channels, ["UPDATE", "channels_ebay_order_lines", "NEW.state='recorded'"], run),
        );
        await stops("k-outrun", whileWaiting(stockLock("k", "item-k"), stealing));
        await stops("k-cut", whileWaiting(headLock("item-k"), cutting("ebay_orders_inventory_writer")));
        await stops("k-cut-channels", whileAsked(cutting("ebay_orders_target_writer")));
        await stops("k-locked", whileAsked(holding(2_000)));
        await stops("k-locked-out", whileAsked(holding(8_000)));
        const tells = (order: string) =>
          native.channels.query(
            "UPDATE channels_ebay_shipments SET due_at=$1 WHERE order_id=$2 AND due_at IS NOT NULL",
            [lately(1), order],
          );
        const shipment = async (order: string, happens: Happens) => {
          await tells(order);
          await alone(order, "k", {}, happens);
          await gone();
          await tells(order);
          await alone(order + "-mended", "k");
        };
        const whileTold =
          (order: string, first: () => Promise<unknown>): Happens =>
          (_, run) => {
            ebay.says({ ["tell " + order]: [{ first }] });
            return died(run());
          };
        await shipment("k-taken", whileTold("k-taken", dies));
        await shipment("k-unkept", (side, run) =>
          during(
            side.channels,
            ["INSERT", "event_store_events", "NEW.event_type='channels.tracking-writeback.reported'"],
            run,
          ),
        );
        // How it ended is kept even where the lease is lost meanwhile.
        await shipment("k-stolen", whileTold("k-stolen", stealing));
        note(
          "k-in-all",
          sales.length + " orders",
          ...(await told(
            native.stock,
            `SELECT count(*) FILTER (WHERE event_type='inventory.external-channel-sale.recorded')||' sales, '||
                sum((payload->>'quantityDelta')::int)||' pieces' AS is
              FROM event_store_events WHERE position('item-k"' in payload::text)>0`,
          )),
          ebay
            .taken()
            .filter(([order]) => order.startsWith("k-"))
            .map(([order]) => order)
            .sort()
            .join(", "),
        );
        await settled();
        console.info("k: deaths, leases and sessions");

        // Both runtimes at once over the same databases take up different sellers and shipments, and each takes over from
        // the other.
        const rivals = ["l-one", "l-two", "l-three"];
        for (const seller of rivals) {
          await connected(seller);
          await sells(seller, { total: 20 });
          for (const n of [1, 2]) await ships(seller, seller + "-shipped-" + n);
          ebay.sells(seller, ...[1, 2, 3].map((n) => sold(seller + "-" + n, 50 - n)));
        }
        await copy();
        await comeDue();
        const shared: Side = { ...native, control: inc.control };
        const [ranThen, processedThen] = await timed(native, () => Promise.all([probe(), incumbent(shared)]));
        const items = Number(/^ran (\d+) /u.exec(ranThen)?.[1]) + Number(/^processed (\d+)$/u.exec(processedThen)?.[1]);
        const inAll = async () =>
          told(
            native.stock,
            `SELECT payload->>'itemId'||' '||sum((payload->>'quantityDelta')::int) AS is FROM event_store_events
              WHERE event_type='inventory.item.adjusted' AND payload->>'itemId' LIKE 'item-l-%' GROUP BY payload->>'itemId' ORDER BY 1`,
          );
        const askedThen = ebay.asked();
        note(
          "l-at-once",
          items + " items",
          sought(askedThen),
          askedThen.filter(({ about }) => about.startsWith("POST")).length + " shipments told",
          (await inAll()).join(", "),
        );
        for (const seller of rivals) note("l-at-once-" + seller, ...(await stands(native, seller)));
        const more = async (n: number) => {
          ebay.sells("l-one", ...[1, 2, 3, 4, 5].slice(0, n).map((n) => sold("l-one-" + n, 50 - n)));
          await later("l-one");
          await comeDue();
        };
        await more(4);
        note(
          "l-incumbent",
          await timed(native, () => incumbent(native)),
          sought(ebay.asked()),
          (await inAll()).join(", "),
        );
        await more(5);
        await alone("l-native", "l-one");
        note("l-in-all", (await inAll()).join(", "));
        await copy();
        await rest();
        console.info("l: both runtimes");

        // An eBay that never answers does not keep a pass beyond its time. Its orders are read, and its shipment is
        // looked for, by a later one.
        await connected("m");
        await sells("m");
        await ships("m", "m-shipped");
        ebay.sells("m", sold("m-1", 40));
        await copy();
        const never = [{ first: () => new Promise(() => undefined) }];
        ebay.says({ "created m": never, "tell m-shipped": never });
        const silent = Date.now();
        await alone("m-silent", "m");
        // It asks until 45 seconds. A pass that went on for its whole 60 would have no such receipt.
        expect(Date.now() - silent).toBeGreaterThan(44_000);
        ebay.says({});
        await later("m");
        await retold();
        await alone("m-answered", "m");
        await copy();
        await rest();
        console.info("m: a silent eBay");

        // A host given its wake context names each commit. Inventory's are the incumbent's, which notifies nobody of
        // Channels' because the wake registry has not enabled it.
        await connected("n");
        await sells("n");
        await ships("n", "n-shipped");
        ebay.sells("n", sold("n-1", 40));
        await copy();
        type Wake = Readonly<{ payload: { sourceContextName: string; eventTypes: string[] } }>;
        const woke = new Map<Side, readonly Wake[]>();
        await pass("n-woke", "n", { wakes: true }, async (side, run) => {
          await drainWakes();
          const came = await run();
          woke.set(side, (await drainWakes()) as Wake[]);
          return came;
        });
        const [ours, theirs] = [woke.get(native)!, woke.get(inc)!];
        const named = (wakes: readonly Wake[]) =>
          wakes.map(({ payload }) => payload.sourceContextName + " " + payload.eventTypes.join("+")).sort();
        note("n-wakes", ...named(ours));
        note("n-incumbent-wakes", ...named(theirs));
        const of = (context: string) => (wake: Wake) => wake.payload.sourceContextName === context;
        expect(ours.filter(of("inventory"))).toEqual(theirs.filter(of("inventory")));
        expect(theirs.filter(of("channels"))).toEqual([]);
        await rest();
        console.info("n: commit wakes");

        // A card that was added from its eBay listing sells through that listing, which nobody manages here.
        await connected("p");
        type Known = Partial<Record<"seen" | "missing" | "confirmed", Date>>;
        const adds = async (
          listing: string,
          total: number,
          minutes: number,
          { known = {}, ...given }: Sells & { known?: Known } = {},
        ) => {
          const item = "item-p" + listing;
          const link = await sells("p", { listing, item, total, ...given });
          const { channels: db } = inc;
          await db.query("DELETE FROM channels_ebay_sale_links WHERE inventory_item_id=$1", [item]);
          await db.query(
            `INSERT INTO channels_ebay_listing_stock (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
                storage_location_id,status,item_id,draft_id,position,asked_at,updated_at)
              VALUES ($1,$2,$3,'{}','catalog-1','grade','storage-1','added',$4,$5,1,$6,$6)`,
            [link.connectionId, listing, link.accountId, item, "draft-" + listing, ago(minutes)],
          );
          await db.query(
            `INSERT INTO channels_ebay_card_origins
                (account_id,item_id,binding_id,external_listing_id,added_at,seen_at,missing_at,confirmed_at,attempts)
              SELECT $2,$3,binding_id,$4,$5,$6,$7,$8,3 FROM channels_ebay_seller_bindings WHERE current_connection_id=$1`,
            [
              ...[link.connectionId, link.accountId, item, listing, ago(minutes)],
              ...[known.seen, known.missing, known.confirmed].map((at) => at ?? null),
            ],
          );
          return link;
        };
        const at = (legacyItemId: string, more: Record<string, unknown> = {}) => ({ line: { legacyItemId, ...more } });
        const unnamed = { sku: undefined };
        // All that is left has sold, some of it has, and it sold before or long before it was added.
        // The seller answered about one since it sold, one was missing already and a check saw one for sale since.
        await adds("1", 1, 60);
        const some = await adds("2", 3, 60, { known: { confirmed: ago(20) } });
        await adds("3", 1, 20, { known: { missing: ago(25) } });
        await adds("4", 1, 20, { known: { seen: ago(18) } });
        // Two orders sold both there were. One has no readable count, one is cancelled, and one card is not known yet.
        await adds("5", 2, 60);
        await adds("6", 1, 60, { known: { seen: ago(18) } });
        await adds("7", 1, 300);
        await adds("8", 1, 60, { heard: false });
        const ninth = await adds("9", 5, 60);
        // Two listings here sell the same item, so the link names the draft the card came with.
        await inc.channels.query(
          `INSERT INTO channels_listing_publication_facts
              (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
                selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
            SELECT 'listing-of-two',account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
                selected_options,selected_option_key,'draft',item_title,updated_at,listing_stream_version
              FROM channels_listing_publication_facts WHERE inventory_item_id=$1`,
          [some.inventoryItemId],
        );
        await copy();
        const cards = [
          sold("p-all", 30, at("1", unnamed)),
          sold("p-some", 30, at("2")),
          sold("p-before", 30, at("3")),
          sold("p-long-before", 20 + 1500, at("4")),
          sold("p-both-1", 30, at("5", unnamed)),
          sold("p-both-2", 25, at("5")),
          sold("p-uncounted", 30, at("6", { quantity: 0 })),
          sold("p-cancelled", 30, { ...at("7"), cancelStatus: { cancelState: "CANCELED" } }),
          sold("p-unheard", 30, at("8")),
          sold("p-managed-1", 30, at("9")),
        ];
        ebay.sells("p", ...cards);
        await pass("p-added", "p");
        const names = async (tag: string) =>
          note(
            tag,
            ...(await told(
              native.channels,
              `SELECT concat_ws(' ',external_listing_id,CASE WHEN variation='added' THEN 'added' END,
                  CASE WHEN listing_id LIKE 'draft-%' THEN 'by its draft' END,CASE WHEN ended_at='epoch' THEN 'over' END) AS is
                FROM channels_ebay_sale_links WHERE connection_id=$1 ORDER BY 1`,
              [targetOf("p").connectionId],
            )),
          );
        const origins = async (tag: string) =>
          note(
            tag,
            ...(await told(
              native.channels,
              `SELECT concat_ws(' ',external_listing_id,CASE WHEN seen_at IS NOT NULL THEN 'seen' END,
                  CASE WHEN sold_at IS NOT NULL THEN 'sold' END,
                  CASE WHEN missing_at<sold_at+interval '6 minutes' THEN 'missing before' WHEN missing_at IS NOT NULL THEN 'missing' END,
                  CASE WHEN confirmed_at IS NOT NULL THEN 'confirmed' END,CASE WHEN attempts=0 THEN 'due' END) AS is
                FROM channels_ebay_card_origins WHERE account_id='acc_p' ORDER BY 1`,
              [],
            )),
          );
        await names("p-links");
        await origins("p-origins");
        // While a question is open the rest is asked about too. Then the seller answers, and another sells.
        await inc.channels.query(
          `INSERT INTO channels_inventory_item_facts
              (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
            VALUES ('item-p8','acc_p','catalog-1','storage-1',1,$1,1)`,
          [ago(200)],
        );
        // One of the listings is managed here from now on. What sold before is in the count the seller confirmed.
        const managed = { ...ninth, countedFrom: ago(15), salesFrom: ago(14) };
        await withPgTransaction(inc.channels, (tx) => startEbayListingSales(tx, managed, ago(0).toISOString()));
        await copy();
        ebay.sells(
          "p",
          ...cards,
          sold("p-rest", 12, at("2", { quantity: 2 })),
          sold("p-managed-2", 12, at("9")),
          sold("p-managed-3", 11, at("9", unnamed)),
          sold("p-managed-4", 16, at("9", unnamed)),
        );
        await later("p");
        await pass("p-more", "p");
        await names("p-links-later");
        await origins("p-origins-later");
        await onBoth(
          "UPDATE channels_ebay_card_origins SET confirmed_at=missing_at,attempts=3 WHERE item_id='item-p2'",
        );
        await answered("p", "p-some", "handled");
        await answered("p", "p-rest", "handled");
        await answered("p", "p-before", "record");
        await onBoth("UPDATE channels_inventory_item_facts SET total_quantity=1 WHERE item_id='item-p2'");
        ebay.sells("p", ...cards, sold("p-last", 10, at("2")));
        await later("p");
        await pass("p-answered", "p");
        await origins("p-origins-answered");
        await rest();
        // The read of the last month finds an order by both its dates, and it is one sale.
        await connected("p-twice");
        const twice = await sells("p-twice", { listing: "1", item: "item-twice", total: 1 });
        await inc.channels.query("DELETE FROM channels_ebay_sale_links WHERE connection_id=$1", [twice.connectionId]);
        await inc.channels.query(
          `INSERT INTO channels_ebay_listing_stock (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
              storage_location_id,status,item_id,draft_id,position,asked_at,updated_at)
            VALUES ($1,'1',$2,'{}','catalog-1','grade','storage-1','added','item-twice','draft-twice',1,$3,$3)`,
          [twice.connectionId, twice.accountId, ago(days(2.8))],
        );
        await inc.channels.query(
          "UPDATE channels_ebay_order_reads SET read_through=$2,recheck_through=$3,recheck_started_at=$4 WHERE connection_id=$1",
          [twice.connectionId, lately(1), lately(days(3)), lately(180)],
        );
        await copy();
        ebay.sells(
          "p-twice",
          sold("p-once", days(2.5), { ...at("1"), lastModifiedDate: ago(days(2.4)).toISOString() }),
        );
        await pass("p-twice", "p-twice");
        await rest();
        console.info("p: cards added from their listings");
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      listener.release();
      await ebay.close();
      await closeMultiContextTestPools(pools);
    }
  },
  1_800_000,
);

const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-nobody=ran 0 0 0 | interval completed | processed 0",
  "a-not-due=not due | processed 0",
  "a-no-application=not due | interval completed | processed 0 | unread due in 0 min",
  "a-sellers=ran 2 2 2 | interval completed | early created 0.1..0.0, early open, just-over created 0.1..0.0, just-over open | processed 2 | due in 5 min | early-1 recorded | early-1 ready accepted | unread due in 0 min | unread due in 0 min | unread due in 0 min | due in 5 min | item-early -1, early-1 sold 1 of 1 at 15.00 | accepted early-1 15.00+0.00 standard tracked",
  "a-held=ran 0 0 0 | interval completed | processed 0 | held due in -10 min | early-1 recorded | early-1 ready accepted",
  "a-lapsed=ran 1 1 1 | interval completed | early created 0.1..0.0, early open | processed 1 | due in 5 min | early-1 recorded | early-1 ready accepted",
  "b-sold=ran 1 1 1 | interval completed | b created 0.1..0.0, b open | processed 1 | due in 5 min | b-asked in-check, b-asked-in-vain in-check, b-asked-too in-check, b-both b-both-1 recorded, b-both b-both-2 in-check, b-discount recorded, b-euros refused amount-unreadable, b-once recorded, b-short recorded, b-unnamed unmapped sku-missing | b-asked check-sale, b-asked-in-vain check-sale, b-asked-too check-sale, b-both check-sale, b-discount ready accepted, b-euros check-sale, b-once ready accepted, b-short ready accepted, b-unnamed check-sale | asks: b-asked ebay-order-in-check-interval, b-asked-in-vain ebay-order-in-check-interval, b-asked-too ebay-order-in-check-interval, b-both ebay-order-in-check-interval, b-euros ebay-order-recording-refused, b-unnamed channel-order-unmapped | item-b -1, b-once sold 1 of 1 at 15.00, item-b -1, b-both sold 1 of 1 at 4.00, item-b -1, b-discount sold 1 of 1 at 12.50, item-b2 -1, 2 short, b-short sold 1 of 3 at 3.33 | accepted b-discount 12.50+0.00 standard tracked, accepted b-once 15.00+0.00 standard tracked, accepted b-short 9.99+0.00 standard tracked",
  "b-answered=ran 1 1 1 | interval completed | processed 1 | due in 5 min | b-asked recorded, b-asked-in-vain refused amount-unreadable, b-asked-too in-check answered, b-both b-both-1 recorded, b-both b-both-2 in-check, b-discount recorded, b-euros refused amount-unreadable answered, b-once recorded, b-short recorded, b-unnamed unmapped sku-missing | b-asked check-sale, b-asked-in-vain check-sale, b-asked-too check-sale, b-both check-sale, b-discount ready accepted, b-euros check-sale, b-once ready accepted, b-short ready accepted, b-unnamed check-sale | asks: b-asked-in-vain ebay-order-recording-refused, b-both ebay-order-in-check-interval, b-unnamed channel-order-unmapped | item-b -1, b-asked sold 1 of 1 at 15.00",
  "b-changed=ran 1 1 1 | interval completed | b created 0.1..0.0, b open | processed 1 | due in 5 min | b-asked recorded, b-asked-in-vain refused amount-unreadable, b-asked-too in-check answered, b-both b-both-1 recorded, b-both b-both-2 in-check, b-discount recorded refunded 500, b-euros refused amount-unreadable answered, b-once recorded quantity-changed, b-short recorded cancelled, b-unnamed recorded | b-asked ready accepted, b-asked-in-vain check-sale, b-asked-too on-ebay, b-both check-sale, b-discount ready accepted, b-euros on-ebay, b-once check-sale accepted, b-short closed cancelled accepted, b-unnamed ready accepted | asks: b-asked-in-vain ebay-order-recording-refused, b-both ebay-order-in-check-interval, b-once ebay-order-recording-refused, b-short ebay-order-cancelled | item-b -1, b-unnamed sold 1 of 1 at 15.00, item-b2 given back | accepted b-asked 15.00+0.00 standard tracked, accepted b-unnamed 15.00+0.00 standard tracked, b-short cancelled",
  "b-settled=ran 1 1 1 | interval completed | b created 0.1..0.0, b open | processed 1 | due in 5 min | b-asked recorded, b-asked-in-vain refused amount-unreadable, b-asked-too in-check answered, b-both b-both-1 recorded, b-both b-both-2 in-check, b-discount recorded refunded 500, b-euros refused amount-unreadable answered, b-once recorded quantity-changed answered, b-short recorded cancelled answered, b-unnamed recorded | b-asked ready accepted, b-asked-in-vain check-sale, b-asked-too on-ebay, b-both check-sale, b-discount ready accepted, b-euros on-ebay, b-once on-ebay accepted, b-short closed cancelled accepted, b-unnamed ready accepted | asks: b-asked-in-vain ebay-order-recording-refused, b-both ebay-order-in-check-interval",
  "b-listings=item-b from listing 123, item-b2 from listing 124",
  "b-unlinked=ran 1 1 0 | interval completed | stray created 0.1..0.0 | processed 1 | unread due in 1 min after 1 unavailable | b-unlinked unmapped link-not-found | asks: b-unlinked channel-order-unmapped",
  "b-strays=ran 1 1 1 | interval completed | stray created 0.1..0.0, stray open | processed 1 | due in 5 min | b-elsewhere unmapped storage-location-not-bound, b-nowhere unmapped storage-location-not-found, b-of-another unmapped account-mismatch, b-unheard unmapped item-not-found, b-unlinked recorded | b-elsewhere check-sale, b-nowhere check-sale, b-of-another check-sale, b-unheard check-sale, b-unlinked ready accepted | asks: b-elsewhere channel-order-unmapped, b-nowhere channel-order-unmapped, b-of-another channel-order-unmapped, b-unheard channel-order-unmapped | unlinked -1, b-unlinked sold 1 of 1 at 15.00 | accepted b-unlinked 15.00+0.00 standard tracked",
  "b-strays-again=ran 1 1 1 | interval completed | stray created 0.1..0.0, stray open | processed 1 | due in 5 min | b-elsewhere unmapped storage-location-not-bound, b-nowhere unmapped storage-location-not-found, b-of-another unmapped account-mismatch, b-unheard unmapped item-not-found, b-unlinked recorded | b-elsewhere check-sale, b-nowhere check-sale, b-of-another check-sale, b-unheard check-sale, b-unlinked ready accepted | asks: b-elsewhere channel-order-unmapped, b-nowhere channel-order-unmapped, b-of-another channel-order-unmapped, b-unheard channel-order-unmapped",
  "b-strays-found=ran 1 1 1 | interval completed | stray created 0.1..0.0, stray open | processed 1 | due in 5 min | b-elsewhere recorded, b-nowhere recorded, b-of-another recorded, b-unheard recorded, b-unlinked recorded | b-elsewhere ready accepted, b-nowhere ready accepted, b-of-another ready accepted, b-unheard ready accepted, b-unlinked ready accepted | unheard -1, b-unheard sold 1 of 1 at 15.00, of-another -1, b-of-another sold 1 of 1 at 15.00, nowhere -1, b-nowhere sold 1 of 1 at 15.00, elsewhere -1, b-elsewhere sold 1 of 1 at 15.00 | accepted b-elsewhere 15.00+0.00 standard tracked, accepted b-nowhere 15.00+0.00 standard tracked, accepted b-of-another 15.00+0.00 standard tracked, accepted b-unheard 15.00+0.00 standard tracked",
  "b-crowded=ran 3 3 3 | interval completed | crowded created 2.1..0.1, crowded created 1.1..0.0, crowded open, crowded created 2.1..1.0, crowded changed 2.1..1.0 | processed 3 | due in 5 min | 502 lines | b-last ready accepted | item-crowded -1, b-last sold 1 of 1 at 15.00 | accepted b-last 15.00+0.00 standard tracked",
  "c-past=ran 6 6 6 | interval completed | c created 4.5..2.5, c created 3.5..1.5, c created 2.5..0.5, c created 1.5..0.0, c open, c created 4.5..2.5, c changed 4.5..2.5, c created 2.5..1.0, c changed 2.5..1.0 | processed 6 | due in 5 min | c-1 recorded, c-2 recorded, c-3 recorded, c-4 recorded | c-1 ready accepted, c-2 ready accepted, c-3 ready accepted, c-4 ready accepted | item-c -1, c-1 sold 1 of 1 at 15.00, item-c -1, c-2 sold 1 of 1 at 15.00, item-c -1, c-3 sold 1 of 1 at 15.00, item-c -1, c-4 sold 1 of 1 at 15.00 | accepted c-1 15.00+0.00 standard tracked, accepted c-2 15.00+0.00 standard tracked, accepted c-3 15.00+0.00 standard tracked, accepted c-4 15.00+0.00 standard tracked",
  "c-changed=ran 1 1 1 | interval completed | changed created 3.0..1.0, changed changed 3.0..1.0 | processed 1 | due in 4 min | c-late recorded refunded refunded 1500, c-older recorded | asks: c-late ebay-order-refunded",
  "d-read=ran 1 1 1 | interval completed | d created 0.1..0.0, d open | processed 1 | due in 5 min | d-1 recorded, d-2 in-check | d-1 ready accepted, d-2 check-sale | asks: d-2 ebay-order-in-check-interval | item-d -1, d-1 sold 1 of 1 at 15.00 | accepted d-1 15.00+0.00 standard tracked",
  "d-denied=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 1 min after 1 access-denied | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale | item-d -1, d-2 sold 1 of 1 at 15.00",
  "d-forbidden=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 2 min after 2 access-denied | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-busy=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 4 min after 3 unavailable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-failing=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 8 min after 4 unavailable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-moved=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 16 min after 5 unavailable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-unreadable=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 32 min after 6 unreadable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-nameless=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 60 min after 7 unreadable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-vast=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 60 min after 8 unreadable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-cut-off=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 60 min after 9 unavailable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-too-many=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 60 min after 10 too-many-orders | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-shrinking=ran 1 1 0 | interval completed | d created 0.1..0.0, d created 0.1..0.0 from 200 | processed 1 | due in 60 min after 11 unavailable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-short=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 60 min after 12 unavailable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-repeated=ran 1 1 0 | interval completed | d created 0.1..0.0 | processed 1 | due in 60 min after 13 unavailable | d-1 recorded, d-2 recorded | d-1 ready accepted, d-2 check-sale",
  "d-pages=ran 1 1 1 | interval completed | d created 0.1..0.0, d created 0.1..0.0 from 200, d created 0.1..0.0 from 400, d open, d open from 200, d open from 400 | processed 1 | due in 5 min | d-1 recorded, d-2 recorded, d-3 recorded | d-1 ready accepted, d-2 ready accepted, d-3 ready accepted | item-d -1, d-3 sold 1 of 1 at 15.00 | accepted d-2 15.00+0.00 standard tracked, accepted d-3 15.00+0.00 standard tracked",
  "d-open-refused=ran 1 1 0 | interval completed | d created 0.1..0.0, d open | processed 1 | due in 1 min after 1 access-denied | d-1 recorded, d-2 recorded, d-3 recorded, d-4 recorded | d-1 ready accepted, d-2 ready accepted, d-3 ready accepted | item-d -1, d-4 sold 1 of 1 at 15.00",
  "d-well=ran 1 1 1 | interval completed | d created 0.1..0.0, d open | processed 1 | due in 5 min | d-1 recorded, d-2 recorded, d-3 recorded, d-4 recorded | d-1 ready accepted, d-2 ready accepted, d-3 closed accepted, d-4 ready accepted | accepted d-4 15.00+0.00 standard tracked",
  "e-lapsed=ran 2 2 0 | interval completed | processed 2 | unread due in 1 min after 1 unavailable | unsent: e-shipped due in 1 min after 1",
  "e-renewed=ran 2 2 2 | interval completed | e created 0.1..0.0, e open, known e-shipped, tell e-shipped | processed 2 | due in 5 min | e-1 recorded | e-1 ready accepted | item-e -1, e-1 sold 1 of 1 at 15.00 | accepted e-1 15.00+0.00 standard tracked, told of e-shipped applied",
  "e-lost-key=ran 1 1 0 | interval completed | due in 1 min after 1 unavailable | e-1 recorded | e-1 ready accepted",
  "e-spoiled=ran 1 1 0 | interval completed | due in 1 min after 1 unavailable | e-1 recorded | e-1 ready accepted",
  "e-keyless=ran 1 1 0 | interval completed | due in 1 min after 1 unavailable | e-1 recorded | e-1 ready accepted",
  "f-orders=ran 1 1 1 | interval completed | f created 0.1..0.0, f open | processed 1 | due in 5 min | f-abroad recorded, f-asked in-check, f-begun recorded, f-cancelling recorded, f-envelope recorded, f-fast recorded, f-mixed f-mixed-1 recorded, f-pair f-pair-1 recorded, f-pair f-pair-2 recorded, f-part recorded, f-pickup recorded, f-program recorded, f-refunded recorded refunded, f-supported recorded, f-two-places recorded, f-unpaid recorded, f-unplaced unmapped storage-location-not-bound, f-untitled recorded | f-abroad ready accepted, f-asked check-sale, f-begun on-ebay, f-cancelling cancel-requested, f-envelope ready accepted, f-fast ready accepted, f-mixed on-ebay, f-pair ready accepted, f-part ready accepted, f-pickup on-ebay, f-program ready accepted, f-refunded closed refunded, f-supported ready accepted, f-two-places on-ebay, f-unpaid waiting, f-unplaced check-sale, f-untitled waiting | asks: f-asked ebay-order-in-check-interval, f-refunded ebay-order-refunded, f-unplaced channel-order-unmapped | 32 events | accepted f-abroad 15.00+0.00 standard channel, accepted f-envelope 15.00+0.00 standard channel, accepted f-fast 15.00+0.00 expedited tracked, accepted f-pair 17.00+3.50 standard tracked, accepted f-part 15.00+0.00 standard tracked, accepted f-program 15.00+0.00 standard channel, accepted f-supported 15.00+0.00 standard channel",
  "f-again=ran 1 1 1 | interval completed | f created 0.1..0.0, f open | processed 1 | due in 5 min | f-abroad recorded, f-asked in-check, f-begun recorded, f-cancelling recorded, f-envelope recorded, f-fast recorded, f-mixed f-mixed-1 recorded, f-pair f-pair-1 recorded, f-pair f-pair-2 recorded, f-part recorded, f-pickup recorded, f-program recorded, f-refunded recorded refunded, f-supported recorded, f-two-places recorded, f-unpaid recorded, f-unplaced unmapped storage-location-not-bound, f-untitled recorded | f-abroad ready accepted, f-asked check-sale, f-begun on-ebay, f-cancelling cancel-requested, f-envelope ready accepted, f-fast ready accepted, f-mixed on-ebay, f-pair ready accepted, f-part ready accepted, f-pickup on-ebay, f-program ready accepted, f-refunded closed refunded, f-supported ready accepted, f-two-places on-ebay, f-unpaid waiting, f-unplaced check-sale, f-untitled waiting | asks: f-asked ebay-order-in-check-interval, f-refunded ebay-order-refunded, f-unplaced channel-order-unmapped",
  "f-moved=ran 1 1 1 | interval completed | f created 0.1..0.0, f open | processed 1 | due in 5 min | f-abroad recorded cancelled, f-asked recorded, f-begun recorded, f-cancelling recorded, f-envelope recorded refunded, f-fast recorded cancelled, f-mixed f-mixed-1 recorded, f-pair f-pair-1 recorded, f-pair f-pair-2 recorded, f-pair recorded, f-part recorded, f-pickup recorded, f-program recorded, f-refunded recorded refunded, f-supported recorded, f-two-places recorded, f-unpaid recorded, f-unplaced recorded, f-untitled recorded | f-abroad closed cancelled accepted, f-asked ready accepted, f-begun on-ebay, f-cancelling ready accepted, f-envelope closed refunded accepted, f-fast closed cancelled accepted, f-mixed on-ebay, f-pair closed accepted, f-part ready accepted, f-pickup on-ebay, f-program ready accepted, f-refunded closed refunded, f-supported ready accepted, f-two-places on-ebay, f-unpaid ready accepted, f-unplaced ready accepted, f-untitled ready accepted | asks: f-abroad ebay-order-cancelled, f-envelope ebay-order-refunded, f-fast ebay-order-cancelled, f-refunded ebay-order-refunded | item-f -1, f-asked sold 1 of 1 at 15.00, item-f -1, f-pair sold 1 of 1 at 15.00, item-unplaced -1, f-unplaced sold 1 of 1 at 15.00, item-f given back, item-f given back | accepted f-asked 15.00+0.00 standard tracked, accepted f-cancelling 15.00+0.00 standard tracked, accepted f-unpaid 15.00+0.00 standard tracked, accepted f-unplaced 15.00+0.00 standard tracked, accepted f-untitled 15.00+0.00 standard tracked, f-abroad cancelled, f-envelope refunded, f-fast cancelled",
  "f-back=ran 1 1 1 | interval completed | f created 0.1..0.0, f open | processed 1 | due in 5 min | f-abroad recorded cancelled, f-asked recorded, f-begun recorded, f-cancelling recorded, f-envelope recorded quantity-changed, f-fast recorded cancelled, f-mixed f-mixed-1 recorded, f-pair f-pair-1 recorded, f-pair f-pair-2 recorded, f-pair recorded, f-part recorded, f-pickup recorded, f-program recorded, f-refunded recorded refunded, f-supported recorded, f-two-places recorded, f-unpaid recorded, f-unplaced recorded, f-untitled recorded | f-abroad closed cancelled accepted, f-asked ready accepted, f-begun on-ebay, f-cancelling ready accepted, f-envelope closed refunded accepted, f-fast closed cancelled accepted, f-mixed on-ebay, f-pair ready accepted, f-part ready accepted, f-pickup on-ebay, f-program ready accepted, f-refunded closed refunded, f-supported ready accepted, f-two-places on-ebay, f-unpaid ready accepted, f-unplaced ready accepted, f-untitled ready accepted | asks: f-abroad ebay-order-cancelled, f-envelope ebay-order-recording-refused, f-fast ebay-order-cancelled, f-refunded ebay-order-refunded",
  "f-paid=ran 3 3 3 | interval completed | r created 3.0..1.0, r created 2.0..0.0, r created 3.0..1.0, r changed 3.0..1.0 | processed 3 | due in 5 min | r-both recorded, r-card recorded, r-done recorded, r-left recorded, r-midway recorded, r-older recorded, r-pair r-pair-2 recorded, r-pair recorded, r-slow recorded, r-unsaid recorded, r-whole recorded | item-r -1, r-older sold 1 of 1 at 15.00, item-r -1, r-card sold 1 of 1 at 15.00, item-r -1, r-done sold 1 of 1 at 15.00, item-r -1, r-whole sold 1 of 1 at 15.00, item-r -1, r-left sold 1 of 1 at 15.00, item-r -1, r-pair sold 1 of 1 at 5.00, item-r -1, r-pair sold 1 of 1 at 15.00, item-r -1, r-both sold 1 of 1 at 15.00, item-r -1, r-unsaid sold 1 of 1 at 15.00, item-r -1, r-slow sold 1 of 1 at 15.00, item-r -1, r-midway sold 1 of 1 at 15.00",
  "f-refunds=ran 1 1 1 | interval completed | r created 1.0..0.0, r open | processed 1 | due in 5 min | r-both recorded refunded refunded 1500, r-card recorded refunded refunded 1500, r-done recorded refunded refunded 1500, r-first recorded refunded, r-left recorded refunded, r-midway recorded refunded refunded 1500, r-older recorded, r-pair r-pair-2 recorded refunded refunded 500, r-pair recorded refunded 500, r-slow recorded refunded 1500, r-unsaid recorded refunded refunded 1500, r-whole recorded refunded | r-both check-sale, r-card check-sale, r-done check-sale, r-first closed refunded, r-midway check-sale, r-older closed refunded, r-pair check-sale, r-slow ready accepted, r-unsaid check-sale, r-whole closed refunded | asks: r-both ebay-order-refunded, r-card ebay-order-refunded, r-done ebay-order-refunded, r-first ebay-order-refunded, r-left ebay-order-refunded, r-midway ebay-order-refunded, r-pair ebay-order-refunded, r-unsaid ebay-order-refunded, r-whole ebay-order-refunded | item-r -1, r-first sold 1 of 1 at 15.00 | accepted r-slow 15.00+0.00 standard tracked",
  "f-refunds-unsaid=ran 1 1 1 | interval completed | r created 1.0..0.0, r open | processed 1 | due in 5 min | r-both recorded refunded cancelled, r-card recorded refunded refunded 1500, r-done recorded refunded answered, r-first recorded refunded, r-left recorded refunded answered, r-midway recorded refunded refunded 1500, r-older recorded, r-pair r-pair-2 recorded refunded refunded 500, r-pair recorded refunded 500, r-slow recorded, r-unsaid recorded refunded refunded 1500, r-whole recorded refunded | r-both closed cancelled, r-card check-sale, r-done on-ebay, r-first closed refunded, r-midway check-sale, r-older closed refunded, r-pair check-sale, r-slow ready accepted, r-unsaid check-sale, r-whole closed refunded | asks: r-both ebay-order-refunded, r-card ebay-order-refunded, r-first ebay-order-refunded, r-midway ebay-order-refunded, r-pair ebay-order-refunded, r-unsaid ebay-order-refunded, r-whole ebay-order-refunded | item-r given back",
  "f-refunds-undone=ran 3 3 3 | interval completed | r created 1.0..0.0, r open, r created 3.0..1.0, r changed 3.0..1.0, r created 1.0..1.0, r changed 1.0..1.0 | processed 3 | due in 5 min | r-both recorded refunded cancelled, r-card recorded, r-done recorded quantity-changed, r-first recorded refunded, r-left recorded refunded answered, r-midway recorded refunded refunded 1500, r-older recorded quantity-changed, r-pair r-pair-2 recorded refunded refunded 500, r-pair recorded refunded 500, r-slow recorded refunded refunded 1500, r-unsaid recorded, r-whole recorded quantity-changed | r-both closed cancelled, r-card ready accepted, r-done check-sale, r-first closed refunded, r-midway check-sale, r-older closed refunded, r-pair closed, r-slow check-sale accepted, r-unsaid ready accepted, r-whole closed refunded | asks: r-both ebay-order-refunded, r-done ebay-order-recording-refused, r-first ebay-order-refunded, r-midway ebay-order-refunded, r-older ebay-order-recording-refused, r-pair ebay-order-refunded, r-slow ebay-order-refunded, r-whole ebay-order-recording-refused | accepted r-card 15.00+0.00 standard tracked, accepted r-unsaid 15.00+0.00 standard tracked",
  "f-refunds-settled=ran 3 3 3 | interval completed | r created 1.0..0.0, r open, r created 3.0..1.0, r changed 3.0..1.0, r created 1.0..1.0, r changed 1.0..1.0 | processed 3 | due in 5 min | r-both recorded refunded cancelled, r-card recorded, r-done recorded quantity-changed answered, r-first recorded refunded, r-left recorded refunded answered, r-midway recorded refunded refunded 1500, r-older recorded quantity-changed answered, r-pair r-pair-2 recorded refunded refunded 500, r-pair recorded refunded 500, r-slow recorded refunded refunded 1500, r-unsaid recorded, r-whole recorded quantity-changed answered | r-both closed cancelled, r-card ready accepted, r-done on-ebay, r-first closed refunded, r-midway check-sale, r-older closed refunded, r-pair closed, r-slow check-sale accepted, r-unsaid ready accepted, r-whole closed refunded | asks: r-both ebay-order-refunded, r-first ebay-order-refunded, r-midway ebay-order-refunded, r-pair ebay-order-refunded, r-slow ebay-order-refunded",
  "g-shipped=ran 14 14 10 | interval completed | 23 requests | processed 14 | unsent: g-busy due in 1 min after 1, g-down due in 1 min after 1, g-lost due in 1 min after 1, g-taken due in 1 min after 1 | told of g-denied rejected permission-needed, told of g-disconnected rejected not-connected, told of g-down-for-days rejected unavailable, told of g-empty rejected order-not-found, told of g-known applied, told of g-missing rejected order-not-found, told of g-part applied, told of g-told applied, told of g-wrong rejected refused, told of g/odd id? applied",
  "g-again=ran 4 4 1 | interval completed | known g-busy, known g-down, known g-lost, known g-taken | processed 4 | unsent: g-busy due in 2 min after 2, g-down due in 2 min after 2, g-taken due in 2 min after 2 | told of g-lost applied",
  "g-at-last=ran 3 3 3 | interval completed | known g-busy, tell g-busy, known g-down, tell g-down, known g-taken, tell g-taken | processed 3 | told of g-busy applied, told of g-down applied, told of g-taken applied",
  "g-unknowable=ran 1 1 1 | interval completed | known g-later | processed 1 | told of g-later rejected permission-needed",
  "h-before-of-h=h-both wanted:succeeded+wanted:failed stopped looked at again | h-due-later wanted:succeeded looked at again | h-due-over wanted:succeeded looked at again | h-due-unshown wanted:succeeded looked at again | h-due-waiting wanted:pending looked at again | h-due wanted:succeeded looked at again | h-ended wanted:failed stopped | h-gone wanted:failed stopped | h-hidden wanted:failed stopped | h-newer wanted:failed+wanted:pending stopped | h-refused-lately wanted:failed stopped | h-refused wanted:failed stopped | h-unreadable wanted:failed stopped | h-unsure-lately wanted:failed stopped | h-unsure wanted:failed stopped | h-unwanted wanted:failed stopped",
  "h-again=ran 11 11 11 | interval completed | processed 11",
  "h-again-of-h=h-both wanted:succeeded+wanted:failed+again:pending | h-due-later wanted:succeeded looked at again | h-due-over wanted:succeeded looked at again | h-due-unshown wanted:succeeded | h-due-waiting wanted:pending | h-due wanted:succeeded+again:pending | h-ended wanted:failed | h-gone wanted:failed stopped | h-hidden wanted:failed stopped | h-newer wanted:failed+wanted:pending | h-refused-lately wanted:failed stopped | h-refused wanted:failed+again:pending | h-unreadable wanted:failed | h-unsure-lately wanted:failed stopped | h-unsure wanted:failed+again:pending | h-unwanted wanted:failed",
  "h-again-of-h-away=h-away-due wanted:succeeded looked at again | h-away-refused wanted:failed stopped",
  "h-again-of-h-live=h-live-due wanted:succeeded looked at again | h-live-refused wanted:failed stopped",
  "h-nothing=ran 0 0 0 | interval completed | processed 0",
  "h-moved=ran 1 0 0 | interval unfinished | failed: stale-fence",
  "h-moved-of-h=h-both wanted:succeeded+wanted:failed+again:pending | h-due-later wanted:succeeded | h-due-over wanted:succeeded | h-due-unshown wanted:succeeded | h-due-waiting wanted:pending | h-due wanted:succeeded+again:pending | h-ended wanted:failed | h-gone wanted:failed | h-hidden wanted:failed | h-newer wanted:failed+wanted:pending | h-refused-lately wanted:failed | h-refused wanted:failed+again:succeeded+wanted:failed+again:pending stopped | h-unreadable wanted:failed | h-unsure-lately wanted:failed | h-unsure wanted:failed+again:pending | h-unwanted wanted:failed",
  "h-moved-on=ran 1 1 1 | interval completed | processed 1",
  "h-moved-on-of-h=h-both wanted:succeeded+wanted:failed+again:pending | h-due-later wanted:succeeded | h-due-over wanted:succeeded | h-due-unshown wanted:succeeded | h-due-waiting wanted:pending | h-due wanted:succeeded+again:pending | h-ended wanted:failed | h-gone wanted:failed | h-hidden wanted:failed | h-newer wanted:failed+wanted:pending | h-refused-lately wanted:failed | h-refused wanted:failed+again:succeeded+wanted:failed+again:pending | h-unreadable wanted:failed | h-unsure-lately wanted:failed | h-unsure wanted:failed+again:pending | h-unwanted wanted:failed",
  "h-behind=ran 1 0 0 | interval unfinished | failed: Reconciliation repair basis is not current.",
  "h-behind-of-h=h-both wanted:succeeded+wanted:failed+again:pending | h-due-later wanted:succeeded | h-due-over wanted:succeeded | h-due-unshown wanted:succeeded | h-due-waiting wanted:pending | h-due wanted:succeeded+again:pending | h-ended wanted:failed | h-gone wanted:failed | h-hidden wanted:failed | h-newer wanted:failed+wanted:pending | h-refused-lately wanted:failed | h-refused wanted:failed+again:succeeded+wanted:failed+again:succeeded+wanted:failed stopped | h-unreadable wanted:failed | h-unsure-lately wanted:failed | h-unsure wanted:failed+again:pending | h-unwanted wanted:failed",
  "h-looked=ran 1 1 1 | interval completed | processed 1",
  "h-looked-of-h=h-both wanted:succeeded+wanted:failed+again:pending | h-due-later wanted:succeeded | h-due-over wanted:succeeded | h-due-unshown wanted:succeeded | h-due-waiting wanted:pending | h-due wanted:succeeded+again:succeeded | h-ended wanted:failed | h-gone wanted:failed | h-hidden wanted:failed | h-newer wanted:failed+wanted:pending | h-refused-lately wanted:failed | h-refused wanted:failed+again:succeeded+wanted:failed+again:succeeded+wanted:failed | h-unreadable wanted:failed | h-unsure-lately wanted:failed | h-unsure wanted:failed+again:pending | h-unwanted wanted:failed",
  "h-looked-since=ran 1 0 0 | interval unfinished | failed: Reconciliation repair identity was reused with different input.",
  "h-looked-since-of-h=h-both wanted:succeeded+wanted:failed+again:pending | h-due-later wanted:succeeded | h-due-over wanted:succeeded | h-due-unshown wanted:succeeded | h-due-waiting wanted:pending | h-due wanted:succeeded+again:succeeded+wanted:succeeded looked at again | h-ended wanted:failed | h-gone wanted:failed | h-hidden wanted:failed | h-newer wanted:failed+wanted:pending | h-refused-lately wanted:failed | h-refused wanted:failed+again:succeeded+wanted:failed+again:succeeded+wanted:failed | h-unreadable wanted:failed | h-unsure-lately wanted:failed | h-unsure wanted:failed+again:pending | h-unwanted wanted:failed",
  "h-out=ran 3 3 3 | interval completed | processed 3",
  "h-out-of-h-out=h-out-elsewhere wanted:failed stopped | h-out-held wanted:failed+again:pending | h-out-hidden wanted:failed stopped | h-out-part-held wanted:failed stopped | h-out-released wanted:failed stopped | h-out-sold-before wanted:failed+again:pending | h-out-sold-long-before wanted:failed stopped | h-out-sold wanted:failed+again:pending | h-out-unsure wanted:failed stopped",
  "h-out-nothing=ran 0 0 0 | interval completed | processed 0",
  "h-counts-before=h-younger base 0 | item-h-old base 0",
  "h-counted=ran 0 0 0 | interval completed | processed 0",
  "h-counts=h-younger base 0 | item-h-old base 4 since 120 days",
  "h-counted-once=ran 0 0 0 | interval completed | processed 0",
  "h-counts-after=h-younger base 0 | item-h-old base 4 since 120 days",
  "i-sold=ran 1 0 0 | interval unfinished | i created 0.1..0.0, i open | failed: Inventory stock change pending; durable reservation invalidation must settle before application. | due in 5 min | i-committed recorded, i-free recorded, i-keyed recorded, i-lost recording, i-moved recording, i-open recorded, i-unread recording, i-unsettled recording | i-committed ready accepted, i-free ready accepted, i-keyed ready accepted, i-lost waiting, i-moved waiting, i-open ready accepted, i-unread waiting, i-unsettled waiting | i-open -1, i-open sold 1 of 1 at 15.00, i-committed -1, i-committed sold 1 of 1 at 15.00, i-keyed -1, i-keyed sold 1 of 1 at 15.00, i-free -1, i-free sold 1 of 1 at 15.00 | accepted i-committed 15.00+0.00 standard tracked, accepted i-free 15.00+0.00 standard tracked, accepted i-keyed 15.00+0.00 standard tracked, accepted i-open 15.00+0.00 standard tracked",
  "i-requests=i-committed RELEASED COMMITTED | i-keyed RELEASED ABORTED | i-open RELEASED ABORTED | i-unsettled OPEN",
  "i-settled=ran 1 0 0 | interval unfinished | i created 0.1..0.0, i open | failed: External channel sale storage location does not match the Inventory item. | due in 5 min | i-committed recorded, i-free recorded, i-keyed recorded, i-lost recording, i-moved recording, i-open recorded, i-unread recording, i-unsettled recorded | i-committed ready accepted, i-free ready accepted, i-keyed ready accepted, i-lost waiting, i-moved waiting, i-open ready accepted, i-unread waiting, i-unsettled ready accepted | i-unsettled -1, i-unsettled sold 1 of 1 at 15.00 | accepted i-unsettled 15.00+0.00 standard tracked",
  "i-requests-settled=i-committed RELEASED COMMITTED | i-keyed RELEASED ABORTED | i-open RELEASED ABORTED | i-unsettled RELEASED COMMITTED",
  "i-without-moved=ran 1 0 0 | interval unfinished | i created 0.1..0.0, i open | failed: Inventory stock history is unavailable; reconciliation is required. | due in 5 min | i-committed recorded, i-free recorded, i-keyed recorded, i-lost recording, i-moved recording answered, i-open recorded, i-unread recording, i-unsettled recorded | i-committed ready accepted, i-free ready accepted, i-keyed ready accepted, i-lost waiting, i-moved on-ebay, i-open ready accepted, i-unread waiting, i-unsettled ready accepted",
  "i-without-unread=ran 1 0 0 | interval unfinished | i created 0.1..0.0, i open | failed: Inventory item not found. | due in 5 min | i-committed recorded, i-free recorded, i-keyed recorded, i-lost recording, i-moved recording answered, i-open recorded, i-unread recording answered, i-unsettled recorded | i-committed ready accepted, i-free ready accepted, i-keyed ready accepted, i-lost waiting, i-moved on-ebay, i-open ready accepted, i-unread on-ebay, i-unsettled ready accepted",
  "i-without-lost=ran 1 1 1 | interval completed | i created 0.1..0.0, i open | processed 1 | due in 5 min | i-committed recorded, i-free recorded, i-keyed recorded, i-lost recording answered, i-moved recording answered, i-open recorded, i-unread recording answered, i-unsettled recorded | i-committed ready accepted, i-free ready accepted, i-keyed ready accepted, i-lost on-ebay, i-moved on-ebay, i-open ready accepted, i-unread on-ebay, i-unsettled ready accepted",
  "i-reused=ran 1 1 1 | interval completed | i created 0.1..0.0, i open | processed 1 | due in 5 min | i-committed recorded, i-free refused inventory-refused, i-keyed recorded, i-lost recording answered, i-moved recording answered, i-open recorded, i-unread recording answered, i-unsettled recorded | i-committed ready accepted, i-free check-sale accepted, i-keyed ready accepted, i-lost on-ebay, i-moved on-ebay, i-open ready accepted, i-unread on-ebay, i-unsettled ready accepted | asks: i-free ebay-order-recording-refused",
  "j-overtaken=ran 4 2 1 | interval unfinished | j created 0.1..0.0, j open, j-left created 0.1..0.0, j-taken created 0.1..0.0, known j-moved, tell j-moved | failed: ebay-order-read-claim-lost | due in 5 min | j-late unmapped storage-location-not-found | j-late check-sale | unsent: j-moved due in 30 min | asks: j-late channel-order-unmapped | held unread due in 0 min",
  "j-taken-back=ran 2 2 2 | interval completed | j-taken created 0.1..0.0, j-taken open, known j-moved | processed 2 | due in 5 min | j-late unmapped storage-location-not-found | j-late check-sale | asks: j-late channel-order-unmapped | due in 5 min | j-taken-1 recorded | j-taken-1 ready accepted | item-j-taken -1, j-taken-1 sold 1 of 1 at 15.00 | accepted j-taken-1 15.00+0.00 standard tracked, told of j-moved applied",
  "j-answered=ran 1 1 1 | interval completed | j created 0.1..0.0, j open | processed 1 | due in 5 min | j-first recorded, j-late unmapped storage-location-not-found answered | j-first ready accepted, j-late on-ebay | item-first -1, j-first sold 1 of 1 at 15.00 | accepted j-first 15.00+0.00 standard tracked",
  "j-refused=ran 3 0 0 | interval unfinished | j-refused created 0.1..0.0, j-refused open, j-unkept created 0.1..0.0, j-unkept open, known j-end, tell j-end | failed: Failed to append events in a caller-owned Postgres transaction. | due in 5 min | j-event recording, j-row recording | j-event waiting, j-row waiting | unsent: j-end due in 3 min | due in 5 min | j-kept recorded | item-row -1, j-row sold 1 of 1 at 15.00, item-j-unkept -1, j-kept sold 1 of 1 at 15.00",
  "j-allowed=ran 3 3 3 | interval completed | j-refused created 0.1..0.0, j-refused open, j-unkept created 0.1..0.0, j-unkept open, known j-end | processed 3 | due in 5 min | j-event recorded, j-row recorded | j-event ready accepted, j-row ready accepted | due in 5 min | j-kept recorded | j-kept ready accepted | item-event -1, j-event sold 1 of 1 at 15.00 | accepted j-event 15.00+0.00 standard tracked, accepted j-kept 15.00+0.00 standard tracked, accepted j-row 15.00+0.00 standard tracked, told of j-end applied",
  "o-sold=ran 1 0 0 | interval unfinished | o created 0.1..0.0, o open | failed: Failed to append events in a caller-owned Postgres transaction. | due in 5 min | o-late recording, o-refused recorded, o-stays recorded, o-told recorded, o-unsettled recorded | o-late waiting, o-refused ready accepted, o-stays ready accepted, o-told ready accepted, o-unsettled ready accepted | item-o -1, o-told sold 1 of 1 at 15.00, item-o -1, o-refused sold 1 of 1 at 15.00, item-o -1, o-unsettled sold 1 of 1 at 15.00, item-o -1, o-stays sold 1 of 1 at 15.00 | accepted o-refused 15.00+0.00 standard tracked, accepted o-stays 15.00+0.00 standard tracked, accepted o-told 15.00+0.00 standard tracked, accepted o-unsettled 15.00+0.00 standard tracked",
  "o-cancelled=ran 1 0 0 | interval unfinished | o created 0.1..0.0, o open | failed: Failed to append events in a caller-owned Postgres transaction. | due in 5 min | o-late recorded cancelled, o-refused recorded cancelled, o-stays recorded, o-told recorded cancelled, o-unsettled recorded cancelled | o-late closed cancelled, o-refused closed cancelled accepted, o-stays ready accepted, o-told closed cancelled accepted, o-unsettled closed cancelled accepted | asks: o-late ebay-order-cancelled, o-refused ebay-order-cancelled, o-told ebay-order-cancelled, o-unsettled ebay-order-cancelled | item-o -1, o-late sold 1 of 1 at 15.00, item-o given back, item-o given back, item-o given back | o-refused cancelled, o-told cancelled, o-unsettled cancelled",
  "o-mended=ran 1 1 1 | interval completed | o created 0.1..0.0, o open | processed 1 | due in 5 min | o-late recorded cancelled, o-refused recorded cancelled, o-stays recorded, o-told recorded cancelled, o-unsettled recorded cancelled | o-late closed cancelled, o-refused closed cancelled accepted, o-stays ready accepted, o-told closed cancelled accepted, o-unsettled closed cancelled accepted | asks: o-late ebay-order-cancelled, o-refused ebay-order-cancelled, o-told ebay-order-cancelled, o-unsettled ebay-order-cancelled | item-o given back",
  "o-again=ran 1 1 1 | interval completed | o created 0.1..0.0, o open | processed 1 | due in 5 min | o-late recorded cancelled, o-refused recorded cancelled, o-stays recorded, o-told recorded cancelled, o-unsettled recorded cancelled | o-late closed cancelled, o-refused closed cancelled accepted, o-stays ready accepted, o-told closed cancelled accepted, o-unsettled closed cancelled accepted | asks: o-late ebay-order-cancelled, o-refused ebay-order-cancelled, o-told ebay-order-cancelled, o-unsettled ebay-order-cancelled",
  "k-resent=died | interval unfinished",
  "k-resent-of-k-lane=k-resent wanted:failed+again:pending stopped",
  "k-resent-mended=ran 1 1 1 | interval completed",
  "k-resent-mended-of-k-lane=k-resent wanted:failed+again:pending",
  "k-asked=died | interval unfinished | k created 0.1..0.0 | held unread due in -10 min | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-asked-mended=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded | k-asked ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-asked sold 1 of 1 at 15.00 | accepted k-asked 15.00+0.00 standard tracked",
  "k-waiting=died | interval unfinished | k created 0.1..0.0 | held due in -10 min | k-asked recorded, k-waiting recording | k-asked ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-waiting-mended=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-waiting recorded | k-asked ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-waiting sold 1 of 1 at 15.00 | accepted k-waiting 15.00+0.00 standard tracked",
  "k-recording=died | interval unfinished | k created 0.1..0.0 | held due in -10 min | k-asked recorded, k-recording recording, k-waiting recorded | k-asked ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-recording-mended=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-recording sold 1 of 1 at 15.00 | accepted k-recording 15.00+0.00 standard tracked",
  "k-recorded=died | interval unfinished | k created 0.1..0.0 | held due in -10 min | k-asked recorded, k-recorded recording, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-recorded sold 1 of 1 at 15.00",
  "k-recorded-mended=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | accepted k-recorded 15.00+0.00 standard tracked",
  "k-outrun=lease lost | interval unfinished | k created 0.1..0.0 | held due in -10 min | k-asked recorded, k-outrun recording, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-outrun-mended=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-outrun sold 1 of 1 at 15.00 | accepted k-outrun 15.00+0.00 standard tracked",
  "k-cut=ran 1 0 0 | interval unfinished | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-cut recording, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut waiting, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-cut-mended=ran 1 1 1 | interval completed | due in 5 min | k-asked recorded, k-cut recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut waiting, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-cut sold 1 of 1 at 15.00",
  "k-cut-channels=drain unconfirmed | interval unfinished | k created 0.1..0.0 | held due in -10 min | k-asked recorded, k-cut recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut waiting, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-cut-channels-mended=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-cut-channels sold 1 of 1 at 15.00 | accepted k-cut 15.00+0.00 standard tracked, accepted k-cut-channels 15.00+0.00 standard tracked",
  "k-locked=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-locked sold 1 of 1 at 15.00 | accepted k-locked 15.00+0.00 standard tracked",
  "k-locked-mended=ran 1 1 1 | interval completed | due in 5 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-locked-out=ran 1 0 0 | interval unfinished | k created 0.1..0.0 | held due in -10 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min",
  "k-locked-out-mended=ran 1 1 1 | interval completed | k created 0.1..0.0, k open | due in 5 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-locked-out recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-locked-out ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 1440 min, k-unkept due in 1440 min | item-k -1, k-locked-out sold 1 of 1 at 15.00 | accepted k-locked-out 15.00+0.00 standard tracked",
  "k-taken=died | interval unfinished | known k-taken, tell k-taken | due in 1440 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-locked-out recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-locked-out ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-taken due in 3 min, k-unkept due in 1440 min",
  "k-taken-mended=ran 1 1 1 | interval completed | known k-taken | due in 1440 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-locked-out recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-locked-out ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-unkept due in 1440 min | told of k-taken applied",
  "k-unkept=died | interval unfinished | known k-unkept, tell k-unkept | due in 1440 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-locked-out recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-locked-out ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min, k-unkept due in 3 min",
  "k-unkept-mended=ran 1 1 1 | interval completed | known k-unkept | due in 1440 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-locked-out recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-locked-out ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | unsent: k-stolen due in 1440 min | told of k-unkept applied",
  "k-stolen=lease lost | interval unfinished | known k-stolen, tell k-stolen | due in 1440 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-locked-out recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-locked-out ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted | told of k-stolen applied",
  "k-stolen-mended=ran 0 0 0 | interval completed | due in 1440 min | k-asked recorded, k-cut recorded, k-cut-channels recorded, k-locked recorded, k-locked-out recorded, k-outrun recorded, k-recorded recorded, k-recording recorded, k-waiting recorded | k-asked ready accepted, k-cut ready accepted, k-cut-channels ready accepted, k-locked ready accepted, k-locked-out ready accepted, k-outrun ready accepted, k-recorded ready accepted, k-recording ready accepted, k-waiting ready accepted",
  "k-in-all=9 orders | 9 sales, -9 pieces | k-stolen, k-taken, k-unkept",
  "l-at-once=9 items | 18 requests | 6 shipments told | item-l-one -3, item-l-three -3, item-l-two -3",
  "l-at-once-l-one=due in 5 min | l-one-1 recorded, l-one-2 recorded, l-one-3 recorded | l-one-1 ready accepted, l-one-2 ready accepted, l-one-3 ready accepted",
  "l-at-once-l-two=due in 5 min | l-two-1 recorded, l-two-2 recorded, l-two-3 recorded | l-two-1 ready accepted, l-two-2 ready accepted, l-two-3 ready accepted",
  "l-at-once-l-three=due in 5 min | l-three-1 recorded, l-three-2 recorded, l-three-3 recorded | l-three-1 ready accepted, l-three-2 ready accepted, l-three-3 ready accepted",
  "l-incumbent=processed 1 | l-one created 0.1..0.0, l-one open | item-l-one -4, item-l-three -3, item-l-two -3",
  "l-native=ran 1 1 1 | interval completed | l-one created 0.1..0.0, l-one open | due in 5 min | l-one-1 recorded, l-one-2 recorded, l-one-3 recorded, l-one-4 recorded, l-one-5 recorded | l-one-1 ready accepted, l-one-2 ready accepted, l-one-3 ready accepted, l-one-4 ready accepted, l-one-5 ready accepted | item-l-one -1, l-one-5 sold 1 of 1 at 15.00 | accepted l-one-5 15.00+0.00 standard tracked",
  "l-in-all=item-l-one -5, item-l-three -3, item-l-two -3",
  "m-silent=ran 2 2 0 | interval completed | m created 0.1..0.0, known m-shipped, tell m-shipped | unread due in 1 min after 1 unavailable | unsent: m-shipped due in 1 min after 1",
  "m-answered=ran 11 11 11 | interval completed | m created 0.1..0.0, m open, known k-stolen, known k-taken, known k-unkept, known l-one-shipped-1, known l-one-shipped-2, known l-three-shipped-1, known l-three-shipped-2, known l-two-shipped-1, known l-two-shipped-2, known m-shipped | due in 5 min | m-1 recorded | m-1 ready accepted | item-m -1, m-1 sold 1 of 1 at 15.00 | accepted m-1 15.00+0.00 standard tracked, told of k-stolen applied, told of k-taken applied, told of k-unkept applied, told of l-one-shipped-1 applied, told of l-one-shipped-2 applied, told of l-three-shipped-1 applied, told of l-three-shipped-2 applied, told of l-two-shipped-1 applied, told of l-two-shipped-2 applied, told of m-shipped applied",
  "n-woke=ran 2 2 2 | interval completed | n created 0.1..0.0, n open, known n-shipped, tell n-shipped | processed 2 | due in 5 min | n-1 recorded | n-1 ready accepted | item-n -1, n-1 sold 1 of 1 at 15.00 | accepted n-1 15.00+0.00 standard tracked, told of n-shipped applied",
  "n-wakes=channels channels.order-fulfillment-observation.accepted | channels channels.tracking-writeback.reported | inventory inventory.external-channel-sale.recorded | inventory inventory.item.adjusted",
  "n-incumbent-wakes=inventory inventory.external-channel-sale.recorded | inventory inventory.item.adjusted",
  "p-added=ran 2 2 2 | interval completed | p created 1.2..0.0, p open, p created 1.2..1.0, p changed 1.2..1.0 | processed 2 | due in 5 min | p-all recorded, p-before in-check, p-both-1 recorded, p-both-2 recorded, p-managed-1 in-check, p-some in-check, p-uncounted in-check | p-all ready accepted, p-before check-sale, p-both-1 ready accepted, p-both-2 ready accepted, p-managed-1 check-sale, p-some check-sale, p-uncounted check-sale | asks: p-before ebay-order-in-check-interval, p-managed-1 ebay-order-in-check-interval, p-some ebay-order-in-check-interval, p-uncounted ebay-order-in-check-interval | item-p1 -1, p-all sold 1 of 1 at 15.00, item-p5 -1, p-both-1 sold 1 of 1 at 15.00, item-p5 -1, p-both-2 sold 1 of 1 at 15.00 | accepted p-all 15.00+0.00 standard tracked, accepted p-both-1 15.00+0.00 standard tracked, accepted p-both-2 15.00+0.00 standard tracked",
  "p-links=1 added over | 2 added by its draft over | 3 added over | 5 added over | 6 added over | 9 added over",
  "p-origins=1 sold missing due | 2 sold confirmed due | 3 sold missing before due | 4 seen | 5 sold missing due | 6 seen sold missing due | 7 | 8 sold missing due | 9 sold missing due",
  "p-more=ran 1 1 1 | interval completed | p created 1.0..0.0, p open | processed 1 | due in 5 min | p-all recorded, p-before in-check, p-both-1 recorded, p-both-2 recorded, p-managed-2 recorded, p-managed-3 unmapped sku-missing, p-rest in-check, p-some in-check, p-uncounted in-check, p-unheard recorded | p-all ready accepted, p-before check-sale, p-both-1 ready accepted, p-both-2 ready accepted, p-managed-1 on-ebay, p-managed-2 ready accepted, p-managed-3 check-sale, p-rest check-sale, p-some check-sale, p-uncounted check-sale, p-unheard ready accepted | asks: p-before ebay-order-in-check-interval, p-managed-3 channel-order-unmapped, p-rest ebay-order-in-check-interval, p-some ebay-order-in-check-interval, p-uncounted ebay-order-in-check-interval | item-p8 -1, p-unheard sold 1 of 1 at 15.00, item-p9 -1, p-managed-2 sold 1 of 1 at 15.00 | accepted p-managed-2 15.00+0.00 standard tracked, accepted p-unheard 15.00+0.00 standard tracked",
  "p-links-later=1 added over | 2 added by its draft over | 3 added over | 5 added over | 6 added over | 8 added over | 9 | 9 added over",
  "p-origins-later=1 sold missing due | 2 sold missing due | 3 sold missing before due | 4 seen | 5 sold missing due | 6 seen sold missing due | 7 | 8 sold missing due | 9 sold missing due",
  "p-answered=ran 1 1 1 | interval completed | p created 1.0..0.0, p open | processed 1 | due in 5 min | p-all recorded, p-before recorded, p-both-1 recorded, p-both-2 recorded, p-last recorded, p-managed-2 recorded, p-managed-3 unmapped sku-missing, p-rest in-check answered, p-some in-check answered, p-uncounted in-check, p-unheard recorded | p-all ready accepted, p-before ready accepted, p-both-1 ready accepted, p-both-2 ready accepted, p-last ready accepted, p-managed-1 on-ebay, p-managed-2 closed accepted, p-managed-3 closed, p-rest closed, p-some on-ebay, p-uncounted check-sale, p-unheard ready accepted | asks: p-managed-3 channel-order-unmapped, p-uncounted ebay-order-in-check-interval | item-p3 -1, p-before sold 1 of 1 at 15.00, item-p2 -1, p-last sold 1 of 1 at 15.00 | accepted p-before 15.00+0.00 standard tracked, accepted p-last 15.00+0.00 standard tracked",
  "p-origins-answered=1 sold missing due | 2 sold missing confirmed due | 3 sold missing before due | 4 seen | 5 sold missing due | 6 seen sold missing due | 7 | 8 sold missing due | 9 sold missing due",
  "p-twice=ran 1 1 1 | interval completed | p-twice created 3.0..1.0, p-twice changed 3.0..1.0 | processed 1 | due in 4 min | p-once recorded | item-twice -1, p-once sold 1 of 1 at 15.00",
];

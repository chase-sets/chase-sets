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
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryChannelSkuReadPort } from "@chase-sets/inventory/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as channels } from "../../../index";
import {
  createChannelsWorkerExternalChannelSaleCanceller,
  createChannelsWorkerExternalChannelSaleRecorder,
} from "../../../support/runtime-support/worker-jobs";
import { sellerInventoryTenantId } from "../../reconciliation/api/sale-recorder";
import { admitConnectorInbound } from "../../connector-feed/read-model/inbound";
import { canarySalePullId } from "../../outbound-sync/domain/ready-to-ship-canary";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import {
  composeTcgplayerOrderInbound,
  historyAbsorptionPullId,
  type TcgplayerOrderObservation,
  type TcgplayerOrderRecord,
  type TcgplayerPullSummary,
} from "../domain/contracts";
import type { HistoricalOrder } from "../domain/history";
import { absorbHistoricalOrder } from "../read-model/absorption";
import { answerOrderToCheck } from "../read-model/orders-to-check";

const name = "channels_tcgplayer_orders_parity";
const job = "channels-tcgplayer-orders";
const channel = "platform_event_store_commits";
const intervalMs = 60_000;
const roles = [
  "tcgplayer_orders_target_writer",
  "tcgplayer_orders_lease_writer",
  "tcgplayer_orders_inventory_writer",
  "tcgplayer_orders_terminal_writer",
] as const;
// Each side has every database of its own.
const schemas = [
  "tcgplayer_orders_native",
  "tcgplayer_orders_control",
  "tcgplayer_orders_native_inventory",
  "tcgplayer_orders_marketplace",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_inventory",
  "incumbent_marketplace",
] as const;
type Side = Readonly<Record<"channels" | "control" | "stock" | "terminals", PgTransactionalPool>>;
type Line = TcgplayerOrderObservation["lines"][number];

function configuration() {
  const url = process.env.CHANNELS_TCGPLAYER_ORDERS_URL,
    marker = process.env.CHANNELS_TCGPLAYER_ORDERS_MARKER,
    binary = process.env.CHANNELS_TCGPLAYER_ORDERS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_TCGPLAYER_ORDERS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_tcgplayer_orders_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_tcgplayer_orders_parity$/u.test(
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
    throw new Error("invalid channels TCGplayer orders fixture");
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
          [name, "channels-tcgplayer-orders-parity:" + marker, roles, major],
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
  await native.channels
    .query(`GRANT SELECT ON channel_connections,channels_connection_facts,channels_listing_publication_facts,
          channels_inventory_item_facts,channels_channel_listing_links,channel_tcgplayer_row_handovers,channel_connector_inbound_events,
          channel_connector_inbound_payloads,channel_ready_to_ship_canaries,channel_order_absorption,platform_policy_documents,
          channel_fulfillment_observations,channels_ebay_order_lines TO tcgplayer_orders_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_order_consumer,channel_order_observations,channel_order_pulls,channel_order_attention,
          event_store_streams TO tcgplayer_orders_target_writer;
        GRANT SELECT,INSERT ON channel_order_lines,channel_recorded_sale_receipts,event_store_events TO tcgplayer_orders_target_writer;
        GRANT SELECT,UPDATE,DELETE ON channel_seller_market_evidence_pending_withdrawals TO tcgplayer_orders_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO tcgplayer_orders_target_writer`);
  await native.stock
    .query(`GRANT SELECT ON inventory_items,inventory_import_batches,inventory_import_batch_rows TO tcgplayer_orders_inventory_writer;
        GRANT SELECT,INSERT,UPDATE ON inventory_item_adjustment_idempotency,event_owner_stream_inbound_evidence,event_owner_stream_invalidations,
          event_store_streams TO tcgplayer_orders_inventory_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations TO tcgplayer_orders_inventory_writer;
        GRANT SELECT,INSERT ON event_store_events TO tcgplayer_orders_inventory_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO tcgplayer_orders_inventory_writer`);
  await native.terminals.query(`GRANT SELECT ON event_configuration_store_identity TO tcgplayer_orders_terminal_writer;
        GRANT SELECT,UPDATE ON event_request_terminals TO tcgplayer_orders_terminal_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO tcgplayer_orders_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO tcgplayer_orders_lease_writer`);
  return { native, inc, passwords };
}

/** The worker's own scheduled runner of the job, with its own sale recorder and stock count. */
function incumbent({ channels: target, control, stock, terminals }: Side) {
  const inventory = inventoryModule.createServices(createProjectionAwarePool(stock), {
    stockReservationConsumerPool: terminals,
  });
  const runners = channels.workerJobFactories.createChannelsScheduledReconciliationRunners({
    services: {
      channels: channels.createServices(createProjectionAwarePool(target), {
        channelSaleRecorder: createChannelsWorkerExternalChannelSaleRecorder(stock, terminals),
        channelSaleCanceller: createChannelsWorkerExternalChannelSaleCanceller(stock, terminals),
        channelSkuReads: createInventoryChannelSkuReadPort(() => inventory),
      }),
    },
    controlPlane: createPostgresPlatformControlPlane(control),
  });
  const [runner, ...others] = runners.filter((runner) => runner.name === job);
  expect(others).toEqual([]);
  expect(runner).toMatchObject({ kind: "job" });
  expect(runner!.leaseName).toBeUndefined();
  return runner!;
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

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Every table a pass may write to, by its database. */
const written = {
  stock: [
    "event_store_streams",
    "inventory_item_adjustment_idempotency",
    "event_owner_stream_inbound_evidence",
    "event_owner_stream_invalidations",
    "event_owner_stream_reservations",
  ],
  channels: [
    "event_store_streams",
    "channel_order_consumer",
    "channel_order_observations",
    "channel_order_lines",
    "channel_recorded_sale_receipts",
    "channel_order_pulls",
    "channel_order_attention",
    "channel_seller_market_evidence_pending_withdrawals",
  ],
  terminals: ["event_request_terminals"],
} as const;

/** The members of a row that count its writes, which a pass that took two turns wrote once more. */
type Uncounted = readonly "revision"[];
type Compared = Readonly<{ uncounted?: Uncounted; unordered?: true }>;
/**
 * Everything a side holds, with what each runtime makes for itself named by what it is: an event by
 * its place in its stream, a collision by its place among its item's, a claim by its form, and a
 * time of this run only as one. The fixture's own times are older than the run.
 */
async function kept(side: Side, since: number, { uncounted = [], unordered }: Compared = {}) {
  const named = new Map<string, string>();
  const plain = <T>(value: T): T =>
    JSON.parse(
      JSON.stringify(value)
        .replace(/\b(?:evt|ihc)_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
        .replace(/\biaj_[0-9A-HJKMNP-TV-Z]{26}\b/gu, "a claim")
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)/gu, (at) => {
          const time = Date.parse(at);
          return time >= since - 60_000 && time <= Date.now() + 300_000 ? "recent" : at;
        }),
    ) as T;
  const collisions = await all(
    side.stock,
    `SELECT payload->>'collisionId' AS id,'collision '||(payload->>'itemId')||' '||row_number() OVER (PARTITION BY payload->>'itemId'
        ORDER BY global_position) AS name FROM event_store_events WHERE event_type='inventory.hold-collision-recorded'`,
  );
  for (const { id, name } of collisions) named.set(String(id), String(name));
  const stores = ["stock", "channels"] as const;
  for (const database of stores)
    for (const { id, name } of await all(
      side[database],
      "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
    ))
      named.set(String(id), plain(String(name)));
  const found: Record<string, unknown> = {};
  for (const database of stores) {
    // A position is the store's own, and a rolled back append spends some. A sale is recorded a
    // moment after the time it is committed for. A cancellation names the position of its own store's stock change.
    const events = plain(
      await all(
        side[database],
        `SELECT (to_jsonb(e)-'global_position') #- '{payload,stockChange,globalPosition}' AS event,NOT payload ? 'stockChange' OR EXISTS (
              SELECT FROM event_store_events change WHERE change.event_id=e.payload->'stockChange'->>'eventId'
                AND change.global_position::text=e.payload->'stockChange'->>'globalPosition') AS placed,CASE WHEN event_type='inventory.external-channel-sale.recorded'
            THEN occurred_at<=recorded_at AND payload->'result'->>'committedAt'=to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE occurred_at=recorded_at END AS timed FROM event_store_events e ORDER BY e.global_position`,
      ),
    );
    for (const { event, ...right } of events)
      expect(right, JSON.stringify(event)).toEqual({ placed: true, timed: true });
    found[database + " events"] = unordered ? events.map((event) => JSON.stringify(event)).sort() : events;
  }
  for (const [database, tables] of Object.entries(written) as [keyof typeof written, readonly string[]][]) {
    const db = side[database];
    for (const table of tables) {
      // The incumbent claims a sale's journal row before it knows that the sale commits.
      const only = table === "inventory_item_adjustment_idempotency" ? "WHERE status='completed'" : "";
      const rows = await all(db, `SELECT to_jsonb(t)-$1::text[] AS row FROM ${table} t ${only}`, [uncounted]);
      found[`${database} ${table}`] = plain(rows)
        .map(({ row }) => JSON.stringify(row))
        .sort();
    }
    // The row count of every other table: a pass that wrote anywhere else would show.
    const names = await all(
      db,
      `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r'
          AND c.relname<>'inventory_item_adjustment_idempotency' ORDER BY 1`,
    );
    found[database + " counts"] = await all(
      db,
      names
        .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
        .join(" UNION ALL "),
    );
  }
  return found;
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type ProbeInput = { interval?: number; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-tcgplayer-orders-"));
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
      const given = { target, control, inventory, marketplace, marker: config.marker, interval: intervalMs };
      const probe = async (input: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          // Longer than the pass, which ends itself.
          timeout: 90_000,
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
        proc.stdin.end(JSON.stringify({ ...given, ...input }));
        if (!(await done)) throw new Error("channels TCGplayer orders runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 64) throw new Error("invalid runner receipt");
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
  "takes each seller's TCGplayer orders out of stock natively with the incumbent's sales, refusals, issues, pulls, answers, recovery, limits, wakes and handover",
  async () => {
    if (!config) throw new Error("missing channels TCGplayer orders fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [native, inc];
      const since = Date.now();
      /** A time of the fixture's own. */
      const ago = (hours: number) => new Date(since - hours * 3_600_000).toISOString();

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

      const on =
        (database: keyof Side) =>
        async (sql: string, values: readonly unknown[] = []) => {
          for (const side of sides) await side[database].query(sql, values);
        };
      const [inChannels, inStock, inTerminals] = [on("channels"), on("stock"), on("terminals")];
      /** The same event in both Inventories. */
      const stored = async (streamId: string, eventType: string, payload: JsonObject) => {
        const context = {
          tenantId: sellerInventoryTenantId,
          audit: { performedByUserId: "usr_seller", forAccountId: "account-1" },
        };
        for (const { stock } of sides)
          await createPostgresEventStore({ pool: stock }).appendToStream({
            streamId,
            expectedVersion: "any",
            context: context as EventStoreContext,
            events: [{ eventType, payload }],
          });
      };
      for (const location of ["location-1", "location-2"])
        await inStock(
          "INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code) VALUES ($1,'account-1',$1,'US')",
          [location],
        );
      /** Inventory's own view of an item, which says since when its stock is counted. */
      const shown = (id: string, counted = ago(72), total = 10) =>
        inStock(
          `INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity,created_at,updated_at)
            VALUES ($1,'account-1','catalog-1','catalog-1::raw','location-1',$2,$3,$3)`,
          [id, total, counted],
        );
      /** An item of the seller's in Inventory, and as Channels knows it. */
      const item = async (
        id: string,
        given: { total?: number; counted?: string | null; location?: string | null } = {},
      ) => {
        const { total = 10, counted = ago(72), location = "location-1" } = given;
        await stored("inventory.item-" + id, "inventory.item.created", {
          itemId: id,
          accountId: "account-1",
          catalogItemId: "catalog-1",
          productId: "catalog-1::raw",
          selectedOptions: [],
          gradedCard: null,
          storageLocationId: "location-1",
          totalQuantity: total,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
          acquisitionOccurrence: { kind: "unknown" },
        });
        if (counted) await shown(id, counted, total);
        await inChannels(
          `INSERT INTO channels_inventory_item_facts
            (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
            VALUES ($1,'account-1','catalog-1',$2,$3,$4,1)`,
          [id, location, total, ago(72)],
        );
      };
      /** An order of Chase Sets' own that holds some of an item's stock. */
      const held = (id: string, itemId: string, quantity: number) =>
        stored("inventory.hold-hld_" + id, "inventory.hold.placed", {
          holdId: "hld_" + id,
          accountId: "account-1",
          itemId,
          quantity,
          reason: "Ordering commitment",
          notes: null,
          purpose: "order",
          sourceRef: { orderId: "ord_" + id, reservationRequestId: "rsv_" + id },
          expiresAt: null,
        });
      const connected = async (connection: string, provider = "tcgplayer") => {
        await inChannels(
          `INSERT INTO channel_connections
            (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,projection_updated_at,last_stream_version)
            VALUES ($1,'account-1',$2,'sandbox','active',$3::text,$3::text::timestamptz,'[{"storageLocationId":"location-1","revision":1}]',$3::text::timestamptz,1)`,
          [connection, provider, ago(96)],
        );
        await inChannels(
          `INSERT INTO channels_connection_facts
            (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
            VALUES ($1,'account-1',$2,'sandbox','active',$3,1)`,
          [connection, provider, ago(96)],
        );
      };
      /** Lists an item under a SKU, by the key TCGplayer's exports give it. */
      const linked = async (
        connection: string,
        sku: string,
        itemId: string,
        { condition = "Near Mint", account = "account-1" } = {},
      ) => {
        const id = [connection, sku, condition].join(" ");
        await inChannels(
          `INSERT INTO channels_listing_publication_facts
            (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
              selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
            VALUES ($1,$2,$3,'catalog-1','10.00','USD',10,'[]','key','active',$4,1)`,
          ["listing " + id, account, itemId, ago(72)],
        );
        await inChannels(
          `INSERT INTO channels_channel_listing_links
            (connection_id,listing_id,channel_listing_id,external_listing_id,last_desired_state_sequence,last_desired_listing_revision,
              last_desired_state_hash,last_desired_intent,last_desired_payload,publish_state,updated_at,last_stream_version)
            VALUES ($1,$2,$3,$4,1,1,$5,'update','{}','published',$6,1)`,
          [
            connection,
            "listing " + id,
            "link " + id,
            tcgplayerExternalListingId("product:" + sku, condition),
            "1".repeat(64),
            ago(72),
          ],
        );
      };
      const relinked = (connection: string, sku: string, itemId: string) =>
        inChannels("UPDATE channels_listing_publication_facts SET inventory_item_id=$2 WHERE listing_id=$1", [
          `listing ${connection} ${sku} Near Mint`,
          itemId,
        ]);
      /** The job has nothing more to do for these, so the next case is listed first. */
      const retired = (...connections: string[]) =>
        inChannels("UPDATE channel_connections SET provider_key='ebay' WHERE connection_id=ANY($1::text[])", [
          connections,
        ]);

      const line = (
        skuId: string | null,
        quantity = 1,
        unitPriceAmount = "10.00",
        productId: string | null = "202",
      ): Line => ({
        productId,
        skuId,
        quantity,
        unitPriceAmount,
      });
      const order = (
        orderNumber: string,
        lines: readonly Line[] = [line("101")],
        over: Partial<TcgplayerOrderObservation> = {},
      ): TcgplayerOrderObservation => ({
        version: 1,
        kind: "order",
        pullId: "pull-" + orderNumber,
        orderNumber,
        soldAt: ago(2),
        cancelled: false,
        lines,
        ...over,
      });
      const summary = (
        pullId: string,
        totalOrders: number,
        over: Partial<TcgplayerPullSummary> = {},
      ): TcgplayerPullSummary => ({
        version: 1,
        kind: "summary",
        pullId,
        totalOrders,
        pages: [{ offset: 0, count: totalOrders, totalOrders }],
        range: { from: ago(100), to: ago(1) },
        filter: "all",
        completion: "complete",
        unknownReason: null,
        ...over,
      });
      type Envelope = Parameters<typeof admitConnectorInbound>[2];
      const arrived = async (connection: string, envelope: Envelope) => {
        for (const { channels: db } of sides)
          await withPgTransaction(db, (tx) => admitConnectorInbound(tx, connection, envelope, ago(1)));
        return JSON.stringify([connection, envelope.inboundKind, envelope.externalReference]);
      };
      /** What a seller's own browser read of their orders, already sent to Chase Sets. */
      const admit = async (connection: string, ...records: TcgplayerOrderRecord[]) => {
        for (const record of records) await arrived(connection, await composeTcgplayerOrderInbound(record));
      };
      const scope = (connectionId: string) => ({ accountId: "account-1", connectionId });
      let reads = 0;
      /** What the seller's browser read of one order in their history. */
      const reread = async (connection: string, orderNumber: string, over: Partial<HistoricalOrder> = {}) => {
        const read: HistoricalOrder = {
          orderNumber,
          soldAt: ago(2),
          status: "ready",
          lines: [line("101")],
          gross: 1000,
          fees: null,
          shipping: null,
          refund: null,
          ...over,
        };
        for (const { channels: db } of sides)
          expect(
            await withPgTransaction(db, (tx) => absorbHistoricalOrder(tx, scope(connection), read, new Date(ago(1)))),
          ).toBe(true);
        // The first read of every order has the same sequence, so nothing says which goes first.
        await inChannels(
          `UPDATE channel_order_observations SET attempted_at='1970-01-01T00:00:00Z'::timestamptz+$2::int*interval '1 second'
            WHERE connection_id=$1 AND pull_id=$3 AND attempted_at='1970-01-01T00:00:00Z'`,
          [connection, ++reads, historyAbsorptionPullId],
        );
      };
      /** From when an order of the seller's history is taken out of stock, and from when it may be. */
      const cutoff = (connection: string, absorb: string | null, interval: string | null = null) =>
        inChannels(
          `INSERT INTO channel_order_absorption (connection_id,account_id,absorb_from,interval_from,snapshot_id,snapshot_captured_at,updated_at)
            VALUES ($1,'account-1',$2::timestamptz,$3::text::timestamptz,CASE WHEN $3::text IS NOT NULL THEN 'snapshot-1' END,$3::text::timestamptz,$4::timestamptz)
            ON CONFLICT (connection_id) DO UPDATE SET absorb_from=excluded.absorb_from,interval_from=excluded.interval_from,
              snapshot_id=excluded.snapshot_id,snapshot_captured_at=excluded.snapshot_captured_at,updated_at=excluded.updated_at`,
          [connection, absorb, interval, ago(1)],
        );
      const answer = async (connection: string, orderNumber: string, outcome: "handled" | "record") => {
        const now = new Date();
        for (const { channels: db } of sides)
          expect(
            await withPgTransaction(db, (tx) =>
              answerOrderToCheck(tx, scope(connection), { orderNumber, outcome }, now),
            ),
          ).toBe("answered");
      };
      /** An exact repricing request's hold on an owner key, and that request's terminal unless it has none yet. */
      const reserved = async (ownerStreamId: string, request: string, status?: "OPEN" | "COMMITTED") => {
        const [reservationId, operationId] = ["res_" + request, "op_" + request];
        const commandFingerprint = "print_" + request;
        const target = { ownerStreamId };
        await inStock(
          `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,
              consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
            VALUES ($1,$2,$3,'repricing-stock',$3,'marketplace','fixture',$4,2,'inventory-fixture',$5::text::jsonb,$6,'OPEN',$7)`,
          [reservationId, operationId, ownerStreamId, request, JSON.stringify(target), commandFingerprint, ago(24)],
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
            preparationDeadline: ago(23),
          };
          await inTerminals(
            `INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at)
              VALUES ('marketplace',$1,$2,$3::text::jsonb,$4,$4)`,
            [request, outcome, JSON.stringify(binding), ago(24)],
          );
        };
        if (status) await settledAs(status);
        return settledAs;
      };

      // What Inventory recorded natively since the last look.
      let looked = 0;
      const moved = async () => {
        const events = await all(
          native.stock,
          `SELECT event_type AS type,payload FROM event_store_events
            WHERE event_type NOT IN ('inventory.item.created','inventory.hold.placed') ORDER BY global_position`,
        );
        const fresh = events.slice(looked).map(({ type, payload }) => {
          const said = payload as Record<string, unknown>;
          switch (type) {
            case "inventory.item.adjusted":
              return `${said.itemId} ${said.quantityDelta}`;
            case "inventory.item.stock-authority-claimed":
              return `${said.itemId} claimed`;
            case "inventory.hold-collision-recorded": {
              const orders = (said.affectedOrders as { orderId: string }[]).map(({ orderId }) => orderId);
              return `${said.refusedQuantity} short for ${orders.join(" ")}`;
            }
            case "inventory.external-channel-sale.recorded": {
              const { orderLineIdentity } = said.saleKey as { orderLineIdentity: string };
              const [, orderNumber, , sku] = JSON.parse(orderLineIdentity) as string[];
              const { appliedQuantity } = said.result as { appliedQuantity: number };
              return `${orderNumber} sold ${appliedQuantity} of ${said.requestedQuantity} ${sku}`;
            }
            case "inventory.external-channel-sale.cancelled":
              return `${said.inventoryItemId} given back`;
            default:
              return String(type);
          }
        });
        looked = events.length;
        return fresh.length > 24 ? `${fresh[0]} to ${fresh.at(-1)}, ${fresh.length} events` : fresh.join(", ");
      };
      /** What each read of a connection's says of its order and lines. */
      const said = async (connection: string) => {
        const reads = await all(
          native.channels,
          `SELECT COALESCE(order_reference,pull_id,'unread') AS read,state,gap_reason AS why,line_outcomes AS outcomes,sale_started AS started
            FROM channel_order_observations WHERE connection_id=$1 ORDER BY order_reference NULLS LAST,pull_id=$2,sequence`,
          [connection, historyAbsorptionPullId],
        );
        const lines = reads.map(({ read, state, why, outcomes, started }) => {
          const each = (
            outcomes as { identity: string; state: string; reason: string | null; detail: string | null }[]
          ).map((outcome) => {
            const of = outcome.identity === "order" ? "order" : String((JSON.parse(outcome.identity) as unknown[])[1]);
            return [of, outcome.state, outcome.reason, outcome.detail].filter(Boolean).join(" ");
          });
          const begun = state === "processing" ? ` began ${(started as unknown[]).length}` : "";
          return `${read} ${state}${why ? " " + String(why) : ""}${begun}${each.length ? ": " + each.join(", ") : ""}`;
        });
        return lines.length > 24 ? `${lines[0]} to ${lines.at(-1)}, ${lines.length} reads` : lines.join("; ");
      };
      const issues = async (connection: string) =>
        (
          await all(
            native.channels,
            `SELECT order_reference AS read,reason,generation::text,resolved_at IS NULL AS open,answer
              FROM channel_order_attention WHERE connection_id=$1 ORDER BY 1,2`,
            [connection],
          )
        )
          .map(({ read, reason, generation, open, answer }) =>
            [read, reason, generation === "1" ? null : "#" + String(generation), open ? "open" : "resolved", answer]
              .filter(Boolean)
              .join(" "),
          )
          .join("; ");
      const pulls = async (connection: string) =>
        (
          await all(
            native.channels,
            `SELECT pull_id AS pull,state,gap_reason AS why,concat_ws('/',order_count,line_count,sale_count,gap_count) AS counts
              FROM channel_order_pulls WHERE connection_id=$1 ORDER BY 1`,
            [connection],
          )
        )
          .map(({ pull, state, why, counts }) => [pull, state, why, counts].filter(Boolean).join(" "))
          .join("; ");

      const comeDue = async () => {
        for (const { control } of sides) await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      /** The incumbent's pass over a side, by its own count or what it threw. */
      const ts = async (side = inc) => {
        try {
          const { processed } = await leased(side.control, "job:" + job, "tcgplayer-orders-incumbent", () =>
            incumbent(side).runOnce({} as never),
          );
          return "processed " + processed;
        } catch (error) {
          return "failed: " + (error instanceof Error ? error.message : "without a reason");
        }
      };
      const parity = async (compared?: Compared) => {
        const [ours, theirs] = [await kept(native, since, compared), await kept(inc, since, compared)];
        for (const what of Object.keys(theirs)) expect(ours[what], what).toEqual(theirs[what]);
      };
      /** A pass while a rival makes it wait for a lock in Inventory, and what changes before it lets go. */
      const against = async (
        side: Side,
        locked: (rival: PgQueryable) => Promise<unknown>,
        pass: () => Promise<string>,
        change: () => Promise<unknown>,
      ) => {
        const rival = await side.stock.connect();
        try {
          await rival.query("BEGIN");
          await locked(rival);
          const raced = pass();
          // A busy machine takes a while to start one.
          const until = Date.now() + 30_000;
          while ((await all(pools.admin, "SELECT FROM pg_locks WHERE NOT granted")).length === 0) {
            if (Date.now() > until) throw new Error("the pass never waited for the rival");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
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
      /** Refuses a write in one side's database until it is dropped. */
      const refusing = async (db: PgQueryable, table: string, when: string) => {
        await db.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the fixture'; END $$;
          CREATE TRIGGER refuse BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION refuse()`);
        return () => db.query(`DROP TRIGGER refuse ON ${table}; DROP FUNCTION refuse()`);
      };

      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => receipts.push(tag + "=" + receipt.join(" | "));

      await withProbe(config, passwords, async (pass) => {
        /** A native pass, with a read that failed named by its order instead of its place. */
        const probe = async (input?: ProbeInput) => {
          const receipt = await pass(input);
          const [, connection, sequence] = /, ([\w-]+)\.(\d+)=/u.exec(receipt) ?? [];
          if (sequence === undefined) return receipt;
          const [read] = await all(
            native.channels,
            "SELECT order_reference AS name FROM channel_order_observations WHERE connection_id=$1 AND sequence=$2",
            [connection, sequence],
          );
          return receipt.replace(connection + "." + sequence, String(read?.name));
        };
        // The native pass and the incumbent's over the same rows, each in a new process.
        const both = async (tag: string, compared?: Compared) => {
          note(tag, await probe(), await ts(), await moved());
          await parity(compared);
          expect(await schedules(native.control)).toEqual(await schedules(inc.control));
        };
        const again = async (tag: string, compared?: Compared) => {
          await comeDue();
          await both(tag, compared);
        };

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await both("a-first");
        await both("a-not-due");
        note("a-incumbent-waits", await ts(native));
        await connected("a", "ebay");
        await again("a-ebay");
        console.info("a: schedule");

        // An order whose item's history cannot be read waits for the next pass.
        await connected("b");
        await item("item-b");
        await linked("b", "101", "item-b");
        await admit("b", order("b1"));
        const counted = (total: number) =>
          inStock(
            "UPDATE event_store_events SET payload=payload||jsonb_build_object('totalQuantity',$1::int) WHERE stream_id='inventory.item-item-b'",
            [total],
          );
        await counted(0);
        await again("b-unread");
        note("b-waits", await said("b"));
        await counted(10);
        await again("b-read");
        note("b-sold", await said("b"), await pulls("b"));
        await retired("b");
        console.info("b: an item whose history cannot be read");

        // A sale's stock change names the listing it was sold from, also when an attempt that an earlier
        // release began named none to Inventory. One that did not keep it here either names none.
        await item("item-v");
        const lasts = (total: number) =>
          inStock(
            "UPDATE event_store_events SET payload=payload||jsonb_build_object('totalQuantity',$1::int) WHERE stream_id='inventory.item-item-v'",
            [total],
          );
        for (const connection of ["v-kept", "v-named", "v-unnamed"]) {
          await connected(connection);
          await linked(connection, "101", "item-v");
          await admit(connection, order(connection + "-order"));
          await lasts(0);
          await again(connection + "-begun");
          if (connection !== "v-kept")
            await inStock(
              "UPDATE event_owner_stream_inbound_evidence SET payload=payload-'listingId' WHERE resource_key='stock/account-1/item-v' AND status='PENDING'",
            );
          if (connection === "v-unnamed")
            await inChannels(
              "UPDATE channel_order_observations SET sale_targets=jsonb_build_array((sale_targets->0)-'listingId') WHERE connection_id=$1",
              [connection],
            );
          await lasts(10);
          await again(connection + "-sold");
          await retired(connection);
        }
        const saleListings = await all(
          native.stock,
          `SELECT COALESCE(payload->'channelSale'->>'listingId','no listing') AS listing FROM event_store_events
            WHERE event_type='inventory.item.adjusted' AND stream_id='inventory.item-item-v' ORDER BY global_position`,
        );
        note("v-listings", saleListings.map(({ listing }) => String(listing)).join(", "));
        console.info("v: the listing a sale names");

        // A sale takes what the item has beyond its orders' holds. One made more
        // than six hours ago is recorded and shown to the seller. A line nobody
        // linked waits, and is sold once it is.
        await connected("c");
        await item("item-c");
        await item("item-c2", { total: 3 });
        await item("item-c3", { total: 1 });
        await linked("c", "101", "item-c");
        await linked("c", "102", "item-c2");
        await linked("c", "103", "item-c3");
        await held("c2", "item-c2", 2);
        await held("c3", "item-c3", 1);
        await admit(
          "c",
          order("c-whole", [line("101", 2)]),
          order("c-late", [line("101")], { soldAt: ago(8) }),
          order("c-short", [line("102", 2)]),
          order("c-none", [line("103")]),
          order("c-some", [line("101", 1, "3.50"), line("104")]),
        );
        await again("c-sales");
        note("c-reads", await said("c"), await issues("c"));
        await again("c-same");
        await item("item-c4");
        await linked("c", "104", "item-c4");
        await again("c-linked");
        note("c-later", await said("c"), await issues("c"));
        await again("c-done");
        await retired("c");
        console.info("c: sales");

        // Every reason a line has nothing to be sold from, and every order that
        // does not say what was sold.
        await connected("d");
        await item("item-d");
        await item("item-d-nowhere", { location: null });
        await item("item-d-away", { location: "location-2" });
        await linked("d", "201", "item-d");
        await linked("d", "201", "item-d", { condition: "Lightly Played" });
        await linked("d", "202", "item-d", { account: "account-2" });
        await linked("d", "203", "item-gone");
        await linked("d", "204", "item-d-nowhere");
        await linked("d", "205", "item-d-away");
        await linked("d", "206", "item-d");
        for (const sku of ["201", "202", "203", "204", "205", "207"]) await admit("d", order("d-" + sku, [line(sku)]));
        await admit(
          "d",
          order("d-unnamed", [line(null), line("206", 1, "1.00", null)]),
          order("d-twice", [line("206"), line("206", 1, "9.00")]),
          order("d-beside", [line("207"), line("206")]),
          order("d-empty", []),
          order("d-cancelled", [line("206")], { cancelled: true }),
          order("d-cancelled-empty", [], { cancelled: true }),
        );
        await again("d");
        note("d-reads", await said("d"));
        note("d-issues", await issues("d"));
        await retired("d");
        console.info("d: lines that cannot be sold");

        // A sale is never written again. The same one at another price, or from
        // other stock, is refused, and so is one whose history cannot be read.
        await connected("e");
        await item("item-e");
        await item("item-e2");
        await linked("e", "101", "item-e");
        await admit("e", ...["e-price", "e-lost", "e-moved", "e-tampered"].map((number) => order(number)));
        await again("e-first");
        await admit("e", order("e-price", [line("101", 1, "12.00")], { pullId: "pull-again" }));
        /** As after a stop between Inventory's sale and Channels' rows, with the mark lost too. */
        const forgotten = async (orderNumber: string) => {
          const of =
            "connection_id='e' AND sale_key_fingerprint IN (SELECT sale_key_fingerprint FROM channel_order_lines WHERE committed_sale->'saleKey'->>'orderLineIdentity' LIKE $1)";
          await inChannels(`DELETE FROM channel_recorded_sale_receipts WHERE ${of}`, [`%${orderNumber}%`]);
          await inChannels(`DELETE FROM channel_order_lines WHERE ${of}`, [`%${orderNumber}%`]);
          await inChannels(
            "UPDATE channel_order_observations SET state='pending',line_outcomes='[]',sale_started='[]',sale_targets='[]' WHERE order_reference=$1",
            [orderNumber],
          );
        };
        await forgotten("e-lost");
        await again("e-again");
        note("e-reads", await said("e"), await issues("e"));
        await forgotten("e-moved");
        await relinked("e", "101", "item-e2");
        await again("e-moved");
        await relinked("e", "101", "item-e");
        await forgotten("e-tampered");
        await inStock(
          "UPDATE event_store_events SET payload=jsonb_set(payload,'{requestedQuantity}','9') WHERE event_type='inventory.external-channel-sale.recorded' AND payload->'saleKey'->>'orderLineIdentity' LIKE '%e-tampered%'",
        );
        await again("e-tampered");
        note("e-refused", await said("e"), await issues("e"));
        await retired("e");
        console.info("e: a sale that is already recorded");

        // Reads that wait together are taken in the order they came, also from 99 to 100.
        await connected("e2");
        await item("item-e3");
        await linked("e2", "101", "item-e3");
        await inChannels("ALTER TABLE channel_connector_inbound_events ALTER COLUMN admitted_sequence RESTART WITH 98");
        await admit(
          "e2",
          order("e2-changed", [line("101", 2)]),
          order("e2-cancelled"),
          order("e2-changed", [line("101")], { pullId: "pull-later" }),
          order("e2-cancelled", [line("101")], { pullId: "pull-later", cancelled: true }),
        );
        await again("e2-numbers");
        note("e2-reads", await said("e2"), await issues("e2"));
        await retired("e2");
        // The newest of very many reads of an order is seen, so the one before it asks nothing.
        await connected("e3");
        await linked("e3", "101", "item-e3");
        await cutoff("e3", ago(48));
        await inChannels(
          `INSERT INTO channel_order_observations (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,received_at)
            SELECT 'many-'||n,'e3','account-1',n,$1,'e3-many',$2::text::jsonb,CASE n WHEN 999 THEN 'pending' ELSE 'completed' END,$3
              FROM generate_series(0,1000) n`,
          [
            historyAbsorptionPullId,
            JSON.stringify(order("e3-many", [line("101")], { pullId: historyAbsorptionPullId })),
            ago(1),
          ],
        );
        await again("e3-many");
        note("e3-reads", await said("e3"), await issues("e3"));
        await retired("e3");
        console.info("e2: the order of reads");

        // The seller's history records what sold from the cutoff on. An order
        // from while their stock was being read is for them to say, and nothing
        // is recorded while automatic sales are off.
        await connected("f");
        await item("item-f", { total: 50 });
        await linked("f", "101", "item-f");
        await linked("f", "102", "item-f");
        await cutoff("f", ago(48), ago(50));
        await reread("f", "f-sale");
        await reread("f", "f-interval", { soldAt: ago(49) });
        await reread("f", "f-off");
        await reread("f", "f-twice");
        await reread("f", "f-twice", { lines: [line("101", 2)] });
        await reread("f", "f-gone");
        await reread("f", "f-gone", { status: "cancelled" });
        await reread("f", "f-both");
        await admit("f", order("f-both"));
        await reread("f", "f-two", { lines: [line("101"), line("102")] });
        await reread("f", "f-more");
        await reread("f", "f-cancelled");
        await reread("f", "f-repeated", {
          lines: [line("101"), line("101", 2), line("102", 1, "2.00"), line("102", 1, "3.00")],
        });
        await again("f-first");
        note("f-reads", await said("f"));
        note("f-issues", await issues("f"));
        // A later read that sold something else records nothing more.
        await reread("f", "f-two", { lines: [line("101")] });
        await reread("f", "f-more", { lines: [line("101"), line("102")] });
        await reread("f", "f-cancelled", { status: "cancelled" });
        await reread("f", "f-sale", { soldAt: ago(3) });
        await again("f-reread");
        note("f-later", await said("f"));
        note("f-later-issues", await issues("f"));
        // Off, and on again from a later time.
        await reread("f", "f-waits");
        await cutoff("f", null);
        await again("f-off");
        note("f-off-reads", await said("f"));
        await cutoff("f", ago(1.5));
        await again("f-on");
        await cutoff("f", ago(48));
        await reread("f", "f-hundred");
        await inChannels(
          `INSERT INTO channel_order_observations (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,received_at)
            SELECT 'other-'||n,'f','account-1',1000+n,'pull-others','f-hundred','{}','completed',$1 FROM generate_series(1,101) n`,
          [ago(1)],
        );
        await again("f-hundred");
        note("f-hundred-reads", (await said("f")).split("; ").at(0)!, await issues("f"));
        await retired("f");
        console.info("f: order history");

        // What the seller answered stands. Stock they settled themselves is left alone when the
        // order is read again, and a sale they ask for is recorded although the cutoff left it.
        await connected("g");
        await item("item-g", { total: 50 });
        await linked("g", "101", "item-g");
        await cutoff("g", ago(1.5), ago(50));
        await admit("g", order("g-unmapped", [line("301")]), order("g-late", [line("302")], { soldAt: ago(8) }));
        await reread("g", "g-asked");
        await reread("g", "g-left");
        await again("g-first");
        note("g-issues", await issues("g"));
        await answer("g", "g-unmapped", "handled");
        await answer("g", "g-asked", "record");
        await answer("g", "g-left", "handled");
        await linked("g", "301", "item-g");
        await linked("g", "302", "item-g");
        await again("g-answered");
        note("g-reads", await said("g"), await issues("g"));
        await answer("g", "g-late", "handled");
        await admit("g", order("g-late", [line("302")], { soldAt: ago(8), pullId: "pull-again" }));
        await reread("g", "g-left", { status: "cancelled" });
        await reread("g", "g-asked", { status: "cancelled" });
        await again("g-reread");
        note("g-later", await said("g"), await issues("g"));
        await retired("g");
        console.info("g: answers");

        // Stock counted well after a sale leaves its units out already, and only the seller knows
        // for one made just before. Adding stock counts nothing that was there. An item Inventory
        // does not show yet waits.
        await connected("h");
        await item("item-h1", { counted: ago(1) });
        await item("item-h2", { counted: null });
        for (const id of ["item-h3", "item-h4", "item-h5"]) await item(id);
        for (const n of [1, 2, 3, 4, 5]) await linked("h", "10" + n, "item-h" + n);
        /** A change of an item's quantity an hour ago. */
        const adjusted = async (itemId: string, quantityDelta: number, reason: string, more: JsonObject = {}) => {
          const stream = "inventory.item-" + itemId;
          await stored(stream, "inventory.item.adjusted", { itemId, quantityDelta, reason, ...more });
          await inStock(
            `UPDATE event_store_events SET occurred_at=$2,recorded_at=$2 WHERE stream_id=$1
                AND stream_version=(SELECT max(stream_version) FROM event_store_events WHERE stream_id=$1)`,
            [stream, ago(1)],
          );
        };
        /** A file of an hour ago that named the item. */
        const filed = async (itemId: string, mode: "add" | "replace") => {
          await inStock(
            `INSERT INTO inventory_import_batches (batch_id,account_id,status,quantity_mode,created_at,updated_at)
              VALUES ('batch '||$1,'account-1','committed',$2,$3,$3)`,
            [itemId, mode, ago(1)],
          );
          await inStock(
            `INSERT INTO inventory_import_batch_rows
                (row_id,batch_id,row_number,status,quantity_mode,committed_inventory_item_id,committed_at,created_at,updated_at)
              VALUES ('batch '||$1,'batch '||$1,1,'committed',$2,$1,$3,$3,$3)`,
            [itemId, mode, ago(0.5)],
          );
        };
        await adjusted("item-h3", -1, "Recounted");
        await adjusted("item-h5", -1, "Import quantity adjustment", { reasonCode: "correction" });
        await filed("item-h4", "replace");
        await filed("item-h5", "add");
        await admit(
          "h",
          order("h-counted", [line("101")], { soldAt: ago(3) }),
          order("h-unsure", [line("101")], { soldAt: ago(1.5) }),
          order("h-unseen", [line("102")]),
          order("h-corrected", [line("103")]),
          order("h-replaced", [line("104")], { soldAt: ago(4) }),
          order("h-added", [line("105")]),
          order("h-part", [line("101"), line("105", 2)], { soldAt: ago(3) }),
        );
        await again("h-first");
        note("h-reads", await said("h"), await issues("h"));
        await answer("h", "h-unsure", "record");
        await answer("h", "h-corrected", "handled");
        await shown("item-h2");
        await again("h-later");
        note("h-settled", await said("h"), await issues("h"));
        await retired("h");
        console.info("h: counted stock");

        // A pull is complete once its summary and every order it counted are there and settled.
        // One that is stays so.
        await connected("i");
        await item("item-i", { total: 100 });
        await linked("i", "101", "item-i");
        const page = (offset: number, count: number, totalOrders: number) => ({ offset, count, totalOrders });
        const pulled = (pullId: string, n = 1, over: Partial<TcgplayerOrderObservation> = {}) =>
          order(pullId + "-" + n, [line("101")], { pullId, ...over });
        await admit(
          "i",
          pulled("i-complete"),
          summary("i-complete", 1),
          pulled("i-missing"),
          summary("i-missing", 2),
          pulled("i-drift", 1),
          pulled("i-drift", 2),
          summary("i-drift", 2, { pages: [page(0, 1, 2), page(0, 1, 2)] }),
          pulled("i-no-page"),
          summary("i-no-page", 1, { pages: [] }),
          pulled("i-short-page"),
          summary("i-short-page", 2, { pages: [page(0, 1, 2)] }),
          pulled("i-failed"),
          summary("i-failed", 1, { completion: "unknown", unknownReason: "request-failed" }),
          pulled("i-conflict"),
          summary("i-conflict", 1),
          summary("i-conflict", 1, { filter: "shipped" }),
          pulled("i-repeated"),
          pulled("i-repeated", 1, { cancelled: true }),
          summary("i-repeated", 1),
          order("i-waits-1", [line("109")], { pullId: "i-waits" }),
          summary("i-waits", 1),
          summary("i-empty", 0),
          summary("i-later", 1),
          pulled("i-alone"),
        );
        await again("i-first");
        note("i-pulls", await pulls("i"));
        await linked("i", "109", "item-i");
        await admit("i", pulled("i-later"), pulled("i-complete", 2), pulled("i-missing", 2));
        await again("i-more");
        note("i-more-pulls", await pulls("i"));
        // The seller's sealed page of a canary names each order it may send, and nothing else is
        // taken for one of its orders. A connector cannot claim the class of the order history.
        const claimed = "3f1c2f0e-4b7d-4c58-9d2a-6f5b1f0c7a11";
        const sealed = order("i-sealed", [line("101")], { pullId: canarySalePullId(claimed) });
        await inChannels(
          `INSERT INTO channel_ready_to_ship_canaries (page_claim,seal_digest,connection_id,pairing_id,grant_id,state,expires_at,members,admitted)
            VALUES ($1,$2,'i','pairing-1','grant-1','posted',$3,ARRAY['i-sealed'],$4::text[])`,
          [claimed, "2".repeat(64), ago(1), [(await composeTcgplayerOrderInbound(sealed)).externalReference]],
        );
        await admit(
          "i",
          sealed,
          order("i-unsealed", [line("101")], { pullId: canarySalePullId(claimed) }),
          order("i-unknown", [line("101")], { pullId: canarySalePullId("3f1c2f0e-4b7d-4c58-9d2a-6f5b1f0c7a12") }),
          summary(canarySalePullId(claimed), 1),
          order("i-history", [line("101")], { pullId: historyAbsorptionPullId }),
        );
        await again("i-canary");
        const newest = await all(
          native.channels,
          "SELECT COALESCE(order_reference,'unread') AS read,state,gap_reason AS why FROM channel_order_observations WHERE connection_id='i' ORDER BY sequence DESC LIMIT 5",
        );
        note(
          "i-canary-reads",
          newest.map(({ read, state, why }) => [read, state, why].filter(Boolean).join(" ")).join("; "),
        );
        note("i-canary-pulls", await pulls("i"));
        await retired("i");
        console.info("i: pulls");

        // What cannot be read is kept as that, and never what it says. What was kept once is read
        // from there when its payload expires.
        await connected("j");
        await item("item-j");
        await linked("j", "101", "item-j");
        const sent = await composeTcgplayerOrderInbound(order("j-sent"));
        const other = await composeTcgplayerOrderInbound(order("j-other"));
        const unread = (tag: string, payload: unknown, reference = "tcgo.v1:" + tag) =>
          arrived("j", { inboundKind: "order", externalReference: reference, payload } as never);
        const [record] = sent.payload.records;
        await unread("none", { version: 1 });
        await unread("not-a-list", { version: 1, records: record });
        await unread("empty", { version: 1, records: [] });
        await unread("two", { version: 1, records: [record, record] });
        await unread("half", { version: 1, records: [{ ...record, lines: [line("101", 0.5)] }] });
        await unread("version", { version: 1, records: [{ ...record, version: 2 }] });
        await unread("more", { version: 1, records: [{ ...record, buyer: "somebody" }] });
        await unread("reference", { version: 1, records: [record] }, other.externalReference);
        const gone = await arrived("j", await composeTcgplayerOrderInbound(order("j-gone")));
        const expired = (providerEventId: string) =>
          inChannels("DELETE FROM channel_connector_inbound_payloads WHERE provider_event_id=$1", [providerEventId]);
        await expired(gone);
        const waits = await arrived("j", await composeTcgplayerOrderInbound(order("j-waits", [line("109")])));
        await arrived("j", sent);
        await again("j-first");
        note("j-reads", await said("j"));
        await expired(waits);
        await linked("j", "109", "item-j");
        await again("j-expired");
        note("j-later", await said("j"));
        await retired("j");
        console.info("j: unreadable orders");

        // From when a sale is shown to the seller as late is a policy. A document nobody can read
        // ends the pass before it sells anything.
        await connected("k");
        await item("item-k");
        await linked("k", "101", "item-k");
        const policy = {
          cadenceMs: 900_000,
          saleLookbackMs: 86_400_000,
          backdatingAttentionAfterMs: 0,
          gapPersistenceRuns: 3,
          maxListingsPerRun: 50_000,
          maxSaleLinesPerRun: 5_000,
          attentionListingLimit: 100,
          snapshotMaxAgeMs: 86_400_000,
        };
        const ruled = (id: string, value: unknown, from: string, key = "channels.reconciliation") =>
          inChannels(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
              VALUES ($1,$2,'channels','fixture','active',$3::text::jsonb,$4,$4,$4)`,
            [id, key, JSON.stringify(value), from],
          );
        await admit("k", order("k-usual"));
        await again("k-usual");
        await ruled("at once", policy, ago(48));
        await ruled("not yet", { ...policy, backdatingAttentionAfterMs: 7_776_000_000 }, ago(-48));
        await ruled("another", {}, ago(1), "channels.outbound-kill-switch");
        await admit("k", order("k-late"));
        await again("k-late");
        const { snapshotMaxAgeMs: _, ...older } = policy;
        await ruled("older", { ...older, backdatingAttentionAfterMs: 7_200_000 }, ago(24));
        await admit(
          "k",
          order("k-older", [line("101")], { soldAt: ago(1) }),
          order("k-older-late", [line("101")], { soldAt: ago(3) }),
        );
        await again("k-older");
        await ruled("broken", { ...policy, cadenceMs: "often" }, ago(12));
        await admit("k", order("k-broken"));
        await again("k-broken");
        note("k-waits", await said("k"));
        await inChannels(
          "DELETE FROM platform_policy_documents WHERE context_name='channels' AND schema_summary='fixture'",
        );
        await again("k-mended");
        note("k-reads", await said("k"), await issues("k"));
        await retired("k");
        console.info("k: the policy");

        // A SKU's row can pass from one listing to another. A sale is of the one that held it then.
        await connected("l");
        for (const id of ["item-l1", "item-l2", "item-l3"]) await item(id);
        await linked("l", "101", "item-l2");
        await linked("l", "901", "item-l1");
        await linked("l", "902", "item-l3");
        const handed = (sku: string, hours: number, listing: string) =>
          inChannels("INSERT INTO channel_tcgplayer_row_handovers VALUES ('l',$1,$2,$3)", [sku, ago(hours), listing]);
        await handed("101", 4, "listing l 901 Near Mint");
        await handed("101", 5.5, "listing l 902 Near Mint");
        await handed("102", 4, "listing l 901 Near Mint");
        await handed("102", 4, "listing l 902 Near Mint");
        await handed("103", 4, "listing nobody linked");
        await admit(
          "l",
          order("l-first", [line("101")], { soldAt: ago(5.75) }),
          order("l-second", [line("101")], { soldAt: ago(5) }),
          order("l-instant", [line("101")], { soldAt: ago(4) }),
          order("l-now", [line("101")], { soldAt: ago(3) }),
          order("l-two", [line("102")], { soldAt: ago(5) }),
          order("l-none", [line("103")], { soldAt: ago(5) }),
        );
        await again("l");
        note("l-reads", await said("l"));
        await retired("l");
        console.info("l: listings that passed a SKU on");

        // Stock an exact repricing request still holds, under each of the keys an append of it
        // closes. The sale settles that request in Marketplace first.
        await connected("m");
        for (const n of [1, 2, 3, 4]) {
          await item("item-m" + n);
          await linked("m", "10" + n, "item-m" + n);
        }
        await reserved("inventory.item-item-m1", "m1", "OPEN");
        await reserved("inventory.channel-stock-allocation-item-m2", "m2", "COMMITTED");
        await reserved('predicate:["repricing-stock","account-1","item-m3"]', "m3", "OPEN");
        const settledAs = await reserved("inventory.item-item-m4", "m4");
        await admit("m", ...[1, 2, 3].map((n) => order("m-" + n, [line("10" + n)])));
        await again("m-settled");
        const ends = async () =>
          (
            await all(
              native.stock,
              "SELECT request_id AS id,status,release_status AS ends FROM event_owner_stream_reservations ORDER BY 1",
            )
          )
            .map((row) => [row.id, row.status, row.ends].filter(Boolean).join(" "))
            .join("; ");
        note("m-requests", await ends());
        // Without a terminal nobody can say how the request ends, and the order waits for it.
        await admit("m", order("m-4", [line("104")]));
        await again("m-reserved");
        note("m-waits", await said("m"), await ends());
        await settledAs("COMMITTED");
        await again("m-released");
        note("m-reads", await said("m"), await ends());
        await retired("m");
        console.info("m: stock a repricing request holds");

        // A connection's orders are one pass's at a time, across both runtimes. One whose claim
        // lapsed is taken over, and what the pass that lost it had sent to Inventory is not sold
        // again.
        const stockLock = (itemId: string) => (rival: PgQueryable) =>
          rival.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
            "owner_resource:stock/account-1/" + itemId,
          ]);
        const headLock = (itemId: string) => (rival: PgQueryable) =>
          rival.query("SELECT FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", ["inventory.item-" + itemId]);
        /** Both sides as if every pass had taken one turn. */
        const evened = async (connection: string) => {
          await inChannels("UPDATE channel_order_consumer SET revision=0 WHERE connection_id=$1", [connection]);
          await inChannels("UPDATE channel_order_observations SET revision=0,failed_at=NULL WHERE connection_id=$1", [
            connection,
          ]);
          await inChannels("UPDATE channel_order_pulls SET revision=0 WHERE connection_id=$1", [connection]);
          await parity();
        };
        await connected("n");
        await item("item-n", { total: 50 });
        await item("item-n2", { total: 50 });
        await linked("n", "101", "item-n");
        await linked("n", "102", "item-n2");
        const lapses = "UPDATE channel_order_consumer SET lease_until=$1 WHERE connection_id='n'";
        await inChannels(
          "INSERT INTO channel_order_consumer (connection_id,owner,lease_until,revision) VALUES ('n','another',$1,7)",
          [ago(-1)],
        );
        await admit("n", order("n-held"));
        await again("n-held");
        note("n-held-reads", await said("n"));
        await inChannels(lapses, [ago(1)]);
        await again("n-lapsed");
        await admit("n", order("n-lost", [line("101"), line("102")]));
        await comeDue();
        const taking = (side: Side) => () =>
          side.channels.query(
            "UPDATE channel_order_consumer SET owner='another',lease_until=$1,revision=revision+1 WHERE connection_id='n'",
            [ago(-1)],
          );
        note(
          "n-lost",
          await against(native, stockLock("item-n"), () => probe(), taking(native)),
          await against(inc, stockLock("item-n"), () => ts(), taking(inc)),
          await moved(),
        );
        await parity();
        note("n-lost-reads", await said("n"));
        await inChannels(lapses, [ago(1)]);
        await again("n-taken-over");
        note("n-reads", await said("n"));

        // Another worker takes the whole job while a sale waits. That sale is not made, and the
        // next pass makes it.
        await admit("n", order("n-stolen"));
        await comeDue();
        const lease = "job:" + job;
        const stealing = async () => {
          await native.control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour' WHERE lease_name=$1",
            [lease],
          );
          // The holder renews every second.
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        };
        note("n-stolen", await against(native, stockLock("item-n"), () => probe(), stealing), await moved());
        note("n-stolen-reads", await said("n"));
        await native.control.query("DELETE FROM platform_control_leases WHERE lease_name=$1", [lease]);
        await comeDue();
        note("n-returned", await probe(), await ts(), await moved());
        await evened("n");

        // The session is lost while the sale is made. What came of it is read before anything is
        // made again.
        await admit("n", order("n-cut"));
        await comeDue();
        const cutting = () => pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE NOT granted");
        note("n-cut", await against(native, headLock("item-n"), () => probe(), cutting), await moved());
        note("n-cut-reads", await said("n"));
        await comeDue();
        note("n-mended", await probe(), await ts(), await moved());
        await evened("n");
        await retired("n");
        console.info("n: claims, leases and sessions");

        // A pass that stops between Inventory's sale and Channels' rows, or before the sale, is
        // finished by the next one, whichever runtime that is, on the stock it began with.
        await connected("o");
        await item("item-o", { total: 50 });
        await item("item-o2", { total: 50 });
        await linked("o", "101", "item-o");
        const [after, before] = [
          ["channels", "channel_order_lines", "NEW.connection_id='o'"],
          ["stock", "event_store_events", "NEW.event_type='inventory.external-channel-sale.recorded'"],
        ] as const;
        const halted = async (
          [database, table, when]: readonly ["channels" | "stock", string, string],
          work: () => Promise<unknown>,
        ) => {
          const undo = [await refusing(native[database], table, when), await refusing(inc[database], table, when)];
          await work();
          for (const allow of undo) await allow();
        };
        await admit("o", order("o-after"));
        await halted(after, () => again("o-after"));
        note("o-after-reads", await said("o"));
        await relinked("o", "101", "item-o2");
        await again("o-after-mended");
        await relinked("o", "101", "item-o");
        await admit("o", order("o-before"));
        await halted(before, () => again("o-before"));
        note("o-before-reads", await said("o"));
        await again("o-before-mended");
        await admit("o", order("o-native"));
        await halted(after, () => again("o-native"));
        await comeDue();
        note("o-native-finished", await ts(native), await ts(), await moved());
        await parity();
        await admit("o", order("o-incumbent"));
        await comeDue();
        await halted(after, async () => note("o-incumbent", await ts(native), await ts(), await moved()));
        await parity();
        await again("o-incumbent-finished");
        note("o-reads", await said("o"), await issues("o"));
        await retired("o");
        console.info("o: stops");

        // An order that fails keeps neither the connection's others nor other connections waiting. It
        // goes behind them, and the later reads of it wait until its first one is through.
        const historyOf = (itemId: string, total: number) =>
          inStock(
            "UPDATE event_store_events SET payload=payload||jsonb_build_object('totalQuantity',$2::int) WHERE stream_id=$1 AND event_type='inventory.item.created'",
            ["inventory.item-" + itemId, total],
          );
        await item("item-p");
        await item("item-p-good", { total: 50 });
        for (const connection of ["p", "p-other"]) {
          await connected(connection);
          await linked(connection, "101", "item-p");
          await linked(connection, "102", "item-p-good");
        }
        await admit(
          "p",
          order("p-stuck"),
          order("p-stuck", [line("101")], { pullId: "pull-later", cancelled: true }),
          order("p-sold", [line("102")]),
        );
        await admit("p-other", order("p-other-sold", [line("102")]));
        await historyOf("item-p", 0);
        await again("p-first");
        note("p-reads", await said("p"));
        await admit(
          "p",
          order("p-next", [line("102")]),
          order("p-stuck", [line("101")], { pullId: "pull-last", cancelled: true }),
        );
        await again("p-again");
        note("p-waits", await said("p"));
        await historyOf("item-p", 10);
        await again("p-mended");
        note("p-later", await said("p"), await issues("p"));
        await retired("p", "p-other");
        // Five that failed end a connection's turn, and the next one begins with those it left.
        await connected("p-five");
        await linked("p-five", "101", "item-p");
        await linked("p-five", "102", "item-p-good");
        await admit("p-five", ...[1, 2, 3, 4, 5, 6].map((n) => order("p-five-" + n)), order("p-last", [line("102")]));
        await historyOf("item-p", 0);
        await again("p-five");
        note("p-five-reads", await said("p-five"));
        await again("p-five-again");
        note("p-five-later", await said("p-five"));
        await retired("p-five");
        // One that keeps failing holds up none of the rest, and is still tried while more of them
        // wait than a pass takes.
        await connected("p-many");
        await linked("p-many", "101", "item-p");
        const waiting = Array.from({ length: 203 }, (_, n) =>
          order("p-many-" + String(n).padStart(3, "0"), [line("101")], { cancelled: true }),
        );
        await admit("p-many", order("p-many"), ...waiting);
        await again("p-many");
        // The next hundred reads arrive here, so a hundred others wait beside the failed one.
        await again("p-many-more");
        await again("p-many-rest");
        await retired("p-many");
        await historyOf("item-p", 10);
        // One whose records cannot be read is begun all the same, so it takes no answer.
        await connected("p-plan");
        await linked("p-plan", "102", "item-p-good");
        await admit("p-plan", order("p-plan", [line("102")]));
        await comeDue();
        await inChannels("ALTER TABLE channel_order_lines RENAME TO away");
        note("p-plan", await probe(), await ts(), await moved());
        await inChannels("ALTER TABLE away RENAME TO channel_order_lines");
        await parity();
        note("p-plan-reads", await said("p-plan"));
        await again("p-plan-mended");
        // The native pass also goes on past a row it cannot read, which the incumbent has no word for.
        await admit("p-plan", order("p-damaged", [line("103")]));
        await again("p-unlinked");
        await admit("p-plan", order("p-whole", [line("102")]));
        await comeDue();
        const targets = (value: string) =>
          native.channels.query(
            "UPDATE channel_order_observations SET sale_targets=$1::text::jsonb WHERE order_reference='p-damaged'",
            [value],
          );
        await targets("[{}]");
        note("p-damaged", await probe(), await moved());
        note("p-damaged-reads", await said("p-plan"));
        await targets("[]");
        await comeDue();
        note("p-repaired", await probe(), await ts(), await moved());
        await evened("p-plan");
        await retired("p-plan");
        console.info("p: orders that fail");

        // Inventory is told once of each sale of a cancelled order, so that the listing gets its units back: with the
        // first read that says so, or right after a sale that such a read overtook. What took no stock or named no
        // listing is not told of.
        await connected("w");
        await item("item-w", { total: 50 });
        await item("item-w-none", { total: 1 });
        await held("w", "item-w-none", 1);
        await linked("w", "101", "item-w");
        await linked("w", "102", "item-w");
        await linked("w", "103", "item-w-none");
        const cancels = (orderNumber: string, lines = [line("101")], pullId = "pull-cancelled") =>
          order(orderNumber, lines, { pullId, cancelled: true });
        await admit(
          "w",
          order("w-two", [line("101"), line("102", 2)]),
          order("w-none", [line("103")]),
          order("w-unnamed"),
          order("w-part", [line("101"), line("109")]),
          order("w-stays"),
        );
        await again("w-sold");
        const saleOf = (orderNumber: string) =>
          `(SELECT stream_id FROM event_store_events WHERE event_type='inventory.external-channel-sale.recorded'
              AND payload->'saleKey'->>'orderLineIdentity' LIKE '%"${orderNumber}"%')`;
        await inStock(
          `UPDATE event_store_events SET payload=payload-'channelSale' WHERE event_type='inventory.item.adjusted'
            AND payload->'channelSale'->>'saleId'=${saleOf("w-unnamed")}`,
        );
        await admit(
          "w",
          cancels("w-two", []),
          cancels("w-none", [line("103")]),
          cancels("w-unnamed"),
          cancels("w-part", [line("101"), line("109")]),
        );
        await again("w-cancelled");
        note("w-reads", await said("w"), await issues("w"));
        // The same cancellation read again says nothing new, and the line that waited is sold and given back.
        await admit("w", cancels("w-two", [line("101"), line("102", 2)], "pull-again"));
        await linked("w", "109", "item-w");
        await again("w-again");
        // A stop between Inventory and Channels only tells it again.
        await admit("w", order("w-overtaken"), cancels("w-overtaken"));
        await halted(["channels", "channel_order_lines", "NEW.connection_id='w'"], () => again("w-overtaken"));
        await again("w-overtaken-mended");
        await admit("w", order("w-refused"));
        await again("w-refused-sold");
        await admit("w", cancels("w-refused"));
        const telling = "NEW.event_type='inventory.external-channel-sale.cancelled'";
        await halted(["stock", "event_store_events", telling], () => again("w-refused"));
        note(
          "w-refused-reads",
          (await said("w"))
            .split("; ")
            .filter((read) => read.startsWith("w-refused"))
            .join("; "),
        );
        await again("w-refused-mended");
        // Another try that was first ends it for this one.
        await admit("w", order("w-raced"));
        await again("w-raced-sold");
        await admit("w", cancels("w-raced"));
        await comeDue();
        const worker = {
          tenantId: sellerInventoryTenantId,
          audit: { performedByUserId: "usr_channels_worker", forAccountId: "account-1" },
        };
        const first = (side: Side) => async (rival: PgQueryable) => {
          const [sale] = await all(rival, `SELECT ${saleOf("w-raced")} AS id`);
          await createPostgresEventStore({ pool: side.stock }).appendToStreamInTransaction(rival, {
            streamId: String(sale!.id).replace("-sale-v1-", "-sale-cancellation-v1-"),
            expectedVersion: "no_stream",
            context: worker as EventStoreContext,
            events: [
              { eventType: "inventory.external-channel-sale.cancelled", payload: { inventoryItemId: "item-w" } },
            ],
          });
        };
        const nothing = () => Promise.resolve();
        note(
          "w-raced",
          await against(native, first(native), () => probe(), nothing),
          await against(inc, first(inc), () => ts(), nothing),
          await moved(),
        );
        await parity();
        await retired("w");
        console.info("w: cancelled orders");

        // A card whose details were corrected is another item from then on, also for a sale that still names the
        // first. The sale keeps the item it names, and everything about stock is of the one the card is.
        await connected("x");
        const corrected = (from: string, to: string) =>
          stored("inventory.item-" + from, "inventory.item.adjusted", {
            itemId: from,
            quantityDelta: -1,
            reason: "Card details corrected",
            reasonCode: "correction",
            note: null,
            correctedToItemId: to,
          });
        /** One card that was each of these items in turn. */
        const chained = async (sku: string, ...ids: readonly string[]) => {
          for (const id of ids) await item(id, { total: 1 });
          for (const [n, id] of ids.slice(1).entries()) await corrected(ids[n]!, id);
          await linked("x", sku, ids[0]!);
        };
        await chained("101", "item-x1", "item-x2");
        await chained("102", "item-x3", "item-x4", "item-x5");
        await chained("103", "item-x6", "item-x7");
        await held("x", "item-x7", 1);
        // A file brought another card in as the first item since.
        await chained("104", "item-x8", "item-x9");
        await adjusted("item-x8", 1, "Import quantity adjustment");
        // What stopped after Inventory's sale finds the same one again.
        await admit("x", order("x-once"), order("x-twice", [line("102")]));
        await halted(["channels", "channel_order_lines", "NEW.connection_id='x'"], () => again("x-stopped"));
        await again("x-mended");
        await admit("x", order("x-empty"), order("x-held", [line("103")]), order("x-back", [line("104")]));
        await again("x-others");
        note("x-reads", await said("x"), await issues("x"));
        await admit("x", cancels("x-once"), cancels("x-twice", [line("102")]), cancels("x-empty"));
        await again("x-cancelled");
        // A correction while a sale waits is a conflict, and the next pass sells the later item.
        await item("item-x10", { total: 1 });
        await item("item-x11", { total: 1 });
        await linked("x", "105", "item-x10");
        await admit("x", order("x-raced", [line("105")]));
        await comeDue();
        const correcting = (side: Side) => (rival: PgQueryable) =>
          createPostgresEventStore({ pool: side.stock }).appendToStreamInTransaction(rival, {
            streamId: "inventory.item-item-x10",
            expectedVersion: 1,
            context: worker as EventStoreContext,
            events: [
              {
                eventType: "inventory.item.adjusted",
                payload: {
                  itemId: "item-x10",
                  quantityDelta: -1,
                  reason: "Card details corrected",
                  correctedToItemId: "item-x11",
                },
              },
            ],
          });
        note(
          "x-raced",
          await against(native, correcting(native), () => probe(), nothing),
          await against(inc, correcting(inc), () => ts(), nothing),
          await moved(),
        );
        await again("x-raced-sold");
        await parity();
        // Changing a card's details counts nothing, and neither does changing its cost. What was counted by hand or by
        // a file with the exact quantity counts on every item the card was, and not on one it came back from.
        await chained("108", "item-x12", "item-x13", "item-x14");
        await stored("inventory.receipt-cost-item-x14", "inventory.receipt.cost-corrected", {
          itemId: "item-x14",
          receiptId: "receipt-x14",
          correctsEntryId: "receipt-x14",
          reason: "Typo",
        });
        await chained("109", "item-x15", "item-x16", "item-x17");
        await adjusted("item-x17", 1, "Recounted", { reasonCode: "correction" });
        await chained("110", "item-x18", "item-x19");
        await adjusted("item-x19", 1, "Import quantity adjustment", { reasonCode: "correction" });
        await filed("item-x19", "add");
        await chained("111", "item-x20", "item-x21");
        await adjusted("item-x21", 1, "Import exact quantity", { reasonCode: "correction" });
        await filed("item-x21", "replace");
        await item("item-x22", { total: 2 });
        await item("item-x23", { total: 1 });
        await adjusted("item-x22", -1, "Recounted");
        await corrected("item-x22", "item-x23");
        await linked("x", "112", "item-x22");
        await chained("113", "item-x24", "item-x25");
        await adjusted("item-x25", 1, "Recounted");
        await adjusted("item-x24", 1, "Import quantity adjustment");
        await chained("114", "item-x26", "item-x27");
        await adjusted("item-x26", 1, "Recounted");
        await moved();
        await admit(
          "x",
          order("x-before", [line("108")]),
          order("x-unsure", [line("109")]),
          order("x-since", [line("109")], { soldAt: ago(0.5) }),
          order("x-added", [line("110")]),
          order("x-replaced", [line("111")], { soldAt: ago(4) }),
          order("x-earlier", [line("112")]),
          order("x-again", [line("113")]),
          order("x-again-counted", [line("114")]),
        );
        await again("x-counts");
        const ofCounts = async () =>
          [await said("x"), await issues("x")].map((told) =>
            told
              .split("; ")
              .filter((read) => /^x-(?:before|unsure|since|added|replaced|earlier|again)/u.test(read))
              .join("; "),
          );
        note("x-counts-reads", ...(await ofCounts()));
        await answer("x", "x-unsure", "record");
        await answer("x", "x-earlier", "record");
        await answer("x", "x-again-counted", "handled");
        await again("x-answered");
        note("x-answered-reads", ...(await ofCounts()));
        // Twenty corrections are followed and no more.
        const longest = Array.from({ length: 22 }, (_, n) => "item-y" + n);
        await chained("106", ...longest.slice(1));
        await admit("x", order("x-long", [line("106")]));
        await again("x-long");
        await item("item-y0", { total: 1 });
        await corrected("item-y0", "item-y1");
        await linked("x", "107", "item-y0");
        await admit("x", order("x-longer", [line("107")]));
        await again("x-longer");
        note(
          "x-longer-reads",
          (await said("x"))
            .split("; ")
            .filter((read) => read.startsWith("x-long"))
            .join("; "),
        );
        await retired("x");
        console.info("x: corrected cards");

        // A host given its wake context names each commit. Inventory's are the incumbent's, which
        // notifies nobody of Channels' because the wake registry has not enabled it.
        const queued = (from: number, to: number) =>
          inChannels(
            `INSERT INTO channel_seller_market_evidence_pending_withdrawals (subject,reason)
              SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'disconnected' FROM generate_series($1::int,$2::int) n`,
            [from, to],
          );
        await connected("q");
        await item("item-q");
        await linked("q", "101", "item-q");
        await admit("q", order("q-woke"));
        await queued(900, 900);
        await comeDue();
        await drainWakes();
        note("q-woke", await probe({ wakes: true }));
        const woke = (await drainWakes()) as { payload: { sourceContextName: string; eventTypes: string[] } }[];
        const named = (wakes: typeof woke) =>
          wakes.map(({ payload }) => payload.sourceContextName + " " + payload.eventTypes.join("+")).join(", ");
        note("q-wakes", named(woke));
        note("q-incumbent", await ts(), await moved());
        const theirs = (await drainWakes()) as typeof woke;
        note("q-incumbent-wakes", named(theirs));
        const of = (context: string) => (wake: (typeof woke)[number]) => wake.payload.sourceContextName === context;
        expect(woke.filter(of("inventory"))).toEqual(theirs.filter(of("inventory")));
        expect(theirs.filter(of("channels"))).toEqual([]);
        await parity();
        await admit("q", cancels("q-woke"));
        await comeDue();
        const told = await probe({ wakes: true });
        const wokeAgain = (await drainWakes()) as typeof woke;
        note("q-cancelled", told, named(wokeAgain), await ts(), await moved());
        expect(wokeAgain).toEqual(await drainWakes());
        await parity();
        await retired("q");
        console.info("q: commit wakes");

        // A hundred orders of a connection a pass, and twenty connections, the ones looked at
        // longest ago first.
        await connected("r");
        const many = Array.from({ length: 103 }, (_, n) => "r-" + String(n).padStart(3, "0"));
        await admit("r", ...many.map((number) => order(number, [line("101")], { cancelled: true })));
        await again("r-hundred");
        await again("r-rest");
        note("r-reads", await said("r"));
        await retired("r");
        const crowd = Array.from({ length: 22 }, (_, n) => "r" + String(n).padStart(2, "0"));
        for (const connection of crowd) await connected(connection);
        for (const connection of ["r00", "r20", "r21"])
          await admit(connection, order(connection + "-order", [line("101")], { cancelled: true }));
        await again("r-twenty");
        await again("r-others");
        await retired(...crowd);
        console.info("r: limits");

        // A hundred withdrawals a pass. Neither half of the job keeps the other from its turn.
        await connected("s");
        await item("item-s");
        await linked("s", "101", "item-s");
        const published = async () =>
          (await all(native.channels, "SELECT count(*)::int AS n FROM event_store_events"))[0]!.n + " published";
        await queued(1, 102);
        await again("s-hundred");
        note("s-hundred-events", await published());
        await again("s-rest");
        note("s-events", await published());
        const [subject] = await all(native.channels, "SELECT '00000000-0000-4000-8000-000000000201' AS id");
        for (const { channels: db } of sides)
          await createPostgresEventStore({ pool: db }).appendToStream({
            streamId: "channels.seller-market-evidence-withdrawn-" + String(subject!.id),
            expectedVersion: "no_stream",
            context: {
              tenantId: "tnt_channels_worker",
              audit: { performedByUserId: "usr_channels_worker", forAccountId: "acc_channels_system" },
            } as EventStoreContext,
            events: [
              {
                eventType: "channels.seller-market-evidence.withdrawn",
                payload: { subject: String(subject!.id), reason: "disconnected", withdrawnAt: ago(1) },
              },
            ],
          });
        await queued(200, 201);
        await admit("s", order("s-sold"));
        await again("s-twice");
        note("s-twice-events", await published());
        await queued(202, 202);
        await admit("s", order("s-beside"));
        const publishing = "NEW.event_type='channels.seller-market-evidence.withdrawn'";
        await halted(["channels", "event_store_events", publishing], () => again("s-refused"));
        await inChannels("UPDATE channel_order_consumer SET cursor='not-a-cursor' WHERE connection_id='s'");
        await admit("s", order("s-waits"));
        await again("s-cursor");
        note("s-cursor-events", await published(), await said("s"));
        await inChannels("UPDATE channel_order_consumer SET cursor=NULL WHERE connection_id='s'");
        await again("s-mended");
        await retired("s");
        console.info("s: withdrawals");

        // The native pass ends by itself when its databases are slow. It starts no order after
        // twenty seconds and no sale after forty, and the next pass goes on where it stopped.
        await connected("t");
        await item("item-t", { total: 100 });
        const skus = Array.from({ length: 18 }, (_, n) => String(501 + n));
        for (const sku of skus) await linked("t", sku, "item-t");
        const slowly = async () => {
          await native.channels.query(
            `CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(2.5); RETURN NEW; END $$;
              CREATE TRIGGER slow BEFORE UPDATE ON channel_order_observations FOR EACH ROW WHEN (NEW.connection_id='t') EXECUTE FUNCTION slow()`,
          );
          await comeDue();
          const receipt = await probe();
          await native.channels.query("DROP TRIGGER slow ON channel_order_observations; DROP FUNCTION slow()");
          return receipt;
        };
        await admit("t", ...[1, 2, 3, 4, 5].map((n) => order("t-" + n, [line("501")])));
        note("t-slow", await slowly(), await moved());
        await comeDue();
        note("t-rest", await probe(), await ts(), await moved());
        await evened("t");
        await admit(
          "t",
          order(
            "t-wide",
            skus.map((sku) => line(sku)),
          ),
        );
        note("t-wide", await slowly());
        const [wide] = await all(
          native.channels,
          "SELECT state,jsonb_array_length(sale_started) AS began FROM channel_order_observations WHERE order_reference='t-wide'",
        );
        expect(wide!.state).toBe("processing");
        expect(wide!.began).toBeGreaterThan(8);
        expect(wide!.began).toBeLessThan(18);
        await comeDue();
        note("t-wide-rest", await probe(), await ts(), await moved());
        await evened("t");
        await retired("t");
        console.info("t: time limits");

        // Both runtimes at once over the same rows: each order is sold once. Which of them sold
        // what is theirs to settle, so the order of the events and the turns are not compared.
        for (const connection of ["u1", "u2", "u3"]) {
          await connected(connection);
          await item("item-" + connection, { total: 50 });
          await linked(connection, "101", "item-" + connection);
          for (let n = 1; n <= 6; n++) await admit(connection, order(connection + "-" + n));
        }
        await comeDue();
        const raced = await Promise.all([probe(), ts({ ...native, control: inc.control })]);
        expect(raced[0]).toMatch(/^ran 3 3 \d+$/u);
        expect(raced[1]).toMatch(/^processed \d+$/u);
        await comeDue();
        await probe();
        await ts();
        const [sales] = await all(
          native.stock,
          "SELECT count(*)::int AS n FROM event_store_events WHERE event_type='inventory.external-channel-sale.recorded' AND payload->'saleKey'->>'orderLineIdentity' LIKE '%\"u_-%'",
        );
        note("u-sold", String(sales!.n));
        await parity({ uncounted: ["revision"], unordered: true });
        console.info("u: both at once");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native pass listed, looked at and did; what the incumbent counted or threw; what Inventory recorded natively.
const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0 | ",
  "a-not-due=not due | processed 0 | ",
  "a-incumbent-waits=processed 0",
  "a-ebay=ran 0 0 0 | processed 0 | ",
  "b-unread=ran 1 0 0, b1=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  "b-waits=b1 processing began 1",
  "b-read=ran 1 1 1 | processed 1 | item-b -1, b1 sold 1 of 1 101",
  "b-sold=b1 completed: 101 sale | pull-b1 unknown summary-missing 1/1/1/0",
  "v-kept-begun=ran 1 0 0, v-kept-order=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  "v-kept-sold=ran 1 1 1 | processed 1 | item-v -1, v-kept-order sold 1 of 1 101",
  "v-named-begun=ran 1 0 0, v-named-order=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  "v-named-sold=ran 1 1 1 | processed 1 | item-v -1, v-named-order sold 1 of 1 101",
  "v-unnamed-begun=ran 1 0 0, v-unnamed-order=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  "v-unnamed-sold=ran 1 1 1 | processed 1 | item-v -1, v-unnamed-order sold 1 of 1 101",
  "v-listings=listing v-kept 101 Near Mint, listing v-named 101 Near Mint, no listing",
  "c-sales=ran 1 1 5 | processed 5 | item-c -2, c-whole sold 2 of 2 101, item-c -1, c-late sold 1 of 1 101, item-c2 -1, 1 short for ord_c2, c-short sold 1 of 2 102, item-c3 claimed, 1 short for ord_c3, c-none sold 0 of 1 103, item-c -1, c-some sold 1 of 1 101",
  "c-reads=c-late completed: 101 sale backdated-sale; c-none completed: 103 sale; c-short completed: 102 sale; c-some gap: 101 sale, 104 gap tcgplayer-order-unmapped link-not-found; c-whole completed: 101 sale | c-late backdated-sale open; c-some tcgplayer-order-unmapped open",
  "c-same=ran 1 1 1 | processed 1 | ",
  "c-linked=ran 1 1 1 | processed 1 | item-c4 -1, c-some sold 1 of 1 104",
  "c-later=c-late completed: 101 sale backdated-sale; c-none completed: 103 sale; c-short completed: 102 sale; c-some completed: 101 sale, 104 sale; c-whole completed: 101 sale | c-late backdated-sale open; c-some tcgplayer-order-unmapped resolved",
  "c-done=ran 1 1 0 | processed 0 | ",
  "d=ran 1 1 12 | processed 12 | item-d -1, d-beside sold 1 of 1 206",
  "d-reads=d-201 gap: 201 gap tcgplayer-order-unmapped duplicate-link; d-202 gap: 202 gap tcgplayer-order-unmapped account-mismatch; d-203 gap: 203 gap tcgplayer-order-unmapped item-not-found; d-204 gap: 204 gap tcgplayer-order-unmapped storage-location-not-found; d-205 gap: 205 gap tcgplayer-order-unmapped storage-location-not-bound; d-207 gap: 207 gap tcgplayer-order-unmapped link-not-found; d-beside gap: 207 gap tcgplayer-order-unmapped link-not-found, 206 sale; d-cancelled completed; d-cancelled-empty completed: order sale tcgplayer-order-cancelled; d-empty gap: order gap tcgplayer-order-identity-ambiguous; d-twice gap: 206 gap tcgplayer-order-identity-ambiguous, 206 gap tcgplayer-order-identity-ambiguous; d-unnamed gap: null gap tcgplayer-order-identity-ambiguous, 206 gap tcgplayer-order-identity-ambiguous",
  "d-issues=d-201 tcgplayer-order-unmapped open; d-202 tcgplayer-order-unmapped open; d-203 tcgplayer-order-unmapped open; d-204 tcgplayer-order-unmapped open; d-205 tcgplayer-order-unmapped open; d-207 tcgplayer-order-unmapped open; d-beside tcgplayer-order-unmapped open; d-cancelled-empty tcgplayer-order-cancelled open; d-empty tcgplayer-order-identity-ambiguous open; d-twice tcgplayer-order-identity-ambiguous open; d-unnamed tcgplayer-order-identity-ambiguous open",
  "e-first=ran 1 1 4 | processed 4 | item-e -1, e-price sold 1 of 1 101, item-e -1, e-lost sold 1 of 1 101, item-e -1, e-moved sold 1 of 1 101, item-e -1, e-tampered sold 1 of 1 101",
  "e-again=ran 1 1 2 | processed 2 | ",
  "e-reads=e-lost completed: 101 sale; e-moved completed: 101 sale; e-price completed: 101 sale; e-price gap: 101 gap tcgplayer-order-recording-refused; e-tampered completed: 101 sale | e-price tcgplayer-order-recording-refused open",
  "e-moved=ran 1 1 2 | processed 2 | ",
  "e-tampered=ran 1 1 3 | processed 3 | ",
  "e-refused=e-lost completed: 101 sale; e-moved gap: 101 gap tcgplayer-order-recording-refused; e-price completed: 101 sale; e-price gap: 101 gap tcgplayer-order-recording-refused; e-tampered gap: 101 gap tcgplayer-order-recording-refused | e-moved tcgplayer-order-recording-refused open; e-price tcgplayer-order-recording-refused open; e-tampered tcgplayer-order-recording-refused open",
  "e2-numbers=ran 1 1 4 | processed 4 | item-e3 -2, e2-changed sold 2 of 2 101, item-e3 -1, e2-cancelled sold 1 of 1 101, item-e3 given back",
  "e2-reads=e2-cancelled completed: 101 sale; e2-cancelled completed: order sale tcgplayer-order-cancelled, 101 sale; e2-changed completed: 101 sale; e2-changed gap: 101 gap tcgplayer-order-recording-refused | e2-cancelled tcgplayer-order-cancelled open; e2-changed tcgplayer-order-recording-refused open",
  "e3-many=ran 1 1 1 | processed 1 | ",
  "e3-reads=e3-many completed to e3-many completed, 1001 reads | ",
  "f-first=ran 1 1 13 | processed 13 | item-f -1, f-both sold 1 of 1 101, item-f -1, f-sale sold 1 of 1 101, item-f -1, f-off sold 1 of 1 101, item-f -2, f-twice sold 2 of 2 101, item-f -1, f-two sold 1 of 1 101, item-f -1, f-two sold 1 of 1 102, item-f -1, f-more sold 1 of 1 101, item-f -1, f-cancelled sold 1 of 1 101, item-f -3, f-repeated sold 3 of 3 101",
  "f-reads=f-both completed: 101 sale; f-both completed: 101 sale; f-cancelled completed: 101 sale; f-gone completed; f-gone completed; f-interval completed: order sale tcgplayer-order-in-snapshot-interval; f-more completed: 101 sale; f-off completed: 101 sale; f-repeated gap: 101 sale, 102 gap tcgplayer-order-identity-ambiguous, 102 gap tcgplayer-order-identity-ambiguous; f-sale completed: 101 sale; f-twice completed; f-twice completed: 101 sale; f-two completed: 101 sale, 102 sale",
  "f-issues=f-interval tcgplayer-order-in-snapshot-interval open; f-repeated tcgplayer-order-identity-ambiguous open",
  "f-reread=ran 1 1 5 | processed 5 | item-f given back",
  "f-later=f-both completed: 101 sale; f-both completed: 101 sale; f-cancelled completed: 101 sale; f-cancelled completed: order sale tcgplayer-order-cancelled, 101 sale; f-gone completed; f-gone completed; f-interval completed: order sale tcgplayer-order-in-snapshot-interval; f-more completed: 101 sale; f-more gap: order gap tcgplayer-order-recording-refused, 101 sale, 102 gap tcgplayer-order-recording-refused; f-off completed: 101 sale; f-repeated gap: 101 sale, 102 gap tcgplayer-order-identity-ambiguous, 102 gap tcgplayer-order-identity-ambiguous; f-sale completed: 101 sale; f-sale gap: order gap tcgplayer-order-recording-refused, 101 gap tcgplayer-order-recording-refused; f-twice completed; f-twice completed: 101 sale; f-two completed: 101 sale, 102 sale; f-two gap: order gap tcgplayer-order-recording-refused, 101 sale",
  "f-later-issues=f-cancelled tcgplayer-order-cancelled open; f-interval tcgplayer-order-in-snapshot-interval open; f-more tcgplayer-order-recording-refused open; f-repeated tcgplayer-order-identity-ambiguous open; f-sale tcgplayer-order-recording-refused open; f-two tcgplayer-order-recording-refused open",
  "f-off=ran 1 1 5 | processed 5 | ",
  "f-off-reads=f-both completed: 101 sale; f-both completed: 101 sale; f-cancelled completed: 101 sale; f-cancelled completed: order sale tcgplayer-order-cancelled, 101 sale; f-gone completed; f-gone completed; f-interval completed: order sale tcgplayer-order-in-snapshot-interval; f-more completed: 101 sale; f-more gap: order gap tcgplayer-order-recording-refused, 101 sale, 102 gap tcgplayer-order-recording-refused; f-off completed: 101 sale; f-repeated gap: order gap, 101 sale; f-sale completed: 101 sale; f-sale gap: order gap tcgplayer-order-recording-refused, 101 gap tcgplayer-order-recording-refused; f-twice completed; f-twice completed: 101 sale; f-two completed: 101 sale, 102 sale; f-two gap: order gap tcgplayer-order-recording-refused, 101 sale; f-waits gap: order gap",
  "f-on=ran 1 1 5 | processed 5 | ",
  "f-hundred=ran 1 1 4 | processed 4 | ",
  "f-hundred-reads=f-both completed: 101 sale to f-waits completed, 120 reads | f-cancelled tcgplayer-order-cancelled open; f-hundred tcgplayer-order-recording-refused open; f-interval tcgplayer-order-in-snapshot-interval open; f-more tcgplayer-order-recording-refused open; f-repeated tcgplayer-order-identity-ambiguous resolved; f-sale tcgplayer-order-recording-refused open; f-two tcgplayer-order-recording-refused open",
  "g-first=ran 1 1 4 | processed 4 | ",
  "g-issues=g-asked tcgplayer-order-in-snapshot-interval open; g-late tcgplayer-order-unmapped open; g-left tcgplayer-order-in-snapshot-interval open; g-unmapped tcgplayer-order-unmapped open",
  "g-answered=ran 1 1 3 | processed 3 | item-g -1, g-late sold 1 of 1 302, item-g -1, g-asked sold 1 of 1 101",
  "g-reads=g-asked completed: 101 sale; g-late completed: 302 sale backdated-sale; g-left completed: order sale tcgplayer-order-in-snapshot-interval; g-unmapped completed | g-asked tcgplayer-order-in-snapshot-interval resolved record; g-late backdated-sale open; g-late tcgplayer-order-unmapped resolved; g-left tcgplayer-order-in-snapshot-interval resolved handled; g-unmapped tcgplayer-order-unmapped resolved handled",
  "g-reread=ran 1 1 3 | processed 3 | item-g given back",
  "g-later=g-asked completed: 101 sale; g-asked completed: order sale tcgplayer-order-cancelled, 101 sale; g-late completed: 302 sale backdated-sale; g-late completed: 302 sale backdated-sale; g-left completed: order sale tcgplayer-order-in-snapshot-interval; g-left completed: order sale tcgplayer-order-cancelled; g-unmapped completed | g-asked tcgplayer-order-cancelled open; g-asked tcgplayer-order-in-snapshot-interval resolved record; g-late backdated-sale resolved handled; g-late tcgplayer-order-unmapped resolved; g-left tcgplayer-order-cancelled open; g-left tcgplayer-order-in-snapshot-interval resolved handled; g-unmapped tcgplayer-order-unmapped resolved handled",
  "h-first=ran 1 1 7 | processed 7 | item-h3 -1, item-h5 -1, item-h5 -1, h-added sold 1 of 1 105, item-h5 -2, h-part sold 2 of 2 105",
  "h-reads=h-added completed: 105 sale; h-corrected completed: order sale tcgplayer-order-in-snapshot-interval; h-counted completed; h-part completed: 105 sale; h-replaced completed; h-unseen gap: 102 gap; h-unsure completed: order sale tcgplayer-order-in-snapshot-interval | h-corrected tcgplayer-order-in-snapshot-interval open; h-unsure tcgplayer-order-in-snapshot-interval open",
  "h-later=ran 1 1 2 | processed 2 | item-h1 -1, h-unsure sold 1 of 1 101, item-h2 -1, h-unseen sold 1 of 1 102",
  "h-settled=h-added completed: 105 sale; h-corrected completed: order sale tcgplayer-order-in-snapshot-interval; h-counted completed; h-part completed: 105 sale; h-replaced completed; h-unseen completed: 102 sale; h-unsure completed: 101 sale | h-corrected tcgplayer-order-in-snapshot-interval resolved handled; h-unsure tcgplayer-order-in-snapshot-interval resolved record",
  "i-first=ran 1 1 24 | processed 24 | item-i -1, i-complete-1 sold 1 of 1 101, item-i -1, i-missing-1 sold 1 of 1 101, item-i -1, i-drift-1 sold 1 of 1 101, item-i -1, i-drift-2 sold 1 of 1 101, item-i -1, i-no-page-1 sold 1 of 1 101, item-i -1, i-short-page-1 sold 1 of 1 101, item-i -1, i-failed-1 sold 1 of 1 101, item-i -1, i-conflict-1 sold 1 of 1 101, item-i -1, i-repeated-1 sold 1 of 1 101, item-i given back, item-i -1, i-alone-1 sold 1 of 1 101",
  "i-pulls=i-alone unknown summary-missing 1/1/1/0; i-complete complete 1/1/1/0; i-conflict unknown summary-conflict 1/1/1/0; i-drift unknown pagination-drift 2/2/2/0; i-empty complete 0/0/0/0; i-failed unknown request-failed 1/1/1/0; i-later unknown detail-missing 0/0/0/0; i-missing unknown detail-missing 1/1/1/0; i-no-page unknown missing-page 1/1/1/0; i-repeated unknown order-repeated 1/2/2/0; i-short-page unknown missing-page 1/1/1/0; i-waits unknown interpretation-pending 1/1/0/1",
  "i-more=ran 1 1 4 | processed 4 | item-i -1, i-later-1 sold 1 of 1 101, item-i -1, i-complete-2 sold 1 of 1 101, item-i -1, i-missing-2 sold 1 of 1 101, item-i -1, i-waits-1 sold 1 of 1 109",
  "i-more-pulls=i-alone unknown summary-missing 1/1/1/0; i-complete complete 1/1/1/0; i-conflict unknown summary-conflict 1/1/1/0; i-drift unknown pagination-drift 2/2/2/0; i-empty complete 0/0/0/0; i-failed unknown request-failed 1/1/1/0; i-later complete 1/1/1/0; i-missing complete 2/2/2/0; i-no-page unknown missing-page 1/1/1/0; i-repeated unknown order-repeated 1/2/2/0; i-short-page unknown missing-page 1/1/1/0; i-waits complete 1/1/1/0",
  "i-canary=ran 1 1 1 | processed 1 | item-i -1, i-sealed sold 1 of 1 101",
  "i-canary-reads=unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; i-sealed completed",
  "i-canary-pulls=i-alone unknown summary-missing 1/1/1/0; i-complete complete 1/1/1/0; i-conflict unknown summary-conflict 1/1/1/0; i-drift unknown pagination-drift 2/2/2/0; i-empty complete 0/0/0/0; i-failed unknown request-failed 1/1/1/0; i-later complete 1/1/1/0; i-missing complete 2/2/2/0; i-no-page unknown missing-page 1/1/1/0; i-repeated unknown order-repeated 1/2/2/0; i-short-page unknown missing-page 1/1/1/0; i-waits complete 1/1/1/0",
  "j-first=ran 1 1 2 | processed 2 | item-j -1, j-sent sold 1 of 1 101",
  "j-reads=j-sent completed: 101 sale; j-waits gap: 109 gap tcgplayer-order-unmapped link-not-found; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread expired content-expired",
  "j-expired=ran 1 1 1 | processed 1 | item-j -1, j-waits sold 1 of 1 109",
  "j-later=j-sent completed: 101 sale; j-waits completed: 109 sale; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread invalid invalid-record; unread expired content-expired",
  "k-usual=ran 1 1 1 | processed 1 | item-k -1, k-usual sold 1 of 1 101",
  "k-late=ran 1 1 1 | processed 1 | item-k -1, k-late sold 1 of 1 101",
  "k-older=ran 1 1 2 | processed 2 | item-k -1, k-older sold 1 of 1 101, item-k -1, k-older-late sold 1 of 1 101",
  "k-broken=ran 1 0 0, k=record-refused | failed: Invalid Channels reconciliation policy: cadenceMs must be an integer from 60000 to 86400000. | ",
  "k-waits=k-broken pending; k-late completed: 101 sale backdated-sale; k-older completed: 101 sale; k-older-late completed: 101 sale backdated-sale; k-usual completed: 101 sale",
  "k-mended=ran 1 1 1 | processed 1 | item-k -1, k-broken sold 1 of 1 101",
  "k-reads=k-broken completed: 101 sale; k-late completed: 101 sale backdated-sale; k-older completed: 101 sale; k-older-late completed: 101 sale backdated-sale; k-usual completed: 101 sale | k-late backdated-sale open; k-older-late backdated-sale open",
  "l=ran 1 1 6 | processed 6 | item-l3 -1, l-first sold 1 of 1 101, item-l1 -1, l-second sold 1 of 1 101, item-l2 -1, l-instant sold 1 of 1 101, item-l2 -1, l-now sold 1 of 1 101",
  "l-reads=l-first completed: 101 sale; l-instant completed: 101 sale; l-none gap: 103 gap tcgplayer-order-unmapped link-not-found; l-now completed: 101 sale; l-second completed: 101 sale; l-two gap: 102 gap tcgplayer-order-unmapped duplicate-link",
  "m-settled=ran 1 1 3 | processed 3 | item-m1 -1, m-1 sold 1 of 1 101, item-m2 -1, m-2 sold 1 of 1 102, item-m3 -1, m-3 sold 1 of 1 103",
  "m-requests=m1 RELEASED ABORTED; m2 RELEASED COMMITTED; m3 RELEASED ABORTED; m4 OPEN",
  "m-reserved=ran 1 0 0, m-4=record-unavailable | failed: Inventory stock change pending; durable reservation invalidation must settle before application. | ",
  "m-waits=m-1 completed: 101 sale; m-2 completed: 102 sale; m-3 completed: 103 sale; m-4 processing began 1 | m1 RELEASED ABORTED; m2 RELEASED COMMITTED; m3 RELEASED ABORTED; m4 OPEN",
  "m-released=ran 1 1 1 | processed 1 | item-m4 -1, m-4 sold 1 of 1 104",
  "m-reads=m-1 completed: 101 sale; m-2 completed: 102 sale; m-3 completed: 103 sale; m-4 completed: 104 sale | m1 RELEASED ABORTED; m2 RELEASED COMMITTED; m3 RELEASED ABORTED; m4 RELEASED COMMITTED",
  "n-held=ran 1 1 0 | processed 0 | ",
  "n-held-reads=",
  "n-lapsed=ran 1 1 1 | processed 1 | item-n -1, n-held sold 1 of 1 101",
  "n-lost=ran 1 0 0, n-lost=claim-lost | failed: tcgplayer-order-claim-lost | item-n -1, n-lost sold 1 of 1 101",
  "n-lost-reads=n-held completed: 101 sale; n-lost processing began 1",
  "n-taken-over=ran 1 1 1 | processed 1 | item-n2 -1, n-lost sold 1 of 1 102",
  "n-reads=n-held completed: 101 sale; n-lost completed: 101 sale, 102 sale",
  "n-stolen=lease lost | ",
  "n-stolen-reads=n-held completed: 101 sale; n-lost completed: 101 sale, 102 sale; n-stolen processing began 1",
  "n-returned=ran 1 1 1 | processed 1 | item-n -1, n-stolen sold 1 of 1 101",
  "n-cut=ran 1 0 0, n-cut=record-unavailable | ",
  "n-cut-reads=n-cut processing began 1; n-held completed: 101 sale; n-lost completed: 101 sale, 102 sale; n-stolen completed: 101 sale",
  "n-mended=ran 1 1 1 | processed 1 | item-n -1, n-cut sold 1 of 1 101",
  "o-after=ran 1 0 0, o-after=record-refused | failed: refused by the fixture | item-o -1, o-after sold 1 of 1 101",
  "o-after-reads=o-after processing began 1",
  "o-after-mended=ran 1 1 1 | processed 1 | ",
  "o-before=ran 1 0 0, o-before=record-unavailable | failed: Failed to append events in a caller-owned Postgres transaction. | ",
  "o-before-reads=o-after completed: 101 sale; o-before processing began 1",
  "o-before-mended=ran 1 1 1 | processed 1 | item-o -1, o-before sold 1 of 1 101",
  "o-native=ran 1 0 0, o-native=record-refused | failed: refused by the fixture | item-o -1, o-native sold 1 of 1 101",
  "o-native-finished=processed 1 | processed 1 | ",
  "o-incumbent=failed: refused by the fixture | failed: refused by the fixture | item-o -1, o-incumbent sold 1 of 1 101",
  "o-incumbent-finished=ran 1 1 1 | processed 1 | ",
  "o-reads=o-after completed: 101 sale; o-before completed: 101 sale; o-incumbent completed: 101 sale; o-native completed: 101 sale | ",
  "p-first=ran 2 1 2, p-stuck=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | item-p-good -1, p-sold sold 1 of 1 102, item-p-good -1, p-other-sold sold 1 of 1 102",
  "p-reads=p-sold completed: 102 sale; p-stuck processing began 1; p-stuck pending",
  "p-again=ran 2 1 1, p-stuck=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | item-p-good -1, p-next sold 1 of 1 102",
  "p-waits=p-next completed: 102 sale; p-sold completed: 102 sale; p-stuck processing began 1; p-stuck pending; p-stuck pending",
  "p-mended=ran 2 2 3 | processed 3 | item-p -1, p-stuck sold 1 of 1 101, item-p given back",
  "p-later=p-next completed: 102 sale; p-sold completed: 102 sale; p-stuck completed: 101 sale; p-stuck completed: order sale tcgplayer-order-cancelled, 101 sale; p-stuck completed: order sale tcgplayer-order-cancelled, 101 sale | p-stuck tcgplayer-order-cancelled open",
  "p-five=ran 1 0 0, p-five-1=record-refused and 4 more | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  "p-five-reads=p-five-1 processing began 1; p-five-2 processing began 1; p-five-3 processing began 1; p-five-4 processing began 1; p-five-5 processing began 1; p-five-6 pending; p-last pending",
  "p-five-again=ran 1 0 1, p-five-6=record-refused and 4 more | failed: Inventory stock history is unavailable; reconciliation is required. | item-p-good -1, p-last sold 1 of 1 102",
  "p-five-later=p-five-1 processing began 1; p-five-2 processing began 1; p-five-3 processing began 1; p-five-4 processing began 1; p-five-5 processing began 1; p-five-6 processing began 1; p-last completed: 102 sale",
  "p-many=ran 1 0 99, p-many=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  "p-many-more=ran 1 0 99, p-many=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  "p-many-rest=ran 1 0 5, p-many=record-refused | failed: Inventory stock history is unavailable; reconciliation is required. | ",
  'p-plan=ran 1 0 0, p-plan=record-unavailable | failed: relation "channel_order_lines" does not exist | ',
  "p-plan-reads=p-plan processing began 0",
  "p-plan-mended=ran 1 1 1 | processed 1 | item-p-good -1, p-plan sold 1 of 1 102",
  "p-unlinked=ran 1 1 1 | processed 1 | ",
  "p-damaged=ran 1 0 1, p-damaged=record-refused | item-p-good -1, p-whole sold 1 of 1 102",
  "p-damaged-reads=p-damaged processing began 0: 103 gap tcgplayer-order-unmapped link-not-found; p-plan completed: 102 sale; p-whole completed: 102 sale",
  "p-repaired=ran 1 1 1 | processed 2 | ",
  "w-sold=ran 1 1 5 | processed 5 | item-w -1, w-two sold 1 of 1 101, item-w -2, w-two sold 2 of 2 102, item-w-none claimed, 1 short for ord_w, w-none sold 0 of 1 103, item-w -1, w-unnamed sold 1 of 1 101, item-w -1, w-part sold 1 of 1 101, item-w -1, w-stays sold 1 of 1 101",
  "w-cancelled=ran 1 1 5 | processed 5 | item-w given back, item-w given back, item-w given back",
  "w-reads=w-none completed: 103 sale; w-none completed: order sale tcgplayer-order-cancelled, 103 sale; w-part gap: 101 sale, 109 gap tcgplayer-order-unmapped link-not-found; w-part completed: order sale tcgplayer-order-cancelled, 101 sale; w-stays completed: 101 sale; w-two completed: 101 sale, 102 sale; w-two completed: order sale tcgplayer-order-cancelled; w-unnamed completed: 101 sale; w-unnamed completed: order sale tcgplayer-order-cancelled, 101 sale | w-none tcgplayer-order-cancelled open; w-part tcgplayer-order-cancelled open; w-part tcgplayer-order-unmapped open; w-two tcgplayer-order-cancelled open; w-unnamed tcgplayer-order-cancelled open",
  "w-again=ran 1 1 2 | processed 2 | item-w -1, w-part sold 1 of 1 109, item-w given back",
  "w-overtaken=ran 1 0 0, w-overtaken=record-refused | failed: refused by the fixture | item-w -1, w-overtaken sold 1 of 1 101, item-w given back",
  "w-overtaken-mended=ran 1 1 2 | processed 2 | ",
  "w-refused-sold=ran 1 1 1 | processed 1 | item-w -1, w-refused sold 1 of 1 101",
  "w-refused=ran 1 0 0, w-refused=record-refused | failed: Failed to append events in a caller-owned Postgres transaction. | ",
  "w-refused-reads=w-refused completed: 101 sale; w-refused processing began 0",
  "w-refused-mended=ran 1 1 1 | processed 1 | item-w given back",
  "w-raced-sold=ran 1 1 1 | processed 1 | item-w -1, w-raced sold 1 of 1 101",
  "w-raced=ran 1 1 1 | processed 1 | item-w given back",
  "x-stopped=ran 1 0 0, x-once=record-refused and 1 more | failed: refused by the fixture | item-x1 -1, item-x3 -1, item-x4 -1, item-x6 -1, item-x8 -1, item-x8 1, item-x2 -1, x-once sold 1 of 1 101, item-x5 -1, x-twice sold 1 of 1 102",
  "x-mended=ran 1 1 2 | processed 2 | ",
  "x-others=ran 1 1 3 | processed 3 | item-x2 claimed, 1 short for , x-empty sold 0 of 1 101, item-x7 claimed, 1 short for ord_x, x-held sold 0 of 1 103, item-x8 -1, x-back sold 1 of 1 104",
  "x-reads=x-back completed: 104 sale; x-empty completed: 101 sale; x-held completed: 103 sale; x-once completed: 101 sale; x-twice completed: 102 sale | ",
  "x-cancelled=ran 1 1 3 | processed 3 | item-x2 given back, item-x5 given back",
  "x-raced=ran 1 0 0, x-raced=record-unavailable | failed: Expected stream version does not match current version. | item-x10 -1",
  "x-raced-sold=ran 1 1 1 | processed 1 | item-x11 -1, x-raced sold 1 of 1 105",
  "x-counts=ran 1 1 8 | processed 8 | item-x14 -1, x-before sold 1 of 1 108, item-x17 -1, x-since sold 1 of 1 109, item-x19 -1, x-added sold 1 of 1 110, item-x24 -1, x-again sold 1 of 1 113",
  "x-counts-reads=x-added completed: 110 sale; x-again completed: 113 sale; x-again-counted completed: order sale tcgplayer-order-in-snapshot-interval; x-before completed: 108 sale; x-earlier completed: order sale tcgplayer-order-in-snapshot-interval; x-replaced completed; x-since completed: 109 sale; x-unsure completed: order sale tcgplayer-order-in-snapshot-interval | x-again-counted tcgplayer-order-in-snapshot-interval open; x-earlier tcgplayer-order-in-snapshot-interval open; x-unsure tcgplayer-order-in-snapshot-interval open",
  "x-answered=ran 1 1 2 | processed 2 | item-x17 -1, x-unsure sold 1 of 1 109, item-x23 -1, x-earlier sold 1 of 1 112",
  "x-answered-reads=x-added completed: 110 sale; x-again completed: 113 sale; x-again-counted completed: order sale tcgplayer-order-in-snapshot-interval; x-before completed: 108 sale; x-earlier completed: 112 sale; x-replaced completed; x-since completed: 109 sale; x-unsure completed: 109 sale | x-again-counted tcgplayer-order-in-snapshot-interval resolved handled; x-earlier tcgplayer-order-in-snapshot-interval resolved record; x-unsure tcgplayer-order-in-snapshot-interval resolved record",
  "x-long=ran 1 1 1 | processed 1 | item-y1 -1, item-y2 -1, item-y3 -1, item-y4 -1, item-y5 -1, item-y6 -1, item-y7 -1, item-y8 -1, item-y9 -1, item-y10 -1, item-y11 -1, item-y12 -1, item-y13 -1, item-y14 -1, item-y15 -1, item-y16 -1, item-y17 -1, item-y18 -1, item-y19 -1, item-y20 -1, item-y21 -1, x-long sold 1 of 1 106",
  "x-longer=ran 1 0 0, x-longer=record-refused | failed: This card was corrected too often to follow. | item-y0 -1",
  "x-longer-reads=x-long completed: 106 sale; x-longer processing began 1",
  "q-woke=ran 1 1 2",
  "q-wakes=channels channels.seller-market-evidence.withdrawn, inventory inventory.item.adjusted, inventory inventory.external-channel-sale.recorded",
  "q-incumbent=processed 2 | item-q -1, q-woke sold 1 of 1 101",
  "q-incumbent-wakes=inventory inventory.item.adjusted, inventory inventory.external-channel-sale.recorded",
  "q-cancelled=ran 1 1 1 | inventory inventory.external-channel-sale.cancelled | processed 1 | item-q given back",
  "r-hundred=ran 1 1 100 | processed 100 | ",
  "r-rest=ran 1 1 3 | processed 3 | ",
  "r-reads=r-000 completed to r-102 completed, 103 reads",
  "r-twenty=ran 20 20 1 | processed 1 | ",
  "r-others=ran 20 20 2 | processed 2 | ",
  "s-hundred=ran 1 1 100 | processed 100 | ",
  "s-hundred-events=101 published",
  "s-rest=ran 1 1 2 | processed 2 | ",
  "s-events=103 published",
  "s-twice=ran 1 1 3 | processed 3 | item-s -1, s-sold sold 1 of 1 101",
  "s-twice-events=105 published",
  "s-refused=ran 1 1 1, evidence-withdrawals=record-refused | failed: Failed to append events in a caller-owned Postgres transaction. | item-s -1, s-beside sold 1 of 1 101",
  "s-cursor=ran 1 0 1, s=record-refused | failed: invalid-input | ",
  "s-cursor-events=106 published | s-beside completed: 101 sale; s-sold completed: 101 sale",
  "s-mended=ran 1 1 1 | processed 1 | item-s -1, s-waits sold 1 of 1 101",
  "t-slow=ran 1 1 3 | item-t -1, t-1 sold 1 of 1 501, item-t -1, t-2 sold 1 of 1 501, item-t -1, t-3 sold 1 of 1 501",
  "t-rest=ran 1 1 2 | processed 5 | item-t -1, t-4 sold 1 of 1 501, item-t -1, t-5 sold 1 of 1 501",
  "t-wide=ran 1 1 0",
  "t-wide-rest=ran 1 1 1 | processed 1 | item-t -1 to t-wide sold 1 of 1 518, 36 events",
  "u-sold=18",
];

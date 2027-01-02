import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { module as inventoryModule } from "@chase-sets/inventory";
import {
  createInventoryChannelSkuReadPort,
  createInventoryConnectorShadowImportPort,
} from "@chase-sets/inventory/server";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import {
  createMarketplaceChannelInboundClampCapability,
  type MarketplaceServices,
} from "@chase-sets/marketplace/server";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { createChannelsWorkerExternalChannelSaleRecorder } from "../../../support/runtime-support/worker-jobs";
import { admitConnectorInbound } from "../../connector-feed/read-model/inbound";
import { deriveChannelListingId, deriveChannelSelectedOptionKey } from "../../listing-composition/domain/canonical";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { buildChannelOutboundOperationReactionHandlers } from "../../outbound-sync/integrations/listing-composition";
import { readExpectedReconciliationListings } from "../../reconciliation/read-model/source";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import type { TcgplayerCustomListing } from "../../tcgplayer-csv/domain/contracts";
import type { DerivedTcgplayerSnapshot } from "../../tcgplayer-csv/domain/derived-snapshot";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";

const name = "channels_live_export_snapshots_parity";
const job = "channels-live-export-snapshots";
const intervalMs = 60_000;
const roles = [
  "live_exports_target_writer",
  "live_exports_lease_writer",
  "live_exports_inventory_writer",
  "live_exports_marketplace_writer",
] as const;
// Each side has every database of its own.
const schemas = [
  "live_exports_native",
  "live_exports_control",
  "live_exports_native_inventory",
  "live_exports_native_marketplace",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_inventory",
  "incumbent_marketplace",
] as const;
type Side = Readonly<Record<"channels" | "control" | "stock" | "market", PgTransactionalPool>>;

function configuration() {
  const url = process.env.CHANNELS_LIVE_EXPORT_SNAPSHOTS_URL,
    marker = process.env.CHANNELS_LIVE_EXPORT_SNAPSHOTS_MARKER,
    binary = process.env.CHANNELS_LIVE_EXPORT_SNAPSHOTS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_LIVE_EXPORT_SNAPSHOTS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_live_export_snapshots_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_live_export_snapshots_parity$/u.test(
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
    throw new Error("invalid channels live export snapshots fixture");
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
          [name, "channels-live-export-snapshots-parity:" + marker, roles, major],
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
    market: databases[from + 3]!,
  });
  const [native, inc] = [side(0), side(4)];
  for (const { channels: target, control, stock, market } of [native, inc]) {
    // The three contexts' whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, target);
    await bootstrapContextDatabase(inventoryModule, stock);
    await bootstrapContextDatabase(marketplaceModule, market);
    await control.query(platformControlPlaneSchemaSql);
    await market.query(
      "INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture') ON CONFLICT DO NOTHING",
    );
  }
  await native.channels
    .query(`GRANT SELECT ON channel_connections,channel_connector_pairings,channel_connector_inbound_events,channel_connector_inbound_payloads,
          channel_connector_liveness_authority,platform_policy_documents,channel_sync_runs,channel_sync_run_rows,channels_connection_facts,
          channels_connection_publication_settings,channels_listing_publication_facts,channels_seller_availability_facts,
          channels_inventory_item_facts,channels_inventory_hold_facts,channels_catalog_item_category_facts,
          channels_external_catalog_item_reference_facts,channels_external_product_reference_facts,channels_channel_listing_links,
          event_subscription_applications,event_subscription_checkpoints,event_projection_blocked_streams
          TO live_exports_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_live_export_consumer,channel_outbound_lanes,channel_outbound_operations,
          channels_inventory_allocation_facts,event_store_streams TO live_exports_target_writer;
        GRANT SELECT,INSERT ON channel_inventory_snapshots,channel_inventory_snapshot_rows,channels_channel_publication_operations,
          event_store_events TO live_exports_target_writer;
        GRANT SELECT,UPDATE ON channels_manual_sync_clamp_status TO live_exports_target_writer;
        GRANT INSERT ON channel_tcgplayer_row_handovers TO live_exports_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO live_exports_target_writer`);
  await native.stock
    .query(`GRANT SELECT ON inventory_catalog_items,inventory_catalog_external_catalog_item_references,inventory_storage_locations
          TO live_exports_inventory_writer;
        GRANT SELECT,INSERT,UPDATE ON inventory_channel_sku_links,inventory_channel_sku_fences,inventory_channel_sku_listing_marks
          TO live_exports_inventory_writer;
        GRANT SELECT,UPDATE ON inventory_channel_sku_form_assertions TO live_exports_inventory_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON inventory_import_connector_shadows,inventory_import_batch_job_inputs,
          inventory_import_batch_jobs TO live_exports_inventory_writer;
        GRANT SELECT,INSERT,DELETE ON inventory_import_batches TO live_exports_inventory_writer;
        GRANT SELECT,INSERT ON inventory_import_batch_job_events,inventory_import_batch_work_units,inventory_import_snapshot_rows,
          inventory_import_source_cleanup TO live_exports_inventory_writer`);
  await native.market
    .query(`GRANT SELECT ON marketplace_listing_pages,marketplace_supply_items,marketplace_supply_locations,marketplace_supply_holds,
          platform_policy_documents,platform_policy_document_history,marketplace_catalog_items,marketplace_account_pages,
          event_projection_group_generations,event_subscription_checkpoints,event_projection_recovery_markers,
          event_subscription_applications,event_projection_blocked_streams,event_configuration_store_identity TO live_exports_marketplace_writer;
        GRANT SELECT,UPDATE ON marketplace_channel_inbound_clamps,event_owner_stream_reservations,event_request_terminals
          TO live_exports_marketplace_writer;
        GRANT SELECT,INSERT ON event_store_events TO live_exports_marketplace_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_owner_stream_invalidations TO live_exports_marketplace_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO live_exports_marketplace_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO live_exports_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO live_exports_lease_writer`);
  return { native, inc, passwords };
}

/** The worker's own services over one side's databases. */
function composed({ channels: target, stock, market }: Side) {
  const inventory = inventoryModule.createServices(createProjectionAwarePool(stock), {
    stockReservationConsumerPool: market,
  });
  const marketplace = marketplaceModule.createServices(createProjectionAwarePool(market), {});
  const services = channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: createChannelsWorkerExternalChannelSaleRecorder(stock, market),
    channelSkuReads: createInventoryChannelSkuReadPort(() => inventory),
    liveExportShadowImports: createInventoryConnectorShadowImportPort(() => inventory),
    marketplaceChannelInboundClamp: createMarketplaceChannelInboundClampCapability(true, () => marketplace),
  });
  return { channels: services, marketplace };
}

/** The worker's own scheduled runner of the job. */
function incumbent(side: Side) {
  const runners = channels.workerJobFactories.createChannelsScheduledReconciliationRunners({
    services: { channels: composed(side).channels },
    controlPlane: createPostgresPlatformControlPlane(side.control),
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

const stores = ["channels", "stock", "market"] as const;
/** What the incumbent keeps beside a stream to read it faster. The native pass reads the stream. */
const caches = ["event_store_aggregate_snapshots"];
type Compared = Readonly<{ uncounted?: readonly string[] }>;
/**
 * Everything a side holds, by its database and table, so a pass that wrote anywhere else would show.
 * An event is named by its place in its stream, because each runtime mints its own ids, and a time of
 * this run only as one, also a hundred years early. The fixture's own times are older than the run.
 */
async function kept(side: Side, since: number, { uncounted = [] }: Compared = {}) {
  const found = new Map<string, string[]>();
  for (const database of stores) {
    const db = side[database];
    const named = new Map<string, string>();
    for (const { id, name } of await all(
      db,
      "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
    ))
      named.set(String(id), String(name));
    const plain = (row: string) =>
      row
        .replace(/\bevt_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)/gu, (at) => {
          const recent = (time: number) => time >= since - 400_000 && time <= Date.now() + 300_000;
          const later = new Date(at);
          later.setUTCFullYear(later.getUTCFullYear() + 100);
          return recent(Date.parse(at)) ? "recent" : recent(later.getTime()) ? "recent, ahead" : at;
        });
    const tables = await all(
      db,
      `SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r'
          AND c.relname<>ALL($1::text[]) ORDER BY 1`,
      [caches],
    );
    // A position is the store's own, and a rolled back append spends some.
    const rows = await all(
      db,
      tables
        .map(({ name }) => {
          const timed = name === "event_store_events" ? "||jsonb_build_object('at once',occurred_at=recorded_at)" : "";
          return `SELECT '${String(name)}' AS name,((to_jsonb(t)-$1::text[])${timed})::text AS row FROM "${String(name)}" t`;
        })
        .join(" UNION ALL "),
      [["global_position", "source_global_position", ...uncounted]],
    );
    for (const { name } of tables) found.set(`${database} ${String(name)}`, []);
    for (const { name, row } of rows) found.get(`${database} ${String(name)}`)!.push(plain(String(row)));
  }
  for (const rows of found.values()) rows.sort();
  // An operation names its event's position too.
  expect(
    await all(
      side.channels,
      `SELECT operation_id FROM channel_outbound_operations o JOIN event_store_events e ON e.event_id=o.source_event_id
          WHERE e.global_position<>o.source_global_position`,
    ),
  ).toEqual([]);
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
  const dir = await mkdtemp(join(tmpdir(), "channels-live-export-snapshots-"));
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
          if (result.length > 4_096) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ ...given, ...input }));
        if (!(await done)) throw new Error("channels live export snapshots runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string") throw new Error("invalid runner receipt");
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
  "keeps sellers' Live exports natively with the incumbent's SKU links, import checks, managed listings, resumed changes, released listings, refusals, recovery, limits, wakes and handover",
  async () => {
    if (!config) throw new Error("missing channels live export snapshots fixture");
    const receipts: string[] = [];
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [native, inc];
      const since = Date.now();
      /** A time of the fixture's own. */
      const ago = (hours: number) => new Date(since - hours * 3_600_000).toISOString();

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: Record<string, unknown>[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ ...rest, emitted: typeof emittedAt, on: message.channel });
      });
      for (const channel of ["platform_event_store_commits", "durable_job_events"])
        await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", ["durable_job_events", JSON.stringify({ drain: id })]);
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
      const [inChannels, inStock, inMarket] = [on("channels"), on("stock"), on("market")];
      // Every connection has a seller of its own, because the job works by store.
      const accountOf = (connection: string) => "account-" + connection;
      const connected = async (
        connection: string,
        {
          status = "active",
          pairing = "paired",
          reads = true,
        }: { status?: string; pairing?: string; reads?: boolean } = {},
      ) => {
        const values = [connection, accountOf(connection), status, ago(96)];
        await inChannels(
          `INSERT INTO channel_connections
            (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,projection_updated_at,last_stream_version)
            VALUES ($1,$2,'tcgplayer','sandbox',$3,$4::text,$4::text::timestamptz,'[]',$4::text::timestamptz,1)`,
          values,
        );
        await inChannels(
          `INSERT INTO channels_connection_facts
            (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
            VALUES ($1,$2,'tcgplayer','sandbox',$3,$4,1)`,
          values,
        );
        if (pairing !== "none")
          await inChannels(
            `INSERT INTO channel_connector_pairings
              (pairing_id,connection_id,account_id,user_id,state,revision,code_expires_at,grant_id,created_at,sku_reads_granted)
              VALUES ('pairing '||$1::text,$1::text,$2,'usr_seller',$3,1,$4,'grant '||$1::text,$4,$5)`,
            [connection, accountOf(connection), pairing, ago(95), reads],
          );
      };
      /** The job has nothing more to do for these, so the next case is listed first. */
      const retired = (...connections: string[]) =>
        inChannels(
          "UPDATE channel_connections SET provider_key='ebay',status='disconnected' WHERE connection_id=ANY($1::text[])",
          [connections],
        );

      type Listed = Readonly<
        Partial<Record<"quantity" | "waiting" | "price" | "condition" | "name", string>> & { sku: string }
      >;
      /** What a seller's own connector read of their Live inventory. */
      const live = (capturedAt: string, ...listed: Listed[]): DerivedTcgplayerSnapshot => {
        const lines = listed.map(
          ({ sku, quantity = "2", waiting = "0", price = "1.00", condition = "Near Mint", name = "Card " + sku }) => {
            const values: Record<string, string> = {
              "TCGplayer Id": sku,
              "Product Line": "Pokemon",
              "Set Name": "Scarlet and Violet 151",
              "Product Name": name,
              Number: sku + "/165",
              Rarity: "Common",
              "Total Quantity": quantity,
              "Add to Quantity": waiting,
              "TCG Marketplace Price": price,
              Condition: condition,
            };
            return tcgplayerLiveExportHeader.map((column) => values[column] ?? "").join(",");
          },
        );
        const csv = [tcgplayerLiveExportHeader.join(","), ...lines].join("\n");
        const parsed = parseTcgplayerFullExport({ surface: "live", csv }, { maxRecords: listed.length });
        if (parsed.kind !== "parsed" || parsed.surface !== "live") throw new Error("invalid fixture export");
        return {
          parsed: { ...parsed, surface: "live" },
          fileSha256: createHash("sha256").update(csv, "utf8").digest("hex"),
          capturedAt,
        };
      };
      /** The same with the listings the seller has photos of, which are kept beside its rows. */
      const beside = (
        { parsed, ...sent }: DerivedTcgplayerSnapshot,
        ...listed: Partial<TcgplayerCustomListing>[]
      ): DerivedTcgplayerSnapshot => ({
        ...sent,
        parsed: {
          ...parsed,
          customListings: listed.map((told, n) => ({
            externalId: "C-" + n,
            productLine: "Pokemon",
            setName: "Scarlet and Violet 151",
            productName: "Mew",
            title: 'Graded "9"',
            number: "232",
            conditionText: "Near Mint",
            quantity: 1,
            priceAmountText: "120.00",
            priceAmountMinor: 12_000,
            photoUrl: "https://pictures.example.test/1.jpg",
            rowNumber: 1_000 + n,
            ...told,
          })),
        },
      });
      type Envelope = Parameters<typeof admitConnectorInbound>[2];
      /** An export the connector already sent to Chase Sets, by the event it is admitted as. */
      const sent = async (connection: string, reference: string, payload: unknown) => {
        const envelope = { inboundKind: "export", externalReference: reference, payload } as Envelope;
        for (const { channels: db } of sides)
          await withPgTransaction(db, (tx) => admitConnectorInbound(tx, connection, envelope, ago(1)));
        return JSON.stringify([connection, "export", reference]);
      };
      const rewritten = (event: string, payload: unknown) =>
        inChannels("UPDATE channel_connector_inbound_payloads SET payload=$2::jsonb WHERE provider_event_id=$1", [
          event,
          JSON.stringify(payload),
        ]);
      const expired = (...events: string[]) =>
        inChannels("DELETE FROM channel_connector_inbound_payloads WHERE provider_event_id=ANY($1::text[])", [events]);

      const told = async (db: PgQueryable, sql: string, values: readonly unknown[]) =>
        (await all(db, sql, values)).map(({ is }) => String(is)).join(", ") || "nothing";
      /** What Inventory has of the SKUs a store lists. */
      const skus = (connection: string) =>
        told(
          native.stock,
          `SELECT concat_ws(' ',sku_id,state,reason,'claim',claim_generation) AS is FROM inventory_channel_sku_links
            WHERE account_id=$1 ORDER BY length(sku_id),sku_id`,
          [accountOf(connection)],
        );
      /** The checks Inventory has of a connection's exports, each by the export's sequence. */
      const checks = (connection: string) =>
        told(
          native.stock,
          `SELECT concat_ws(' ',shadow.export_sequence,CASE WHEN shadow.superseded_at IS NOT NULL THEN 'replaced' END,
              'refused: '||shadow.refusal,job.status,
              (SELECT count(*) FROM inventory_import_snapshot_rows AS row WHERE row.input_id=shadow.input_id)||' rows') AS is
            FROM inventory_import_connector_shadows AS shadow LEFT JOIN inventory_import_batch_jobs AS job USING (job_id)
            WHERE shadow.connection_id=$1 ORDER BY shadow.export_sequence`,
          [connection],
        );
      /** The exports kept of a connection, as generation:rows, and how far they were read. */
      const keeps = (connection: string) =>
        told(
          native.channels,
          `SELECT concat_ws(' ',(SELECT string_agg(snapshot_generation||':'||(SELECT count(*) FROM channel_inventory_snapshot_rows AS row
                  WHERE row.snapshot_id=snapshot.snapshot_id),'+' ORDER BY snapshot_generation)
                FROM channel_inventory_snapshots AS snapshot WHERE snapshot.connection_id=consumer.connection_id),
              'noted',links_noted_sequence,'read',cursor::jsonb->>'completedHorizon',CASE WHEN cursor::jsonb->>'after' IS NOT NULL THEN 'and on' END,owner) AS is
            FROM channel_live_export_consumer AS consumer WHERE connection_id=$1`,
          [connection],
        );
      let seen: Record<"channels" | "market", string> = { channels: "0", market: "0" };
      /** The events the native side stored since this was asked last, in its order. */
      const moved = async () => {
        const lines: string[] = [];
        const linked = await all(
          native.channels,
          "SELECT channel_listing_id AS id,listing_id AS listing FROM channels_channel_listing_links",
        );
        const listingOf = new Map(linked.map(({ id, listing }) => [id, String(listing)]));
        for (const database of ["channels", "market"] as const)
          for (const { at, type, stream, payload } of await all(
            native[database],
            `SELECT global_position::text AS at,event_type AS type,stream_id AS stream,payload FROM event_store_events
              WHERE global_position>$1::bigint ORDER BY event_store_events.global_position`,
            [seen[database]],
          )) {
            seen = { ...seen, [database]: String(at) };
            const { listingId, channelListingId, intent, reasonCodes, externalListingId } = payload as Record<
              string,
              unknown
            >;
            const parts = [
              listingId ?? listingOf.get(channelListingId) ?? String(stream).split("-").slice(1).join("-"),
              intent,
              reasonCodes,
              externalListingId,
            ];
            lines.push([String(type).split(".").at(-1), ...parts].filter(Boolean).map(String).join(" "));
          }
        // A pass takes stopped listings in an order that changes with the time.
        const recorded = lines.filter((line) => line.startsWith("publication-recorded")).sort();
        const steady = lines.map((line) => (line.startsWith("publication-recorded") ? recorded.shift()! : line));
        return steady.length > 12 ? steady.length + " events" : steady.join(", ");
      };

      const comeDue = async () => {
        for (const { control } of sides) await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      /** The incumbent's pass over a side, by its own count or what it threw. */
      const ts = async (side = inc) => {
        try {
          const { processed } = await leased(side.control, "job:" + job, "live-exports-incumbent", () =>
            incumbent(side).runOnce({} as never),
          );
          return "processed " + processed;
        } catch (error) {
          return "failed: " + (error instanceof Error ? error.message : "without a reason");
        }
      };
      const parity = async (compared?: Compared) => {
        const [ours, theirs] = [await kept(native, since, compared), await kept(inc, since, compared)];
        expect([...ours.keys()]).toEqual([...theirs.keys()]);
        // Only what differs is shown, because a case can leave hundreds of rows.
        const beyond = (rows: string[], others: string[]) => {
          const left = [...others];
          return rows.filter((row) => {
            const at = left.indexOf(row);
            if (at >= 0) left.splice(at, 1);
            return at < 0;
          });
        };
        for (const [what, rows] of theirs) {
          const found = ours.get(what)!;
          if (found.length === rows.length && found.every((row, at) => row === rows[at])) continue;
          const [native, incumbent] = [beyond(found, rows), beyond(rows, found)];
          const only = (rows: string[]) => [rows.length, ...rows.slice(0, 2)];
          expect(only(native), what).toEqual(only(incumbent));
        }
      };
      /** A pass while a rival makes it wait for a lock, and what changes before it lets go. */
      const against = async (
        db: PgTransactionalPool,
        locked: (rival: PgQueryable) => Promise<unknown>,
        pass: () => Promise<string>,
        change: () => Promise<unknown>,
      ) => {
        const rival = await db.connect();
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
      const refusing = async (db: PgQueryable, table: string, event: "INSERT" | "UPDATE", when: string) => {
        const refuse = "refuse_" + table;
        await db.query(`CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the fixture'; END $$;
          CREATE TRIGGER refuse BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${refuse}()`);
        return () => db.query(`DROP TRIGGER refuse ON ${table}; DROP FUNCTION ${refuse}()`);
      };
      /** Both runtimes' work while a write of theirs is refused. */
      const halted = async (
        [database, table, event, when]: readonly [keyof Side, string, "INSERT" | "UPDATE", string],
        work: () => Promise<unknown>,
      ) => {
        const undo = [];
        for (const side of sides) undo.push(await refusing(side[database], table, event, when));
        await work();
        for (const allow of undo) await allow();
      };

      const note = (tag: string, ...receipt: string[]) => receipts.push(tag + "=" + receipt.join(" | "));

      await withProbe(config, passwords, async (probe) => {
        // The native pass and the incumbent's over the same rows, each in a new process.
        const both = async (tag: string, compared?: Compared) => {
          const [ours, theirs] = [await probe(), await ts()];
          note(tag, ours, theirs, await moved());
          await parity(compared);
          // The incumbent's pass throws the first failure of its steps, and is then not kept as
          // completed. The native one names every failure and is.
          const failed = theirs.startsWith("failed");
          const [mine, its] = [await schedules(native.control), await schedules(inc.control)];
          expect(mine).toEqual(its.map((runner) => ({ ...runner, completed: failed || runner.completed })));
          if (failed) expect(its).toMatchObject([{ completed: false }]);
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
        console.info("a: schedule");

        // Each store's newest export says which SKUs Inventory should place, once its connector may
        // read them, and every export is kept, whatever its connector may do.
        await connected("b");
        await connected("b-unread", { reads: false });
        await connected("b-paused", { status: "paused" });
        await connected("b-code", { pairing: "code" });
        await connected("b-none", { pairing: "none" });
        await inStock(
          "INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code) VALUES ('location-b',$1,'Shelf','US')",
          [accountOf("b")],
        );
        const cards = [{ sku: "101" }, { sku: "102", condition: "Lightly Played" }, { sku: "1003", quantity: "0" }];
        for (const store of ["b", "b-unread", "b-paused", "b-code", "b-none"])
          await sent(store, "first", live(ago(3), ...cards));
        await again("b-first");
        note("b-skus", await skus("b"), await skus("b-unread"), await skus("b-paused"));
        note("b-checks", await checks("b"), await checks("b-none"));
        note("b-keeps", await keeps("b"), await keeps("b-unread"), await keeps("b-code"));
        await again("b-same");
        // The listings with photos are kept with it, and are none of its rows.
        const unknown = { conditionText: null, quantity: null, priceAmountMinor: null, photoUrl: null };
        const withTwo = live(ago(2), { sku: "101" }, { sku: "102", name: "Renamed" }, { sku: "104" });
        await sent("b", "second", beside(withTwo, {}, { ...unknown, title: "", priceAmountText: "" }));
        await again("b-second");
        note("b-later", await skus("b"), await checks("b"), await keeps("b"));
        // The same inventory once more is an export of its own.
        await sent("b", "third", live(ago(1.5), { sku: "101" }, { sku: "102", name: "Renamed" }, { sku: "104" }));
        await sent("b", "older", beside(live(ago(4), { sku: "105" })));
        await again("b-two");
        const customs =
          "SELECT custom_listings AS is FROM channel_inventory_snapshots WHERE connection_id='b' ORDER BY snapshot_generation";
        expect((await all(native.channels, customs)).map(({ is }) => (is as unknown[] | null)?.length ?? null)).toEqual(
          [null, 2, null, 0],
        );
        note("b-latest", await skus("b"), await checks("b"), await keeps("b"));
        await retired("b", "b-unread", "b-paused", "b-code", "b-none");
        console.info("b: exports");

        // An export that expired, or that Chase Sets cannot read, is passed over for good. Inventory
        // checks the newest that is left, and keeps the reason it cannot check one.
        await connected("c");
        await expired(await sent("c", "expired", live(ago(9), { sku: "201" })));
        await again("c-expired");
        note("c-expired-reads", await skus("c"), await checks("c"), await keeps("c"));
        await sent("c", "good", live(ago(8), { sku: "202" }));
        await rewritten(await sent("c", "unreadable", live(ago(7), { sku: "203" })), { parsed: { kind: "refused" } });
        await expired(await sent("c", "gone", live(ago(6), { sku: "204" })));
        await again("c-good");
        note("c-good-reads", await skus("c"), await checks("c"), await keeps("c"));
        const strange = live(ago(5), { sku: "205" });
        const [row] = strange.parsed.rows;
        await sent("c", "strange", {
          ...strange,
          parsed: {
            ...strange.parsed,
            rows: [{ ...row!, referenceColumns: { ...row!.referenceColumns, "Total Quantity": "some" } }],
          },
        });
        await again("c-strange");
        note("c-strange-reads", await skus("c"), await checks("c"), await keeps("c"));
        await sent("c", "last", live(ago(4), { sku: "205" }));
        await again("c-last");
        note("c-last-reads", await skus("c"), await checks("c"), await keeps("c"));
        await retired("c");
        console.info("c: exports nobody can read");

        // A hundred exports of a connection a pass, and twenty connections, those read longest ago
        // first.
        await connected("d");
        for (let n = 0; n < 103; n++) await sent("d", "export " + n, live(ago(5), { sku: String(3000 + n) }));
        await again("d-hundred");
        note("d-hundred-reads", await skus("d"), await checks("d"), (await keeps("d")).replace(/^(?:\d+:1\+)+/u, "…"));
        await again("d-rest");
        note("d-rest-reads", await skus("d"), await checks("d"), (await keeps("d")).replace(/^(?:\d+:1\+)+/u, "…"));
        await retired("d");
        const crowd = Array.from({ length: 22 }, (_, n) => "d" + String(n).padStart(2, "0"));
        for (const store of crowd) await connected(store);
        for (const store of [...crowd].reverse()) await sent(store, "only", live(ago(5), { sku: "301" }));
        await again("d-twenty");
        await again("d-others");
        await retired(...crowd);
        console.info("d: limits");

        // A connection's exports are one pass's at a time, across both runtimes. One whose claim
        // lapsed is taken over, and what the pass that lost it stored is not stored again.
        const checking = (store: string) => (rival: PgQueryable) =>
          rival.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
            `inventory-import-connector-shadow/${accountOf(store)}/${store}`,
          ]);
        const reads = async (store: string) => [await skus(store), await checks(store), await keeps(store)];
        const lapses = "UPDATE channel_live_export_consumer SET lease_until=$1 WHERE connection_id='e'";
        await connected("e");
        await inChannels(
          "INSERT INTO channel_live_export_consumer (connection_id,owner,lease_until,revision) VALUES ('e','another',$1,7)",
          [ago(-1)],
        );
        await sent("e", "held", live(ago(5), { sku: "501" }));
        await again("e-held");
        note("e-held-reads", ...(await reads("e")));
        await inChannels(lapses, [ago(1)]);
        await again("e-lapsed");
        note("e-lapsed-reads", ...(await reads("e")));
        await sent("e", "lost", live(ago(4), { sku: "502" }));
        await comeDue();
        const taking = (side: Side) => () =>
          side.channels.query(
            "UPDATE channel_live_export_consumer SET owner='another',lease_until=$1,revision=revision+1 WHERE connection_id='e'",
            [ago(-1)],
          );
        note(
          "e-lost",
          await against(native.stock, checking("e"), () => probe(), taking(native)),
          await against(inc.stock, checking("e"), () => ts(), taking(inc)),
        );
        await parity();
        note("e-lost-reads", ...(await reads("e")));
        await inChannels(lapses, [ago(1)]);
        await again("e-taken-over");
        note("e-taken-over-reads", ...(await reads("e")));

        // Another worker takes the whole job while Inventory is asked. The pass stops there, and the
        // next one goes on.
        /** Both sides as if every pass had taken one turn. */
        const evened = async () => {
          await inChannels("UPDATE channel_live_export_consumer SET revision=0");
          await parity();
        };
        await sent("e", "stolen", live(ago(3), { sku: "503" }));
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
        note("e-stolen", await against(native.stock, checking("e"), () => probe(), stealing));
        note("e-stolen-reads", ...(await reads("e")).map((read) => read.replace(/lxs_\w+$/u, "held")));
        await native.control.query("DELETE FROM platform_control_leases WHERE lease_name=$1", [lease]);
        await native.channels.query(lapses, [ago(1)]);
        await comeDue();
        note("e-returned", await probe(), await ts());
        await evened();

        // The session is lost while Inventory is asked. The same export is offered again.
        await sent("e", "cut", live(ago(2), { sku: "504" }));
        await comeDue();
        const cutting = () => pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE NOT granted");
        note("e-cut", await against(native.stock, checking("e"), () => probe(), cutting));
        note("e-cut-reads", ...(await reads("e")).map((read) => read.replace(/lxs_\w+$/u, "held")));
        await native.channels.query(lapses, [ago(1)]);
        await comeDue();
        note("e-mended", await probe(), await ts());
        note("e-mended-reads", ...(await reads("e")));
        await evened();
        await retired("e");
        console.info("e: claims, leases and sessions");

        // A store Inventory cannot help now is offered the same export in every pass, and keeps no
        // other from its turn.
        await connected("f");
        await connected("f-fine");
        const offered = async (tag: string, sku: string, refused: Parameters<typeof halted>[0]) => {
          for (const store of ["f", "f-fine"]) await sent(store, tag, live(ago(5), { sku }));
          await halted(refused, () => again("f-" + tag));
          note(`f-${tag}-reads`, ...(await reads("f")), await keeps("f-fine"));
          await again(`f-${tag}-mended`);
          note(`f-${tag}-mended-reads`, ...(await reads("f")));
        };
        await offered("notes", "601", ["stock", "inventory_channel_sku_links", "INSERT", "NEW.connection_id='f'"]);
        await offered("noted", "602", [
          "channels",
          "channel_live_export_consumer",
          "UPDATE",
          "NEW.connection_id='f' AND NEW.links_noted_sequence>OLD.links_noted_sequence",
        ]);
        await offered("kept", "603", [
          "channels",
          "channel_inventory_snapshot_rows",
          "INSERT",
          "NEW.connection_id='f'",
        ]);
        await offered("checked", "604", [
          "stock",
          "inventory_import_connector_shadows",
          "INSERT",
          "NEW.connection_id='f'",
        ]);
        await offered("read", "605", [
          "channels",
          "channel_live_export_consumer",
          "UPDATE",
          "NEW.connection_id='f' AND NEW.cursor IS DISTINCT FROM OLD.cursor",
        ]);
        await sent("f", "cursor", live(ago(4), { sku: "606" }));
        await inChannels(
          `UPDATE channel_live_export_consumer SET cursor='{"after":5,"completedHorizon":"0"}' WHERE connection_id='f'`,
        );
        await again("f-checkpoint");
        await inChannels("UPDATE channel_live_export_consumer SET cursor='not json' WHERE connection_id='f'");
        await sent("f-fine", "waits", live(ago(4), { sku: "606" }));
        await again("f-cursor");
        await inChannels("UPDATE channel_live_export_consumer SET cursor=NULL WHERE connection_id='f'");
        await again("f-reread");
        note("f-reread-reads", ...(await reads("f")), await keeps("f-fine"));
        await retired("f", "f-fine");
        console.info("f: failures");

        // A SKU held out for its printing is matched again once Catalog can place it, by the next
        // export of any kind: its product names its own Item, or the Item's label proves the printing.
        // One held out against that Item stays out, as does one whose Item models its printing.
        await connected("g");
        const held = async (sku: string, product: string, card: string, printing = "Holofoil") =>
          inStock(
            `INSERT INTO inventory_channel_sku_links
              (account_id,provider_key,sku_id,connection_id,evidence_digest,listing,state,reason,facts,catalog_item_id,next_attempt_at,updated_at)
              VALUES ($1,'tcgplayer',$2,'g',$3,'{}','excluded','printing-not-in-catalog',$4::jsonb,$5,$6,$6)`,
            [accountOf("g"), sku, "1".repeat(64), JSON.stringify({ printing, productId: product }), card, ago(50)],
          );
        await held("701", "555", "card-plain");
        await held("702", "556", "card-foil");
        await held("703", "557", "card-plain");
        await held("704", "558", "card-plain", "1st Edition Holofoil");
        await held("705", "558", "card-first", "Unlimited Holofoil");
        await held("706", "558", "card-ordinary", "Reverse Holofoil");
        await held("707", "559", "card-labelled", "Unlimited");
        await held("708", "559", "card-modelled", "Unlimited");
        await held("709", "559", "card-draft", "Unlimited");
        await inStock(
          `INSERT INTO inventory_catalog_items (catalog_item_id,status,updated_at,card_variant,product_schema)
            VALUES ('card-foil','active',$1,NULL,NULL),('card-draft','draft',$1,'Standard Set',NULL),
              ('card-ordinary','active',$1,'Standard Set Foil',NULL),('card-first','active',$1,'1st Edition',NULL),
              ('card-labelled','active',$1,'Standard Set','{"dimensions":[{"dimensionId":"d","dimensionName":"Condition"}]}'),
              ('card-modelled','active',$1,'Standard Set','{"dimensions":[{"dimensionId":"d","dimensionName":"Fin-ish"}]}')`,
          [ago(50)],
        );
        await inStock(
          `INSERT INTO inventory_catalog_external_catalog_item_references (provider_key,external_key,catalog_item_id,updated_at)
            VALUES ('tcgplayer','product:555:foil','card-foil',$1),('tcgplayer','product:556:foil','card-foil',$1),('tcgplayer','product:557:foil','card-draft',$1),
              ('tcgplayer','product:558','card-ordinary',$1),('tcgplayer','product:558:1st-edition','card-first',$1)`,
          [ago(50)],
        );
        await sent("g", "any", live(ago(5), { sku: "700" }));
        await again("g-foils");
        note("g-foils-reads", ...(await reads("g")));
        await retired("g");
        console.info("g: foils");

        // The operator's policy says how large an export may be. One nobody can read stops every
        // store until it is mended.
        await connected("h");
        const allowing = (value: unknown) =>
          inChannels(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
              VALUES ('policy','channels.connector-transport','channels','v1','active',$1::text::jsonb,$2,$2,$2)
              ON CONFLICT (document_id) DO UPDATE SET value=EXCLUDED.value`,
            [JSON.stringify(value), ago(90)],
          );
        const policy = {
          leaseMs: 600_000,
          pollWindowSeconds: 60,
          maxOperationsPerClaim: 100,
          maxIngestBytes: 1_048_576,
          maxIngestRecords: 2,
        };
        await allowing(policy);
        await sent("h", "large", beside(live(ago(5), { sku: "801" }, { sku: "802" }), {}));
        await again("h-large");
        await sent("h", "small", live(ago(4), { sku: "804" }, { sku: "805" }));
        await again("h-small");
        note("h-small-reads", ...(await reads("h")));
        await allowing({ ...policy, maxIngestRecords: "2" });
        await sent("h", "waits", live(ago(3), { sku: "806" }));
        await again("h-unreadable");
        note("h-unreadable-reads", ...(await reads("h")));
        await allowing({ ...policy, maxIngestRecords: 1_000 });
        await again("h-mended");
        note("h-mended-reads", ...(await reads("h")));
        await inChannels("DELETE FROM platform_policy_documents WHERE document_id='policy'");
        await retired("h");
        console.info("h: policy");

        // An export clears away twenty of the checks before it that ended, those replaced first.
        await connected("p", { reads: false });
        await sent("p", "first", live(ago(9), { sku: "1601" }, { sku: "1602" }));
        await again("p-first");
        await inStock("UPDATE inventory_import_batch_jobs SET status='completed' WHERE payload->>'accountId'=$1", [
          accountOf("p"),
        ]);
        await inStock(
          `INSERT INTO inventory_import_connector_shadows SELECT (jsonb_populate_record(shadow,jsonb_build_object('batch_id','batch '||n,
              'job_id','job '||n,'input_id','input '||n,'snapshot_id','snapshot '||n,'export_sequence',n,'superseded_at',$2::text))).*
            FROM inventory_import_connector_shadows AS shadow,generate_series(10,30) AS n WHERE shadow.account_id=$1`,
          [accountOf("p"), ago(48)],
        );
        await sent("p", "second", live(ago(8), { sku: "1601" }));
        await again("p-second");
        note("p-second-checks", await checks("p"));
        await sent("p", "third", live(ago(7), { sku: "1601" }));
        await again("p-third");
        note("p-third-checks", await checks("p"));
        await retired("p");
        console.info("p: checks that ended");

        // Each listing manages the TCGplayer listing its seller already had, where one SKU and one
        // listing are the same product. TCGplayer is sent nothing for it.
        type Options = readonly Readonly<{ dimensionId: string; optionId: string }>[];
        const raw: Options = [{ dimensionId: "form", optionId: "raw" }];
        /** A listing the seller has here, as Channels knows it. */
        const listing = async (
          store: string,
          id: string,
          {
            card = "card-" + id,
            options = raw,
            status = "active",
          }: { card?: string; options?: Options; status?: string } = {},
        ) => {
          await inChannels(
            `INSERT INTO channels_listing_publication_facts
              (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
                selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
              VALUES ($1,$2,'item-'||$1::text,$3,'12.00','USD',10,$4::jsonb,$5,$6,'Card',$7,1)`,
            [
              id,
              accountOf(store),
              card,
              JSON.stringify(options),
              deriveChannelSelectedOptionKey(options),
              status,
              ago(72),
            ],
          );
          await inChannels(
            `INSERT INTO channels_inventory_item_facts (item_id,account_id,catalog_item_id,total_quantity,updated_at,item_stream_version)
              VALUES ('item-'||$1::text,$2,$3,3,$4,1)`,
            [id, accountOf(store), card, ago(72)],
          );
          await inChannels(
            `INSERT INTO channels_catalog_item_category_facts (catalog_item_id,category_id,assigned,updated_at,catalog_item_stream_version)
              VALUES ($1,'cards',true,$2,1) ON CONFLICT DO NOTHING`,
            [card, ago(72)],
          );
        };
        const selling = (id: string, status: string) =>
          inChannels("UPDATE channels_listing_publication_facts SET listing_status=$2 WHERE listing_id=$1", [
            id,
            status,
          ]);
        /** What Inventory decided a SKU is, or that the seller ignores it. */
        const placed = async (store: string, sku: string, card: string | null, options: unknown = raw) =>
          inStock(
            `INSERT INTO inventory_channel_sku_links
              (account_id,provider_key,sku_id,connection_id,evidence_digest,listing,state,catalog_item_id,product_id,selected_options,ignored,next_attempt_at,updated_at)
              VALUES ($1,'tcgplayer',$2,$3,$4,'{}','matched',coalesce($5::text,'card'),'product',$6::jsonb,$5::text IS NULL,$7,$7)
              ON CONFLICT (account_id,provider_key,sku_id) DO UPDATE SET state='matched',catalog_item_id=EXCLUDED.catalog_item_id,
                product_id=EXCLUDED.product_id,selected_options=EXCLUDED.selected_options,ignored=EXCLUDED.ignored`,
            [accountOf(store), sku, store, "2".repeat(64), card, JSON.stringify(options), ago(50)],
          );
        /** Every store's listings are looked at once more. */
        const linkAgain = async (tag: string, compared?: Compared) => {
          await inChannels("UPDATE channel_live_export_consumer SET listings_linked_at='2020-01-01'");
          await again(tag, compared);
          await projected();
        };
        const applied = new Map<PgQueryable, string>();
        /** Channels' own runners keep up with a listing's events, and queue the change it wants. */
        const projected = async () => {
          for (const side of sides) {
            const db = side.channels;
            const kept = buildChannelListingStateProjectionHandlers(db);
            const queued = buildChannelOutboundOperationReactionHandlers(composed(side).channels.outboundSync);
            for (const { stream, version, at } of await all(
              db,
              `SELECT stream_id AS stream,stream_version::int AS version,global_position::text AS at FROM event_store_events
                WHERE event_type LIKE 'channels.channel-listing.%' AND global_position>$1::bigint
                ORDER BY event_store_events.global_position`,
              [applied.get(db) ?? "0"],
            )) {
              // An operation is named after its event, so an event has one name on both sides.
              const digest = createHash("sha256")
                .update(`${String(stream)}@${String(version)}`)
                .digest("hex");
              await db.query("UPDATE event_store_events SET event_id=$3 WHERE stream_id=$1 AND stream_version=$2", [
                stream,
                version,
                "evt_" + digest.slice(0, 26).toUpperCase(),
              ]);
              const [stored] = await createPostgresEventStore({ pool: db }).readStream({
                streamId: String(stream),
                fromVersion: Number(version),
                limit: 1,
              });
              const event = toTransportEvent(stored!);
              for (const handlers of [kept, queued]) await handlers[event.type]?.(event);
              applied.set(db, String(at));
            }
          }
          await parity();
        };
        const links = (store: string) =>
          told(
            native.channels,
            `SELECT concat_ws(' ',listing_id,external_listing_id,publish_state,nullif(blocking_reason_codes,'[]')::text) AS is
              FROM channels_channel_listing_links WHERE connection_id=$1 ORDER BY listing_id`,
            [store],
          );
        await connected("i");
        for (const id of ["i-one", "i-open", "i-worn", "i-only", "i-alone"]) await listing("i", id);
        for (const id of ["i-twin", "i-twin-too"]) await listing("i", id, { card: "card-i-twin" });
        for (const status of ["draft", "withdrawn", "auto-unlisted", "paused"])
          await listing("i", "i-" + status, { status });
        await listing("i", "i-graded", { options: [{ dimensionId: "form", optionId: "graded" }] });
        await sent(
          "i",
          "first",
          live(
            ago(5),
            { sku: "901" },
            { sku: "902" },
            { sku: "903" },
            { sku: "903", condition: "Lightly Played" },
            { sku: "904" },
            { sku: "905" },
            { sku: "906" },
            { sku: "907" },
            { sku: "908" },
            { sku: "909" },
            { sku: "910" },
            { sku: "911" },
          ),
        );
        const cardOf: Record<string, string> = {
          901: "card-i-one",
          903: "card-i-worn",
          904: "card-i-only",
          905: "card-i-only",
          906: "card-i-twin",
          907: "card-i-draft",
          908: "card-i-withdrawn",
          909: "card-i-auto-unlisted",
          910: "card-i-paused",
          911: "card-i-graded",
        };
        // Inventory places nothing yet, so there is nothing to link, and it is not asked at once again.
        await again("i-first");
        for (const [sku, card] of Object.entries(cardOf)) await placed("i", sku, card);
        await again("i-early");
        await linkAgain("i-linked");
        note("i-links", await links("i"));
        await linkAgain("i-same");

        // It follows its row to another condition once Inventory placed the SKU again, and lets go of
        // one its seller ignores or that is another product after all.
        const swapped = [
          { sku: "901", condition: "Near Mint Holofoil" },
          { sku: "902" },
          { sku: "910" },
          { sku: "912" },
        ];
        await sent("i", "reworded", live(ago(4), ...swapped));
        await linkAgain("i-reworded");
        await placed("i", "901", "card-i-one");
        await linkAgain("i-followed");
        await placed("i", "901", null);
        await placed("i", "910", "card-elsewhere");
        await linkAgain("i-let-go");
        note("i-let-go-links", await links("i"));

        // One that replaced a listing no longer for sale gets its row, once that one's removal is done.
        const publishing = (id: string, state: string) =>
          inChannels("UPDATE channels_channel_listing_links SET publish_state=$2 WHERE listing_id=$1", [id, state]);
        await listing("i", "i-old", { card: "card-i-swap" });
        await placed("i", "912", "card-i-swap");
        await linkAgain("i-old");
        await selling("i-old", "withdrawn");
        await listing("i", "i-new", { card: "card-i-swap" });
        await publishing("i-old", "pending");
        await linkAgain("i-leaving");
        await publishing("i-old", "blocked");
        await linkAgain("i-handed-over");
        const handovers = await told(
          native.channels,
          "SELECT sku_id||' '||listing_id AS is FROM channel_tcgplayer_row_handovers WHERE connection_id=$1 ORDER BY 1",
          ["i"],
        );
        note("i-handovers", handovers, await links("i"));

        // Once its seller chose how to publish, a listing's change is wanted at once.
        const publishes = (store: string) =>
          inChannels(
            `INSERT INTO channels_connection_publication_settings
              (connection_id,title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,updated_at,last_stream_version)
              VALUES ($1,'','','','null','[]',$2,1)`,
            [store, ago(72)],
          );
        await publishes("i");
        await listing("i", "i-set");
        await placed("i", "902", "card-i-set");
        await linkAgain("i-wanted");
        note("i-wanted-links", await links("i"));

        // Another writer that links it first is respected.
        const streamOf = (store: string, id: string) => "channels.channel-listing-" + deriveChannelListingId(store, id);
        const linking = (rival: PgQueryable) =>
          rival.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events SELECT (jsonb_populate_record(event,jsonb_build_object('stream_version',moved.current_version,
                'event_id','evt_00000000000000000000000001','global_position',nextval('event_store_events_global_position_seq')))).*
              FROM event_store_events AS event,moved WHERE event.stream_id=$1 AND event.event_type LIKE '%.existing-managed'
              ORDER BY event.stream_version DESC LIMIT 1`,
            [streamOf("i", "i-one")],
          );
        await placed("i", "901", "card-i-one");
        await inChannels("UPDATE channel_live_export_consumer SET listings_linked_at='2020-01-01'");
        await comeDue();
        const nothing = async () => {};
        note(
          "i-overtaken",
          await against(native.channels, linking, () => probe(), nothing),
          await against(inc.channels, linking, () => ts(), nothing),
          await moved(),
        );
        await projected();
        await linkAgain("i-respected");
        await retired("i");

        // A store whose listings cannot be linked keeps no other from its turn, and has had its own.
        for (const store of ["j", "k"]) {
          await connected(store, { reads: false });
          await listing(store, store + "-one");
          await listing(store, store + "-two");
          await sent(store, "only", live(ago(5), { sku: "921" }, { sku: "922" }));
          await placed(store, "922", `card-${store}-two`);
        }
        await placed("j", "921", "card-j-one", {});
        await placed("k", "921", "card-k-one");
        await linkAgain("j-unreadable");
        await placed("j", "921", "card-j-one");
        await again("j-waits");
        const refused = ["channels", "event_store_events", "INSERT", "NEW.payload->>'listingId'='j-two'"] as const;
        await halted(refused, () => linkAgain("j-refused"));
        note("j-refused-links", await links("j"), await links("k"));
        await linkAgain("j-mended");
        await retired("j", "k");

        // Two hundred listings of a store a pass, and the others at once in the next.
        const many = Array.from({ length: 203 }, (_, n) => String(5000 + n));
        await connected("l", { reads: false });
        for (const sku of many) {
          await listing("l", "l-" + sku);
          await placed("l", sku, "card-l-" + sku);
        }
        await sent("l", "only", live(ago(5), ...many.map((sku) => ({ sku }))));
        await again("l-many");
        await projected();
        await again("l-rest");
        await projected();
        await retired("l");
        console.info("i: listings");

        // A listing whose last change nobody could confirm goes on once a later export was read: what
        // the export shows is recorded, and anything else is sent once more.
        const contextOf = (store: string) =>
          ({
            tenantId: "tnt_fixture",
            audit: { performedByUserId: "usr_fixture", forAccountId: accountOf(store) },
          }) as EventStoreContext;
        /** Channels composes what each listing should show now, and queues it. */
        const wants = async (store: string, ...ids: string[]) => {
          for (const side of sides) {
            const { listingComposition } = composed(side).channels;
            for (const listingId of ids) {
              const { kind } = await listingComposition.recordChannelListingDesiredState(
                { connectionId: store, listingId },
                contextOf(store),
              );
              expect(kind).toBe("applied");
            }
          }
          await projected();
        };
        /** A store whose listings each manage a row of its export, and what they want is queued. */
        const managing = async (store: string, ...ids: string[]) => {
          await connected(store, { reads: false });
          await publishes(store);
          for (const [n, id] of ids.entries()) {
            await listing(store, id);
            await placed(store, String(1001 + n), "card-" + id);
          }
          await sent(store, "first", live(ago(90), ...ids.map((_, n) => ({ sku: String(1001 + n) }))));
          await linkAgain(store + "-linked");
        };
        /** Nobody can tell whether TCGplayer took the pending changes of these listings, or it refused them. */
        const stopped = (store: string, at: string, ids: string[], reason = "outcome-unknown") =>
          inChannels(
            `WITH failed AS (UPDATE channel_outbound_operations SET status='failed',terminal_reason=$4,terminal_at=$3,revision=revision+1
                WHERE connection_id=$1 AND listing_id=ANY($2::text[]) AND status='pending' RETURNING operation_id,channel_listing_id)
              UPDATE channel_outbound_lanes AS lane SET blocked_operation_id=failed.operation_id,blocked_reason=$4,blocked_at=$3,
                revision=revision+1 FROM failed WHERE lane.connection_id=$1 AND lane.channel_listing_id=failed.channel_listing_id`,
            [store, ids, at, reason],
          );
        const stocked = (id: string, quantity: number) =>
          inChannels("UPDATE channels_inventory_item_facts SET total_quantity=$2 WHERE item_id='item-'||$1::text", [
            id,
            quantity,
          ]);
        /** Each listing's operations in turn, as origin:status, and whether it is stopped. */
        const lanes = (store: string) =>
          told(
            native.channels,
            `SELECT concat_ws(' ',(SELECT listing_id FROM channels_channel_listing_links AS link WHERE link.channel_listing_id=lane.channel_listing_id),
                (SELECT string_agg(concat_ws(':',operation_origin,operation_kind,source_desired_state_sequence,status),'+'
                    ORDER BY source_desired_state_sequence,enqueued_at,operation_id)
                  FROM channel_outbound_operations AS operation WHERE operation.channel_listing_id=lane.channel_listing_id),
                CASE WHEN blocked_operation_id IS NOT NULL THEN 'stopped' END) AS is
              FROM channel_outbound_lanes AS lane WHERE connection_id=$1 ORDER BY 1`,
            [store],
          );
        /** One row of an export that shows what a listing wants: three at 12.00. */
        const shown = { quantity: "3", price: "12.00" };
        await managing("m", "m-shown", "m-gone", "m-fewer", "m-cheaper", "m-waiting", "m-late");
        note("m-queued", await lanes("m"));
        const missing = ["m-gone", "m-fewer", "m-cheaper", "m-waiting", "m-late"];
        await stopped("m", ago(80), ["m-shown", ...missing]);
        await again("m-older");
        // One read within five minutes of the change can be too early to show it.
        await sent("m", "early", live(ago(79.95), { sku: "1001", ...shown }));
        await again("m-early");
        const others = [
          { sku: "1003", ...shown, quantity: "2" },
          { sku: "1004", ...shown, price: "11.99" },
          { sku: "1005", ...shown, waiting: "1" },
          { sku: "1006", ...shown, quantity: "0" },
        ];
        await sent("m", "later", live(ago(70), { sku: "1001", ...shown }, ...others));
        await again("m-later");
        note("m-later-lanes", await lanes("m"), await links("m"));
        await projected();
        // The same change is sent three times, and after that once a day. One an export shows is
        // recorded at any time.
        await stopped("m", ago(60), missing);
        await sent("m", "second", live(ago(50), ...others));
        await again("m-second");
        await stopped("m", ago(20), missing);
        await sent("m", "third", live(ago(10), ...others.slice(0, 3), { sku: "1006", ...shown }));
        await again("m-third");
        note("m-third-lanes", await lanes("m"));
        await inChannels(
          "UPDATE channel_outbound_lanes SET blocked_at=$1 WHERE connection_id='m' AND blocked_at IS NOT NULL",
          [ago(25)],
        );
        await again("m-day-later");
        note("m-day-later-lanes", await lanes("m"));
        await projected();
        await retired("m");
        console.info("m: changes nobody confirmed");

        // A listing whose creation Channels has yet to act on manages its row too, and is only sent
        // what takes it down. What came of that is recorded, and the rest still waits.
        await connected("y", { reads: false });
        await publishes("y");
        for (const [n, id] of ["y-fewer", "y-more"].entries()) {
          await listing("y", id);
          await placed("y", String(1001 + n), "card-" + id);
          await inChannels(
            `INSERT INTO event_subscription_applications
              (projection_key,event_id,stream_id,stream_version,global_position,event_type,status,started_at,updated_at)
              VALUES ('channel-marketplace-publication-facts:marketplace:v1','evt_'||$1::text,'marketplace.listing-'||$1::text,1,1,
                'marketplace.listing.created','applied',$2,$2)`,
            [id, ago(95)],
          );
        }
        await stocked("y-fewer", 1);
        await sent("y", "first", live(ago(90), { sku: "1001" }, { sku: "1002" }));
        await linkAgain("y-linked");
        await stopped("y", ago(80), ["y-fewer"]);
        await stocked("y-fewer", 3);
        await sent("y", "later", live(ago(70), { sku: "1001", quantity: "1" }, { sku: "1002" }));
        await again("y-recorded");
        note("y-lanes", await lanes("y"), await links("y"));
        await projected();
        await retired("y");
        console.info("y: listings whose creation waits");

        // A listing with a newer change goes on to that one, at once unless its last may still show.
        // One without a row of its own, and one whose row is gone, are sent again. A sold-out row
        // shows a removal.
        const ids = ["n-newer", "n-refused", "n-out", "n-gone", "n-blocked", "n-broken", "n-foreign", "n-moved"];
        await managing("n", ...ids);
        await listing("n", "n-new");
        await inChannels(
          `INSERT INTO channels_external_catalog_item_reference_facts
            (provider_key,external_key,catalog_item_id,link_state,updated_at,reference_stream_version)
            VALUES ('tcgplayer','product:1099','card-n-new','linked',$1,1)`,
          [ago(72)],
        );
        // Only a listing TCGplayer is known to show is removed from it.
        await stopped("n", ago(88), ["n-out", "n-gone"]);
        await sent("n", "published", live(ago(86), { sku: "1003", ...shown }, { sku: "1004", ...shown }));
        await again("n-published");
        await projected();
        for (const id of ["n-out", "n-gone"]) await selling(id, "withdrawn");
        await wants("n", "n-out", "n-gone", "n-new");
        await stopped("n", ago(80), ["n-refused"], "policy-rejected");
        await stopped("n", ago(80), ["n-new", ...ids]);
        await again("n-older");
        for (const id of ["n-newer", "n-refused"]) await stocked(id, 5);
        await wants("n", "n-newer", "n-refused");
        await again("n-newest");
        note("n-newest-lanes", await lanes("n"));
        const changing = (id: string, what: string, value: string) =>
          inChannels(`UPDATE channels_channel_listing_links SET ${what}=$2 WHERE listing_id=$1`, [id, value]);
        await changing("n-blocked", "publish_state", "blocked");
        await changing("n-broken", "last_desired_state_hash", "3".repeat(64));
        await inChannels("UPDATE event_store_events SET for_account_id='account-other' WHERE stream_id=$1", [
          streamOf("n", "n-foreign"),
        ]);
        await inChannels(
          "UPDATE channel_outbound_lanes SET blocked_at=$1 WHERE connection_id='n' AND channel_listing_id=$2",
          [ago(65), deriveChannelListingId("n", "n-moved")],
        );
        const empty = { sku: "1003", quantity: "0" };
        await sent("n", "second", live(ago(70), empty, { sku: "1007", ...shown }));
        await again("n-second");
        note("n-second-lanes", await lanes("n"), await links("n"));
        await inChannels(
          `UPDATE channels_channel_listing_links AS link SET last_desired_state_hash=event.payload->>'desiredStateHash'
            FROM event_store_events AS event WHERE link.listing_id='n-broken' AND event.stream_id=$1
              AND event.stream_version=link.last_desired_state_sequence`,
          [streamOf("n", "n-broken")],
        );

        // One that goes on meanwhile is left to whoever moved it.
        await sent("n", "third", live(ago(50), empty, { sku: "1008", ...shown }));
        const moving = (rival: PgQueryable) =>
          rival.query(
            "UPDATE channel_outbound_lanes SET revision=revision+1 WHERE connection_id='n' AND channel_listing_id=$1",
            [deriveChannelListingId("n", "n-moved")],
          );
        await comeDue();
        note(
          "n-moving",
          await against(native.channels, moving, () => probe(), nothing),
          await against(inc.channels, moving, () => ts(), nothing),
          await moved(),
        );
        await parity();
        // What a pass could not store is stored by the next one, and what it stored is not sent twice.
        const storing: readonly (readonly [string, string | null, Parameters<typeof halted>[0]])[] = [
          [
            "recorded",
            null,
            ["channels", "event_store_events", "INSERT", "NEW.event_type LIKE '%.publication-recorded'"],
          ],
          [
            "repaired",
            "n-gone",
            ["channels", "channel_outbound_operations", "INSERT", "NEW.operation_origin='reconciliation-repair'"],
          ],
          ["cleared", "n-new", ["channels", "channel_outbound_lanes", "UPDATE", "NEW.blocked_operation_id IS NULL"]],
        ];
        for (const [what, id, refused] of storing) {
          if (id !== null) await stopped("n", ago(60), [id]);
          await halted(refused, () => again("n-" + what));
          await again(`n-${what}-mended`);
        }
        note("n-lanes", await lanes("n"));
        await projected();
        await retired("n");

        // A seller's own wish to send a listing again, beside one TCGplayer refused.
        await managing("o", "o-unknown", "o-refused");
        await stopped("o", ago(80), ["o-refused"], "policy-rejected");
        await stopped("o", ago(80), ["o-unknown"]);
        for (const side of sides)
          for (const id of ["o-unknown", "o-refused"]) {
            const { items } = await readExpectedReconciliationListings(side.channels, {
              connectionId: "o",
              channelListingId: deriveChannelListingId("o", id),
              limit: 1,
            });
            await composed(side).channels.outboundSync.enqueueRepush({
              ...items[0]!.desired,
              repushOperationId: "repush " + id,
            });
          }
        await sent("o", "later", live(ago(70), { sku: "1099" }));
        await again("o-repushed");
        await again("o-repushed-again");
        note("o-lanes", await lanes("o"));
        await retired("o");

        // Two hundred a pass, in no order of their own.
        await publishes("l");
        const listed = many.map((sku) => "l-" + sku);
        await wants("l", ...listed);
        await stopped("l", ago(80), listed, "policy-rejected");
        for (const id of listed) await stocked(id, 1);
        await wants("l", ...listed);
        await inChannels(
          "UPDATE channel_connections SET provider_key='tcgplayer',status='active' WHERE connection_id='l'",
        );
        await comeDue();
        note("l-stopped", await probe(), await ts());
        await again("l-stopped-rest");
        await retired("l");
        console.info("n: changes that go on");

        // A manual sync that ended puts what it still holds paused back on sale, once its seller's
        // connector checks in on time.
        const checkedIn = async (store: string, hours = 0) => {
          await connected(store, { reads: false });
          await heard(store, hours);
        };
        const heard = (store: string, hours = 0) =>
          inChannels(
            `INSERT INTO channel_connector_liveness_authority
              (connection_id,authority_generation,live_pairing_id,heartbeat_revision,last_seen_at,served_poll_window_seconds,served_policy_identity,heartbeat_due_at)
              VALUES ($1,1,'pairing '||$1::text,1,$2::timestamptz,3600,$3,$2::timestamptz+interval '1 hour')`,
            [store, ago(hours), "5".repeat(64)],
          );
        const evidenceRequirements = {
          policyId: null,
          policyVersion: null,
          policyHash: "sha256:policy",
          evaluatedAt: ago(72),
          requirementHash: "sha256:requirements",
          matchedRuleIds: [],
          explanationCodes: [],
          requirements: {
            minimumPhotoCount: 0,
            requiredSlots: [],
            sellerTrustRequirements: [],
            buyerAcknowledgment: "none",
          },
        } as const;
        /** What the fee is of every unit a listing here offers. */
        const feeLock = {
          unitCount: 1,
          terms: {
            marketplaceSalesFeePercentageBps: 500,
            marketplaceSalesFeeFixedAmount: "0.00",
            marketplaceSalesFeeCapAmount: "25.00",
            shippingAllowancePercentageBps: 500,
            termsScheduleId: "cts_standard",
            termsAgreementId: null,
            termsResolvedAt: ago(72),
          },
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "9.00",
          feeQuoteFingerprint: "fee",
        };
        type ListingCommand = Parameters<MarketplaceServices["listings"]["commandHandler"]>[0]["command"];
        const commanded = async (side: Side, store: string, id: string, command: ListingCommand) => {
          const { listings } = composed(side).marketplace;
          const streamId = "marketplace.listing-" + id;
          const [{ version } = { version: 0 }] = await all(
            side.market,
            "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id=$1",
            [streamId],
          );
          const known = Number(version) > 0 ? { expectedVersion: Number(version) } : {};
          return listings.commandHandler({ streamId, ...known, command, context: contextOf(store) });
        };
        /** Listings on sale here, each with an item of its own. */
        const onSale = async (store: string, stock: number, ...ids: string[]) => {
          const account = accountOf(store);
          await inMarket(
            `INSERT INTO marketplace_supply_locations
              (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived,updated_at)
              VALUES ('location-'||$1::text,$2,'Shelf','CHI','{}',false,$3) ON CONFLICT DO NOTHING`,
            [store, account, ago(72)],
          );
          for (const id of ids) {
            await inMarket(
              `INSERT INTO marketplace_supply_items
                (item_id,account_id,catalog_catalog_item_id,product_id,selected_options,storage_location_id,total_quantity,last_stream_version,updated_at)
                VALUES ('item-'||$1::text,$2,'card','card::','[]','location-'||$3::text,$4,1,$5)`,
              [id, account, store, stock, ago(72)],
            );
            const product = { catalogItemId: "card", productId: "card::", selectedOptions: [] };
            for (const side of sides) {
              await commanded(side, store, id, {
                type: "CreateListing",
                listingId: id as never,
                accountId: account as never,
                inventoryItemId: "item-" + id,
                catalogItemId: "card" as never,
                productId: "card::" as never,
                itemLanguageCode: "en",
                itemTitle: "Card",
                itemSubtitle: null,
                selectedOptions: [],
                productSummary: null,
                productMeasureSnapshot: {
                  ...product,
                  measureVersion: "v1",
                  unitLengthInches: 3.5,
                  unitWidthInches: 2.5,
                  unitHeightInches: 0.01,
                  unitWeightOunces: 0.1,
                  physicalFlags: ["bendable"],
                  stackBehavior: "stackable-thickness",
                  source: "profile",
                  confidence: "measured",
                },
                storageLocationName: "Shelf",
                shipFromCode: "CHI",
                shipFromAddress: {
                  name: "Seller",
                  company: null,
                  line1: "1 Main St",
                  line2: null,
                  city: "Chicago",
                  state: "IL",
                  postalCode: "60601",
                  country: "US",
                  phone: null,
                  email: null,
                },
                priceAmount: "10.00",
                priceCurrencyCode: "USD",
                feeLock,
                quantityCap: 1,
                evidenceRequirements,
              });
              const { version } = await commanded(side, store, id, {
                type: "PublishListing",
                publishedAt: ago(72),
                readiness: {
                  ready: true,
                  requirementHash: evidenceRequirements.requirementHash,
                  unmetCodes: [],
                  coverage: { complete: true, unmetCodes: [], slots: [], activePhotoCount: 0, minimumPhotoCount: 0 },
                },
              });
              await side.market.query(
                `INSERT INTO marketplace_listing_pages
                  (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,listing_stream_version,
                    marketplace_sales_fee_unit_amount,seller_net_unit_amount,fee_quote_fingerprint,quantity_cap,evidence_requirements,status,updated_at)
                  VALUES ($1::text,$2,'item-'||$1::text,'card','card::','10.00','USD',$3,'1.00','9.00','fee',1,$4,'active',$5)`,
                [id, account, version, JSON.stringify(evidenceRequirements), ago(72)],
              );
            }
          }
        };
        /** A manual sync over some listings, and what it says it holds. */
        const synced = async (store: string, run: string, ids: string[], state = "applied") => {
          await inChannels(
            `INSERT INTO channel_sync_runs
              (run_id,revision,sequence,connection_id,provider_key,reservation_id,claimant_kind,claimant_id,lease_expires_at,state,
                basis_snapshot_id,basis_snapshot_generation,csv_header,member_count,member_digest,created_at,updated_at,last_stream_version)
              SELECT $1::text,4,count(*)+1,$2,'tcgplayer','reservation '||$1::text,'connector','claimant',$3::timestamptz,$4,
                'basis',1,'[]',$5,$6,$3::timestamptz,$3::timestamptz,1 FROM channel_sync_runs`,
            [run, store, ago(30), state, ids.length, "4".repeat(64)],
          );
          for (const [ordinal, id] of ids.entries())
            await inChannels(
              `INSERT INTO channel_sync_run_rows
                (run_id,operation_id,ordinal,reservation_id,attempt_id,claim_generation,channel_listing_id,listing_id,
                  desired_state_sequence,listing_revision,payload_digest,member_kind,refusal_reason)
                VALUES ($1::text,'operation '||$2::int,$2::int,'reservation '||$1::text,'attempt',1,'channel '||$3::text,$3::text,1,1,$4,'refused','price-unresolvable')`,
              [run, ordinal, id, "6".repeat(64)],
            );
          await inChannels(
            `INSERT INTO channels_manual_sync_clamp_status
              (run_id,connection_id,account_id,run_revision,state,requested_listing_count,affected_listing_count,updated_at)
              VALUES ($1,$2,$3,0,'engaged',$4,$4,$5)`,
            [run, store, accountOf(store), ids.length, ago(20)],
          );
        };
        /** One that paused them first. */
        const clamping = async (store: string, run: string, ids: string[], state?: string) => {
          await synced(store, run, ids, state);
          for (const side of sides) {
            const { kind } = await composed(side).marketplace.channelInboundClamp.engage(
              { accountId: accountOf(store), connectionId: store, runId: run, listingIds: ids },
              contextOf(store),
            );
            expect(kind).toBe("engaged");
          }
        };
        const runsOf = (store: string) =>
          told(
            native.channels,
            `SELECT concat_ws(' ',run_id,state,run_revision,requested_listing_count||'/'||affected_listing_count) AS is
              FROM channels_manual_sync_clamp_status WHERE connection_id=$1 ORDER BY run_id`,
            [store],
          );
        const clampsOf = (store: string) =>
          told(
            native.market,
            `SELECT concat_ws(' ',run_id,listing_id,state,paused_stream_version) AS is FROM marketplace_channel_inbound_clamps
              WHERE connection_id=$1 ORDER BY run_id,listing_id`,
            [store],
          );
        /** What the job did, and not what the fixture did before it. */
        const releasing = async (tag: string, store: string) => {
          await moved();
          await again(tag);
          note(tag + "-runs", await runsOf(store), await clampsOf(store));
        };
        await checkedIn("q");
        await onSale("q", 3, "q-a", "q-b", "q-shared", "q-seller", "q-unsure", "q-theirs", "q-open", "q-absent");
        await onSale("q", 0, "q-empty");
        await clamping("q", "r1", ["q-a", "q-b"]);
        await clamping("q", "r2 first", ["q-shared"]);
        await clamping("q", "r2 second", ["q-shared"]);
        await clamping("q", "r3", ["q-empty"]);
        await clamping("q", "r4", ["q-seller"]);
        for (const side of sides) await commanded(side, "q", "q-seller", { type: "PauseListing", reason: "seller" });
        // A pause nobody confirmed is the run's when its receipt says so, and another run's is not.
        await clamping("q", "r5", ["q-unsure"]);
        await clamping("q", "r6 theirs", ["q-theirs"]);
        await synced("q", "r6", ["q-theirs"]);
        await inMarket(
          `INSERT INTO marketplace_channel_inbound_clamps
            SELECT (jsonb_populate_record(clamp,'{"run_id":"r6"}')).* FROM marketplace_channel_inbound_clamps AS clamp WHERE run_id='r6 theirs'`,
        );
        await inMarket(
          "UPDATE marketplace_channel_inbound_clamps SET state='pending',paused_stream_version=NULL WHERE run_id IN ('r5','r6')",
        );
        await clamping("q", "r7", ["q-absent"]);
        await inMarket("DELETE FROM marketplace_listing_pages WHERE listing_id='q-absent'");
        await clamping("q", "r8", ["q-open"], "composed");
        await synced("q", "r9", ["q-a"]);
        for (const [store, hours] of [
          ["q-late", 2],
          ["q-halted", 0],
          ["q-unpaired", 0],
        ] as const) {
          await checkedIn(store, hours);
          await onSale(store, 3, store + "-card");
          await clamping(store, store, [store + "-card"]);
        }
        await inChannels("UPDATE channel_connections SET status='paused' WHERE connection_id='q-halted'");
        await inChannels("UPDATE channel_connector_pairings SET state='code' WHERE connection_id='q-unpaired'");
        await releasing("q-released", "q");
        note("q-others", await runsOf("q-late"), await runsOf("q-halted"), await runsOf("q-unpaired"));
        await releasing("q-again", "q");
        // One that could not go on sale stays held, and goes on sale once it has stock.
        await inMarket("UPDATE marketplace_supply_items SET total_quantity=3 WHERE item_id='item-q-empty'");
        await releasing("q-filled", "q");
        await retired("q", "q-late", "q-halted", "q-unpaired");
        // One whose quantity sold meanwhile goes on sale by a new quantity and not by the end of a sync.
        await checkedIn("q-sold");
        await onSale("q-sold", 3, "q-gone", "q-left");
        await clamping("q-sold", "r10", ["q-gone", "q-left"]);
        const sale = { type: "SellListingQuantity", orderId: "q-order", units: 1 } as const;
        for (const side of sides) await commanded(side, "q-sold", "q-gone", sale);
        await releasing("q-sold", "q-sold");
        const anew = { type: "UpdateListingQuantityCap", quantityCap: 1, addedUnitsFeeLock: feeLock } as const;
        for (const side of sides) await commanded(side, "q-sold", "q-gone", anew);
        await releasing("q-sold-anew", "q-sold");
        // One with a new quantity before the sync ends is put back at the version it has then.
        await onSale("q-sold", 3, "q-soon");
        await clamping("q-sold", "r11", ["q-soon"]);
        for (const side of sides) {
          await commanded(side, "q-sold", "q-soon", { ...sale, orderId: "q-later" });
          await commanded(side, "q-sold", "q-soon", anew);
        }
        await releasing("q-soon", "q-sold");
        // The last of several runs ends the pause of a sold-out listing, and one that is still open keeps it.
        await onSale("q-sold", 3, "q-both", "q-kept");
        await clamping("q-sold", "r12", ["q-both", "q-kept"]);
        await clamping("q-sold", "r13", ["q-both"]);
        await clamping("q-sold", "r14", ["q-kept"], "composed");
        for (const side of sides)
          for (const id of ["q-both", "q-kept"]) await commanded(side, "q-sold", id, { ...sale, orderId: id });
        await releasing("q-parted", "q-sold");
        // Pauses nobody confirmed, of a listing that sold one of its two units since and of one that sold out.
        await onSale("q-sold", 3, "q-some", "q-none");
        for (const side of sides) await commanded(side, "q-sold", "q-some", { ...anew, quantityCap: 2 });
        await clamping("q-sold", "r15", ["q-some"]);
        await clamping("q-sold", "r16", ["q-none"]);
        for (const side of sides)
          for (const id of ["q-some", "q-none"]) await commanded(side, "q-sold", id, { ...sale, orderId: id });
        await inMarket(
          "UPDATE marketplace_channel_inbound_clamps SET state='pending',paused_stream_version=NULL WHERE run_id IN ('r15','r16')",
        );
        await releasing("q-unsaid", "q-sold");
        // A withdrawn listing is let go, whether or not its pause was confirmed.
        await onSale("q-sold", 3, "q-ended", "q-ended-unsaid");
        await clamping("q-sold", "r17", ["q-ended", "q-ended-unsaid"]);
        for (const side of sides)
          for (const id of ["q-ended", "q-ended-unsaid"])
            await commanded(side, "q-sold", id, { type: "WithdrawListing" });
        await inMarket(
          "UPDATE marketplace_channel_inbound_clamps SET state='pending',paused_stream_version=NULL WHERE listing_id='q-ended-unsaid'",
        );
        await releasing("q-withdrawn", "q-sold");
        await retired("q-sold");
        console.info("q: listings a sync held");

        // What a pass could not store is stored by the next one.
        /** The last event of a listing on each side. */
        const stands = async (id: string) => {
          const last: string[] = [];
          for (const { market } of sides)
            last.push(
              await told(
                market,
                `SELECT split_part(event_type,'.',3) AS is FROM event_store_events WHERE stream_id=$1
                  ORDER BY stream_version DESC LIMIT 1`,
                ["marketplace.listing-" + id],
              ),
            );
          return last.join(" and ");
        };
        const [toldOf, notedOf] = [
          ["market", "marketplace_channel_inbound_clamps", "UPDATE", "NEW.state='released'"],
          ["channels", "channels_manual_sync_clamp_status", "UPDATE", "NEW.state='released'"],
        ] as const;
        await checkedIn("s");
        await onSale("s", 3, "s-told", "s-noted", "s-unsold", "s-paused", "s-stolen", "s-cut");
        // The incumbent puts a listing back before its run lets go of it. The native pass does both or
        // neither.
        await clamping("s", "s1", ["s-told"]);
        await comeDue();
        await halted(toldOf, async () => note("s-told", await probe(), await ts(), await stands("s-told")));
        await releasing("s-told-mended", "s");
        await clamping("s", "s2", ["s-noted"]);
        await halted(notedOf, () => releasing("s-noted", "s"));
        await releasing("s-noted-mended", "s");
        // A publication the database refuses leaves nothing of the native pass behind.
        await clamping("s", "s3", ["s-unsold"]);
        await comeDue();
        const allow = await refusing(
          native.market,
          "event_store_events",
          "INSERT",
          "NEW.event_type='marketplace.listing.published'",
        );
        note("s-unsold", await probe(), await stands("s-unsold"));
        await allow();
        await releasing("s-unsold-mended", "s");

        // A seller who pauses a listing meanwhile keeps it paused.
        const pausing = (id: string) => (rival: PgQueryable) =>
          rival.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events SELECT (jsonb_populate_record(event,jsonb_build_object('stream_version',moved.current_version,
                'event_id','evt_00000000000000000000000002','global_position',nextval('event_store_events_global_position_seq'),
                'payload',event.payload||'{"reason":"seller"}','metadata','{}'::jsonb))).*
              FROM event_store_events AS event,moved WHERE event.stream_id=$1 AND event.event_type='marketplace.listing.paused'`,
            ["marketplace.listing-" + id],
          );
        await clamping("s", "s4", ["s-paused"]);
        await comeDue();
        note(
          "s-paused",
          await against(native.market, pausing("s-paused"), () => probe(), nothing),
          await against(inc.market, pausing("s-paused"), () => ts(), nothing),
          await stands("s-paused"),
        );
        await releasing("s-paused-again", "s");

        // A pass that lost the job or its session while it waited put nothing back.
        const holding = (id: string) => (rival: PgQueryable) =>
          rival.query("SELECT FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", ["marketplace.listing-" + id]);
        await clamping("s", "s5", ["s-stolen"]);
        await comeDue();
        note(
          "s-stolen",
          await against(native.market, holding("s-stolen"), () => probe(), stealing),
          await stands("s-stolen"),
        );
        await native.control.query("DELETE FROM platform_control_leases WHERE lease_name=$1", [lease]);
        await comeDue();
        note("s-returned", await probe(), await ts(), await stands("s-stolen"));
        await parity();
        await clamping("s", "s6", ["s-cut"]);
        await comeDue();
        note("s-cut", await against(native.market, holding("s-cut"), () => probe(), cutting), await stands("s-cut"));
        await comeDue();
        note("s-mended", await probe(), await ts(), await stands("s-cut"));
        await parity();

        // Twenty runs a pass, those that waited longest first.
        for (let n = 10; n < 32; n++) await synced("s", "s" + n, ["s-told"]);
        await again("s-twenty");
        await again("s-others");
        await retired("s");
        console.info("s: refusals and races of listings a sync held");

        // A store has work for every step. The first three fail, and the last still does its own.
        await managing("t", "t-shown");
        const applies = { sku: "1001", ...shown };
        await sent("t", "kept", live(ago(75), applies, { sku: "1002" }));
        // Only native counts a first turn that failed, so this store has had one.
        await connected("t-noted");
        await sent("t-noted", "first", live(ago(75), { sku: "2001" }));
        await again("t-kept");
        await stopped("t", ago(85), ["t-shown"]);
        await listing("t", "t-new");
        await placed("t", "1002", "card-t-new");
        await sent("t", "later", live(ago(70), applies, { sku: "1002" }));
        await sent("t-noted", "only", live(ago(70), { sku: "2002" }));
        await heard("t");
        await onSale("t", 3, "t-held", "t-last");
        await clamping("t", "t1", ["t-held"]);
        const linkedLongAgo = () =>
          inChannels("UPDATE channel_live_export_consumer SET listings_linked_at='2020-01-01'");
        await linkedLongAgo();
        await moved();
        await halted(["stock", "inventory_channel_sku_links", "INSERT", "true"], () =>
          halted(["channels", "channel_inventory_snapshots", "INSERT", "true"], () =>
            halted(["channels", "event_store_events", "INSERT", "true"], () => again("t-failing")),
          ),
        );

        // The next pass does all of it. A host given its wake context names each commit.
        await clamping("t", "t2", ["t-last"]);
        await linkedLongAgo();
        await comeDue();
        await moved();
        await drainWakes();
        note("t-woke", await probe({ wakes: true }));
        const woke = await drainWakes();
        note("t-incumbent", await ts(), await moved());
        const theirs = await drainWakes();
        /** What a wake says, without where in its store the events are. */
        const said = ({ correlationId, payload, ...wake }: Record<string, unknown>): Record<string, unknown> => {
          const { firstGlobalPosition, lastGlobalPosition, ...rest } = payload as Record<string, unknown>;
          return {
            ...wake,
            named: typeof correlationId,
            at: [typeof firstGlobalPosition, typeof lastGlobalPosition],
            ...rest,
          };
        };
        const wakesOf = (wakes: Record<string, unknown>[]) =>
          wakes
            .map(said)
            .map(({ kind, ...wake }) => {
              const { sourceContextName, eventTypes = [] } = wake as {
                sourceContextName?: string;
                eventTypes?: string[];
              };
              return [sourceContextName ?? kind, eventTypes.map((type) => type.split(".").at(-1)).join("+")]
                .join(" ")
                .trim();
            })
            .join(", ");
        note("t-wakes", wakesOf(woke));
        note("t-incumbent-wakes", wakesOf(theirs));
        // Those that both send are the same ones.
        const alike = theirs.map(said).filter((wake) => !("eventCount" in wake) || wake.eventCount === 2);
        expect(alike).toHaveLength(3);
        for (const wake of alike) expect(woke.map(said)).toContainEqual(wake);
        await parity();
        await projected();
        await retired("t", "t-noted");
        console.info("t: failing steps and commit wakes");

        // Only the native pass has a time limit. A step begins nothing more once it had five seconds. It
        // leaves the rest to the next pass, in which a store that waited comes first, and keeps no other
        // step from its turn.
        const slow = async (db: PgQueryable, table: string, seconds: number, when = "true") => {
          const delay = "slow_" + table;
          await db.query(`CREATE FUNCTION ${delay}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${seconds}); RETURN NEW; END $$;
            CREATE TRIGGER slow BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${delay}()`);
          return () => db.query(`DROP FUNCTION ${delay}() CASCADE`);
        };
        await checkedIn("u");
        for (const at of [9, 8, 7, 6]) await sent("u", "export " + at, live(ago(at), { sku: "210" + at }));
        await connected("u-waits", { reads: false });
        await sent("u-waits", "only", live(ago(5), { sku: "2101" }));
        const four = ["u-a", "u-b", "u-c", "u-d"];
        await onSale("u", 3, ...four);
        await clamping("u", "u1", four);
        const slowed = [
          await slow(native.channels, "channel_inventory_snapshots", 3),
          await slow(native.market, "event_store_events", 3, "NEW.event_type='marketplace.listing.published'"),
        ];
        await comeDue();
        note("u-slow", await probe());
        for (const allow of slowed) await allow();
        note(
          "u-slow-reads",
          await checks("u"),
          await keeps("u"),
          await keeps("u-waits"),
          await runsOf("u"),
          await clampsOf("u"),
        );
        await comeDue();
        note("u-rest", await probe(), await ts());
        note(
          "u-rest-reads",
          await checks("u"),
          await keeps("u"),
          await keeps("u-waits"),
          await runsOf("u"),
          await clampsOf("u"),
        );
        // Each pass counts the listings it found held.
        await inChannels("UPDATE channels_manual_sync_clamp_status SET affected_listing_count=4 WHERE run_id='u1'");
        await evened();
        await retired("u", "u-waits");

        // It begins nothing after thirty seconds, and an export that is still being checked after 25 is checked by
        // the next pass instead, so that a pass always ends by itself.
        await connected("u-late");
        await heard("u-late");
        await sent("u-late", "only", live(ago(4), { sku: "2102" }));
        await onSale("u-late", 3, "u-held");
        await clamping("u-late", "u2", ["u-held"]);
        const delayed = [
          await slow(native.stock, "inventory_channel_sku_listing_marks", 12),
          await slow(native.channels, "channel_inventory_snapshots", 12),
          await slow(native.stock, "inventory_import_connector_shadows", 8),
          await slow(native.stock, "inventory_import_batch_job_inputs", 9),
        ];
        await comeDue();
        note("u-late", await probe());
        for (const allow of delayed) await allow();
        const late = async () => [...(await reads("u-late")), await runsOf("u-late"), await clampsOf("u-late")];
        note("u-late-reads", ...(await late()));
        await comeDue();
        note("u-later", await probe(), await ts());
        note("u-later-reads", ...(await late()));
        await evened();
        await retired("u-late");

        // A store whose export Inventory cannot check in time goes behind the others, and what its sync held still
        // goes back on sale.
        await connected("u-stuck", { reads: false });
        await connected("u-waiting", { reads: false });
        await heard("u-stuck");
        await sent("u-stuck", "only", live(ago(4), { sku: "2103" }));
        await sent("u-waiting", "only", live(ago(4), { sku: "2104" }));
        await onSale("u-stuck", 3, "u-back");
        await clamping("u-stuck", "u3", ["u-back"]);
        const answer = await slow(
          native.stock,
          "inventory_import_connector_shadows",
          16,
          "NEW.connection_id='u-stuck'",
        );
        const stand = async () => [
          await checks("u-stuck"),
          await keeps("u-stuck"),
          await checks("u-waiting"),
          await keeps("u-waiting"),
          await clampsOf("u-stuck"),
        ];
        await comeDue();
        note("u-stuck", await probe(), ...(await stand()));
        await comeDue();
        note("u-waiting", await probe(), ...(await stand()));
        await answer();
        await comeDue();
        note("u-answered", await probe(), await ts(), ...(await stand()));
        await evened();
        await retired("u-stuck", "u-waiting");
        console.info("u: a slow database");

        // Both runtimes at once. Each has a schedule of its own here, so only the claims, the lanes and
        // the streams keep them apart.
        await managing("v", "v-shown", "v-fewer");
        await stopped("v", ago(80), ["v-shown", "v-fewer"]);
        for (const [sku, id] of [
          ["1003", "v-new"],
          ["1004", "v-too"],
        ] as const) {
          await listing("v", id);
          await placed("v", sku, "card-" + id);
        }
        for (const at of [72, 71, 70])
          await sent("v", "at " + at, live(ago(at), applies, { sku: "1002" }, { sku: "1003" }, { sku: "1004" }));
        for (const store of ["v-one", "v-two"]) {
          await connected(store);
          for (const at of [6, 5]) await sent(store, "at " + at, live(ago(at), { sku: "220" + at }, { sku: "2201" }));
        }
        await moved();
        await linkedLongAgo();
        await comeDue();
        await Promise.all([probe(), ts({ ...native, control: inc.control })]);
        await comeDue();
        await ts();
        // One can leave what the other holds, and it is due again.
        for (let n = 0; n < 2; n++) {
          await linkedLongAgo();
          await comeDue();
          for (const pass of [probe, ts]) await pass();
        }
        await evened();
        note("v-together", (await moved()).split(", ").sort().join(", "));
        await projected();
        note("v-together-reads", await lanes("v"), await links("v"));
        for (const store of ["v", "v-one", "v-two"]) note("v-reads", ...(await reads(store)));
        await retired("v", "v-one", "v-two");
        console.info("v: both runtimes at once");

        // A connection that ended keeps no export, neither one it sent before nor one that a pass was
        // storing meanwhile. Its row here can still say that it is active.
        const says = (store: string, event: string, id: number) => (db: PgQueryable) =>
          db.query(
            `WITH moved AS (INSERT INTO event_store_streams (stream_id,current_version,updated_at) VALUES ($1::text,1,now())
                ON CONFLICT (stream_id) DO UPDATE SET current_version=event_store_streams.current_version+1,updated_at=now() RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,
                  occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT $2,$1::text,current_version,'tnt_fixture','channels','connection',$3,jsonb_build_object('connectionId',$4::text),
                  now(),now(),'usr_fixture',$5 FROM moved`,
            [
              "channels.connection-" + store,
              "evt_" + String(id).padStart(26, "0"),
              "channels.connection." + event,
              store,
              accountOf(store),
            ],
          );
        for (const store of ["w", "w-ended"]) await connected(store);
        for (const { channels: db } of sides) {
          await says("w", "connected", 101)(db);
          await says("w-ended", "connected", 102)(db);
          await says("w-ended", "disconnected", 103)(db);
        }
        // The first turn of the other one, as above.
        await sent("w", "first", live(ago(5), { sku: "2302" }));
        await sent("w-ended", "only", live(ago(5), { sku: "2301" }));
        await again("w-ended");
        note("w-ended-reads", ...(await reads("w-ended")));
        await sent("w", "only", live(ago(4), { sku: "2302" }));
        await comeDue();
        note(
          "w-ending",
          await against(native.channels, says("w", "disconnected", 104), () => probe(), nothing),
          await against(inc.channels, says("w", "disconnected", 104), () => ts(), nothing),
          await moved(),
        );
        await parity();
        note("w-ending-reads", ...(await reads("w")));
        await again("w-later");
        note("w-later-reads", ...(await reads("w")));
        await retired("w", "w-ended");
        console.info("w: connections that end");

        // Connections that fail in every pass keep no other from its turn. At the links, xx waits behind twenty of
        // them. That gives those their row, so at the check it comes first, and x19 waits behind the rest. The next
        // pass begins with the one that waited. One whose turn cannot be kept fails by itself too.
        const failing = Array.from({ length: 20 }, (_, n) => "x" + String(n).padStart(2, "0"));
        for (const store of [...failing, "xx"]) {
          await connected(store);
          await sent(store, "only", live(ago(5), { sku: "2401" }));
        }
        const itsTurn = async () => [...(await reads("x00")), ...(await reads("x19")), ...(await reads("xx"))];
        await halted(["stock", "inventory_channel_sku_links", "INSERT", "NEW.connection_id<>'xx'"], () =>
          halted(
            ["stock", "inventory_import_connector_shadows", "INSERT", "NEW.connection_id NOT IN ('x19','xx')"],
            async () => {
              await again("x-twenty");
              note("x-twenty-reads", ...(await itsTurn()));
              await again("x-other");
              note("x-other-reads", ...(await itsTurn()));
            },
          ),
        );
        await again("x-mended");
        note("x-mended-reads", ...(await itsTurn()));
        for (const store of ["x00", "xx"]) await sent(store, "second", live(ago(4), { sku: "2402" }));
        await halted(["channels", "channel_live_export_consumer", "UPDATE", "NEW.connection_id='x00'"], () =>
          again("x-unkept"),
        );
        note("x-unkept-reads", ...(await itsTurn()));
        await again("x-kept");
        note("x-kept-reads", ...(await itsTurn()));
        await retired(...failing, "xx");
        console.info("x: connections that always fail");

        // A large export is staged in parts, each of them kept, and Inventory hears of it once every row is there.
        // Whoever comes next goes on from there, whichever runtime that is. The incumbent stages it all at once.
        const shelf = Array.from({ length: 2_500 }, (_, n) => ({ sku: String(50_000 + n) }));
        const staged = (store: string) =>
          told(
            native.stock,
            `SELECT (SELECT count(*) FROM inventory_import_snapshot_rows AS row WHERE row.input_id=input.input_id)
                ||' of '||row_count AS is FROM inventory_import_batch_job_inputs AS input WHERE account_id=$1 ORDER BY row_count`,
            [accountOf(store)],
          );
        const large = async (store: string) => {
          await connected(store, { reads: false });
          await sent(store, "large", live(ago(5), ...shelf));
          await comeDue();
        };
        const standing = async (store: string) => [await checks(store), await staged(store), await keeps(store)];
        /** A native pass whose time is up after two parts. */
        const interrupted = async (store: string) => {
          await large(store);
          const allow = await slow(native.stock, "inventory_import_snapshot_rows", 13, "NEW.row_index % 1000 = 999");
          note(store + "-begun", await probe(), ...(await standing(store)));
          await allow();
          await comeDue();
        };
        await large("y-whole");
        await both("y-whole");
        note("y-whole-reads", ...(await standing("y-whole")));
        await interrupted("y-part");
        note("y-part", await probe(), await ts(), ...(await standing("y-part")));
        await evened();
        await interrupted("y-taken");
        note("y-taken", await ts(native), await ts(), ...(await standing("y-taken")));
        await evened();
        // The seller's first location decides how the rows are read, so they are staged for the new one.
        await interrupted("y-moved");
        await inStock(
          "INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code) VALUES ('location-y',$1,'Shelf','US')",
          [accountOf("y-moved")],
        );
        note("y-moved", await probe(), await ts(), ...(await standing("y-moved")));
        await evened();
        // A part that fails takes none of those before it with it.
        await large("y-refused");
        const allowed = await refusing(
          native.stock,
          "inventory_import_snapshot_rows",
          "INSERT",
          "NEW.row_index = 1500",
        );
        note("y-refused", await probe(), ...(await standing("y-refused")));
        await allowed();
        await comeDue();
        note("y-mended", await probe(), await ts(), ...(await standing("y-refused")));
        await evened();
        // A newer export takes its place. Inventory's cleanup of staged inputs clears away what was staged.
        await interrupted("y-newer");
        await sent("y-newer", "newer", live(ago(4), { sku: "2501" }));
        note("y-newer", await probe(), await ts(), ...(await standing("y-newer")));
        await native.stock.query(
          "DELETE FROM inventory_import_batch_job_inputs WHERE account_id=$1 AND row_count=2500",
          [accountOf("y-newer")],
        );
        await evened();
        // What it replaces is cleared away apart from it. When that fails the check is queued all the same, and a
        // later export clears it away.
        await inStock("UPDATE inventory_import_batch_jobs SET status='completed' WHERE payload->>'accountId'=$1", [
          accountOf("y-whole"),
        ]);
        await sent("y-whole", "second", live(ago(4), ...shelf));
        await comeDue();
        const cleared = await refusing(native.stock, "inventory_import_source_cleanup", "INSERT", "true");
        note("y-uncleared", await probe(), await ts(), ...(await standing("y-whole")));
        await cleared();
        await sent("y-whole", "third", live(ago(3), { sku: "2501" }));
        await again("y-cleared");
        note("y-cleared-reads", ...(await standing("y-whole")));
        // Another worker takes the job while a part is being staged, and goes on behind the last one that was kept.
        await large("y-stolen");
        const paused = await slow(native.stock, "inventory_import_snapshot_rows", 6, "NEW.row_index = 1500");
        const first = probe();
        const limit = Date.now() + 30_000;
        while ((await staged("y-stolen")) !== "1000 of 2500") {
          if (Date.now() > limit) throw new Error("the pass never kept its first part");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await native.control.query(
          "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now() WHERE lease_name=$1",
          [lease],
        );
        await native.channels.query(
          "UPDATE channel_live_export_consumer SET lease_until=$1 WHERE connection_id='y-stolen'",
          [ago(1)],
        );
        await native.control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        const second = probe();
        note("y-stolen", await first, await second, await ts(), ...(await standing("y-stolen")));
        await paused();
        await evened();
        console.info("y: large exports");

        // SKUs in stock are due before the sold-out ones, from the export that first has them in stock.
        await retired(
          ...["whole", "part", "taken", "moved", "refused", "newer", "stolen"].map((store) => "y-" + store),
        );
        await connected("z");
        await connected("z-other");
        /** How each SKU a store lists waits, how often it was tried and when exactly it is due. */
        const waiting = async (store: string) => {
          const rows = await all(
            native.stock,
            `SELECT sku_id AS sku,concat_ws(' ',sku_id,CASE WHEN ignored THEN 'ignored' WHEN state<>'matching' THEN state WHEN facts IS NOT NULL THEN 'answered' END,
                CASE WHEN next_attempt_at>now() THEN 'waits' WHEN next_attempt_at<now()-interval '50 years' THEN 'ahead' ELSE 'due' END,
                nullif(attempts,0),'revision '||revision) AS is,next_attempt_at::text AS at FROM inventory_channel_sku_links
              WHERE account_id=$1 ORDER BY length(sku_id),sku_id`,
            [accountOf(store)],
          );
          return { told: rows.map(({ is }) => String(is)).join(", "), exactly: rows.map(({ at }) => String(at)) };
        };
        const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, n) => String(from + n));
        /** An export in which one SKU has two rows, of which the second alone has a quantity. */
        const twice = (capturedAt: string, sku: string, ...listed: Listed[]) => {
          const sentOnce = live(capturedAt, ...listed, { sku, quantity: "0" }, { sku: sku + "0", quantity: "3" });
          const [none, some] = sentOnce.parsed.rows.slice(-2);
          const columns = { ...none!.referenceColumns, "Total Quantity": "3" };
          const second = {
            ...some!,
            externalKey: none!.externalKey,
            conditionText: "Another",
            referenceColumns: columns,
          };
          return { ...sentOnce, parsed: { ...sentOnce.parsed, rows: [...sentOnce.parsed.rows.slice(0, -1), second] } };
        };
        const soldOut = range(2611, 2618).map((sku) => ({ sku, quantity: "0" }));
        await sent(
          "z",
          "first",
          twice(ago(9), "2603", { sku: "2601" }, { sku: "2602", quantity: "0", waiting: "4" }, ...soldOut),
        );
        await sent("z-other", "first", live(ago(9), { sku: "2602", quantity: "0" }, { sku: "2615", quantity: "0" }));
        await again("z-first");
        note("z-first-reads", (await waiting("z")).told, (await waiting("z-other")).told);
        // One comes into stock and another sells out, which alone never makes it wait longer.
        const restocked = [{ sku: "2601", quantity: "0" }, { sku: "2602" }, ...soldOut];
        await sent("z", "restocked", twice(ago(8), "2603", ...restocked));
        await again("z-restocked");
        const before = await waiting("z");
        note("z-restocked-reads", before.told);
        await sent("z", "same", twice(ago(7), "2603", ...restocked));
        await again("z-same");
        expect(await waiting("z")).toEqual(before);
        // One that is being read, waits for its retry, was answered, is ignored or was tried too often stays where it is.
        const altered = (sku: string, set: string) =>
          inStock(`UPDATE inventory_channel_sku_links SET ${set} WHERE account_id=$1 AND sku_id=$2`, [
            accountOf("z"),
            sku,
          ]);
        await altered("2611", `claim_generation=1,attempts=1,next_attempt_at='${ago(-2)}'`);
        await altered("2612", `attempts=2,next_attempt_at='${ago(-3)}'`);
        await altered("2613", `facts='{"productId":"1","printing":"Normal"}'`);
        await altered("2614", "ignored=true");
        await altered("2615", `attempts=3,next_attempt_at='${ago(1)}'`);
        await altered("2616", `attempts=7,next_attempt_at='${ago(1)}'`);
        await altered("2617", `attempts=8,next_attempt_at='${ago(1)}'`);
        await placed("z", "2618", "card-z");
        await sent("z", "all", live(ago(6), ...range(2611, 2618).map((sku) => ({ sku }))));
        await again("z-all");
        note("z-all-reads", (await waiting("z")).told, (await waiting("z-other")).told);
        // One whose evidence changed is opened again, and is due by its stock.
        await sent(
          "z",
          "renamed",
          live(ago(5), { sku: "2617", name: "Renamed" }, { sku: "2616", name: "Renamed", quantity: "0" }),
        );
        await again("z-renamed");
        note("z-renamed-reads", (await waiting("z")).told);
        await retired("z", "z-other");
        console.info("z: SKUs in stock");

        // A SKU whose printing was asked about is matched again once its card settles it, because the
        // card was printed in one edition and the SKU is of that one. One that the seller set aside or
        // answered anything about stays, as does one that is settled already.
        await connected("once");
        const { yugiohCardPrint, pokemonCardSingle } = catalogSeedIds.blueprints;
        type Asked = Readonly<
          Partial<
            Record<"blueprint" | "listed" | "status" | "state" | "dimension" | "language" | "besides", string>
          > & {
            held?: boolean;
            ignored?: boolean;
            selection?: readonly unknown[];
          }
        >;
        const confirmed = [{ dimensionId: "channel-sku:printing", optionId: "printing:unlimited" }];
        const prints: readonly (readonly [sku: string, number: string, printing: string, over: Asked])[] = [
          ["721", "MP18-EN131", "1st Edition", {}],
          ["722", "DB2-EN227", "Unlimited", {}],
          ["723", "MP18-EN132", "Unlimited", {}],
          ["724", "CRMS-EN023", "1st Edition", {}],
          ["725", "MP18-EN133", "1st Edition", { blueprint: pokemonCardSingle }],
          ["726", "MRD-EN041", "Unlimited", { listed: "MRD-041" }],
          ["727", "MP18-EN134", "1st Edition", { status: "draft" }],
          ["728", "MP18-EN135", "1st Edition", { ignored: true }],
          ["729", "MP18-EN136", "1st Edition", { selection: [{ dimensionId: "d", optionId: "o" }] }],
          ["730", "MP18-EN137", "1st Edition", { state: "matched" }],
          ["731", "MP18-EN138", "1st Edition", { dimension: "dim_printing" }],
          ["732", "MP18-EN139", "1st Edition", { language: "ja" }],
          // Whose seller has another printing of the card already, or the same by another name.
          ["733", "MP18-EN140", "1st Edition", {}],
          ["734", "MP18-EN140", "Unlimited", { state: "matched", besides: "733" }],
          ["735", "MP18-EN141", "1st Edition", {}],
          ["736", "MP18-EN141", "First Edition", { state: "matched", besides: "735" }],
          ["737", "MP18-EN142", "1st Edition", {}],
          ["738", "MP18-EN142", "Unlimited", { held: true, dimension: "dim_form", besides: "737" }],
          ["739", "MP18-EN143", "1st Edition", {}],
          ["740", "MP18-EN143", "Unlimited", { besides: "739" }],
          ["741", "MP18-EN144", "1st Edition", {}],
          ["742", "MP18-EN144", "Unlimited", { selection: confirmed, dimension: "dim_form", besides: "741" }],
          ["743", "MP18-EN145", "1st Edition", {}],
          ["744", "MP18-EN145", "Unlimited", { selection: confirmed, besides: "743" }],
        ];
        for (const [sku, number, printing, over] of prints) {
          const {
            blueprint = yugiohCardPrint,
            listed = number,
            status = "active",
            ignored = false,
            selection = [],
            state = "needs-you",
            dimension = "channel-sku:printing",
            language = "en",
            besides,
            held = false,
          } = over;
          if (besides === undefined)
            await inStock(
              `INSERT INTO inventory_catalog_items (catalog_item_id,status,updated_at,language_code,blueprint_id,card_number)
              VALUES ($1,$2,$3,$4,$5,$6)`,
              [`card-${number}`, status, ago(50), language, blueprint, number],
            );
          const asked = state === "needs-you";
          await inStock(
            `INSERT INTO inventory_channel_sku_links
              (account_id,provider_key,sku_id,connection_id,evidence_digest,listing,state,reason,facts,catalog_item_id,dimension_id,
                question_options,product_id,seller_selection,ignored,attempts,next_attempt_at,updated_at,raw_candidate)
              VALUES ($1,'tcgplayer',$2,'once',$3,$4::jsonb,$5,$6,$7::jsonb,$8,$9,$10::jsonb,$11,$12::jsonb,$13,3,$14,$14,$15::jsonb)`,
            [
              accountOf("once"),
              sku,
              "1".repeat(64),
              JSON.stringify({ number: listed }),
              state,
              asked ? (held ? "confirm-raw-listings" : "choose-printing") : null,
              JSON.stringify({ printing, productId: sku }),
              `card-${number}`,
              asked ? dimension : null,
              JSON.stringify(asked ? ["printing:x"] : []),
              asked ? null : `card-${number}::`,
              JSON.stringify(selection),
              ignored,
              ago(50),
              held ? JSON.stringify({ productId: `card-${number}::`, selectedOptions: [] }) : null,
            ],
          );
        }
        await sent("once", "any", live(ago(5), { sku: "720" }));
        await again("once");
        note("once-reads", ...(await reads("once")));
        await sent("once", "more", live(ago(4), { sku: "720" }));
        await again("once-settled");
        note("once-settled-reads", ...(await reads("once")));
        await retired("once");
        console.info("once: cards printed in one edition");

        // A question whether a card is raw is taken back by the next export of a seller who said that all
        // their cards are. It was asked before they did, or for a graded copy they also have.
        const sellers = [
          ["raw", "all-raw"],
          ["raw-rest", "raw-except-marked"],
          ["raw-some", "some-graded"],
          ["raw-unsaid", null],
        ] as const;
        const asks = async (
          store: string,
          sku: string,
          over: Readonly<{ reason?: string; marked?: boolean; ignored?: boolean; selection?: readonly unknown[] }> = {},
        ) => {
          const { reason = "choose-form", marked = false, ignored = false, selection = [] } = over;
          await inStock(
            `INSERT INTO inventory_channel_sku_links
              (account_id,provider_key,sku_id,connection_id,evidence_digest,listing,state,reason,facts,catalog_item_id,dimension_id,
                question_options,selected_options,seller_selection,seller_marked_slab,ignored,attempts,claim_generation,next_attempt_at,updated_at)
              VALUES ($1,'tcgplayer',$2,$3,$4,'{}','needs-you',$5,$6::jsonb,'card-raw','form','["raw","graded"]',
                '[{"dimensionId":"edition","optionId":"first"}]',$7::jsonb,$8,$9,3,2,$10,$10)`,
            [
              accountOf(store),
              sku,
              store,
              "1".repeat(64),
              reason,
              JSON.stringify({ printing: "Normal", productId: sku }),
              JSON.stringify(selection),
              marked,
              ignored,
              ago(50),
            ],
          );
        };
        for (const [store, assertion] of sellers) {
          await connected(store);
          await inStock(
            `INSERT INTO inventory_channel_sku_form_assertions (account_id,provider_key,assertion,asserted_at,asserted_by,updated_at)
              VALUES ($1,'tcgplayer',$2,$3,$4,now())`,
            [accountOf(store), assertion, assertion && ago(20), assertion && "usr_seller"],
          );
          await asks(store, "752");
          await sent(store, "any", live(ago(5), { sku: "751" }));
        }
        await asks("raw", "7530");
        await asks("raw", "753", { selection: confirmed });
        await asks("raw", "754", { marked: true });
        await asks("raw", "755", { ignored: true });
        await asks("raw", "756", { reason: "choose-details" });
        await asks("raw", "757", { reason: "confirm-raw-listings" });
        await again("raw-said");
        for (const [store] of sellers) note(`${store}-skus`, await skus(store));
        await sent("raw", "more", live(ago(4), { sku: "751" }));
        await again("raw-once-more");
        note("raw-once-more-skus", await skus("raw"));

        // They say something else while the export waits for them: what is asked then is no longer answered.
        await asks("raw", "758");
        await sent("raw", "changed", live(ago(3), { sku: "751" }));
        const saying = (assertion: string) => (rival: PgQueryable) =>
          rival.query(
            "UPDATE inventory_channel_sku_form_assertions SET assertion=$2,revision=revision+1 WHERE account_id=$1",
            [accountOf("raw"), assertion],
          );
        const nothingElse = async () => {};
        await comeDue();
        note(
          "raw-changed",
          await against(native.stock, saying("raw-except-marked"), () => probe(), nothingElse),
          await against(inc.stock, saying("raw-except-marked"), () => ts(), nothingElse),
          await skus("raw"),
        );
        await parity();
        await retired(...sellers.map(([store]) => store));
        console.info("raw: questions that the seller answered for all");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      console.info("receipts", JSON.stringify(receipts, null, 1));
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  1_500_000,
);

// What the native pass listed, did and brought about, and what failed in it; what the incumbent counted or threw; what the native side stored.
const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0 | ",
  "a-not-due=not due | processed 0 | ",
  "a-incumbent-waits=processed 0",
  "b-first=ran 10 10 5 | processed 5 | ",
  "b-skus=101 matching claim 0, 102 matching claim 0, 1003 matching claim 0 | nothing | nothing",
  "b-checks=1 queued 3 rows | 5 queued 3 rows",
  "b-keeps=1:3 noted 1 read 1 | 1:3 noted 0 read 2 | 1:3 noted 0 read 4",
  "b-same=ran 0 0 0 | processed 0 | ",
  "b-second=ran 2 2 1 | processed 1 | ",
  "b-later=101 matching claim 0, 102 matching claim 1, 104 matching claim 0, 1003 matching claim 0 | 1 replaced failed 3 rows, 6 queued 3 rows | 1:3+2:3 noted 6 read 6",
  "b-two=ran 2 2 2 | processed 2 | ",
  "b-latest=101 matching claim 0, 102 matching claim 1, 104 matching claim 0, 105 matching claim 0, 1003 matching claim 0 | 1 replaced failed 3 rows, 6 replaced failed 3 rows, 8 queued 1 rows | 1:3+2:3+3:3+4:1 noted 8 read 8",
  "c-expired=ran 2 2 0 | processed 0 | ",
  "c-expired-reads=nothing | nothing | noted 9 read 9",
  "c-good=ran 3 3 1 | processed 1 | ",
  "c-good-reads=nothing | 10 queued 1 rows | 1:1 noted 12 read 12",
  "c-strange=ran 2 2 1 snapshots.c:check-refused | processed 1 | ",
  "c-strange-reads=205 matching claim 0 | 10 replaced failed 1 rows, 13 refused: Invalid TCGplayer Live stock row 2: invalid-integer. 0 rows | 1:1+2:1 noted 13 read 13",
  "c-last=ran 2 2 1 | processed 1 | ",
  "c-last-reads=205 matching claim 0 | 10 replaced failed 1 rows, 14 queued 1 rows | 1:1+2:1+3:1 noted 14 read 14",
  "d-hundred=ran 3 3 100 | processed 100 | ",
  "d-hundred-reads=3102 matching claim 0 | 114 queued 1 rows | …100:1 noted 117 read 0 and on",
  "d-rest=ran 1 1 3 | processed 3 | ",
  "d-rest-reads=3102 matching claim 0 | 114 replaced failed 1 rows, 117 queued 1 rows | …103:1 noted 117 read 117",
  "d-twenty=ran 60 60 20 | processed 20 | ",
  "d-others=ran 6 6 2 | processed 2 | ",
  "e-held=ran 2 2 0 | processed 0 | ",
  "e-held-reads=501 matching claim 0 | nothing | noted 140 read another",
  "e-lapsed=ran 2 2 1 | processed 1 | ",
  "e-lapsed-reads=501 matching claim 0 | 140 queued 1 rows | 1:1 noted 140 read 140",
  "e-lost=ran 2 1 0 snapshots.e:claim-lost | failed: live-export-snapshot-claim-lost",
  "e-lost-reads=501 matching claim 0, 502 matching claim 0 | 140 replaced failed 1 rows, 141 queued 1 rows | 1:1+2:1 noted 141 read 140 another",
  "e-taken-over=ran 1 1 0 | processed 0 | ",
  "e-taken-over-reads=501 matching claim 0, 502 matching claim 0 | 140 replaced failed 1 rows, 141 queued 1 rows | 1:1+2:1 noted 141 read 141",
  "e-stolen=lease lost",
  "e-stolen-reads=501 matching claim 0, 502 matching claim 0, 503 matching claim 0 | 140 replaced failed 1 rows, 141 queued 1 rows | 1:1+2:1+3:1 noted 142 read 141",
  "e-returned=ran 1 1 0 | processed 1",
  "e-cut=ran 2 1 0 snapshots.e:record-unavailable",
  "e-cut-reads=501 matching claim 0, 502 matching claim 0, 503 matching claim 0, 504 matching claim 0 | 140 replaced failed 1 rows, 141 replaced failed 1 rows, 142 queued 1 rows | 1:1+2:1+3:1+4:1 noted 143 read 142",
  "e-mended=ran 1 1 0 | processed 1",
  "e-mended-reads=501 matching claim 0, 502 matching claim 0, 503 matching claim 0, 504 matching claim 0 | 140 replaced failed 1 rows, 141 replaced failed 1 rows, 142 replaced failed 1 rows, 143 queued 1 rows | 1:1+2:1+3:1+4:1 noted 143 read 143",
  "f-notes=ran 6 5 2 sku-links.f:record-refused | failed: refused by the fixture | ",
  "f-notes-reads=nothing | 144 queued 1 rows | 1:1 noted 0 read 144 | 1:1 noted 145 read 145",
  "f-notes-mended=ran 1 1 0 | processed 0 | ",
  "f-notes-mended-reads=601 matching claim 0 | 144 queued 1 rows | 1:1 noted 144 read 144",
  "f-noted=ran 4 3 2 sku-links.f:record-refused | failed: refused by the fixture | ",
  "f-noted-reads=601 matching claim 0, 602 matching claim 0 | 144 replaced failed 1 rows, 146 queued 1 rows | 1:1+2:1 noted 144 read 146 | 1:1+2:1 noted 147 read 147",
  "f-noted-mended=ran 1 1 0 | processed 0 | ",
  "f-noted-mended-reads=601 matching claim 0, 602 matching claim 0 | 144 replaced failed 1 rows, 146 queued 1 rows | 1:1+2:1 noted 146 read 146",
  "f-kept=ran 4 3 1 snapshots.f:record-refused | failed: refused by the fixture | ",
  "f-kept-reads=601 matching claim 0, 602 matching claim 0, 603 matching claim 0 | 144 replaced failed 1 rows, 146 queued 1 rows | 1:1+2:1 noted 148 read 146 | 1:1+2:1+3:1 noted 149 read 149",
  "f-kept-mended=ran 1 1 1 | processed 1 | ",
  "f-kept-mended-reads=601 matching claim 0, 602 matching claim 0, 603 matching claim 0 | 144 replaced failed 1 rows, 146 replaced failed 1 rows, 148 queued 1 rows | 1:1+2:1+3:1 noted 148 read 148",
  "f-checked=ran 4 3 1 snapshots.f:record-refused | failed: refused by the fixture | ",
  "f-checked-reads=601 matching claim 0, 602 matching claim 0, 603 matching claim 0, 604 matching claim 0 | 144 replaced failed 1 rows, 146 replaced failed 1 rows, 148 queued 1 rows | 1:1+2:1+3:1+4:1 noted 150 read 148 | 1:1+2:1+3:1+4:1 noted 151 read 151",
  "f-checked-mended=ran 1 1 0 | processed 0 | ",
  "f-checked-mended-reads=601 matching claim 0, 602 matching claim 0, 603 matching claim 0, 604 matching claim 0 | 144 replaced failed 1 rows, 146 replaced failed 1 rows, 148 replaced failed 1 rows, 150 queued 1 rows | 1:1+2:1+3:1+4:1 noted 150 read 150",
  "f-read=ran 4 3 1 snapshots.f:record-refused | failed: refused by the fixture | ",
  "f-read-reads=601 matching claim 0, 602 matching claim 0, 603 matching claim 0, 604 matching claim 0, 605 matching claim 0 | 144 replaced failed 1 rows, 146 replaced failed 1 rows, 148 replaced failed 1 rows, 150 replaced failed 1 rows, 152 queued 1 rows | 1:1+2:1+3:1+4:1+5:1 noted 152 read 150 | 1:1+2:1+3:1+4:1+5:1 noted 153 read 153",
  "f-read-mended=ran 1 1 0 | processed 0 | ",
  "f-read-mended-reads=601 matching claim 0, 602 matching claim 0, 603 matching claim 0, 604 matching claim 0, 605 matching claim 0 | 144 replaced failed 1 rows, 146 replaced failed 1 rows, 148 replaced failed 1 rows, 150 replaced failed 1 rows, 152 queued 1 rows | 1:1+2:1+3:1+4:1+5:1 noted 152 read 152",
  "f-checkpoint=ran 2 1 0 snapshots.f:record-refused | failed: live-export-snapshot-checkpoint-invalid | ",
  "f-cursor=ran 1 1 0 snapshots:record-refused | failed: invalid input syntax for type json | ",
  "f-reread=ran 2 2 2 | processed 2 | ",
  "f-reread-reads=601 matching claim 0, 602 matching claim 0, 603 matching claim 0, 604 matching claim 0, 605 matching claim 0, 606 matching claim 0 | 144 replaced failed 1 rows, 146 replaced failed 1 rows, 148 replaced failed 1 rows, 150 replaced failed 1 rows, 152 replaced failed 1 rows, 154 queued 1 rows | 1:1+2:1+3:1+4:1+5:1+6:1 noted 154 read 154 | 1:1+2:1+3:1+4:1+5:1+6:1 noted 155 read 155",
  "g-foils=ran 3 3 1 | processed 1 | ",
  "g-foils-reads=700 matching claim 0, 701 matching claim 1, 702 excluded printing-not-in-catalog claim 0, 703 excluded printing-not-in-catalog claim 0, 704 matching claim 1, 705 matching claim 1, 706 excluded printing-not-in-catalog claim 0, 707 matching claim 1, 708 excluded printing-not-in-catalog claim 0, 709 excluded printing-not-in-catalog claim 0 | 156 queued 1 rows | 1:1 noted 156 read 156",
  "h-large=ran 2 2 0 | processed 0 | ",
  "h-small=ran 3 3 1 | processed 1 | ",
  "h-small-reads=804 matching claim 0, 805 matching claim 0 | 158 queued 2 rows | 1:2 noted 158 read 158",
  "h-unreadable=ran 2 0 0 sku-links.h:record-refused snapshots.h:record-refused | failed: invalid-connector-policy | ",
  "h-unreadable-reads=804 matching claim 0, 805 matching claim 0 | 158 queued 2 rows | 1:2 noted 158 read 158",
  "h-mended=ran 2 2 1 | processed 1 | ",
  "h-mended-reads=804 matching claim 0, 805 matching claim 0, 806 matching claim 0 | 158 replaced failed 2 rows, 159 queued 1 rows | 1:2+2:1 noted 159 read 159",
  "p-first=ran 2 2 1 | processed 1 | ",
  "p-second=ran 1 1 1 | processed 1 | ",
  "p-second-checks=30 replaced 0 rows, 160 replaced completed 2 rows, 161 queued 1 rows",
  "p-third=ran 1 1 1 | processed 1 | ",
  "p-third-checks=161 replaced failed 1 rows, 162 queued 1 rows",
  "i-first=ran 3 3 1 | processed 1 | ",
  "i-early=ran 0 0 0 | processed 0 | ",
  "i-linked=ran 1 1 2 | processed 2 | existing-managed i-one tcgplayer:11:product:901:9:Near Mint, publication-blocked i-one, existing-managed i-paused tcgplayer:11:product:910:9:Near Mint, publication-blocked i-paused",
  'i-links=i-one tcgplayer:11:product:901:9:Near Mint blocked ["publication-settings-missing"], i-paused tcgplayer:11:product:910:9:Near Mint blocked ["publication-settings-missing"]',
  "i-same=ran 1 1 0 | processed 0 | ",
  "i-reworded=ran 3 3 1 | processed 1 | ",
  "i-followed=ran 1 1 1 | processed 1 | existing-ended i-one tcgplayer:11:product:901:9:Near Mint, existing-managed i-one tcgplayer:11:product:901:18:Near Mint Holofoil, publication-blocked i-one",
  "i-let-go=ran 1 1 2 | processed 2 | existing-ended i-one tcgplayer:11:product:901:18:Near Mint Holofoil, publication-blocked i-one, existing-ended i-paused tcgplayer:11:product:910:9:Near Mint, publication-blocked i-paused",
  'i-let-go-links=i-one blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"], i-paused blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"]',
  "i-old=ran 1 1 1 | processed 1 | existing-managed i-old tcgplayer:11:product:912:9:Near Mint, publication-blocked i-old",
  "i-leaving=ran 1 1 0 | processed 0 | ",
  "i-handed-over=ran 1 1 2 | processed 2 | existing-ended i-old tcgplayer:11:product:912:9:Near Mint, publication-blocked i-old, existing-managed i-new tcgplayer:11:product:912:9:Near Mint, publication-blocked i-new",
  'i-handovers=912 i-old | i-new tcgplayer:11:product:912:9:Near Mint blocked ["publication-settings-missing"], i-old blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"], i-one blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"], i-paused blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"]',
  "i-wanted=ran 1 1 1 | processed 1 | existing-managed i-set tcgplayer:11:product:902:9:Near Mint, desired-state-changed i-set update",
  'i-wanted-links=i-new tcgplayer:11:product:912:9:Near Mint blocked ["publication-settings-missing"], i-old blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"], i-one blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"], i-paused blocked ["publication-settings-missing", "provider-catalog-item-reference-unlinked"], i-set tcgplayer:11:product:902:9:Near Mint pending',
  "i-overtaken=ran 1 1 0 | processed 0 | existing-managed i-one tcgplayer:11:product:901:18:Near Mint Holofoil",
  "i-respected=ran 1 1 0 | processed 0 | ",
  "j-unreadable=ran 4 3 4 listing-links.j:record-refused | failed: selectedOptions.map is not a function | existing-managed k-one tcgplayer:11:product:921:9:Near Mint, publication-blocked k-one, existing-managed k-two tcgplayer:11:product:922:9:Near Mint, publication-blocked k-two",
  "j-waits=ran 0 0 0 | processed 0 | ",
  "j-refused=ran 2 1 0 listing-links.j:record-refused | failed: Failed to append events to Postgres event store. | existing-managed j-one tcgplayer:11:product:921:9:Near Mint, publication-blocked j-one",
  'j-refused-links=j-one tcgplayer:11:product:921:9:Near Mint blocked ["publication-settings-missing"] | k-one tcgplayer:11:product:921:9:Near Mint blocked ["publication-settings-missing"], k-two tcgplayer:11:product:922:9:Near Mint blocked ["publication-settings-missing"]',
  "j-mended=ran 2 2 1 | processed 1 | existing-managed j-two tcgplayer:11:product:922:9:Near Mint, publication-blocked j-two",
  "l-many=ran 2 2 201 | processed 201 | 400 events",
  "l-rest=ran 1 1 3 | processed 3 | existing-managed l-5200 tcgplayer:12:product:5200:9:Near Mint, publication-blocked l-5200, existing-managed l-5201 tcgplayer:12:product:5201:9:Near Mint, publication-blocked l-5201, existing-managed l-5202 tcgplayer:12:product:5202:9:Near Mint, publication-blocked l-5202",
  "m-linked=ran 2 2 7 | processed 7 | existing-managed m-cheaper tcgplayer:12:product:1004:9:Near Mint, desired-state-changed m-cheaper update, existing-managed m-fewer tcgplayer:12:product:1003:9:Near Mint, desired-state-changed m-fewer update, existing-managed m-gone tcgplayer:12:product:1002:9:Near Mint, desired-state-changed m-gone update, existing-managed m-late tcgplayer:12:product:1006:9:Near Mint, desired-state-changed m-late update, existing-managed m-shown tcgplayer:12:product:1001:9:Near Mint, desired-state-changed m-shown update, existing-managed m-waiting tcgplayer:12:product:1005:9:Near Mint, desired-state-changed m-waiting update",
  "m-queued=m-cheaper desired-state:update:2:pending, m-fewer desired-state:update:2:pending, m-gone desired-state:update:2:pending, m-late desired-state:update:2:pending, m-shown desired-state:update:2:pending, m-waiting desired-state:update:2:pending",
  "m-older=ran 0 0 0 | processed 0 | ",
  "m-early=ran 1 1 1 | processed 1 | ",
  "m-later=ran 7 7 7 | processed 7 | publication-recorded m-shown",
  "m-later-lanes=m-cheaper desired-state:update:2:failed+reconciliation-repair:update:2:pending, m-fewer desired-state:update:2:failed+reconciliation-repair:update:2:pending, m-gone desired-state:update:2:failed+reconciliation-repair:update:2:pending, m-late desired-state:update:2:failed+reconciliation-repair:update:2:pending, m-shown desired-state:update:2:succeeded, m-waiting desired-state:update:2:failed+reconciliation-repair:update:2:pending | m-cheaper tcgplayer:12:product:1004:9:Near Mint pending, m-fewer tcgplayer:12:product:1003:9:Near Mint pending, m-gone tcgplayer:12:product:1002:9:Near Mint pending, m-late tcgplayer:12:product:1006:9:Near Mint pending, m-shown tcgplayer:12:product:1001:9:Near Mint pending, m-waiting tcgplayer:12:product:1005:9:Near Mint pending",
  "m-second=ran 6 6 6 | processed 6 | ",
  "m-third=ran 6 6 2 | processed 2 | publication-recorded m-late",
  "m-third-lanes=m-cheaper desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed stopped, m-fewer desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed stopped, m-gone desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed stopped, m-late desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:succeeded, m-shown desired-state:update:2:succeeded, m-waiting desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed stopped",
  "m-day-later=ran 4 4 4 | processed 4 | ",
  "m-day-later-lanes=m-cheaper desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:pending, m-fewer desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:pending, m-gone desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:pending, m-late desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:succeeded, m-shown desired-state:update:2:succeeded, m-waiting desired-state:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:failed+reconciliation-repair:update:2:pending",
  "y-linked=ran 2 2 3 | processed 3 | existing-managed y-fewer tcgplayer:12:product:1001:9:Near Mint, desired-state-changed y-fewer update, existing-managed y-more tcgplayer:12:product:1002:9:Near Mint",
  "y-recorded=ran 2 2 2 | processed 2 | publication-recorded y-fewer",
  'y-lanes=y-fewer desired-state:update:2:succeeded | y-fewer tcgplayer:12:product:1001:9:Near Mint pending, y-more tcgplayer:12:product:1002:9:Near Mint blocked ["provider-scope-not-current"]',
  "n-linked=ran 2 2 9 | processed 9 | 16 events",
  "n-published=ran 3 3 3 | processed 3 | publication-recorded n-gone, publication-recorded n-out",
  "n-older=ran 0 0 0 | processed 0 | desired-state-changed n-out delist, desired-state-changed n-gone delist, desired-state-changed n-new publish",
  "n-newest=ran 1 1 1 | processed 1 | desired-state-changed n-newer update, desired-state-changed n-refused update",
  "n-newest-lanes=n-blocked desired-state:update:2:failed stopped, n-broken desired-state:update:2:failed stopped, n-foreign desired-state:update:2:failed stopped, n-gone desired-state:update:2:succeeded+desired-state:delist:4:failed stopped, n-moved desired-state:update:2:failed stopped, n-new desired-state:publish:1:failed stopped, n-newer desired-state:update:2:failed+desired-state:update:3:pending stopped, n-out desired-state:update:2:succeeded+desired-state:delist:4:failed stopped, n-refused desired-state:update:2:failed+desired-state:update:3:pending",
  "n-second=ran 7 6 6 stopped-listings.cl_75b9e24f12b48c661561cf58fcf4bf408d54ef4556cff315e5b87a65c2ca3226:record-refused | failed: The change wanted for a stopped listing could not be read. | publication-recorded n-out",
  "n-second-lanes=n-blocked desired-state:update:2:failed stopped, n-broken desired-state:update:2:failed stopped, n-foreign desired-state:update:2:failed+reconciliation-repair:update:2:pending, n-gone desired-state:update:2:succeeded+desired-state:delist:4:failed+reconciliation-repair:delist:4:pending, n-moved desired-state:update:2:failed stopped, n-new desired-state:publish:1:failed+reconciliation-repair:publish:1:pending, n-newer desired-state:update:2:failed+desired-state:update:3:pending, n-out desired-state:update:2:succeeded+desired-state:delist:4:succeeded, n-refused desired-state:update:2:failed+desired-state:update:3:pending | n-blocked tcgplayer:12:product:1005:9:Near Mint blocked, n-broken tcgplayer:12:product:1006:9:Near Mint pending, n-foreign tcgplayer:12:product:1007:9:Near Mint pending, n-gone tcgplayer:12:product:1004:9:Near Mint pending, n-moved tcgplayer:12:product:1008:9:Near Mint pending, n-new pending, n-newer tcgplayer:12:product:1001:9:Near Mint pending, n-out tcgplayer:12:product:1003:9:Near Mint pending, n-refused tcgplayer:12:product:1002:9:Near Mint pending",
  "n-moving=ran 3 2 2 stopped-listings.cl_8c1bb6120a954c00e7d4d5a3dd3384ac77559978481013fbcebe2e52c61f3e81:lane-moved | failed: stale-fence | ",
  "n-recorded=ran 1 0 0 stopped-listings.cl_8c1bb6120a954c00e7d4d5a3dd3384ac77559978481013fbcebe2e52c61f3e81:record-refused | failed: Failed to append events in a caller-owned Postgres transaction. | ",
  "n-recorded-mended=ran 1 1 1 | processed 1 | publication-recorded n-moved",
  "n-repaired=ran 1 0 0 stopped-listings.cl_1a79f205040db2aee433668cbfbb9c8dda874e5bf19092e6640f5f2b032985fa:record-refused | failed: refused by the fixture | ",
  "n-repaired-mended=ran 1 1 1 | processed 1 | ",
  "n-cleared=ran 1 0 0 stopped-listings.cl_8b1a8d28c8f40737b24b185b177374d13a02339f03dc7fd2e97198843e7c1ade:record-refused | failed: refused by the fixture | ",
  "n-cleared-mended=ran 1 1 1 | processed 1 | ",
  "n-lanes=n-blocked desired-state:update:2:failed stopped, n-broken desired-state:update:2:failed+reconciliation-repair:update:2:pending, n-foreign desired-state:update:2:failed+reconciliation-repair:update:2:pending, n-gone desired-state:update:2:succeeded+desired-state:delist:4:failed+reconciliation-repair:delist:4:failed+reconciliation-repair:delist:4:pending, n-moved desired-state:update:2:succeeded, n-new desired-state:publish:1:failed+reconciliation-repair:publish:1:failed+reconciliation-repair:publish:1:pending, n-newer desired-state:update:2:failed+desired-state:update:3:pending, n-out desired-state:update:2:succeeded+desired-state:delist:4:succeeded, n-refused desired-state:update:2:failed+desired-state:update:3:pending",
  "o-linked=ran 2 2 3 | processed 3 | existing-managed o-refused tcgplayer:12:product:1002:9:Near Mint, desired-state-changed o-refused update, existing-managed o-unknown tcgplayer:12:product:1001:9:Near Mint, desired-state-changed o-unknown update",
  "o-repushed=ran 3 3 3 | processed 3 | ",
  "o-repushed-again=ran 0 0 0 | processed 0 | ",
  "o-lanes=o-refused desired-state:update:2:failed+repush:update:2:pending, o-unknown desired-state:update:2:failed+repush:update:2:pending",
  "l-stopped=ran 201 201 200 | processed 200",
  "l-stopped-rest=ran 3 3 3 | processed 3 | 406 events",
  "q-released=ran 11 10 9 ended-runs.r7:listing-membership-incomplete | failed: listing-membership-incomplete | 25 events",
  "q-released-runs=r1 released 4 2/2, r2 first released 4 1/1, r2 second released 4 1/1, r3 engaged 4 1/1, r4 released 4 1/1, r5 released 4 1/1, r6 released 4 1/1, r6 theirs released 4 1/1, r7 engaged 0 1/1, r8 engaged 0 1/1, r9 released 4 1/0 | r1 q-a released, r1 q-b released, r2 first q-shared released, r2 second q-shared released, r3 q-empty engaged 3, r4 q-seller recovery, r5 q-unsure released, r6 q-theirs released, r6 theirs q-theirs released, r7 q-absent engaged 3, r8 q-open engaged 3",
  "q-others=q-late engaged 0 1/1 | q-halted released 4 1/1 | q-unpaired engaged 0 1/1",
  "q-again=ran 2 1 0 ended-runs.r7:listing-membership-incomplete | failed: listing-membership-incomplete | ",
  "q-again-runs=r1 released 4 2/2, r2 first released 4 1/1, r2 second released 4 1/1, r3 engaged 4 1/1, r4 released 4 1/1, r5 released 4 1/1, r6 released 4 1/1, r6 theirs released 4 1/1, r7 engaged 0 1/1, r8 engaged 0 1/1, r9 released 4 1/0 | r1 q-a released, r1 q-b released, r2 first q-shared released, r2 second q-shared released, r3 q-empty engaged 4, r4 q-seller recovery, r5 q-unsure released, r6 q-theirs released, r6 theirs q-theirs released, r7 q-absent engaged 3, r8 q-open engaged 3",
  "q-filled=ran 2 1 1 ended-runs.r7:listing-membership-incomplete | failed: listing-membership-incomplete | registered listing-capacity-item-q-empty, committed q-empty, published q-empty",
  "q-filled-runs=r1 released 4 2/2, r2 first released 4 1/1, r2 second released 4 1/1, r3 released 4 1/1, r4 released 4 1/1, r5 released 4 1/1, r6 released 4 1/1, r6 theirs released 4 1/1, r7 engaged 0 1/1, r8 engaged 0 1/1, r9 released 4 1/0 | r1 q-a released, r1 q-b released, r2 first q-shared released, r2 second q-shared released, r3 q-empty released, r4 q-seller recovery, r5 q-unsure released, r6 q-theirs released, r6 theirs q-theirs released, r7 q-absent engaged 3, r8 q-open engaged 3",
  "q-sold=ran 1 1 1 | processed 1 | paused q-gone, registered listing-capacity-item-q-left, committed q-left, evidence-requirements-refreshed q-left, published q-left",
  "q-sold-runs=r10 released 4 2/2 | r10 q-gone released, r10 q-left released",
  "q-sold-anew=ran 0 0 0 | processed 0 | ",
  "q-sold-anew-runs=r10 released 4 2/2 | r10 q-gone released, r10 q-left released",
  "q-soon=ran 1 1 1 | processed 1 | registered listing-capacity-item-q-soon, committed q-soon, evidence-requirements-refreshed q-soon, published q-soon",
  "q-soon-runs=r10 released 4 2/2, r11 released 4 1/1 | r10 q-gone released, r10 q-left released, r11 q-soon released",
  "q-parted=ran 2 2 2 | processed 2 | paused q-both",
  "q-parted-runs=r10 released 4 2/2, r11 released 4 1/1, r12 released 4 2/2, r13 released 4 1/1, r14 engaged 0 1/1 | r10 q-gone released, r10 q-left released, r11 q-soon released, r12 q-both released, r12 q-kept released, r13 q-both released, r14 q-kept engaged 3",
  "q-unsaid=ran 2 2 2 | processed 2 | registered listing-capacity-item-q-some, committed q-some, evidence-requirements-refreshed q-some, published q-some, paused q-none",
  "q-unsaid-runs=r10 released 4 2/2, r11 released 4 1/1, r12 released 4 2/2, r13 released 4 1/1, r14 engaged 0 1/1, r15 released 4 1/1, r16 released 4 1/1 | r10 q-gone released, r10 q-left released, r11 q-soon released, r12 q-both released, r12 q-kept released, r13 q-both released, r14 q-kept engaged 3, r15 q-some released, r16 q-none released",
  "q-withdrawn=ran 1 1 1 | processed 1 | ",
  "q-withdrawn-runs=r10 released 4 2/2, r11 released 4 1/1, r12 released 4 2/2, r13 released 4 1/1, r14 engaged 0 1/1, r15 released 4 1/1, r16 released 4 1/1, r17 released 4 2/2 | r10 q-gone released, r10 q-left released, r11 q-soon released, r12 q-both released, r12 q-kept released, r13 q-both released, r14 q-kept engaged 3, r15 q-some released, r16 q-none released, r17 q-ended released, r17 q-ended-unsaid released",
  "s-told=ran 1 0 0 ended-runs.s1:record-refused | processed 0 | paused and published",
  "s-told-mended=ran 1 1 1 | processed 1 | registered listing-capacity-item-s-told, committed s-told, evidence-requirements-refreshed s-told, published s-told",
  "s-told-mended-runs=s1 released 4 1/1 | s1 s-told released",
  "s-noted=ran 1 0 0 ended-runs.s2:record-refused | failed: refused by the fixture | registered listing-capacity-item-s-noted, committed s-noted, evidence-requirements-refreshed s-noted, published s-noted",
  "s-noted-runs=s1 released 4 1/1, s2 engaged 0 1/1 | s1 s-told released, s2 s-noted released",
  "s-noted-mended=ran 1 1 1 | processed 1 | ",
  "s-noted-mended-runs=s1 released 4 1/1, s2 released 4 1/0 | s1 s-told released, s2 s-noted released",
  "s-unsold=ran 1 0 0 ended-runs.s3:record-refused | paused and paused",
  "s-unsold-mended=ran 1 1 1 | processed 1 | registered listing-capacity-item-s-unsold, committed s-unsold, evidence-requirements-refreshed s-unsold, published s-unsold",
  "s-unsold-mended-runs=s1 released 4 1/1, s2 released 4 1/0, s3 released 4 1/1 | s1 s-told released, s2 s-noted released, s3 s-unsold released",
  "s-paused=ran 1 0 0 ended-runs.s4:record-unavailable | processed 1 | paused and paused",
  "s-paused-again=ran 1 1 1 | processed 0 | ",
  "s-paused-again-runs=s1 released 4 1/1, s2 released 4 1/0, s3 released 4 1/1, s4 released 4 1/1 | s1 s-told released, s2 s-noted released, s3 s-unsold released, s4 s-paused recovery",
  "s-stolen=lease lost | paused and paused",
  "s-returned=ran 1 1 1 | processed 1 | published and published",
  "s-cut=ran 1 0 0 ended-runs.s6:record-unavailable | paused and paused",
  "s-mended=ran 1 1 1 | processed 1 | published and published",
  "s-twenty=ran 20 20 20 | processed 20 | paused s-stolen, registered listing-capacity-item-s-stolen, committed s-stolen, evidence-requirements-refreshed s-stolen, published s-stolen, paused s-cut, registered listing-capacity-item-s-cut, committed s-cut, evidence-requirements-refreshed s-cut, published s-cut",
  "s-others=ran 2 2 2 | processed 2 | ",
  "t-linked=ran 2 2 2 | processed 2 | existing-managed t-shown tcgplayer:12:product:1001:9:Near Mint, desired-state-changed t-shown update",
  "t-kept=ran 4 4 2 | processed 2 | ",
  "t-failing=ran 7 2 1 sku-links.t-noted:record-refused snapshots.t-noted:record-refused snapshots.t:record-refused listing-links.t:record-refused stopped-listings.cl_06354466ad2fe667533455495e070a1907253eeef7945d891d12c560ed10cfff:record-refused | failed: refused by the fixture | registered listing-capacity-item-t-held, committed t-held, evidence-requirements-refreshed t-held, published t-held",
  "t-woke=ran 7 7 5",
  "t-incumbent=processed 5 | existing-managed t-new tcgplayer:12:product:1002:9:Near Mint, desired-state-changed t-new update, publication-recorded t-shown, registered listing-capacity-item-t-last, committed t-last, evidence-requirements-refreshed t-last, published t-last",
  "t-wakes=durable-job.event, durable-job.event, channels existing-managed+desired-state-changed, channels publication-recorded, marketplace registered+committed, marketplace evidence-requirements-refreshed+published",
  "t-incumbent-wakes=durable-job.event, durable-job.event, marketplace evidence-requirements-refreshed, marketplace registered+committed, marketplace published",
  "u-slow=ran 4 3 2",
  "u-slow-reads=nothing | 1:1+2:1 noted 0 read | nothing | u1 engaged 4 4/4 | u1 u-a released, u1 u-b released, u1 u-c engaged 3, u1 u-d engaged 3",
  "u-rest=ran 4 4 4 | processed 6",
  "u-rest-reads=189 queued 1 rows | 1:1+2:1+3:1+4:1 noted 0 read 189 | 1:1 noted 0 read 190 | u1 released 4 4/2 | u1 u-a released, u1 u-b released, u1 u-c released, u1 u-d released",
  "u-late=ran 2 1 0 snapshots.u-late:record-unavailable",
  "u-late-reads=2102 matching claim 0 | nothing | 1:1 noted 191 read | u2 engaged 0 1/1 | u2 u-held engaged 3",
  "u-later=ran 3 3 1 | processed 2",
  "u-later-reads=2102 matching claim 0 | 191 queued 1 rows | 1:1 noted 191 read 191 | u2 released 4 1/1 | u2 u-held released",
  "u-stuck=ran 4 2 1 snapshots.u-stuck:record-unavailable | nothing | 1:1 noted 0 read | nothing | nothing | u3 u-back released",
  "u-waiting=ran 3 2 1 snapshots.u-stuck:record-unavailable | nothing | 1:1 noted 0 read | 193 queued 1 rows | 1:1 noted 0 read 193 | u3 u-back released",
  "u-answered=ran 1 1 0 | processed 3 | 192 queued 1 rows | 1:1 noted 0 read 192 | 193 queued 1 rows | 1:1 noted 0 read 193 | u3 u-back released",
  "v-linked=ran 2 2 3 | processed 3 | 46 events",
  "v-together=desired-state-changed v-new update, desired-state-changed v-too update, existing-managed v-new tcgplayer:12:product:1003:9:Near Mint, existing-managed v-too tcgplayer:12:product:1004:9:Near Mint, publication-recorded v-shown",
  "v-together-reads=v-fewer desired-state:update:2:failed+reconciliation-repair:update:2:pending, v-new desired-state:update:2:pending, v-shown desired-state:update:2:succeeded, v-too desired-state:update:2:pending | v-fewer tcgplayer:12:product:1002:9:Near Mint pending, v-new tcgplayer:12:product:1003:9:Near Mint pending, v-shown tcgplayer:12:product:1001:9:Near Mint published, v-too tcgplayer:12:product:1004:9:Near Mint pending",
  "v-reads=1001 matched claim 0, 1002 matched claim 0, 1003 matched claim 0, 1004 matched claim 0 | 194 replaced failed 2 rows, 197 queued 4 rows | 1:2+2:4+3:4+4:4 noted 0 read 197",
  "v-reads=2201 matching claim 0, 2205 matching claim 0 | 199 queued 2 rows | 1:2+2:2 noted 199 read 199",
  "v-reads=2201 matching claim 0, 2205 matching claim 0 | 201 queued 2 rows | 1:2+2:2 noted 201 read 201",
  "w-ended=ran 5 5 1 | processed 1 | connected w, connected w-ended, disconnected w-ended",
  "w-ended-reads=2301 matching claim 0 | 203 queued 1 rows | noted 203 read 203",
  "w-ending=ran 2 1 0 snapshots.w:record-refused | failed: The connection ended while its snapshot was stored. | disconnected w",
  "w-ending-reads=2302 matching claim 0 | 202 queued 1 rows | 1:1 noted 204 read 202",
  "w-later=ran 1 1 0 | processed 0 | ",
  "w-later-reads=2302 matching claim 0 | 202 replaced failed 1 rows, 204 queued 1 rows | 1:1 noted 204 read 204",
  "x-twenty=ran 60 21 1 sku-links.x00:record-refused sku-links.x01:record-refused sku-links.x02:record-refused sku-links.x03:record-refused sku-links.x04:record-refused sku-links.x05:record-refused sku-links.x06:record-refused sku-links.x07:record-refused sku-links.x08:record-refused sku-links.x09:record-refused sku-links.x10:record-refused sku-links.x11:record-refused sku-links.x12:record-refused sku-links.x13:record-refused sku-links.x14:record-refused sku-links.x15:record-refused sku-links.x16:record-refused sku-links.x17:record-refused sku-links.x18:record-refused sku-links.x19:record-refused snapshots.x00:record-refused snapshots.x01:record-refused snapshots.x02:record-refused snapshots.x03:record-refused snapshots.x04:record-refused snapshots.x05:record-refused snapshots.x06:record-refused snapshots.x07:record-refused snapshots.x08:record-refused snapshots.x09:record-refused snapshots.x10:record-refused snapshots.x11:record-refused snapshots.x12:record-refused snapshots.x13:record-refused snapshots.x14:record-refused snapshots.x15:record-refused snapshots.x16:record-refused snapshots.x17:record-refused snapshots.x18:record-refused | failed: refused by the fixture | ",
  "x-twenty-reads=nothing | nothing | 1:1 noted 0 read | nothing | nothing | noted 0 read | nothing | 225 queued 1 rows | 1:1 noted 0 read 225",
  "x-other=ran 41 3 1 sku-links.x00:record-refused sku-links.x01:record-refused sku-links.x02:record-refused sku-links.x03:record-refused sku-links.x04:record-refused sku-links.x05:record-refused sku-links.x06:record-refused sku-links.x07:record-refused sku-links.x08:record-refused sku-links.x09:record-refused sku-links.x10:record-refused sku-links.x11:record-refused sku-links.x12:record-refused sku-links.x13:record-refused sku-links.x14:record-refused sku-links.x15:record-refused sku-links.x16:record-refused sku-links.x17:record-refused sku-links.x18:record-refused snapshots.x00:record-refused snapshots.x01:record-refused snapshots.x02:record-refused snapshots.x03:record-refused snapshots.x04:record-refused snapshots.x05:record-refused snapshots.x06:record-refused snapshots.x07:record-refused snapshots.x08:record-refused snapshots.x09:record-refused snapshots.x10:record-refused snapshots.x11:record-refused snapshots.x12:record-refused snapshots.x13:record-refused snapshots.x14:record-refused snapshots.x15:record-refused snapshots.x16:record-refused snapshots.x17:record-refused snapshots.x18:record-refused | failed: refused by the fixture | ",
  "x-other-reads=nothing | nothing | 1:1 noted 0 read | nothing | 224 queued 1 rows | 1:1 noted 0 read 224 | 2401 matching claim 0 | 225 queued 1 rows | 1:1 noted 225 read 225",
  "x-mended=ran 39 39 0 | processed 0 | ",
  "x-mended-reads=2401 matching claim 0 | 205 queued 1 rows | 1:1 noted 205 read 205 | 2401 matching claim 0 | 224 queued 1 rows | 1:1 noted 224 read 224 | 2401 matching claim 0 | 225 queued 1 rows | 1:1 noted 225 read 225",
  "x-unkept=ran 4 2 1 sku-links.x00:record-refused snapshots.x00:record-refused | failed: refused by the fixture | ",
  "x-unkept-reads=2401 matching claim 0 | 205 queued 1 rows | 1:1 noted 205 read 205 | 2401 matching claim 0 | 224 queued 1 rows | 1:1 noted 224 read 224 | 2401 matching claim 0, 2402 matching claim 0 | 225 replaced failed 1 rows, 227 queued 1 rows | 1:1+2:1 noted 227 read 227",
  "x-kept=ran 2 2 1 | processed 1 | ",
  "x-kept-reads=2401 matching claim 0, 2402 matching claim 0 | 205 replaced failed 1 rows, 226 queued 1 rows | 1:1+2:1 noted 226 read 226 | 2401 matching claim 0 | 224 queued 1 rows | 1:1 noted 224 read 224 | 2401 matching claim 0, 2402 matching claim 0 | 225 replaced failed 1 rows, 227 queued 1 rows | 1:1+2:1 noted 227 read 227",
  "y-whole=ran 2 2 1 | processed 1 | ",
  "y-whole-reads=228 queued 2500 rows | 2500 of 2500 | 1:2500 noted 0 read 228",
  "y-part-begun=ran 2 2 1 snapshots.y-part:check-unfinished | nothing | 2000 of 2500 | 1:2500 noted 0 read",
  "y-part=ran 1 1 0 | processed 1 | 229 queued 2500 rows | 2500 of 2500 | 1:2500 noted 0 read 229",
  "y-taken-begun=ran 2 2 1 snapshots.y-taken:check-unfinished | nothing | 2000 of 2500 | 1:2500 noted 0 read",
  "y-taken=processed 0 | processed 1 | 230 queued 2500 rows | 2500 of 2500 | 1:2500 noted 0 read 230",
  "y-moved-begun=ran 2 2 1 snapshots.y-moved:check-unfinished | nothing | 2000 of 2500 | 1:2500 noted 0 read",
  "y-moved=ran 1 1 0 | processed 1 | 231 queued 2500 rows | 2500 of 2500 | 1:2500 noted 0 read 231",
  "y-refused=ran 2 1 0 snapshots.y-refused:record-refused | nothing | 1000 of 2500 | 1:2500 noted 0 read",
  "y-mended=ran 1 1 0 | processed 1 | 232 queued 2500 rows | 2500 of 2500 | 1:2500 noted 0 read 232",
  "y-newer-begun=ran 2 2 1 snapshots.y-newer:check-unfinished | nothing | 2000 of 2500 | 1:2500 noted 0 read",
  "y-newer=ran 1 1 1 | processed 2 | 234 queued 1 rows | 1 of 1, 2000 of 2500 | 1:2500+2:1 noted 0 read 234",
  "y-uncleared=ran 1 1 1 | processed 1 | 228 replaced completed 2500 rows, 235 queued 2500 rows | 2500 of 2500, 2500 of 2500 | 1:2500+2:2500 noted 0 read 235",
  "y-cleared=ran 1 1 1 | processed 1 | ",
  "y-cleared-reads=235 replaced failed 2500 rows, 236 queued 1 rows | 1 of 1, 2500 of 2500 | 1:2500+2:2500+3:1 noted 0 read 236",
  "y-stolen=lease lost | ran 2 2 0 | processed 1 | 237 queued 2500 rows | 2500 of 2500 | 1:2500 noted 0 read 237",
  "z-first=ran 6 6 2 | processed 2 | ",
  "z-first-reads=2601 ahead revision 1, 2602 due revision 1, 2603 ahead revision 1, 2611 due revision 1, 2612 due revision 1, 2613 due revision 1, 2614 due revision 1, 2615 due revision 1, 2616 due revision 1, 2617 due revision 1, 2618 due revision 1 | 2602 due revision 1, 2615 due revision 1",
  "z-restocked=ran 2 2 1 | processed 1 | ",
  "z-restocked-reads=2601 ahead revision 1, 2602 ahead revision 1, 2603 ahead revision 1, 2611 due revision 1, 2612 due revision 1, 2613 due revision 1, 2614 due revision 1, 2615 due revision 1, 2616 due revision 1, 2617 due revision 1, 2618 due revision 1",
  "z-same=ran 2 2 1 | processed 1 | ",
  "z-all=ran 2 2 1 | processed 1 | ",
  "z-all-reads=2601 ahead revision 1, 2602 ahead revision 1, 2603 ahead revision 1, 2611 waits 1 revision 1, 2612 waits 2 revision 1, 2613 answered due revision 1, 2614 ignored due revision 1, 2615 ahead 3 revision 1, 2616 ahead 7 revision 1, 2617 due 8 revision 1, 2618 matched due revision 1 | 2602 due revision 1, 2615 due revision 1",
  "z-renamed=ran 2 2 1 | processed 1 | ",
  "z-renamed-reads=2601 ahead revision 1, 2602 ahead revision 1, 2603 ahead revision 1, 2611 waits 1 revision 1, 2612 waits 2 revision 1, 2613 answered due revision 1, 2614 ignored due revision 1, 2615 ahead 3 revision 1, 2616 due revision 2, 2617 ahead revision 2, 2618 matched due revision 1",
  "once=ran 3 3 1 | processed 1 | ",
  "once-reads=720 matching claim 0, 721 matching claim 1, 722 matching claim 1, 723 needs-you choose-printing claim 0, 724 needs-you choose-printing claim 0, 725 needs-you choose-printing claim 0, 726 needs-you choose-printing claim 0, 727 needs-you choose-printing claim 0, 728 needs-you choose-printing claim 0, 729 needs-you choose-printing claim 0, 730 matched claim 0, 731 needs-you choose-printing claim 0, 732 needs-you choose-printing claim 0, 733 needs-you choose-printing claim 0, 734 matched claim 0, 735 matching claim 1, 736 matched claim 0, 737 needs-you choose-printing claim 0, 738 needs-you confirm-raw-listings claim 0, 739 matching claim 1, 740 needs-you choose-printing claim 0, 741 needs-you choose-printing claim 0, 742 needs-you choose-printing claim 0, 743 matching claim 1, 744 needs-you choose-printing claim 0 | 244 queued 1 rows | 1:1 noted 244 read 244",
  "once-settled=ran 2 2 1 | processed 1 | ",
  "once-settled-reads=720 matching claim 0, 721 matching claim 1, 722 matching claim 1, 723 needs-you choose-printing claim 0, 724 needs-you choose-printing claim 0, 725 needs-you choose-printing claim 0, 726 needs-you choose-printing claim 0, 727 needs-you choose-printing claim 0, 728 needs-you choose-printing claim 0, 729 needs-you choose-printing claim 0, 730 matched claim 0, 731 needs-you choose-printing claim 0, 732 needs-you choose-printing claim 0, 733 needs-you choose-printing claim 0, 734 matched claim 0, 735 matching claim 1, 736 matched claim 0, 737 needs-you choose-printing claim 0, 738 needs-you confirm-raw-listings claim 0, 739 matching claim 1, 740 needs-you choose-printing claim 0, 741 needs-you choose-printing claim 0, 742 needs-you choose-printing claim 0, 743 matching claim 1, 744 needs-you choose-printing claim 0 | 244 replaced failed 1 rows, 245 queued 1 rows | 1:1+2:1 noted 245 read 245",
  "raw-said=ran 12 12 4 | processed 4 | ",
  "raw-skus=751 matching claim 0, 752 matching claim 3, 753 matching claim 3, 754 needs-you choose-form claim 2, 755 needs-you choose-form claim 2, 756 needs-you choose-details claim 2, 757 needs-you confirm-raw-listings claim 2, 7530 matching claim 3",
  "raw-rest-skus=751 matching claim 0, 752 needs-you choose-form claim 2",
  "raw-some-skus=751 matching claim 0, 752 needs-you choose-form claim 2",
  "raw-unsaid-skus=751 matching claim 0, 752 needs-you choose-form claim 2",
  "raw-once-more=ran 2 2 1 | processed 1 | ",
  "raw-once-more-skus=751 matching claim 0, 752 matching claim 3, 753 matching claim 3, 754 needs-you choose-form claim 2, 755 needs-you choose-form claim 2, 756 needs-you choose-details claim 2, 757 needs-you confirm-raw-listings claim 2, 7530 matching claim 3",
  "raw-changed=ran 2 2 1 | processed 1 | 751 matching claim 0, 752 matching claim 3, 753 matching claim 3, 754 needs-you choose-form claim 2, 755 needs-you choose-form claim 2, 756 needs-you choose-details claim 2, 757 needs-you confirm-raw-listings claim 2, 758 needs-you choose-form claim 2, 7530 matching claim 3",
];

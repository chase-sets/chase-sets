import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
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
import { createInventoryCutoverAuthorityForPool } from "@chase-sets/inventory/server";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { buildChannelConnectionProjectionHandlers } from "../../connections/read-model/projection";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import type { ChannelOAuthTokenSet } from "../../credentials/domain/contracts";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { recordEbayLink } from "../../ebay-connection/api/listing-matches";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { startEbayStandIn, type EbayAnswer, type EbayAsked } from "../../ebay-connection/tests/ebay-stand-in";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { startEbayListingSales } from "../../ebay-orders/read-model/store";
import { createChannelListingCompositionRuntime } from "../../listing-composition/api/runtime";
import {
  createChannelCompositionProfileRegistry,
  deriveChannelListingId,
} from "../../listing-composition/domain/canonical";
import { channelListingEventCodec } from "../../listing-composition/domain/codecs";
import { buildChannelConnectionFactsProjectionHandlers } from "../../listing-composition/read-model/facts-projection";
import { buildChannelListingStateProjectionHandlers } from "../../listing-composition/read-model/state-projection";
import { channelProviderRegistry } from "../../publication-port/api/registry";
import { createTcgplayerCsvRuntime } from "../../tcgplayer-csv/api/runtime";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { tcgplayerCompositionProfiles } from "../../tcgplayer-csv/domain/profile";
import { canonicalManualClaimLeasePolicySnapshotDigest } from "../../tcgplayer-csv/domain/validation";
import { createTcgplayerClaimedReservationRunSettlementPort } from "../../tcgplayer-csv/integrations/outbound-sync-settlement";
import {
  buildChannelOutboundOperationReactionHandlers,
  createChannelListingPublicationOutcomeRecorder,
} from "../integrations/listing-composition";
import { outboundWorkWaitingSql } from "../read-model/waiting-work";
import { createOutboundSyncRuntime } from "./runtime";
import { enqueueTrackingWriteBack, reserveTrackingWriteBack } from "./tracking-writeback";

const name = "channels_outbound_pass_parity";
const job = "job:channels.outbound-operations.lane-1";
// Every claim names its worker, so both have the same one.
const worker = "outbound-parity";
const intervalMs = 1_000;
const channel = "platform_event_store_commits";
const roles = ["outbound_pass_target_writer", "outbound_pass_lease_writer", "outbound_pass_inventory_reader"] as const;
// Each side has its own of what it writes. The incumbent's lane has no schedule.
const schemas = [
  "outbound_pass_native",
  "outbound_pass_control",
  "outbound_pass_native_inventory",
  "incumbent_channels",
  "incumbent_inventory",
] as const;
type Side = Readonly<Record<"channels" | "stock", PgTransactionalPool>>;
/** A pool for each database a deployment has. Their schemas share one here, and Channels reads the stock inside a transaction. */
type Pools = Readonly<Record<"admin" | "control" | "stock", PgTransactionalPool>>;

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
  const url = process.env.CHANNELS_OUTBOUND_PASS_URL,
    marker = process.env.CHANNELS_OUTBOUND_PASS_MARKER,
    binary = process.env.CHANNELS_OUTBOUND_PASS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_OUTBOUND_PASS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_outbound_pass_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_outbound_pass_parity$/u.test(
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
    throw new Error("invalid channels outbound pass fixture");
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
          [name, "channels-outbound-pass-parity:" + marker, roles, major],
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
  const raw = [pools.admin, pools.control, pools.stock, pools.admin, pools.stock];
  const [target, control, stock, incumbentTarget, incumbentStock] = schemas.map((schema, n) =>
    schemaPool(raw[n]!, schema),
  );
  const native: Side = { channels: target!, stock: stock! };
  const inc: Side = { channels: incumbentTarget!, stock: incumbentStock! };
  for (const side of [native, inc]) {
    // Channels' and Inventory's whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, side.channels);
    await bootstrapContextDatabase(inventoryModule, side.stock);
  }
  await control!.query(platformControlPlaneSchemaSql);
  // A lock on a row needs UPDATE where nothing is written too.
  await target!.query(`GRANT SELECT ON ALL TABLES IN SCHEMA outbound_pass_native TO outbound_pass_target_writer;
        GRANT UPDATE ON platform_policy_documents,channel_connections,channels_ebay_seller_bindings,channel_connector_pairings,
          channels_ebay_sale_links,channel_outbound_lanes,channel_order_pull_operations,channel_tracking_writeback_operations,
          channel_ready_to_ship_canaries,channel_sync_runs,channel_sync_run_rows TO outbound_pass_target_writer;
        GRANT UPDATE,DELETE ON channel_outbound_operations TO outbound_pass_target_writer;
        GRANT INSERT,UPDATE ON channel_provider_rate_state,channel_connection_health,channel_connection_attention,
          channel_live_export_schedules,channel_live_export_operations,event_store_streams TO outbound_pass_target_writer;
        GRANT INSERT ON channels_channel_publication_operations,channel_outbound_reservation_settlements,
          event_store_events TO outbound_pass_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO outbound_pass_target_writer`);
  await stock!.query("GRANT SELECT ON inventory_switch_cutover_baselines TO outbound_pass_inventory_reader");
  await control!
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO outbound_pass_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO outbound_pass_lease_writer`);
  return { native, inc, control: control!, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Makes each database of the native job's, but for the leases, an exact copy of the incumbent's. */
async function mirror(raw: PgTransactionalPool) {
  await withPgTransaction(raw, async (db) => {
    // A copy needs no triggers, and no order among tables that refer to each other.
    await db.query("SET LOCAL session_replication_role = replica");
    for (const [from, to] of [
      ["incumbent_channels", "outbound_pass_native"],
      ["incumbent_inventory", "outbound_pass_native_inventory"],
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

function services({ channels: target, stock }: Side, host: Host = {}) {
  const { id, secret, ruName } = application;
  const environment = host.environment ?? "sandbox";
  return channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: async () => {
      throw new Error("unexpected sale");
    },
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration(environment, id, secret, ruName, true),
    channelCredentialKeyring: host.keyring === false ? null : keyring,
    readInventoryCutoverHold: createInventoryCutoverAuthorityForPool(stock, target).readOutboundHold,
  });
}

/** One run of the incumbent's lane, by its own count or what it threw. */
async function incumbent(side: Side, host: Host = {}) {
  const [runner, ...others] = channels.workerJobFactories.createChannelsOutboundRunners({
    services: { channels: services(side, host) },
    config: { workerId: worker },
  });
  expect(others).toEqual([]);
  expect(runner).toMatchObject({ kind: "job", name: job });
  try {
    const { processed } = await runner!.runOnce({} as never);
    return "processed " + processed;
  } catch (error) {
    return "failed: " + (error instanceof Error ? error.message : "without a reason");
  }
}

const second = 1_000;
const minute = 60 * second;
const day = 1440 * minute;
const usd = (value: string) => ({ value, currency: "USD" });

/** A listing as eBay has it. */
type Offer = Readonly<{
  sku: string;
  listing: string;
  status: string;
  shown: string;
  held: boolean;
  marketplace: string;
  format: string;
  /** Null for one whose quantity eBay leaves out. */
  available: number | null;
  sold: number | null;
  price: Readonly<{ value: string; currency: string }>;
}>;
type Changed = Readonly<{ offerId: string; availableQuantity?: number; price?: Offer["price"] }>;
const changes = (body: string) =>
  (JSON.parse(body) as { requests: { sku?: string; offers: Changed[] }[] }).requests[0]!.offers[0]!;

/** eBay as this lane knows it: offers that are read, changed and ended, and remember it. */
async function startEbay() {
  let offers = new Map<string, Offer>();
  /** What eBay says to a request that it does not do, by what the request is called. */
  let refusals = new Map<string, readonly EbayAnswer[]>();
  /** How many of an offer's changes find one unit just sold. */
  let sells = new Map<string, number>();
  const missing = { status: 404, gives: { errors: [{ errorId: 25713, message: "This Offer is not available." }] } };
  const ebay = await startEbayStandIn(({ method, url, body }) => {
    const inventory = "/sell/inventory/v1/";
    if (!url.pathname.startsWith(inventory)) return undefined;
    const asked = url.pathname.slice(inventory.length);
    const refused = (key: string) => {
      const [first, ...others] = refusals.get(key) ?? [];
      // The last one stays.
      if (others.length) refusals = new Map(refusals).set(key, others);
      return first;
    };
    if (method === "POST" && asked === "bulk_update_price_quantity") {
      const { offerId, availableQuantity, price } = changes(body);
      const refusal = refused("change " + offerId);
      if (refusal) return ["change " + offerId, refusal];
      const offer = offers.get(offerId)!;
      const left = sells.get(offerId) ?? 0;
      if (left > 0) sells = new Map(sells).set(offerId, left - 1);
      offers = new Map(offers).set(offerId, {
        ...offer,
        ...(availableQuantity === undefined ? {} : { available: availableQuantity }),
        ...(price ? { price } : {}),
        ...(left > 0 && offer.sold !== null ? { sold: offer.sold + 1 } : {}),
      });
      return ["change " + offerId, { gives: { responses: [{ offerId, statusCode: 200, errors: [], warnings: [] }] } }];
    }
    const [, id = "", ends] = /^offer\/([^/]+)(\/withdraw)?$/u.exec(asked) ?? [];
    if (!id) return undefined;
    const offerId = decodeURIComponent(id);
    const key = (ends ? "end " : "read ") + offerId;
    const offer = offers.get(offerId);
    const refusal = refused(key) ?? (offer ? undefined : missing);
    if (refusal || !offer) return [key, refusal ?? missing];
    if (ends) {
      offers = new Map(offers).set(offerId, { ...offer, status: "UNPUBLISHED", shown: "ENDED" });
      return [key, { gives: { listingId: offer.listing } }];
    }
    return [
      key,
      {
        gives: {
          offerId,
          sku: offer.sku,
          marketplaceId: offer.marketplace,
          format: offer.format,
          ...(offer.available === null ? {} : { availableQuantity: offer.available }),
          pricingSummary: { price: offer.price },
          status: offer.status,
          listing: {
            listingId: offer.listing,
            listingStatus: offer.shown,
            listingOnHold: offer.held,
            ...(offer.sold === null ? {} : { soldQuantity: offer.sold }),
          },
        },
      },
    ];
  });
  return {
    ...ebay,
    has: (offerId: string, offer: Offer) => {
      offers = new Map(offers).set(offerId, offer);
    },
    refuses: (key: string, ...answers: readonly EbayAnswer[]) => {
      refusals = new Map(refusals).set(key, answers);
    },
    sellsWhile: (offerId: string, times: number) => {
      sells = new Map(sells).set(offerId, times);
    },
    /** Everything as it is, to begin another pass with. */
    kept: () => ({ offers, refusals, sells }),
    again: (kept: { offers: typeof offers; refusals: typeof refusals; sells: typeof sells }) => {
      ({ offers, refusals, sells } = kept);
    },
    empty: () => {
      [offers, refusals, sells] = [new Map(), new Map(), new Map()];
    },
  };
}
type Ebay = Awaited<ReturnType<typeof startEbay>>;

/** Whose offer a request is about. */
const offerOf = ({ about, body }: EbayAsked) =>
  /\/offer\/([^/]+)/u.exec(about)?.[1] ?? (body ? changes(body).offerId : "");
/** Each offer's requests in the order they came, as several go at once. */
const arranged = (asked: readonly EbayAsked[]) =>
  asked
    .map((request, n) => [offerOf(request), n, request] as const)
    .sort(([a, m], [b, n]) => (a === b ? m - n : a < b ? -1 : 1))
    .map(([, , request]) => request);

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

/** When each pass of one side began and ended. */
type Pass = readonly [start: number, end: number];
/** How far from a pass a time lies that it writes or asks with, however long after it began. */
const distances = [...[0, 1.5, 3, 30, 60, 120, 240, 480, 600, 21_600].map((seconds) => seconds * second)];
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
  // How often it was written. The incumbent counts a claim that wholly succeeded once, and the native lane each of its attempts.
  channel_provider_rate_state: ["revision"],
};
/** Everything a side has in Channels, with what each runtime makes for itself named by what it is. */
async function kept(side: Side) {
  const named = new Map<string, string>();
  for (const { id, name } of await all(
    side.channels,
    "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
  ))
    named.set(String(id), String(name));
  const plain = (text: string) =>
    text
      .replace(/\bevt_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
      .replace(/\bcoa_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu, "an attempt");
  const tables = await all(
    side.channels,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const each = tables.map(({ name }) => {
    const left = (decided[String(name)] ?? []).map((column) => "'" + column + "'").join();
    return `SELECT '${String(name)}' AS name,(to_jsonb(t)-ARRAY[${left}]::text[])::text AS row FROM "${String(name)}" t`;
  });
  const found = (await all(side.channels, each.join(" UNION ALL "))).map(({ name, row }) =>
    [String(name), plain(String(row))].join(" "),
  );
  // By what they say, and only then by when.
  const rows = found.map((row) => [parted(row), row] as const);
  rows.sort(([a], [b]) =>
    a.plain === b.plain ? (String(a.times) < String(b.times) ? -1 : 1) : a.plain < b.plain ? -1 : 1,
  );
  return rows.map(([, row]) => row);
}

type Probe = (host?: Host) => Promise<string>;

const refusal = /^(\[channels\] eBay(?: refused|'s answer to) [^{]+) (\{.*\})$/u;
/** What a runtime logged of eBay's refusals, in any order. Only the native lane says that no answer came at all. */
const refusals = (lines: readonly string[]) =>
  lines
    .map((line) => {
      const [, words, said] = refusal.exec(line) ?? [];
      if (!words) throw new Error("logged something else");
      return [words, JSON.parse(said!)] as [string, Record<string, unknown>];
    })
    .filter(([, said]) => said.refused || said.status)
    .sort(([, a], [, b]) => String(a.operationId).localeCompare(String(b.operationId)));

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  ebay: Ebay,
  work: (probe: Probe, kill: () => void, logged: () => string[]) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-outbound-pass-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, inventory] = roles.map((role, i) => {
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
      const lines: string[] = [];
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
        let complaints = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        proc.stderr.setEncoding("utf8");
        proc.stderr.on("data", (chunk: string) => {
          complaints += chunk;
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
            marker: config.marker,
            interval: intervalMs,
            owner: worker,
            base: ebay.base,
            ...(host.application === false ? {} : { client, secret, ruName }),
            ...(host.keyring === false ? {} : { keyring: sealing }),
            ...(host.wakes ? { wakes: true } : {}),
          }),
        );
        if (!(await done)) throw new Error("channels outbound pass runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        // Counts and fixed codes only: nothing of a seller's or a buyer's.
        const said = complaints.split("\n").filter(Boolean);
        lines.push(...said);
        if (
          said.some((line) => !refusal.test(line)) ||
          typeof receipt !== "string" ||
          !/^(?:[a-z ]+|ran \d+ \d+ \d+)$/u.test(receipt)
        )
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(
        probe,
        () => running?.kill("SIGKILL"),
        () => lines.splice(0),
      );
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs `work` while every commit's wake is heard. */
async function listening(pool: PgTransactionalPool, work: (drain: () => Promise<unknown[]>) => Promise<void>) {
  const listener = (await pool.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
    on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
  };
  try {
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
      await pool.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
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
    await work(drainWakes);
  } finally {
    listener.release();
  }
}

/** Whoever connected the sellers before either lane ran. */
const context = (account: string) =>
  ({
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: account },
  }) as unknown as EventStoreContext;
const digest = (sku: string) => createHash("sha256").update(sku).digest("hex");
/** No token. */
const secrets = /access-for-/u;

const config = configuration();
it.skipIf(!config)(
  "keeps a seller's eBay listings as wanted natively with the incumbent's requests, claims, outcomes, holds and recovery",
  async () => {
    if (!config) throw new Error("missing channels outbound pass fixture");
    const pools = createMultiContextTestPools({
      admin: config.url.href,
      control: config.url.href,
      stock: config.url.href,
    });
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { native, inc, control, passwords } = await setup(pools, config.marker, config.major);
      const sides = [native, inc] as const;
      const passes = new Map<Side, readonly Pass[]>(sides.map((side) => [side, []]));
      const timed = async <T>(side: Side, work: () => Promise<T>) => {
        const start = Date.now();
        try {
          return await work();
        } finally {
          passes.set(side, [...passes.get(side)!, [start, Date.now()]]);
        }
      };
      const began = Date.now();
      /** A time of the fixture's own, the same on both sides. */
      const ago = (minutes: number) => new Date(began - minutes * minute);
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side.channels.query(sql, values);
      };
      /** What was arranged for the incumbent is so for the native lane too. */
      const copy = async () => {
        await mirror(pools.admin);
        passes.set(native, passes.get(inc)!);
      };
      const told = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
        (await all(db, sql, values)).map((row) => String(row.is));

      // What a case arranges is gone before the next. What the schema itself put there stays.
      const [emptied] = await all(
        inc.channels,
        `SELECT string_agg(quote_ident(relname),',') AS tables FROM pg_class WHERE relnamespace=current_schema()::regnamespace
          AND relkind='r' AND (xpath('/row/n/text()',query_to_xml(format('SELECT count(*) AS n FROM %I',relname),false,true,'')))[1]::text='0'`,
      );
      const empty = async () => {
        await inc.channels.query("TRUNCATE " + String(emptied!.tables) + " RESTART IDENTITY");
        await inc.stock.query("DELETE FROM inventory_switch_cutover_baselines");
        ebay.empty();
        ebay.says({});
        followed = "0";
        sellers.clear();
        listings.clear();
      };

      /** Each seller's Connection. */
      const sellers = new Map<string, string>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      /** The rows of a Connection follow what is recorded of it. */
      const recorded = async (connectionId: string) => {
        const { channels: db } = inc;
        const kept = [buildChannelConnectionProjectionHandlers(db), buildChannelConnectionFactsProjectionHandlers(db)];
        const events = await createPostgresEventStore({ pool: db }).readStream({
          streamId: "channels.connection-" + connectionId,
        });
        for (const event of events)
          for (const handlers of kept) await handlers[event.eventType]?.(toTransportEvent(event));
      };
      /** The seller signs in at eBay and sells from one place of theirs. */
      const connected = async (seller: string, host: Host = {}) => {
        const account = "acc_" + seller;
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const ebayConnection = services(inc, host).ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(account, true);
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
        await recorded(connectionId);
      };
      /** Gives a seller an access token that is theirs for so many seconds yet. */
      const supply = async (seller: string, accessToken: string, seconds: number) => {
        const [held] = await all(
          inc.channels,
          "SELECT token_generation::int AS generation FROM channels_connection_credentials WHERE connection_id=$1",
          [targetOf(seller).connectionId],
        );
        const generation = Number(held!.generation);
        const { withCurrentCredential } = services(inc).ebayConnection!;
        await withCurrentCredential(targetOf(seller), generation, async (db, envelope, before) => {
          const now = Date.now();
          const tokens: ChannelOAuthTokenSet = {
            ...before,
            accessToken,
            issuedAt: new Date(now - 7_200_000).toISOString(),
            accessExpiresAt: new Date(now + seconds * second).toISOString(),
          };
          await createChannelCredentialRuntime(keyring).supersede(db, envelope, tokens, new Date(now).toISOString());
        });
      };

      let followed = "0";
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
          // Changes are claimed in the order they were queued, so no two are queued at once.
          for (const now = Date.now(); Date.now() === now; ) await new Promise((resolve) => setImmediate(resolve));
          followed = String(at);
        }
      };
      /** Each listing by the name of its item. */
      const listings = new Map<string, Readonly<{ seller: string; listingId: string; number: string }>>();
      const listingsOf = (names: readonly string[]) => names.map((name) => listings.get(name)!.listingId);
      const offerFor = (name: string) => "offer-" + listings.get(name)!.number;
      const nameOf = (offer: string) => [...listings.keys()].find((name) => offerFor(name) === offer) ?? offer;
      /** What eBay should show of these listings is decided again, and is to be sent. */
      const wants = async (names: readonly string[], host: Host = {}) => {
        const { listingComposition } = services(inc, host);
        for (const name of names) {
          const { seller, listingId } = listings.get(name)!;
          const { accountId, connectionId } = targetOf(seller);
          const input = { connectionId, listingId };
          const { kind } = await listingComposition.recordChannelListingDesiredState(input, context(accountId));
          expect(kind, name).toBe("applied");
        }
        await follow(host);
      };
      const usual: Offer = {
        sku: "test",
        listing: "",
        status: "PUBLISHED",
        shown: "ACTIVE",
        held: false,
        marketplace: "EBAY_US",
        format: "FIXED_PRICE",
        available: 10,
        sold: 0,
        price: usd("15.00"),
      };
      /** How eBay has a listing now, where it is not ten at 15.00 of which none sold. */
      const shows = (name: string, given: Partial<Offer> = {}) =>
        ebay.has(offerFor(name), { ...usual, listing: listings.get(name)!.number, ...given });
      type Sells = Partial<Offer> & Readonly<{ total?: number; cap?: number; asks?: string; before?: number }>;
      /**
       * A seller's listings whose price and quantity at eBay are kept as they are here, and what eBay has of each. Here
       * there are ten at 15.00 unless it says otherwise.
       */
      const managing = async (seller: string, given: Readonly<Record<string, Sells>>, host: Host = {}) => {
        if (!sellers.has(seller)) await connected(seller, host);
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
          expectedVersion: "any",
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
              category_allowlist,excluded_listing_ids,updated_at,last_stream_version) VALUES ($1,'','','','null','[]',$2,1)
            ON CONFLICT DO NOTHING`,
          [connectionId, ago(200)],
        );
        for (const [name, { total = 10, cap = 10, asks = "15.00", before = 0, ...offer }] of Object.entries(given)) {
          const number = String(3001 + listings.size);
          const listingId = "listing " + connectionId + " " + number;
          listings.set(name, { seller, listingId, number });
          shows(name, offer);
          await db.query(
            `INSERT INTO channels_inventory_item_facts
              (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
              VALUES ($1,$2,'catalog-1','storage-1',$3,$4,1)`,
            [name, accountId, total, ago(200)],
          );
          await db.query(
            `INSERT INTO channels_listing_publication_facts
              (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
                selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
              VALUES ($1,$2,$3,'catalog-1',$4,'USD',$5,'[]','','active',$6,$7,1)`,
            [listingId, accountId, name, asks, cap, "Card " + name, ago(200)],
          );
          const variation = digest("test");
          const sales = {
            accountId,
            connectionId,
            externalListingId: number,
            variation,
            listingId,
            inventoryItemId: name,
            countedFrom: ago(120),
            salesFrom: ago(60),
            soldBefore: before,
          };
          await withPgTransaction(db, (tx) => startEbayListingSales(tx, sales, ago(0).toISOString()));
          const link = {
            connectionId,
            bindingId,
            channelListingId: deriveChannelListingId(connectionId, listingId),
            listingId,
            inventoryItemId: name,
            externalListingId: number,
            externalOfferId: offerFor(name),
            variation,
          };
          await withPgTransaction(db, (tx) => recordEbayLink(eventStore, tx, context(accountId), link, false));
        }
        await follow(host);
        await wants(Object.keys(given), host);
      };
      const listed = (change: string, ...names: string[]) =>
        inc.channels.query(
          "UPDATE channels_listing_publication_facts SET " + change + " WHERE listing_id=ANY($1::text[])",
          [listingsOf(names)],
        );
      /** Each listing's item has its name. */
      const stocked = (change: string, ...names: string[]) =>
        onBoth("UPDATE channels_inventory_item_facts SET " + change + " WHERE item_id=ANY($1::text[])", [names]);
      const operations = (change: string, ...names: string[]) =>
        inc.channels.query(
          "UPDATE channel_outbound_operations SET " + change + " WHERE status='pending' AND listing_id=ANY($1::text[])",
          [listingsOf(names)],
        );
      const ruled = (key: string, value: unknown) =>
        inc.channels.query(
          `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
            VALUES ($1,$1,'channels','fixture','active',$2::text::jsonb,$3,$3,$3)
            ON CONFLICT (document_id) DO UPDATE SET value=EXCLUDED.value`,
          [key, JSON.stringify(value), ago(60)],
        );
      const budgeted = (sandbox: Readonly<Record<string, unknown>>) =>
        ruled("channels.outbound-operation-budget", { incidentMultiplier: 1, providers: { "ebay:sandbox": sandbox } });
      /** What waits for later is due, and nothing is known of eBay's limit any more. */
      const later = async () => {
        const at = new Date(Date.now() - second);
        await onBoth("UPDATE channel_outbound_operations SET next_attempt_at=$1 WHERE status='pending'", [at]);
        await onBoth(
          "UPDATE channel_provider_rate_state SET throttled_until=NULL,window_started_at=$1,request_count=0",
          [at],
        );
      };

      /** Requests in short. */
      const sought = (asked: readonly EbayAsked[]) =>
        arranged(asked)
          .map((request) => {
            const name = nameOf(offerOf(request));
            if (!request.body) return (request.about.startsWith("GET") ? "read " : "end ") + name;
            const { availableQuantity: units, price } = changes(request.body);
            return ["change " + name, units === undefined ? "" : "to " + units, price ? "at " + price.value : ""]
              .filter(Boolean)
              .join(" ");
          })
          .join(", ");
      /** How each listing's change stands, and what is known of a provider's limit. */
      const stands = async (side: Side) => {
        const changes = await told(
          side.channels,
          `SELECT concat_ws(' ',coalesce(fact.inventory_item_id,operation.listing_id),
              CASE WHEN operation_kind<>'update' THEN operation_kind END,CASE WHEN operation_origin<>'desired-state' THEN operation_origin END,
              operation.status,'after '||attempt_count,coalesce(terminal_reason,last_rejection_code),
              CASE WHEN link_write_state='link-write-refused' THEN 'unlinked' END,
              CASE WHEN operation.status='pending' AND next_attempt_at>now() THEN 'in '||ceil(extract(epoch FROM next_attempt_at-now())/30)*30||'s' END,
              CASE WHEN lane.blocked_operation_id IS NOT NULL THEN 'stopped' END) AS is
            FROM channel_outbound_operations AS operation LEFT JOIN channels_listing_publication_facts AS fact USING (listing_id)
            LEFT JOIN channel_outbound_lanes AS lane USING (connection_id,channel_listing_id)
            ORDER BY fact.inventory_item_id COLLATE "C",enqueued_at,operation_id`,
        );
        const limits = await told(
          side.channels,
          `SELECT concat_ws(' ',provider_key,environment,request_count||' asked',consecutive_successes||' well',
              CASE WHEN adaptive_divisor>1 THEN '1/'||adaptive_divisor END,CASE WHEN throttled_until>now() THEN 'waits' END) AS is
            FROM channel_provider_rate_state ORDER BY 1`,
        );
        return [changes.join(", "), limits.join(", ")];
      };
      const position = async (db: PgQueryable) =>
        (await told(db, "SELECT coalesce(max(global_position),0)::text AS is FROM event_store_events"))[0]!;
      /** The kinds of facts recorded since. */
      const happened = async (side: Side, from: string) => {
        const kinds = await told(
          side.channels,
          `SELECT count(*)||' '||regexp_replace(event_type,'^channels\\.','') AS is FROM event_store_events
            WHERE global_position>$1::bigint GROUP BY event_type ORDER BY event_type`,
          [from],
        );
        return kinds.join(", ");
      };
      const schedule = async () =>
        (
          await told(
            control,
            `SELECT CASE WHEN next_run_at-last_started_at=interval_ms*interval '1 millisecond' THEN 'interval' ELSE 'other' END||
                CASE WHEN last_completed_at>=last_started_at THEN ' completed' ELSE ' unfinished' END AS is
              FROM platform_scheduled_runners WHERE runner_name=$1`,
            [job],
          )
        ).join();
      const comeDue = () =>
        control.query(
          `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
            WHERE runner_name=$1 AND next_run_at>now()`,
          [job],
        );
      const said: string[] = [];
      const reasons = new Set<string>();
      /** Passes that had nothing to do although the worker is told to run one. */
      const idle: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        said.push(tag + "=" + receipt.filter(Boolean).join(" | "));
        console.info(said.at(-1));
      };

      const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
      const warnings = () => warned.mock.calls.splice(0).map((words) => words.join(" "));
      await withProbe(config, passwords, ebay, async (probe, kill, logged) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        // The order of a request's headers says nothing.
        const texts = (asked: readonly EbayAsked[]) =>
          arranged(asked).map(({ about, headers, body }) =>
            [about, JSON.stringify(Object.entries(headers).sort()), body].join(" "),
          );
        const parity = async (tag: string) => {
          const [ours, theirs] = [await kept(native), await kept(inc)];
          alike(tag, [ours, theirs], [passes.get(native)!, passes.get(inc)!]);
          expect(ours.join("\n"), tag).not.toMatch(secrets);
        };
        /** The native lane and the incumbent's over the same rows, and eBay as each finds it. */
        const pass = async (
          tag: string,
          host: Host = {},
          more: (side: Side) => Promise<string[]> = async () => [],
          happens: (side: Side, run: () => Promise<string>) => Promise<string> = (_, run) => run(),
        ) => {
          await comeDue();
          const mark = await position(native.channels);
          const waits = (await all(native.channels, outboundWorkWaitingSql)).length > 0;
          const found = ebay.kept();
          logged();
          const ran = await timed(native, () => happens(native, () => probe(host)));
          // The worker leaves out a pass when nothing waits, so whatever a pass does must have been found.
          const does = !ran.startsWith("ran 0 ");
          expect(waits || !does, tag).toBe(true);
          if (waits && !does) idle.push(tag);
          const asked = ebay.asked();
          const told = refusals(logged());
          const { offers } = ebay.kept();
          ebay.again(found);
          warnings();
          const processed = await timed(inc, () => happens(inc, () => incumbent(inc, host)));
          const askedToo = ebay.asked();
          expect(told, tag).toEqual(refusals(warnings().filter((line) => refusal.test(line))));
          for (const [words] of told) reasons.add(words);
          note(
            tag,
            ran,
            await schedule(),
            sought(asked),
            processed,
            ...(await stands(native)),
            await happened(native, mark),
            ...(await more(native)),
          );
          alike(tag + " requests", [texts(asked), texts(askedToo)], [passes.get(native)!, passes.get(inc)!]);
          expect(ebay.kept().offers, tag).toEqual(offers);
          await parity(tag);
          return asked;
        };

        // One worker runs the lane at a time, at most once in its interval, whichever runtime it has.
        await copy();
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await pass("a-nobody");
        await control.query(
          "UPDATE platform_scheduled_runners SET next_run_at=now()+interval '1 hour' WHERE runner_name=$1",
          [job],
        );
        note("a-not-due", await probe());
        console.info("a: schedule");

        const read = (name: string) => "read " + offerFor(name);
        const change = (name: string) => "change " + offerFor(name);
        const end = (name: string) => "end " + offerFor(name);
        /** What eBay names when it refuses something. */
        const refused = (status: number, errorId: number): EbayAnswer => ({
          status,
          gives: { errors: [{ errorId, message: "No." }] },
        });

        // Only what differs is sent, in one request for each listing.
        await empty();
        await managing("b", {
          "b-price": { price: usd("14.00") },
          "b-units": { available: 4 },
          "b-both": { available: 4, price: usd("14.00") },
          "b-same": {},
          "b-publish": {},
          "b-late": { price: usd("14.00") },
        });
        await operations("operation_kind='publish'", "b-publish");
        await operations("next_attempt_at=now()+interval '1 hour'", "b-late");
        await copy();
        await pass("b-changes");
        await pass("b-nothing-left");
        await listed("price_amount='16.00'", "b-price");
        await listed("quantity_cap=3", "b-units");
        await wants(["b-price", "b-units"]);
        await copy();
        await pass("b-again");
        // What is wanted meanwhile is sent when the change before it is known.
        await listed("price_amount='17.00'", "b-price");
        await wants(["b-price"]);
        await listed("price_amount='18.00'", "b-price");
        await wants(["b-price"]);
        await copy();
        await pass("b-overtaken");
        await follow();
        await copy();
        await pass("b-caught-up");
        console.info("b: changes");

        // Never more than the stock there is, less what eBay sold that has not reached it.
        await empty();
        await managing("c", {
          "c-stock": { total: 3 },
          "c-cap": { cap: 2 },
          "c-none": { total: 0 },
          "c-unread": { available: 6, sold: 4 },
          "c-counted": { available: 6, sold: 4, before: 4 },
          "c-unknown": { available: 4, sold: null },
          "c-once": { available: 4 },
          "c-thrice": { available: 4 },
        });
        ebay.sellsWhile(offerFor("c-once"), 1);
        ebay.sellsWhile(offerFor("c-thrice"), 3);
        await copy();
        await pass("c-stock");
        await later();
        await pass("c-stock-again");
        console.info("c: stock");

        // What eBay refuses for good stops the listing, and what it could not do is tried again.
        await empty();
        await managing("d", {
          "d-ended": { shown: "ENDED" },
          "d-held": { held: true, price: usd("14.00") },
          "d-other-item": { sku: "other", price: usd("14.00") },
          "d-other-number": { listing: "9999", price: usd("14.00") },
          "d-other-site": { marketplace: "EBAY_GB", price: usd("14.00") },
          "d-auction": { format: "AUCTION", price: usd("14.00") },
          "d-out-of-stock": { shown: "OUT_OF_STOCK", available: 0 },
          "d-missing": {},
        });
        ebay.refuses(read("d-missing"), refused(404, 25713));
        await copy();
        await pass("d-found");
        await empty();
        await managing("e", {
          "e-invalid": { price: usd("14.00") },
          "e-part": { price: usd("14.00") },
          "e-part-later": { price: usd("14.00") },
          "e-no-parts": { price: usd("14.00") },
          "e-down": { price: usd("14.00") },
          "e-system": { price: usd("14.00") },
          "e-page": { price: usd("14.00") },
          "e-cut-off": { price: usd("14.00") },
        });
        const parts = (statusCode: number, errorId: number): EbayAnswer => ({
          gives: { responses: [{ statusCode, errors: [{ errorId, message: "No." }], warnings: [] }] },
        });
        ebay.refuses(change("e-invalid"), refused(400, 25002));
        ebay.refuses(change("e-part"), parts(400, 25002));
        ebay.refuses(change("e-part-later"), parts(500, 25001));
        ebay.refuses(change("e-no-parts"), { gives: { responses: [] } });
        ebay.refuses(read("e-down"), { status: 503 });
        ebay.refuses(read("e-system"), refused(400, 25001));
        ebay.refuses(read("e-page"), { gives: "<html>" });
        ebay.says({ [change("e-cut-off")]: [{ hangsUp: true }] });
        await copy();
        await pass("e-refused");
        for (const name of ["e-part-later", "e-no-parts"]) ebay.refuses(change(name));
        for (const name of ["e-down", "e-system", "e-page"]) ebay.refuses(read(name));
        ebay.refuses(change("e-page"), { gives: "<html>" });
        ebay.says({});
        await later();
        await pass("e-again");
        // A listing taken off sale stays at eBay with nothing left, unless eBay does not take that.
        await empty();
        const off = ["f-zero", "f-zero-already", "f-over", "f-missing", "f-ends", "f-stays", "f-gone", "f-other"];
        await managing("f", Object.fromEntries(off.map((name) => [name, {}])));
        await copy();
        await pass("f-shown");
        await listed("listing_status='withdrawn'", ...off);
        await stocked("total_quantity=0", "f-ends", "f-stays", "f-gone");
        await wants(off);
        shows("f-zero-already", { shown: "OUT_OF_STOCK", available: 0 });
        shows("f-over", { status: "UNPUBLISHED", shown: "ENDED" });
        ebay.refuses(read("f-missing"), refused(404, 25713));
        for (const name of ["f-ends", "f-stays", "f-gone"]) ebay.refuses(change(name), refused(400, 25002));
        ebay.refuses(end("f-stays"), { gives: {} });
        ebay.refuses(end("f-gone"), refused(404, 25713));
        shows("f-other", { listing: "9999" });
        await copy();
        await pass("f-withdrawn");
        await listed("listing_status='active'", "f-zero");
        await wants(["f-zero"]);
        await copy();
        await pass("f-back");
        // One that eBay does not let go to zero is ended only when nothing of its item is left.
        await empty();
        const refusing = ["f-in-stock", "f-part-held", "f-all-held", "f-unknown", "f-not-theirs"];
        await managing("f", Object.fromEntries(refusing.map((name) => [name, {}])));
        await copy();
        await pass("f-left-shown");
        await listed("listing_status='withdrawn'", ...refusing);
        await wants(refusing);
        for (const [hold, item, quantity, status] of [
          ["hold-1", "f-part-held", 9, "active"],
          ["hold-2", "f-part-held", 5, "released"],
          ["hold-3", "f-all-held", 6, "active"],
          ["hold-4", "f-all-held", 4, "active"],
        ])
          await inc.channels.query(
            `INSERT INTO channels_inventory_hold_facts (hold_id,item_id,quantity,status,updated_at,hold_stream_version)
              VALUES ($1,$2,$3,$4,$5,1)`,
            [hold, item, quantity, status, ago(100)],
          );
        await stocked("item_id='elsewhere'", "f-unknown");
        await stocked("account_id='acc_other'", "f-not-theirs");
        for (const name of refusing) ebay.refuses(change(name), refused(400, 25002));
        await copy();
        await pass("f-left");
        await stocked("item_id='f-unknown',total_quantity=0", "elsewhere");
        await stocked("account_id='acc_f'", "f-not-theirs");
        // Stock that cannot be read is not known either.
        await later();
        await onBoth("ALTER TABLE channels_inventory_hold_facts RENAME TO out_of_reach");
        await pass("f-left-unread");
        await onBoth("ALTER TABLE out_of_reach RENAME TO channels_inventory_hold_facts");
        await later();
        await pass("f-left-known");
        // One whose quantity eBay does not say is not one with nothing left.
        await empty();
        await managing("f", { "f-silent": { available: null } });
        await copy();
        await pass("f-silent");
        await listed("listing_status='withdrawn'", "f-silent");
        await wants(["f-silent"]);
        shows("f-silent", { available: null });
        await copy();
        await pass("f-silent-withdrawn");
        console.info("d to f: refusals");

        // A seller whose permission is gone, and one eBay asks to slow down.
        await empty();
        await managing("g", { "g-forbidden": { price: usd("14.00") } });
        ebay.refuses(read("g-forbidden"), refused(403, 1100));
        await copy();
        await pass("g-forbidden");
        await managing("h", { "h-limited": { price: usd("14.00") } });
        ebay.refuses(read("h-limited"), { ...refused(429, 2001), headers: { "retry-after": "5" } });
        await copy();
        await pass("h-limited");
        await managing("i", { "i-waits": { price: usd("14.00") } });
        await copy();
        await pass("h-waits");
        ebay.refuses(read("h-limited"));
        await later();
        await pass("h-again");
        console.info("g and h: permission and limits");

        // What a worker lacks keeps it from asking.
        await empty();
        await managing("j", { "j-own": { price: usd("14.00") } });
        await copy();
        await pass("j-no-keyring", { keyring: false });
        await supply("j", "access-for-lapsed", -5);
        await copy();
        await later();
        await pass("j-lapsed");
        await later();
        await pass("j-no-application", { application: false });
        await managing("live", { "j-live": { price: usd("14.00") } }, { environment: "production" });
        await copy();
        await pass("j-live");
        console.info("j: what a worker has");

        // Whoever paused, or is switching over, is left alone, and so is what is stopped for everyone.
        await empty();
        await managing("k", { "k-paused": { price: usd("14.00") } });
        await managing("l", { "l-switching": { price: usd("14.00") } });
        await managing("m", { "m-free": { price: usd("14.00") } });
        const paused = (status: string) =>
          inc.channels.query("UPDATE channel_connections SET status=$2 WHERE connection_id=$1", [
            targetOf("k").connectionId,
            status,
          ]);
        await paused("paused");
        await inc.stock.query(
          `INSERT INTO inventory_switch_cutover_baselines (account_id,baseline_id,run_id,source,digest,status,old_writer_stopped_at)
            VALUES ('acc_l','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','fixture',$1,'awaiting-shadow',$2)`,
          ["a".repeat(64), ago(30)],
        );
        await copy();
        await pass("k-held");
        await paused("active");
        await inc.stock.query("UPDATE inventory_switch_cutover_baselines SET status='active'");
        const stopped = (heldProviderKeys: readonly string[], ...held: string[]) =>
          ruled("channels.outbound-kill-switch", {
            heldProviderKeys,
            heldConnectionIds: held.map((seller) => targetOf(seller).connectionId),
          });
        await stopped(["ebay"]);
        await copy();
        await pass("k-stopped");
        await stopped([], "l");
        await copy();
        await pass("k-one-stopped");
        await ruled("channels.outbound-kill-switch", { heldProviderKeys: "ebay" });
        await copy();
        await pass("k-unreadable");
        await stopped([]);
        await copy();
        await pass("k-free");
        console.info("k: holds");

        // How much is asked, and how often again, is an operator's to say.
        await empty();
        await managing("n", {
          "n-1": { price: usd("14.00") },
          "n-2": { price: usd("14.00") },
          "n-3": { price: usd("14.00") },
          "n-4": { price: usd("14.00") },
        });
        await budgeted({ disabled: true });
        await copy();
        await pass("n-disabled");
        await empty();
        await managing("o", {
          "o-1": { price: usd("14.00") },
          "o-2": { price: usd("14.00") },
          "o-3": { price: usd("14.00") },
          "o-4": { price: usd("14.00") },
        });
        await budgeted({ maxInFlightPerConnection: 1 });
        await copy();
        await pass("o-one-at-once");
        await budgeted({ maxRequestsPerWindow: 2 });
        await copy();
        await pass("o-window");
        await budgeted({ maxAttempts: 1 });
        ebay.refuses(read("o-4"), { status: 503 });
        await copy();
        await later();
        await pass("o-last-attempt");
        await managing("p", { "p-slow": { price: usd("14.00") } });
        await budgeted({ baseBackoffMs: 1000, maxBackoffMs: 1500 });
        ebay.says({ [read("p-slow")]: [{ first: () => new Promise((resolve) => setTimeout(resolve, 3 * second)) }] });
        await copy();
        await pass("p-overran");
        ebay.says({});
        await managing("q", { "q-waits": { price: usd("14.00") } });
        await budgeted({ maxAttempts: 0 });
        await copy();
        await pass("q-unreadable");
        console.info("n to q: budgets");

        // What another worker was handed and did not finish is anyone's again, or ends as nobody knows how.
        await empty();
        /** A connection of TCGplayer's, whose extension is paired. */
        const joined = async (
          seller: string,
          then: "paused" | "disconnected" | null = null,
          pairing: string | null = "paired",
        ) => {
          const connectionId = "connection-" + seller;
          sellers.set(seller, connectionId);
          const { accountId } = targetOf(seller);
          const about = {
            accountId,
            providerKey: "tcgplayer",
            environment: "production",
            createdAt: ago(300).toISOString(),
          };
          const activated = { credentialReference: null, bindings: [{ storageLocationId: "storage-1", revision: 1 }] };
          await createPostgresEventStore({ pool: inc.channels }).appendToStream({
            streamId: "channels.connection-" + connectionId,
            expectedVersion: "no_stream",
            context: context(accountId),
            events: [
              { eventType: "channels.connection.connected", payload: { connectionId, ...about } },
              { eventType: "channels.connection.activated", payload: { connectionId, ...activated } },
              ...(then ? [{ eventType: "channels.connection." + then, payload: { connectionId } }] : []),
            ],
          });
          await recorded(connectionId);
          if (pairing !== null)
            await inc.channels.query(
              `INSERT INTO channel_connector_pairings (pairing_id,connection_id,account_id,user_id,state,revision,code_expires_at,
                  grant_id,created_at,closed_at)
                VALUES ('pairing-'||$1,$1,$2,'usr_test',$3,2,$4,'grant-'||$1,$4,CASE WHEN $3='closed' THEN $4::timestamptz END)`,
              [connectionId, "acc_" + seller, pairing, ago(250)],
            );
          return connectionId;
        };
        const hex = (text: string) => digest(text).slice(0, 40);
        /** Something the extension was asked for, which it holds until then, or nobody does yet. */
        const asked = (
          kind: "order-pull" | "live-export",
          seller: string,
          until: Date | null,
          at: Date,
          status?: string,
        ) => {
          const [table, column, short] =
            kind === "order-pull"
              ? ["channel_order_pull_operations", "pull_id", "cop"]
              : ["channel_live_export_operations", "export_id", "cxp"];
          const id = targetOf(seller).connectionId;
          const state = status ?? (until ? "in-flight" : "pending");
          return inc.channels.query(
            `INSERT INTO ${table} (operation_id,connection_id,operation_kind,${column},schedule_generation,payload,payload_digest,status,
                revision,attempt_id,claim_generation,claimant_kind,claim_owner_id,reservation_id,claimed_until,attempt_count,outcome,
                enqueued_at,first_claimed_at,terminal_at)
              VALUES ($1,$2,$3,$4,1,'{}',$5,$6,2,$7,1,$8,$9,$10,$11,1,$12,$13,$13,$14)`,
            [
              short + "_" + hex(id),
              id,
              "tcgplayer-" + kind,
              short + "l_" + hex(id),
              digest("{}"),
              state,
              until && "attempt-" + seller,
              until && "connector",
              until && "pairing-" + id,
              until && "reservation-" + kind + "-" + seller,
              until,
              status ? '{"kind":"fixture"}' : null,
              at,
              status ? at : null,
            ],
          );
        };
        for (const seller of ["r-lapsed", "r-holding", "r-gone"])
          await joined(seller, seller === "r-gone" ? "disconnected" : null, null);
        for (const kind of ["order-pull", "live-export"] as const) {
          await asked(kind, "r-lapsed", ago(1), ago(20));
          await asked(kind, "r-holding", ago(-60), ago(20));
        }
        /**
         * An order to mark shipped at TCGplayer, which the extension took until then, or nobody did. A letter
         * with a message for its buyer keeps it only where the extension says it can send one.
         */
        const shipped = async (
          seller: string,
          order: string,
          kind: "tracked" | "letter" | "message",
          until: Date | null,
          letterMessages?: true,
        ) => {
          const { accountId, connectionId } = targetOf(seller);
          const same = {
            version: 1,
            connectionId,
            packageId: "package " + order,
            recordId: "record " + order,
            externalOrderReference: order,
            providerKey: "tcgplayer",
            labelReference: "label " + order,
            attemptKey: "attempt " + order,
            shippedMessage: null,
          } as const;
          const publicUrl = "https://track.easypost.com/" + order;
          await enqueueTrackingWriteBack(inc.channels, {
            tenantId: "tnt_" + seller,
            sellerAccountId: accountId,
            payload:
              kind === "tracked"
                ? { ...same, kind: "tracking-writeback", carrier: "USPS", trackingIdentifier: "9400", publicUrl: null }
                : kind === "letter"
                  ? { ...same, kind: "ship-without-tracking" }
                  : {
                      ...same,
                      kind: "ship-without-tracking",
                      version: 2,
                      publicUrl,
                      shippedMessage: "Shipped \u{1f0cf} " + publicUrl,
                    },
            at: ago(20).toISOString(),
          });
          if (!until) return;
          const taken = await withPgTransaction(inc.channels, (db) =>
            reserveTrackingWriteBack(db, {
              connectionId,
              providerIdentity: { providerKey: "tcgplayer", environment: "production" },
              claimant: { claimantKind: "connector", claimantId: "pairing-" + connectionId },
              reservationId: "reservation " + order,
              reservedAt: ago(15).toISOString(),
              leaseExpiresAt: until.toISOString(),
              attemptId: "attempt of " + order,
              letterMessages,
            }),
          );
          expect(taken?.externalOrderReference).toBe(order);
        };
        await shipped("r-lapsed", "r-tracked", "tracked", ago(1));
        await shipped("r-lapsed", "r-letter", "letter", ago(2));
        await shipped("r-lapsed", "r-message", "message", ago(2), true);
        await shipped("r-lapsed", "r-message-left-out", "message", ago(2));
        await shipped("r-holding", "r-held", "tracked", ago(-60));
        await shipped("r-holding", "r-waits", "message", null);
        await shipped("r-gone", "r-ended", "tracked", null);
        await shipped("r-gone", "r-ended-letter", "letter", null);
        await shipped("r-gone", "r-ended-message", "message", null);
        for (const [page, state, until] of [
          ["armed", "armed", 1],
          ["claimed", "claimed", 1],
          ["open", "armed", -60],
          ["posted", "posted", 1],
        ] as const)
          await inc.channels.query(
            `INSERT INTO channel_ready_to_ship_canaries (page_claim,seal_digest,connection_id,pairing_id,grant_id,state,expires_at,handoff,members)
              VALUES ($1,$2,'connection-'||$1,'pairing','grant',$3,$4,CASE WHEN $3='armed' THEN '{}'::jsonb END,'{}')`,
            ["page " + page, digest(page), state, ago(until)],
          );
        await managing("r", { "r-listed": { price: usd("14.00") } });
        await inc.channels.query("UPDATE channel_connections SET status='disconnected' WHERE connection_id=$1", [
          targetOf("r").connectionId,
        ]);
        /** What was asked of extensions, and how each order's mark ended. */
        const asks = async ({ channels: db }: Side) => {
          const names = "replace(connection_id,'connection-','')";
          const each = (table: string, what: string) =>
            `SELECT concat_ws(' ','${what}',${names},status,'try '||attempt_count,CASE WHEN claimed_until IS NOT NULL THEN 'held' END) AS is FROM ${table}`;
          const marks = `SELECT concat_ws(' ',external_order_reference,CASE WHEN payload->>'version'='2' THEN 'with words' END,status,outcome->>'kind',outcome->>'reason') AS is FROM channel_tracking_writeback_operations`;
          const pages = "SELECT concat_ws(' ',page_claim,state) AS is FROM channel_ready_to_ship_canaries";
          const found = [
            each("channel_order_pull_operations", "orders of"),
            each("channel_live_export_operations", "export of"),
            marks,
            pages,
          ];
          const said: string[] = [];
          for (const sql of found) said.push((await told(db, sql)).sort().join(", "));
          return said;
        };
        await copy();
        await pass("r-lapsed", {}, asks);
        await pass("r-nothing-left", {}, asks);
        console.info("r: what extensions held");

        // A listing's change that a worker or an extension held too long, with and without a newer one.
        await empty();
        const held = ["inline", "connector", "manual"] as const;
        await managing(
          "s",
          Object.fromEntries(
            held
              .flatMap((kind) => ["s-" + kind, "s-" + kind + "-newer"])
              .map((name) => [name, { price: usd("14.00") }]),
          ),
        );
        await managing("s2", { "s-holding": { price: usd("14.00") }, "s-together": { price: usd("14.00") } });
        /** Someone took these until then, all at once. */
        const taken = (kind: (typeof held)[number], reservation: string, until: Date, ...names: string[]) =>
          inc.channels.query(
            `UPDATE channel_outbound_operations SET status='in-flight',revision=revision+1,attempt_id='attempt of '||listing_id,
                claim_generation=claim_generation+1,claimant_kind=$2,claim_owner_id='another-'||$2,reservation_id=$3,claimed_until=$4,
                attempt_count=attempt_count+1,first_claimed_at=$5
              WHERE status='pending' AND listing_id=ANY($1::text[])`,
            [listingsOf(names), kind, kind === "inline" ? null : "reservation " + reservation, until, ago(10)],
          );
        for (const kind of held) await taken(kind, "s-" + kind, ago(1), "s-" + kind, "s-" + kind + "-newer");
        await taken("connector", "s-holding", ago(-60), "s-holding");
        await taken("manual", "s-together", ago(3), "s-together");
        const newer = held.map((kind) => "s-" + kind + "-newer");
        await listed("price_amount='16.00'", ...newer);
        await wants(newer);
        await copy();
        await pass("s-lapsed");
        await pass("s-nothing-left");
        console.info("s: listings held too long");

        // TCGplayer's own export is asked for when it is due, and ahead of that for a listing nobody could confirm.
        await empty();
        const exporting = {
          "t-first": null,
          "t-due": [360, 0.5],
          "t-missed": [2000, 1640],
          "t-early": [60, -300],
          "t-too-soon": [60, 1],
          "t-unpaired": null,
          "t-paused": null,
          "t-asked": [361, 1],
          "t-unknown": [120, -240],
          "t-unknown-lately": [120, -240],
          "t-unknown-just-now": [120, -240],
          "t-stopped": null,
          "t-switching": null,
        } as const;
        for (const [seller, times] of Object.entries(exporting)) {
          const id = await joined(
            seller,
            seller === "t-paused" ? "paused" : null,
            seller === "t-unpaired" ? "closed" : "paired",
          );
          if (times)
            await inc.channels.query(
              `INSERT INTO channel_live_export_schedules (connection_id,generation,next_due_at,last_scheduled_at,revision,updated_at)
                VALUES ($1,4,$2,$3,5,$3)`,
              [id, ago(times[1]), ago(times[0])],
            );
        }
        const unconfirmed = async (seller: string, minutes: number) =>
          inc.channels.query(
            `INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id,blocked_operation_id,blocked_reason,blocked_at)
              VALUES ($1,'listing','operation','outcome-unknown',$2)`,
            [targetOf(seller).connectionId, ago(minutes)],
          );
        await unconfirmed("t-unknown", 10);
        await unconfirmed("t-unknown-lately", 10);
        await unconfirmed("t-unknown-just-now", 1);
        await asked("live-export", "t-asked", null, ago(5));
        await asked("live-export", "t-unknown-lately", null, ago(20), "succeeded");
        await inc.stock.query(
          `INSERT INTO inventory_switch_cutover_baselines (account_id,baseline_id,run_id,source,digest,status,old_writer_stopped_at)
            VALUES ('acc_t-switching','00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000004','fixture',$1,'awaiting-shadow',$2)`,
          ["b".repeat(64), ago(30)],
        );
        await stopped([], "t-stopped");
        /** The exports nobody has made yet, and in how many hours the next of each is due. */
        const exports = async ({ channels: db }: Side) => [
          (
            await told(
              db,
              `SELECT concat_ws(' ',replace(connection_id,'connection-',''),'#'||coalesce(schedule.generation,0),
                  'next in '||round((extract(epoch FROM next_due_at-now())/3600)::numeric,1)||'h') AS is
                FROM channel_live_export_operations AS operation LEFT JOIN channel_live_export_schedules AS schedule USING (connection_id)
                WHERE operation.status='pending' ORDER BY connection_id COLLATE "C"`,
            )
          ).join(", "),
        ];
        await copy();
        await pass("t-due", {}, exports);
        await pass("t-asked-for", {}, exports);
        // One that is done is asked for again as often as an operator says, if an extension can keep it that long.
        await inc.channels.query(
          `UPDATE channel_live_export_operations SET status='succeeded',outcome='{"kind":"fixture"}',terminal_at=$1 WHERE status='pending'`,
          [ago(0)],
        );
        const transport = {
          leaseMs: 1_800_000,
          pollWindowSeconds: 60,
          maxOperationsPerClaim: 100,
          maxIngestBytes: 10_000_000,
          maxIngestRecords: 100_000,
        };
        const transported = (value: Readonly<Record<string, unknown>>) =>
          ruled("channels.connector-transport", { ...transport, ...value });
        await transported({ liveExportIntervalSeconds: 3600, leaseMs: 60_000 });
        await copy();
        await pass("t-lease-too-short", {}, exports);
        await transported({ liveExportIntervalSeconds: 3600 });
        await copy();
        await pass("t-more-often", {}, exports);
        // One that cannot be asked for ends the asking there, but not the listings.
        await managing("t", { "t-listed": { price: usd("14.00") } });
        await inc.channels.query(
          "UPDATE channel_live_export_operations SET status='succeeded',outcome='{}',terminal_at=$1 WHERE status='pending'",
          [ago(0)],
        );
        await inc.channels.query("UPDATE channel_live_export_schedules SET next_due_at=$1,last_scheduled_at=$2", [
          ago(1),
          ago(61),
        ]);
        await inc.channels.query(
          "DELETE FROM event_store_events WHERE stream_id='channels.connection-connection-t-missed'",
        );
        await copy();
        await pass("t-one-fails", {}, exports);
        // Nor does a policy that cannot be read.
        await listed("price_amount='16.00'", "t-listed");
        await wants(["t-listed"]);
        await transported({ liveExportIntervalSeconds: 1 });
        await copy();
        await pass("t-unreadable", {}, exports);
        console.info("t: exports");

        // Live is read again ahead of its time for a change that waits to know what a move left there.
        await empty();
        type Moved = Readonly<{
          moved: number | null;
          read: readonly [minutes: number, status: "succeeded" | "failed"];
          member?: "composed" | "refused";
          held?: string;
        }>;
        const moves: Readonly<Record<string, Moved>> = {
          "t-moved": { moved: 40, read: [60, "succeeded"] },
          "t-read-since": { moved: 40, read: [35, "succeeded"] },
          "t-moved-lately": { moved: 10, read: [15, "succeeded"] },
          "t-read-failed": { moved: 40, read: [35, "failed"] },
          "t-read-failed-lately": { moved: 40, read: [10, "failed"] },
          "t-not-moved": { moved: null, read: [60, "succeeded"] },
          "t-refused": { moved: 40, read: [60, "succeeded"], member: "refused" },
          "t-held-else": { moved: 40, read: [60, "succeeded"], held: "staged-other" },
        };
        for (const [
          at,
          [
            seller,
            {
              moved,
              read: [minutes, status],
              member = "composed",
              held,
            },
          ],
        ] of Object.entries(moves).entries()) {
          const id = await joined(seller);
          await inc.channels.query(
            `INSERT INTO channel_live_export_schedules (connection_id,generation,next_due_at,last_scheduled_at,revision,updated_at)
              VALUES ($1,4,$2,$3,5,$3)`,
            [id, ago(-300), ago(60)],
          );
          await asked("live-export", seller, null, ago(minutes), status);
          await inc.channels.query(
            `INSERT INTO channel_sync_runs (run_id,revision,sequence,connection_id,provider_key,reservation_id,claimant_kind,
                claimant_id,lease_expires_at,state,basis_kind,basis_digest,upload_attempted_at,upload_file_name,staged_readback,
                move_attempted_at,csv_header,member_count,member_digest,created_at,updated_at,last_stream_version)
              VALUES ('run-'||$1,3,1,$1,'tcgplayer','reservation-'||$1,'connector','pairing-'||$1,$2,$3,'connector-readback',$4,$2,
                'run.csv','{}',$5,'[]',1,$4,$2,$2,3)`,
            [id, ago(50), moved === null ? "staged-applied" : "application-unknown", digest(id), moved && ago(moved)],
          );
          const composed = member === "composed";
          await inc.channels.query(
            `INSERT INTO channel_sync_run_rows (run_id,operation_id,ordinal,reservation_id,attempt_id,claim_generation,
                channel_listing_id,listing_id,desired_state_sequence,listing_revision,payload_digest,member_kind,external_key,
                basis_total_quantity,basis_price_amount_minor,target_quantity,target_price_amount_minor,csv_row_json,refusal_reason)
              VALUES ('run-'||$1,'moved-'||$1,0,'reservation-'||$1,'attempt-'||$1,1,'channel-'||$1,$2,1,1,$3,$4,$5,0,26,3,26,$6,$7)`,
            [
              id,
              seller,
              digest(id),
              member,
              composed ? "sku" : null,
              composed ? "[]" : null,
              composed ? null : "fixture",
            ],
          );
          await inc.channels.query(
            `INSERT INTO channel_outbound_operations (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,
                listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
                last_rejection_code,source_event_id,source_stream_id,source_stream_version,source_global_position,
                source_desired_state_hash,source_occurred_at,enqueued_at)
              VALUES ('held-'||$1,$1,'channel-'||$1,$2,'update',1,2,'{}',$3,'pending',2,$4,$5,'event-'||$1,'stream-'||$1,2,$6,$3,$4,$4)`,
            [id, seller, digest(id), ago(30 - at), held ?? "staged-liveSnapshot", at + 1],
          );
        }
        await copy();
        await pass("t-after-moves", {}, exports);
        await pass("t-after-moves-again", {}, exports);
        // One read follows each move. One that failed is asked for again half an hour after it was.
        await inc.channels.query(
          `UPDATE channel_live_export_operations SET status='failed',outcome='{"kind":"fixture"}',terminal_at=$1,enqueued_at=$1
            WHERE status='pending'`,
          [ago(31)],
        );
        await copy();
        await pass("t-after-failed-reads", {}, exports);
        console.info("t: exports after moves");

        // A sync run ends with the claim it was bound to.
        await empty();
        for (const seller of ["u-manual", "u-uploaded", "u-newer"]) await joined(seller);
        const sync = (minutes: number) => {
          const { channels: db } = inc;
          const eventStore = createPostgresEventStore({ pool: db });
          const profiles = createChannelCompositionProfileRegistry(tcgplayerCompositionProfiles);
          const composition = createChannelListingCompositionRuntime({
            db,
            eventStore,
            transactionalEventStore: eventStore,
            profiles,
          });
          const outboundSync = createOutboundSyncRuntime(
            {
              db,
              clock: { now: () => ago(minutes) },
              recordOutcome: createChannelListingPublicationOutcomeRecorder(composition),
              readAdditionalOutboundHold: async () => ({ held: false, sources: [] }),
              claimedReservationRunSettlement: createTcgplayerClaimedReservationRunSettlementPort(eventStore),
            },
            { assertDelistDirective: () => undefined },
          );
          return createTcgplayerCsvRuntime({
            db,
            eventStore,
            transactionalEventStore: eventStore,
            outboundSync,
            providerRegistry: channelProviderRegistry,
            compositionProfiles: profiles,
          });
        };
        const nearMint = (sku: string) => tcgplayerExternalListingId("product:" + sku, "Near Mint");
        /** One listing to change, one TCGplayer does not know and one that is as wanted there, all in one run. */
        const syncing = async (seller: string, kind: "manual" | "connector", first: number) => {
          const { accountId, connectionId } = targetOf(seller);
          const { channels: db } = inc;
          const eventStore = createPostgresEventStore({ pool: db });
          const wanted = [
            { part: "changed", sku: first, linked: true, quantity: 1, minor: 27 },
            { part: "unlinked", sku: first + 1, linked: false, quantity: 1, minor: 27 },
            { part: "same", sku: first + 2, linked: true, quantity: 3, minor: 30 },
          ].map((one) => ({ ...one, listingId: "listing " + seller + " " + one.part }));
          const desire = async (one: (typeof wanted)[number], sequence: number, quantity: number) => {
            const channelListingId = deriveChannelListingId(connectionId, one.listingId);
            const kept = "chase-sets:snapshot-preserved:tcgplayer";
            await eventStore.appendToStream({
              streamId: "channels.channel-listing-" + channelListingId,
              expectedVersion: sequence === 1 ? "no_stream" : "any",
              context: context(accountId),
              events: [
                channelListingEventCodec.encode({
                  type: "channels.channel-listing.desired-state-changed",
                  data: {
                    connectionId,
                    channelListingId,
                    listingId: one.listingId,
                    listingRevision: 1,
                    desiredStateSequence: sequence,
                    desiredStateHash: digest(one.listingId + sequence),
                    intent: "update",
                    draft: {
                      channelListingId,
                      listingRevision: 1,
                      title: kept,
                      description: kept,
                      categoryKey: kept,
                      conditionKey: kept,
                      price: { amountMinor: one.minor, currency: "USD" },
                      quantity,
                      attributes: [],
                    },
                  },
                }),
              ],
            });
            await follow();
          };
          for (const one of wanted) {
            await db.query(
              `INSERT INTO channels_listing_publication_facts
                (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
                  selected_option_key,listing_status,updated_at,listing_stream_version)
                VALUES ($1,$2,$3,$4,'0.26','USD',10,'[]','','active',$5,1)`,
              [one.listingId, accountId, seller + "-" + one.part, "catalog-" + one.sku, ago(200)],
            );
            await desire(one, 1, one.quantity);
            await db.query(
              "UPDATE channels_channel_listing_links SET external_listing_id=$3 WHERE connection_id=$1 AND listing_id=$2",
              [connectionId, one.listingId, one.linked ? nearMint(String(one.sku)) : null],
            );
          }
          // It was asked for before the run was made.
          await db.query(
            "UPDATE channel_outbound_operations SET enqueued_at=$2,next_attempt_at=$2 WHERE connection_id=$1",
            [connectionId, ago(60)],
          );
          const runtime = sync(20);
          await runtime.ingestTcgplayerExportSnapshot({
            snapshotId: "snapshot-" + seller,
            connectionId,
            surface: "staged",
            csv: [
              "TCGplayer Id,Condition,Total Quantity,Add to Quantity,TCG Marketplace Price",
              first + ",Near Mint,2,0,0.2600",
              first + 1 + ",Near Mint,2,0,0.2600",
              first + 2 + ",Near Mint,3,0,0.3000",
            ].join("\r\n"),
            limits: { maxRecords: 3 },
            ingestedAt: ago(40).toISOString(),
            capturedAt: ago(41).toISOString(),
            capturedAtSource: "operator-declared",
          });
          const lease = {
            policyKey: "channels.tcgplayer-manual-claim-lease" as const,
            value: { leaseMs: 60_000 },
            source: "fallback" as const,
            documentId: null,
            effectiveFrom: null,
            effectiveUntil: null,
            resolvedAt: ago(21).toISOString(),
          };
          const composed = await runtime.composeTcgplayerSyncRun(
            {
              runId: "run-" + seller,
              connectionId,
              claimant: { claimantKind: kind, claimantId: kind + "-" + seller },
              leaseMs: 60_000,
              manualClaimLeasePolicySnapshot:
                kind === "manual" ? { ...lease, digest: canonicalManualClaimLeasePolicySnapshotDigest(lease) } : null,
              resolvedPolicy: { maxRowsPerBatch: 500 },
              composedAt: ago(20).toISOString(),
            },
            context(accountId),
          );
          expect(composed?.run.members.map(({ memberKind }) => memberKind).sort()).toEqual([
            "already-satisfied",
            "composed",
            "refused",
          ]);
          const { runId, revision } = composed!.run;
          const claimed = await runtime.claimRun({ runId, expectedRevision: revision }, context(accountId));
          return {
            uploaded: () =>
              runtime.recordUploadAttempt(
                {
                  runId,
                  expectedRevision: claimed.revision,
                  uploadAttemptedAt: ago(19.5).toISOString(),
                  fileName: "run.csv",
                },
                context(accountId),
              ),
            wants: (part: string, quantity: number) => desire(wanted.find((one) => one.part === part)!, 2, quantity),
          };
        };
        await syncing("u-manual", "manual", 90000701);
        await (await syncing("u-uploaded", "connector", 90000711)).uploaded();
        await (await syncing("u-newer", "connector", 90000721)).wants("changed", 5);
        /** How each run and its claim ended. */
        const runs = async ({ channels: db }: Side) => [
          (
            await told(
              db,
              `SELECT concat_ws(' ',run_id,state,'to '||(settlement.run_settlement->>'toState'),
                  (SELECT string_agg((outcome->'outcome'->>'kind'),'+' ORDER BY outcome->'outcome'->>'kind') FROM jsonb_array_elements(outcomes) AS outcome)) AS is
                FROM channel_sync_runs LEFT JOIN channel_outbound_reservation_settlements AS settlement USING (reservation_id) ORDER BY run_id`,
            )
          ).join(", "),
        ];
        await copy();
        await pass("u-lapsed", {}, runs);
        await pass("u-nothing-left", {}, runs);
        console.info("u: runs");

        // Each append tells whoever waits for it.
        await empty();
        await joined("v-gone", "disconnected", null);
        await shipped("v-gone", "v-ended", "tracked", null);
        await managing("v", { "v-changed": { price: usd("14.00") }, "v-ended": { shown: "ENDED" } });
        await copy();
        type Wake = Readonly<{ payload: { sourceContextName: string; eventTypes: string[] } }>;
        const woke = new Map<Side, readonly Wake[]>();
        await listening(pools.admin, async (drainWakes) => {
          await pass("v-woke", { wakes: true }, asks, async (side, run) => {
            await drainWakes();
            const came = await run();
            woke.set(side, (await drainWakes()) as Wake[]);
            return came;
          });
        });
        for (const [tag, side] of [
          ["v-wakes", native],
          ["v-incumbent-wakes", inc],
        ] as const)
          note(
            tag,
            ...woke
              .get(side)!
              .map(({ payload }) => payload.sourceContextName + " " + payload.eventTypes.join("+"))
              .sort(),
          );
        console.info("v: commit wakes");

        // A change that eBay refused for now gives way to a newer one that came while eBay was asked.
        await empty();
        let running: Side = native;
        const meanwhile = (name: string) =>
          running.channels.query(
            `INSERT INTO channel_outbound_operations SELECT (jsonb_populate_record(claimed,jsonb_build_object(
                'operation_id','newer than '||operation_id,'source_event_id','event after '||source_event_id,
                'source_stream_version',source_stream_version+1,'source_desired_state_sequence',source_desired_state_sequence+1,
                'status','pending','revision',1,'attempt_id',NULL,'claim_generation',0,'claimant_kind',NULL,'claim_owner_id',NULL,
                'claimed_until',NULL,'attempt_count',0,'next_attempt_at',enqueued_at,'first_claimed_at',NULL,
                'enqueued_at',enqueued_at+interval '1 second'))).*
              FROM channel_outbound_operations AS claimed WHERE status='in-flight' AND listing_id=ANY($1::text[])`,
            [listingsOf([name])],
          );
        const replacing = (...names: readonly string[]) =>
          ebay.says(Object.fromEntries(names.map((name) => [read(name), [{ first: () => meanwhile(name) }]])));
        const passing = (tag: string) =>
          pass(tag, {}, undefined, (side, run) => {
            running = side;
            return run();
          });
        const replaced = ["w-down", "w-invalid", "w-sent"];
        await managing(
          "w",
          Object.fromEntries([...replaced, "w-alone"].map((name) => [name, { price: usd("14.00") }])),
        );
        for (const name of ["w-down", "w-alone"]) ebay.refuses(read(name), { status: 503 });
        ebay.refuses(read("w-invalid"), refused(400, 25002));
        replacing(...replaced);
        await copy();
        await passing("w-replaced");
        ebay.says({});
        ebay.refuses(read("w-down"));
        await pass("w-newer");
        // One that eBay limits as well, which all of the seller's listings wait for.
        await managing("w", { "w-limited": { price: usd("14.00") } });
        ebay.refuses(read("w-limited"), refused(429, 2001));
        replacing("w-limited");
        await copy();
        await passing("w-limited");
        ebay.says({});
        ebay.refuses(read("w-limited"));
        ebay.refuses(read("w-alone"));
        await later();
        await pass("w-after-limit");
        // And one whose attempts are used up.
        await managing("w", { "w-last": { price: usd("14.00") } });
        await budgeted({ maxAttempts: 1 });
        ebay.refuses(read("w-last"), { status: 503 });
        replacing("w-last");
        await copy();
        await passing("w-last-attempt");
        ebay.says({});
        ebay.refuses(read("w-last"));
        await pass("w-first-attempt");
        console.info("w: newer changes");

        // A lapsed attempt that cannot be ended keeps neither the others nor the listings from their turn.
        await empty();
        /** Nothing can be written that breaks this rule, on either side. */
        const forbidding = async (table: string, rule: string, work: () => Promise<unknown>) => {
          await onBoth(`ALTER TABLE ${table} ADD CONSTRAINT forbidden CHECK (${rule}) NOT VALID`);
          await work();
          await onBoth(`ALTER TABLE ${table} DROP CONSTRAINT forbidden`);
        };
        const lapsing = ["x-stuck", "x-lapsed", "x-lapsed-too"];
        await managing("x", Object.fromEntries([...lapsing, "x-sent"].map((name) => [name, { price: usd("14.00") }])));
        await taken("inline", "x", ago(3), "x-stuck");
        await taken("inline", "x", ago(1), "x-lapsed", "x-lapsed-too");
        await copy();
        const [stuck] = listingsOf(["x-stuck"]);
        await forbidding("channel_outbound_operations", `listing_id<>'${stuck!}' OR status<>'failed'`, () =>
          pass("x-one-stuck"),
        );
        await pass("x-free");
        // Nor does a clear-up that fails altogether, which leaves the rest of it to the next pass.
        await empty();
        await joined("y-lapsed", null, null);
        await asked("order-pull", "y-lapsed", ago(1), ago(20));
        await managing("y", { "y-lapsed": { price: usd("14.00") }, "y-sent": { price: usd("14.00") } });
        await taken("inline", "y", ago(1), "y-lapsed");
        await copy();
        await forbidding("channel_order_pull_operations", "status<>'pending'", () => pass("y-not-cleared", {}, asks));
        await pass("y-cleared", {}, asks);
        console.info("x and y: clear-ups that fail");
      });
      expect(said).toEqual(RECEIPTS);
      expect([...reasons].sort()).toEqual([
        "[channels] eBay refused a change to a listing",
        "[channels] eBay's answer to a change of a listing could not be read",
      ]);
      expect(idle).toEqual(IDLE);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      await ebay.close();
      await closeMultiContextTestPools(pools);
    }
  },
  1_800_000,
);

const IDLE: readonly string[] = [
  "h-waits",
  "k-stopped",
  "k-unreadable",
  "n-disabled",
  "t-asked-for",
  "t-lease-too-short",
];

const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-nobody=ran 0 0 0 | interval completed | processed 0",
  "a-not-due=not due",
  "b-changes=ran 5 5 5 | interval completed | read b-price, change b-price at 15.00, read b-units, change b-units to 10, read b-units, read b-both, change b-both to 10 at 15.00, read b-both, read b-same | processed 5 | b-both succeeded after 1, b-late pending after 0 in 3600s, b-price succeeded after 1, b-publish publish failed after 1 validation stopped, b-same succeeded after 1, b-units succeeded after 1 | ebay sandbox 5 asked 4 well | 5 channel-listing.publication-recorded",
  "b-nothing-left=ran 0 0 0 | interval completed | processed 0 | b-both succeeded after 1, b-late pending after 0 in 3600s, b-price succeeded after 1, b-publish publish failed after 1 validation stopped, b-same succeeded after 1, b-units succeeded after 1 | ebay sandbox 5 asked 4 well",
  "b-again=ran 2 2 2 | interval completed | read b-price, change b-price at 16.00, read b-units, change b-units to 3, read b-units | processed 2 | b-both succeeded after 1, b-late pending after 0 in 3600s, b-price succeeded after 1, b-price succeeded after 1, b-publish publish failed after 1 validation stopped, b-same succeeded after 1, b-units succeeded after 1, b-units succeeded after 1 | ebay sandbox 7 asked 6 well | 2 channel-listing.publication-recorded",
  "b-overtaken=ran 1 1 1 | interval completed | read b-price, change b-price at 18.00 | processed 1 | b-both succeeded after 1, b-late pending after 0 in 3600s, b-price succeeded after 1, b-price succeeded after 1, b-price succeeded after 1, b-publish publish failed after 1 validation stopped, b-same succeeded after 1, b-units succeeded after 1, b-units succeeded after 1 | ebay sandbox 8 asked 7 well | 1 channel-listing.publication-recorded",
  "b-caught-up=ran 0 0 0 | interval completed | processed 0 | b-both succeeded after 1, b-late pending after 0 in 3600s, b-price succeeded after 1, b-price succeeded after 1, b-price succeeded after 1, b-publish publish failed after 1 validation stopped, b-same succeeded after 1, b-units succeeded after 1, b-units succeeded after 1 | ebay sandbox 8 asked 7 well",
  "c-stock=ran 8 8 8 | interval completed | read c-stock, change c-stock to 3, read c-stock, read c-cap, change c-cap to 2, read c-cap, read c-none, change c-none to 0, read c-unread, read c-counted, change c-counted to 10, read c-counted, read c-unknown, change c-unknown to 10, read c-unknown, read c-once, change c-once to 10, read c-once, change c-once to 9, read c-once, read c-thrice, change c-thrice to 10, read c-thrice, change c-thrice to 9, read c-thrice, change c-thrice to 8, read c-thrice | processed 8 | c-cap succeeded after 1, c-counted succeeded after 1, c-none delist succeeded after 1, c-once succeeded after 1, c-stock succeeded after 1, c-thrice pending after 1 provider-unavailable in 60s, c-unknown succeeded after 1, c-unread succeeded after 1 | ebay sandbox 8 asked 7 well | 7 channel-listing.publication-recorded",
  "c-stock-again=ran 1 1 1 | interval completed | read c-thrice, change c-thrice to 7, read c-thrice | processed 1 | c-cap succeeded after 1, c-counted succeeded after 1, c-none delist succeeded after 1, c-once succeeded after 1, c-stock succeeded after 1, c-thrice succeeded after 2, c-unknown succeeded after 1, c-unread succeeded after 1 | ebay sandbox 1 asked 8 well | 1 channel-listing.publication-recorded",
  "d-found=ran 8 8 8 | interval completed | read d-ended, read d-held, read d-other-item, read d-other-number, read d-other-site, read d-auction, read d-out-of-stock, change d-out-of-stock to 10, read d-out-of-stock, read d-missing | processed 8 | d-auction failed after 1 conflict stopped, d-ended failed after 1 not-found stopped, d-held failed after 1 conflict stopped, d-missing failed after 1 not-found stopped, d-other-item failed after 1 conflict stopped, d-other-number failed after 1 conflict stopped, d-other-site failed after 1 conflict stopped, d-out-of-stock succeeded after 1 | ebay sandbox 8 asked 1 well | 8 channel-listing.publication-recorded",
  "e-refused=ran 8 8 8 | interval completed | read e-invalid, change e-invalid at 15.00, read e-part, change e-part at 15.00, read e-part-later, change e-part-later at 15.00, read e-no-parts, change e-no-parts at 15.00, read e-down, read e-system, read e-page, read e-cut-off, change e-cut-off at 15.00 | processed 8 | e-cut-off pending after 1 provider-unavailable in 60s, e-down pending after 1 provider-unavailable in 60s, e-invalid failed after 1 validation stopped, e-no-parts pending after 1 provider-unavailable in 60s, e-page pending after 1 provider-unavailable in 60s, e-part failed after 1 validation stopped, e-part-later pending after 1 provider-unavailable in 60s, e-system pending after 1 provider-unavailable in 60s | ebay sandbox 8 asked 0 well | 2 channel-listing.publication-recorded",
  "e-again=ran 6 6 6 | interval completed | read e-part-later, change e-part-later at 15.00, read e-no-parts, change e-no-parts at 15.00, read e-down, change e-down at 15.00, read e-system, change e-system at 15.00, read e-page, change e-page at 15.00, read e-cut-off | processed 6 | e-cut-off succeeded after 2, e-down succeeded after 2, e-invalid failed after 1 validation stopped, e-no-parts succeeded after 2, e-page pending after 2 provider-unavailable in 120s, e-part failed after 1 validation stopped, e-part-later succeeded after 2, e-system succeeded after 2 | ebay sandbox 6 asked 5 well | 5 channel-listing.publication-recorded",
  "f-shown=ran 8 8 8 | interval completed | read f-zero, read f-zero-already, read f-over, read f-missing, read f-ends, read f-stays, read f-gone, read f-other | processed 8 | f-ends succeeded after 1, f-gone succeeded after 1, f-missing succeeded after 1, f-other succeeded after 1, f-over succeeded after 1, f-stays succeeded after 1, f-zero succeeded after 1, f-zero-already succeeded after 1 | ebay sandbox 8 asked 8 well | 8 channel-listing.publication-recorded",
  "f-withdrawn=ran 8 8 8 | interval completed | read f-zero, change f-zero to 0, read f-zero-already, read f-over, read f-missing, read f-ends, change f-ends to 0, end f-ends, read f-stays, change f-stays to 0, end f-stays, read f-gone, change f-gone to 0, end f-gone, read f-other | processed 8 | f-ends succeeded after 1, f-ends delist succeeded after 1, f-gone succeeded after 1, f-gone delist succeeded after 1, f-missing succeeded after 1, f-missing delist succeeded after 1, f-other succeeded after 1 stopped, f-other delist failed after 1 conflict stopped, f-over succeeded after 1, f-over delist succeeded after 1, f-stays succeeded after 1, f-stays delist pending after 1 provider-unavailable in 60s, f-zero succeeded after 1, f-zero delist succeeded after 1, f-zero-already succeeded after 1, f-zero-already delist succeeded after 1 | ebay sandbox 16 asked 14 well | 7 channel-listing.publication-recorded",
  "f-back=ran 1 1 1 | interval completed | read f-zero, change f-zero to 10, read f-zero | processed 1 | f-ends succeeded after 1, f-ends delist succeeded after 1, f-gone succeeded after 1, f-gone delist succeeded after 1, f-missing succeeded after 1, f-missing delist succeeded after 1, f-other succeeded after 1 stopped, f-other delist failed after 1 conflict stopped, f-over succeeded after 1, f-over delist succeeded after 1, f-stays succeeded after 1, f-stays delist pending after 1 provider-unavailable in 60s, f-zero succeeded after 1, f-zero delist succeeded after 1, f-zero succeeded after 1, f-zero-already succeeded after 1, f-zero-already delist succeeded after 1 | ebay sandbox 17 asked 15 well | 1 channel-listing.publication-recorded",
  "f-left-shown=ran 5 5 5 | interval completed | read f-in-stock, read f-part-held, read f-all-held, read f-unknown, read f-not-theirs | processed 5 | f-all-held succeeded after 1, f-in-stock succeeded after 1, f-not-theirs succeeded after 1, f-part-held succeeded after 1, f-unknown succeeded after 1 | ebay sandbox 5 asked 5 well | 5 channel-listing.publication-recorded",
  "f-left=ran 5 5 5 | interval completed | read f-in-stock, change f-in-stock to 0, read f-part-held, change f-part-held to 0, read f-all-held, change f-all-held to 0, end f-all-held, read f-unknown, change f-unknown to 0, read f-not-theirs, change f-not-theirs to 0 | processed 5 | f-all-held succeeded after 1, f-all-held delist succeeded after 1, f-in-stock succeeded after 1 stopped, f-in-stock delist failed after 1 validation stopped, f-not-theirs succeeded after 1, f-not-theirs delist pending after 1 provider-unavailable in 60s, f-part-held succeeded after 1 stopped, f-part-held delist failed after 1 validation stopped, f-unknown succeeded after 1, f-unknown delist pending after 1 provider-unavailable in 60s | ebay sandbox 10 asked 6 well | 3 channel-listing.publication-recorded",
  "f-left-unread=ran 2 2 2 | interval completed | read f-unknown, change f-unknown to 0, read f-not-theirs, change f-not-theirs to 0 | processed 2 | f-all-held succeeded after 1, f-all-held delist succeeded after 1, f-in-stock succeeded after 1 stopped, f-in-stock delist failed after 1 validation stopped, f-not-theirs succeeded after 1, f-not-theirs delist pending after 2 provider-unavailable in 120s, f-part-held succeeded after 1 stopped, f-part-held delist failed after 1 validation stopped, f-unknown succeeded after 1, f-unknown delist pending after 2 provider-unavailable in 120s | ebay sandbox 2 asked 6 well",
  "f-left-known=ran 2 2 2 | interval completed | read f-unknown, change f-unknown to 0, end f-unknown, read f-not-theirs, change f-not-theirs to 0 | processed 2 | f-all-held succeeded after 1, f-all-held delist succeeded after 1, f-in-stock succeeded after 1 stopped, f-in-stock delist failed after 1 validation stopped, f-not-theirs succeeded after 1 stopped, f-not-theirs delist failed after 3 validation stopped, f-part-held succeeded after 1 stopped, f-part-held delist failed after 1 validation stopped, f-unknown succeeded after 1, f-unknown delist succeeded after 3 | ebay sandbox 2 asked 7 well | 2 channel-listing.publication-recorded",
  "f-silent=ran 1 1 1 | interval completed | read f-silent, change f-silent to 10, read f-silent | processed 1 | f-silent succeeded after 1 | ebay sandbox 1 asked 1 well | 1 channel-listing.publication-recorded",
  "f-silent-withdrawn=ran 1 1 1 | interval completed | read f-silent, change f-silent to 0 | processed 1 | f-silent succeeded after 1, f-silent delist succeeded after 1 | ebay sandbox 2 asked 2 well | 1 channel-listing.publication-recorded",
  "g-forbidden=ran 1 1 1 | interval completed | read g-forbidden | processed 1 | g-forbidden failed after 1 authorization stopped | ebay sandbox 1 asked 0 well | 1 channel-listing.publication-recorded",
  "h-limited=ran 1 1 1 | interval completed | read h-limited | processed 1 | g-forbidden failed after 1 authorization stopped, h-limited pending after 1 rate-limited in 60s | ebay sandbox 2 asked 0 well 1/2 waits",
  "h-waits=ran 0 0 0 | interval completed | processed 0 | g-forbidden failed after 1 authorization stopped, h-limited pending after 1 rate-limited in 60s, i-waits pending after 0 | ebay sandbox 2 asked 0 well 1/2 waits",
  "h-again=ran 2 2 2 | interval completed | read h-limited, change h-limited at 15.00, read i-waits, change i-waits at 15.00 | processed 2 | g-forbidden failed after 1 authorization stopped, h-limited succeeded after 2, i-waits succeeded after 1 | ebay sandbox 2 asked 2 well 1/2 | 2 channel-listing.publication-recorded",
  "j-no-keyring=ran 1 1 1 | interval completed | processed 1 | j-own pending after 1 provider-unavailable in 60s | ebay sandbox 1 asked 0 well",
  "j-lapsed=ran 1 1 1 | interval completed | processed 1 | j-own pending after 2 provider-unavailable in 120s | ebay sandbox 1 asked 0 well",
  "j-no-application=ran 1 1 1 | interval completed | processed 1 | j-own failed after 2 provider-descriptor-unregistered stopped | ebay sandbox 0 asked 0 well",
  "j-live=ran 1 1 1 | interval completed | processed 1 | j-live failed after 0 provider-descriptor-unregistered stopped, j-own failed after 2 provider-descriptor-unregistered stopped | ebay sandbox 0 asked 0 well",
  "k-held=ran 1 1 1 | interval completed | read m-free, change m-free at 15.00 | processed 1 | k-paused pending after 0, l-switching pending after 0, m-free succeeded after 1 | ebay sandbox 1 asked 1 well | 1 channel-listing.publication-recorded",
  "k-stopped=ran 0 0 0 | interval completed | processed 0 | k-paused pending after 0, l-switching pending after 0, m-free succeeded after 1 | ebay sandbox 1 asked 1 well",
  "k-one-stopped=ran 1 1 1 | interval completed | read k-paused, change k-paused at 15.00 | processed 1 | k-paused succeeded after 1, l-switching pending after 0, m-free succeeded after 1 | ebay sandbox 2 asked 2 well | 1 channel-listing.publication-recorded",
  "k-unreadable=ran 0 0 0 | interval completed | processed 0 | k-paused succeeded after 1, l-switching pending after 0, m-free succeeded after 1 | ebay sandbox 2 asked 2 well",
  "k-free=ran 1 1 1 | interval completed | read l-switching, change l-switching at 15.00 | processed 1 | k-paused succeeded after 1, l-switching succeeded after 1, m-free succeeded after 1 | ebay sandbox 3 asked 3 well | 1 channel-listing.publication-recorded",
  "n-disabled=ran 0 0 0 | interval completed | processed 0 | n-1 pending after 0, n-2 pending after 0, n-3 pending after 0, n-4 pending after 0",
  "o-one-at-once=ran 1 1 1 | interval completed | read o-1, change o-1 at 15.00 | processed 1 | o-1 succeeded after 1, o-2 pending after 0, o-3 pending after 0, o-4 pending after 0 | ebay sandbox 1 asked 1 well | 1 channel-listing.publication-recorded",
  "o-window=ran 1 1 1 | interval completed | read o-2, change o-2 at 15.00 | processed 1 | o-1 succeeded after 1, o-2 succeeded after 1, o-3 pending after 0, o-4 pending after 0 | ebay sandbox 2 asked 0 well | 1 channel-listing.publication-recorded",
  "o-last-attempt=ran 2 2 2 | interval completed | read o-3, change o-3 at 15.00, read o-4 | processed 2 | o-1 succeeded after 1, o-2 succeeded after 1, o-3 succeeded after 1, o-4 failed after 1 attempts-exhausted stopped | ebay sandbox 2 asked 1 well | 2 channel-listing.publication-recorded",
  "p-overran=ran 1 1 1 | interval completed | read p-slow | processed 1 | o-1 succeeded after 1, o-2 succeeded after 1, o-3 succeeded after 1, o-4 failed after 1 attempts-exhausted stopped, p-slow failed after 1 outcome-unknown stopped | ebay sandbox 3 asked 1 well | 1 channel-listing.publication-recorded",
  "q-unreadable=policy refused | interval unfinished | failed: Invalid channels outbound operation budget policy: ebay:sandbox.maxAttempts must be an integer from 1 to 50. | o-1 succeeded after 1, o-2 succeeded after 1, o-3 succeeded after 1, o-4 failed after 1 attempts-exhausted stopped, p-slow failed after 1 outcome-unknown stopped, q-waits pending after 0 | ebay sandbox 3 asked 1 well",
  "r-lapsed=ran 12 12 12 | interval completed | processed 12 | r-listed failed after 0 connection-disconnected | 7 tracking-writeback.reported | orders of r-holding in-flight try 1 held, orders of r-lapsed pending try 1 | export of r-holding in-flight try 1 held, export of r-lapsed pending try 1 | r-ended failed rejected not-connected, r-ended-letter failed rejected not-connected, r-ended-message with words failed rejected not-connected, r-held in-flight, r-letter failed outcome-unknown lease-expired, r-message with words failed outcome-unknown lease-expired, r-message-left-out failed outcome-unknown lease-expired, r-tracked failed outcome-unknown lease-expired, r-waits with words pending | page armed expired, page claimed expired, page open armed, page posted posted",
  "r-nothing-left=ran 0 0 0 | interval completed | processed 0 | r-listed failed after 0 connection-disconnected | orders of r-holding in-flight try 1 held, orders of r-lapsed pending try 1 | export of r-holding in-flight try 1 held, export of r-lapsed pending try 1 | r-ended failed rejected not-connected, r-ended-letter failed rejected not-connected, r-ended-message with words failed rejected not-connected, r-held in-flight, r-letter failed outcome-unknown lease-expired, r-message with words failed outcome-unknown lease-expired, r-message-left-out failed outcome-unknown lease-expired, r-tracked failed outcome-unknown lease-expired, r-waits with words pending | page armed expired, page claimed expired, page open armed, page posted posted",
  "s-lapsed=ran 12 12 12 | interval completed | read s-connector, change s-connector at 15.00, read s-connector-newer, change s-connector-newer at 16.00, read s-manual, change s-manual at 15.00, read s-manual-newer, change s-manual-newer at 16.00, read s-together, change s-together at 15.00 | processed 12 | s-connector succeeded after 2, s-connector-newer succeeded after 1, s-holding in-flight after 1, s-inline failed after 1 outcome-unknown stopped, s-inline-newer failed after 1 outcome-unknown stopped, s-inline-newer pending after 0 stopped, s-manual succeeded after 2, s-manual-newer succeeded after 1, s-together succeeded after 2 | ebay sandbox 5 asked 5 well | 6 channel-listing.publication-recorded",
  "s-nothing-left=ran 0 0 0 | interval completed | processed 0 | s-connector succeeded after 2, s-connector-newer succeeded after 1, s-holding in-flight after 1, s-inline failed after 1 outcome-unknown stopped, s-inline-newer failed after 1 outcome-unknown stopped, s-inline-newer pending after 0 stopped, s-manual succeeded after 2, s-manual-newer succeeded after 1, s-together succeeded after 2 | ebay sandbox 5 asked 5 well",
  "t-due=ran 5 5 5 | interval completed | processed 5 | t-asked #4 next in 0.0h, t-due #5 next in 6.0h, t-first #1 next in 6.0h, t-missed #5 next in 2.7h, t-switching #1 next in 6.0h, t-unknown #5 next in 6.0h",
  "t-asked-for=ran 0 0 0 | interval completed | processed 0 | t-asked #4 next in 0.0h, t-due #5 next in 6.0h, t-first #1 next in 6.0h, t-missed #5 next in 2.7h, t-switching #1 next in 6.0h, t-unknown #5 next in 6.0h",
  "t-lease-too-short=ran 0 0 0 | interval completed | processed 0",
  "t-more-often=ran 2 2 2 | interval completed | processed 2 | t-asked #5 next in 1.0h, t-too-soon #5 next in 1.0h",
  "t-one-fails=ran 2 1 1 | interval unfinished | read t-listed, change t-listed at 15.00 | failed: connection-not-found | t-listed succeeded after 1 | ebay sandbox 1 asked 1 well | 1 channel-listing.publication-recorded | t-asked #6 next in 1.0h, t-due #6 next in 1.0h, t-early #5 next in 1.0h, t-first #2 next in 1.0h",
  "t-unreadable=ran 2 1 1 | interval unfinished | read t-listed, change t-listed at 16.00 | failed: The connector transport policy could not be resolved. | t-listed succeeded after 1, t-listed succeeded after 1 | ebay sandbox 2 asked 2 well | 1 channel-listing.publication-recorded | t-asked #6 next in 1.0h, t-due #6 next in 1.0h, t-early #5 next in 1.0h, t-first #2 next in 1.0h",
  "t-after-moves=ran 2 2 2 | interval completed | processed 2 | t-moved pending after 0 staged-liveSnapshot, t-read-since pending after 0 staged-liveSnapshot, t-moved-lately pending after 0 staged-liveSnapshot, t-read-failed pending after 0 staged-liveSnapshot, t-read-failed-lately pending after 0 staged-liveSnapshot, t-not-moved pending after 0 staged-liveSnapshot, t-refused pending after 0 staged-liveSnapshot, t-held-else pending after 0 staged-other | t-moved #5 next in 6.0h, t-read-failed #5 next in 6.0h",
  "t-after-moves-again=ran 0 0 0 | interval completed | processed 0 | t-moved pending after 0 staged-liveSnapshot, t-read-since pending after 0 staged-liveSnapshot, t-moved-lately pending after 0 staged-liveSnapshot, t-read-failed pending after 0 staged-liveSnapshot, t-read-failed-lately pending after 0 staged-liveSnapshot, t-not-moved pending after 0 staged-liveSnapshot, t-refused pending after 0 staged-liveSnapshot, t-held-else pending after 0 staged-other | t-moved #5 next in 6.0h, t-read-failed #5 next in 6.0h",
  "t-after-failed-reads=ran 2 2 2 | interval completed | processed 2 | t-moved pending after 0 staged-liveSnapshot, t-read-since pending after 0 staged-liveSnapshot, t-moved-lately pending after 0 staged-liveSnapshot, t-read-failed pending after 0 staged-liveSnapshot, t-read-failed-lately pending after 0 staged-liveSnapshot, t-not-moved pending after 0 staged-liveSnapshot, t-refused pending after 0 staged-liveSnapshot, t-held-else pending after 0 staged-other | t-moved #6 next in 6.0h, t-read-failed #6 next in 6.0h",
  "u-lapsed=ran 12 12 12 | interval completed | processed 12 | u-manual-changed pending after 1, u-manual-same succeeded after 1, u-manual-unlinked failed after 1 validation stopped, u-newer-changed pending after 0, u-newer-same succeeded after 1, u-newer-unlinked failed after 1 validation stopped, u-uploaded-changed failed after 1 outcome-unknown stopped, u-uploaded-same succeeded after 1, u-uploaded-unlinked failed after 1 validation stopped | 3 channel-listing.publication-blocked, 7 channel-listing.publication-recorded, 3 tcgplayer-sync-run.transitioned | run-u-manual abandoned to abandoned abandoned+applied+rejected, run-u-newer abandoned to abandoned abandoned+applied+rejected, run-u-uploaded application-unknown to application-unknown applied+outcome-unknown+rejected",
  "u-nothing-left=ran 0 0 0 | interval completed | processed 0 | u-manual-changed pending after 1, u-manual-same succeeded after 1, u-manual-unlinked failed after 1 validation stopped, u-newer-changed pending after 0, u-newer-same succeeded after 1, u-newer-unlinked failed after 1 validation stopped, u-uploaded-changed failed after 1 outcome-unknown stopped, u-uploaded-same succeeded after 1, u-uploaded-unlinked failed after 1 validation stopped | run-u-manual abandoned to abandoned abandoned+applied+rejected, run-u-newer abandoned to abandoned abandoned+applied+rejected, run-u-uploaded application-unknown to application-unknown applied+outcome-unknown+rejected",
  "v-woke=ran 3 3 3 | interval completed | read v-changed, change v-changed at 15.00, read v-ended | processed 3 | v-changed succeeded after 1, v-ended failed after 1 not-found stopped | ebay sandbox 2 asked 1 well | 2 channel-listing.publication-recorded, 1 tracking-writeback.reported | v-ended failed rejected not-connected",
  "v-wakes=channels channels.channel-listing.publication-recorded | channels channels.channel-listing.publication-recorded | channels channels.tracking-writeback.reported",
  "v-incumbent-wakes=",
  "w-replaced=ran 4 4 4 | interval completed | read w-down, read w-invalid, read w-sent, change w-sent at 15.00, read w-alone | processed 4 | w-alone pending after 1 provider-unavailable in 60s, w-down failed after 1 superseded-by-newer-desired-state, w-down pending after 0, w-invalid failed after 1 validation stopped, w-invalid pending after 0 stopped, w-sent succeeded after 1, w-sent pending after 0 | ebay sandbox 4 asked 1 well | 2 channel-listing.publication-recorded",
  "w-newer=ran 2 2 2 | interval completed | read w-down, change w-down at 15.00, read w-sent | processed 2 | w-alone pending after 1 provider-unavailable in 60s, w-down failed after 1 superseded-by-newer-desired-state stopped, w-down succeeded after 1 unlinked stopped, w-invalid failed after 1 validation stopped, w-invalid pending after 0 stopped, w-sent succeeded after 1 stopped, w-sent succeeded after 1 unlinked stopped | ebay sandbox 6 asked 3 well",
  "w-limited=ran 1 1 1 | interval completed | read w-limited | processed 1 | w-alone pending after 1 provider-unavailable in 60s, w-down failed after 1 superseded-by-newer-desired-state stopped, w-down succeeded after 1 unlinked stopped, w-invalid failed after 1 validation stopped, w-invalid pending after 0 stopped, w-limited failed after 1 superseded-by-newer-desired-state, w-limited pending after 0, w-sent succeeded after 1 stopped, w-sent succeeded after 1 unlinked stopped | ebay sandbox 7 asked 0 well 1/2 waits",
  "w-after-limit=ran 2 2 2 | interval completed | read w-alone, change w-alone at 15.00, read w-limited, change w-limited at 15.00 | processed 2 | w-alone succeeded after 2, w-down failed after 1 superseded-by-newer-desired-state stopped, w-down succeeded after 1 unlinked stopped, w-invalid failed after 1 validation stopped, w-invalid pending after 0 stopped, w-limited failed after 1 superseded-by-newer-desired-state stopped, w-limited succeeded after 1 unlinked stopped, w-sent succeeded after 1 stopped, w-sent succeeded after 1 unlinked stopped | ebay sandbox 2 asked 2 well 1/2 | 1 channel-listing.publication-recorded",
  "w-last-attempt=ran 1 1 1 | interval completed | read w-last | processed 1 | w-alone succeeded after 2, w-down failed after 1 superseded-by-newer-desired-state stopped, w-down succeeded after 1 unlinked stopped, w-invalid failed after 1 validation stopped, w-invalid pending after 0 stopped, w-last failed after 1 superseded-by-newer-desired-state, w-last pending after 0, w-limited failed after 1 superseded-by-newer-desired-state stopped, w-limited succeeded after 1 unlinked stopped, w-sent succeeded after 1 stopped, w-sent succeeded after 1 unlinked stopped | ebay sandbox 3 asked 2 well 1/2",
  "w-first-attempt=ran 1 1 1 | interval completed | read w-last, change w-last at 15.00 | processed 1 | w-alone succeeded after 2, w-down failed after 1 superseded-by-newer-desired-state stopped, w-down succeeded after 1 unlinked stopped, w-invalid failed after 1 validation stopped, w-invalid pending after 0 stopped, w-last failed after 1 superseded-by-newer-desired-state stopped, w-last succeeded after 1 unlinked stopped, w-limited failed after 1 superseded-by-newer-desired-state stopped, w-limited succeeded after 1 unlinked stopped, w-sent succeeded after 1 stopped, w-sent succeeded after 1 unlinked stopped | ebay sandbox 4 asked 3 well 1/2",
  'x-one-stuck=ran 4 3 3 | interval unfinished | read x-sent, change x-sent at 15.00 | failed: new row for relation "channel_outbound_operations" violates check constraint "forbidden" | x-lapsed failed after 1 outcome-unknown stopped, x-lapsed-too failed after 1 outcome-unknown stopped, x-sent succeeded after 1, x-stuck in-flight after 1 | ebay sandbox 1 asked 1 well | 3 channel-listing.publication-recorded',
  "x-free=ran 1 1 1 | interval completed | processed 1 | x-lapsed failed after 1 outcome-unknown stopped, x-lapsed-too failed after 1 outcome-unknown stopped, x-sent succeeded after 1, x-stuck failed after 1 outcome-unknown stopped | ebay sandbox 1 asked 1 well | 1 channel-listing.publication-recorded",
  'y-not-cleared=ran 2 1 1 | interval unfinished | read y-sent, change y-sent at 15.00 | failed: new row for relation "channel_order_pull_operations" violates check constraint "forbidden" | y-lapsed in-flight after 1, y-sent succeeded after 1 | ebay sandbox 1 asked 1 well | 1 channel-listing.publication-recorded | orders of y-lapsed in-flight try 1 held',
  "y-cleared=ran 2 2 2 | interval completed | processed 2 | y-lapsed failed after 1 outcome-unknown stopped, y-sent succeeded after 1 | ebay sandbox 1 asked 1 well | 1 channel-listing.publication-recorded | orders of y-lapsed pending try 1",
];

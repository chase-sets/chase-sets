import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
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
import { createInventoryCutoverAuthorityForPool } from "@chase-sets/inventory/server";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { sealSecretEnvelope } from "@chase-sets/platform-runtime/secret-envelope";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { buildChannelConnectionProjectionHandlers } from "../../connections/read-model/projection";
import { createChannelCredentialRuntime } from "../../credentials/api/runtime";
import { encodeEnvelopeAad } from "../../credentials/domain/codecs";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { deriveChannelSelectedOptionKey } from "../../listing-composition/domain/canonical";
import { buildChannelConnectionFactsProjectionHandlers } from "../../listing-composition/read-model/facts-projection";
import { parseEbayOAuthConfiguration } from "../domain/configuration";
import { censusLimits } from "../domain/legacy-listings";
import type { ListingMove, MoveResult } from "../domain/listing-move";
import { ebaySku } from "../domain/sku";
import { ebayListingChecksWaitingSql } from "../read-model/waiting-listing-checks";
import { startEbayStandIn, type EbayAnswer, type EbayAsked } from "../tests/ebay-stand-in";
import { choice, setupRead } from "../tests/setup-fixtures";
import { createEbaySellerSetupRuntime } from "./setup-runtime";

const name = "channels_ebay_checks_parity";
const job = "job:channels.ebay-listing-checks.lane-1";
const channel = "platform_event_store_commits";
const intervalMs = 60_000;
const roles = ["ebay_checks_target_writer", "ebay_checks_lease_writer", "ebay_checks_inventory_reader"] as const;
// Each side has every database of its own.
const schemas = [
  "ebay_checks_native",
  "ebay_checks_control",
  "ebay_checks_native_inventory",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_inventory",
] as const;
type Side = Readonly<Record<"channels" | "control" | "stock", PgTransactionalPool>>;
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
  const url = process.env.CHANNELS_EBAY_LISTING_CHECKS_URL,
    marker = process.env.CHANNELS_EBAY_LISTING_CHECKS_MARKER,
    binary = process.env.CHANNELS_EBAY_LISTING_CHECKS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_LISTING_CHECKS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_checks_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_checks_parity$/u.test(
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
    throw new Error("invalid channels ebay listing checks fixture");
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
          [name, "channels-ebay-checks-parity:" + marker, roles, major],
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
  const raw = [pools.admin, pools.control, pools.stock];
  const databases = schemas.map((schema, i) => schemaPool(raw[i % raw.length]!, schema));
  const side = (from: number): Side => ({
    channels: databases[from]!,
    control: databases[from + 1]!,
    stock: databases[from + 2]!,
  });
  const [native, inc] = [side(0), side(3)];
  for (const { channels: target, control, stock } of [native, inc]) {
    // Channels' and Inventory's whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, target);
    await bootstrapContextDatabase(inventoryModule, stock);
    await control.query(platformControlPlaneSchemaSql);
  }
  // A lock on a row needs UPDATE. No row of the first two tables is written.
  await native.channels.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ebay_checks_native TO ebay_checks_target_writer;
        GRANT UPDATE ON platform_policy_documents,channel_connections,channels_ebay_seller_bindings,channels_inventory_item_facts,
          channels_listing_publication_facts,channels_ebay_listing_checks,channels_ebay_listing_census_reservations TO ebay_checks_target_writer;
        GRANT UPDATE,DELETE ON channels_ebay_new_listings TO ebay_checks_target_writer;
        GRANT INSERT,UPDATE ON channel_connection_health,channel_connection_attention,channels_ebay_order_reads,channels_ebay_sale_links,
          channels_ebay_card_origins,channel_order_attention,event_store_streams
          TO ebay_checks_target_writer;
        GRANT DELETE ON channels_ebay_order_lines TO ebay_checks_target_writer;
        GRANT INSERT ON event_store_events TO ebay_checks_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_checks_target_writer`);
  await native.stock.query("GRANT SELECT ON inventory_switch_cutover_baselines TO ebay_checks_inventory_reader");
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_checks_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_checks_lease_writer`);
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
      ["incumbent_channels", "ebay_checks_native"],
      ["incumbent_inventory", "ebay_checks_native_inventory"],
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
/** The photos of each seller's listings, which Marketplace has. */
const photos = new Map<string, Map<string, readonly string[]>>();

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
    sellerListingPhotos: async (account) => photos.get(account) ?? new Map(),
    readInventoryCutoverHold: createInventoryCutoverAuthorityForPool(stock, target).readOutboundHold,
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

/** One run of the incumbent's lane, by its own count or what it threw. */
async function incumbent(side: Side, host: Host = {}) {
  const [runner, ...others] = channels.workerJobFactories.createChannelsEbayListingCheckRunners({
    services: { channels: services(side, host) },
  });
  expect(others).toEqual([]);
  expect(runner).toMatchObject({ kind: "job", name: job });
  expect(runner!.leaseName).toBeUndefined();
  try {
    return await leased(side.control, "job:" + job, "ebay-checks-incumbent", async () => {
      const { processed } = await runner!.runOnce({} as never);
      return "processed " + processed;
    });
  } catch (error) {
    return "failed: " + (error instanceof Error ? error.message : "without a reason");
  }
}

const second = 1_000;
const minute = 60 * second;
const day = 1440 * minute;
const usd = (value: string) => ({ value, currency: "USD" });

type Row = Readonly<Record<string, unknown>>;
type Item = Row & Readonly<{ sku: string }>;
type Offer = Row & Readonly<{ sku: string; offerId: string; status: string }>;
type Elsewhere = Readonly<{ listingId: string; listing: Row | null }>;
/** What a seller has on eBay: their Inventory API items and offers, and the listings made without it. */
type Shop = Readonly<{ items: readonly Item[]; offers: readonly Offer[]; elsewhere: readonly Elsewhere[] }>;

/** A near mint card as the Inventory API has it. */
const itemOf = (sku: string, epid: string | null, title: string, changes: Row = {}): Item => ({
  sku,
  product: { ...(epid === null ? {} : { epid }), title },
  condition: "USED_VERY_GOOD",
  conditionDescriptors: [{ name: "40001", values: ["400010"] }],
  ...changes,
});
/** Its offer, which is live. */
const offerOf = (sku: string, changes: Row = {}): Offer => ({
  sku,
  offerId: "offer-" + sku,
  marketplaceId: "EBAY_US",
  format: "FIXED_PRICE",
  status: "PUBLISHED",
  availableQuantity: 1,
  merchantLocationKey: "warehouse-1",
  pricingSummary: { price: usd("15.00") },
  listing: { listingId: "listing-" + sku, listingStatus: "ACTIVE", soldQuantity: 0 },
  ...changes,
});
type Made = Readonly<{ sku?: string | null; epid?: string | null; quantity?: number; price?: string }>;
const madeItem = ({ sku = null, epid = null, quantity = 1, price = "15.00" }: Made) => ({
  sku,
  itemSellerProduct: { productIdentifiers: { ebayProduct: epid === null ? null : { productId: epid } } },
  itemTerms: {
    availability: { quantityAvailable: quantity },
    pricingTerms: { fixedPrice: { original: usd(price) } },
  },
});
/** A near mint card, or several, that the seller listed without the Inventory API. */
const elsewhere = (listingId: string, title: string, made: Made | readonly Made[], changes: Row = {}): Elsewhere => ({
  listingId,
  listing: {
    __typename: "SingleSkuListing",
    listingId,
    marketplace: "EBAY_US",
    listingOnHoldPolicies: null,
    listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
    sellerProduct: {
      title,
      itemCondition: {
        conditionDescriptors: [
          {
            conditionDescriptor: { conditionDescriptorId: "40001" },
            conditionDescriptorValues: [{ conditionDescriptorValueId: "400010" }],
            additionalInformation: null,
          },
        ],
      },
    },
    items: [made].flat().map(madeItem),
    ...changes,
  },
});

/** A request by what it asks for, and of whom: a seller, or the SKU it is about. */
function called({ about, headers, body }: Pick<EbayAsked, "about" | "headers" | "body">) {
  const [method, address] = about.split(" ") as [string, string];
  const url = new URL(address, "http://127.0.0.1");
  const seller = /^Bearer access-for-refresh-([a-z\d-]+)$/u.exec(headers.authorization ?? "")?.[1] ?? "nobody";
  const said = (body ? JSON.parse(body) : {}) as Record<string, unknown>;
  const read = (verb: string, of: string) => ({ verb, of, key: verb + " " + of, seller, url, said });
  if (url.pathname === "/graphql") return read("search", seller);
  const [resource, id = "", action] = url.pathname.replace("/sell/inventory/v1/", "").split("/");
  if (resource === "bulk_migrate_listing") return read("move", seller);
  if (resource === "inventory_item") return id ? read("store", id) : read("items", seller);
  if (resource !== "offer") return undefined;
  if (id) return read(action === "publish" ? "publish" : "revise", id.replace(/^offer-/u, ""));
  return method === "GET" ? read("offers", url.searchParams.get("sku") ?? "") : read("draft", String(said.sku));
}
type Called = NonNullable<ReturnType<typeof called>>;

/** eBay as this job knows it. A request that it refuses changes nothing there. */
async function startEbay() {
  let shops: ReadonlyMap<string, Shop> = new Map();
  const shopOf = (seller: string): Shop => shops.get(seller) ?? { items: [], offers: [], elsewhere: [] };
  const change = (seller: string, now: Partial<Shop>) => {
    shops = new Map([...shops, [seller, { ...shopOf(seller), ...now }]]);
  };
  /** How many listings eBay names at once, for a seller who does not get all of them. */
  const paged = new Map<string, number>();
  /** Sellers whose items eBay counts by the page, as it documents that. */
  const counted = new Set<string>();
  const refuses = new Map<string, (asked: Called) => EbayAnswer | undefined>();
  const page = <T>(key: string, rows: readonly T[], { searchParams }: URL, byPage = false): EbayAnswer => {
    const [offset, limit] = ["offset", "limit"].map((name) => Number(searchParams.get(name))) as [number, number];
    const from = byPage ? offset * limit : offset;
    const some = rows.slice(from, from + limit);
    const more = from + some.length < rows.length;
    const next = byPage ? "/sell/inventory/v1/inventory_item?limit=" + limit + "&offset=" + (offset + 1) : "more";
    return {
      gives: {
        total: rows.length,
        ...(byPage ? { offset, size: Math.ceil(rows.length / limit) } : {}),
        ...(some.length ? { [key]: some } : {}),
        ...(more ? { next } : {}),
      },
    };
  };
  const answers: Readonly<Record<string, (asked: Called) => EbayAnswer>> = {
    items: ({ seller, url }) => page("inventoryItems", shopOf(seller).items, url, counted.has(seller)),
    offers: ({ seller, of, url }) => {
      const found = shopOf(seller).offers.filter(({ sku }) => sku === of);
      if (url.searchParams.has("limit")) return page("offers", found, url);
      return found.length
        ? { gives: { total: found.length, offers: found } }
        : { status: 404, gives: { errors: [{ errorId: 25713, message: "This offer is not available." }] } };
    },
    search: ({ seller, said }) => {
      const all = shopOf(seller).elsewhere;
      const { pagination } = (said.variables as { input: { pagination: { pageCursor?: string } } }).input;
      const from = Number(/^after-(\d+)$/u.exec(pagination.pageCursor ?? "after-0")?.[1]);
      const listings = all.slice(from, from + (paged.get(seller) ?? 200));
      const to = from + listings.length;
      const found = {
        listings: listings.length ? listings : null,
        pagination: all.length
          ? { nextCursor: to < all.length ? "after-" + to : null, totalElements: all.length }
          : null,
      };
      return {
        gives: { data: { sellerListingSearch: { activeListings: { __typename: "SellerListings", ...found } } } },
      };
    },
    move: ({ seller, said }) => {
      const responses = (said.requests as { listingId: string }[]).map(({ listingId }) => {
        const shop = shopOf(seller);
        const listing = shop.elsewhere.find((one) => one.listingId === listingId)?.listing;
        const [sold] = (listing?.items ?? []) as ReturnType<typeof madeItem>[];
        if (!sold?.sku || listingId.startsWith("fixed"))
          return { listingId, statusCode: 400, errors: [{ errorId: 25718, message: "Not eligible." }] };
        const { title } = listing!.sellerProduct as { title: string };
        const epid = sold.itemSellerProduct.productIdentifiers.ebayProduct?.productId ?? null;
        const { quantityAvailable } = sold.itemTerms.availability;
        const offer = offerOf(sold.sku, {
          availableQuantity: quantityAvailable,
          merchantLocationKey: "made-for-the-move",
          pricingSummary: { price: sold.itemTerms.pricingTerms.fixedPrice.original },
          listing: { listingId, listingStatus: "ACTIVE", soldQuantity: 3 },
        });
        change(seller, {
          items: [...shop.items, itemOf(sold.sku, epid, title)],
          offers: [...shop.offers, offer],
          elsewhere: shop.elsewhere.filter((one) => one.listingId !== listingId),
        });
        return { listingId, statusCode: 200, inventoryItems: [{ sku: sold.sku, offerId: offer.offerId }] };
      });
      return { gives: { responses } };
    },
    store: ({ seller, of, said }) => {
      const { items } = shopOf(seller);
      change(seller, { items: [...items.filter(({ sku }) => sku !== of), { ...said, sku: of }] });
      return { status: 204 };
    },
    draft: ({ seller, of, said }) => {
      const { offers } = shopOf(seller);
      const offer: Offer = { ...said, sku: of, offerId: "offer-" + of, status: "UNPUBLISHED" };
      if (offers.some(({ offerId }) => offerId === offer.offerId))
        return { status: 400, gives: { errors: [{ errorId: 25002, message: "Offer entity already exists." }] } };
      change(seller, { offers: [...offers, offer] });
      return { status: 201, gives: { offerId: offer.offerId } };
    },
    revise: ({ seller, of, said }) => {
      const { offers } = shopOf(seller);
      change(seller, { offers: offers.map((offer) => (offer.sku === of ? { ...offer, ...said } : offer)) });
      return { status: 204 };
    },
    publish: ({ seller, of }) => {
      const { offers } = shopOf(seller);
      if (offers.some(({ sku, status }) => sku === of && status === "PUBLISHED"))
        return {
          status: 400,
          gives: { errors: [{ errorId: 25002, longMessage: "This offer is already published." }] },
        };
      const listing = { listingId: "listing-" + of, listingStatus: "ACTIVE", soldQuantity: 0 };
      change(seller, {
        offers: offers.map((offer) => (offer.sku === of ? { ...offer, status: "PUBLISHED", listing } : offer)),
      });
      return { gives: { listingId: listing.listingId } };
    },
  };
  const ebay = await startEbayStandIn(({ method, url, headers, body }) => {
    if (!/^\/(?:graphql$|sell\/inventory\/v1\/)/u.test(url.pathname)) return undefined;
    const asked = called({ about: method + " " + url.pathname + url.search, headers, body });
    return asked && [asked.key, refuses.get(asked.key)?.(asked) ?? answers[asked.verb]!(asked)];
  });
  return {
    ...ebay,
    paged,
    counted,
    /** What eBay answers to a request instead of doing it. */
    refuses: (key: string, status?: number, gives?: unknown, when: (asked: Called) => boolean = () => true) => {
      if (status === undefined) refuses.delete(key);
      else refuses.set(key, (asked) => (when(asked) ? { status, gives } : undefined));
    },
    /** What a seller has there from now on, beside what they had. */
    has: (seller: string, now: (shop: Shop) => Partial<Shop>) => change(seller, now(shopOf(seller))),
    shops: () => shops,
    /** What every seller has there, to begin another pass with. */
    restore: (known: typeof shops) => {
      shops = known;
    },
  };
}
type Ebay = Awaited<ReturnType<typeof startEbay>>;

/** Requests about a seller in the order they came, then each SKU's in theirs, as several go at once. */
function arranged(asked: readonly EbayAsked[]) {
  const of = (request: EbayAsked) => {
    const { verb, of } = called(request)!;
    return ["items", "search", "move"].includes(verb) ? "" : of;
  };
  return asked
    .map((request, n) => [of(request), n, request] as const)
    .sort(([a, m], [b, n]) => (a === b ? m - n : a < b ? -1 : 1))
    .map(([, , request]) => request);
}
/** Requests in short, each SKU's together. */
function sought(asked: readonly EbayAsked[]) {
  const verbs = new Map<string, string[]>();
  for (const request of arranged(asked)) {
    const { verb, of } = called(request)!;
    verbs.set(of, [...(verbs.get(of) ?? []), verb]);
  }
  const short = [...verbs].map(([of, verbs]) => of + " " + verbs.join("+")).sort();
  return short.length > 12 ? asked.length + " requests" : short.join(", ");
}

/** When each pass of one side began and ended. */
type Pass = readonly [start: number, end: number];
/** How far from a pass a time lies that it writes, however long after it began. */
const distances = [0, 5, 10, 60, 90, 120, 240, 300, 480, 600, 900, 960, 1800].map((seconds) => seconds * second);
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
        // A seller's added cards need no look for a day after a check.
        [...distances, day].some((distance) => within(at, pass, distance) && within(other, others[k]!, distance)),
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
  channels_ebay_listing_checks: ["lease_id"],
  channels_ebay_new_listings: ["lease_id"],
};
/** Everything a side holds, with what each runtime makes for itself named by what it is. */
async function kept({ channels: db }: Side) {
  const named = new Map<string, string>();
  const plain = (text: string) =>
    text
      .replace(/\bevt_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
      .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu, (id) => named.get(id) ?? id)
      // A stream's category is its name up to the last hyphen.
      .replace(/(channels\.ebay-listing-check-)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}"/gu, '$1check"')
      // The order in which an offer it had read has its members says nothing.
      .replace(/(\\"supported\\":(?:true|false)),(\\"sold\\":[^,]+,\\"soldOut\\":(?:true|false))/gu, "$2,$1")
      // Each runtime names what it read of eBay's items by a digest of its own.
      .replace(/(\\"census\\":\\")[0-9a-f]{64}/gu, "$1digest");
  for (const { id, name } of await all(
    db,
    `SELECT right(stream_id,36) AS id,'check '||row_number() OVER (PARTITION BY payload->>'connectionId' ORDER BY global_position)||
        ' of '||(payload->>'connectionId') AS name FROM event_store_events WHERE event_type='channels.ebay-listing-check.finished'
      UNION ALL SELECT reservation_id::text,'budget '||row_number() OVER (PARTITION BY binding_id ORDER BY reserved_at)||' of '||binding_id
        FROM channels_ebay_listing_census_reservations`,
  ))
    named.set(String(id), String(name));
  for (const { id, name } of await all(
    db,
    "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
  ))
    named.set(String(id), plain(String(name)));
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const each = tables.map(({ name }) => {
    const left = (decided[String(name)] ?? []).map((column) => "'" + column + "'").join();
    return `SELECT '${String(name)}' AS name,(to_jsonb(t)-ARRAY[${left}]::text[])::text AS row FROM "${String(name)}" t`;
  });
  const found = (await all(db, each.join(" UNION ALL "))).map(({ name, row }) =>
    [String(name), plain(String(row))].join(" "),
  );
  // By what they say, and only then by when.
  const rows = found.map((row) => [parted(row), row] as const);
  rows.sort(([a], [b]) =>
    a.plain === b.plain ? (String(a.times) < String(b.times) ? -1 : 1) : a.plain < b.plain ? -1 : 1,
  );
  // What is committed at once keeps its order.
  const events = await all(
    db,
    "SELECT stream_id||' '||event_type AS event FROM event_store_events ORDER BY global_position",
  );
  return [...rows.map(([, row]) => row), ...events.map(({ event }) => plain(String(event)))];
}

/** Only the native job has a schedule of its own. */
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
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-checks-"));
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
      const probe: Probe = async (host = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          // Longer than the pass, which ends itself.
          timeout: 180_000,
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
            marker: config.marker,
            interval: intervalMs,
            owner: "ebay-checks-native",
            base: ebay.base,
            ...(host.application === false ? {} : { client, secret, ruName }),
            ...(host.keyring === false ? {} : { keyring: sealing }),
            ...(host.wakes ? { wakes: true } : {}),
          }),
        );
        if (!(await done)) throw new Error("channels ebay listing checks runner exited without receipt");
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

/** Whoever asked for a check, connected a seller or changed a listing before either job ran. */
const context = (account: string) =>
  ({
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: account },
  }) as unknown as EventStoreContext;
const { form, condition, gradingCompany, grade } = catalogSeedIds.dimensions;
const nearMint = [
  { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
  { dimensionId: condition.dimensionId, optionId: condition.optionIds.nearMint },
];
/** An ungraded card in this condition. */
const rawIn = (name: "mint" | "pristine") => [
  { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
  { dimensionId: condition.dimensionId, optionId: condition.optionIds[name] },
];
const gemMint = [
  { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
  { dimensionId: gradingCompany.dimensionId, optionId: gradingCompany.optionIds.psa },
  { dimensionId: grade.dimensionId, optionId: grade.optionIds.gemMint10 },
];
/** A slab of a company that gives its grades as numbers. */
const nineOf = (company: "rcg" | "ags" | "fcg") => [
  { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
  { dimensionId: gradingCompany.dimensionId, optionId: gradingCompany.optionIds[company] },
  { dimensionId: grade.dimensionId, optionId: grade.optionIds.number9 },
];
const secrets = /access-for-/u;

const config = configuration();
it.skipIf(!config)(
  "checks and lists a seller's eBay stock natively with the incumbent's requests, links, facts and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay listing checks fixture");
    const pools = createMultiContextTestPools({
      admin: config.url.href,
      control: config.url.href,
      stock: config.url.href,
    });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { native, inc, passwords } = await setup(pools, config.marker, config.major);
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
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const side of sides) await side.channels.query(sql, values);
      };
      /** What was arranged for the incumbent is so for the native job too. */
      const copy = async () => {
        await mirror(pools.admin);
        passes.set(native, passes.get(inc)!);
      };

      /** Each seller's Connection. */
      const sellers = new Map<string, string>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      const itemIn = (seller: string, card: string) => "itm_" + seller + "_" + card;
      const listingIn = (seller: string, card: string) => "lst_" + seller + "_" + card;
      const skuIn = (seller: string, card: string) => ebaySku(itemIn(seller, card));
      /** Channels' own rows of a Connection follow what its stream says from here on. */
      const folded = async ({ channels: db }: Side, connectionId: string, from = 0) => {
        const kept = [buildChannelConnectionProjectionHandlers(db), buildChannelConnectionFactsProjectionHandlers(db)];
        const events = await createPostgresEventStore({ pool: db }).readStream({
          streamId: "channels.connection-" + connectionId,
        });
        for (const event of events.slice(from))
          for (const handlers of kept) await handlers[event.eventType]?.(toTransportEvent(event));
      };
      const setsUp = async (side: Side, seller: string, generation: number) => {
        const { channels: db } = side;
        await createEbaySellerSetupRuntime({
          db,
          eventStore: createPostgresEventStore({ pool: db }),
          ebayConnection: services(side).ebayConnection!,
          read: setupRead,
          storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
          // The check that another choice starts is due at once, however long ago the last one was.
          censusLimits: { ...censusLimits, cooldownSeconds: 0 },
        }).select(targetOf(seller), choice(generation), context("acc_" + seller));
      };
      type Access = "inventoryPublication" | "listingCensus";
      /** The seller signs in at eBay and sells from one place of theirs. */
      const connected = async (
        seller: string,
        { lacks, settings = true }: { lacks?: Access; settings?: boolean } = {},
      ) => {
        const account = "acc_" + seller;
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const ebayConnection = services(inc).ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(account, true);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection.callback(account, state, "code", context(account));
        sellers.set(seller, connectionId);
        await setsUp(inc, seller, 0);
        await folded(inc, connectionId);
        if (lacks)
          await inc.channels.query(
            "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-$2::text WHERE account_id=$1",
            [account, lacks],
          );
        if (settings)
          await inc.channels.query(
            `INSERT INTO channels_connection_publication_settings
              (connection_id,title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,updated_at,last_stream_version)
              VALUES ($1,'','','','null','[]',$2,1)`,
            [connectionId, ago(300)],
          );
      };
      type Stocks = Readonly<{
        /** The eBay product that Catalog knows for it. */
        epid?: string;
        total?: number;
        price?: string;
        /** What it is to cost on eBay, whatever it costs here. */
        there?: string;
        photo?: false;
        /** Another card whose stock this listing sells too. */
        of?: string;
        /** The certificate of a PSA 10, or of this company's 9. */
        slab?: string;
        grader?: "rcg" | "ags" | "fcg";
        /** The condition of one that is not near mint. */
        raw?: "mint" | "pristine";
        /** What Catalog calls it. */
        name?: string;
        /** The categories Catalog files it under. */
        filed?: readonly string[];
      }>;
      /** A card that the seller has for sale here. */
      const stocks = async (seller: string, card: string, given: Stocks = {}) => {
        const { accountId } = targetOf(seller);
        const {
          epid,
          total = 1,
          price = "15.00",
          there,
          photo,
          of = card,
          slab,
          grader,
          raw,
          name = card + " 1/99",
        } = given;
        const { filed = [catalogSeedIds.categories.singles] } = given;
        const { channels: db } = inc;
        const catalog = "cat_" + seller + "_" + of;
        const options = grader ? nineOf(grader) : slab ? gemMint : raw ? rawIn(raw) : nearMint;
        const key = deriveChannelSelectedOptionKey(options);
        if (of === card) {
          await db.query(
            `INSERT INTO channels_inventory_item_facts
              (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
              VALUES ($1,$2,$3,'storage-1',$4,$5,1)`,
            [itemIn(seller, card), accountId, catalog, total, ago(200)],
          );
          await db.query(
            `INSERT INTO channels_catalog_item_category_facts
              (catalog_item_id,category_id,assigned,updated_at,catalog_item_stream_version)
              SELECT $1,category_id,true,$3,1 FROM unnest($2::text[]) category_id`,
            [catalog, filed, ago(200)],
          );
        }
        const listingId = listingIn(seller, card);
        await db.query(
          `INSERT INTO channels_listing_publication_facts
            (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
              selected_option_key,graded_card,listing_status,item_title,updated_at,listing_stream_version,channel_prices)
            VALUES ($1,$2,$3,$4,$5,'USD',10,$6,$7,$8,'active',$9,$10,1,$11)`,
          [
            listingId,
            accountId,
            itemIn(seller, of),
            catalog,
            price,
            JSON.stringify(options),
            key,
            slab
              ? JSON.stringify({
                  gradingCompany: "PSA",
                  grade: "10",
                  certificationNumber: slab,
                  conditionDescriptors: [],
                })
              : null,
            name,
            ago(200),
            there ? JSON.stringify({ tcgplayer: "1.00", ebay: there }) : null,
          ],
        );
        if (epid)
          await db.query(
            `INSERT INTO channels_external_product_reference_facts
              (provider_key,external_key,catalog_item_id,selected_options,selected_option_key,link_state,updated_at,reference_stream_version)
              VALUES ('ebay',$1,$2,$3,$4,'linked',$5,1)`,
            [epid, catalog, JSON.stringify(options), key, ago(200)],
          );
        if (photo !== false)
          photos.set(
            accountId,
            new Map([...(photos.get(accountId) ?? []), [listingId, ["https://photos.example/" + listingId + ".webp"]]]),
          );
      };

      type Lists = Readonly<{ sku?: string; epid?: string; item?: Row; offer?: Row }>;
      /** A listing on eBay through the Inventory API, of a card that the seller may have here. */
      const lists = (seller: string, card: string, given: Lists = {}) => {
        const { sku = skuIn(seller, card), epid = null, item, offer } = given;
        ebay.has(seller, ({ items, offers }) => ({
          items: [...items, itemOf(sku, epid, card + " on eBay", item)],
          offers: [...offers, offerOf(sku, offer)],
        }));
      };
      const listsElsewhere = (seller: string, ...listings: readonly Elsewhere[]) =>
        ebay.has(seller, (shop) => ({ elsewhere: [...shop.elsewhere, ...listings] }));
      /** One that eBay no longer has. */
      const ends = (seller: string, sku: string) =>
        ebay.has(seller, ({ items, offers }) => ({
          items: items.filter((item) => item.sku !== sku),
          offers: offers.filter((offer) => offer.sku !== sku),
        }));

      const bindingOf = "(SELECT binding_id FROM channels_ebay_seller_bindings WHERE account_id=$1)";
      /** The seller asks for a check, as soon after another as they like. */
      const checks = async (side: Side, seller: string, value: unknown) => {
        await side.channels.query(
          "DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id=" + bindingOf,
          ["acc_" + seller],
        );
        await presses(side, seller, value);
      };
      const presses = (side: Side, seller: string, value: unknown) =>
        services(side).ebaySellerSetup!.listingMatches(targetOf(seller), { context: context("acc_" + seller), value });
      const asks = async (seller: string, value: unknown) => {
        await again();
        await timed(inc, () => checks(inc, seller, value));
        await copy();
      };
      /** The seller asks for what they sell here to be listed on eBay. */
      const wants = async (seller: string, listings: "ready" | "refused" | readonly string[] = "ready") => {
        const target = targetOf(seller);
        await again();
        await timed(inc, () =>
          services(inc).ebayNewListings.newListings(target, {
            context: context(target.accountId),
            value: {
              listings: typeof listings === "string" ? listings : listings.map((card) => listingIn(seller, card)),
            },
          }),
        );
        await copy();
      };
      type Shown = Readonly<{
        title: string;
        status: string;
        blocker?: string;
        leaveKey: string | null;
        dismissKey: string | null;
        choices: readonly { key: string }[];
      }>;
      type ShownElsewhere = Readonly<{
        title: string;
        match: string;
        blocker: string | null;
        adoptKey: string | null;
        dismissKey: string | null;
      }>;
      type Screen = Readonly<{
        proof: string;
        rows: readonly Shown[];
        unknown: number;
        priceChanges: number;
        quantityChanges: number;
        held: boolean;
        legacy: Readonly<{ census: string; rows: readonly ShownElsewhere[] }>;
        adoption?: MoveResult;
      }>;
      type Ended = Readonly<{ state: "failed"; reason: string; confirmationFailed: boolean }>;
      const checkOf = async ({ channels: db }: Side, seller: string) =>
        (
          await all(db, "SELECT * FROM channels_ebay_listing_checks WHERE binding_id=" + bindingOf, ["acc_" + seller])
        )[0];
      /** The last answer of a check, which a seller goes by. */
      const screenOf = async (seller: string) => {
        const result = (await checkOf(inc, seller))?.result as Screen | Ended | null;
        if (!result || "state" in result) throw new Error("no answer for " + seller);
        return result;
      };

      /** Nothing else is due but what these sellers wait for. */
      const again = async (...some: readonly string[]) => {
        const values = [
          new Date(Date.now() - second),
          new Date(Date.now() + day),
          some.map((seller) => "acc_" + seller),
        ];
        const due = " SET due_at=CASE WHEN account_id=ANY($3) THEN $1::timestamptz ELSE $2::timestamptz END WHERE ";
        await onBoth("UPDATE channels_ebay_listing_checks" + due + "state='checking'", values);
        await onBoth("UPDATE channels_ebay_new_listings" + due + "due_at IS NOT NULL", values);
      };

      type Wrong = Readonly<{ item: string; key: string; reason: "missing" | "unusable" }>;
      /** What the last check of the seller's setup found wrong with it, and what it came to. */
      const found = async (
        side: Side,
        seller: string,
        problems: readonly Wrong[],
        result = problems.length ? "attention-required" : "current",
      ) => {
        const { accountId, connectionId } = targetOf(seller);
        const eligibility = {
          schemaVersion: "ChannelSellerSetupEligibility/v1",
          connectionId,
          setupGeneration: 1,
          scheduleGeneration: 1,
          result,
          eligible: result === "current",
          observedAt: ago(100).toISOString(),
          ...(problems.length ? { problems } : {}),
        };
        await side.channels.query(
          "INSERT INTO channels_ebay_setup_lifecycle (connection_id) VALUES ($1) ON CONFLICT DO NOTHING",
          [connectionId],
        );
        await side.channels.query(
          `INSERT INTO channels_ebay_setup_cycles
            (connection_id,setup_generation,account_id,selected_at,policy_revision,due_at,eligibility)
            VALUES ($1,1,$2,$3,'fallback',$3,$4) ON CONFLICT (connection_id,setup_generation) DO UPDATE SET eligibility=EXCLUDED.eligibility`,
          [connectionId, accountId, ago(100), JSON.stringify(eligibility)],
        );
      };

      const parts = (...some: readonly unknown[]) => some.filter(Boolean).join(" ");
      const short = (what: string, lines: readonly string[]) =>
        lines.length > 14 ? lines.length + " " + what : lines.join(", ");
      const told = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
        (await all(db, sql, values)).map((row) => String(row.is));
      /** When something is due, by the last pass of its side. */
      const dueIn = (side: Side, at: unknown) => {
        const [start, end] = passes.get(side)!.at(-1)!;
        const due = (at as Date).getTime();
        const distance = distances.find((distance) => due >= start - 5 + distance && due <= end + 5 + distance);
        return distance === undefined ? (due > end ? "due later" : "due") : "due in " + distance / second + " s";
      };
      /** A confirmation that failed leaves the list it was given on, beside why it failed. */
      const answered = (result: Screen | Ended | (Screen & Ended)) => {
        const failed =
          "state" in result ? [result.reason + (result.confirmationFailed ? " so not confirmed" : "")] : [];
        if (!("rows" in result)) return failed;
        const { rows, legacy, adoption, unknown, priceChanges, quantityChanges, held, proof } = result;
        return [
          ...failed,
          short(
            "rows",
            rows.map(({ title, status, blocker, choices }) => parts(title, status, blocker, choices.length)),
          ),
          parts(
            unknown && unknown + " unknown",
            priceChanges && priceChanges + " price",
            quantityChanges && quantityChanges + " quantity",
            held ? "held" : "free",
            legacy.census === "complete" ? "" : legacy.census,
          ),
          short(
            "elsewhere",
            legacy.rows.map(({ title, match, blocker }) => parts(title, match, blocker ?? "movable")),
          ),
          adoption
            ? [
                "moved " + adoption.moved,
                ...adoption.refused.map((one) => parts("not", one.title, one.errorId)),
                ...adoption.unclear.map((one) => "unclear " + one.title),
                ...(adoption.left.length ? [adoption.left.length + " left"] : []),
              ].join(", ")
            : "",
          proof ? "" : "nothing to confirm",
        ];
      };
      /** How far a move got that eBay is still asked for, or read again after. */
      const underway = (request: unknown) => {
        const move = (request as { move?: ListingMove } | null)?.move;
        if (!move) return "";
        const { sent, moved, refused, unclear, stopped, looks } = move;
        const counts = Object.entries({ sent, moved, refused, unclear }).map(
          ([of, ids]) => ids.length && ids.length + " " + of,
        );
        return parts("of", move.listings.length, ...counts, stopped && "stopped", looks && "look " + looks);
      };
      /** How a seller's check, what they want listed and what counts as a sale stand. */
      const stands = async (side: Side, seller: string) => {
        const { accountId, connectionId } = targetOf(seller);
        const { channels: db } = side;
        const check = await checkOf(side, seller);
        const budget = await told(
          db,
          `SELECT string_agg(used||' of '||calls,'+' ORDER BY reserved_at) AS is FROM channels_ebay_listing_census_reservations
            WHERE binding_id=${bindingOf} HAVING count(*)>0`,
          [accountId],
        );
        const wanted = await all(
          db,
          "SELECT * FROM channels_ebay_new_listings WHERE connection_id=$1 ORDER BY listing_id",
          [connectionId],
        );
        const waits = wanted.map(({ listing_id, due_at, attempts, publishing_at, reason, message }) =>
          parts(
            String(listing_id).split("_").at(-1),
            due_at ? "tried " + attempts + ", " + dueIn(side, due_at) : reason,
            message && "(" + message + ")",
            publishing_at && "publishing",
          ),
        );
        const sales = await told(
          db,
          `SELECT external_listing_id||' sold '||sold_base||CASE WHEN ended_at IS NOT NULL THEN ' ended' ELSE '' END AS is
            FROM channels_ebay_sale_links WHERE connection_id=$1 ORDER BY 1`,
          [connectionId],
        );
        return [
          check
            ? parts(
                check.state,
                check.checked + " of " + (check.total ?? "?"),
                check.state === "checking" && "tried " + check.attempts + ", " + dueIn(side, check.due_at),
                check.restarts && "restarted " + check.restarts,
              )
            : "",
          underway(check?.request),
          ...(check?.result ? answered(check.result as Screen | Ended) : []),
          budget.length ? "calls " + budget.join() : "",
          waits.length ? "wanted: " + short("listings", waits) : "",
          sales.length ? "counts: " + short("sales", sales) : "",
        ];
      };

      const position = async (db: PgQueryable) =>
        (await told(db, "SELECT coalesce(max(global_position),0)::text AS is FROM event_store_events"))[0]!;
      /** What Channels said since. */
      const happened = async ({ channels: db }: Side, from: string) => {
        const events = await all(
          db,
          "SELECT event_type AS type,payload FROM event_store_events WHERE global_position>$1::bigint ORDER BY global_position",
          [from],
        );
        return short(
          "events",
          events.map(({ type, payload }) => {
            const says = payload as Record<string, unknown>;
            if (type === "channels.channel-listing.existing-managed") return "managed " + says.externalListingId;
            if (type === "channels.channel-listing.existing-ended") return "ended " + says.externalListingId;
            if (type !== "channels.ebay-listing-scan.completed")
              return String(type).replace(/^channels\.(?:ebay-listing-)?/u, "");
            const assigned = says.assigned as { managed: boolean }[];
            const adopted = (says.adopted as string[] | undefined)?.length;
            const managed = assigned.filter((link) => link.managed).length;
            return parts(
              "scan of",
              assigned.length,
              "with",
              managed || "none",
              "managed",
              adopted && adopted + " moved",
            );
          }),
        );
      };
      const comeDue = () =>
        native.control.query(
          `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
            WHERE runner_name=$1 AND next_run_at>now()`,
          [job],
        );
      const said: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        said.push(tag + "=" + receipt.filter(Boolean).join(" | "));
        console.info(said.at(-1));
      };
      /** What each seller has at eBay, in no order. */
      const kinds = (shops: ReturnType<Ebay["shops"]>) =>
        [...shops]
          .flatMap(([seller, shop]) =>
            Object.entries(shop).flatMap(([kind, rows]) =>
              (rows as readonly unknown[]).map((row) => [seller, kind, JSON.stringify(row)].join(" ")),
            ),
          )
          .sort();

      await withProbe(config, passwords, ebay, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        // The order of a request's headers says nothing.
        const texts = (asked: readonly EbayAsked[]) =>
          arranged(asked).map(({ about, headers, body }) =>
            [about, JSON.stringify(Object.entries(headers).sort()), body].join(" "),
          );
        /** What happens to a side while its job runs. */
        type Happens = (side: Side, run: () => Promise<string>) => Promise<string>;
        const nothing: Happens = (_, run) => run();
        const unneeded: string[] = [];
        /** The native job's pass. The worker leaves one out when nothing waits, so whatever it takes up was found. */
        const runs = async (tag: string, host: Host, happens: Happens) => {
          const waits = (await all(native.channels, ebayListingChecksWaitingSql)).length > 0;
          const ran = await timed(native, () => happens(native, () => probe(host)));
          const idle = ran.startsWith("ran 0 ") || ran.startsWith("not due") || ran === "contended";
          expect(waits || idle, tag).toBe(true);
          if (waits && idle) unneeded.push(tag);
          return ran;
        };
        /** The native job and the incumbent's over the same rows, and eBay as each finds it. */
        const pass = async (
          tag: string,
          seller: string | readonly string[] = [],
          host: Host = {},
          happens = nothing,
        ) => {
          await comeDue();
          const from = await position(native.channels);
          const known = ebay.shops();
          const ran = await runs(tag, host, happens);
          const asked = ebay.asked();
          const after = kinds(ebay.shops());
          ebay.restore(known);
          const processed = await timed(inc, () => happens(inc, () => incumbent(inc, host)));
          const askedToo = ebay.asked();
          alike(tag + " requests", [texts(asked), texts(askedToo)], [passes.get(native)!, passes.get(inc)!]);
          expect(kinds(ebay.shops()), tag).toEqual(after);
          const [ours, theirs] = [await kept(native), await kept(inc)];
          alike(tag, [ours, theirs], [passes.get(native)!, passes.get(inc)!]);
          expect(ours.join("\n"), tag).not.toMatch(secrets);
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(
            tag,
            ran,
            await schedule(native.control),
            sought(asked),
            processed,
            ...about,
            await happened(native, from),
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
          const from = await position(native.channels);
          const ran = await runs(tag, host, happens);
          const asked = ebay.asked();
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(tag, ran, await schedule(native.control), sought(asked), ...about, await happened(native, from));
          return asked;
        };
        const scans = async (tag: string, seller: string, happens = nothing) => {
          await asks(seller, { intent: "scan" });
          return pass(tag, seller, {}, happens);
        };
        /** The seller has every match managed here, as they were last shown them. */
        const manages = async (tag: string, seller: string, happens = nothing) => {
          await asks(seller, { intent: "manage", proof: (await screenOf(seller)).proof, choices: [] });
          return pass(tag, seller, {}, happens);
        };
        /** Pass after pass until the seller's check has ended, as one that moves listings takes several. */
        const finishes = async (
          run: typeof alone,
          tag: string,
          seller: string,
          before: (pass: number) => unknown = () => undefined,
        ) => {
          const asked: EbayAsked[] = [];
          for (let n = 1; ; n += 1) {
            if (n > 20) throw new Error(tag + " does not end");
            await before(n);
            asked.push(...(await run(n === 1 ? tag : tag + "-" + n, seller)));
            if ((await checkOf(native, seller))?.state !== "checking") return asked;
            await again(seller);
          }
        };
        /** The seller asks for every listing to be moved that may be. */
        const moves = async (seller: string) => {
          const { proof, legacy } = await screenOf(seller);
          const choices = legacy.rows.flatMap(({ adoptKey }) => adoptKey ?? []);
          await asks(seller, { intent: "adopt", proof, choices, confirm: true });
        };
        /** Somebody pauses the seller's Connection, or resumes it. */
        const turned = async (side: Side, seller: string, to: "paused" | "resumed") => {
          const { accountId, connectionId } = targetOf(seller);
          const store = createPostgresEventStore({ pool: side.channels });
          const streamId = "channels.connection-" + connectionId;
          const known = await store.readStream({ streamId });
          await store.appendToStream({
            streamId,
            expectedVersion: known.at(-1)!.streamVersion,
            context: context(accountId),
            events: [{ eventType: "channels.connection." + to, payload: { connectionId } }],
          });
          await folded(side, connectionId, known.length);
        };
        /** Script answers that come one after another, whichever was asked for first. */
        const inTurn = (keys: readonly string[]) =>
          Object.fromEntries(
            keys.map((key, n) => [
              key,
              [{ first: () => new Promise((resolve) => setTimeout(resolve, (n + 1) * 200)) }],
            ]),
          );

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await copy();
        await pass("a-nobody");
        note("a-not-due", await probe());
        await connected("a");
        await stocks("a", "card", { epid: "1000" });
        lists("a", "card", { epid: "1000" });
        await asks("a", { intent: "scan" });
        // Without an eBay application a check waits here. The incumbent counts a try, and three of them end it.
        await alone("a-without-an-application", "a", { application: false });
        note(
          "a-incumbent-without-one",
          await timed(inc, () => incumbent(inc, { application: false })),
          ...(await stands(inc, "a")),
        );
        await copy();
        await again("a");
        await pass("a-with-one", "a");
        console.info("a: the schedule");

        // What eBay has is compared with what the seller has here, and they settle what stays open.
        await connected("b");
        for (const [card, given] of Object.entries<Stocks>({
          product: { epid: "2001" },
          sku: {},
          exact: { price: "9.00", there: "15.00" },
          dearer: { epid: "2002", price: "17.50" },
          fewer: { epid: "2003", total: 3 },
          twin: { epid: "2004" },
          slab: { slab: "81234567" },
          worn: { epid: "2005" },
          late: { epid: "2006" },
          later: {},
          outside: { epid: "2007" },
          odd: { epid: "2008" },
        }))
          await stocks("b", card, given);
        await stocks("b", "brother", { of: "twin" });
        lists("b", "product", { epid: "2001" });
        lists("b", "sku");
        lists("b", "exact", { sku: itemIn("b", "exact") });
        lists("b", "dearer", { epid: "2002" });
        lists("b", "fewer", { epid: "2003" });
        lists("b", "twin", { epid: "2004" });
        const slabbed = (certificate: string, company = "275010", points = "275020") => ({
          condition: "LIKE_NEW",
          conditionDescriptors: [
            { name: "27501", values: [company] },
            { name: "27502", values: [points] },
            { name: "27503", additionalInfo: certificate },
          ],
        });
        const slabElsewhere = (listingId: string, title: string, certificate: string, made: Made) => {
          const descriptor = (id: string, value: string | null, additionalInformation: string | null) => ({
            conditionDescriptor: { conditionDescriptorId: id },
            conditionDescriptorValues: value === null ? null : [{ conditionDescriptorValueId: value }],
            additionalInformation,
          });
          const conditionDescriptors = [
            descriptor("27501", "275010", null),
            descriptor("27502", "275020", null),
            descriptor("27503", null, certificate),
          ];
          return elsewhere(listingId, title, made, {
            sellerProduct: { title, itemCondition: { conditionDescriptors } },
          });
        };
        lists("b", "slab", { sku: "PSA-1", item: slabbed("8123 4567") });
        lists("b", "worn", {
          epid: "2005",
          item: { conditionDescriptors: [{ name: "40001", values: ["400016"] }] },
        });
        lists("b", "stranger", { sku: "NOT-FROM-HERE" });
        lists("b", "missing", { sku: "MISSING", epid: "2999" });
        lists("b", "auction", { sku: "AUCTION", epid: "2998", offer: { format: "AUCTION" } });
        listsElsewhere(
          "b",
          elsewhere("110", "late", { sku: "LATE", epid: "2006" }),
          elsewhere("111", "later", { sku: skuIn("b", "later") }),
          elsewhere("112", "outside", { epid: "2007" }),
          elsewhere("113", "odd", { sku: "ODD", epid: "2008", quantity: 4 }),
          elsewhere(
            "114",
            "bid",
            { sku: "BID", epid: "2997" },
            { listingTerms: { listingFormat: "AUCTION", lotSize: null } },
          ),
          elsewhere("115", "several", [{ sku: "S-1" }, { sku: "S-2", epid: "2996" }]),
          elsewhere("116", "same", { sku: "SAME", epid: "2001" }),
          elsewhere("117", "stranger", { sku: "NOBODY" }),
        );
        await scans("b-scan", "b");
        await scans("b-scan-again", "b");
        const { proof, rows: shown } = await screenOf("b");
        const row = (title: string) => shown.find((one) => one.title === title + " on eBay")!;
        await asks("b", {
          intent: "review",
          proof,
          choices: [
            row("twin").choices[0]!.key,
            row("fewer").leaveKey,
            row("worn").leaveKey,
            row("missing").leaveKey,
          ].filter(Boolean),
          confirmUnknown: true,
        });
        await pass("b-reviewed", "b");
        // Orders of before the count began that waited for its listing are settled by it.
        await inc.channels.query(
          `INSERT INTO channels_ebay_order_lines
            (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,quantity,unit_price_amount,sold_at,state,detail)
            SELECT $1,'order-'||n,'line-'||n,'acc_b','listing-'||$2,NULL,1,'15.00',CASE n WHEN 3 THEN now()+interval '1 day' ELSE $3::timestamptz END,
              CASE n WHEN 2 THEN 'recorded' ELSE 'unmapped' END,CASE n WHEN 2 THEN NULL ELSE 'sku-missing' END
            FROM generate_series(1,3) n`,
          [targetOf("b").connectionId, skuIn("b", "sku"), ago(90)],
        );
        await inc.channels.query(
          `INSERT INTO channel_order_attention (account_id,connection_id,order_reference,reason,generation,affected_lines,opened_at)
            SELECT 'acc_b',$1,'order-'||n,'channel-order-unmapped',1,'[]',$2 FROM generate_series(1,3) n`,
          [targetOf("b").connectionId, ago(80)],
        );
        await manages("b-managed", "b");
        note(
          "b-orders",
          ...(await told(
            native.channels,
            "SELECT order_id||' '||state AS is FROM channels_ebay_order_lines ORDER BY 1",
          )),
          ...(await told(
            native.channels,
            "SELECT 'asks: '||order_reference AS is FROM channel_order_attention WHERE resolved_at IS NULL ORDER BY 1",
          )),
        );
        await moves("b");
        await finishes(pass, "b-moved", "b");
        await scans("b-moved-scan", "b");
        await manages("b-moved-managed", "b");
        // A managed listing keeps its place while its price and stock change, and its end is seen.
        ebay.has("b", ({ offers }) => ({
          offers: offers.map((offer) =>
            offer.sku === skuIn("b", "sku")
              ? {
                  ...offer,
                  availableQuantity: 0,
                  listing: { ...(offer.listing as Row), listingStatus: "OUT_OF_STOCK" },
                }
              : offer,
          ),
        }));
        ends("b", skuIn("b", "product"));
        await scans("b-ended", "b");
        // Nothing is left to approve.
        await asks("b", { intent: "manage", proof: (await screenOf("b")).proof, choices: [] });
        await pass("b-managed-in-vain", "b");
        console.info("b: matches");

        // eBay moves a listing once, so what it answers is all that is ever known of a move.
        const movable = async (seller: string, listings: readonly string[]) => {
          await connected(seller);
          for (const listingId of listings) await stocks(seller, listingId);
          listsElsewhere(seller, ...listings.map((id) => elsewhere(id, id, { sku: skuIn(seller, id) })));
          await asks(seller, { intent: "scan" });
          await timed(inc, () => incumbent(inc));
          await ebay.asked();
        };
        const movers = async (seller: string, listings: readonly string[]) => {
          await movable(seller, listings);
          await moves(seller);
        };
        const numbered = (from: number, count: number) => Array.from({ length: count }, (_, n) => String(from + n));
        const refusal = (errorId: number, longMessage: string) => ({ errors: [{ errorId, longMessage }] });
        await movers("c-some", ["301", "302", "fixed-303", "304", "305", "306", "fixed-307"]);
        await finishes(pass, "c-some", "c-some");
        await movers("c-denied", ["311", "312"]);
        ebay.refuses("move c-denied", 400, refusal(25709, "Invalid value."));
        await finishes(pass, "c-denied", "c-denied");
        await movers("c-limited", ["321", "322", "323", "324", "325", "326"]);
        ebay.refuses("move c-limited", 429, {}, ({ said }) => (said.requests as unknown[]).length === 1);
        await finishes(pass, "c-limited", "c-limited");
        await movers("c-lost", ["331"]);
        ebay.says({ "move c-lost": [{ hangsUp: true }] });
        await finishes(pass, "c-lost", "c-lost");
        ebay.says({});
        await scans("c-lost-scan", "c-lost");
        await movers("c-odd", ["341", "342"]);
        ebay.refuses("move c-odd", 200, { responses: [{ listingId: "341", statusCode: 200 }] });
        await finishes(pass, "c-odd", "c-odd");
        await movers("c-failed", ["351"]);
        ebay.refuses("move c-failed", 503, "Service Unavailable");
        await finishes(pass, "c-failed", "c-failed");
        await movers("c-paused", ["361"]);
        ebay.says({ "move c-paused": [{ first: () => turned(asking, "c-paused", "paused") }] });
        await finishes(pass, "c-paused", "c-paused");
        ebay.says({});
        // eBay's answer accounts for every listing, though not in the words it documents.
        await movers("c-split", ["371", "372"]);
        const sold = [{ sku: skuIn("c-split", "372"), offerId: 9372 }];
        ebay.refuses("move c-split", 400, {
          responses: [
            { listingId: "371", statusCode: 400, ...refusal(25718, "Not eligible.") },
            { listingId: 372, statusCode: 201, warnings: [{ errorId: 25401 }], inventoryItems: sold },
          ],
        });
        await finishes(pass, "c-split", "c-split");
        await movers("c-short", ["375"]);
        ebay.refuses("move c-short", 200, { responses: [{ inventoryItems: [{ offerId: "offer-375" }] }] });
        await finishes(pass, "c-short", "c-short");
        /** eBay did move it and still names it among the seller's listings, but nobody was told so. */
        const movesUnheard = (seller: string, id: string) =>
          ebay.has(seller, ({ items, offers }) => ({
            items: [...items, itemOf(skuIn(seller, id), null, id)],
            offers: [
              ...offers,
              offerOf(skuIn(seller, id), {
                merchantLocationKey: "made-for-the-move",
                listing: { listingId: id, listingStatus: "ACTIVE", soldQuantity: 0 },
              }),
            ],
          }));
        const unclear: Readonly<Record<string, readonly [status: number, gives: unknown]>> = {
          "c-unread": [200, { unexpected: true }],
          "c-beside": [207, { responses: [{ listingId: "381", statusCode: 500 }] }],
        };
        for (const [seller, [status, gives]] of Object.entries(unclear)) {
          await movers(seller, ["381"]);
          ebay.refuses("move " + seller, status, gives);
          await finishes(pass, seller, seller);
          movesUnheard(seller, "381");
          // It has the item, and says that no such offer exists: the copy stays held.
          ebay.refuses("offers " + skuIn(seller, "381"), 404, refusal(25713, "This offer is not available."));
          await scans(seller + "-no-offer", seller);
          ebay.refuses("offers " + skuIn(seller, "381"));
          await scans(seller + "-found", seller);
          // Now that it is linked, only a whole list says that the offer is gone.
          ebay.refuses("offers " + skuIn(seller, "381"), 404, refusal(25713, "This offer is not available."));
          await scans(seller + "-gone", seller);
        }
        // The next listings are asked for after an answer nobody heard, and eBay did move the first.
        await movers("c-hung", numbered(3001, 6));
        await finishes(pass, "c-hung", "c-hung", (n) =>
          ebay.says(n === 2 ? { "move c-hung": [{ hangsUp: true }] } : {}),
        );
        // After a second answer that says nothing the rest is left.
        await movers("c-twice", numbered(3011, 11));
        ebay.refuses("move c-twice", 503, {});
        await finishes(pass, "c-twice", "c-twice");
        // eBay's limit needs no body.
        await movers("c-bodiless", numbered(3031, 2));
        ebay.refuses("move c-bodiless", 429);
        await finishes(pass, "c-bodiless", "c-bodiless");
        // The Inventory API shows what moved only when it is asked again, or never.
        await movers("c-late", ["391"]);
        let late: Shop | undefined;
        await finishes(pass, "c-late", "c-late", (n) => {
          if (n === 4) {
            late = ebay.shops().get("c-late");
            ebay.has("c-late", () => ({ items: [], offers: [] }));
          }
          if (n === 5) ebay.has("c-late", () => late!);
        });
        await movers("c-nowhere", ["392"]);
        await finishes(pass, "c-nowhere", "c-nowhere", (n) => {
          if (n === 4) ebay.has("c-nowhere", () => ({ items: [], offers: [] }));
        });
        await scans("c-nowhere-scan", "c-nowhere");
        /** The seller's access token is renewed. */
        const renewed = async (seller: string) => {
          const account = "acc_" + seller;
          const { connectionId } = targetOf(seller);
          const version = async () =>
            (
              await all(
                inc.channels,
                "SELECT token_generation FROM channels_connection_credentials WHERE connection_id=$1",
                [connectionId],
              )
            )[0]!.token_generation;
          const before = await version();
          ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
          const ebayConnection = services(inc).ebayConnection!;
          const { authorizationUrl } = await ebayConnection.start(account, true, connectionId);
          const state = new URL(authorizationUrl).searchParams.get("state")!;
          await ebayConnection.callback(account, state, "code", context(account));
          expect(await version()).not.toEqual(before);
          await copy();
        };
        // What the seller saw stays true, and a move goes on.
        await movable("c-renewed", numbered(3041, 6));
        await renewed("c-renewed");
        await moves("c-renewed");
        await finishes(pass, "c-renewed", "c-renewed", (n) => (n === 3 ? renewed("c-renewed") : undefined));
        // A worker of an earlier release asked eBay for all of it, and nobody knows what came of that.
        await movers("c-earlier", ["393"]);
        await onBoth(
          `UPDATE channels_ebay_listing_checks SET request=request||'{"moving":true}' WHERE state='checking' AND account_id=$1`,
          ["acc_c-earlier"],
        );
        await finishes(pass, "c-earlier", "c-earlier");
        console.info("c: moves");

        // eBay counts its pages, writes its ids as numbers and leaves out what it documents.
        await connected("c-read");
        ebay.counted.add("c-read");
        ebay.has("c-read", () => ({
          items: Array.from({ length: 200 }, (_, n) => itemOf("NOT-FOR-SALE-" + n, null, "nothing " + n)),
        }));
        for (const [card, given] of Object.entries<Stocks>({
          number: {},
          none: {},
          zero: {},
          several: {},
          partly: {},
          abroad: { slab: "71234567" },
          nameless: { slab: "71234568" },
        }))
          await stocks("c-read", card, given);
        lists("c-read", "number", { offer: { offerId: 9001, listing: { listingId: 9002, listingStatus: "ACTIVE" } } });
        lists("c-read", "none", { offer: { lotSize: null } });
        lists("c-read", "zero", { offer: { lotSize: 0 } });
        lists("c-read", "several", { offer: { lotSize: 2 } });
        lists("c-read", "partly", {
          item: { conditionDescriptors: [{ name: "40001", values: ["400010"] }, { name: "40002" }] },
        });
        // A slab is known by its certificate, wherever eBay says that it ships from.
        const away = { merchantLocationKey: "made-by-ebay" };
        lists("c-read", "abroad", { item: slabbed("71234567"), offer: away });
        lists("c-read", "nameless", { item: slabbed(""), offer: away });
        await scans("c-read", "c-read");

        // What the Inventory API leaves out of a card made elsewhere and moved is in the listing search.
        await connected("c-bare");
        const card = (condition: string, quantity: unknown, more: Row = {}) => ({
          condition,
          conditionDescriptors: undefined,
          availability: { shipToLocationAvailability: { quantity } },
          ...more,
        });
        const unsaid = { availableQuantity: undefined };
        const numberless = slabbed("").conditionDescriptors.slice(0, 2);
        const bare: Readonly<Record<string, readonly [given: Stocks, item: Row, offer: Row]>> = {
          moved: [{ slab: "73000001" }, card("LIKE_NEW", 1), unsaid],
          raw: [{}, card("USED_VERY_GOOD", 1), unsaid],
          numberless: [{ slab: "73000003" }, card("LIKE_NEW", 1, { conditionDescriptors: numberless }), unsaid],
          fewer: [{}, card("USED_VERY_GOOD", 1), { availableQuantity: 3 }],
          unread: [{}, card("USED_VERY_GOOD", 1), { availableQuantity: "1" }],
          uncounted: [{}, card("USED_VERY_GOOD", undefined), unsaid],
          unsearched: [{ slab: "73000007" }, card("LIKE_NEW", 1), unsaid],
          renamed: [{ slab: "73000008" }, card("LIKE_NEW", 1), unsaid],
          unlike: [{ slab: "73000009" }, card("USED_VERY_GOOD", 1), unsaid],
          unsure: [{ slab: "73000010" }, card("LIKE_NEW", 1), unsaid],
          two: [{ slab: "73000011" }, card("LIKE_NEW", 2), unsaid],
          sealed: [{}, card("NEW", 1), unsaid],
        };
        for (const [name, [given, item, offer]] of Object.entries(bare)) {
          await stocks("c-bare", name, given);
          lists("c-bare", name, { item, offer });
        }
        const searched = (name: string, certificate?: string, sku = skuIn("c-bare", name)) => {
          const listingId = "listing-" + skuIn("c-bare", name);
          return certificate === undefined
            ? elsewhere(listingId, name, { sku })
            : slabElsewhere(listingId, name, certificate, { sku });
        };
        listsElsewhere(
          "c-bare",
          searched("moved", "7300 0001"),
          searched("raw"),
          searched("numberless", "73000003"),
          searched("fewer"),
          searched("unread"),
          searched("uncounted"),
          searched("renamed", "73000008", "ANOTHER"),
          searched("unlike", "73000009"),
          searched("unsure", "N/A"),
          searched("two", "73000011"),
        );
        await scans("c-bare", "c-bare");
        await manages("c-bare-managed", "c-bare");
        // What the seller confirmed stays theirs to update, whatever the search has of it later.
        ebay.has("c-bare", () => ({ elsewhere: [] }));
        await scans("c-bare-unsearched", "c-bare");

        // eBay calls AGS and FCG "Other", so the title, or the search's where there is none, says which.
        await connected("c-other");
        type Graded = readonly [grader: "rcg" | "ags" | "fcg", company?: string, title?: string];
        const others: Readonly<Record<string, Graded>> = {
          ags: ["ags"],
          fcg: ["ags"],
          open: ["fcg"],
          rcg: ["rcg", "2750117"],
          found: ["fcg", undefined, "found FCG 9"],
          lost: ["fcg", undefined, "lost AGS 9"],
        };
        for (const [at, [name, [grader, company = "2750123", title]]] of Object.entries(others).entries()) {
          const certificate = String(74_000_001 + at);
          await stocks("c-other", name, { slab: certificate, grader });
          const unnamed = title === undefined ? {} : { product: {} };
          lists("c-other", name, { item: { ...slabbed(certificate, company, "275022"), ...unnamed } });
          const sku = skuIn("c-other", name);
          if (title) listsElsewhere("c-other", elsewhere("listing-" + sku, title, { sku }));
        }
        await scans("c-other", "c-other");

        // A quantity that the Inventory API leaves out is the search's only when that shows exactly one.
        await connected("c-count");
        const countless = (condition: string, more?: Row) => card(condition, undefined, more);
        const counts = (name: string, soldQuantity?: number) => ({
          ...unsaid,
          listing: { listingId: "listing-" + skuIn("c-count", name), listingStatus: "ACTIVE", soldQuantity },
        });
        const counted: Readonly<Record<string, readonly [given: Stocks, item: Row, offer: Row]>> = {
          one: [{ slab: "73000021" }, countless("LIKE_NEW"), unsaid],
          sold: [{ slab: "73000022" }, countless("LIKE_NEW"), counts("sold", 1)],
          silent: [{ slab: "73000023" }, countless("LIKE_NEW"), counts("silent")],
          resold: [{}, countless("USED_VERY_GOOD"), counts("resold", 1)],
          many: [{}, countless("USED_VERY_GOOD"), unsaid],
          pair: [{}, countless("USED_VERY_GOOD"), unsaid],
          other: [{}, countless("USED_VERY_GOOD"), unsaid],
          mixed: [{}, countless("USED_VERY_GOOD", { availability: "none" }), unsaid],
        };
        for (const [name, [given, item, offer]] of Object.entries(counted)) {
          await stocks("c-count", name, given);
          lists("c-count", name, { item, offer });
        }
        const shows = (name: string, ...made: readonly Made[]) => {
          const sku = skuIn("c-count", name);
          return elsewhere("listing-" + sku, name, made.length ? made : { sku });
        };
        const showsSlab = (name: string, certificate: string) => {
          const sku = skuIn("c-count", name);
          return slabElsewhere("listing-" + sku, name, certificate, { sku });
        };
        listsElsewhere(
          "c-count",
          showsSlab("one", "73000021"),
          showsSlab("sold", "73000022"),
          showsSlab("silent", "73000023"),
          shows("resold"),
          shows("many", { sku: skuIn("c-count", "many"), quantity: 2 }),
          shows("pair", { sku: skuIn("c-count", "pair") }, { sku: "SECOND" }),
          shows("other", { sku: "OTHER" }),
          shows("mixed"),
        );
        await scans("c-count", "c-count");

        // A title that the Inventory API leaves out, or that can't be shown, is the search's.
        await connected("c-title");
        const naming: Readonly<Record<string, readonly [own: Row | undefined, found?: string | null]>> = {
          garbled: [{ product: { title: "garbled\t" } }, "garbled found"],
          lone: [{ product: {} }],
          nameless: [{ product: {} }, null],
          titled: [undefined, "titled found"],
          untitled: [{ product: {} }, "untitled found"],
        };
        for (const [name, [item, found]] of Object.entries(naming)) {
          await stocks("c-title", name);
          lists("c-title", name, { item });
          const sku = skuIn("c-title", name);
          const unnamed = { sellerProduct: { title: null, itemCondition: null } };
          if (found !== undefined)
            listsElsewhere("c-title", elsewhere("listing-" + sku, found ?? "", { sku }, found === null ? unnamed : {}));
        }
        await scans("c-title", "c-title");
        // Without the search there is none.
        await connected("c-untold", { lacks: "listingCensus" });
        await stocks("c-untold", "card");
        lists("c-untold", "card", { item: { product: {} } });
        await scans("c-untold", "c-untold");
        // The seller answers for each unknown listing, and again once the only title they saw of it is another.
        await connected("c-unknown");
        for (const [n, name] of ["first", "second"].entries()) {
          const sku = "N-" + (n + 1);
          lists("c-unknown", name, { sku, item: { product: {} } });
          listsElsewhere("c-unknown", elsewhere("listing-" + sku, name + " found", { sku }));
        }
        listsElsewhere("c-unknown", elsewhere("920", "third", { sku: "NOBODY" }));
        const answers = async (tag: string, keys: readonly (string | null)[]) => {
          const { proof } = await screenOf("c-unknown");
          await asks("c-unknown", { intent: "review", proof, choices: keys.filter(Boolean) });
          await pass(tag, "c-unknown");
        };
        await scans("c-unknown", "c-unknown");
        const { rows: unknown, legacy: unknownToo } = await screenOf("c-unknown");
        await answers("c-unknown-two", [unknown[0]!.dismissKey, unknownToo.rows[0]!.dismissKey]);
        ebay.has("c-unknown", (shop) => ({
          elsewhere: shop.elsewhere.map((one) =>
            one.listingId === "listing-N-1" ? elsewhere("listing-N-1", "first renamed", { sku: "N-1" }) : one,
          ),
        }));
        await scans("c-unknown-renamed", "c-unknown");
        await answers(
          "c-unknown-rest",
          (await screenOf("c-unknown")).rows.map((one) => one.dismissKey),
        );
        await answers("c-unknown-late", [unknown[0]!.dismissKey]);
        console.info("c: answers");

        // What changes while a check runs, or since the seller was asked, ends it.
        const simple = async (seller: string, cards: readonly string[] = ["card"], lacks?: Access) => {
          await connected(seller, { lacks });
          for (const card of cards) {
            await stocks(seller, card);
            lists(seller, card);
          }
        };
        await simple("d");
        await scans("d-scan", "d");
        const { proof: before } = await screenOf("d");
        await inc.channels.query(
          "UPDATE channels_inventory_item_facts SET total_quantity=2,item_stream_version=2 WHERE account_id='acc_d'",
        );
        await asks("d", { intent: "manage", proof: before, choices: [] });
        await pass("d-stock-changed", "d");
        const meanwhile: Readonly<Record<string, (seller: string) => Promise<unknown>>> = {
          "d-paused": (seller) => turned(asking, seller, "paused"),
          "d-setup": (seller) => setsUp(asking, seller, 1),
          "d-replaced": async (seller) => {
            // The save has started another check, and the seller who asks for one joins it.
            await setsUp(asking, seller, 1);
            await presses(asking, seller, { intent: "scan" });
          },
          "d-elsewhere": (seller) =>
            asking.channels.query(
              "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL WHERE account_id=$1",
              ["acc_" + seller],
            ),
        };
        for (const [seller, happens] of Object.entries(meanwhile)) {
          await simple(seller);
          ebay.says({ ["items " + seller]: [{ first: () => happens(seller) }] });
          await scans(seller, seller);
          ebay.says({});
        }
        // The check that a save starts is the seller's as much as one they ask for.
        await again("d-setup");
        await pass("d-setup-next", "d-setup");
        await again("d-replaced");
        await pass("d-replaced-next", "d-replaced");
        console.info("d: changes in the middle");

        // eBay fails in each way that it can. A check goes on from what it had read, three times in a row at most.
        const cards = ["one", "two", "three", "four", "five", "six"];
        await simple("e", cards);
        ebay.refuses("offers " + skuIn("e", "five"), 500, {});
        await scans("e-halfway", "e");
        ebay.refuses("offers " + skuIn("e", "five"));
        await again("e");
        await pass("e-resumed", "e");
        ebay.refuses("offers " + skuIn("e", "five"), 500, {});
        await scans("e-again", "e");
        ebay.refuses("offers " + skuIn("e", "five"));
        ends("e", skuIn("e", "six"));
        await again("e");
        await pass("e-changed", "e");
        // What the incumbent had read when it was replaced is read again.
        await simple("e-handed", cards);
        ebay.refuses("offers " + skuIn("e-handed", "five"), 500, {});
        await scans("e-handed", "e-handed");
        ebay.refuses("offers " + skuIn("e-handed", "five"));
        await copy();
        await again("e-handed");
        await alone("e-handed-over", "e-handed");
        await simple("e-down");
        ebay.refuses("items e-down", 503, "Service Unavailable");
        await scans("e-down", "e-down");
        await again("e-down");
        await pass("e-down-again", "e-down");
        await again("e-down");
        await pass("e-down-at-last", "e-down");
        const odd: Readonly<Record<string, readonly [verb: string, status: number, gives: unknown]>> = {
          "e-denied": ["items", 401, {}],
          "e-limited": ["items", 429, {}],
          "e-text": ["items", 200, "nonsense"],
          "e-short": ["items", 200, { total: 2, inventoryItems: [{ sku: "A" }] }],
          "e-unnamed": ["items", 200, { total: 1, inventoryItems: [{ product: {} }] }],
          "e-graphql": ["search", 200, { data: null, errors: [{ message: "Limited." }] }],
          "e-shape": ["search", 200, { data: { sellerListingSearch: { activeListings: { __typename: "Other" } } } }],
          "e-forbidden": ["search", 403, {}],
          "e-census-down": ["search", 502, {}],
          "e-uncounted": [
            "search",
            200,
            {
              data: {
                sellerListingSearch: {
                  activeListings: {
                    __typename: "SellerListings",
                    listings: null,
                    pagination: { nextCursor: null, totalElements: 3 },
                  },
                },
              },
            },
          ],
        };
        for (const [seller, [verb, ...answer]] of Object.entries(odd)) {
          await simple(seller);
          ebay.refuses(verb + " " + seller, ...answer);
          await scans(seller, seller);
        }
        // An offer that eBay's pages left out but that is there has not ended.
        await simple("e-left-out");
        await scans("e-left-out-scan", "e-left-out");
        ebay.has("e-left-out", () => ({ items: [] }));
        await scans("e-left-out", "e-left-out");
        // More than a page of each.
        await connected("e-many");
        await stocks("e-many", "card");
        for (let n = 1; n <= 101; n++) lists("e-many", "many " + n, { sku: "MANY-" + n });
        ebay.paged.set("e-many", 2);
        listsElsewhere("e-many", ...[1, 2, 3, 4, 5].map((n) => elsewhere("50" + n, "more " + n, { sku: "MORE-" + n })));
        const after = (cursor: string) => (asked: Called) =>
          (asked.said.variables as { input: { pagination: { pageCursor?: string } } }).input.pagination.pageCursor ===
          cursor;
        ebay.refuses("search e-many", 500, {}, after("after-4"));
        await scans("e-many", "e-many");
        const expired = {
          data: {
            sellerListingSearch: {
              activeListings: {
                __typename: "SellerListingSearchInvalidInput",
                validationErrors: [{ __typename: "SellerListingSearchInvalidPageCursorError" }],
              },
            },
          },
        };
        ebay.refuses("search e-many", 200, expired, after("after-4"));
        await again("e-many");
        await pass("e-many-expired", "e-many");
        ebay.refuses("search e-many");
        await again("e-many");
        await pass("e-many-read", "e-many");
        // What the seller allowed, and what is left of what may be asked.
        await simple("e-no-census", ["card"], "listingCensus");
        await scans("e-no-census", "e-no-census");
        await simple("e-read-only", ["card"], "inventoryPublication");
        await scans("e-read-only", "e-read-only");
        const running = async (seller: string, change: string) => {
          await simple(seller);
          await asks(seller, { intent: "scan" });
          await inc.channels.query("UPDATE " + change, ["acc_" + seller]);
          await copy();
          await pass(seller, seller);
        };
        const checksOf = "channels_ebay_listing_checks SET ";
        await running(
          "e-spent",
          "channels_ebay_listing_census_reservations SET used=calls WHERE binding_id=" + bindingOf,
        );
        await running("e-restarted", checksOf + "restarts=3 WHERE account_id=$1");
        await running("e-too-late", checksOf + "deadline_at=now()-interval '1 second' WHERE account_id=$1");
        await running("e-tried", checksOf + "attempts=3 WHERE account_id=$1");
        console.info("e: eBay's failures");

        // What the seller has here and not on eBay is listed there once they ask, each card once.
        const selling = async (seller: string, given: Readonly<Record<string, Stocks>>, settings?: false) => {
          await connected(seller, { settings });
          for (const [card, one] of Object.entries(given)) await stocks(seller, card, one);
          await asks(seller, { intent: "scan" });
          await timed(inc, () => incumbent(inc));
          await ebay.asked();
        };
        await selling("f", {
          first: { epid: "6001" },
          second: { total: 3, price: "0.99" },
          third: { slab: "91234567" },
        });
        await wants("f");
        const publishing = (seller: string, names: readonly string[]) =>
          inTurn(names.map((card) => "publish " + skuIn(seller, card)));
        ebay.says(publishing("f", ["first", "second", "third"]));
        await pass("f-listed", "f");
        ebay.says({});
        await scans("f-checked", "f");
        // A card states a condition that eBay has no value for, however long its name is.
        await selling("f-stated", {
          mint: { raw: "mint" },
          pristine: { raw: "pristine" },
          split: { raw: "mint", name: "A".repeat(64) + "\u{1f409}AAA" },
          word: { raw: "mint", name: "A".repeat(90) },
        });
        await wants("f-stated");
        ebay.says(publishing("f-stated", ["mint", "pristine", "split", "word"]));
        await pass("f-stated", "f-stated");
        ebay.says({});
        await scans("f-stated-checked", "f-stated");
        // More of them than are sent at once.
        const lots = Array.from({ length: 8 }, (_, n) => "n" + n);
        await selling("f-many", Object.fromEntries(lots.map((card) => [card, {}])));
        await wants("f-many");
        ebay.says(publishing("f-many", lots));
        await pass("f-many", "f-many");
        ebay.says({});
        // eBay may refuse each step, and the seller may ask again.
        const steps = { offers: {}, store: {}, draft: {}, publish: {} };
        await selling("f-refused", steps);
        await wants("f-refused");
        for (const [n, step] of Object.keys(steps).entries())
          ebay.refuses(
            step + " " + skuIn("f-refused", step),
            400,
            refusal(25000 + n + 2, "eBay does not like the " + step + "."),
          );
        await pass("f-refused", "f-refused");
        for (const step of ["offers", "store", "publish"]) ebay.refuses(step + " " + skuIn("f-refused", step));
        await wants("f-refused", "refused");
        ebay.says(publishing("f-refused", ["offers", "store", "publish"]));
        await pass("f-refused-again", "f-refused");
        ebay.says({});
        // An answer that never came is looked for before anything is sent again.
        await selling("f-lost", { found: {}, hidden: {}, unsent: {} });
        await wants("f-lost");
        ebay.says({
          ["publish " + skuIn("f-lost", "found")]: [{ hangsUp: true }],
          ["publish " + skuIn("f-lost", "hidden")]: [{ hangsUp: true }],
          ["draft " + skuIn("f-lost", "unsent")]: [{ hangsUp: true }],
        });
        await pass("f-lost", "f-lost");
        ebay.says({});
        const hidden = skuIn("f-lost", "hidden");
        ebay.refuses("offers " + hidden, 200, { total: 0, offers: [] });
        await again("f-lost");
        await pass("f-found", "f-lost");
        // Until its last try such a listing is not taken back or sent anew.
        const tries = (seller: string, attempts: number) =>
          onBoth("UPDATE channels_ebay_new_listings SET attempts=$2 WHERE account_id=$1", ["acc_" + seller, attempts]);
        const draft = { ...offerOf(hidden), status: "UNPUBLISHED", listing: undefined };
        ebay.refuses("offers " + hidden, 200, { total: 1, offers: [draft] });
        ebay.refuses("publish " + hidden, 400, refusal(25002, "Try again later."));
        await again("f-lost");
        await pass("f-hidden", "f-lost");
        await tries("f-lost", 11);
        await again("f-lost");
        await pass("f-hidden-to-the-last", "f-lost");
        ebay.refuses("offers " + hidden);
        ebay.refuses("publish " + hidden);
        // While eBay is down each listing waits longer, and at last its owner hears of it.
        await selling("f-down", { card: {} });
        await wants("f-down");
        ebay.refuses("offers " + skuIn("f-down", "card"), 503, {});
        for (const attempts of [0, 1, 4, 5, 10, 11]) {
          await tries("f-down", attempts);
          await again("f-down");
          await pass("f-down-after-" + attempts, "f-down");
        }
        ebay.refuses("offers " + skuIn("f-down", "card"));
        console.info("f: new listings");

        // What a listing says is what is true when it goes on sale.
        const facts = (side: Side, change: string, ...values: readonly unknown[]) =>
          side.channels.query("UPDATE " + change, values);
        const priced = (side: Side, listing: string) =>
          facts(
            side,
            `channels_listing_publication_facts SET price_amount='1.00',channel_prices='{"ebay":"16.00"}',listing_stream_version=2
              WHERE listing_id=$1`,
            listing,
          );
        await selling("g", { sold: {}, changed: {}, drafted: {}, live: {}, card: {} });
        await stocks("g", "same", { of: "card" });
        await wants("g");
        await facts(inc, "channels_inventory_item_facts SET total_quantity=0 WHERE item_id=$1", itemIn("g", "sold"));
        await copy();
        lists("g", "live");
        ebay.has("g", ({ offers }) => ({
          offers: [
            ...offers,
            {
              ...offerOf(skuIn("g", "drafted")),
              status: "UNPUBLISHED",
              listing: undefined,
              pricingSummary: { price: usd("1.00") },
            },
          ],
        }));
        ebay.says({
          ["store " + skuIn("g", "changed")]: [{ first: () => priced(asking, listingIn("g", "changed")) }],
          ...publishing("g", ["card", "drafted", "same"]),
        });
        await pass("g-true", "g");
        ebay.says({});
        await again("g");
        await pass("g-true-next", "g");
        // Nothing goes on sale while the seller's eBay may not be changed, and that does not count as a try.
        await selling("g-stopped", { card: {} });
        await wants("g-stopped");
        const waits = async (tag: string) => {
          await copy();
          await again("g-stopped");
          await pass(tag, "g-stopped");
        };
        const ruled = (value: unknown) =>
          inc.channels.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
              VALUES ($1,$1,'channels','fixture','active',$2::text::jsonb,$3,$3,$3) ON CONFLICT (document_id) DO UPDATE SET value=EXCLUDED.value`,
            ["channels.outbound-kill-switch", JSON.stringify(value), ago(60)],
          );
        await ruled({ heldProviderKeys: ["ebay"], heldConnectionIds: [] });
        await waits("g-provider-held");
        await ruled({ heldProviderKeys: [], heldConnectionIds: [targetOf("g-stopped").connectionId] });
        await waits("g-seller-held");
        await ruled({ heldProviderKeys: [], heldConnectionIds: [] });
        await inc.stock.query(
          `INSERT INTO inventory_switch_cutover_baselines (account_id,baseline_id,run_id,source,digest,status,old_writer_stopped_at)
            VALUES ('acc_g-stopped','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','fixture',$1,'awaiting-shadow',$2)`,
          ["a".repeat(64), ago(30)],
        );
        await waits("g-cutover");
        await inc.stock.query("UPDATE inventory_switch_cutover_baselines SET status='active'");
        await timed(inc, () => turned(inc, "g-stopped", "paused"));
        await waits("g-paused");
        await timed(inc, () => turned(inc, "g-stopped", "resumed"));
        await timed(inc, () => checks(inc, "g-stopped", { intent: "scan" }));
        const tomorrow = () => new Date(Date.now() + day);
        await copy();
        await again("g-stopped");
        await onBoth("UPDATE channels_ebay_listing_checks SET due_at=$1 WHERE state='checking'", [tomorrow()]);
        await pass("g-checking", "g-stopped");
        await again("g-stopped");
        await pass("g-checked", "g-stopped");
        await inc.channels.query("DELETE FROM channels_connection_publication_settings WHERE connection_id=$1", [
          targetOf("g-stopped").connectionId,
        ]);
        await waits("g-unset");
        // It is on eBay already, and is recorded once the seller's eBay can be used.
        await selling("g-late", { card: {} });
        await wants("g-late");
        ebay.says({ ["publish " + skuIn("g-late", "card")]: [{ first: () => turned(asking, "g-late", "paused") }] });
        await pass("g-late", "g-late");
        ebay.says({});
        await timed(inc, () => turned(inc, "g-late", "resumed"));
        await copy();
        await again("g-late");
        await pass("g-late-recorded", "g-late");
        // eBay does not answer about one of them for as long as is waited.
        await selling("g-silent", { card: {} });
        await wants("g-silent");
        const never = [{ first: () => new Promise(() => undefined) }];
        ebay.says({ ["publish " + skuIn("g-silent", "card")]: never });
        await pass("g-silent", "g-silent");
        ebay.says({});
        await again("g-silent");
        await pass("g-silent-found", "g-silent");
        /** A credential that opens and holds no tokens, which no key cures. */
        const damage = async (seller: string) => {
          const { rows } = await inc.channels.query<{ row_id: string }>(
            "SELECT row_id FROM channels_connection_credentials WHERE connection_id=$1",
            [targetOf(seller).connectionId],
          );
          const { row_id } = rows[0]!;
          const envelope = (await createChannelCredentialRuntime(keyring).readMetadata(inc.channels, row_id))!;
          const { iv, ciphertext, tag } = sealSecretEnvelope(
            keyring.keys.get(envelope.keyId)!,
            encodeEnvelopeAad(envelope),
            Buffer.from("no-tokens"),
          );
          await inc.channels.query(
            "UPDATE channels_connection_credentials SET iv=$2,ciphertext=$3,tag=$4 WHERE row_id=$1",
            [row_id, iv, ciphertext, tag],
          );
        };
        // The seller has to sign in again first.
        await selling("g-damaged", { card: {} });
        await wants("g-damaged");
        await damage("g-damaged");
        await copy();
        await again("g-damaged");
        await pass("g-damaged", "g-damaged");
        console.info("g: what is true, and holds");

        // What the seller asked for waits while something they chose at eBay is broken, and eBay is not asked about it.
        const deleted: Wrong = { item: "return", key: "return-1", reason: "missing" };
        const shut: Wrong = { item: "location", key: "warehouse-2", reason: "unusable" };
        await connected("h");
        for (const card of ["here", "there"]) await stocks("h", card);
        await facts(
          inc,
          "channels_inventory_item_facts SET storage_location_id='storage-2' WHERE item_id=$1",
          itemIn("h", "there"),
        );
        await facts(
          inc,
          `channels_ebay_seller_setup SET selection=jsonb_set(selection,'{locationPairs}',selection->'locationPairs'||
            jsonb_build_array(selection#>'{locationPairs,0}'||'{"storageLocationId":"storage-2","merchantLocationKey":"warehouse-2"}'))
            WHERE account_id=$1`,
          "acc_h",
        );
        await asks("h", { intent: "scan" });
        await timed(inc, () => incumbent(inc));
        await ebay.asked();
        await wants("h");
        await tries("h", 3);
        const checked = async (tag: string, seller: string, ...now: readonly [readonly Wrong[], result?: string]) => {
          for (const side of sides) await found(side, seller, ...now);
          await again(seller);
          await pass(tag, seller);
        };
        await checked("h-policy-gone", "h", [deleted]);
        // eBay not answering a later check changes nothing about it.
        await checked("h-unanswered", "h", [deleted], "unknown");
        // A record that cannot be read says nothing of what is broken, so nothing is sent.
        await checked("h-unreadable", "h", [deleted], "current");
        // A location stops the cards that are kept there and no others.
        await checked("h-location-shut", "h", [shut]);
        await checked("h-mended", "h", []);
        // Of a try whose answer was lost, eBay says first whether the listing is up.
        await selling("h-lost", { up: {}, unseen: {} });
        await wants("h-lost");
        ebay.says({
          ["publish " + skuIn("h-lost", "up")]: [{ hangsUp: true }],
          ["publish " + skuIn("h-lost", "unseen")]: [{ hangsUp: true }],
        });
        await pass("h-lost", "h-lost");
        ebay.says({});
        const unseen = skuIn("h-lost", "unseen");
        ebay.refuses("offers " + unseen, 200, {
          total: 1,
          offers: [{ ...offerOf(unseen), status: "UNPUBLISHED", listing: undefined }],
        });
        await checked("h-looked-for", "h-lost", [deleted]);
        // Once it is sure to be none, the listing waits with all its tries.
        await tries("h-lost", 11);
        await checked("h-not-up", "h-lost", [deleted]);
        await checked("h-nothing-to-look-for", "h-lost", [deleted]);
        ebay.refuses("offers " + unseen);
        await checked("h-lost-mended", "h-lost", []);
        // It breaks while the card is on its way, which is seen before it goes on sale.
        await selling("h-breaking", { card: {} });
        await wants("h-breaking");
        ebay.says({
          ["store " + skuIn("h-breaking", "card")]: [{ first: () => found(asking, "h-breaking", [deleted]) }],
        });
        await pass("h-breaking", "h-breaking");
        ebay.says({});
        await again("h-breaking");
        await pass("h-broken", "h-breaking");
        // A card that something else stops too is not kept for this.
        await facts(
          inc,
          "channels_inventory_item_facts SET total_quantity=0 WHERE item_id=$1",
          itemIn("h-breaking", "card"),
        );
        await copy();
        await again("h-breaking");
        await pass("h-sold", "h-breaking");
        console.info("h: a broken setup");

        // A graded card that eBay had at the last check is not listed again, whatever was answered about that listing. Its
        // certificate is entered here only later, so the check itself could not tell that it is the same card.
        const certified = (side: Side, seller: string, card: string, certificate: string) =>
          facts(
            side,
            `channels_listing_publication_facts
              SET graded_card=jsonb_set(graded_card,'{certificationNumber}',to_jsonb($2::text)),listing_stream_version=2 WHERE listing_id=$1`,
            listingIn(seller, card),
            certificate,
          );
        const byTool = (seller: string, card: string, certificate: string, offer?: Row) => {
          const sku = ["TOOL", seller, card].join("-").toUpperCase();
          const listing = { listingId: "listing-" + sku, listingStatus: "ACTIVE" };
          lists(seller, card, {
            sku,
            epid: "9" + certificate,
            item: slabbed(certificate),
            offer: { ...offer, listing: { ...listing, ...(offer?.listing as Row | undefined) } },
          });
        };
        byTool("i", "up", "71000001");
        byTool("i", "held", "71000002", { listing: { listingOnHold: true } });
        byTool("i", "over", "71000003", { listing: { listingStatus: "ENDED" } });
        byTool("i", "off", "71000004", { status: "UNPUBLISHED" });
        byTool("i", "gone", "71000005", { availableQuantity: 0, listing: { listingStatus: "OUT_OF_STOCK" } });
        listsElsewhere(
          "i",
          slabElsewhere("910", "outside", "71000006", { sku: "OUTSIDE", epid: "9910" }),
          slabElsewhere("911", "left", "7100 0007", { sku: "LEFT" }),
          slabElsewhere("912", "spent", "71000008", { sku: "SPENT", epid: "9912", quantity: 0 }),
        );
        const slabs = ["up", "held", "over", "off", "gone", "outside", "left", "spent", "fresh"];
        await selling("i", {
          ...Object.fromEntries(slabs.map((card, n) => [card, { slab: "7200000" + n }])),
          raw: {},
        });
        await asks("i", { intent: "review", proof: (await screenOf("i")).proof, choices: [], confirmUnknown: true });
        await pass("i-left", "i");
        await wants("i");
        for (const [n, card] of slabs.slice(0, 8).entries())
          await certified(inc, "i", card, (n ? "7100000" : "# 7100 000") + (n + 1));
        await copy();
        await again("i");
        ebay.says(publishing("i", ["fresh", "gone", "off", "over", "raw", "spent"]));
        await pass("i-slabs", "i");
        ebay.says({});
        // Such a card does not wait for a broken setup either.
        byTool("i-broken", "up", "71000011");
        await selling("i-broken", { up: { slab: "72000011" }, fresh: { slab: "72000012" } });
        await wants("i-broken");
        await certified(inc, "i-broken", "up", "71000011");
        await copy();
        await checked("i-broken", "i-broken", [deleted]);
        // It turns out to be the same card while its draft is stored.
        byTool("i-late", "up", "71000021");
        await selling("i-late", { card: { slab: "72000021" } });
        await wants("i-late");
        ebay.says({
          ["store " + skuIn("i-late", "card")]: [{ first: () => certified(asking, "i-late", "card", "71000021") }],
        });
        await pass("i-late", "i-late");
        ebay.says({});
        await again("i-late");
        await pass("i-late-next", "i-late");
        // A confirmation that failed leaves no list to go by, so nothing is sent before the next check.
        await selling("i-unread", { card: {} });
        await wants("i-unread");
        const { proof: seen } = await screenOf("i-unread");
        await asks("i-unread", { intent: "review", proof: seen, choices: ["a".repeat(64)] });
        await pass("i-unconfirmed", "i-unread");
        await again("i-unread");
        await pass("i-unread", "i-unread");
        await scans("i-checked", "i-unread");
        await again("i-unread");
        await pass("i-listed", "i-unread");
        console.info("i: graded cards eBay has already");

        // A credential that cannot be opened here ends a check at once. The incumbent would try again.
        await simple("j");
        await asks("j", { intent: "scan" });
        await native.channels.query(
          "UPDATE channels_connection_credentials SET tag=decode(repeat('00',16),'hex') WHERE connection_id=$1",
          [targetOf("j").connectionId],
        );
        await alone("j-unusable", "j");
        await copy();

        // A worker that dies, or loses its lease or a session, leaves nothing half done: nothing moves or goes on sale twice.
        const until = async (what: string, sql: string, values: readonly unknown[] = []) => {
          const last = Date.now() + 30_000;
          while ((await all(pools.admin, sql, values)).length === 0) {
            if (Date.now() > last) throw new Error("never saw " + what);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const died = (run: Promise<string>) =>
          run.catch((error: Error) => {
            if (error.message !== "channels ebay listing checks runner exited without receipt") throw error;
            return "died";
          });
        /** Whoever ran before is gone, with its sessions, its lease and what it had claimed. */
        const gone = async (seller: string) => {
          await until(
            "the sessions end",
            "SELECT WHERE NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename=ANY($1::text[]))",
            [roles],
          );
          await native.control.query("DELETE FROM platform_control_leases WHERE lease_name=$1", ["job:" + job]);
          ebay.says({});
          await again(seller);
        };
        /** A worker that dies while a write of its own takes a while. */
        const during =
          (event: string, table: string, when: string): Happens =>
          async ({ channels: db }, run) => {
            await db.query(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$;
              CREATE TRIGGER slow BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION slow()`);
            const ran = died(run());
            await until("the write", "SELECT FROM pg_stat_activity WHERE wait_event='PgSleep'");
            kill();
            const came = await ran;
            await db.query(`DROP TRIGGER slow ON ${table}; DROP FUNCTION slow()`);
            return came;
          };
        const whileAsked =
          (key: string, first: () => Promise<unknown>): Happens =>
          (_, run) => {
            ebay.says({ [key]: [{ first }] });
            return died(run());
          };
        const dies = async () => kill();
        const stealing = async () => {
          await native.control.query(
            `UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'
              WHERE lease_name=$1`,
            ["job:" + job],
          );
          // The holder renews every second.
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        };
        const cutting = () =>
          pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1", [roles[0]]);
        let released: Promise<unknown> = Promise.resolve();
        /** Keeps Channels' checks from everybody for so long. */
        const holding = (milliseconds: number) => async () => {
          const rival = await native.channels.connect();
          await rival.query("BEGIN");
          await rival.query("LOCK TABLE channels_ebay_listing_checks IN ACCESS EXCLUSIVE MODE");
          released = new Promise((resolve) => setTimeout(resolve, milliseconds)).then(async () => {
            await rival.query("COMMIT");
            rival.release();
          });
        };
        const stops = async (tag: string, seller: string, happens: Happens) => {
          await alone(tag, seller, {}, happens);
          await released;
          await gone(seller);
          return alone(tag + "-mended", seller);
        };
        const reads: Readonly<Record<string, (seller: string) => Happens>> = {
          "k-asked": (seller) => whileAsked("items " + seller, dies),
          "k-halfway": (seller) => whileAsked("offers " + skuIn(seller, "six"), dies),
          "k-recording": () =>
            during("INSERT", "event_store_events", "NEW.event_type='channels.ebay-listing-scan.completed'"),
          "k-stolen": (seller) => whileAsked("search " + seller, stealing),
          "k-cut": (seller) => whileAsked("search " + seller, cutting),
          "k-locked": (seller) => whileAsked("search " + seller, holding(2_000)),
          "k-locked-out": (seller) => whileAsked("search " + seller, holding(8_000)),
        };
        for (const [seller, happens] of Object.entries(reads)) {
          await simple(seller, cards);
          await asks(seller, { intent: "scan" });
          await stops(seller, seller, happens(seller));
        }
        // How many passes go before it, and what happens then.
        const moving: Readonly<Record<string, readonly [passes: number, happens: (seller: string) => Happens]>> = {
          "k-move-asked": [1, (seller) => whileAsked("move " + seller, dies)],
          "k-move-stolen": [1, (seller) => whileAsked("move " + seller, stealing)],
          "k-move-cut": [1, (seller) => whileAsked("move " + seller, cutting)],
          // Nothing is asked before it is recorded.
          "k-move-recording": [
            0,
            () => during("INSERT", "event_store_events", "position('adopted' in NEW.payload::text)>0"),
          ],
          "k-move-answered": [
            1,
            () => during("UPDATE", "channels_ebay_listing_checks", "NEW.request#>'{move,moved}'<>'[]'::jsonb"),
          ],
          // eBay moved nothing. A worker that stops before eBay hears of it leaves the same.
          "k-move-unmade": [
            1,
            (seller) => async (sides, run) => {
              ebay.refuses("move " + seller, 500);
              const came = await whileAsked("move " + seller, dies)(sides, run);
              ebay.refuses("move " + seller);
              return came;
            },
          ],
          // The answers to the other requests stand.
          "k-move-many": [2, (seller) => whileAsked("move " + seller, dies)],
        };
        const askedFor: Readonly<Record<string, number>> = { "k-move-recording": 1, "k-move-many": 4 };
        for (const [n, [seller, [before, happens]]] of Object.entries(moving).entries()) {
          await movers(seller, seller === "k-move-many" ? ["fixed-7100", ...numbered(7101, 25)] : ["70" + n]);
          for (let done = 1; done <= before; done += 1) {
            await alone(seller + "-before-" + done, seller);
            await again(seller);
          }
          await alone(seller, seller, {}, happens(seller));
          await gone(seller);
          const later = await finishes(alone, seller + "-mended", seller);
          const requests = later.filter((asked) => called(asked)!.verb === "move");
          expect(requests.length, seller).toBe(askedFor[seller] ?? 0);
          // What eBay moved is linked where it says that the listing ships from now.
          await timed(native, () => checks(native, seller, { intent: "scan" }));
          await alone(seller + "-scan", seller);
        }
        const sending: Readonly<Record<string, (sku: string) => Happens>> = {
          "k-draft-asked": (sku) => whileAsked("draft " + sku, dies),
          "k-publish-asked": (sku) => whileAsked("publish " + sku, dies),
          "k-publish-stolen": (sku) => whileAsked("publish " + sku, stealing),
          "k-publish-cut": (sku) => whileAsked("publish " + sku, cutting),
          "k-publish-recording": () => during("INSERT", "channels_ebay_sale_links", "true"),
        };
        for (const [seller, happens] of Object.entries(sending)) {
          await selling(seller, { card: {} });
          await wants(seller);
          await stops(seller, seller, happens(skuIn(seller, "card")));
        }
        console.info("k: deaths, leases and sessions");

        // Both runtimes at once over the same databases take up different sellers, and each takes over from the other.
        const rivals = ["l-one", "l-two"];
        for (const seller of rivals) await simple(seller);
        for (const seller of rivals) await asks(seller, { intent: "scan" });
        await again(...rivals);
        await comeDue();
        const shared: Side = { ...native, control: inc.control };
        const both = await timed(native, () => Promise.all([probe(), incumbent(shared)]));
        note("l-at-once", ...both, sought(ebay.asked()));
        for (const seller of rivals) note("l-at-once-" + seller, ...(await stands(native, seller)));
        const { proof: known } = (await checkOf(native, "l-one"))!.result as Screen;
        await timed(native, () => checks(native, "l-one", { intent: "manage", proof: known, choices: [] }));
        const taken = await timed(native, () => incumbent(native));
        note("l-incumbent", taken, sought(ebay.asked()), ...(await stands(native, "l-one")));
        await timed(native, () => checks(native, "l-one", { intent: "scan" }));
        await alone("l-native", "l-one");
        // One takes a check over whose move the other asked for, and eBay answers that one only then. It is asked once.
        const natively = async () => {
          await comeDue();
          return probe();
        };
        const handed: Readonly<Record<string, readonly (() => Promise<string>)[]>> = {
          "l-move-taken": [natively, () => incumbent(shared)],
          "l-move-given": [() => incumbent(shared), natively],
        };
        for (const [n, [seller, [begins, ends]]] of Object.entries(handed).entries()) {
          await movers(seller, ["72" + n]);
          const from = await position(native.channels);
          const begun = await timed(native, begins!);
          note(seller + "-begun", begun, sought(ebay.asked()), ...(await stands(native, seller)));
          let after = "";
          let between: readonly string[] = [];
          const first = async () => {
            await again(seller);
            after = await timed(native, ends!);
            between = await stands(native, seller);
          };
          await again(seller);
          ebay.says({ ["move " + seller]: [{ first }] });
          const before = await timed(native, begins!);
          ebay.says({});
          const asked = ebay.asked();
          expect(await stands(native, seller), seller).toEqual(between);
          note(seller, before, after, sought(asked), ...between, await happened(native, from));
          for (let n = 1; (await checkOf(native, seller))?.state === "checking"; n += 1) {
            await again(seller);
            const came = await timed(native, [begins, ends][n % 2]!);
            const sent = ebay.asked();
            asked.push(...sent);
            note(seller + "-then-" + n, came, sought(sent), ...(await stands(native, seller)));
          }
          expect(asked.filter((one) => called(one)!.verb === "move").length, seller).toBe(1);
        }
        const vying = ["l-three", "l-four"];
        for (const seller of vying) await selling(seller, { card: {} });
        for (const seller of vying) await wants(seller);
        await again(...vying);
        await comeDue();
        const too = await timed(native, () => Promise.all([probe(), incumbent(shared)]));
        note("l-sent-at-once", ...too, sought(ebay.asked()));
        for (const seller of vying) note("l-sent-at-once-" + seller, ...(await stands(native, seller)));
        await copy();
        console.info("l: both runtimes");

        // An eBay that never answers does not keep a check beyond its time.
        await simple("m");
        await asks("m", { intent: "scan" });
        ebay.says({ "items m": never });
        const silent = Date.now();
        await alone("m-silent", "m");
        // It reads until 60 seconds.
        expect(Date.now() - silent).toBeGreaterThan(59_000);
        ebay.says({});
        await again("m");
        await alone("m-answered", "m");
        await copy();
        // It has 45 seconds to move listings.
        await movers("m-move", ["710"]);
        await alone("m-move-begun", "m-move");
        await again("m-move");
        ebay.says({ "move m-move": never });
        const slow = Date.now();
        await alone("m-move-silent", "m-move");
        expect(Date.now() - slow).toBeGreaterThan(44_000);
        expect(Date.now() - slow).toBeLessThan(60_000);
        ebay.says({});
        await again("m-move");
        await finishes(alone, "m-move-later", "m-move");
        // Five go at once, and the sixth gets its turn so late that its draft is left for the next pass to publish.
        const six = ["n0", "n1", "n2", "n3", "n4", "n5"];
        await selling("m-late", Object.fromEntries(six.map((card) => [card, {}])));
        await wants("m-late");
        const takes = (milliseconds: number) => ({
          first: () => new Promise((resolve) => setTimeout(resolve, milliseconds)),
        });
        let looked = 0;
        const looks = () => {
          looked += 1;
          return takes(13_000).first();
        };
        const skus = six.map((card) => skuIn("m-late", card));
        for (const sku of skus) ebay.refuses("offers " + sku, 500, undefined, () => looked < 5);
        ebay.says(
          Object.fromEntries(
            skus.flatMap((sku) => [
              ["offers " + sku, [{ first: looks }]],
              ["store " + sku, [takes(11_000)]],
              ["draft " + sku, [takes(11_000)]],
            ]),
          ),
        );
        await alone("m-late", "m-late");
        for (const sku of skus) ebay.refuses("offers " + sku);
        ebay.says({});
        await again("m-late");
        await alone("m-late-next", "m-late");
        await copy();
        console.info("m: a silent eBay");

        // A host given its wake context names each commit. The incumbent notifies nobody of Channels' because the wake
        // registry has not enabled it.
        await selling("n", { card: {} });
        await wants("n");
        type Wake = Readonly<{ payload: { sourceContextName: string; eventTypes: string[] } }>;
        const woke = new Map<Side, readonly Wake[]>();
        await pass("n-woke", "n", { wakes: true }, async (side, run) => {
          await drainWakes();
          const came = await run();
          woke.set(side, (await drainWakes()) as Wake[]);
          return came;
        });
        const named = (side: Side) =>
          woke
            .get(side)!
            .map(({ payload }) => payload.sourceContextName + " " + payload.eventTypes.join("+"))
            .sort();
        note("n-wakes", ...named(native));
        note("n-incumbent-wakes", ...named(inc));
        note("n-unneeded", unneeded.join(", "));
        console.info("n: commit wakes");

        // A card goes by the one game its categories name on eBay, and by none when they name two.
        const { yugioh, lorcana } = catalogSeedIds.categories;
        const names = async (category: string, game: string | null) =>
          inc.channels.query(
            `INSERT INTO channels_catalog_category_facts (category_id,ebay_game_name,updated_at,category_stream_version)
              VALUES ($1,$2,$3,1) ON CONFLICT (category_id) DO UPDATE SET ebay_game_name=EXCLUDED.ebay_game_name`,
            [category, game, ago(200)],
          );
        await names("ctg_blood", " Flesh and Blood ");
        await names("ctg_blood_prints", "Flesh and Blood");
        await names("ctg_digimon", "Digimon Card Game");
        await names("ctg_gone", "Another Game");
        await names(yugioh, "Yu-Gi-Oh! Cards");
        await names(lorcana, null);
        await selling("o-games", {
          blood: { filed: ["ctg_blood", "ctg_unnamed"] },
          both: { filed: ["ctg_blood", "ctg_blood_prints"] },
          known: { filed: [lorcana] },
          renamed: { filed: [yugioh] },
          two: { filed: ["ctg_blood"] },
          unnamed: { filed: ["ctg_gone"] },
        });
        await wants("o-games");
        await inc.channels.query(
          `INSERT INTO channels_catalog_item_category_facts
            (catalog_item_id,category_id,assigned,updated_at,catalog_item_stream_version) VALUES ('cat_o-games_two','ctg_digimon',true,$1,2)`,
          [ago(100)],
        );
        await names("ctg_gone", null);
        await copy();
        ebay.says(publishing("o-games", ["blood", "both", "known", "renamed"]));
        await pass("o-games", "o-games");
        ebay.says({});
        console.info("o: the game of a card's categories");

        // What a check read says of each card whose listing at eBay it was added from.
        type Came = Readonly<Partial<Record<"added" | "missing" | "confirmed" | "sold", number>>>;
        const cameFrom = async (seller: string, card: string, listingId: string, came: Came = {}) => {
          const { added = 300, missing, confirmed, sold } = came;
          await inc.channels.query(
            `INSERT INTO channels_ebay_card_origins
              (account_id,item_id,binding_id,external_listing_id,added_at,missing_at,confirmed_at,sold_at,retry_at,attempts)
              SELECT $1,$2,binding_id,$3,$4,$5,$6,$7,$4,3 FROM channels_ebay_seller_bindings WHERE account_id=$1`,
            [
              "acc_" + seller,
              itemIn(seller, card),
              listingId,
              ...[added, missing, confirmed, sold].map((minutes) => (minutes === undefined ? null : ago(minutes))),
            ],
          );
        };
        /** Cards in stock from before it was noted where they came from. */
        const cameEarlier = async (seller: string, cards: Readonly<Record<string, string>>) => {
          for (const [n, [card, listingId]] of Object.entries(cards).entries()) {
            const { accountId, connectionId } = targetOf(seller);
            const waits = card === "waiting";
            await inc.channels.query(
              `INSERT INTO channels_ebay_listing_stock
                (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,storage_location_id,status,item_id,draft_id,
                  asked_at,position,updated_at)
                VALUES ($1,$2,$3,'{}','cat_1','grade','storage-1',$4,$5,$6,$7,$8,$7)`,
              [
                connectionId,
                listingId,
                accountId,
                waits ? "waiting" : "added",
                waits ? null : itemIn(seller, card),
                waits ? null : listingIn(seller, card),
                ago(200),
                n,
              ],
            );
          }
        };
        /** When something became of each card, by when the last check began. */
        const origins = (seller: string) => {
          const began = "date_trunc('milliseconds',checked.deadline_at-interval '15 minutes')";
          const states = ["seen", "missing", "managed", "confirmed"].map(
            (state) =>
              `CASE WHEN ${state}_at=${began} THEN ' ${state}' WHEN ${state}_at<${began} THEN ' ${state} before'
                WHEN ${state}_at>${began} THEN ' ${state} since' ELSE '' END`,
          );
          return told(
            native.channels,
            `SELECT split_part(item_id,'_',3)||${states.join("||")} AS is FROM channels_ebay_card_origins origin
              JOIN channels_ebay_listing_checks checked USING (binding_id) WHERE origin.account_id=$1 ORDER BY item_id COLLATE "C"`,
            ["acc_" + seller],
          );
        };
        await connected("p");
        const byName = (name: string, offer: Row = {}) =>
          lists("p", name, {
            sku: "P-" + name.toUpperCase(),
            offer: {
              ...offer,
              listing: {
                listingId: "listing-P-" + name.toUpperCase(),
                listingStatus: "ACTIVE",
                ...(offer.listing as Row | undefined),
              },
            },
          });
        byName("live");
        byName("spent", { availableQuantity: 0, listing: { listingStatus: "OUT_OF_STOCK" } });
        byName("over", { listing: { listingStatus: "ENDED" } });
        byName("idle", { listing: { listingStatus: "INACTIVE" } });
        byName("unsaid", { availableQuantity: undefined });
        listsElsewhere("p", elsewhere("920", "searched", { sku: "SEARCHED" }));
        const cameSo: Readonly<Record<string, readonly [listingId: string, came?: Came]>> = {
          live: ["listing-P-LIVE", { missing: 100 }],
          "live-since": ["listing-P-LIVE", { added: -60 }],
          "sold-before": ["listing-P-LIVE", { missing: 290, sold: 300 }],
          "sold-lately": ["listing-P-LIVE", { missing: 10, sold: 10 }],
          spent: ["listing-P-SPENT"],
          over: ["listing-P-OVER"],
          idle: ["listing-P-IDLE"],
          "idle-missing": ["listing-P-IDLE", { missing: 100 }],
          unsaid: ["listing-P-UNSAID", { confirmed: 100 }],
          searched: ["920", { missing: 110, confirmed: 100 }],
          gone: ["listing-P-GONE"],
          "gone-before": ["listing-P-GONE", { missing: 100 }],
          "gone-confirmed": ["listing-P-GONE", { confirmed: 100 }],
          "gone-confirmed-since": ["listing-P-GONE", { missing: 100, confirmed: -60 }],
          "gone-linked": ["listing-P-GONE"],
        };
        for (const [card, [listingId, came]] of Object.entries(cameSo)) await cameFrom("p", card, listingId, came);
        await cameEarlier("p", { noted: "listing-P-LIVE", "noted-gone": "listing-P-LOST", waiting: "listing-P-SPENT" });
        // The orders of a card that is not managed were counted through this.
        await inc.channels.query(
          `INSERT INTO channels_ebay_sale_links
            (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from,ended_at)
            VALUES ($1,'listing-P-GONE','added','acc_p','lst_p_gone-linked',$2,$3,$3,$3)`,
          [targetOf("p").connectionId, itemIn("p", "gone-linked"), ago(300)],
        );
        await scans("p-origins", "p");
        note("p-origins-kept", ...(await origins("p")));
        // A card whose sales are counted here is never missing, whenever its listing ends.
        await simple("p-managed", ["card"]);
        await cameFrom("p-managed", "card", "listing-" + skuIn("p-managed", "card"));
        await scans("p-unmanaged", "p-managed");
        note("p-unmanaged-kept", ...(await origins("p-managed")));
        await manages("p-managed", "p-managed");
        note("p-managed-kept", ...(await origins("p-managed")));
        ends("p-managed", skuIn("p-managed", "card"));
        await scans("p-managed-ended", "p-managed");
        note("p-managed-ended-kept", ...(await origins("p-managed")));
        // Without the search nobody can say that a listing is gone. A check that may change nothing at eBay can.
        for (const [seller, lacks] of [
          ["p-unsearched", "listingCensus"],
          ["p-reading", "inventoryPublication"],
        ] as const) {
          await simple(seller, ["card"], lacks);
          await cameFrom(seller, "card", "listing-" + skuIn(seller, "card"));
          await cameFrom(seller, "gone", "listing-P-GONE");
          await cameEarlier(seller, { noted: "listing-P-LOST" });
          await scans(seller, seller);
          note(seller + "-kept", ...(await origins(seller)));
        }
        // A reading that began later is kept already.
        await simple("p-overtaken", ["card"]);
        await cameFrom("p-overtaken", "card", "listing-" + skuIn("p-overtaken", "card"), { missing: 100 });
        await cameFrom("p-overtaken", "gone", "listing-P-GONE");
        await cameEarlier("p-overtaken", { noted: "listing-P-LOST" });
        await inc.channels.query(
          "UPDATE channels_ebay_seller_bindings SET cards_read_at=$1,cards_check_due_at=$1 WHERE account_id='acc_p-overtaken'",
          [ago(-60)],
        );
        await scans("p-overtaken", "p-overtaken");
        note("p-overtaken-kept", ...(await origins("p-overtaken")));
        console.info("p: where cards came from");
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
  "a-not-due=not due",
  "a-without-an-application=not due | interval completed | checking 0 of ? tried 0, due | calls 0 of 33",
  "a-incumbent-without-one=processed 1 | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "a-with-one=ran 1 1 1 | interval completed | a items+search, itmacard offers | processed 1 | complete 1 of 1 | card on eBay linked | free | calls 1 of 1 | scan of 1 with none managed",
  "b-scan=ran 1 1 1 | interval completed | AUCTION offers, MISSING offers, NOT-FROM-HERE offers, PSA-1 offers, b items+search, itm_b_exact offers, itmbdearer offers, itmbfewer offers, itmbproduct offers, itmbsku offers, itmbtwin offers, itmbworn offers | processed 1 | complete 11 of 11 | auction on eBay unsupported format, missing on eBay unmatched, stranger on eBay unknown, slab on eBay linked, exact on eBay linked, dearer on eBay linked, fewer on eBay unmatched, product on eBay linked, sku on eBay linked, twin on eBay review 2, worn on eBay unmatched | 2 unknown 1 price held | late matched movable, later matched movable, outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched listed-twice, stranger unknown unmatched | calls 1 of 1 | scan of 5 with none managed",
  "b-scan-again=ran 1 1 1 | interval completed | AUCTION offers, MISSING offers, NOT-FROM-HERE offers, PSA-1 offers, b items+search, itm_b_exact offers, itmbdearer offers, itmbfewer offers, itmbproduct offers, itmbsku offers, itmbtwin offers, itmbworn offers | processed 1 | complete 11 of 11 | auction on eBay unsupported format, missing on eBay unmatched, stranger on eBay unknown, slab on eBay linked, exact on eBay linked, dearer on eBay linked, fewer on eBay unmatched, product on eBay linked, sku on eBay linked, twin on eBay review 2, worn on eBay unmatched | 2 unknown 1 price held | late matched movable, later matched movable, outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched listed-twice, stranger unknown unmatched | calls 1 of 1 | check.finished",
  "b-reviewed=ran 1 1 1 | interval completed | AUCTION offers, MISSING offers, NOT-FROM-HERE offers, PSA-1 offers, b items+search, itm_b_exact offers, itmbdearer offers, itmbfewer offers, itmbproduct offers, itmbsku offers, itmbtwin offers, itmbworn offers | processed 1 | complete 11 of 11 | auction on eBay unsupported format, missing on eBay unmatched, stranger on eBay unmatched, slab on eBay linked, exact on eBay linked, dearer on eBay linked, fewer on eBay unmatched, product on eBay linked, sku on eBay linked, twin on eBay linked, worn on eBay unmatched | 1 price held | late matched movable, later matched movable, outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched listed-twice, stranger unmatched unmatched | calls 1 of 1 | scan of 6 with none managed",
  "b-managed=ran 1 1 1 | interval completed | AUCTION offers, MISSING offers, NOT-FROM-HERE offers, PSA-1 offers, b items+search, itm_b_exact offers, itmbdearer offers, itmbfewer offers, itmbproduct offers, itmbsku offers, itmbtwin offers, itmbworn offers | processed 1 | complete 11 of 11 | auction on eBay unsupported format, missing on eBay unmatched, stranger on eBay unmatched, slab on eBay managed, exact on eBay managed, dearer on eBay managed, fewer on eBay unmatched, product on eBay managed, sku on eBay managed, twin on eBay managed, worn on eBay unmatched | held | late matched movable, later matched movable, outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched listed-twice, stranger unmatched unmatched | calls 1 of 1 | counts: listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0 | managed listing-PSA-1, managed listing-itm_b_exact, managed listing-itmbdearer, managed listing-itmbproduct, managed listing-itmbsku, managed listing-itmbtwin, scan of 6 with 6 managed",
  "b-orders=order-2 recorded | order-3 unmapped | asks: order-2 | asks: order-3",
  "b-moved=ran 1 1 1 | interval completed | AUCTION offers, MISSING offers, NOT-FROM-HERE offers, PSA-1 offers, b items+search, itm_b_exact offers, itmbdearer offers, itmbfewer offers, itmbproduct offers, itmbsku offers, itmbtwin offers, itmbworn offers | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 | calls 1 of 33 | counts: listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0 | scan of 6 with 6 managed 2 moved",
  "b-moved-2=ran 1 1 1 | interval completed | b move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 2 moved | calls 1 of 33 | counts: listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0",
  "b-moved-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 2 moved look 1 | calls 1 of 33 | counts: listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0",
  "b-moved-4=ran 1 1 1 | interval completed | 15 requests | processed 1 | complete 13 of 13 | auction on eBay unsupported format, late linked, missing on eBay unmatched, stranger on eBay unmatched, slab on eBay managed, exact on eBay managed, dearer on eBay managed, fewer on eBay unmatched, later linked, product on eBay managed, sku on eBay managed, twin on eBay managed, worn on eBay unmatched | held | outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched listed-twice, stranger unmatched unmatched | moved 2 | calls 2 of 2 | counts: listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0 | scan of 8 with 6 managed 2 moved",
  "b-moved-scan=ran 1 1 1 | interval completed | 15 requests | processed 1 | complete 13 of 13 | auction on eBay unsupported format, late linked, missing on eBay unmatched, stranger on eBay unmatched, slab on eBay managed, exact on eBay managed, dearer on eBay managed, fewer on eBay unmatched, later linked, product on eBay managed, sku on eBay managed, twin on eBay managed, worn on eBay unmatched | held | outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched listed-twice, stranger unmatched unmatched | calls 1 of 1 | counts: listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0 | check.finished",
  "b-moved-managed=ran 1 1 1 | interval completed | 15 requests | processed 1 | complete 13 of 13 | auction on eBay unsupported format, late managed, missing on eBay unmatched, stranger on eBay unmatched, slab on eBay managed, exact on eBay managed, dearer on eBay managed, fewer on eBay unmatched, later managed, product on eBay managed, sku on eBay managed, twin on eBay managed, worn on eBay unmatched | held | outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched listed-twice, stranger unmatched unmatched | calls 1 of 1 | counts: 110 sold 3, 111 sold 3, listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0 | managed 110, managed 111, scan of 8 with 8 managed 2 moved",
  "b-ended=ran 1 1 1 | interval completed | 15 requests | processed 1 | complete 12 of 12 | auction on eBay unsupported format, late managed, missing on eBay unmatched, stranger on eBay unmatched, slab on eBay managed, exact on eBay managed, dearer on eBay managed, fewer on eBay unmatched, later managed, sku on eBay managed, twin on eBay managed, worn on eBay unmatched | held | outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched movable, stranger unmatched unmatched | calls 1 of 1 | counts: 110 sold 3, 111 sold 3, listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0 ended, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0 | ended listing-itmbproduct, scan of 7 with 7 managed 2 moved",
  "b-managed-in-vain=ran 1 1 0 | interval completed | 14 requests | processed 1 | complete 12 of 12 | generation-conflict so not confirmed | auction on eBay unsupported format, late managed, missing on eBay unmatched, stranger on eBay unmatched, slab on eBay managed, exact on eBay managed, dearer on eBay managed, fewer on eBay unmatched, later managed, sku on eBay managed, twin on eBay managed, worn on eBay unmatched | held | outside matched missing-sku, odd matched stock, bid missing format, several missing variations, same matched movable, stranger unmatched unmatched | nothing to confirm | calls 1 of 1 | counts: 110 sold 3, 111 sold 3, listing-itmbdearer sold 0, listing-itm_b_exact sold 0, listing-itmbproduct sold 0 ended, listing-itmbsku sold 0, listing-itmbtwin sold 0, listing-PSA-1 sold 0 | check.finished",
  "c-some=ran 1 1 1 | interval completed | c-some items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 7 | calls 1 of 33 | scan of with none managed 7 moved",
  "c-some-2=ran 1 1 1 | interval completed | c-some move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 7 5 moved | calls 1 of 33",
  "c-some-3=ran 1 1 1 | interval completed | c-some move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 7 5 moved 2 refused | calls 1 of 33",
  "c-some-4=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 7 5 moved 2 refused look 1 | calls 1 of 33",
  "c-some-5=ran 1 1 1 | interval completed | c-some items+search, itmcsome301 offers, itmcsome302 offers, itmcsome304 offers, itmcsome305 offers, itmcsome306 offers | processed 1 | complete 5 of 5 | 301 linked, 302 linked, 304 linked, 305 linked, 306 linked | held | fixed-303 matched movable, fixed-307 matched movable | moved 5, not fixed-303 25718, not fixed-307 25718 | calls 2 of 2 | scan of 5 with none managed 5 moved",
  "c-denied=ran 1 1 1 | interval completed | c-denied items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 | calls 1 of 33 | scan of with none managed 2 moved",
  "c-denied-2=ran 1 1 1 | interval completed | c-denied move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 2 refused | calls 1 of 33",
  "c-denied-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 2 refused look 1 | calls 1 of 33",
  "c-denied-4=ran 1 1 1 | interval completed | c-denied items+search | processed 1 | complete 0 of 0 | held | 311 matched movable, 312 matched movable | moved 0, not 311 25709, not 312 25709 | calls 2 of 2 | scan of with none managed",
  "c-limited=ran 1 1 1 | interval completed | c-limited items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 | calls 1 of 33 | scan of with none managed 6 moved",
  "c-limited-2=ran 1 1 1 | interval completed | c-limited move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 5 moved | calls 1 of 33",
  "c-limited-3=ran 1 1 1 | interval completed | c-limited move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 5 moved stopped | calls 1 of 33",
  "c-limited-4=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 6 5 moved stopped look 1 | calls 1 of 33",
  "c-limited-5=ran 1 1 1 | interval completed | c-limited items+search, itmclimited321 offers, itmclimited322 offers, itmclimited323 offers, itmclimited324 offers, itmclimited325 offers | processed 1 | complete 5 of 5 | 321 linked, 322 linked, 323 linked, 324 linked, 325 linked | held | 326 matched movable | moved 5, 1 left | calls 2 of 2 | scan of 5 with none managed 5 moved",
  "c-lost=ran 1 1 1 | interval completed | c-lost items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-lost-2=ran 1 1 1 | interval completed | c-lost move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 unclear | calls 1 of 33",
  "c-lost-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "c-lost-4=ran 1 1 1 | interval completed | c-lost items+search, itmclost331 offers | processed 1 | complete 1 of 1 | 331 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "c-lost-scan=ran 1 1 1 | interval completed | c-lost items+search, itmclost331 offers | processed 1 | complete 1 of 1 | 331 linked | free | calls 1 of 1 | check.finished",
  "c-odd=ran 1 1 1 | interval completed | c-odd items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 | calls 1 of 33 | scan of with none managed 2 moved",
  "c-odd-2=ran 1 1 1 | interval completed | c-odd move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 2 unclear | calls 1 of 33",
  "c-odd-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 2 unclear look 1 | calls 1 of 33",
  "c-odd-4=ran 1 1 1 | interval completed | c-odd items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 2 unclear look 2 | calls 1 of 33",
  "c-odd-5=ran 1 1 1 | interval completed | c-odd items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 2 unclear look 3 | calls 1 of 33",
  "c-odd-6=ran 1 1 1 | interval completed | c-odd items+search | processed 1 | complete 0 of 0 | held | 341 matched move-open, 342 matched move-open | moved 0, unclear 341, unclear 342 | calls 2 of 2 | scan of with none managed 2 moved",
  "c-failed=ran 1 1 1 | interval completed | c-failed items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-failed-2=ran 1 1 1 | interval completed | c-failed move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 unclear | calls 1 of 33",
  "c-failed-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "c-failed-4=ran 1 1 1 | interval completed | c-failed items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 2 | calls 1 of 33",
  "c-failed-5=ran 1 1 1 | interval completed | c-failed items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 3 | calls 1 of 33",
  "c-failed-6=ran 1 1 1 | interval completed | c-failed items+search | processed 1 | complete 0 of 0 | held | 351 matched move-open | moved 0, unclear 351 | calls 2 of 2 | scan of with none managed 1 moved",
  "c-paused=ran 1 1 1 | interval completed | c-paused items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-paused-2=ran 1 1 1 | interval completed | c-paused move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 moved | calls 1 of 33 | connection.paused",
  "c-paused-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 1 | calls 1 of 33",
  "c-paused-4=ran 1 1 0 | interval completed | processed 1 | complete 0 of ? | adoption-uncertain so not confirmed | held | 361 matched movable | moved 1 | nothing to confirm | calls 1 of 1 | check.finished",
  "c-split=ran 1 1 1 | interval completed | c-split items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 | calls 1 of 33 | scan of with none managed 2 moved",
  "c-split-2=ran 1 1 1 | interval completed | c-split move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 1 moved 1 refused | calls 1 of 33",
  "c-split-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 1 moved 1 refused look 1 | calls 1 of 33",
  "c-split-4=ran 1 1 1 | interval completed | c-split items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 1 moved 1 refused look 2 | calls 1 of 33",
  "c-split-5=ran 1 1 1 | interval completed | c-split items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 1 moved 1 refused look 3 | calls 1 of 33",
  "c-split-6=ran 1 1 1 | interval completed | c-split items+search | processed 1 | complete 0 of 0 | held | 371 matched movable, 372 matched move-open | moved 1, not 371 25718 | calls 2 of 2 | scan of with none managed 1 moved",
  "c-short=ran 1 1 1 | interval completed | c-short items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-short-2=ran 1 1 1 | interval completed | c-short move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 moved | calls 1 of 33",
  "c-short-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 1 | calls 1 of 33",
  "c-short-4=ran 1 1 1 | interval completed | c-short items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 2 | calls 1 of 33",
  "c-short-5=ran 1 1 1 | interval completed | c-short items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 3 | calls 1 of 33",
  "c-short-6=ran 1 1 1 | interval completed | c-short items+search | processed 1 | complete 0 of 0 | held | 375 matched move-open | moved 1 | calls 2 of 2 | scan of with none managed 1 moved",
  "c-unread=ran 1 1 1 | interval completed | c-unread items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-unread-2=ran 1 1 1 | interval completed | c-unread move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 unclear | calls 1 of 33",
  "c-unread-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "c-unread-4=ran 1 1 1 | interval completed | c-unread items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 2 | calls 1 of 33",
  "c-unread-5=ran 1 1 1 | interval completed | c-unread items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 3 | calls 1 of 33",
  "c-unread-6=ran 1 1 1 | interval completed | c-unread items+search | processed 1 | complete 0 of 0 | held | 381 matched move-open | moved 0, unclear 381 | calls 2 of 2 | scan of with none managed 1 moved",
  "c-unread-no-offer=ran 1 1 1 | interval completed | c-unread items+search, itmcunread381 offers | processed 1 | complete 1 of 1 | held | 381 matched movable | calls 1 of 1 | check.finished",
  "c-unread-found=ran 1 1 1 | interval completed | c-unread items+search, itmcunread381 offers | processed 1 | complete 1 of 1 | 381 linked | free | calls 1 of 1 | scan of 1 with none managed 1 moved",
  "c-unread-gone=ran 1 1 0 | interval completed | c-unread items, itmcunread381 offers | processed 1 | checking 0 of 1 tried 1, due in 5 s | calls 0 of 33",
  "c-beside=ran 1 1 1 | interval completed | c-beside items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-beside-2=ran 1 1 1 | interval completed | c-beside move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 unclear | calls 1 of 33",
  "c-beside-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "c-beside-4=ran 1 1 1 | interval completed | c-beside items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 2 | calls 1 of 33",
  "c-beside-5=ran 1 1 1 | interval completed | c-beside items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 3 | calls 1 of 33",
  "c-beside-6=ran 1 1 1 | interval completed | c-beside items+search | processed 1 | complete 0 of 0 | held | 381 matched move-open | moved 0, unclear 381 | calls 2 of 2 | scan of with none managed 1 moved",
  "c-beside-no-offer=ran 1 1 1 | interval completed | c-beside items+search, itmcbeside381 offers | processed 1 | complete 1 of 1 | held | 381 matched movable | calls 1 of 1 | check.finished",
  "c-beside-found=ran 1 1 1 | interval completed | c-beside items+search, itmcbeside381 offers | processed 1 | complete 1 of 1 | 381 linked | free | calls 1 of 1 | scan of 1 with none managed 1 moved",
  "c-beside-gone=ran 1 1 0 | interval completed | c-beside items, itmcbeside381 offers | processed 1 | checking 0 of 1 tried 1, due in 5 s | calls 0 of 33",
  "c-hung=ran 1 1 1 | interval completed | c-hung items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 | calls 1 of 33 | scan of with none managed 6 moved",
  "c-hung-2=ran 1 1 1 | interval completed | c-hung move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 5 unclear | calls 1 of 33",
  "c-hung-3=ran 1 1 1 | interval completed | c-hung move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 1 moved 5 unclear | calls 1 of 33",
  "c-hung-4=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 6 1 moved 5 unclear look 1 | calls 1 of 33",
  "c-hung-5=ran 1 1 1 | interval completed | c-hung items+search, itmchung3001 offers, itmchung3002 offers, itmchung3003 offers, itmchung3004 offers, itmchung3005 offers, itmchung3006 offers | processed 1 | complete 6 of 6 | 3001 linked, 3002 linked, 3003 linked, 3004 linked, 3005 linked, 3006 linked | free | moved 6 | calls 2 of 2 | scan of 6 with none managed 6 moved",
  "c-twice=ran 1 1 1 | interval completed | c-twice items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 11 | calls 1 of 33 | scan of with none managed 11 moved",
  "c-twice-2=ran 1 1 1 | interval completed | c-twice move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 11 5 unclear | calls 1 of 33",
  "c-twice-3=ran 1 1 1 | interval completed | c-twice move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 11 10 unclear | calls 1 of 33",
  "c-twice-4=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 11 10 unclear look 1 | calls 1 of 33",
  "c-twice-5=ran 1 1 1 | interval completed | c-twice items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 11 10 unclear look 2 | calls 1 of 33",
  "c-twice-6=ran 1 1 1 | interval completed | c-twice items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 11 10 unclear look 3 | calls 1 of 33",
  "c-twice-7=ran 1 1 1 | interval completed | c-twice items+search | processed 1 | complete 0 of 0 | held | 3011 matched move-open, 3012 matched move-open, 3013 matched move-open, 3014 matched move-open, 3015 matched move-open, 3016 matched move-open, 3017 matched move-open, 3018 matched move-open, 3019 matched move-open, 3020 matched move-open, 3021 matched movable | moved 0, unclear 3011, unclear 3012, unclear 3013, unclear 3014, unclear 3015, unclear 3016, unclear 3017, unclear 3018, unclear 3019, unclear 3020, 1 left | calls 2 of 2 | scan of with none managed 10 moved",
  "c-bodiless=ran 1 1 1 | interval completed | c-bodiless items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 | calls 1 of 33 | scan of with none managed 2 moved",
  "c-bodiless-2=ran 1 1 1 | interval completed | c-bodiless move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 2 stopped | calls 1 of 33",
  "c-bodiless-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 2 stopped look 1 | calls 1 of 33",
  "c-bodiless-4=ran 1 1 1 | interval completed | c-bodiless items+search | processed 1 | complete 0 of 0 | held | 3031 matched movable, 3032 matched movable | moved 0, 2 left | calls 2 of 2 | scan of with none managed",
  "c-late=ran 1 1 1 | interval completed | c-late items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-late-2=ran 1 1 1 | interval completed | c-late move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 moved | calls 1 of 33",
  "c-late-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 1 | calls 1 of 33",
  "c-late-4=ran 1 1 1 | interval completed | c-late items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 2 | calls 1 of 33",
  "c-late-5=ran 1 1 1 | interval completed | c-late items+search, itmclate391 offers | processed 1 | complete 1 of 1 | 391 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "c-nowhere=ran 1 1 1 | interval completed | c-nowhere items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "c-nowhere-2=ran 1 1 1 | interval completed | c-nowhere move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 1 1 moved | calls 1 of 33",
  "c-nowhere-3=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 1 | calls 1 of 33",
  "c-nowhere-4=ran 1 1 1 | interval completed | c-nowhere items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 2 | calls 1 of 33",
  "c-nowhere-5=ran 1 1 1 | interval completed | c-nowhere items | processed 1 | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 3 | calls 1 of 33",
  "c-nowhere-6=ran 1 1 0 | interval completed | c-nowhere items+search | processed 1 | complete 0 of 0 | adoption-uncertain so not confirmed | held | 392 matched movable | moved 1 | nothing to confirm | calls 2 of 2 | check.finished",
  "c-nowhere-scan=ran 1 1 1 | interval completed | c-nowhere items+search | processed 1 | complete 0 of 0 | free | calls 1 of 1 | scan of with none managed",
  "c-renewed=ran 1 1 1 | interval completed | c-renewed items+search | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 | calls 1 of 33 | scan of with none managed 6 moved",
  "c-renewed-2=ran 1 1 1 | interval completed | c-renewed move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 5 moved | calls 1 of 33",
  "c-renewed-3=ran 1 1 1 | interval completed | c-renewed move | processed 1 | checking 0 of ? tried 0, due in 0 s | of 6 6 moved | calls 1 of 33",
  "c-renewed-4=ran 1 1 1 | interval completed | processed 1 | checking 0 of ? tried 0, due in 10 s | of 6 6 moved look 1 | calls 1 of 33",
  "c-renewed-5=ran 1 1 1 | interval completed | c-renewed items+search, itmcrenewed3041 offers, itmcrenewed3042 offers, itmcrenewed3043 offers, itmcrenewed3044 offers, itmcrenewed3045 offers, itmcrenewed3046 offers | processed 1 | complete 6 of 6 | 3041 linked, 3042 linked, 3043 linked, 3044 linked, 3045 linked, 3046 linked | free | moved 6 | calls 2 of 2 | scan of 6 with none managed 6 moved",
  "c-earlier=ran 1 1 0 | interval completed | processed 1 | complete 0 of ? | adoption-uncertain so not confirmed | held | 393 matched movable | nothing to confirm | calls 0 of 0 | check.finished",
  "c-read=ran 1 1 1 | interval completed | 211 requests | processed 1 | complete 207 of 207 | number on eBay linked, abroad on eBay linked, nameless on eBay unsupported unreadable, none on eBay linked, partly on eBay unsupported unreadable, several on eBay unsupported lot, zero on eBay linked | held | calls 1 of 1 | scan of 4 with none managed",
  "c-bare=ran 1 1 1 | interval completed | 14 requests | processed 1 | complete 12 of 12 | fewer on eBay linked, moved on eBay linked, numberless on eBay linked, raw on eBay linked, renamed on eBay unsupported descriptors, sealed on eBay unmatched, two on eBay unsupported copies, uncounted on eBay linked, unlike on eBay unsupported contradiction, unread on eBay unsupported quantity, unsearched on eBay unsupported descriptors, unsure on eBay unsupported grading | held | calls 1 of 1 | scan of 5 with none managed",
  "c-bare-managed=ran 1 1 1 | interval completed | 14 requests | processed 1 | complete 12 of 12 | fewer on eBay managed, moved on eBay managed, numberless on eBay managed, raw on eBay managed, renamed on eBay unsupported descriptors, sealed on eBay unmatched, two on eBay unsupported copies, uncounted on eBay managed, unlike on eBay unsupported contradiction, unread on eBay unsupported quantity, unsearched on eBay unsupported descriptors, unsure on eBay unsupported grading | held | calls 1 of 1 | counts: listing-itmcbarefewer sold 0, listing-itmcbaremoved sold 0, listing-itmcbarenumberless sold 0, listing-itmcbareraw sold 0, listing-itmcbareuncounted sold 0 | managed listing-itmcbarefewer, managed listing-itmcbaremoved, managed listing-itmcbarenumberless, managed listing-itmcbareraw, managed listing-itmcbareuncounted, scan of 5 with 5 managed",
  "c-bare-unsearched=ran 1 1 1 | interval completed | 14 requests | processed 1 | complete 12 of 12 | fewer on eBay managed, moved on eBay managed, numberless on eBay managed, raw on eBay managed, renamed on eBay unsupported descriptors, sealed on eBay unmatched, two on eBay unsupported descriptors, uncounted on eBay unsupported quantity-missing, unlike on eBay unsupported descriptors, unread on eBay unsupported quantity, unsearched on eBay unsupported descriptors, unsure on eBay unsupported descriptors | held | calls 1 of 1 | counts: listing-itmcbarefewer sold 0, listing-itmcbaremoved sold 0, listing-itmcbarenumberless sold 0, listing-itmcbareraw sold 0, listing-itmcbareuncounted sold 0 | scan of 5 with 5 managed",
  "c-other=ran 1 1 1 | interval completed | c-other items+search, itmcotherags offers, itmcotherfcg offers, itmcotherfound offers, itmcotherlost offers, itmcotheropen offers, itmcotherrcg offers | processed 1 | complete 6 of 6 | ags on eBay linked, fcg on eBay unmatched, found FCG 9 linked, lost AGS 9 unmatched, open on eBay unmatched, rcg on eBay linked | held | calls 1 of 1 | scan of 3 with none managed",
  "c-count=ran 1 1 1 | interval completed | c-count items+search, itmccountmany offers, itmccountmixed offers, itmccountone offers, itmccountother offers, itmccountpair offers, itmccountresold offers, itmccountsilent offers, itmccountsold offers | processed 1 | complete 8 of 8 | many on eBay unsupported quantity-missing, mixed on eBay unsupported quantity, one on eBay linked, other on eBay unsupported quantity-missing, pair on eBay unsupported quantity-missing, resold on eBay linked, silent on eBay unsupported quantity-missing, sold on eBay unsupported quantity-missing | held | calls 1 of 1 | scan of 2 with none managed",
  "c-title=ran 1 1 1 | interval completed | c-title items+search, itmctitlegarbled offers, itmctitlelone offers, itmctitlenameless offers, itmctitletitled offers, itmctitleuntitled offers | processed 1 | complete 5 of 5 | garbled found linked, linked, linked, titled on eBay linked, untitled found linked | free | calls 1 of 1 | scan of 5 with none managed",
  "c-untold=ran 1 1 1 | interval completed | c-untold items, itmcuntoldcard offers | processed 1 | complete 1 of 1 | linked | held needs-access | scan of 1 with none managed",
  "c-unknown=ran 1 1 1 | interval completed | N-1 offers, N-2 offers, c-unknown items+search | processed 1 | complete 2 of 2 | first found unknown, second found unknown | 3 unknown held | third unknown unmatched | calls 1 of 1 | scan of with none managed",
  "c-unknown-two=ran 1 1 1 | interval completed | N-1 offers, N-2 offers, c-unknown items+search | processed 1 | complete 2 of 2 | first found unmatched, second found unknown | 1 unknown held | third unmatched unmatched | calls 1 of 1 | scan of with none managed",
  "c-unknown-renamed=ran 1 1 1 | interval completed | N-1 offers, N-2 offers, c-unknown items+search | processed 1 | complete 2 of 2 | first renamed unknown, second found unknown | 2 unknown held | third unmatched unmatched | calls 1 of 1 | scan of with none managed",
  "c-unknown-rest=ran 1 1 1 | interval completed | N-1 offers, N-2 offers, c-unknown items+search | processed 1 | complete 2 of 2 | first renamed unmatched, second found unmatched | free | third unmatched unmatched | calls 1 of 1 | scan of with none managed",
  "c-unknown-late=ran 1 1 0 | interval completed | N-1 offers, N-2 offers, c-unknown items+search | processed 1 | complete 2 of 2 | generation-conflict so not confirmed | first renamed unmatched, second found unmatched | free | third unmatched unmatched | nothing to confirm | calls 1 of 1 | check.finished",
  "d-scan=ran 1 1 1 | interval completed | d items+search, itmdcard offers | processed 1 | complete 1 of 1 | card on eBay linked | free | calls 1 of 1 | scan of 1 with none managed",
  "d-stock-changed=ran 1 1 0 | interval completed | d items+search, itmdcard offers | processed 1 | complete 1 of 1 | generation-conflict so not confirmed | card on eBay linked | free | nothing to confirm | calls 1 of 1 | check.finished",
  "d-paused=ran 1 1 0 | interval completed | d-paused items+search, itmdpausedcard offers | processed 1 | failed 1 of 1 | invalid-selection | calls 1 of 1 | connection.paused, check.finished",
  "d-setup=ran 1 1 0 | interval completed | d-setup items | processed 1 | checking 0 of ? tried 0, due in 0 s | calls 0 of 0+0 of 33 | ebay-seller-setup.selected, connection.activated",
  "d-replaced=ran 1 1 0 | interval completed | d-replaced items | processed 1 | checking 0 of ? tried 0, due in 0 s | calls 0 of 0+0 of 33 | ebay-seller-setup.selected, connection.activated",
  "d-elsewhere=ran 1 1 0 | interval completed | d-elsewhere items+search, itmdelsewherecard offers | processed 1 | checking 1 of 1 tried 1, due in 5 s | calls 1 of 33",
  "d-setup-next=ran 1 1 1 | interval completed | d-setup items+search, itmdsetupcard offers | processed 1 | complete 1 of 1 | card on eBay linked | free | calls 0 of 0+1 of 1 | scan of 1 with none managed",
  "d-replaced-next=ran 1 1 1 | interval completed | d-replaced items+search, itmdreplacedcard offers | processed 1 | complete 1 of 1 | card on eBay linked | free | calls 0 of 0+1 of 1 | scan of 1 with none managed",
  "e-halfway=ran 1 1 0 | interval completed | e items, itmefive offers, itmefour offers, itmeone offers, itmesix offers, itmethree offers, itmetwo offers | processed 1 | checking 4 of 6 tried 1, due in 5 s | calls 0 of 33",
  "e-resumed=ran 1 1 1 | interval completed | e items+search, itmefive offers, itmesix offers | processed 1 | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1 | scan of 6 with none managed",
  "e-again=ran 1 1 0 | interval completed | e items, itmefive offers, itmefour offers, itmeone offers, itmesix offers, itmethree offers, itmetwo offers | processed 1 | checking 4 of 6 tried 1, due in 5 s | calls 0 of 33",
  "e-changed=ran 1 1 1 | interval completed | e items+search, itmefive offers, itmefour offers, itmeone offers, itmesix offers, itmethree offers, itmetwo offers | processed 1 | complete 5 of 5 restarted 1 | five on eBay linked, four on eBay linked, one on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1 | scan of 5 with none managed",
  "e-handed=ran 1 1 0 | interval completed | e-handed items, itmehandedfive offers, itmehandedfour offers, itmehandedone offers, itmehandedsix offers, itmehandedthree offers, itmehandedtwo offers | processed 1 | checking 4 of 6 tried 1, due in 5 s | calls 0 of 33",
  "e-handed-over=ran 1 1 1 | interval completed | e-handed items+search, itmehandedfive offers, itmehandedfour offers, itmehandedone offers, itmehandedsix offers, itmehandedthree offers, itmehandedtwo offers | complete 6 of 6 restarted 1 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1 | scan of 6 with none managed",
  "e-down=ran 1 1 0 | interval completed | e-down items | processed 1 | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "e-down-again=ran 1 1 0 | interval completed | e-down items | processed 1 | checking 0 of ? tried 2, due in 5 s | calls 0 of 33",
  "e-down-at-last=ran 1 1 0 | interval completed | e-down items | processed 1 | failed 0 of ? | incomplete | calls 0 of 0 | check.finished",
  "e-denied=ran 1 1 0 | interval completed | e-denied items | processed 1 | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "e-limited=ran 1 1 0 | interval completed | e-limited items | processed 1 | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "e-text=ran 1 1 0 | interval completed | e-text items | processed 1 | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "e-short=ran 1 1 0 | interval completed | e-short items | processed 1 | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "e-unnamed=ran 1 1 0 | interval completed | e-unnamed items | processed 1 | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "e-graphql=ran 1 1 1 | interval completed | e-graphql items+search, itmegraphqlcard offers | processed 1 | complete 1 of 1 | card on eBay linked | held unreadable | calls 1 of 1 | scan of 1 with none managed",
  "e-shape=ran 1 1 1 | interval completed | e-shape items+search, itmeshapecard offers | processed 1 | complete 1 of 1 | card on eBay linked | held unreadable | calls 1 of 1 | scan of 1 with none managed",
  "e-forbidden=ran 1 1 1 | interval completed | e-forbidden items+search, itmeforbiddencard offers | processed 1 | complete 1 of 1 | card on eBay linked | held unreadable | calls 1 of 1 | scan of 1 with none managed",
  "e-census-down=ran 1 1 0 | interval completed | e-census-down items+search, itmecensusdowncard offers | processed 1 | checking 1 of 1 tried 1, due in 5 s | calls 1 of 33",
  "e-uncounted=ran 1 1 0 | interval completed | e-uncounted items+search, itmeuncountedcard offers | processed 1 | checking 1 of 1 tried 1, due in 5 s | calls 1 of 33",
  "e-left-out-scan=ran 1 1 1 | interval completed | e-left-out items+search, itmeleftoutcard offers | processed 1 | complete 1 of 1 | card on eBay linked | free | calls 1 of 1 | scan of 1 with none managed",
  "e-left-out=ran 1 1 0 | interval completed | e-left-out items, itmeleftoutcard offers | processed 1 | checking 0 of 0 tried 1, due in 5 s | calls 0 of 33",
  "e-many=ran 1 1 0 | interval completed | 106 requests | processed 1 | checking 101 of 101 tried 1, due in 5 s | calls 3 of 33",
  "e-many-expired=ran 1 1 0 | interval completed | e-many items+items+search | processed 1 | checking 101 of 101 tried 2, due in 5 s | calls 4 of 33",
  "e-many-read=ran 1 1 1 | interval completed | e-many items+items+search+search+search | processed 1 | complete 101 of 101 | 101 rows | 106 unknown held | more 1 unknown unmatched, more 2 unknown unmatched, more 3 unknown unmatched, more 4 unknown unmatched, more 5 unknown unmatched | calls 7 of 7 | scan of with none managed",
  "e-no-census=ran 1 1 1 | interval completed | e-no-census items, itmenocensuscard offers | processed 1 | complete 1 of 1 | card on eBay linked | held needs-access | scan of 1 with none managed",
  "e-read-only=ran 1 1 1 | interval completed | e-read-only items+search, itmereadonlycard offers | processed 1 | complete 1 of 1 | card on eBay unsupported | held | calls 1 of 1 | check.finished",
  "e-spent=ran 1 1 1 | interval completed | e-spent items, itmespentcard offers | processed 1 | complete 1 of 1 | card on eBay linked | held deferred | calls 33 of 33 | scan of 1 with none managed",
  "e-restarted=ran 1 1 0 | interval completed | processed 1 | failed 0 of ? restarted 3 | inventory-changing | calls 0 of 0 | check.finished",
  "e-too-late=ran 1 1 0 | interval completed | processed 1 | failed 0 of ? | check-timeout | calls 0 of 0 | check.finished",
  "e-tried=ran 1 1 0 | interval completed | processed 1 | failed 0 of ? | incomplete | calls 0 of 0 | check.finished",
  "f-listed=ran 3 3 3 | interval completed | itmffirst offers+store+draft+publish, itmfsecond offers+store+draft+publish, itmfthird offers+store+draft+publish | processed 3 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmffirst sold 0, listing-itmfsecond sold 0, listing-itmfthird sold 0 | managed listing-itmffirst, managed listing-itmfsecond, managed listing-itmfthird, scan of 3 with 3 managed",
  "f-checked=ran 1 1 1 | interval completed | f items+search, itmffirst offers, itmfsecond offers, itmfthird offers | processed 1 | complete 3 of 3 | first 1/99 managed, second 1/99 managed, PSA 10 third 1/99 managed | free | calls 1 of 1 | counts: listing-itmffirst sold 0, listing-itmfsecond sold 0, listing-itmfthird sold 0 | scan of 3 with 3 managed",
  "f-stated=ran 4 4 4 | interval completed | itmfstatedmint offers+store+draft+publish, itmfstatedpristine offers+store+draft+publish, itmfstatedsplit offers+store+draft+publish, itmfstatedword offers+store+draft+publish | processed 4 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmfstatedmint sold 0, listing-itmfstatedpristine sold 0, listing-itmfstatedsplit sold 0, listing-itmfstatedword sold 0 | managed listing-itmfstatedmint, managed listing-itmfstatedpristine, managed listing-itmfstatedsplit, managed listing-itmfstatedword, scan of 4 with 4 managed",
  "f-stated-checked=ran 1 1 1 | interval completed | f-stated items+search, itmfstatedmint offers, itmfstatedpristine offers, itmfstatedsplit offers, itmfstatedword offers | processed 1 | complete 4 of 4 | mint 1/99 Mint condition managed, pristine 1/99 Pristine condition managed, AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA Mint condition managed, AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA Mint condition managed | free | calls 1 of 1 | counts: listing-itmfstatedmint sold 0, listing-itmfstatedpristine sold 0, listing-itmfstatedsplit sold 0, listing-itmfstatedword sold 0 | scan of 4 with 4 managed",
  "f-many=ran 8 8 8 | interval completed | itmfmanyn0 offers+store+draft+publish, itmfmanyn1 offers+store+draft+publish, itmfmanyn2 offers+store+draft+publish, itmfmanyn3 offers+store+draft+publish, itmfmanyn4 offers+store+draft+publish, itmfmanyn5 offers+store+draft+publish, itmfmanyn6 offers+store+draft+publish, itmfmanyn7 offers+store+draft+publish | processed 8 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmfmanyn0 sold 0, listing-itmfmanyn1 sold 0, listing-itmfmanyn2 sold 0, listing-itmfmanyn3 sold 0, listing-itmfmanyn4 sold 0, listing-itmfmanyn5 sold 0, listing-itmfmanyn6 sold 0, listing-itmfmanyn7 sold 0 | managed listing-itmfmanyn0, managed listing-itmfmanyn1, managed listing-itmfmanyn2, managed listing-itmfmanyn3, managed listing-itmfmanyn4, managed listing-itmfmanyn5, managed listing-itmfmanyn6, managed listing-itmfmanyn7, scan of 8 with 8 managed",
  "f-refused=ran 4 4 0 | interval completed | itmfrefuseddraft offers+store+draft, itmfrefusedoffers offers, itmfrefusedpublish offers+store+draft+publish, itmfrefusedstore offers+store | processed 4 | complete 0 of 0 | free | calls 1 of 1 | wanted: draft refused (eBay does not like the draft.), offers refused (eBay does not like the offers.), publish refused (eBay does not like the publish.), store refused (eBay does not like the store.)",
  "f-refused-again=ran 4 4 3 | interval completed | itmfrefuseddraft offers+store+draft, itmfrefusedoffers offers+store+draft+publish, itmfrefusedpublish offers+store+revise+publish, itmfrefusedstore offers+store+draft+publish | processed 4 | complete 0 of 0 | free | calls 1 of 1 | wanted: draft refused (eBay does not like the draft.) | counts: listing-itmfrefusedoffers sold 0, listing-itmfrefusedpublish sold 0, listing-itmfrefusedstore sold 0 | managed listing-itmfrefusedoffers, managed listing-itmfrefusedstore, managed listing-itmfrefusedpublish, scan of 3 with 3 managed",
  "f-lost=ran 3 3 0 | interval completed | itmflostfound offers+store+draft+publish, itmflosthidden offers+store+draft+publish, itmflostunsent offers+store+draft | processed 3 | complete 0 of 0 | free | calls 1 of 1 | wanted: found tried 1, due in 60 s publishing, hidden tried 1, due in 60 s publishing, unsent tried 1, due in 60 s",
  "f-found=ran 3 3 2 | interval completed | itmflostfound offers, itmflosthidden offers, itmflostunsent offers+store+revise+publish | processed 3 | complete 0 of 0 | free | calls 1 of 1 | wanted: hidden tried 2, due in 120 s publishing | counts: listing-itmflostfound sold 0, listing-itmflostunsent sold 0 | managed listing-itmflostfound, managed listing-itmflostunsent, scan of 2 with 2 managed",
  "f-hidden=ran 1 1 0 | interval completed | itmflosthidden offers+store+revise+publish | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: hidden tried 3, due in 240 s publishing | counts: listing-itmflostfound sold 0, listing-itmflostunsent sold 0",
  "f-hidden-to-the-last=ran 1 1 0 | interval completed | itmflosthidden offers+store+revise+publish | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: hidden refused (Try again later.) | counts: listing-itmflostfound sold 0, listing-itmflostunsent sold 0",
  "f-down-after-0=ran 1 1 0 | interval completed | itmfdowncard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 1, due in 60 s",
  "f-down-after-1=ran 1 1 0 | interval completed | itmfdowncard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 2, due in 120 s",
  "f-down-after-4=ran 1 1 0 | interval completed | itmfdowncard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 5, due in 960 s",
  "f-down-after-5=ran 1 1 0 | interval completed | itmfdowncard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 6, due in 1800 s",
  "f-down-after-10=ran 1 1 0 | interval completed | itmfdowncard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 11, due in 1800 s",
  "f-down-after-11=ran 1 1 0 | interval completed | itmfdowncard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card unanswered",
  "g-true=ran 6 6 2 | interval completed | itmgcard offers+store+draft+publish, itmgchanged offers+store+draft, itmgdrafted offers+store+revise+publish, itmglive offers, itmgsold offers | processed 6 | complete 0 of 0 | free | calls 1 of 1 | wanted: changed tried 1, due in 0 s, live already-listed, same tried 0, due in 0 s | counts: listing-itmgcard sold 0, listing-itmgdrafted sold 0 | managed listing-itmgcard, managed listing-itmgdrafted, scan of 2 with 2 managed",
  "g-true-next=ran 2 2 1 | interval completed | itmgcard offers, itmgchanged offers+store+revise+publish | processed 2 | complete 0 of 0 | free | calls 1 of 1 | wanted: live already-listed, same already-listed | counts: listing-itmgcard sold 0, listing-itmgchanged sold 0, listing-itmgdrafted sold 0 | managed listing-itmgchanged, scan of 3 with 3 managed",
  "g-provider-held=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due in 120 s",
  "g-seller-held=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due in 120 s",
  "g-cutover=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due in 120 s",
  "g-paused=ran 0 0 0 | interval completed | processed 0 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due",
  "g-checking=ran 1 1 0 | interval completed | processed 1 | checking 0 of ? tried 0, due later | calls 0 of 33 | wanted: card tried 0, due in 120 s",
  "g-checked=ran 1 1 1 | interval completed | g-stopped items+search | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due | check.finished",
  "g-unset=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due in 120 s",
  "g-late=ran 1 1 0 | interval completed | itmglatecard offers+store+draft+publish | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due in 60 s publishing | connection.paused",
  "g-late-recorded=ran 1 1 1 | interval completed | itmglatecard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmglatecard sold 0 | managed listing-itmglatecard, scan of 1 with 1 managed",
  "g-silent=ran 1 1 0 | interval completed | itmgsilentcard offers+store+draft+publish | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 1, due in 60 s publishing",
  "g-silent-found=ran 1 1 1 | interval completed | itmgsilentcard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmgsilentcard sold 0 | managed listing-itmgsilentcard, scan of 1 with 1 managed",
  "g-damaged=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due in 120 s",
  "h-policy-gone=ran 2 2 0 | interval completed | processed 2 | complete 0 of 0 | free | calls 1 of 1 | wanted: here tried 0, due in 600 s, there tried 0, due in 600 s",
  "h-unanswered=ran 2 2 0 | interval completed | processed 2 | complete 0 of 0 | free | calls 1 of 1 | wanted: here tried 0, due in 600 s, there tried 0, due in 600 s",
  "h-unreadable=ran 1 1 0 | interval completed | processed 2 | complete 0 of 0 | free | calls 1 of 1 | wanted: here tried 0, due in 120 s, there tried 0, due in 120 s",
  "h-location-shut=ran 2 2 1 | interval completed | itmhhere offers+store+draft+publish | processed 2 | complete 0 of 0 | free | calls 1 of 1 | wanted: there tried 0, due in 600 s | counts: listing-itmhhere sold 0 | managed listing-itmhhere, scan of 1 with 1 managed",
  "h-mended=ran 1 1 1 | interval completed | itmhthere offers+store+draft+publish | processed 1 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmhhere sold 0, listing-itmhthere sold 0 | managed listing-itmhthere, scan of 2 with 2 managed",
  "h-lost=ran 2 2 0 | interval completed | itmhlostunseen offers+store+draft+publish, itmhlostup offers+store+draft+publish | processed 2 | complete 0 of 0 | free | calls 1 of 1 | wanted: unseen tried 1, due in 60 s publishing, up tried 1, due in 60 s publishing",
  "h-looked-for=ran 2 2 1 | interval completed | itmhlostunseen offers, itmhlostup offers | processed 2 | complete 0 of 0 | free | calls 1 of 1 | wanted: unseen tried 2, due in 120 s publishing | counts: listing-itmhlostup sold 0 | managed listing-itmhlostup, scan of 1 with 1 managed",
  "h-not-up=ran 1 1 0 | interval completed | itmhlostunseen offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: unseen tried 0, due in 600 s | counts: listing-itmhlostup sold 0",
  "h-nothing-to-look-for=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: unseen tried 0, due in 600 s | counts: listing-itmhlostup sold 0",
  "h-lost-mended=ran 1 1 0 | interval completed | itmhlostunseen offers | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: unseen already-listed | counts: listing-itmhlostup sold 0",
  "h-breaking=ran 1 1 0 | interval completed | itmhbreakingcard offers+store+draft | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 1, due in 0 s",
  "h-broken=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due in 600 s",
  "h-sold=ran 1 1 0 | interval completed | itmhbreakingcard offers | processed 1 | complete 0 of 0 | free | calls 1 of 1",
  "i-left=ran 1 1 1 | interval completed | TOOL-I-GONE offers, TOOL-I-HELD offers, TOOL-I-OFF offers, TOOL-I-OVER offers, TOOL-I-UP offers, i items+search | processed 1 | complete 5 of 5 | gone on eBay unsupported sold-out, held on eBay unsupported on-hold, off on eBay unsupported ended, over on eBay unsupported ended, up on eBay unmatched | held | outside missing unmatched, left unmatched unmatched, spent missing quantity | calls 1 of 1 | scan of with none managed",
  "i-slabs=ran 10 10 6 | interval completed | itmifresh offers+store+draft+publish, itmigone offers+store+draft+publish, itmiheld offers, itmileft offers, itmioff offers+store+draft+publish, itmioutside offers, itmiover offers+store+draft+publish, itmiraw offers+store+draft+publish, itmispent offers+store+draft+publish, itmiup offers | processed 10 | complete 5 of 5 | gone on eBay unsupported sold-out, held on eBay unsupported on-hold, off on eBay unsupported ended, over on eBay unsupported ended, up on eBay unmatched | held | outside missing unmatched, left unmatched unmatched, spent missing quantity | calls 1 of 1 | counts: listing-itmifresh sold 0, listing-itmigone sold 0, listing-itmioff sold 0, listing-itmiover sold 0, listing-itmiraw sold 0, listing-itmispent sold 0 | managed listing-itmifresh, managed listing-itmigone, managed listing-itmioff, managed listing-itmiover, managed listing-itmiraw, managed listing-itmispent, scan of 6 with 6 managed",
  "i-broken=ran 2 2 0 | interval completed | itmibrokenup offers | processed 2 | complete 1 of 1 | up on eBay unmatched | held | calls 1 of 1 | wanted: fresh tried 0, due in 600 s",
  "i-late=ran 1 1 0 | interval completed | itmilatecard offers+store+draft | processed 1 | complete 1 of 1 | up on eBay unmatched | held | calls 1 of 1 | wanted: card tried 1, due in 0 s",
  "i-late-next=ran 1 1 0 | interval completed | itmilatecard offers | processed 1 | complete 1 of 1 | up on eBay unmatched | held | calls 1 of 1",
  "i-unconfirmed=ran 1 1 0 | interval completed | i-unread items+search | processed 1 | complete 0 of 0 | generation-conflict so not confirmed | free | nothing to confirm | calls 1 of 1 | wanted: card tried 0, due later | check.finished",
  "i-unread=ran 1 1 0 | interval completed | processed 1 | complete 0 of 0 | generation-conflict so not confirmed | free | nothing to confirm | calls 1 of 1 | wanted: card tried 0, due in 120 s",
  "i-checked=ran 1 1 1 | interval completed | i-unread items+search | processed 1 | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 0, due later | check.finished",
  "i-listed=ran 1 1 1 | interval completed | itmiunreadcard offers+store+draft+publish | processed 1 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmiunreadcard sold 0 | managed listing-itmiunreadcard, scan of 1 with 1 managed",
  "j-unusable=ran 1 1 0 | interval completed | failed 0 of ? | credential-not-current | calls 0 of 0 | check.finished",
  "k-asked=died | interval unfinished | k-asked items | checking 0 of ? tried 1, due in 90 s | calls 0 of 33",
  "k-asked-mended=ran 1 1 1 | interval completed | itmkaskedfive offers, itmkaskedfour offers, itmkaskedone offers, itmkaskedsix offers, itmkaskedthree offers, itmkaskedtwo offers, k-asked items+search | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1 | scan of 6 with none managed",
  "k-halfway=died | interval unfinished | itmkhalfwayfive offers, itmkhalfwayfour offers, itmkhalfwayone offers, itmkhalfwaysix offers, itmkhalfwaythree offers, itmkhalfwaytwo offers, k-halfway items | checking 4 of 6 tried 1, due in 90 s | calls 0 of 33",
  "k-halfway-mended=ran 1 1 1 | interval completed | itmkhalfwayfive offers, itmkhalfwaysix offers, k-halfway items+search | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1 | scan of 6 with none managed",
  "k-recording=died | interval unfinished | itmkrecordingfive offers, itmkrecordingfour offers, itmkrecordingone offers, itmkrecordingsix offers, itmkrecordingthree offers, itmkrecordingtwo offers, k-recording items+search | checking 6 of 6 tried 1, due in 90 s | calls 1 of 33",
  "k-recording-mended=ran 1 1 1 | interval completed | k-recording items | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1 | scan of 6 with none managed",
  "k-stolen=lease lost | interval unfinished | itmkstolenfive offers, itmkstolenfour offers, itmkstolenone offers, itmkstolensix offers, itmkstolenthree offers, itmkstolentwo offers, k-stolen items+search | checking 6 of 6 tried 1, due in 5 s | calls 1 of 33",
  "k-stolen-mended=ran 1 1 1 | interval completed | k-stolen items+search | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 2 of 2 | scan of 6 with none managed",
  "k-cut=drain unconfirmed | interval unfinished | itmkcutfive offers, itmkcutfour offers, itmkcutone offers, itmkcutsix offers, itmkcutthree offers, itmkcuttwo offers, k-cut items+search | checking 6 of 6 tried 1, due in 5 s | calls 1 of 33",
  "k-cut-mended=ran 1 1 1 | interval completed | k-cut items+search | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 2 of 2 | scan of 6 with none managed",
  "k-locked=ran 1 1 1 | interval completed | itmklockedfive offers, itmklockedfour offers, itmklockedone offers, itmklockedsix offers, itmklockedthree offers, itmklockedtwo offers, k-locked items+search | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1 | scan of 6 with none managed",
  "k-locked-mended=ran 0 0 0 | interval completed | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 1 of 1",
  "k-locked-out=ran 1 0 0 | interval unfinished | itmklockedoutfive offers, itmklockedoutfour offers, itmklockedoutone offers, itmklockedoutsix offers, itmklockedoutthree offers, itmklockedouttwo offers, k-locked-out items+search | checking 6 of 6 tried 1, due in 5 s | calls 1 of 33",
  "k-locked-out-mended=ran 1 1 1 | interval completed | k-locked-out items+search | complete 6 of 6 | five on eBay linked, four on eBay linked, one on eBay linked, six on eBay linked, three on eBay linked, two on eBay linked | free | calls 2 of 2 | scan of 6 with none managed",
  "k-move-asked-before-1=ran 1 1 1 | interval completed | k-move-asked items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "k-move-asked=died | interval unfinished | k-move-asked move | checking 0 of ? tried 1, due in 90 s | of 1 1 sent | calls 1 of 33",
  "k-move-asked-mended=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "k-move-asked-mended-2=ran 1 1 1 | interval completed | itmkmoveasked700 offers, k-move-asked items+search | complete 1 of 1 | 700 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "k-move-asked-scan=ran 1 1 1 | interval completed | itmkmoveasked700 offers, k-move-asked items+search | complete 1 of 1 | 700 linked | free | calls 1 of 1 | check.finished",
  "k-move-stolen-before-1=ran 1 1 1 | interval completed | k-move-stolen items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "k-move-stolen=lease lost | interval completed | k-move-stolen move | checking 0 of ? tried 0, due in 0 s | of 1 1 moved | calls 1 of 33",
  "k-move-stolen-mended=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 1 | calls 1 of 33",
  "k-move-stolen-mended-2=ran 1 1 1 | interval completed | itmkmovestolen701 offers, k-move-stolen items+search | complete 1 of 1 | 701 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "k-move-stolen-scan=ran 1 1 1 | interval completed | itmkmovestolen701 offers, k-move-stolen items+search | complete 1 of 1 | 701 linked | free | calls 1 of 1 | check.finished",
  "k-move-cut-before-1=ran 1 1 1 | interval completed | k-move-cut items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "k-move-cut=drain unconfirmed | interval unfinished | k-move-cut move | checking 0 of ? tried 1, due in 5 s | of 1 1 sent | calls 1 of 33",
  "k-move-cut-mended=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "k-move-cut-mended-2=ran 1 1 1 | interval completed | itmkmovecut702 offers, k-move-cut items+search | complete 1 of 1 | 702 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "k-move-cut-scan=ran 1 1 1 | interval completed | itmkmovecut702 offers, k-move-cut items+search | complete 1 of 1 | 702 linked | free | calls 1 of 1 | check.finished",
  "k-move-recording=died | interval unfinished | k-move-recording items+search | checking 0 of 0 tried 1, due in 90 s | calls 1 of 33",
  "k-move-recording-mended=ran 1 1 1 | interval completed | k-move-recording items | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "k-move-recording-mended-2=ran 1 1 1 | interval completed | k-move-recording move | checking 0 of ? tried 0, due in 0 s | of 1 1 moved | calls 1 of 33",
  "k-move-recording-mended-3=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 1 1 moved look 1 | calls 1 of 33",
  "k-move-recording-mended-4=ran 1 1 1 | interval completed | itmkmoverecording703 offers, k-move-recording items+search | complete 1 of 1 | 703 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "k-move-recording-scan=ran 1 1 1 | interval completed | itmkmoverecording703 offers, k-move-recording items+search | complete 1 of 1 | 703 linked | free | calls 1 of 1 | check.finished",
  "k-move-answered-before-1=ran 1 1 1 | interval completed | k-move-answered items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "k-move-answered=died | interval unfinished | k-move-answered move | checking 0 of ? tried 1, due in 90 s | of 1 1 sent | calls 1 of 33",
  "k-move-answered-mended=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "k-move-answered-mended-2=ran 1 1 1 | interval completed | itmkmoveanswered704 offers, k-move-answered items+search | complete 1 of 1 | 704 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "k-move-answered-scan=ran 1 1 1 | interval completed | itmkmoveanswered704 offers, k-move-answered items+search | complete 1 of 1 | 704 linked | free | calls 1 of 1 | check.finished",
  "k-move-unmade-before-1=ran 1 1 1 | interval completed | k-move-unmade items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "k-move-unmade=died | interval unfinished | k-move-unmade move | checking 0 of ? tried 1, due in 90 s | of 1 1 sent | calls 1 of 33",
  "k-move-unmade-mended=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "k-move-unmade-mended-2=ran 1 1 1 | interval completed | k-move-unmade items | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 2 | calls 1 of 33",
  "k-move-unmade-mended-3=ran 1 1 1 | interval completed | k-move-unmade items | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 3 | calls 1 of 33",
  "k-move-unmade-mended-4=ran 1 1 1 | interval completed | k-move-unmade items+search | complete 0 of 0 | held | 705 matched move-open | moved 0, unclear 705 | calls 2 of 2 | scan of with none managed 1 moved",
  "k-move-unmade-scan=ran 1 1 1 | interval completed | k-move-unmade items+search | complete 0 of 0 | held | 705 matched movable | calls 1 of 1 | check.finished",
  "k-move-many-before-1=ran 1 1 1 | interval completed | k-move-many items+search | checking 0 of ? tried 0, due in 0 s | of 26 | calls 1 of 33 | scan of with none managed 26 moved",
  "k-move-many-before-2=ran 1 1 1 | interval completed | k-move-many move | checking 0 of ? tried 0, due in 0 s | of 26 5 moved | calls 1 of 33",
  "k-move-many=died | interval unfinished | k-move-many move | checking 0 of ? tried 1, due in 90 s | of 26 5 sent 5 moved | calls 1 of 33",
  "k-move-many-mended=ran 1 1 1 | interval completed | k-move-many move | checking 0 of ? tried 0, due in 0 s | of 26 10 moved 5 unclear | calls 1 of 33",
  "k-move-many-mended-2=ran 1 1 1 | interval completed | k-move-many move | checking 0 of ? tried 0, due in 0 s | of 26 15 moved 5 unclear | calls 1 of 33",
  "k-move-many-mended-3=ran 1 1 1 | interval completed | k-move-many move | checking 0 of ? tried 0, due in 0 s | of 26 20 moved 5 unclear | calls 1 of 33",
  "k-move-many-mended-4=ran 1 1 1 | interval completed | k-move-many move | checking 0 of ? tried 0, due in 0 s | of 26 20 moved 1 refused 5 unclear | calls 1 of 33",
  "k-move-many-mended-5=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 26 20 moved 1 refused 5 unclear look 1 | calls 1 of 33",
  "k-move-many-mended-6=ran 1 1 1 | interval completed | 27 requests | complete 25 of 25 | 25 rows | held | fixed-7100 matched movable | moved 25, not fixed-7100 25718 | calls 2 of 2 | scan of 25 with none managed 25 moved",
  "k-move-many-scan=ran 1 1 1 | interval completed | 27 requests | complete 25 of 25 | 25 rows | held | fixed-7100 matched movable | calls 1 of 1 | check.finished",
  "k-draft-asked=died | interval unfinished | itmkdraftaskedcard offers+store+draft | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 1, due in 300 s",
  "k-draft-asked-mended=ran 1 1 1 | interval completed | itmkdraftaskedcard offers+store+revise+publish | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmkdraftaskedcard sold 0 | managed listing-itmkdraftaskedcard, scan of 1 with 1 managed",
  "k-publish-asked=died | interval unfinished | itmkpublishaskedcard offers+store+draft+publish | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 1, due in 300 s publishing",
  "k-publish-asked-mended=ran 1 1 1 | interval completed | itmkpublishaskedcard offers | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmkpublishaskedcard sold 0 | managed listing-itmkpublishaskedcard, scan of 1 with 1 managed",
  "k-publish-stolen=lease lost | interval completed | itmkpublishstolencard offers+store+draft+publish | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmkpublishstolencard sold 0 | managed listing-itmkpublishstolencard, scan of 1 with 1 managed",
  "k-publish-stolen-mended=ran 0 0 0 | interval completed | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmkpublishstolencard sold 0",
  "k-publish-cut=drain unconfirmed | interval unfinished | itmkpublishcutcard offers+store+draft+publish | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 1, due in 300 s publishing",
  "k-publish-cut-mended=ran 1 1 1 | interval completed | itmkpublishcutcard offers | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmkpublishcutcard sold 0 | managed listing-itmkpublishcutcard, scan of 1 with 1 managed",
  "k-publish-recording=died | interval unfinished | itmkpublishrecordingcard offers+store+draft+publish | complete 0 of 0 | free | calls 1 of 1 | wanted: card tried 1, due in 300 s publishing",
  "k-publish-recording-mended=ran 1 1 1 | interval completed | itmkpublishrecordingcard offers | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmkpublishrecordingcard sold 0 | managed listing-itmkpublishrecordingcard, scan of 1 with 1 managed",
  "l-at-once=ran 1 1 1 | processed 1 | itmlonecard offers, itmltwocard offers, l-one items+search, l-two items+search",
  "l-at-once-l-one=complete 1 of 1 | card on eBay linked | free | calls 1 of 1",
  "l-at-once-l-two=complete 1 of 1 | card on eBay linked | free | calls 1 of 1",
  "l-incumbent=processed 1 | itmlonecard offers, l-one items+search | complete 1 of 1 | card on eBay managed | free | calls 1 of 1 | counts: listing-itmlonecard sold 0",
  "l-native=ran 1 1 1 | interval completed | itmlonecard offers, l-one items+search | complete 1 of 1 | card on eBay managed | free | calls 1 of 1 | counts: listing-itmlonecard sold 0 | check.finished",
  "l-move-taken-begun=ran 1 1 1 | l-move-taken items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33",
  "l-move-taken=ran 1 1 0 | processed 1 | l-move-taken move | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "l-move-taken-then-1=processed 1 | itmlmovetaken720 offers, l-move-taken items+search | complete 1 of 1 | 720 linked | free | moved 1 | calls 2 of 2",
  "l-move-given-begun=processed 1 | l-move-given items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33",
  "l-move-given=processed 1 | ran 1 1 1 | l-move-given move | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "l-move-given-then-1=ran 1 1 1 | itmlmovegiven721 offers, l-move-given items+search | complete 1 of 1 | 721 linked | free | moved 1 | calls 2 of 2",
  "l-sent-at-once=ran 1 1 1 | processed 1 | itmlfourcard offers+store+draft+publish, itmlthreecard offers+store+draft+publish",
  "l-sent-at-once-l-three=complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmlthreecard sold 0",
  "l-sent-at-once-l-four=complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmlfourcard sold 0",
  "m-silent=ran 1 1 0 | interval completed | m items | checking 0 of ? tried 1, due in 5 s | calls 0 of 33",
  "m-answered=ran 1 1 1 | interval completed | itmmcard offers, m items+search | complete 1 of 1 | card on eBay linked | free | calls 1 of 1 | scan of 1 with none managed",
  "m-move-begun=ran 1 1 1 | interval completed | m-move items+search | checking 0 of ? tried 0, due in 0 s | of 1 | calls 1 of 33 | scan of with none managed 1 moved",
  "m-move-silent=ran 1 1 1 | interval completed | m-move move | checking 0 of ? tried 0, due in 0 s | of 1 1 unclear | calls 1 of 33",
  "m-move-later=ran 1 1 1 | interval completed | checking 0 of ? tried 0, due in 10 s | of 1 1 unclear look 1 | calls 1 of 33",
  "m-move-later-2=ran 1 1 1 | interval completed | itmmmove710 offers, m-move items+search | complete 1 of 1 | 710 linked | free | moved 1 | calls 2 of 2 | scan of 1 with none managed 1 moved",
  "m-late=ran 6 6 0 | interval completed | itmmlaten0 offers, itmmlaten1 offers, itmmlaten2 offers, itmmlaten3 offers, itmmlaten4 offers, itmmlaten5 offers+store+draft | complete 0 of 0 | free | calls 1 of 1 | wanted: n0 tried 1, due in 60 s, n1 tried 1, due in 60 s, n2 tried 1, due in 60 s, n3 tried 1, due in 60 s, n4 tried 1, due in 60 s, n5 tried 1, due in 60 s",
  "m-late-next=ran 6 6 6 | interval completed | itmmlaten0 offers+store+draft+publish, itmmlaten1 offers+store+draft+publish, itmmlaten2 offers+store+draft+publish, itmmlaten3 offers+store+draft+publish, itmmlaten4 offers+store+draft+publish, itmmlaten5 offers+store+revise+publish | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmmlaten0 sold 0, listing-itmmlaten1 sold 0, listing-itmmlaten2 sold 0, listing-itmmlaten3 sold 0, listing-itmmlaten4 sold 0, listing-itmmlaten5 sold 0 | managed listing-itmmlaten0, managed listing-itmmlaten1, managed listing-itmmlaten2, managed listing-itmmlaten3, managed listing-itmmlaten4, managed listing-itmmlaten5, scan of 6 with 6 managed",
  "n-woke=ran 1 1 1 | interval completed | itmncard offers+store+draft+publish | processed 1 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmncard sold 0 | managed listing-itmncard, scan of 1 with 1 managed",
  "n-wakes=channels channels.channel-listing.existing-managed | channels channels.ebay-listing-scan.completed",
  "n-incumbent-wakes=",
  "n-unneeded=a-without-an-application",
  "o-games=ran 6 6 4 | interval completed | itmogamesblood offers+store+draft+publish, itmogamesboth offers+store+draft+publish, itmogamesknown offers+store+draft+publish, itmogamesrenamed offers+store+draft+publish, itmogamestwo offers, itmogamesunnamed offers | processed 6 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmogamesblood sold 0, listing-itmogamesboth sold 0, listing-itmogamesknown sold 0, listing-itmogamesrenamed sold 0 | managed listing-itmogamesblood, managed listing-itmogamesboth, managed listing-itmogamesknown, managed listing-itmogamesrenamed, scan of 4 with 4 managed",
  "p-origins=ran 1 1 1 | interval completed | P-IDLE offers, P-LIVE offers, P-OVER offers, P-SPENT offers, P-UNSAID offers, p items+search | processed 1 | complete 5 of 5 | idle on eBay unknown, live on eBay unknown, over on eBay unknown, spent on eBay unknown, unsaid on eBay unknown | 6 unknown held | searched unknown unmatched | calls 1 of 1 | counts: listing-P-GONE sold 0 ended | scan of with none managed",
  "p-origins-kept=gone missing | gone-before missing before | gone-confirmed missing confirmed before | gone-confirmed-since missing before confirmed since | gone-linked missing | idle | idle-missing missing before | live seen | live-since | noted seen | noted-gone missing | over missing | searched seen | sold-before seen | sold-lately missing before | spent missing | unsaid confirmed before",
  "p-unmanaged=ran 1 1 1 | interval completed | itmpmanagedcard offers, p-managed items+search | processed 1 | complete 1 of 1 | card on eBay linked | free | calls 1 of 1 | scan of 1 with none managed",
  "p-unmanaged-kept=card seen",
  "p-managed=ran 1 1 1 | interval completed | itmpmanagedcard offers, p-managed items+search | processed 1 | complete 1 of 1 | card on eBay managed | free | calls 1 of 1 | counts: listing-itmpmanagedcard sold 0 | managed listing-itmpmanagedcard, scan of 1 with 1 managed",
  "p-managed-kept=card seen managed",
  "p-managed-ended=ran 1 1 1 | interval completed | itmpmanagedcard offers, p-managed items+search | processed 1 | complete 0 of 0 | free | calls 1 of 1 | counts: listing-itmpmanagedcard sold 0 ended | ended listing-itmpmanagedcard, scan of with none managed",
  "p-managed-ended-kept=card seen before managed before",
  "p-unsearched=ran 1 1 1 | interval completed | itmpunsearchedcard offers, p-unsearched items | processed 1 | complete 1 of 1 | card on eBay linked | held needs-access | scan of 1 with none managed",
  "p-unsearched-kept=card | gone | noted",
  "p-reading=ran 1 1 1 | interval completed | itmpreadingcard offers, p-reading items+search | processed 1 | complete 1 of 1 | card on eBay unsupported | held | calls 1 of 1 | check.finished",
  "p-reading-kept=card seen | gone missing | noted missing",
  "p-overtaken=ran 1 1 1 | interval completed | itmpovertakencard offers, p-overtaken items+search | processed 1 | complete 1 of 1 | card on eBay linked | free | calls 1 of 1 | scan of 1 with none managed",
  "p-overtaken-kept=card missing before | gone | noted",
];

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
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
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { ebaySku } from "../../ebay-connection/domain/sku";
import { startEbayStandIn, type EbayAnswer, type EbayAsked } from "../../ebay-connection/tests/ebay-stand-in";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { ebayListingLabelsWaitingSql } from "../read-model/waiting-labels";

const name = "channels_ebay_labels_parity";
const job = "job:channels.ebay-listing-labels.lane-1";
const intervalMs = 60_000;
const roles = ["ebay_labels_target_writer", "ebay_labels_lease_writer", "ebay_labels_inventory_reader"] as const;
// Each side has every database of its own.
const schemas = [
  "ebay_labels_native",
  "ebay_labels_control",
  "ebay_labels_native_inventory",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_inventory",
] as const;
type Side = Readonly<Record<"channels" | "control" | "stock", PgTransactionalPool>>;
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
  const url = process.env.CHANNELS_EBAY_LISTING_LABELS_URL,
    marker = process.env.CHANNELS_EBAY_LISTING_LABELS_MARKER,
    binary = process.env.CHANNELS_EBAY_LISTING_LABELS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_LISTING_LABELS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_labels_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_labels_parity$/u.test(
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
    throw new Error("invalid channels ebay listing labels fixture");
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
          [name, "channels-ebay-labels-parity:" + marker, roles, major],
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
  });
  const [native, inc] = [side(0), side(3)];
  for (const { channels: target, control, stock } of [native, inc]) {
    // Channels' and Inventory's whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, target);
    await bootstrapContextDatabase(inventoryModule, stock);
    await control.query(platformControlPlaneSchemaSql);
  }
  // A lock on a row needs UPDATE. No row of the first five tables is written.
  await native.channels.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ebay_labels_native TO ebay_labels_target_writer;
        GRANT UPDATE ON platform_policy_documents,channel_connections,channels_ebay_seller_bindings,channels_inventory_item_facts,
          channels_listing_publication_facts TO ebay_labels_target_writer;
        GRANT UPDATE,DELETE ON channels_ebay_label_runs TO ebay_labels_target_writer;
        GRANT INSERT,UPDATE,DELETE ON channels_ebay_listing_labels TO ebay_labels_target_writer;
        GRANT INSERT,UPDATE ON channels_ebay_listing_census_reservations,channel_connection_health,channel_connection_attention,
          event_store_streams TO ebay_labels_target_writer;
        GRANT INSERT ON event_store_events TO ebay_labels_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_labels_target_writer`);
  await native.stock.query("GRANT SELECT ON inventory_switch_cutover_baselines TO ebay_labels_inventory_reader");
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_labels_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_labels_lease_writer`);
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
      ["incumbent_channels", "ebay_labels_native"],
      ["incumbent_inventory", "ebay_labels_native_inventory"],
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
/** What a deployment has: an application, unless it lacks one, and labels, unless they are off. */
type Host = Readonly<{ application?: false; labels?: false }>;

function services({ channels: target, stock }: Side, host: Host = {}) {
  const { id, secret, ruName } = application;
  return channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: async () => {
      throw new Error("unexpected sale");
    },
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration("sandbox", id, secret, ruName, true),
    channelCredentialKeyring: keyring,
    ebayListingLabelsEnabled: host.labels !== false,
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
  const [runner, ...others] = channels.workerJobFactories.createChannelsEbayListingLabelRunners({
    services: { channels: services(side, host) },
  });
  expect(others).toEqual([]);
  // Without an application the worker has no such lane.
  if (!runner) return "no lane";
  expect(runner).toMatchObject({ kind: "job", name: job });
  expect(runner.leaseName).toBeUndefined();
  try {
    return await leased(side.control, "job:" + job, "ebay-labels-incumbent", async () => {
      const { processed } = await runner.runOnce({} as never);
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
/** A file eBay is given to work through. */
type Task = Readonly<{ id: string; file: string | null; status: string }>;
/**
 * What a seller has on eBay: their Inventory API items and offers, the listings made without it, and the files they
 * handed in.
 */
type Shop = Readonly<{
  items: readonly Item[];
  offers: readonly Offer[];
  elsewhere: readonly Elsewhere[];
  tasks: readonly Task[];
}>;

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
  const said = (body.startsWith("{") ? JSON.parse(body) : {}) as Record<string, unknown>;
  const read = (verb: string, of: string, task = "") => ({
    verb,
    of,
    key: verb + " " + of,
    seller,
    url,
    said,
    body,
    task,
  });
  if (url.pathname === "/graphql") return read("search", seller);
  const [api, , kind, id = "", action] = url.pathname.replace("/sell/", "").split("/");
  if (api === "feed") {
    if (!id) return method === "POST" ? read("create", seller) : undefined;
    if (!action) return read("status", seller, id);
    return read(action === "upload_file" ? "upload" : "result", seller, id);
  }
  if (method !== "GET") return undefined;
  return kind === "offer" ? read("offers", url.searchParams.get("sku") ?? "") : read("items", seller);
}
type Called = NonNullable<ReturnType<typeof called>>;

/** eBay's answer to one request of a file. */
const answerTo = (listingId: string, refusal?: string) =>
  "<ReviseFixedPriceItemResponse><CorrelationID>" +
  listingId +
  "</CorrelationID>" +
  (refusal === undefined
    ? "<Ack>Success</Ack>"
    : "<Ack>Failure</Ack><Errors><LongMessage>" +
      refusal +
      "</LongMessage><SeverityCode>Error</SeverityCode></Errors>") +
  "</ReviseFixedPriceItemResponse>";
const answersTo = (...answers: readonly string[]) =>
  "<BulkDataExchangeResponses>" + answers.join("") + "</BulkDataExchangeResponses>";

/** eBay as this job knows it. A request that it refuses changes nothing there. */
async function startEbay() {
  let shops: ReadonlyMap<string, Shop> = new Map();
  const shopOf = (seller: string): Shop => shops.get(seller) ?? { items: [], offers: [], elsewhere: [], tasks: [] };
  const change = (seller: string, now: Partial<Shop>) => {
    shops = new Map([...shops, [seller, { ...shopOf(seller), ...now }]]);
  };
  /** How many listings eBay names at once, for a seller who does not get all of them. */
  const paged = new Map<string, number>();
  /** Why eBay refuses the label of a listing. */
  const dislikes = new Map<string, string>();
  /** Sellers whose listings do not show the labels eBay says it saved. */
  const hides = new Set<string>();
  /** Where a seller's files stay once eBay has them, if not completed. */
  const leaves = new Map<string, string>();
  const refuses = new Map<string, (asked: Called) => EbayAnswer | undefined>();
  const amiss: string[] = [];
  const page = <T>(key: string, rows: readonly T[], { searchParams }: URL): EbayAnswer => {
    const [offset, limit] = ["offset", "limit"].map((name) => Number(searchParams.get(name))) as [number, number];
    const some = rows.slice(offset, offset + limit);
    const more = offset + some.length < rows.length;
    return {
      gives: { total: rows.length, ...(some.length ? { [key]: some } : {}), ...(more ? { next: "more" } : {}) },
    };
  };
  const requests = (file: string) =>
    [...file.matchAll(/<ItemID>(\d+)<\/ItemID>\s*<SKU>(\w+)<\/SKU>/gu)].map(([, id, sku]) => [id!, sku!] as const);
  const taskOf = ({ seller, task }: Called) => shopOf(seller).tasks.find(({ id }) => id === task);
  const gone: EbayAnswer = { status: 404, gives: { errors: [{ errorId: 160005, message: "No such task." }] } };
  const answers: Readonly<Record<string, (asked: Called) => EbayAnswer>> = {
    items: ({ seller, url }) => page("inventoryItems", shopOf(seller).items, url),
    offers: ({ seller, of, url }) =>
      page(
        "offers",
        shopOf(seller).offers.filter(({ sku }) => sku === of),
        url,
      ),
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
    create: ({ seller }) => {
      const { tasks } = shopOf(seller);
      const id = "task-" + seller + "-" + (tasks.length + 1);
      change(seller, { tasks: [...tasks, { id, file: null, status: "CREATED" }] });
      return { status: 202, headers: { location: "https://api.sandbox.ebay.com/sell/feed/v1/task/" + id } };
    },
    upload: (asked) => {
      const { seller, body } = asked;
      const task = taskOf(asked);
      if (!task) return gone;
      if (task.file !== null) amiss.push("a second file for " + task.id);
      const file = /\r\n\r\n([\s\S]*)\r\n--/u.exec(body)?.[1] ?? "";
      const labels = new Map(requests(file).filter(([id]) => !dislikes.has(id) && !hides.has(seller)));
      const { tasks, elsewhere } = shopOf(seller);
      const labelled = elsewhere.map(({ listingId, listing }) => {
        const [sold] = (listing?.items ?? []) as ReturnType<typeof madeItem>[];
        const sku = labels.get(listingId);
        return { listingId, listing: sku ? { ...listing, items: [{ ...sold, sku }] } : listing };
      });
      const status = leaves.get(seller) ?? "COMPLETED";
      change(seller, {
        tasks: tasks.map((one) => (one.id === task.id ? { ...one, file, status } : one)),
        elsewhere: labelled,
      });
      return { gives: "" };
    },
    status: (asked) => {
      const task = taskOf(asked);
      return task ? { gives: { taskId: task.id, feedType: "LMS_REVISE_FIXED_PRICE_ITEM", status: task.status } } : gone;
    },
    result: (asked) => {
      const { file } = taskOf(asked) ?? { file: null };
      if (file === null) return gone;
      return { gives: answersTo(...requests(file).map(([id]) => answerTo(id, dislikes.get(id)))) };
    },
  };
  const ebay = await startEbayStandIn(({ method, url, headers, body }) => {
    if (!/^\/(?:graphql$|sell\/(?:inventory|feed)\/v1\/)/u.test(url.pathname)) return undefined;
    const asked = called({ about: method + " " + url.pathname + url.search, headers, body });
    return asked && [asked.key, refuses.get(asked.key)?.(asked) ?? answers[asked.verb]!(asked)];
  });
  return {
    ...ebay,
    paged,
    dislikes,
    hides,
    leaves,
    /** What eBay should never have been asked. */
    amiss,
    /** What eBay answers to a request instead of doing it. */
    refuses: (key: string, answer?: EbayAnswer, when: (asked: Called) => boolean = () => true) => {
      if (answer) refuses.set(key, (asked) => (when(asked) ? answer : undefined));
      else refuses.delete(key);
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
    return verb === "offers" ? of : "";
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
  return [...verbs]
    .map(([of, verbs]) => of + " " + verbs.join("+"))
    .sort()
    .join(", ");
}
/** A request whole. The order of its headers says nothing, nor does what each runtime puts between a form's parts. */
function text({ about, headers, body }: EbayAsked) {
  const boundary = /^multipart\/form-data; ?boundary=(.+)$/u.exec(headers["content-type"] ?? "")?.[1];
  const { "content-length": length, ...others } = headers;
  const said = Object.entries(boundary ? others : { ...others, "content-length": length }).sort();
  const whole = [about, JSON.stringify(said), body].join(" ");
  return boundary ? whole.replaceAll(boundary, "a-boundary") : whole;
}

/** When each pass of one side began and ended. */
type Pass = readonly [start: number, end: number];
/** How far from a pass a time lies that it writes, however long after it began. */
const distances = [0, 10, 20, 40, 60, 80, 120, 160, 180, 240, 320, 600, 3600, 7200, 14400, 21600, 86400].map(
  (seconds) => seconds * second,
);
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
  channels_ebay_label_runs: ["lease_id"],
};
/** Everything a side holds, with what each runtime makes for itself named by what it is. */
async function kept({ channels: db }: Side) {
  const named = new Map<string, string>();
  const plain = (text: string) =>
    text
      .replace(/\bevt_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
      .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gu, (id) => named.get(id) ?? id)
      // The order in which an offer it had read has its members says nothing.
      .replace(/(\\"supported\\":(?:true|false)),(\\"sold\\":[^,]+,\\"soldOut\\":(?:true|false))/gu, "$2,$1")
      // Nor does the order of the listings eBay calls single.
      .replace(/(\\"single\\":\[)([^\]]*)\]/gu, (_, start, ids) => start + String(ids).split(",").sort().join() + "]")
      // Or where they stand in what is kept of a read, which both runtimes parse.
      .replace(/(,\\"single\\":\[[^\]]*\])(,\\"legacy\\":.*?\})\}"/gu, '$2$1}"')
      // Each runtime names what it read of eBay's items by a digest of its own.
      .replace(/(\\"census\\":\\")[0-9a-f]{64}/gu, "$1digest");
  for (const { id, name } of await all(
    db,
    `SELECT reservation_id::text AS id,'budget '||row_number() OVER (PARTITION BY binding_id ORDER BY reserved_at)||' of '||binding_id AS name
        FROM channels_ebay_listing_census_reservations`,
  ))
    named.set(String(id), String(name));
  for (const { id, name } of await all(
    db,
    "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
  ))
    named.set(String(id), String(name));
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
  return [...rows.map(([, row]) => row), ...events.map(({ event }) => String(event))];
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

/** What the native job wrote to its log since the last look. */
const heard: string[] = [];
type Probe = (host?: Host) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  ebay: Ebay,
  work: (probe: Probe, kill: () => void) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-labels-"));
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
        let said = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        proc.stderr.setEncoding("utf8");
        proc.stderr.on("data", (chunk: string) => {
          said += chunk;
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
            owner: "ebay-labels-native",
            base: ebay.base,
            ...(host.application === false ? {} : { client, secret, ruName }),
            keyring: sealing,
            enabled: host.labels !== false,
          }),
        );
        const ended = await done;
        heard.push(...said.split("\n").filter(Boolean));
        if (!ended) throw new Error("channels ebay listing labels runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        // Counts and fixed codes only: nothing of a seller's.
        if (typeof receipt !== "string" || !/^(?:[a-z ]+|ran \d+ \d+ \d+)$/u.test(receipt))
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

/** Whoever asked for a list, connected a seller or changed a listing before either job ran. */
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
const gemMint = [
  { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
  { dimensionId: gradingCompany.dimensionId, optionId: gradingCompany.optionIds.psa },
  { dimensionId: grade.dimensionId, optionId: grade.optionIds.gemMint10 },
];
const secrets = /access-for-|refresh-|throwaway-app|Bearer/u;

const config = configuration();
it.skipIf(!config)(
  "labels a seller's eBay listings natively with the incumbent's requests, answers and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay listing labels fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    /** What the incumbent wrote to its log since the last look, as the native job writes it. */
    const spoken: string[] = [];
    const names: Readonly<Record<string, string>> = {
      connectionId: "connection",
      taskId: "task",
      errorIds: "error_ids",
    };
    for (const level of ["info", "warn"] as const) {
      const write = console[level].bind(console);
      vi.spyOn(console, level).mockImplementation((message: unknown, ...rest: unknown[]) => {
        if (!String(message).startsWith("[channels]")) return write(message, ...rest);
        const fields = Object.entries((rest[0] ?? {}) as Record<string, unknown>).map(([field, value]) => {
          const name = names[field] ?? field.replace(/[A-Z]/gu, (letter) => "_" + letter.toLowerCase());
          return name + "=" + (Array.isArray(value) ? value.join() : (value ?? "none"));
        });
        spoken.push([message, ...fields].join(" "));
      });
    }
    /** What either says of a label file, but for how long ago it was. */
    const ofFiles = (lines: string[]) =>
      lines
        .splice(0)
        .filter((line) => line.includes("label file"))
        .map((line) => line.replace(/(seconds_since_\w+)=\d+/gu, "$1"));
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const passes = new Map<Side, readonly Pass[]>([native, inc].map((side) => [side, []]));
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

      const began = Date.now();
      /** A time of the fixture's own, the same on both sides. */
      const ago = (minutes: number) => new Date(began - minutes * minute);
      /** What was arranged for the incumbent is so for the native job too. */
      const copy = async () => {
        await mirror(pools.admin);
        passes.set(native, passes.get(inc)!);
      };

      /** Each seller's Connection. */
      const sellers = new Map<string, string>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      const itemIn = (seller: string, card: string) => "itm_" + seller + "_" + card;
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
        }).select(targetOf(seller), choice(generation), context("acc_" + seller));
      };
      /** The seller signs in at eBay and sells from one place of theirs. */
      const connected = async (seller: string) => {
        const account = "acc_" + seller;
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const ebayConnection = services(inc).ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(account, true);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection.callback(account, state, "code", context(account));
        sellers.set(seller, connectionId);
        await setsUp(inc, seller, 0);
        await folded(inc, connectionId);
      };
      const lacks = (side: Side, seller: string, access: "inventoryPublication" | "listingCensus") =>
        side.channels.query(
          "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-$2::text WHERE account_id=$1",
          ["acc_" + seller, access],
        );
      type Stocks = Readonly<{
        /** The eBay product that Catalog knows for it. */
        epid?: string;
        total?: number;
        /** Another card that is the same product. */
        like?: string;
        /** The certificate of a PSA 10. */
        slab?: string;
      }>;
      /** A card that the seller has for sale here. */
      const stocks = async (seller: string, card: string, given: Stocks = {}) => {
        const { accountId } = targetOf(seller);
        const { epid, total = 1, like = card, slab } = given;
        const { channels: db } = inc;
        const catalog = "cat_" + seller + "_" + like;
        const options = slab ? gemMint : nearMint;
        const key = deriveChannelSelectedOptionKey(options);
        await db.query(
          `INSERT INTO channels_inventory_item_facts
            (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
            VALUES ($1,$2,$3,'storage-1',$4,$5,1)`,
          [itemIn(seller, card), accountId, catalog, total, ago(200)],
        );
        await db.query(
          `INSERT INTO channels_listing_publication_facts
            (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
              selected_option_key,graded_card,listing_status,item_title,updated_at,listing_stream_version)
            VALUES ($1,$2,$3,$4,'15.00','USD',10,$5,$6,$7,'active',$8,$9,1)`,
          [
            "lst_" + seller + "_" + card,
            accountId,
            itemIn(seller, card),
            catalog,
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
            card + " 1/99",
            ago(200),
          ],
        );
        if (epid)
          await db.query(
            `INSERT INTO channels_external_product_reference_facts
              (provider_key,external_key,catalog_item_id,selected_options,selected_option_key,link_state,updated_at,reference_stream_version)
              VALUES ('ebay',$1,$2,$3,$4,'linked',$5,1)`,
            [epid, catalog, JSON.stringify(options), key, ago(200)],
          );
      };
      /** The number eBay gave a listing, and what the listing is called here. */
      const numbers = new Map<string, string>();
      const cards = new Map<string, string>();
      const numberOf = (seller: string, card: string) => {
        const known = numbers.get(seller + " " + card);
        if (known) return known;
        const number = String(110_000_000_000 + numbers.size);
        numbers.set(seller + " " + card, number);
        cards.set(number, card);
        return number;
      };
      let products = 1000;
      type Sold = Readonly<{ stock?: Stocks | false; made?: Made | readonly Made[]; changes?: Row }>;
      /** A seller with these cards in stock and on eBay, each listed there without a custom label. */
      const selling = async (seller: string, listed: Readonly<Record<string, Sold>>) => {
        await connected(seller);
        for (const [card, { stock = {}, made = {}, changes }] of Object.entries(listed)) {
          const epid = String(products++);
          if (stock) await stocks(seller, card, { epid, ...stock });
          const items = [made].flat().map((one) => ({ epid, ...one }));
          const listing = elsewhere(numberOf(seller, card), card + " on eBay", items, changes);
          ebay.has(seller, (shop) => ({ elsewhere: [...shop.elsewhere, listing] }));
        }
      };
      /** The seller changes or ends a listing on eBay. */
      const relists = (seller: string, card: string, made: Made | null, changes?: Row) =>
        ebay.has(seller, ({ elsewhere: all }) => ({
          elsewhere: all.flatMap((one) => {
            if (one.listingId !== numberOf(seller, card)) return [one];
            const [item] = (one.listing!.items ?? []) as ReturnType<typeof madeItem>[];
            const epid = item!.itemSellerProduct.productIdentifiers.ebayProduct?.productId ?? null;
            return made ? [elsewhere(one.listingId, card + " on eBay", { epid, ...made }, changes)] : [];
          }),
        }));

      /** Nothing else is due, and for these sellers so much time has passed. */
      const passed = async (side: Side, seconds: number, ...some: readonly string[]) => {
        const connections = some.map((seller) => targetOf(seller).connectionId);
        const far = new Date(began + 500 * day);
        const { channels: db } = side;
        // The others wait a thousand days longer, until it is their turn again.
        for (const [table, at] of [
          ["channels_ebay_label_runs", "due_at"],
          ["channels_ebay_listing_labels", "look_at"],
        ])
          await db.query(
            `UPDATE ${table} SET ${at}=${at}+make_interval(days=>CASE WHEN ${at}<$1 THEN 1000 ELSE -1000 END)
              WHERE (${at}<$1)<>(connection_id=ANY($2))`,
            [far, connections],
          );
        const earlier = (...columns: readonly string[]) =>
          columns.map((column) => column + "=" + column + "-make_interval(secs=>$1)").join();
        await db.query(
          "UPDATE channels_ebay_label_runs SET " +
            earlier("due_at", "asked_at", "confirmed_at", "checked_at", "task_created_at", "upload_at") +
            " WHERE connection_id=ANY($2)",
          [seconds, connections],
        );
        await db.query(
          "UPDATE channels_ebay_listing_labels SET " + earlier("look_at") + " WHERE connection_id=ANY($2)",
          [seconds, connections],
        );
      };
      /** So much time has passed for these sellers, and nothing else is due. */
      const later = async (seconds: number, ...some: readonly string[]) => {
        await passed(inc, seconds, ...some);
        await copy();
      };
      /** The same, where each job goes on from what it kept itself. */
      const onward = async (seconds: number, ...some: readonly string[]) => {
        for (const side of [inc, native]) await passed(side, seconds, ...some);
      };
      const asks = async (side: Side, seller: string, value: unknown) => {
        const target = targetOf(seller);
        await timed(side, () =>
          services(side).ebayListingLabels.listingLabels(target, { value, context: context(target.accountId) }),
        );
      };
      type List = Readonly<{
        proof: string;
        total: number;
        choices: readonly { key: string; listingId: string; label: string }[];
        skipped: readonly { reason: string; count: number }[];
      }>;
      const runOf = async ({ channels: db }: Side, seller: string) =>
        (
          await all(db, "SELECT * FROM channels_ebay_label_runs WHERE connection_id=$1", [
            targetOf(seller).connectionId,
          ])
        )[0];
      /** The seller asks for a list. */
      const reads = async (side: Side, seller: string) => {
        await asks(side, seller, { intent: "read" });
        await passed(side, 0, seller);
      };
      /** The seller confirms these cards of the list they are shown, or all of it. */
      const confirms = async (side: Side, seller: string, ...some: readonly string[]) => {
        const { proof, choices } = (await runOf(side, seller))!.list as List;
        const chosen = choices.filter(({ listingId }) => !some.length || some.includes(cards.get(listingId)!));
        await asks(side, seller, { intent: "confirm", proof, listings: chosen.map(({ key }) => key) });
        await passed(side, 0, seller);
      };
      const reached = ["ready", "confirmed", "sent", "done"] as const;
      type Reached = (typeof reached)[number];
      /** The incumbent takes a seller's labels so far. */
      const brings = async (seller: string, to: Reached, listed: Readonly<Record<string, Sold>> = { card: {} }) => {
        if (!sellers.has(seller)) await selling(seller, listed);
        const steps: Readonly<Record<Reached, () => Promise<unknown>>> = {
          ready: async () => {
            await reads(inc, seller);
            await timed(inc, () => incumbent(inc));
          },
          confirmed: () => confirms(inc, seller),
          sent: () => timed(inc, () => incumbent(inc)),
          done: async () => {
            await passed(inc, 10, seller);
            await timed(inc, () => incumbent(inc));
          },
        };
        for (const step of reached.slice(0, reached.indexOf(to) + 1)) {
          await steps[step]();
          expect((await runOf(inc, seller))?.stage, seller).toBe(step);
        }
        ebay.asked();
        spoken.length = 0;
        await copy();
      };

      const parts = (...some: readonly unknown[]) => some.filter(Boolean).join(" ");
      /** When something is due, by the last pass of its side. */
      const dueIn = (side: Side, at: unknown) => {
        const [start, end] = passes.get(side)!.at(-1)!;
        const due = (at as Date).getTime();
        const distance = distances.find((distance) => due >= start - 5 + distance && due <= end + 5 + distance);
        return distance === undefined ? (due > end ? "due later" : "due") : "due in " + distance / second + " s";
      };
      /** How a seller's list, and each label that was sent or not, stand. */
      const stands = async (side: Side, seller: string) => {
        const { accountId, connectionId } = targetOf(seller);
        const { channels: db } = side;
        const run = await runOf(side, seller);
        const list = run?.stage === "ready" ? (run.list as List) : undefined;
        const labels = await all(
          db,
          "SELECT * FROM channels_ebay_listing_labels WHERE connection_id=$1 ORDER BY listing_id",
          [connectionId],
        );
        const budget = await all(
          db,
          `SELECT used||' of '||calls AS is FROM channels_ebay_listing_census_reservations
            WHERE binding_id IN (SELECT 'labels:'||binding_id FROM channels_ebay_seller_bindings WHERE account_id=$1) ORDER BY reserved_at`,
          [accountId],
        );
        return [
          run
            ? parts(
                run.stage,
                run.reason,
                run.checkpoint && (run.checked_at ? "read whole" : "read partly"),
                run.due_at && "tried " + run.attempts + ", " + dueIn(side, run.due_at),
              )
            : "no run",
          list ? parts("can label", list.total, ...list.choices.map(({ listingId }) => cards.get(listingId))) : "",
          list ? list.skipped.map(({ reason, count }) => reason + " " + count).join(", ") : "",
          labels
            .map(({ listing_id, status, message, looks, failed_looks, look_at }) =>
              parts(
                cards.get(String(listing_id)),
                status,
                message && "(" + (String(message).length > 60 ? String(message).length + " long" : message) + ")",
                looks && "looked " + looks,
                failed_looks && "in vain " + failed_looks,
                look_at && dueIn(side, look_at),
              ),
            )
            .join(", "),
          budget.length > 6
            ? budget.length + " reads"
            : budget.length
              ? "calls " + budget.map(({ is }) => is).join("+")
              : "",
        ];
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
        const texts = (asked: readonly EbayAsked[]) => arranged(asked).map(text);
        /** What happens to a side while its job runs. */
        type Happens = (side: Side, run: () => Promise<string>) => Promise<string>;
        const nothing: Happens = (_, run) => run();
        /** The native job's pass. The worker leaves one out when nothing waits, so whatever it takes up was found. */
        const runs = async (tag: string, host: Host, happens: Happens) => {
          const waits = await all(native.channels, ebayListingLabelsWaitingSql, [host.labels !== false]);
          const ran = await timed(native, () => happens(native, () => probe(host)));
          const idle = ran.startsWith("ran 0 ") || ran.startsWith("not due") || ran === "contended";
          expect(waits.length > 0 || idle, tag).toBe(true);
          // Nothing of a seller's or of eBay's words, and no key.
          expect(heard.join("\n"), tag).not.toMatch(secrets);
          for (const line of heard) expect(line, tag).toMatch(/^\[channels\] /u);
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
          expect(ours.join("\n"), tag).not.toMatch(/access-for-/u);
          const words = ofFiles(heard);
          expect(words, tag).toEqual(ofFiles(spoken));
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(tag, ran, await schedule(native.control), sought(asked), processed, ...about, logged(words));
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
          const ran = await runs(tag, host, happens);
          const asked = ebay.asked();
          const about: string[] = [];
          for (const name of [seller].flat()) about.push(...(await stands(native, name)));
          note(tag, ran, await schedule(native.control), sought(asked), ...about, logged(ofFiles(heard)));
          return asked;
        };
        /** What a log says of files, in short. */
        const logged = (words: readonly string[]) =>
          words.length
            ? "log: " +
              words
                .map((line) =>
                  line.replace(/^\[channels\] /u, "").replace(/ (?:connection|task|seconds_since_\w+)(?:=\S*)?/gu, ""),
                )
                .join("; ")
            : "";

        const never = [{ first: () => new Promise(() => undefined) }];
        const refusal = (errorId: number, message = "eBay does not like it.") => ({ errors: [{ errorId, message }] });
        const lists = async (tag: string, seller: string, happens = nothing) => {
          await reads(inc, seller);
          await copy();
          return pass(tag, seller, {}, happens);
        };

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await copy();
        await pass("a-nobody");
        note("a-not-due", await probe());
        await selling("a", { card: {} });
        await reads(inc, "a");
        await copy();
        // Without an eBay application a list waits, whoever has the job.
        await pass("a-without-an-application", "a", { application: false });
        await copy();
        await pass("a-with-one", "a");
        console.info("a: the schedule");

        // The seller is shown which listings can get a label and why others cannot, and confirms some.
        const slabbed = (certificate: string) => ({
          sellerProduct: {
            title: "slab on eBay",
            itemCondition: {
              conditionDescriptors: [
                ["27501", "275010", null],
                ["27502", "275020", null],
                ["27503", null, certificate],
              ].map(([id, value, additionalInformation]) => ({
                conditionDescriptor: { conditionDescriptorId: id },
                conditionDescriptorValues: value === null ? null : [{ conditionDescriptorValueId: value }],
                additionalInformation,
              })),
            },
          },
        });
        await selling("b", {
          plain: {},
          dearer: {},
          liked: {},
          slab: { stock: { slab: "81234567", epid: undefined }, made: { epid: null }, changes: slabbed("8123 4567") },
          labelled: { made: { sku: "THEIR-OWN" } },
          varied: { changes: { __typename: "VariationListing" } },
          several: { made: [{ sku: "S-1" }, { sku: "S-2" }] },
          bid: { changes: { listingTerms: { listingFormat: "AUCTION", lotSize: null } } },
          lot: { changes: { listingTerms: { listingFormat: "FIXED_PRICE", lotSize: 4 } } },
          abroad: { changes: { marketplace: "EBAY_GB" } },
          stopped: { changes: { listingOnHoldPolicies: { __typename: "ListingOnHoldPolicies" } } },
          fewer: { stock: { total: 3 } },
          stranger: { stock: false },
          twin: {},
          used: {},
          other: { stock: false, made: { sku: "itmbused" } },
          untitled: { changes: { sellerProduct: { title: null, itemCondition: null } } },
        });
        await stocks("b", "brother", { like: "twin" });
        await stocks("b", "managed", { epid: "999" });
        ebay.has("b", () => ({
          items: [itemOf(skuIn("b", "managed"), "999", "managed on eBay")],
          offers: [offerOf(skuIn("b", "managed"))],
        }));
        await lists("b-list", "b");
        // Asked again, everything is read again.
        await lists("b-list-again", "b");
        await confirms(inc, "b", "plain", "dearer", "liked", "slab");
        await copy();
        relists("b", "dearer", { price: "16.00" });
        ebay.dislikes.set(numberOf("b", "liked"), "You can&amp;apos;t &lt;b&gt;revise&lt;/b&gt; this   listing.");
        await pass("b-sent", "b");
        await pass("b-waits", "b");
        await later(10, "b");
        await pass("b-answered", "b");
        await later(120, "b");
        await pass("b-seen", "b");
        await pass("b-nothing-left", "b");
        // A refused one may be tried again, and the changed one is as the seller now sees it.
        await lists("b-list-after", "b");
        await selling("b-empty", {});
        await lists("b-empty", "b-empty");
        console.info("b: from a list to a label");

        // A list that cannot be read is tried again, and then the seller hears why.
        const down = { status: 503, gives: {} };
        await selling("c-down", { card: {} });
        await reads(inc, "c-down");
        await copy();
        ebay.refuses("search c-down", down);
        for (const attempt of [1, 2, 3, 4]) {
          await pass("c-down-" + attempt, "c-down");
          await later(20, "c-down");
        }
        ebay.refuses("search c-down");
        const wrong: Readonly<Record<string, readonly [key: string, answer: EbayAnswer]>> = {
          "c-lapsed": ["search", { status: 401, gives: refusal(1001) }],
          "c-limited": ["search", { status: 429, gives: {} }],
          "c-refused": ["search", { status: 400, gives: refusal(1002) }],
          "c-unreadable": ["search", { gives: { data: null } }],
          "c-garbled": ["search", { gives: "{" }],
          "c-elsewhere": ["search", { status: 307, headers: { location: "http://127.0.0.1:9/graphql" } }],
          "c-items-lapsed": ["items", { status: 401, gives: refusal(1001) }],
          "c-items-down": ["items", down],
          "c-items-refused": ["items", { status: 400, gives: refusal(1003) }],
        };
        for (const [seller, [verb, answer]] of Object.entries(wrong)) {
          await selling(seller, { card: {} });
          ebay.refuses(verb + " " + seller, answer);
          await lists(seller, seller);
        }
        // What was read is kept, and getting further starts the count of tries again.
        const five = { one: {}, two: {}, three: {}, four: { changes: { __typename: "VariationListing" } }, five: {} };
        await selling("c-pages", five);
        ebay.paged.set("c-pages", 2);
        const cursor = ({ said }: Called) =>
          (said.variables as { input: { pagination: { pageCursor?: string } } }).input.pagination.pageCursor;
        ebay.refuses("search c-pages", down, (asked) => cursor(asked) === "after-4");
        await lists("c-pages", "c-pages");
        await onward(20, "c-pages");
        await pass("c-pages-no-further", "c-pages");
        ebay.refuses("search c-pages");
        await onward(20, "c-pages");
        await pass("c-pages-read", "c-pages");
        // A cursor that ran out starts the listings over.
        await selling("c-cursor", five);
        ebay.paged.set("c-cursor", 2);
        const expired = { __typename: "SellerListingSearchInvalidPageCursorError" };
        ebay.refuses(
          "search c-cursor",
          {
            gives: {
              data: {
                sellerListingSearch: {
                  activeListings: { __typename: "SellerListingSearchInvalidInput", validationErrors: [expired] },
                },
              },
            },
          },
          (asked) => cursor(asked) === "after-2",
        );
        await lists("c-cursor", "c-cursor");
        ebay.refuses("search c-cursor");
        await onward(20, "c-cursor");
        await pass("c-cursor-read", "c-cursor");
        // Nobody waits longer than a quarter of an hour for a list.
        await selling("c-late", { card: {} });
        await reads(inc, "c-late");
        await later(901, "c-late");
        await pass("c-late", "c-late");
        // The seller has to renew their access first.
        await selling("c-no-census", { card: {} });
        await reads(inc, "c-no-census");
        await lacks(inc, "c-no-census", "listingCensus");
        await copy();
        await pass("c-no-census", "c-no-census");
        await selling("c-read-only", { card: {} });
        await reads(inc, "c-read-only");
        await lacks(inc, "c-read-only", "inventoryPublication");
        await copy();
        await pass("c-read-only", "c-read-only");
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
          await copy();
        };
        await selling("c-damaged", { card: {} });
        await reads(inc, "c-damaged");
        await damage("c-damaged");
        await pass("c-damaged", "c-damaged");
        // The seller changes their setup while eBay is read.
        await selling("c-changed", { card: {} });
        ebay.says({ "search c-changed": [{ first: () => setsUp(asking, "c-changed", 1) }] });
        await lists("c-changed", "c-changed");
        ebay.says({});
        await onward(20, "c-changed");
        await pass("c-changed-next", "c-changed");
        /** So many reads were made today, each of so many calls. */
        const spent = async (binding: string, count: number, calls: number) => {
          await inc.channels.query(
            `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,reserved_at,calls,used)
              SELECT gen_random_uuid(),$1,'review',$2::timestamptz+n*interval '1 second',$4,$4 FROM generate_series(1,$3::int) n`,
            [binding, ago(120), count, calls],
          );
          await copy();
        };
        const bindingOf = async (seller: string) =>
          "labels:" +
          String(
            (
              await all(inc.channels, "SELECT binding_id FROM channels_ebay_seller_bindings WHERE account_id=$1", [
                "acc_" + seller,
              ])
            )[0]!.binding_id,
          );
        // Labels have a few reads a day of their own, and all sellers together may ask eBay for so much.
        await selling("c-seller-daily", { card: {} });
        await reads(inc, "c-seller-daily");
        await spent(await bindingOf("c-seller-daily"), 12, 1);
        await pass("c-seller-daily", "c-seller-daily");
        await selling("c-app-daily", { card: {} });
        await reads(inc, "c-app-daily");
        await spent("everybody", 1, 1990);
        await pass("c-app-daily", "c-app-daily");
        await inc.channels.query("DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id='everybody'");
        await copy();
        console.info("c: lists that stay out");

        // What the seller confirmed is only sent as long as it is true, and while nothing holds it.
        await brings("d-gone", "confirmed", { card: {}, other: {} });
        relists("d-gone", "card", null);
        relists("d-gone", "other", { sku: "THEIR-OWN" });
        await pass("d-gone", "d-gone");
        await brings("d-sold", "confirmed", { card: {}, other: {} });
        await inc.channels.query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id=$1", [
          itemIn("d-sold", "card"),
        ]);
        await copy();
        await pass("d-sold", "d-sold");
        await brings("d-late", "confirmed");
        await later(3601, "d-late");
        await pass("d-late", "d-late");
        const ruled = (side: Side, value: unknown) =>
          side.channels.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
              VALUES ($1,$1,'channels','fixture','active',$2::text::jsonb,$3,$3,$3) ON CONFLICT (document_id) DO UPDATE SET value=EXCLUDED.value`,
            ["channels.outbound-kill-switch", JSON.stringify(value), ago(60)],
          );
        const free = { heldProviderKeys: [], heldConnectionIds: [] };
        const held = { ...free, heldProviderKeys: ["ebay"] };
        await brings("d-held", "confirmed");
        await ruled(inc, held);
        await copy();
        await pass("d-provider-held", "d-held");
        await ruled(inc, { ...free, heldConnectionIds: [targetOf("d-held").connectionId] });
        await later(120, "d-held");
        await pass("d-seller-held", "d-held");
        await ruled(inc, free);
        await inc.stock.query(
          `INSERT INTO inventory_switch_cutover_baselines (account_id,baseline_id,run_id,source,digest,status,old_writer_stopped_at)
            VALUES ('acc_d-held','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','fixture',$1,'awaiting-shadow',$2)`,
          ["a".repeat(64), ago(30)],
        );
        await later(120, "d-held");
        await pass("d-cutover", "d-held");
        await inc.stock.query("UPDATE inventory_switch_cutover_baselines SET status='active'");
        // Too many failures pause what goes out to a seller's eBay.
        const feels = (state: "failing" | "unknown") =>
          inc.channels.query(
            "UPDATE channel_connection_health SET state=$2,reasons=$3::text::jsonb,observed_at=$4 WHERE connection_id=$1",
            [
              targetOf("d-held").connectionId,
              state,
              JSON.stringify(
                state === "failing"
                  ? [
                      {
                        reasonCode: "provider-availability",
                        generation: 1,
                        fingerprint: "b".repeat(64),
                        state,
                        consecutiveFailures: 3,
                        trailingFailures: 3,
                        opening: { sourceWorkId: "c".repeat(64), sourceAttempt: 1, occurredAt: ago(9).toISOString() },
                        lastOccurredAt: ago(8).toISOString(),
                      },
                    ]
                  : [],
              ),
              state === "failing" ? ago(8).toISOString() : null,
            ],
          );
        expect((await feels("failing")).rowCount).toBe(1);
        await later(120, "d-held");
        await pass("d-failing", "d-held");
        await feels("unknown");
        await later(120, "d-held");
        await pass("d-free", "d-held");
        // Somebody pauses the seller's Connection, or resumes it.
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
        await brings("d-paused", "confirmed");
        await timed(inc, () => turned(inc, "d-paused", "paused"));
        await copy();
        await pass("d-paused", "d-paused");
        await timed(inc, () => turned(inc, "d-paused", "resumed"));
        await copy();
        await pass("d-resumed", "d-paused");
        await brings("d-damaged", "confirmed");
        await damage("d-damaged");
        await pass("d-damaged", "d-damaged");
        // A task that was not made is asked for again, going by the last full read for a while but never by old stock.
        const three = { one: {}, two: {}, three: {} };
        await brings("d-again", "confirmed", three);
        ebay.refuses("create d-again", down);
        await pass("d-again-1", "d-again");
        await inc.channels.query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id=$1", [
          itemIn("d-again", "one"),
        ]);
        await later(60, "d-again");
        await pass("d-again-2", "d-again");
        await later(241, "d-again");
        await pass("d-again-3", "d-again");
        await later(180, "d-again");
        await pass("d-again-4", "d-again");
        ebay.refuses("create d-again");
        const creating: Readonly<Record<string, EbayAnswer>> = {
          "d-refused": { status: 400, gives: refusal(160001) },
          "d-lapsed": { status: 401, gives: refusal(1001) },
          "d-busy": {
            status: 409,
            gives: { errors: [{ errorId: 1 }, { errorId: 2.5 }, { errorId: "3" }, { errorId: 4 }] },
          },
          "d-unnamed": { status: 202 },
          "d-misnamed": { status: 202, headers: { location: "https://api.sandbox.ebay.com/sell/feed/v1/task/a_b" } },
          "d-elsewhere": { status: 302, headers: { location: "http://127.0.0.1:9/sell/feed/v1/task/away" } },
        };
        for (const [seller, answer] of Object.entries(creating)) {
          await brings(seller, "confirmed");
          ebay.refuses("create " + seller, answer);
          await pass(seller, seller);
        }
        await brings("d-lost", "confirmed");
        ebay.says({ "create d-lost": [{ hangsUp: true }] });
        await pass("d-lost", "d-lost");
        ebay.says({});
        await later(60, "d-lost");
        await pass("d-lost-next", "d-lost");
        // The last look before the upload: a hold, a pause, new terms or an hour gone by.
        const meanwhile: Readonly<Record<string, (seller: string) => Promise<unknown>>> = {
          // The incumbent goes by a policy it read up to a second ago.
          "d-then-held": async () => {
            await ruled(asking, held);
            await new Promise((resolve) => setTimeout(resolve, 1_100));
          },
          "d-then-paused": (seller) => turned(asking, seller, "paused"),
          "d-then-read-only": (seller) => lacks(asking, seller, "inventoryPublication"),
          "d-then-late": (seller) =>
            asking.channels.query(
              "UPDATE channels_ebay_label_runs SET confirmed_at=confirmed_at-interval '1 hour' WHERE connection_id=$1",
              [targetOf(seller).connectionId],
            ),
        };
        for (const [seller, first] of Object.entries(meanwhile)) {
          await brings(seller, "confirmed");
          ebay.says({ ["create " + seller]: [{ first: () => first(seller) }] });
          await pass(seller, seller);
          ebay.says({});
          await ruled(inc, free);
          await copy();
        }
        await later(120, "d-then-held");
        await pass("d-then-free", "d-then-held");
        console.info("d: what is sent");

        // A file is handed to eBay once, whatever becomes of the answer.
        const uploading: Readonly<Record<string, EbayAnswer>> = {
          "e-refused": { status: 400, gives: refusal(160018) },
          "e-lapsed": { status: 401, gives: refusal(1001) },
          "e-busy": { status: 429, gives: {} },
          "e-down": { status: 500, gives: "no JSON" },
          "e-elsewhere": { status: 308, headers: { location: "http://127.0.0.1:9/sell/feed/v1/task/away" } },
        };
        for (const [seller, answer] of Object.entries(uploading)) {
          await brings(seller, "confirmed");
          ebay.refuses("upload " + seller, answer);
          await pass(seller, seller);
        }
        await brings("e-lost", "confirmed");
        ebay.says({ "upload e-lost": [{ hangsUp: true }] });
        await pass("e-lost", "e-lost");
        ebay.says({});
        await later(10, "e-lost");
        await pass("e-lost-found", "e-lost");
        // One that never arrived is only given up once its task can take no file any more.
        await later(10, "e-down");
        await pass("e-down-waits", "e-down");
        await later(1800, "e-down");
        await pass("e-down-waits-on", "e-down");
        await later(2091, "e-down");
        await pass("e-down-given-up", "e-down");
        // eBay takes its time, and each look at the task waits longer, up to ten minutes.
        ebay.leaves.set("e-slow", "QUEUED");
        await brings("e-slow", "sent");
        for (const [n, wait] of [10, 20, 40, 80, 160, 320, 600].entries()) {
          await later(wait, "e-slow");
          await pass("e-slow-" + (n + 1), "e-slow");
        }
        await later(86400, "e-slow");
        await pass("e-slow-given-up", "e-slow");
        const follows = async (seller: string, listed?: Readonly<Record<string, Sold>>) => {
          await brings(seller, "sent", listed);
          await later(10, seller);
        };
        const zip = (method: 0 | 8, text: string) => {
          const [name, content] = [Buffer.from("answers.xml"), Buffer.from(text)];
          const packed = method === 8 ? deflateRawSync(content) : content;
          const head = Buffer.alloc(30);
          head.writeUInt32LE(0x04034b50, 0);
          head.writeUInt16LE(method, 8);
          head.writeUInt16LE(name.length, 26);
          const entry = Buffer.alloc(46);
          entry.writeUInt32LE(0x02014b50, 0);
          entry.writeUInt16LE(method, 10);
          entry.writeUInt32LE(packed.length, 20);
          entry.writeUInt32LE(content.length, 24);
          entry.writeUInt16LE(name.length, 28);
          const end = Buffer.alloc(22);
          end.writeUInt32LE(0x06054b50, 0);
          end.writeUInt16LE(1, 8);
          end.writeUInt16LE(1, 10);
          end.writeUInt32LE(entry.length + name.length, 12);
          end.writeUInt32LE(head.length + name.length + packed.length, 16);
          return Buffer.concat([head, name, packed, entry, name, end]);
        };
        const two = { one: {}, two: {} };
        type Given = (one: string, two: string) => unknown;
        const results: Readonly<Record<string, Given>> = {
          "e-gzipped": (one, two) =>
            gzipSync(answersTo(answerTo(one), answerTo(two, "Ends &amp;lt;i&amp;gt;soon&amp;lt;/i&amp;gt;"))),
          "e-zipped": (one, two) => zip(8, answersTo(answerTo(one), answerTo(two))),
          "e-stored": (one, two) => zip(0, answersTo(answerTo(one), answerTo(two))),
          "e-cut-short": (one, two) => gzipSync(answersTo(answerTo(one), answerTo(two))).subarray(0, 40),
          "e-partly": (one) => answersTo(answerTo(one)),
          "e-twice": (one, two) => answersTo(answerTo(one), answerTo(one, "No."), answerTo(two)),
          "e-strangers": (one, two) =>
            answersTo(answerTo("5"), answerTo(one), answerTo(two).replaceAll("Success", "Custom")),
          "e-one-word": (one, two) =>
            answersTo(
              answerTo(one, "x".repeat(299) + "\u{1f0cf} and more"),
              answerTo(two, "").replace(/<LongMessage>.*?<\/LongMessage>/u, ""),
            ),
          "e-warned": (one, two) =>
            answersTo(answerTo(one).replace("Success", "Warning"), answerTo(two, "<![CDATA[Not <now>]]>")),
          "e-no-xml": () => "eBay is away.",
          "e-empty": () => "",
          "e-broken": (one) => answersTo(answerTo(one)).slice(0, -5),
          "e-latin": () => Buffer.from([0x3c, 0x61, 0x3e, 0xe9, 0x3c, 0x2f, 0x61, 0x3e]),
          "e-huge": () => "x".repeat(8 * 1024 * 1024 + 1),
          "e-unpacks-huge": () => gzipSync("x".repeat(8 * 1024 * 1024 + 1)),
        };
        for (const [seller, gives] of Object.entries(results)) {
          await follows(seller, two);
          const given = gives(numberOf(seller, "one"), numberOf(seller, "two"));
          ebay.refuses("result " + seller, { gives: given });
          await pass(seller, seller);
        }
        // One answer to one request needs no name.
        await follows("e-unnamed");
        ebay.refuses("result e-unnamed", {
          gives: answersTo(answerTo("1").replace(/<CorrelationID>1<\/CorrelationID>/u, "")),
        });
        await pass("e-unnamed", "e-unnamed");
        // A file too large to be read stays that, so an hour later the listings themselves have to tell.
        await later(3600, "e-huge");
        await pass("e-huge-later", "e-huge");
        const statuses: Readonly<Record<string, EbayAnswer>> = {
          "e-errors": { gives: { status: "COMPLETED_WITH_ERROR" } },
          "e-partial": { gives: { status: "PARTIALLY_PROCESSED" } },
          "e-failed": { gives: { status: "FAILED" } },
          "e-aborted": { gives: { status: "ABORTED" } },
          "e-lower-case": { gives: { status: "completed" } },
          "e-another": { gives: { taskId: "task-other", status: "COMPLETED" } },
          "e-no-json": { gives: "COMPLETED" },
          "e-status-lapsed": { status: 401, gives: refusal(1001) },
          "e-status-down": down,
          "e-missing": { status: 404, gives: refusal(160005) },
        };
        for (const [seller, answer] of Object.entries(statuses)) {
          await follows(seller);
          ebay.refuses("status " + seller, answer);
          await pass(seller, seller);
        }
        await later(3600, "e-missing");
        await pass("e-missing-later", "e-missing");
        await follows("e-result-lost");
        ebay.says({ "result e-result-lost": [{ hangsUp: true }] });
        await pass("e-result-lost", "e-result-lost");
        ebay.says({});
        // The seller's access lapses while eBay works.
        await follows("e-damaged");
        await damage("e-damaged");
        await pass("e-damaged", "e-damaged");
        await later(86400, "e-damaged");
        await pass("e-damaged-given-up", "e-damaged");
        console.info("e: what became of a file");

        // eBay's word is not the end of it: the listing itself is read again, up to four times.
        ebay.hides.add("f-hidden");
        await brings("f-hidden", "done", two);
        await later(115, "f-hidden");
        await pass("f-early", "f-hidden");
        for (const [n, wait] of [5, 600, 3600, 21600].entries()) {
          await later(wait, "f-hidden");
          await pass("f-hidden-" + (n + 1), "f-hidden");
        }
        await brings("f", "done", { shown: {}, replaced: {}, ended: {}, split: {} });
        relists("f", "replaced", { sku: "THEIR-OWN" });
        relists("f", "ended", null);
        ebay.has("f", ({ elsewhere: all }) => ({
          elsewhere: all.map((one) =>
            one.listingId === numberOf("f", "split")
              ? elsewhere(one.listingId, "split on eBay", [{ sku: "S-1" }, { sku: "S-2" }])
              : one,
          ),
        }));
        await later(120, "f");
        await pass("f-looked", "f");
        // A look that does not work counts for nothing and makes the next wait longer, for all of a seller's labels.
        ebay.hides.add("f-down");
        await brings("f-down", "done", two);
        await inc.channels.query(
          "UPDATE channels_ebay_listing_labels SET look_at=look_at+interval '10 minutes' WHERE connection_id=$1 AND listing_id=$2",
          [targetOf("f-down").connectionId, numberOf("f-down", "two")],
        );
        ebay.refuses("search f-down", down);
        for (const [n, wait] of [120, 3600, 7200, 14400, 86400].entries()) {
          await later(wait, "f-down");
          await pass("f-down-" + (n + 1), "f-down");
        }
        ebay.refuses("search f-down");
        await later(86400, "f-down");
        await pass("f-down-over", "f-down");
        await later(600, "f-down");
        await lacks(inc, "f-down", "listingCensus");
        await copy();
        await pass("f-no-census", "f-down");
        ebay.hides.add("f-daily");
        await brings("f-daily", "done");
        await spent(await bindingOf("f-daily"), 12, 1);
        await later(120, "f-daily");
        await pass("f-daily", "f-daily");
        // A listing with a label on its way is not offered again, and a list also shows what became of labels.
        ebay.hides.add("f-waiting");
        ebay.leaves.set("f-waiting", "FAILED");
        await brings("f-waiting", "done", two);
        relists("f-waiting", "two", { sku: skuIn("f-waiting", "two") });
        await lists("f-waiting", "f-waiting");
        // A run comes before a look, and two sellers wait their turn.
        for (const seller of ["f-first", "f-second"]) await brings(seller, "done");
        await later(120, "f-first", "f-second");
        await reads(inc, "f-first");
        await passed(inc, 0, "f-first", "f-second");
        await copy();
        await pass("f-turn-1", ["f-first", "f-second"]);
        await pass("f-turn-2", ["f-first", "f-second"]);
        console.info("f: looks at the listings");

        // Turned off, nothing starts and nothing is sent, but what eBay may have is followed to the end.
        const off: Host = { labels: false };
        await selling("g-reading", { card: {} });
        await reads(inc, "g-reading");
        await copy();
        await pass("g-reading", "g-reading", off);
        await brings("g-confirmed", "confirmed");
        await pass("g-confirmed", "g-confirmed", off);
        await follows("g-sent");
        await pass("g-sent", "g-sent", off);
        await later(120, "g-sent");
        await pass("g-seen", "g-sent", off);
        console.info("g: turned off");

        // What belongs to a connection that ended is forgotten, and so are old results.
        const waiting = async (...at: readonly string[]) => {
          const found: string[] = [];
          for (const time of at) {
            const asked = ebayListingLabelsWaitingSql.replaceAll("now()", "$2::timestamptz");
            const rows = await all(native.channels, asked, [true, time]);
            found.push(time.slice(11, 19) + (rows.length ? " something" : " nothing"));
          }
          return found.join(", ");
        };
        const times = ["2020-01-01T00:09:59Z", "2020-01-01T00:10:00Z", "2020-01-01T00:10:04Z", "2020-01-01T00:10:05Z"];
        note("h-nothing-to-forget", await waiting(...times));
        await brings("h-ended", "done");
        await brings("h-old", "done");
        await inc.channels.query(
          "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL WHERE account_id='acc_h-ended'",
        );
        await copy();
        note("h-ended", await waiting(...times));
        await pass("h-ended-forgotten", "h-ended");
        await inc.channels.query(
          "UPDATE channels_ebay_listing_labels SET asked_at=$1,look_at=NULL,status='set' WHERE connection_id=$2",
          [new Date("2019-10-02T00:00:00Z"), targetOf("h-old").connectionId],
        );
        await copy();
        note("h-old", await waiting(...times));
        await pass("h-old-forgotten", "h-old");
        console.info("h: what is forgotten");

        // A confirmed run whose stored choices cannot be read ends, and so do the calls an earlier try reserved.
        const damaged = (side: Side, seller: string, change: string) =>
          side.channels.query("UPDATE channels_ebay_label_runs SET " + change + " WHERE connection_id=$1", [
            targetOf(seller).connectionId,
          ]);
        await brings("i-damaged", "confirmed");
        ebay.refuses("search i-damaged", down);
        await pass("i-cut-off", "i-damaged");
        ebay.refuses("search i-damaged");
        await damaged(native, "i-damaged", "list=jsonb_set(list,'{choices,0,quantity}','\"many\"')");
        await passed(native, 20, "i-damaged");
        await alone("i-damaged", "i-damaged");
        // Only the listings' ids are needed to go by eBay's answers.
        await brings("i-sent", "sent", two);
        await damaged(inc, "i-sent", "list=jsonb_set(list,'{choices,0,quantity}','\"many\"')");
        await later(10, "i-sent");
        await pass("i-sent", "i-sent");
        // What was kept of a list or before labels were sent and cannot be parsed ends the run after a few tries.
        await selling("i-spoiled", { card: {} });
        ebay.refuses("search i-spoiled", down);
        await lists("i-spoiled", "i-spoiled");
        ebay.refuses("search i-spoiled");
        await brings("i-torn", "confirmed");
        ebay.refuses("search i-torn", down);
        await pass("i-torn", "i-torn");
        ebay.refuses("search i-torn");
        for (const seller of ["i-spoiled", "i-torn"]) {
          await damaged(inc, seller, "checkpoint=left(checkpoint,1)");
          for (const tried of [2, 3, 4]) {
            await later(20, seller);
            await pass(seller + "-" + tried, seller);
          }
        }
        console.info("i: damaged rows");

        // A worker that dies, or loses its lease or a session, leaves nothing half done, and no file goes out twice.
        const until = async (what: string, sql: string, values: readonly unknown[] = []) => {
          const last = Date.now() + 30_000;
          while ((await all(pools.admin, sql, values)).length === 0) {
            if (Date.now() > last) throw new Error("never saw " + what);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const died = (run: Promise<string>) =>
          run.catch((error: Error) => {
            if (error.message !== "channels ebay listing labels runner exited without receipt") throw error;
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
          await passed(native, 180, seller);
        };
        /** A worker that dies while a write of its own takes a while. */
        const during =
          (table: string, when: string): Happens =>
          async ({ channels: db }, run) => {
            await db.query(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$;
              CREATE TRIGGER slow BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION slow()`);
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
        /** Keeps the runs from everybody for so long. */
        const holding = (milliseconds: number) => async () => {
          const rival = await native.channels.connect();
          await rival.query("BEGIN");
          await rival.query("LOCK TABLE channels_ebay_label_runs IN ACCESS EXCLUSIVE MODE");
          released = new Promise((resolve) => setTimeout(resolve, milliseconds)).then(async () => {
            await rival.query("COMMIT");
            rival.release();
          });
        };
        const labelRuns = "channels_ebay_label_runs";
        const stopping: Readonly<Record<string, readonly [to: Reached | null, happens: (seller: string) => Happens]>> =
          {
            "k-list-asked": [null, (seller) => whileAsked("search " + seller, dies)],
            "k-list-halfway": [null, () => during(labelRuns, "NEW.checkpoint LIKE '%\"done\":true%'")],
            "k-list-recording": [null, () => during(labelRuns, "NEW.stage='ready'")],
            "k-list-stolen": [null, (seller) => whileAsked("search " + seller, stealing)],
            "k-list-cut": [null, (seller) => whileAsked("search " + seller, cutting)],
            "k-list-locked": [null, (seller) => whileAsked("search " + seller, holding(2_000))],
            "k-list-locked-out": [null, (seller) => whileAsked("search " + seller, holding(8_000))],
            "k-create-asked": ["confirmed", (seller) => whileAsked("create " + seller, dies)],
            "k-create-stolen": ["confirmed", (seller) => whileAsked("create " + seller, stealing)],
            "k-create-cut": ["confirmed", (seller) => whileAsked("create " + seller, cutting)],
            "k-create-recording": [
              "confirmed",
              () => during(labelRuns, "NEW.task_id IS NOT NULL AND NEW.stage='confirmed'"),
            ],
            "k-upload-starting": ["confirmed", () => during("channels_ebay_listing_labels", "NEW.status='sending'")],
            "k-upload-asked": ["confirmed", (seller) => whileAsked("upload " + seller, dies)],
            "k-upload-stolen": ["confirmed", (seller) => whileAsked("upload " + seller, stealing)],
            "k-upload-cut": ["confirmed", (seller) => whileAsked("upload " + seller, cutting)],
            "k-upload-locked-out": ["confirmed", (seller) => whileAsked("upload " + seller, holding(8_000))],
            "k-upload-recording": ["confirmed", () => during(labelRuns, "NEW.stage='sent' AND NEW.lease_id IS NULL")],
            "k-status-asked": ["sent", (seller) => whileAsked("status " + seller, dies)],
            "k-result-stolen": ["sent", (seller) => whileAsked("result " + seller, stealing)],
            "k-result-cut": ["sent", (seller) => whileAsked("result " + seller, cutting)],
            "k-answers-recording": ["sent", () => during("channels_ebay_listing_labels", "NEW.status='accepted'")],
            "k-look-asked": ["done", (seller) => whileAsked("search " + seller, dies)],
            "k-look-stolen": ["done", (seller) => whileAsked("search " + seller, stealing)],
            "k-look-cut": ["done", (seller) => whileAsked("search " + seller, cutting)],
            "k-look-recording": ["done", () => during("channels_ebay_listing_labels", "NEW.status='set'")],
          };
        for (const [seller, [to, happens]] of Object.entries(stopping)) {
          if (to) await brings(seller, to);
          else {
            await selling(seller, { card: {} });
            await reads(inc, seller);
          }
          await later(to === "done" ? 120 : 10, seller);
          await alone(seller, seller, {}, happens(seller));
          await released;
          await gone(seller);
          await alone(seller + "-mended", seller);
          if (seller.startsWith("k-look")) {
            await passed(native, 3600, seller);
            await alone(seller + "-over", seller);
          }
          await copy();
        }
        console.info("k: deaths, leases and sessions");

        // Another worker takes the run while a task is made. It alone goes on, with a task of its own.
        const shared: Side = { ...native, control: inc.control };
        await brings("l-taken", "confirmed");
        await alone("l-taken", "l-taken", {}, async ({ channels: db }, run) => {
          const first = async () => {
            ebay.says({});
            await db.query("UPDATE channels_ebay_label_runs SET due_at=now() WHERE connection_id=$1", [
              targetOf("l-taken").connectionId,
            ]);
            expect(await incumbent(shared)).toBe("processed 1");
          };
          ebay.says({ "create l-taken": [{ first }] });
          return run();
        });
        await copy();
        // Both runtimes at once over the same databases take up different sellers, and each takes over from the other.
        const rivals = ["l-one", "l-two"];
        for (const seller of rivals) await brings(seller, "confirmed");
        await later(0, ...rivals);
        await comeDue();
        const both = await timed(native, () => Promise.all([probe(), incumbent(shared)]));
        note("l-at-once", ...both, sought(ebay.asked()));
        for (const seller of rivals) note("l-at-once-" + seller, ...(await stands(native, seller)));
        await passed(native, 10, "l-one");
        const goesOn = async (tag: string, seller: string) => {
          const came = await timed(native, () => incumbent(native));
          note(tag, came, sought(ebay.asked()), ...(await stands(native, seller)));
        };
        await goesOn("l-incumbent", "l-one");
        await passed(native, 120, "l-one");
        await alone("l-native", "l-one");
        await passed(native, 10, "l-two");
        await alone("l-native-follows", "l-two");
        heard.length = 0;
        spoken.length = 0;
        await copy();
        // Each names what it read by a digest of its own, so a list half read by one is read again by the other.
        for (const seller of ["l-handed-over", "l-handed-back"]) {
          await selling(seller, five);
          ebay.paged.set(seller, 2);
          ebay.refuses("search " + seller, down, (asked) => cursor(asked) === "after-4");
          await reads(inc, seller);
          await later(0, seller);
          const turns = [() => alone(seller + "-native", seller), () => goesOn(seller + "-incumbent", seller)];
          for (const turn of seller === "l-handed-over" ? turns : turns.reverse()) {
            await turn();
            ebay.refuses("search " + seller);
            await passed(native, 20, seller);
          }
          heard.length = 0;
          spoken.length = 0;
        }
        await copy();
        await brings("l-single", "confirmed");
        await comeDue();
        const one = await timed(native, () => Promise.all([probe(), incumbent(shared)]));
        expect([...one].sort().map((came) => came.replace(/^ran 1 1 1$|^processed 1$/u, "took it"))).toContain(
          "took it",
        );
        expect(ebay.asked().filter((asked) => called(asked)!.verb === "upload")).toHaveLength(1);
        heard.length = 0;
        spoken.length = 0;
        await copy();
        console.info("l: both runtimes");

        // An eBay that never answers does not keep a run beyond its time.
        await selling("m-list", { card: {} });
        await reads(inc, "m-list");
        await copy();
        ebay.says({ "search m-list": never });
        const silent = Date.now();
        await pass("m-list", "m-list");
        expect(Date.now() - silent).toBeGreaterThan(118_000);
        for (const [seller, verb, to] of [
          ["m-create", "create", "confirmed"],
          ["m-upload", "upload", "confirmed"],
          ["m-status", "status", "sent"],
          ["m-result", "result", "sent"],
        ] as const) {
          await brings(seller, to);
          await later(10, seller);
          ebay.says({ [verb + " " + seller]: never });
          await pass(seller, seller);
        }
        ebay.says({});
        await later(10, "m-upload");
        await pass("m-upload-found", "m-upload");
        // Reading that took long leaves sending to the next pass, which goes by what was read.
        const takes = (milliseconds: number) => ({
          first: () => new Promise((resolve) => setTimeout(resolve, milliseconds)),
        });
        await brings("m-slow", "confirmed");
        ebay.says({ "search m-slow": [takes(21_000)] });
        await alone("m-slow", "m-slow");
        ebay.says({});
        await alone("m-slow-sent", "m-slow");
        await copy();
        console.info("m: a silent eBay");
        expect(ebay.amiss).toEqual([]);
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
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
  "a-without-an-application=not due | interval completed | no lane | reading tried 0, due",
  "a-with-one=ran 1 1 1 | interval completed | a items+search | processed 1 | ready | can label 1 card | calls 1 of 1",
  "b-list=ran 1 1 1 | interval completed | b items+search, itmbmanaged offers | processed 1 | ready | can label 4 plain dearer liked slab | labelled 2, variations 2, format 1, lot 1, marketplace 1, on-hold 1, stock 2, unmatched 1, several-items 1, listed-twice 1 | calls 1 of 1",
  "b-list-again=ran 1 1 1 | interval completed | b items+search, itmbmanaged offers | processed 1 | ready | can label 4 plain dearer liked slab | labelled 2, variations 2, format 1, lot 1, marketplace 1, on-hold 1, stock 2, unmatched 1, several-items 1, listed-twice 1 | calls 1 of 1+1 of 1",
  "b-sent=ran 1 1 1 | interval completed | b items+search+create+upload, itmbmanaged offers | processed 1 | sent tried 0, due in 10 s | plain sending, dearer changed, liked sending, slab sending | calls 1 of 1+1 of 1+1 of 1",
  "b-waits=ran 0 0 0 | interval completed | processed 0 | sent tried 0, due later | plain sending, dearer changed, liked sending, slab sending | calls 1 of 1+1 of 1+1 of 1",
  "b-answered=ran 1 1 1 | interval completed | b status+result | processed 1 | done | plain accepted due in 120 s, dearer changed, liked refused (You can't revise this listing.), slab accepted due in 120 s | calls 1 of 1+1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "b-seen=ran 1 1 1 | interval completed | b search | processed 1 | done | plain set looked 1, dearer changed, liked refused (You can't revise this listing.), slab set looked 1 | calls 1 of 1+1 of 1+1 of 1+1 of 1",
  "b-nothing-left=ran 0 0 0 | interval completed | processed 0 | done | plain set looked 1, dearer changed, liked refused (You can't revise this listing.), slab set looked 1 | calls 1 of 1+1 of 1+1 of 1+1 of 1",
  "b-list-after=ran 1 1 1 | interval completed | b items+search, itmbmanaged offers | processed 1 | ready | can label 2 dearer liked | labelled 4, variations 2, format 1, lot 1, marketplace 1, on-hold 1, stock 2, unmatched 1, several-items 1, listed-twice 1 | plain set looked 1, dearer changed, liked refused (You can't revise this listing.), slab set looked 1 | calls 1 of 1+1 of 1+1 of 1+1 of 1+1 of 1",
  "b-empty=ran 1 1 1 | interval completed | b-empty items+search | processed 1 | ready | can label | calls 1 of 1",
  "c-down-1=ran 1 1 0 | interval completed | c-down items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "c-down-2=ran 1 1 0 | interval completed | c-down items+search | processed 1 | reading read partly tried 2, due in 20 s | calls 2 of 33",
  "c-down-3=ran 1 1 0 | interval completed | c-down items+search | processed 1 | reading read partly tried 3, due in 20 s | calls 3 of 33",
  "c-down-4=ran 1 1 0 | interval completed | c-down items+search | processed 1 | failed incomplete | calls 4 of 4",
  "c-lapsed=ran 1 1 0 | interval completed | c-lapsed items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "c-limited=ran 1 1 0 | interval completed | c-limited items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "c-refused=ran 1 1 0 | interval completed | c-refused items+search | processed 1 | failed unreadable | calls 1 of 1",
  "c-unreadable=ran 1 1 0 | interval completed | c-unreadable items+search | processed 1 | failed unreadable | calls 1 of 1",
  "c-garbled=ran 1 1 0 | interval completed | c-garbled items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "c-elsewhere=ran 1 1 0 | interval completed | c-elsewhere items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "c-items-lapsed=ran 1 1 0 | interval completed | c-items-lapsed items | processed 1 | reading tried 1, due in 20 s | calls 0 of 33",
  "c-items-down=ran 1 1 0 | interval completed | c-items-down items | processed 1 | reading tried 1, due in 20 s | calls 0 of 33",
  "c-items-refused=ran 1 1 0 | interval completed | c-items-refused items | processed 1 | reading tried 1, due in 20 s | calls 0 of 33",
  "c-pages=ran 1 1 0 | interval completed | c-pages items+search+search+search | processed 1 | reading read partly tried 1, due in 20 s | calls 3 of 33",
  "c-pages-no-further=ran 1 1 0 | interval completed | c-pages items+search | processed 1 | reading read partly tried 2, due in 20 s | calls 4 of 33",
  "c-pages-read=ran 1 1 1 | interval completed | c-pages items+search | processed 1 | ready | can label 4 one two three five | variations 1 | calls 5 of 5",
  "c-cursor=ran 1 1 0 | interval completed | c-cursor items+search+search | processed 1 | reading read partly tried 1, due in 20 s | calls 2 of 33",
  "c-cursor-read=ran 1 1 1 | interval completed | c-cursor items+search+search+search | processed 1 | ready | can label 4 one two three five | variations 1 | calls 5 of 5",
  "c-late=ran 1 1 0 | interval completed | processed 1 | failed incomplete",
  "c-no-census=ran 1 1 0 | interval completed | processed 1 | failed access",
  "c-read-only=ran 1 1 0 | interval completed | processed 1 | failed access",
  "c-damaged=ran 1 1 0 | interval completed | processed 1 | failed access",
  "c-changed=ran 1 1 0 | interval completed | c-changed items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "c-changed-next=ran 1 1 1 | interval completed | c-changed items | processed 1 | ready | can label 1 card | calls 1 of 1",
  "c-seller-daily=ran 1 1 0 | interval completed | processed 1 | failed seller-daily | 12 reads",
  "c-app-daily=ran 1 1 0 | interval completed | processed 1 | failed app-daily",
  "d-gone=ran 1 1 1 | interval completed | d-gone items+search | processed 1 | done | card changed, other changed | calls 1 of 1+1 of 1",
  "d-sold=ran 1 1 1 | interval completed | d-sold items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card changed, other sending | calls 1 of 1+1 of 1",
  "d-late=ran 1 1 0 | interval completed | processed 1 | done | card not-sent | calls 1 of 1",
  "d-provider-held=ran 1 1 0 | interval completed | processed 1 | confirmed tried 0, due in 120 s | calls 1 of 1",
  "d-seller-held=ran 1 1 0 | interval completed | processed 1 | confirmed tried 0, due in 120 s | calls 1 of 1",
  "d-cutover=ran 1 1 0 | interval completed | processed 1 | confirmed tried 0, due in 120 s | calls 1 of 1",
  "d-failing=ran 1 1 0 | interval completed | processed 1 | confirmed tried 0, due in 120 s | calls 1 of 1",
  "d-free=ran 1 1 1 | interval completed | d-held items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "d-paused=ran 0 0 0 | interval completed | processed 0 | confirmed tried 0, due | calls 1 of 1",
  "d-resumed=ran 1 1 1 | interval completed | d-paused items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "d-damaged=ran 1 1 0 | interval completed | processed 1 | confirmed tried 0, due in 120 s | calls 1 of 1",
  "d-again-1=ran 1 1 0 | interval completed | d-again items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=503 error_ids=",
  "d-again-2=ran 1 1 0 | interval completed | d-again create | processed 1 | confirmed read whole tried 2, due in 120 s | one changed | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=503 error_ids=",
  "d-again-3=ran 1 1 0 | interval completed | d-again items+search+create | processed 1 | confirmed read whole tried 1, due in 180 s | one changed | calls 1 of 1+1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=503 error_ids=",
  "d-again-4=ran 1 1 0 | interval completed | d-again create | processed 1 | confirmed read whole tried 2, due in 120 s | one changed | calls 1 of 1+1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=503 error_ids=",
  "d-refused=ran 1 1 0 | interval completed | d-refused items+search+create | processed 1 | done | card not-sent | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=refused status=400 error_ids=160001",
  "d-lapsed=ran 1 1 0 | interval completed | d-lapsed items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=401 error_ids=1001",
  "d-busy=ran 1 1 0 | interval completed | d-busy items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=409 error_ids=1,4",
  "d-unnamed=ran 1 1 0 | interval completed | d-unnamed items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=202 error_ids=",
  "d-misnamed=ran 1 1 0 | interval completed | d-misnamed items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=202 error_ids=",
  "d-elsewhere=ran 1 1 0 | interval completed | d-elsewhere items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=none error_ids=",
  "d-lost=ran 1 1 0 | interval completed | d-lost items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=none error_ids=",
  "d-lost-next=ran 1 1 1 | interval completed | d-lost create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "d-then-held=ran 1 1 0 | interval completed | d-then-held items+search+create | processed 1 | confirmed read whole tried 1, due in 120 s | calls 1 of 1+1 of 1",
  "d-then-paused=ran 1 1 0 | interval completed | d-then-paused items+search+create | processed 1 | confirmed read whole tried 1, due in 120 s | calls 1 of 1+1 of 1",
  "d-then-read-only=ran 1 1 1 | interval completed | d-then-read-only items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "d-then-late=ran 1 1 0 | interval completed | d-then-late items+search+create | processed 1 | done | card not-sent | calls 1 of 1+1 of 1",
  "d-then-free=ran 1 1 1 | interval completed | d-then-held create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "e-refused=ran 1 1 1 | interval completed | e-refused items+search+create+upload | processed 1 | done | card not-sent | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=upload kind=refused status=400 error_ids=160018",
  "e-lapsed=ran 1 1 1 | interval completed | e-lapsed items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=upload kind=unavailable status=401 error_ids=1001",
  "e-busy=ran 1 1 1 | interval completed | e-busy items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=upload kind=unavailable status=429 error_ids=",
  "e-down=ran 1 1 1 | interval completed | e-down items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=upload kind=unavailable status=500 error_ids=",
  "e-elsewhere=ran 1 1 1 | interval completed | e-elsewhere items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=upload kind=unavailable status=none error_ids=",
  "e-lost=ran 1 1 1 | interval completed | e-lost items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=upload kind=unavailable status=none error_ids=",
  "e-lost-found=ran 1 1 1 | interval completed | e-lost status+result | processed 1 | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-down-waits=ran 1 1 0 | interval completed | e-down status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=CREATED",
  "e-down-waits-on=ran 1 1 0 | interval completed | e-down status | processed 1 | sent tried 2, due in 40 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=CREATED",
  "e-down-given-up=ran 1 1 1 | interval completed | e-down status | processed 1 | done | card not-sent | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=CREATED",
  "e-slow-1=ran 1 1 0 | interval completed | e-slow status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-slow-2=ran 1 1 0 | interval completed | e-slow status | processed 1 | sent tried 2, due in 40 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-slow-3=ran 1 1 0 | interval completed | e-slow status | processed 1 | sent tried 3, due in 80 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-slow-4=ran 1 1 0 | interval completed | e-slow status | processed 1 | sent tried 4, due in 160 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-slow-5=ran 1 1 0 | interval completed | e-slow status | processed 1 | sent tried 5, due in 320 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-slow-6=ran 1 1 0 | interval completed | e-slow status | processed 1 | sent tried 6, due in 600 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-slow-7=ran 1 1 0 | interval completed | e-slow status | processed 1 | sent tried 7, due in 600 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-slow-given-up=ran 1 1 1 | interval completed | e-slow status | processed 1 | done | card unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=QUEUED",
  "e-gzipped=ran 1 1 1 | interval completed | e-gzipped status+result | processed 1 | done | one accepted due in 120 s, two refused (Ends soon) | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-zipped=ran 1 1 1 | interval completed | e-zipped status+result | processed 1 | done | one accepted due in 120 s, two accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-stored=ran 1 1 1 | interval completed | e-stored status+result | processed 1 | done | one accepted due in 120 s, two accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-cut-short=ran 1 1 1 | interval completed | e-cut-short status+result | processed 1 | done | one unknown due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; eBay's answers to a label file could not be read",
  "e-partly=ran 1 1 1 | interval completed | e-partly status+result | processed 1 | done | one accepted due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-twice=ran 1 1 1 | interval completed | e-twice status+result | processed 1 | done | one unknown due in 120 s, two accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-strangers=ran 1 1 1 | interval completed | e-strangers status+result | processed 1 | done | one accepted due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-one-word=ran 1 1 1 | interval completed | e-one-word status+result | processed 1 | done | one refused (299 long), two refused | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-warned=ran 1 1 1 | interval completed | e-warned status+result | processed 1 | done | one accepted due in 120 s, two refused (Not) | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-no-xml=ran 1 1 1 | interval completed | e-no-xml status+result | processed 1 | done | one unknown due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; eBay's answers to a label file could not be read",
  "e-empty=ran 1 1 1 | interval completed | e-empty status+result | processed 1 | done | one unknown due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; eBay's answers to a label file could not be read",
  "e-broken=ran 1 1 1 | interval completed | e-broken status+result | processed 1 | done | one unknown due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; eBay's answers to a label file could not be read",
  "e-latin=ran 1 1 1 | interval completed | e-latin status+result | processed 1 | done | one unknown due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; eBay's answers to a label file could not be read",
  "e-huge=ran 1 1 0 | interval completed | e-huge status+result | processed 1 | sent tried 1, due in 20 s | one sending, two sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; a step of an eBay label file did not work step=result kind=refused status=200 error_ids=",
  "e-unpacks-huge=ran 1 1 1 | interval completed | e-unpacks-huge status+result | processed 1 | done | one unknown due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; eBay's answers to a label file could not be read",
  "e-unnamed=ran 1 1 1 | interval completed | e-unnamed status+result | processed 1 | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "e-huge-later=ran 1 1 1 | interval completed | e-huge status+result | processed 1 | done | one unknown due in 120 s, two unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; a step of an eBay label file did not work step=result kind=refused status=200 error_ids=",
  "e-errors=ran 1 1 1 | interval completed | e-errors status+result | processed 1 | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED_WITH_ERROR",
  "e-partial=ran 1 1 1 | interval completed | e-partial status+result | processed 1 | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=PARTIALLY_PROCESSED",
  "e-failed=ran 1 1 1 | interval completed | e-failed status | processed 1 | done | card unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=FAILED; eBay ended a label file without answers status=FAILED",
  "e-aborted=ran 1 1 1 | interval completed | e-aborted status | processed 1 | done | card unknown due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=ABORTED; eBay ended a label file without answers status=ABORTED",
  "e-lower-case=ran 1 1 0 | interval completed | e-lower-case status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=unavailable status=200 error_ids=",
  "e-another=ran 1 1 0 | interval completed | e-another status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=unavailable status=200 error_ids=",
  "e-no-json=ran 1 1 0 | interval completed | e-no-json status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=unavailable status=200 error_ids=",
  "e-status-lapsed=ran 1 1 0 | interval completed | e-status-lapsed status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=unavailable status=401 error_ids=1001",
  "e-status-down=ran 1 1 0 | interval completed | e-status-down status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=unavailable status=503 error_ids=",
  "e-missing=ran 1 1 0 | interval completed | e-missing status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=refused status=404 error_ids=160005",
  "e-missing-later=ran 1 1 1 | interval completed | e-missing status | processed 1 | done | card unknown due in 120 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=refused status=404 error_ids=160005",
  "e-result-lost=ran 1 1 0 | interval completed | e-result-lost status+result | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; a step of an eBay label file did not work step=result kind=unavailable status=none error_ids=",
  "e-damaged=ran 1 1 0 | interval completed | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1",
  "e-damaged-given-up=ran 1 1 1 | interval completed | processed 1 | done | card unknown due in 120 s | calls 1 of 1+1 of 1",
  "f-early=ran 0 0 0 | interval completed | processed 0 | done | one accepted due later, two accepted due later | calls 1 of 1+1 of 1",
  "f-hidden-1=ran 1 1 1 | interval completed | f-hidden search | processed 1 | done | one accepted looked 1 due in 600 s, two accepted looked 1 due in 600 s | calls 1 of 1+1 of 1+1 of 1",
  "f-hidden-2=ran 1 1 1 | interval completed | f-hidden search | processed 1 | done | one accepted looked 2 due in 3600 s, two accepted looked 2 due in 3600 s | calls 1 of 1+1 of 1+1 of 1+1 of 1",
  "f-hidden-3=ran 1 1 1 | interval completed | f-hidden search | processed 1 | done | one accepted looked 3 due in 21600 s, two accepted looked 3 due in 21600 s | calls 1 of 1+1 of 1+1 of 1+1 of 1+1 of 1",
  "f-hidden-4=ran 1 1 1 | interval completed | f-hidden search | processed 1 | done | one not-set looked 4, two not-set looked 4 | calls 1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1",
  "f-looked=ran 1 1 1 | interval completed | f search | processed 1 | done | shown set looked 1, replaced replaced looked 1, ended ended looked 1, split accepted looked 1 due in 600 s | calls 1 of 1+1 of 1+1 of 1",
  "f-down-1=ran 1 1 0 | interval completed | f-down search | processed 1 | done | one accepted in vain 1 due in 3600 s, two accepted in vain 1 due in 3600 s | calls 1 of 1+1 of 1+1 of 1",
  "f-down-2=ran 1 1 0 | interval completed | f-down search | processed 1 | done | one accepted in vain 2 due in 7200 s, two accepted in vain 2 due in 7200 s | calls 1 of 1+1 of 1+1 of 1+1 of 1",
  "f-down-3=ran 1 1 0 | interval completed | f-down search | processed 1 | done | one accepted in vain 3 due in 14400 s, two accepted in vain 3 due in 14400 s | calls 1 of 1+1 of 1+1 of 1+1 of 1+1 of 1",
  "f-down-4=ran 1 1 0 | interval completed | f-down search | processed 1 | done | one accepted in vain 4 due in 86400 s, two accepted in vain 4 due in 86400 s | calls 1 of 1+1 of 1+1 of 1+1 of 1+1 of 1+1 of 1",
  "f-down-5=ran 1 1 0 | interval completed | f-down search | processed 1 | done | one accepted in vain 5 due in 86400 s, two accepted in vain 5 due in 86400 s | 7 reads",
  "f-down-over=ran 1 1 1 | interval completed | f-down search | processed 1 | done | one accepted looked 1 due in 600 s, two accepted looked 1 due in 600 s | 8 reads",
  "f-no-census=ran 1 1 0 | interval completed | processed 1 | done | one accepted looked 1 in vain 1 due in 3600 s, two accepted looked 1 in vain 1 due in 3600 s | 8 reads",
  "f-daily=ran 1 1 0 | interval completed | processed 1 | done | card accepted in vain 1 due in 3600 s | 14 reads",
  "f-waiting=ran 1 1 1 | interval completed | f-waiting items+search | processed 1 | ready | can label | waiting 1, labelled 1 | one unknown due later, two set | calls 1 of 1+1 of 1+1 of 1",
  "f-turn-1=ran 1 1 1 | interval completed | f-first items+search | processed 1 | ready | can label | labelled 1 | card set | calls 1 of 1+1 of 1+1 of 1 | done | card accepted due | calls 1 of 1+1 of 1",
  "f-turn-2=ran 1 1 1 | interval completed | f-second search | processed 1 | ready | can label | labelled 1 | card set | calls 1 of 1+1 of 1+1 of 1 | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 1",
  "g-reading=ran 0 0 0 | interval completed | processed 0 | reading tried 0, due",
  "g-confirmed=ran 0 0 0 | interval completed | processed 0 | confirmed tried 0, due | calls 1 of 1",
  "g-sent=ran 1 1 1 | interval completed | g-sent status+result | processed 1 | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "g-seen=ran 1 1 1 | interval completed | g-sent search | processed 1 | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 1",
  "h-nothing-to-forget=00:09:59 nothing, 00:10:00 nothing, 00:10:04 nothing, 00:10:05 nothing",
  "h-ended=00:09:59 nothing, 00:10:00 something, 00:10:04 something, 00:10:05 nothing",
  "h-ended-forgotten=ran 0 0 0 | interval completed | processed 0 | no run | calls 1 of 1+1 of 1",
  "h-old=00:09:59 nothing, 00:10:00 something, 00:10:04 something, 00:10:05 nothing",
  "h-old-forgotten=ran 0 0 0 | interval completed | processed 0 | done | calls 1 of 1+1 of 1",
  "i-cut-off=ran 1 1 0 | interval completed | i-damaged items+search | processed 1 | confirmed read partly tried 1, due in 20 s | calls 1 of 1+1 of 33",
  "i-damaged=ran 1 1 0 | interval completed | failed incomplete | calls 1 of 1+1 of 1",
  "i-sent=ran 1 1 1 | interval completed | i-sent status+result | processed 1 | done | one accepted due in 120 s, two accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "i-spoiled=ran 1 1 0 | interval completed | i-spoiled items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "i-torn=ran 1 1 0 | interval completed | i-torn items+search | processed 1 | confirmed read partly tried 1, due in 20 s | calls 1 of 1+1 of 33",
  "i-spoiled-2=ran 1 1 0 | interval completed | processed 1 | reading read partly tried 2, due in 20 s | calls 1 of 33",
  "i-spoiled-3=ran 1 1 0 | interval completed | processed 1 | reading read partly tried 3, due in 20 s | calls 1 of 33",
  "i-spoiled-4=ran 1 1 0 | interval completed | processed 1 | failed incomplete | calls 1 of 1",
  "i-torn-2=ran 1 1 0 | interval completed | processed 1 | confirmed read partly tried 2, due in 20 s | calls 1 of 1+1 of 33",
  "i-torn-3=ran 1 1 0 | interval completed | processed 1 | confirmed read partly tried 3, due in 20 s | calls 1 of 1+1 of 33",
  "i-torn-4=ran 1 1 0 | interval completed | processed 1 | failed incomplete | card not-sent | calls 1 of 1+1 of 1",
  "k-list-asked=died | interval unfinished | k-list-asked items+search | reading read partly tried 1, due in 180 s | calls 1 of 33",
  "k-list-asked-mended=ran 1 1 1 | interval completed | k-list-asked items+search | ready | can label 1 card | calls 2 of 2",
  "k-list-halfway=died | interval unfinished | k-list-halfway items+search | reading read partly tried 1, due in 180 s | calls 1 of 33",
  "k-list-halfway-mended=ran 1 1 1 | interval completed | k-list-halfway items+search | ready | can label 1 card | calls 2 of 2",
  "k-list-recording=died | interval unfinished | k-list-recording items+search | reading read partly tried 1, due in 180 s | calls 1 of 33",
  "k-list-recording-mended=ran 1 1 1 | interval completed | k-list-recording items | ready | can label 1 card | calls 1 of 1",
  "k-list-stolen=lease lost | interval unfinished | k-list-stolen items+search | reading read partly tried 1, due in 180 s | calls 1 of 33",
  "k-list-stolen-mended=ran 1 1 1 | interval completed | k-list-stolen items+search | ready | can label 1 card | calls 2 of 2",
  "k-list-cut=drain unconfirmed | interval unfinished | k-list-cut items+search | reading read partly tried 1, due in 180 s | calls 1 of 33",
  "k-list-cut-mended=ran 1 1 1 | interval completed | k-list-cut items+search | ready | can label 1 card | calls 2 of 2",
  "k-list-locked=ran 1 1 1 | interval completed | k-list-locked items+search | ready | can label 1 card | calls 1 of 1",
  "k-list-locked-mended=ran 0 0 0 | interval completed | ready | can label 1 card | calls 1 of 1",
  "k-list-locked-out=ran 1 0 0 | interval unfinished | k-list-locked-out items+search | reading read partly tried 1, due in 180 s | calls 1 of 33",
  "k-list-locked-out-mended=ran 1 1 1 | interval completed | k-list-locked-out items+search | ready | can label 1 card | calls 2 of 2",
  "k-create-asked=died | interval unfinished | k-create-asked items+search+create | confirmed read whole tried 1, due in 180 s | calls 1 of 1+1 of 1",
  "k-create-asked-mended=ran 1 1 1 | interval completed | k-create-asked create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "k-create-stolen=lease lost | interval unfinished | k-create-stolen items+search+create | confirmed read whole tried 1, due in 180 s | calls 1 of 1+1 of 1",
  "k-create-stolen-mended=ran 1 1 1 | interval completed | k-create-stolen create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "k-create-cut=drain unconfirmed | interval unfinished | k-create-cut items+search+create | confirmed read whole tried 1, due in 180 s | calls 1 of 1+1 of 1",
  "k-create-cut-mended=ran 1 1 1 | interval completed | k-create-cut create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "k-create-recording=died | interval unfinished | k-create-recording items+search+create | confirmed read whole tried 1, due in 180 s | calls 1 of 1+1 of 1",
  "k-create-recording-mended=ran 1 1 1 | interval completed | k-create-recording create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "k-upload-starting=died | interval unfinished | k-upload-starting items+search+create | confirmed read whole tried 1, due in 180 s | calls 1 of 1+1 of 1",
  "k-upload-starting-mended=ran 1 1 1 | interval completed | k-upload-starting create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "k-upload-asked=died | interval unfinished | k-upload-asked items+search+create+upload | sent tried 0, due in 180 s | card sending | calls 1 of 1+1 of 1",
  "k-upload-asked-mended=ran 1 1 1 | interval completed | k-upload-asked status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-upload-stolen=lease lost | interval completed | k-upload-stolen items+search+create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "k-upload-stolen-mended=ran 1 1 1 | interval completed | k-upload-stolen status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-upload-cut=drain unconfirmed | interval unfinished | k-upload-cut items+search+create+upload | sent tried 0, due in 180 s | card sending | calls 1 of 1+1 of 1",
  "k-upload-cut-mended=ran 1 1 1 | interval completed | k-upload-cut status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-upload-locked-out=ran 1 0 0 | interval unfinished | k-upload-locked-out items+search+create+upload | sent tried 0, due in 180 s | card sending | calls 1 of 1+1 of 1",
  "k-upload-locked-out-mended=ran 1 1 1 | interval completed | k-upload-locked-out status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-upload-recording=died | interval unfinished | k-upload-recording items+search+create+upload | sent tried 0, due in 180 s | card sending | calls 1 of 1+1 of 1",
  "k-upload-recording-mended=ran 1 1 1 | interval completed | k-upload-recording status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-status-asked=died | interval unfinished | k-status-asked status | sent tried 1, due in 180 s | card sending | calls 1 of 1+1 of 1",
  "k-status-asked-mended=ran 1 1 1 | interval completed | k-status-asked status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-result-stolen=lease lost | interval completed | k-result-stolen status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-result-stolen-mended=ran 1 1 1 | interval completed | k-result-stolen search | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 1",
  "k-result-cut=drain unconfirmed | interval unfinished | k-result-cut status+result | sent tried 1, due in 180 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-result-cut-mended=ran 1 1 1 | interval completed | k-result-cut status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-answers-recording=died | interval unfinished | k-answers-recording status+result | sent tried 1, due in 180 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-answers-recording-mended=ran 1 1 1 | interval completed | k-answers-recording status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "k-look-asked=died | interval unfinished | k-look-asked search | done | card accepted in vain 1 due in 3600 s | calls 1 of 1+1 of 1+1 of 33",
  "k-look-asked-mended=ran 0 0 0 | interval completed | done | card accepted in vain 1 due later | calls 1 of 1+1 of 1+1 of 33",
  "k-look-asked-over=ran 1 1 1 | interval completed | k-look-asked search | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 33+1 of 1",
  "k-look-stolen=lease lost | interval unfinished | k-look-stolen search | done | card accepted in vain 1 due in 3600 s | calls 1 of 1+1 of 1+1 of 1",
  "k-look-stolen-mended=ran 0 0 0 | interval completed | done | card accepted in vain 1 due later | calls 1 of 1+1 of 1+1 of 1",
  "k-look-stolen-over=ran 1 1 1 | interval completed | k-look-stolen search | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 1+1 of 1",
  "k-look-cut=drain unconfirmed | interval unfinished | k-look-cut search | done | card accepted in vain 1 due in 3600 s | calls 1 of 1+1 of 1+1 of 1",
  "k-look-cut-mended=ran 0 0 0 | interval completed | done | card accepted in vain 1 due later | calls 1 of 1+1 of 1+1 of 1",
  "k-look-cut-over=ran 1 1 1 | interval completed | k-look-cut search | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 1+1 of 1",
  "k-look-recording=died | interval unfinished | k-look-recording search | done | card accepted in vain 1 due in 3600 s | calls 1 of 1+1 of 1+1 of 33",
  "k-look-recording-mended=ran 0 0 0 | interval completed | done | card accepted in vain 1 due later | calls 1 of 1+1 of 1+1 of 33",
  "k-look-recording-over=ran 1 1 1 | interval completed | k-look-recording search | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 33+1 of 1",
  "l-taken=ran 1 1 0 | interval completed | l-taken items+search+create+create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "l-at-once=ran 1 1 1 | processed 1 | l-one items+search+create+upload, l-two items+search+create+upload",
  "l-at-once-l-one=sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "l-at-once-l-two=sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
  "l-incumbent=processed 1 | l-one status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1",
  "l-native=ran 1 1 1 | interval completed | l-one search | done | card set looked 1 | calls 1 of 1+1 of 1+1 of 1",
  "l-native-follows=ran 1 1 1 | interval completed | l-two status+result | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "l-handed-over-native=ran 1 1 0 | interval completed | l-handed-over items+search+search+search | reading read partly tried 1, due in 20 s | calls 3 of 33",
  "l-handed-over-incumbent=processed 1 | l-handed-over items+search+search+search | ready | can label 4 one two three five | variations 1 | calls 6 of 6",
  "l-handed-back-incumbent=processed 1 | l-handed-back items+search+search+search | reading read partly tried 1, due in 20 s | calls 3 of 33",
  "l-handed-back-native=ran 1 1 1 | interval completed | l-handed-back items+search+search+search | ready | can label 4 one two three five | variations 1 | calls 6 of 6",
  "m-list=ran 1 1 0 | interval completed | m-list items+search | processed 1 | reading read partly tried 1, due in 20 s | calls 1 of 33",
  "m-create=ran 1 1 0 | interval completed | m-create items+search+create | processed 1 | confirmed read whole tried 1, due in 60 s | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=create kind=unavailable status=none error_ids=",
  "m-upload=ran 1 1 1 | interval completed | m-upload items+search+create+upload | processed 1 | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=upload kind=unavailable status=none error_ids=",
  "m-status=ran 1 1 0 | interval completed | m-status status | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: a step of an eBay label file did not work step=status kind=unavailable status=none error_ids=",
  "m-result=ran 1 1 0 | interval completed | m-result status+result | processed 1 | sent tried 1, due in 20 s | card sending | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED; a step of an eBay label file did not work step=result kind=unavailable status=none error_ids=",
  "m-upload-found=ran 1 1 1 | interval completed | m-upload status+result | processed 1 | done | card accepted due in 120 s | calls 1 of 1+1 of 1 | log: eBay's status for a label file status=COMPLETED",
  "m-slow=ran 1 1 0 | interval completed | m-slow items+search | confirmed read whole tried 0, due in 0 s | calls 1 of 1+1 of 1",
  "m-slow-sent=ran 1 1 1 | interval completed | m-slow create+upload | sent tried 0, due in 10 s | card sending | calls 1 of 1+1 of 1",
];

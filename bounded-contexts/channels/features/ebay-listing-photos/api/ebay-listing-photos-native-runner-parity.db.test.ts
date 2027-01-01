import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as marketplace } from "@chase-sets/marketplace";
import { createMarketplaceDraftPhotoPort } from "@chase-sets/marketplace/server";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { module as channels } from "../../../index";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { startEbayStandIn, type EbayAnswer } from "../../ebay-connection/tests/ebay-stand-in";
import {
  DIED,
  alike,
  all,
  damageCredential,
  day,
  dueIn,
  everyRow,
  foldConnection,
  leased,
  mirrorSchemas,
  readFixture,
  requestText,
  scheduleOf,
  schemaPool,
  sellerContext,
  sellerOf,
  until,
  withProbe,
  type Pass,
} from "../../ebay-connection/tests/native-parity-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { pictureSizes, type BroughtPhoto, type MissedPhoto } from "../domain/listing-photos";
import { ebayListingPhotosWaitingSql } from "../read-model/waiting-photos";

/** Where eBay's picture servers are on this machine. */
const servers = vi.hoisted(() => ({ base: "" }));
// The incumbent asks them as it does eBay's own, but for where the request goes.
vi.mock(import("./pictures"), async (original) => {
  const real = await original();
  const request = ({ host, pathname, search }: URL, options: RequestOptions, answered: (a: IncomingMessage) => void) =>
    httpRequest(
      `${servers.base}/${host}${pathname}${search}`,
      { headers: options.headers, signal: options.signal },
      answered,
    );
  return {
    ...real,
    fetchPicture: (address, most) =>
      real.fetchPicture(address, most, {
        lookup: async () => [{ address: "23.1.1.1", family: 4 }],
        request: request as never,
      }),
  };
});

const name = "channels_ebay_photos_parity";
const job = "job:channels.ebay-listing-photos.lane-1";
const intervalMs = 1_000;
const roles = ["ebay_photos_target_writer", "ebay_photos_lease_writer", "ebay_photos_market_writer"] as const;
// Each side has every database of its own.
const schemas = [
  "ebay_photos_native",
  "ebay_photos_control",
  "ebay_photos_native_marketplace",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_marketplace",
] as const;
/** A side's databases, and what its bucket keeps by key. */
type Side = Readonly<
  Record<"channels" | "control" | "marketplace", PgTransactionalPool> & { kept: Map<string, string> }
>;
// Made for this run and thrown away with it.
const application = { id: "throwaway-app", secret: randomBytes(24).toString("hex"), ruName: "throwaway-runame" };
const keyring = {
  activeKeyId: "sealed",
  keys: new Map([
    ["sealed", randomBytes(32)],
    [ebaySubjectRootKeyId, randomBytes(32)],
  ]),
};
const bucket = "photos";
const publicUrl = "https://photos.example";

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
          [name, "channels-ebay-photos-parity:" + marker, roles, major],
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
  const side = (first: number): Side => ({
    channels: databases[first]!,
    control: databases[first + 1]!,
    marketplace: databases[first + 2]!,
    kept: new Map(),
  });
  const [native, inc] = [side(0), side(3)];
  for (const { channels: target, control, marketplace: market } of [native, inc]) {
    // Each context's whole deployed schema, its migrations included.
    await bootstrapContextDatabase(channels, target);
    await bootstrapContextDatabase(marketplace, market);
    await control.query(platformControlPlaneSchemaSql);
  }
  // A lock on a row needs UPDATE. No row of the first two tables is written.
  await native.channels.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ebay_photos_native TO ebay_photos_target_writer;
        GRANT UPDATE ON channel_connections,channels_ebay_seller_bindings TO ebay_photos_target_writer;
        GRANT UPDATE,DELETE ON channels_ebay_listing_photos TO ebay_photos_target_writer;
        GRANT INSERT,UPDATE ON channels_ebay_listing_census_reservations,channel_connection_health,channel_connection_attention,
          event_store_streams TO ebay_photos_target_writer;
        GRANT INSERT ON event_store_events TO ebay_photos_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_photos_target_writer`);
  await native.marketplace.query(`GRANT SELECT,INSERT ON event_store_events TO ebay_photos_market_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ebay_photos_market_writer;
        GRANT SELECT ON platform_policy_documents TO ebay_photos_market_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_photos_market_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_photos_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_photos_lease_writer`);
  return { native, inc, passwords };
}

/** What a deployment has: an application, unless it lacks one, and photos, unless they are off. */
type Host = Readonly<{ application?: false; photos?: false; passes?: number }>;

const sha256 = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
/** A picture of so many pixels, whose bytes `tone` gives. */
function drawn(width: number, height: number, tone: (at: number) => number) {
  const row = width * 3;
  const pixels = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < row; x++) pixels[y * (row + 1) + 1 + x] = tone(y * row + x);
  const part = (kind: string, data: Uint8Array) => {
    const said = Buffer.concat([Buffer.from(kind, "latin1"), data]);
    const whole = Buffer.alloc(said.length + 8);
    whole.writeUInt32BE(data.length);
    said.copy(whole, 4);
    whole.writeUInt32BE(crc32(said), said.length + 4);
    return whole;
  };
  const about = Buffer.alloc(13);
  about.writeUInt32BE(width);
  about.writeUInt32BE(height, 4);
  about.set([8, 2], 8);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [part("IHDR", about), part("IDAT", deflateSync(pixels)), part("IEND", Buffer.alloc(0))];
  return Buffer.concat([signature, ...parts]);
}
/** A picture that is not the one of any other number. */
const picture = (n: number, width = 60, height = 80) => drawn(width, height, (at) => (at * (n + 3) + (at >> 9)) % 251);

/** What a picture server says to one address. */
type Said = Readonly<{
  status?: number;
  type?: string;
  body?: Uint8Array;
  to?: string;
  first?: () => Promise<unknown>;
  hangsUp?: true;
}>;

/** eBay's picture servers and the native side's bucket. */
async function startPictures() {
  const shown = new Map<string, Said>();
  const asks: string[] = [];
  /** What happens to a bucket: once, before it keeps the next picture, and for as long as it refuses. */
  const storing: { first?: ((side: Side) => Promise<unknown>) | undefined; refuses?: boolean } = {};
  const keeps = async (side: Side, key: string, body: Uint8Array, about: string) => {
    const { first } = storing;
    storing.first = undefined;
    await first?.(side);
    if (storing.refuses) return false;
    side.kept.set(key, [about, body.byteLength, sha256(body)].join(" "));
    return true;
  };
  let native: Side | undefined;
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", (part: Buffer) => parts.push(part));
    request.on("end", () => {
      const given = Buffer.concat(parts);
      const path = (request.url ?? "/").slice(1);
      const end = (status: number, headers: Record<string, string> = {}, body: Uint8Array = Buffer.alloc(0)) =>
        response.writeHead(status, { ...headers, "Content-Length": body.length, Connection: "close" }).end(body);
      const answer = async () => {
        if (path.startsWith(bucket)) {
          if (request.method === "PUT") {
            const key = decodeURIComponent(path.slice(bucket.length + 1).split("?")[0]!);
            const { "content-type": type, "cache-control": cache, "x-amz-acl": access } = request.headers;
            const isPublic = access === "public-read" ? "" : " kept from readers";
            return end((await keeps(native!, key, given, type + " " + cache + isPublic)) ? 200 : 403);
          }
          const keys = [...given.toString("utf8").matchAll(/<Key>([^<]+)<\/Key>/gu)].map(([, key]) => key!);
          for (const key of keys) native!.kept.delete(key);
          const deleted = keys.map((key) => `<Deleted><Key>${key}</Key></Deleted>`).join("");
          const said = `<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${deleted}</DeleteResult>`;
          return end(200, { "Content-Type": "application/xml" }, Buffer.from(said));
        }
        const address = "https://" + path;
        const { accept, authorization, cookie } = request.headers;
        asks.push([accept, address, authorization, cookie].filter(Boolean).join(" "));
        const { status, type = "image/png", body, to, first, hangsUp } = shown.get(address) ?? { status: 404 };
        await first?.();
        if (hangsUp) return response.destroy();
        return end(status ?? 200, { "Content-Type": type, ...(to && { Location: to }) }, body);
      };
      void answer();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return {
    base: servers.base,
    shown,
    storing,
    /** Whose bucket this is. */
    of: (side: Side) => {
      native = side;
    },
    /** Which pictures were asked for since the last look. */
    asked: () => asks.splice(0),
    /** The bucket as Marketplace knows it. */
    storage: (side: Side) => ({
      putObject: async (input: { key: string; body: Uint8Array; contentType: string; cacheControl?: string }) => {
        const { key, body, contentType, cacheControl } = input;
        if (!(await keeps(side, key, body, contentType + " " + cacheControl))) throw new Error("the bucket refused it");
        return { key, publicUrl: publicUrl + "/" + key };
      },
      getObject: async () => {
        throw new Error("unexpected read");
      },
      deleteObjects: async (keys: readonly string[]) => {
        for (const key of keys) side.kept.delete(key);
      },
    }),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
type Pictures = Awaited<ReturnType<typeof startPictures>>;

const draftsOf = (side: Side, pictures: Pictures) => {
  const services = marketplace.createServices(createProjectionAwarePool(side.marketplace), {
    listingPhotoStorage: pictures.storage(side),
  });
  return createMarketplaceDraftPhotoPort(() => services);
};

function services(side: Side, pictures: Pictures, host: Host = {}) {
  const { id, secret, ruName } = application;
  const unexpected = async () => {
    throw new Error("unexpected call");
  };
  return channels.createServices(createProjectionAwarePool(side.channels), {
    channelSaleRecorder: unexpected,
    storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
    ebayOAuthConfiguration:
      host.application === false ? null : parseEbayOAuthConfiguration("sandbox", id, secret, ruName, true),
    channelCredentialKeyring: keyring,
    ebayListingPhotosEnabled: host.photos !== false,
    draftListingPhotos: draftsOf(side, pictures),
  });
}

/** One run of the incumbent's lane, by its own count or what it threw. */
async function incumbent(side: Side, pictures: Pictures, host: Host = {}) {
  const [runner, ...others] = channels.workerJobFactories.createChannelsEbayListingPhotoRunners({
    services: { channels: services(side, pictures, host) },
  });
  expect(others).toEqual([]);
  // Without an application the worker has no such lane.
  if (!runner) return "no lane";
  expect(runner).toMatchObject({ kind: "job", name: job });
  expect(runner.leaseName).toBeUndefined();
  try {
    return await leased(side.control, "job:" + job, "ebay-photos-incumbent", async () => {
      const { processed } = await runner.runOnce({} as never);
      return "processed " + processed;
    });
  } catch (error) {
    return "failed: " + (error instanceof Error ? error.message : "without a reason");
  }
}

/** What eBay says about one photo of a listing. */
type Image = Readonly<{ ebayImageUrl?: string | null; order?: number }>;

/** eBay as this job knows it: it only asks for the photos of listings it names. */
async function startEbay() {
  /** The photos of each listing the sellers have there. */
  const listed = new Map<string, readonly Image[]>();
  /** What eBay answers to a seller instead. */
  const refuses = new Map<string, EbayAnswer>();
  type Asked = Readonly<{ variables: { input: { filters: { listingIds: readonly string[] } } } }>;
  const ebay = await startEbayStandIn(({ method, url, headers, body }) => {
    if (method !== "POST" || url.pathname !== "/graphql") return undefined;
    const seller = sellerOf(headers);
    const listings = (JSON.parse(body) as Asked).variables.input.filters.listingIds
      .filter((listingId) => listed.has(listingId))
      .map((listingId) => ({
        listingId,
        listing: { __typename: "SingleSkuListing", sellerProduct: { images: listed.get(listingId) } },
      }));
    const activeListings = { __typename: "SellerListings", listings };
    return [seller, refuses.get(seller) ?? { gives: { data: { sellerListingSearch: { activeListings } } } }];
  });
  return { ...ebay, listed, refuses };
}

// What a store or chance decides. Every other column of every table is compared.
const decided: Readonly<Record<string, readonly string[]>> = {
  event_store_events: ["global_position"],
  channels_ebay_listing_photos: ["lease_id"],
};
/** Everything a side holds, its bucket too, where a photo is called by its listing and its turn there. */
async function kept(side: Side) {
  const named = new Map<string, string>();
  for (const { id, is } of await all(
    side.marketplace,
    `SELECT photo->>'photoId' AS id,'photo '||row_number() OVER (PARTITION BY stream_id ORDER BY stream_version,n)||' of '||stream_id AS is
      FROM event_store_events,jsonb_array_elements(payload->'evidence') WITH ORDINALITY AS brought(photo,n)
      WHERE event_type='marketplace.listing.photos-added'`,
  ))
    named.set(String(id), String(is));
  const plain = (text: string) =>
    text.replace(/\blpho_[0-9A-Za-z]+/gu, (id) => named.get(id) ?? "a photo no listing has");
  const rows: string[] = [];
  for (const db of [side.channels, side.marketplace]) rows.push(...(await everyRow(db, decided, plain)));
  return [...rows, ...[...side.kept].map((file) => plain(file.join(" "))).sort()];
}

/** A draft as Marketplace first records one that Chase Sets made for a card. */
const created = (listingId: string, accountId: string) => ({
  listingId,
  accountId,
  inventoryItemId: "inv_" + listingId,
  catalogItemId: "ci_card",
  productId: "ci_card",
  itemLanguageCode: "en",
  itemTitle: "Card",
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  productMeasureSnapshot: null,
  gradedCard: null,
  storageLocationName: null,
  shipFromCode: null,
  shipFromAddress: null,
  priceAmount: "15.00",
  priceCurrencyCode: "USD",
  marketplaceSalesFeeUnitAmount: null,
  sellerNetUnitAmount: null,
  shippingAllowancePercentageBps: 0,
  termsScheduleId: null,
  termsAgreementId: null,
  termsResolvedAt: null,
  feeQuoteFingerprint: null,
  feeLocks: [],
  quantityCap: 1,
  purchaseLimits: null,
  evidenceRequirements: null,
  evidence: [],
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const secrets = /access-for-|refresh-|throwaway-app|Bearer|ebayimg|https?:/u;
const config = readFixture("CHANNELS_EBAY_LISTING_PHOTOS", name);
// The program that makes the sizes of a photo, and the library sharp makes them with.
const [maker, library] = ["MAKER", "LIBRARY"].map((part) => process.env["CHANNELS_EBAY_LISTING_PHOTOS_" + part]);

it.skipIf(!config)(
  "brings the photos of a seller's eBay listings into their drafts natively, with the incumbent's requests and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay listing photos fixture");
    if (![maker, library].every((path) => path && isAbsolute(path))) throw new Error("missing the picture maker");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const ebay = await startEbay();
    const pictures = await startPictures();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      pictures.of(native);
      const passes = new Map<Side, readonly Pass[]>([native, inc].map((side) => [side, []]));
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
      const ago = (minutes: number) => new Date(began - minutes * 60_000);
      /** What was arranged for the incumbent is so for the native job too. */
      const copy = async () => {
        await mirrorSchemas(pools.admin, [
          ["incumbent_channels", "ebay_photos_native"],
          ["incumbent_marketplace", "ebay_photos_native_marketplace"],
        ]);
        native.kept.clear();
        for (const [key, about] of inc.kept) native.kept.set(key, about);
        passes.set(native, passes.get(inc)!);
      };

      /** Each seller's Connection. */
      const sellers = new Map<string, string>();
      const targetOf = (seller: string) => ({ accountId: "acc_" + seller, connectionId: sellers.get(seller)! });
      /** The seller signs in at eBay and sells from one place of theirs. */
      const connected = async (seller: string) => {
        const account = "acc_" + seller;
        ebay.grants({ subject: "subject-" + seller, refresh: "refresh-" + seller });
        const ebayConnection = services(inc, pictures).ebayConnection!;
        const { authorizationUrl } = await ebayConnection.start(account, true);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection.callback(account, state, "code", sellerContext(account));
        sellers.set(seller, connectionId);
        const { channels: db } = inc;
        await createEbaySellerSetupRuntime({
          db,
          eventStore: createPostgresEventStore({ pool: db }),
          ebayConnection,
          read: setupRead,
          storageLocationAuthority: { resolve: async (input) => ({ ...input, revision: 1, status: "active" }) },
        }).select(targetOf(seller), choice(0), sellerContext(account));
        await foldConnection(db, connectionId);
      };

      /** Nothing else is due, and for these sellers so much time has passed. */
      const passed = async ({ channels: db }: Side, seconds: number, ...some: readonly string[]) => {
        const connections = some.map((seller) => targetOf(seller).connectionId);
        const far = new Date(began + 500 * day);
        // The others wait a thousand days longer, until it is their turn again.
        await db.query(
          `UPDATE channels_ebay_listing_photos SET due_at=due_at+make_interval(days=>CASE WHEN due_at<$1 THEN 1000 ELSE -1000 END)
              WHERE (due_at<$1)<>(connection_id=ANY($2))`,
          [far, connections],
        );
        await db.query(
          `UPDATE channels_ebay_listing_photos SET due_at=due_at-make_interval(secs=>$1),asked_at=asked_at-make_interval(secs=>$1)
              WHERE connection_id=ANY($2)`,
          [seconds, connections],
        );
      };
      /** The same on both sides, where each job goes on from what it kept itself. */
      const onward = async (seconds: number, ...some: readonly string[]) => {
        for (const side of [inc, native]) await passed(side, seconds, ...some);
      };

      /** The number eBay gave each card's listing, by its seller and its name here. */
      const cards = new Map<string, string>();
      const numberOf = (seller: string, card: string) => cards.get(seller + "/" + card)!;
      const draftOf = (seller: string, card: string) => "lst_" + numberOf(seller, card);
      /** Something happens to a listing in Marketplace. */
      const append = async (side: Side, listingId: string, what: string, payload: object = {}) => {
        const store = createPostgresEventStore({ pool: side.marketplace });
        const streamId = "marketplace.listing-" + listingId;
        const { length } = await store.readStream({ streamId });
        await store.appendToStream({
          streamId,
          expectedVersion: length || "no_stream",
          context: sellerContext("acc_marketplace"),
          events: [{ eventType: "marketplace.listing." + what, payload: payload as never }],
        });
      };

      /** How many photos were made for these sellers. No two are the same picture. */
      let made = 0;
      /** What eBay's picture servers say to an address, whatever size of the photo is asked for. */
      const shows = (address: string, said: Said) => {
        for (const { href } of pictureSizes(new URL(address))) pictures.shown.set(href, said);
      };
      /** A photo of a listing. eBay shows it unless it says something else. */
      const photo = (said?: Said) => {
        const ebayImageUrl = `https://i.ebayimg.com/images/g/p${++made}/s-l500.png`;
        shows(ebayImageUrl, said ?? { body: picture(made) });
        return { ebayImageUrl };
      };
      type Card = Readonly<{
        /** Two photos unless it says so. Null when eBay does not show the listing. */
        images?: readonly Image[] | null;
        /** Whose draft it is, if not the seller's. Null when Marketplace has none. */
        draft?: string | null;
        /** The listing its seller made instead of the draft. */
        own?: string;
        /** What happened to the draft since it was made. */
        since?: readonly string[];
        /** The slab Marketplace knows the draft by, for the card's number at eBay. */
        slab?: (listingId: string) => object;
      }>;
      const ownListings = new Map<string, string>();
      const listingOf = (seller: string, card: string) => ownListings.get(seller + "/" + card) ?? draftOf(seller, card);
      /** A seller who asked for the photos of these cards, all of them in inventory. */
      const selling = async (seller: string, listed: Readonly<Record<string, Card>>) => {
        await connected(seller);
        const { accountId, connectionId } = targetOf(seller);
        for (const [card, { images = [photo(), photo()], draft, own, since = [], slab }] of Object.entries(listed)) {
          const listingId = String(120_000_000_000 + cards.size);
          cards.set(seller + "/" + card, listingId);
          if (images) ebay.listed.set(listingId, images);
          const draftId = draftOf(seller, card);
          await inc.channels.query(
            `INSERT INTO channels_ebay_listing_stock(connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
                storage_location_id,status,item_id,draft_id,position)
              VALUES ($1,$2,$3,$4,'ci_card','opt_grade','loc_shelf','added',$5,$6,$7)`,
            [
              connectionId,
              listingId,
              accountId,
              JSON.stringify({ listingId, title: card + " on eBay", certificate: listingId.slice(-8) }),
              "inv_" + draftId,
              draftId,
              cards.size,
            ],
          );
          await inc.channels.query(
            `INSERT INTO channels_ebay_listing_photos(connection_id,listing_id,account_id,authority,status,due_at)
              VALUES ($1,$2,$3,$4,'waiting',now())`,
            [connectionId, listingId, accountId, JSON.stringify({ tenantId: "tnt_test", userId: "usr_test" })],
          );
          if (draft === null) continue;
          if (own) ownListings.set(seller + "/" + card, own);
          const made = own ?? draftId;
          const gradedCard = slab?.(listingId) ?? null;
          await append(inc, made, "created", { ...created(made, draft ?? accountId), gradedCard });
          for (const what of since) await append(inc, made, what, what === "paused" ? { reason: "seller" } : {});
        }
        await passed(inc, 0, seller);
        await copy();
      };
      /** Changes what is kept of a seller's cards. */
      const change = async (seller: string, set: string) => {
        await inc.channels.query("UPDATE channels_ebay_listing_photos SET " + set + " WHERE connection_id=$1", [
          targetOf(seller).connectionId,
        ]);
        await copy();
      };

      const parts = (...some: readonly unknown[]) => some.filter(Boolean).join(" ");
      /** How a seller's cards stand. Those that stand alike are said once. */
      const stands = async (side: Side, seller: string) => {
        const { accountId, connectionId } = targetOf(seller);
        const rows = await all(side.channels, "SELECT * FROM channels_ebay_listing_photos WHERE connection_id=$1", [
          connectionId,
        ]);
        const names = [...cards.keys()].filter((key) => key.startsWith(seller + "/")).map((key) => key.split("/")[1]!);
        const listingIds = names.map((card) => listingOf(seller, card));
        const drafts = await draftsOf(side, pictures).readDrafts({ accountId, listingIds });
        const same = new Map<string, string[]>();
        for (const card of names) {
          const row = rows.find(({ listing_id: listingId }) => listingId === numberOf(seller, card));
          const [came, lacks] = [row?.brought, row?.missed] as [readonly BroughtPhoto[], readonly MissedPhoto[]];
          const draft = drafts.get(listingOf(seller, card));
          const is = [
            row
              ? parts(
                  row.status,
                  row.reason,
                  !Array.isArray(came) && "with damaged notes",
                  came.length > 0 && "with " + came.map(({ position }) => position).join("+"),
                  lacks.length > 0 &&
                    "without " + lacks.map(({ position, reason }) => position + " " + reason).join("+"),
                  Number(row.left_out) > 0 && "left out " + String(row.left_out),
                  row.due_at && "tried " + row.attempts + " " + dueIn(passes.get(side)!.at(-1)!, row.due_at),
                  row.lease_id && "held",
                )
              : "forgotten",
            draft ? "draft of " + draft.photos.length : "no draft",
          ].join(", ");
          same.set(is, [...(same.get(is) ?? []), card]);
        }
        const budget = await all(
          side.channels,
          `SELECT used||' of '||calls AS is FROM channels_ebay_listing_census_reservations
            WHERE binding_id IN (SELECT 'photos:'||binding_id FROM channels_ebay_seller_bindings WHERE account_id=$1) ORDER BY reserved_at`,
          [accountId],
        );
        return [
          ...[...same].map(([is, some]) => (some.length > 3 ? some.length + " cards" : some.join(" and ")) + ": " + is),
          budget.length > 3
            ? "reads " + budget.length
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

      /** What the native job wrote to its log since the last look. */
      const heard: string[] = [];
      const { id: client, secret, ruName } = application;
      const sealing = JSON.stringify({
        activeKeyId: keyring.activeKeyId,
        keys: [...keyring.keys].map(([keyId, bytes]) => ({ keyId, keyBase64: bytes.toString("base64") })),
      });
      const inputOf = (host: Host = {}) => ({
        interval: intervalMs,
        owner: "ebay-photos-native",
        base: ebay.base,
        ...(host.application === false ? {} : { client, secret, ruName }),
        keyring: sealing,
        pictures: pictures.base,
        studio: host.photos === false ? null : { maker, library, here: pictures.base, bucket, publicUrl },
        passes: host.passes ?? 1,
      });
      const logins = (["target", "control", "marketplace"] as const).map(
        (input, i) => [input, roles[i]!, passwords[i]!] as const,
      );
      await withProbe({ fixture: config, logins, inputOf, heard }, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        /** What happens to a side while its job runs. */
        type Happens = (side: Side, run: () => Promise<string>) => Promise<string>;
        const nothing: Happens = (_, run) => run();
        /** What its earlier passes said, where the native job had more than one. */
        const earlier: string[] = [];
        /** The native job's pass. The worker leaves one out when nothing waits, so whatever it takes up was found. */
        const runs = async (tag: string, host: Host, happens: Happens) => {
          const waits = await all(native.channels, ebayListingPhotosWaitingSql, [host.photos !== false]);
          const ran = await timed(native, () => happens(native, () => probe(host)));
          const idle = ran.startsWith("ran 0 ") || ran.startsWith("not due") || ran === "contended";
          expect(waits.length > 0 || idle, tag).toBe(true);
          // Nothing of a seller's or of eBay's words, no address and no key.
          expect(heard.join("\n"), tag).not.toMatch(secrets);
          earlier.length = 0;
          for (const line of heard.splice(0)) {
            expect(line, tag).toMatch(/^\[channels\] /u);
            const pass = /^\[channels\] pass (.*)$/u.exec(line)?.[1];
            if (pass) earlier.push(pass);
          }
          return ran;
        };
        const about = async (side: Side, seller: string | readonly string[]) => {
          const found: string[] = [];
          for (const name of [seller].flat()) found.push(...(await stands(side, name)));
          return found;
        };
        const sought = (searches: number, asks: number) => `asked ${searches} and for ${asks} pictures`;
        /** The native job and the incumbent's over the same rows. */
        const pass = async (
          tag: string,
          seller: string | readonly string[] = [],
          host: Host = {},
          happens = nothing,
        ) => {
          await comeDue();
          const ran = await runs(tag, host, happens);
          const [asked, looked] = [ebay.asked(), pictures.asked()];
          const processed = await timed(inc, () => happens(inc, () => incumbent(inc, pictures, host)));
          const texts = [asked, ebay.asked()].map((asked) => asked.map(requestText)) as [string[], string[]];
          alike(tag + " requests", texts, [passes.get(native)!, passes.get(inc)!]);
          expect(looked, tag + " pictures").toEqual(pictures.asked());
          const [ours, theirs] = [await kept(native), await kept(inc)];
          alike(tag, [ours, theirs], [passes.get(native)!, passes.get(inc)!]);
          expect(ours.join("\n"), tag).not.toMatch(/access-for-|a photo no listing has/u);
          const schedule = await scheduleOf(native.control, job);
          const stand = await about(native, seller);
          note(tag, ran, schedule, sought(asked.length, looked.length), processed, ...stand);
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
          const [searches, looked] = [ebay.asked().length, pictures.asked().length];
          const schedule = await scheduleOf(native.control, job);
          note(tag, ...earlier, ran, schedule, sought(searches, looked), ...(await about(native, seller)));
        };
        const refusal = (errorId: number) => ({ errors: [{ errorId }] });

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await copy();
        await pass("a-nobody");
        await native.control.query(
          "UPDATE platform_scheduled_runners SET next_run_at=now()+interval '1 minute' WHERE runner_name=$1",
          [job],
        );
        note("a-not-due", await probe());
        await selling("a", { card: {} });
        // Without an eBay application the cards wait, whoever has the job.
        await pass("a-without-an-application", "a", { application: false });
        await copy();
        await pass("a-with-one", "a");
        await pass("a-nothing-left", "a");
        console.info("a: the schedule");

        // Which photos come in, and in which order.
        const large = Buffer.alloc((10 << 20) + 1);
        /** A photo whose sizes have an answer each. */
        const sized = (named: string, answers: Readonly<Record<string, Said>>) => {
          const folder = `https://i.ebayimg.com/00/s/sizes/z/p${++made}/`;
          for (const [size, answer] of Object.entries(answers)) pictures.shown.set(folder + size, answer);
          return { ebayImageUrl: folder + named };
        };
        const [first, second, twin] = [photo(), photo(), picture(900)];
        await selling("b", {
          "in-order": { images: [{ ...second, order: 2 }, { ...first, order: 1 }, photo()] },
          "other-size": { images: [sized("s-l500.png", { "s-l500.png": { body: picture(901) } })] },
          "smaller-size": {
            images: [sized("s-l64.png", { "s-l1600.png": { body: large }, "s-l64.png": { body: picture(902) } })],
          },
          "old-name": { images: [sized("$_1.PNG?set_id=88", { "$_57.PNG?set_id=88": { body: picture(903) } })] },
          "one-size": { images: [sized("photo.png", { "photo.png": { body: picture(904) } })] },
          "same-picture": { images: [photo({ body: twin }), photo({ body: twin }), first, first] },
          none: { images: [] },
          elsewhere: { images: [{ ebayImageUrl: "https://photos.example/a.png" }, { ebayImageUrl: null }, {}] },
          answers: {
            images: [
              { status: 404 },
              { status: 403 },
              { status: 302, to: "https://i.ebayimg.com/images/g/p1/s-l1600.png" },
              { body: large },
              { type: "text/html", body: picture(905) },
              { body: Buffer.alloc(0) },
              { body: Buffer.from("no picture") },
              { body: picture(906).subarray(0, 900) },
              { body: drawn(60, 80, () => 40) },
              { body: drawn(5_001, 5_000, () => 40) },
              { type: "IMAGE/PNG; charset=binary", body: picture(907) },
              { type: "image/jpeg", body: picture(908, 700, 1_200) },
            ].map((answer) => photo(answer)),
          },
        });
        await pass("b-photos", "b");
        // Asked again, only what the draft does not have is asked for.
        await change("b", "status='waiting',reason=NULL,missed='[]',left_out=0,due_at=now(),attempts=0");
        await pass("b-again", "b");
        await selling("b-drafts", {
          usual: {},
          "not-listed": { images: null },
          published: { since: ["published"] },
          withdrawn: { since: ["withdrawn"] },
          missing: { draft: null },
          "of-another": { draft: "acc_b" },
        });
        await pass("b-drafts", "b-drafts");
        await selling("b-closed-only", { published: { since: ["published", "paused"] }, missing: { draft: null } });
        await pass("b-closed-only", "b-closed-only");
        // More cards than one read answers for.
        await selling(
          "b-many",
          Object.fromEntries(Array.from({ length: 27 }, (_, n) => ["card-" + n, { images: [photo()] }])),
        );
        await pass("b-many", "b-many");
        await pass("b-many-rest", "b-many");
        console.info("b: which photos come in");

        // As many photos as a listing may have, and as many bytes of them.
        const allows = async (value: Readonly<Record<string, number>>) => {
          await inc.marketplace.query("DELETE FROM platform_policy_documents WHERE document_id='pol_photos'");
          await inc.marketplace.query(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
              VALUES ('pol_photos','marketplace.listing-gate','marketplace','','active',$1,$2,$2,$2)`,
            [
              JSON.stringify({
                maxActiveAnonymousListingDrafts: 5,
                anonymousListingDraftTtlDays: 7,
                maxListingEvidenceUploadBytes: 10 << 20,
                ...value,
              }),
              ago(10),
            ],
          );
        };
        const four = () => ({ images: [photo(), photo(), photo(), photo()] });
        const limits: Readonly<Record<string, Readonly<Record<string, number>>>> = {
          "c-count": { maxListingEvidenceCount: 2 },
          "c-bytes": { maxListingEvidenceTotalBytes: 70_000 },
          "c-upload": { maxListingEvidenceUploadBytes: 2_000 },
        };
        for (const [seller, value] of Object.entries(limits)) {
          await allows(value);
          await selling(seller, { card: four() });
          await pass(seller, seller);
        }
        await allows({});
        console.info("c: what a listing may have");

        // What a later try may find better is tried again, with longer waits.
        const tries = async (seller: string, ...waits: readonly number[]) => {
          await pass(seller + "-1", seller);
          for (const [n, seconds] of waits.entries()) {
            await onward(seconds, seller);
            await pass(`${seller}-${n + 2}`, seller);
          }
        };
        await selling("d-busy", { card: { images: [photo(), photo({ status: 503 }), photo({ status: 429 })] } });
        await tries("d-busy", 60, 300, 1_200);
        await selling("d-hung-up", { card: { images: [photo({ hangsUp: true }), photo()] } });
        await tries("d-hung-up", 60);
        await selling("d-down", { card: {}, missing: { draft: null } });
        ebay.refuses.set("d-down", { status: 503, gives: {} });
        await tries("d-down", 60, 300, 1_200);
        const wrong: Readonly<Record<string, EbayAnswer>> = {
          "d-lapsed": { status: 401, gives: refusal(1001) },
          "d-limited": { status: 429, gives: {} },
          "d-refused": { status: 400, gives: refusal(1002) },
          "d-unreadable": { gives: { data: null } },
          "d-errors": { gives: { data: {}, errors: [] } },
          "d-garbled": { gives: "{" },
          "d-elsewhere": { status: 307, headers: { location: "http://127.0.0.1:9/graphql" } },
        };
        for (const [seller, answer] of Object.entries(wrong)) {
          await selling(seller, { card: {} });
          ebay.refuses.set(seller, answer);
          await pass(seller, seller);
        }
        // The bucket refuses every size of a picture.
        await selling("d-unkept", { card: {}, other: {} });
        pictures.storing.refuses = true;
        await pass("d-unkept", "d-unkept");
        pictures.storing.refuses = false;
        await onward(60, "d-unkept");
        await pass("d-kept", "d-unkept");
        // A worker that stopped while it held the cards used up tries as well.
        await selling("d-worn-out", { card: {}, missing: { draft: null } });
        await change("d-worn-out", "attempts=4");
        await pass("d-worn-out", "d-worn-out");
        await selling("d-spoiled", { card: {} });
        await change("d-spoiled", "brought='{}'");
        await pass("d-spoiled", "d-spoiled");
        await selling("d-no-census", { card: {} });
        await inc.channels.query(
          "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'listingCensus' WHERE account_id='acc_d-no-census'",
        );
        await copy();
        await pass("d-no-census", "d-no-census");
        await selling("d-damaged", { card: {} });
        await damageCredential(inc.channels, keyring, targetOf("d-damaged").connectionId);
        await copy();
        await pass("d-damaged", "d-damaged");
        /** So many reads were made today, each of so many calls. */
        const spent = async (binding: string, count: number, calls: number) => {
          await inc.channels.query(
            `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,reserved_at,calls,used)
              SELECT gen_random_uuid(),$1,'review',$2::timestamptz+n*interval '1 second',$4,$4 FROM generate_series(1,$3::int) n`,
            [binding, ago(120), count, calls],
          );
          await copy();
        };
        for (const [seller, count] of [
          ["d-one-left", 79],
          ["d-seller-daily", 80],
        ] as const) {
          await selling(seller, { card: {} });
          const [binding] = await all(
            inc.channels,
            "SELECT 'photos:'||binding_id AS id FROM channels_ebay_seller_bindings WHERE account_id=$1",
            ["acc_" + seller],
          );
          await spent(String(binding!.id), count, 1);
          await pass(seller, seller);
        }
        await selling("d-app-daily", { card: {} });
        await spent("everybody", 1, 2_000);
        await pass("d-app-daily", "d-app-daily");
        await inc.channels.query("DELETE FROM channels_ebay_listing_census_reservations WHERE binding_id='everybody'");
        await copy();
        // A paused Connection waits, and so does one of the other eBay environment.
        const facts = { "d-paused": "status='paused'", "d-production": "environment='production'" };
        for (const [seller, set] of Object.entries(facts)) {
          await selling(seller, { card: {} });
          await inc.channels.query("UPDATE channels_connection_facts SET " + set + " WHERE connection_id=$1", [
            targetOf(seller).connectionId,
          ]);
          await copy();
          await pass(seller, seller);
        }
        console.info("d: tries");

        // The draft changes while a photo of it is made and kept.
        const whileStored =
          (then: (side: Side) => Promise<unknown>): Happens =>
          async (side, run) => {
            pictures.storing.first = then;
            try {
              return await run();
            } finally {
              pictures.storing.first = undefined;
            }
          };
        const uploads = (seller: string, body: Uint8Array) => async (side: Side) => {
          const accountId = "acc_" + seller;
          const given = { accountId, listingId: draftOf(seller, "card"), body, contentType: "image/png" };
          const { outcome } = await draftsOf(side, pictures).addPhoto(given, sellerContext(accountId));
          expect(outcome).toBe("added");
        };
        const same = picture(910);
        const meanwhile: Readonly<Record<string, (side: Side) => Promise<unknown>>> = {
          "e-withdrawn": (side) => append(side, draftOf("e-withdrawn", "card"), "withdrawn"),
          "e-same-photo": uploads("e-same-photo", same),
          "e-other-photo": uploads("e-other-photo", picture(911)),
        };
        for (const [seller, then] of Object.entries(meanwhile)) {
          await selling(seller, { card: { images: [photo({ body: same }), photo()] } });
          await pass(seller, seller, {}, whileStored(then));
        }
        // The seller takes a photo out again. It comes back only if they ask for it.
        const [without, listingId] = ["e-other-photo", draftOf("e-other-photo", "card")];
        const drafts = await draftsOf(inc, pictures).readDrafts({
          accountId: "acc_" + without,
          listingIds: [listingId],
        });
        await append(inc, listingId, "photo-removed", { photoId: drafts.get(listingId)!.photos[1]!.photoId });
        await copy();
        await pass("e-taken-out", without);
        await change(without, "status='waiting',due_at=now(),attempts=0");
        await pass("e-asked-again", without);
        console.info("e: a draft that changes");

        // Turned off, nothing is read, and what belongs to nothing any more is still forgotten.
        const off: Host = { photos: false };
        await selling("f", { card: {} });
        await pass("f-off", "f", off);
        const left = async () => {
          const [rows] = await all(native.channels, "SELECT count(*)::int AS rows FROM channels_ebay_listing_photos");
          return "rows " + String(rows!.rows);
        };
        note("f-rows", await left());
        await change("d-refused", "asked_at=now()-interval '91 days'");
        await inc.channels.query("DELETE FROM channels_ebay_listing_stock WHERE connection_id=$1", [
          targetOf("d-errors").connectionId,
        ]);
        await inc.channels.query(
          "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL WHERE account_id='acc_d-garbled'",
        );
        await copy();
        await pass("f-forgotten", [], off);
        note("f-rows-left", await left());
        await pass("f-on", "f");
        console.info("f: turned off and forgotten");

        // A pass takes up nothing once it is old, and the next one of the same process goes on.
        const slow = () =>
          Array.from({ length: 12 }, () => photo({ body: picture(made + 1), first: () => pause(3_000) }));
        await selling("g-goes-on", { slow: { images: slow() }, quick: {} });
        await alone("g-goes-on", "g-goes-on", { passes: 2 });
        await selling("g-stopped", { slow: { images: slow() }, quick: {} });
        await alone("g-stopped", "g-stopped");
        // Its process ended, so its cards wait until nobody holds them.
        await alone("g-held", "g-stopped");
        await passed(native, 180, "g-stopped");
        await alone("g-taken-up", "g-stopped");
        await copy();
        console.info("g: more than one pass");

        // A worker that dies, or loses its lease or a session, leaves nothing half done.
        const died = (run: Promise<string>) =>
          run.catch((error: Error) => {
            if (error.message !== DIED) throw error;
            return "died";
          });
        /** Whoever ran before is gone, with its sessions, its lease and what it had claimed. */
        const gone = async (seller: string) => {
          await until(
            pools.admin,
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
          (of: "channels" | "marketplace", write: string, when: string): Happens =>
          async (side, run) => {
            const db = side[of];
            await db.query(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(4); RETURN NEW; END $$;
              CREATE TRIGGER slow BEFORE ${write} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION slow()`);
            const ran = died(run());
            await until(pools.admin, "the write", "SELECT FROM pg_stat_activity WHERE wait_event='PgSleep'");
            kill();
            const came = await ran;
            await db.query("DROP FUNCTION slow() CASCADE");
            return came;
          };
        const changing = (when: string) => () => during("channels", "UPDATE ON channels_ebay_listing_photos", when);
        const whileAsked =
          (seller: string, first: () => Promise<unknown>): Happens =>
          (_, run) => {
            ebay.says({ [seller]: [{ first }] });
            return died(run());
          };
        const whileKept =
          (first: () => Promise<unknown>): Happens =>
          (side, run) =>
            whileStored(first)(side, () => died(run()));
        const dies = async () => kill();
        const stealing = async () => {
          await native.control.query(
            `UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour'
              WHERE lease_name=$1`,
            ["job:" + job],
          );
          // The holder renews every second.
          await pause(2_500);
        };
        const cutting = (role: string) => () =>
          pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename=$1", [role]);
        /** Another worker takes the cards over. */
        const taken = () => native.channels.query("UPDATE channels_ebay_listing_photos SET lease_id=gen_random_uuid()");
        const stopping: Readonly<Record<string, (seller: string) => Happens>> = {
          "h-claiming": changing("NEW.attempts=1 AND OLD.attempts=0"),
          "h-asked": (seller) => whileAsked(seller, dies),
          "h-kept": () => whileKept(dies),
          "h-recording": () =>
            during("marketplace", "INSERT ON event_store_events", "NEW.event_type LIKE '%photos-added'"),
          "h-recorded": changing("NEW.brought<>OLD.brought"),
          "h-ending": changing("NEW.status='done'"),
          "h-stolen": (seller) => whileAsked(seller, stealing),
          "h-stolen-later": () => whileKept(stealing),
          "h-cut": (seller) => whileAsked(seller, cutting(roles[0])),
          "h-cut-later": () => whileKept(cutting(roles[0])),
          "h-cut-off": () => whileKept(cutting(roles[2])),
          "h-taken": (seller) => whileAsked(seller, taken),
          "h-taken-later": () => whileKept(taken),
        };
        for (const [seller, happens] of Object.entries(stopping)) {
          await selling(seller, { card: {}, other: { images: [photo()] } });
          await alone(seller, seller, {}, happens(seller));
          await gone(seller);
          await alone(seller + "-mended", seller);
          await copy();
        }
        console.info("h: deaths, leases and sessions");

        // Each runtime goes on with a card for which the other brought the first photo in.
        const goesOn = async (tag: string, seller: string) => {
          const came = await timed(native, () => incumbent(native, pictures));
          const [searches, looked] = [ebay.asked().length, pictures.asked().length];
          note(tag, came, sought(searches, looked), ...(await stands(native, seller)));
        };
        for (const seller of ["i-handed-over", "i-handed-back"]) {
          const late = photo({ status: 503 });
          const body = picture(made);
          await selling(seller, { card: { images: [photo(), late] } });
          const turns = [() => alone(seller + "-native", seller), () => goesOn(seller + "-incumbent", seller)];
          for (const turn of seller === "i-handed-over" ? turns : turns.reverse()) {
            await turn();
            shows(late.ebayImageUrl, { body });
            await passed(native, 60, seller);
          }
          await copy();
        }
        // Both runtimes at once over the same databases take up different sellers, and nothing comes in twice.
        const shared: Side = { ...native, control: inc.control };
        const rivals = ["i-one", "i-two"];
        for (const seller of rivals) await selling(seller, { card: {} });
        await passed(inc, 0, ...rivals);
        await copy();
        await comeDue();
        note("i-at-once", ...(await timed(native, () => Promise.all([probe(), incumbent(shared, pictures)]))));
        expect([ebay.asked().length, pictures.asked().length]).toEqual([2, 4]);
        for (const seller of rivals) note(seller, ...(await stands(native, seller)));
        heard.length = 0;
        console.info("i: both runtimes");

        // A card that came into inventory without the seller's list has the draft its slab names.
        type Here = Readonly<{
          id?: string;
          status?: string;
          company?: string;
          grade?: string | null;
          number?: (is: string) => string | null;
          /** Its inventory item, if it is not the one of the card. */
          item?: string;
        }>;
        type Slab = Readonly<{
          card?: Card;
          /** Its listings here. One draft that says what eBay does, unless it says so. */
          here?: readonly Here[];
          /** What eBay's grade can mean. Null when the seller's list does not have the listing. */
          grades?: readonly string[] | null;
          /** What the list did with the listing, if anything. */
          row?: "waiting" | "added" | "refused";
          /** The list made its draft for another listing of the seller. */
          elsewhere?: true;
          /** The draft that was named when the photos were asked for, if it is not the listing's own. */
          named?: string;
          /** The draft the list gave the card when it added it. The one that was named is another then. */
          first?: string;
        }>;
        /** The number on a listing's slab. */
        const certified = (listingId: string) => "7" + listingId.slice(-7);
        const graded = ({ company = "PSA", grade = "GEM MT 10", number = String }: Here, listingId: string) => ({
          gradingCompany: company,
          grade,
          certificationNumber: number(certified(listingId)),
        });
        const listedHere = async (side: Side, seller: string, card: string, listings: readonly Here[]) => {
          for (const here of listings) {
            const { id, status = "draft", item = "inv_" + draftOf(seller, card) } = here;
            await side.channels.query(
              `INSERT INTO channels_listing_publication_facts(listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,
                  selected_options,selected_option_key,listing_status,graded_card,updated_at,listing_stream_version)
                VALUES ($1,$2,$3,'ci_card',1,'[]','',$4,$5,$6,1)`,
              [
                id ?? draftOf(seller, card),
                targetOf(seller).accountId,
                item,
                status,
                JSON.stringify(graded(here, numberOf(seller, card))),
                ago(5),
              ],
            );
          }
        };
        const slabs = async (seller: string, given: Readonly<Record<string, Slab>>, list = true) => {
          const drafts = Object.entries(given).map(([name, { card = {}, here = [] }]) => {
            const own = here.find(({ id }) => !id) ?? {};
            return [name, { slab: (listingId: string) => graded(own, listingId), ...card }] as const;
          });
          await selling(seller, Object.fromEntries(drafts));
          const { accountId, connectionId } = targetOf(seller);
          const { channels: db } = inc;
          const choices: object[] = [];
          for (const [card, slab] of Object.entries(given)) {
            const { here = [{}], grades = ["GEM MT 10"], row, elsewhere, first } = slab;
            const named = slab.named ?? (row === "added" && !first ? null : draftOf(seller, card));
            const listingId = numberOf(seller, card);
            const ofCard = [connectionId, listingId];
            await db.query(
              "UPDATE channels_ebay_listing_photos SET draft_id=$3 WHERE connection_id=$1 AND listing_id=$2",
              [...ofCard, named],
            );
            const stock = "channels_ebay_listing_stock";
            if (elsewhere)
              await db.query(
                `UPDATE ${stock} SET listing_id='9'||listing_id WHERE connection_id=$1 AND listing_id=$2`,
                ofCard,
              );
            else if (!row) await db.query(`DELETE FROM ${stock} WHERE connection_id=$1 AND listing_id=$2`, ofCard);
            else if (row !== "added")
              await db.query(
                `UPDATE ${stock} SET status=$3,reason=$4,item_id=NULL,draft_id=NULL WHERE connection_id=$1 AND listing_id=$2`,
                [...ofCard, row, row === "refused" ? "changed" : null],
              );
            if (first)
              await db.query(
                `UPDATE ${stock} SET draft_id=$3,item_id='inv_'||$3,listing=listing||$4 WHERE connection_id=$1 AND listing_id=$2`,
                [...ofCard, first, JSON.stringify({ company: "PSA", certificate: certified(listingId) })],
              );
            await listedHere(inc, seller, card, here);
            if (grades)
              choices.push({
                key: "key-" + listingId,
                listingId,
                title: card + " on eBay",
                priceUsd: "15.00",
                certificate: certified(listingId),
                companyId: "opt_company",
                company: "PSA",
                grades: grades.map((label) => ({ id: "opt_" + label, label })),
              });
          }
          if (list)
            await db.query(
              `INSERT INTO channels_ebay_stock_runs(connection_id,account_id,stage,list,asked_at,read_at)
                VALUES ($1,$2,'ready',$3,$4,$4)`,
              [connectionId, accountId, JSON.stringify({ proof: "proof", choices, skipped: [] }), ago(3 * 24 * 60)],
            );
          await copy();
        };
        await slabs("j", {
          plain: {},
          written: {
            here: [
              { company: " psa ", grade: " gem mt 10 ", number: (is) => " #" + is.slice(0, 3) + " " + is.slice(3) },
            ],
          },
          "second-grade": { grades: ["GEM MT 10", "PRISTINE 10"], here: [{ grade: "Pristine 10" }] },
          refused: { row: "refused" },
          "list-made": { row: "added" },
          "another-named": { row: "added", named: "lst_other" },
          // The card was added from the list, and its draft is gone or is not.
          again: {
            row: "added",
            first: "lst_again",
            here: [{ id: "lst_again", status: "withdrawn", item: "inv_lst_again" }, { grade: "MINT 9" }],
            grades: null,
          },
          "first-there": {
            row: "added",
            first: "lst_there",
            here: [{ id: "lst_there", item: "inv_lst_there", number: () => "1" }, { grade: "MINT 9" }],
          },
          "two-again": {
            row: "added",
            first: "lst_gone",
            here: [{ id: "lst_gone", status: "withdrawn", item: "inv_lst_gone" }, {}, { id: "lst_more" }],
          },
          "had-grade": { here: [{ id: "lst_had", status: "withdrawn" }, { grade: "MINT 9" }] },
          // Marketplace knows what Channels does not know yet.
          "other-number": { card: { slab: (listingId) => graded({ number: () => "1" }, listingId) } },
          "no-number": { card: { slab: (listingId) => graded({ number: () => null }, listingId) } },
          renewed: { here: [{ id: "lst_renewed", status: "withdrawn" }, {}] },
          "other-grade": { here: [{ grade: "MINT 9" }] },
          "no-grade": { here: [{ grade: null }] },
          "other-company": { here: [{ company: "CGC" }] },
          two: { here: [{}, { id: "lst_two" }] },
          "on-sale": { here: [{ status: "active" }] },
          waiting: { row: "waiting" },
          "of-another": { elsewhere: true },
          "not-in-list": { grades: null },
          late: { here: [] },
          closed: { card: { since: ["published"] }, here: [{ status: "active" }] },
        });
        await pass("j-found", "j");
        await onward(60, "j");
        for (const side of [inc, native]) await listedHere(side, "j", "late", [{}]);
        await pass("j-found-later", "j");
        await slabs("j-none", { card: { here: [{ grade: "MINT 9" }] } });
        await pass("j-none", "j-none");
        await slabs("j-no-list", { card: {} }, false);
        await pass("j-no-list", "j-no-list");
        // Marketplace made no draft of these, and the seller listed the first one's item themselves.
        await slabs("j-own", {
          one: { card: { own: "lst_own" }, row: "added", here: [{ id: "lst_own" }] },
          two: { card: { draft: null }, row: "added", here: [{ id: "lst_first" }, { id: "lst_second" }] },
        });
        await pass("j-own", "j-own");
        // The number changes while a photo is made and kept, and changes back.
        await slabs("j-renumbered", { card: {} });
        const numbered = (certificationNumber: string) => (side: Side) =>
          append(side, draftOf("j-renumbered", "card"), "certification-number-set", { certificationNumber });
        await pass("j-renumbered", "j-renumbered", {}, whileStored(numbered("1")));
        await onward(60, "j-renumbered");
        for (const side of [inc, native]) await numbered(certified(numberOf("j-renumbered", "card")))(side);
        await pass("j-numbered-back", "j-renumbered");
        console.info("j: slabs that name a draft");
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      await ebay.close();
      await pictures.close();
      await closeMultiContextTestPools(pools);
    }
  },
  1_200_000,
);

const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-nobody=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | processed 0",
  "a-not-due=not due",
  "a-without-an-application=not due | other completed | asked 0 and for 0 pictures | no lane | card: waiting tried 0 due, draft of 0",
  "a-with-one=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1+2, draft of 2 | calls 1 of 1",
  "a-nothing-left=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | processed 0 | card: done with 1+2, draft of 2 | calls 1 of 1",
  "b-photos=ran 1 1 1 | interval completed | asked 1 and for 30 pictures | processed 9 | in-order: done with 1+2+3, draft of 3 | 4 cards: done with 1, draft of 1 | same-picture: done with 1+2+3, draft of 2 | none and elsewhere: failed no-photos, draft of 0 | answers: done with 8+9+11+12 without 1 gone+2 gone+3 gone+4 too-large+5 unreadable+6 unreadable+7 unreadable+10 unreadable, draft of 4 | calls 1 of 1",
  "b-again=ran 1 1 0 | interval completed | asked 1 and for 14 pictures | processed 9 | in-order: done with 1+2+3, draft of 3 | 4 cards: done with 1, draft of 1 | same-picture: done with 1+2+3, draft of 2 | none and elsewhere: failed no-photos, draft of 0 | answers: done with 8+9+11+12 without 1 gone+2 gone+3 gone+4 too-large+5 unreadable+6 unreadable+7 unreadable+10 unreadable, draft of 4 | calls 1 of 1+1 of 1",
  "b-drafts=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 6 | usual: done with 1+2, draft of 2 | not-listed: failed not-listed, draft of 0 | published and withdrawn: failed closed, draft of 0 | missing and of-another: waiting tried 1 due in 60 s, no draft | calls 1 of 1",
  "b-closed-only=ran 1 1 0 | interval completed | asked 0 and for 0 pictures | processed 2 | published: failed closed, draft of 0 | missing: waiting tried 1 due in 60 s, no draft",
  "b-many=ran 1 1 1 | interval completed | asked 1 and for 25 pictures | processed 25 | 25 cards: done with 1, draft of 1 | card-25 and card-26: waiting tried 0 due, draft of 0 | calls 1 of 1",
  "b-many-rest=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 2 | 27 cards: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "c-count=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1+2 left out 2, draft of 2 | calls 1 of 1",
  "c-bytes=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | processed 1 | card: done with 1+2 left out 2, draft of 2 | calls 1 of 1",
  "c-upload=ran 1 1 1 | interval completed | asked 1 and for 4 pictures | processed 1 | card: done with 1+2+3+4, draft of 4 | calls 1 of 1",
  "d-busy-1=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | processed 1 | card: waiting with 1 tried 1 due in 60 s, draft of 1 | calls 1 of 1",
  "d-busy-2=ran 1 1 0 | interval completed | asked 1 and for 2 pictures | processed 1 | card: waiting with 1 tried 2 due in 300 s, draft of 1 | calls 1 of 1+1 of 1",
  "d-busy-3=ran 1 1 0 | interval completed | asked 1 and for 2 pictures | processed 1 | card: waiting with 1 tried 3 due in 1200 s, draft of 1 | calls 1 of 1+1 of 1+1 of 1",
  "d-busy-4=ran 1 1 0 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1 without 2 unavailable+3 unavailable, draft of 1 | reads 4",
  "d-hung-up-1=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: waiting with 2 tried 1 due in 60 s, draft of 1 | calls 1 of 1",
  "d-hung-up-2=ran 1 1 0 | interval completed | asked 1 and for 1 pictures | processed 1 | card: waiting with 2 tried 2 due in 300 s, draft of 1 | calls 1 of 1+1 of 1",
  "d-down-1=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 2 | card: waiting tried 1 due in 60 s, draft of 0 | missing: waiting tried 1 due in 60 s, no draft | calls 1 of 1",
  "d-down-2=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 2 | card: waiting tried 2 due in 300 s, draft of 0 | missing: waiting tried 2 due in 300 s, no draft | calls 1 of 1+1 of 1",
  "d-down-3=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 2 | card: waiting tried 3 due in 1200 s, draft of 0 | missing: waiting tried 3 due in 1200 s, no draft | calls 1 of 1+1 of 1+1 of 1",
  "d-down-4=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 2 | card: failed incomplete, draft of 0 | missing: failed no-draft, no draft | reads 4",
  "d-lapsed=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: waiting tried 1 due in 60 s, draft of 0 | calls 1 of 1",
  "d-limited=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: waiting tried 1 due in 60 s, draft of 0 | calls 1 of 1",
  "d-refused=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: failed unreadable, draft of 0 | calls 1 of 1",
  "d-unreadable=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: failed unreadable, draft of 0 | calls 1 of 1",
  "d-errors=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: failed unreadable, draft of 0 | calls 1 of 1",
  "d-garbled=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: waiting tried 1 due in 60 s, draft of 0 | calls 1 of 1",
  "d-elsewhere=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: waiting tried 1 due in 60 s, draft of 0 | calls 1 of 1",
  "d-unkept=ran 1 1 0 | interval completed | asked 1 and for 2 pictures | processed 2 | card and other: waiting tried 1 due in 60 s, draft of 0 | calls 1 of 1",
  "d-kept=ran 1 1 1 | interval completed | asked 1 and for 4 pictures | processed 2 | card and other: done with 1+2, draft of 2 | calls 1 of 1+1 of 1",
  "d-worn-out=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 2 | card: failed incomplete, draft of 0 | missing: failed incomplete, no draft | calls 1 of 1",
  "d-spoiled=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | processed 1 | card: waiting with damaged notes tried 1 due in 60 s, draft of 0 | calls 1 of 1",
  "d-no-census=ran 1 1 0 | interval completed | asked 0 and for 0 pictures | processed 1 | card: failed access, draft of 0",
  "d-damaged=ran 1 1 0 | interval completed | asked 0 and for 0 pictures | processed 1 | card: failed access, draft of 0",
  "d-one-left=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1+2, draft of 2 | reads 80",
  "d-seller-daily=ran 1 1 0 | interval completed | asked 0 and for 0 pictures | processed 1 | card: failed seller-daily, draft of 0 | reads 80",
  "d-app-daily=ran 1 1 0 | interval completed | asked 0 and for 0 pictures | processed 1 | card: failed app-daily, draft of 0",
  "d-paused=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | processed 0 | card: waiting tried 0 due, draft of 0",
  "d-production=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | processed 0 | card: waiting tried 0 due, draft of 0",
  "e-withdrawn=ran 1 1 0 | interval completed | asked 1 and for 1 pictures | processed 1 | card: failed closed, draft of 0 | calls 1 of 1",
  "e-same-photo=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1+2, draft of 2 | calls 1 of 1",
  "e-other-photo=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1+2, draft of 3 | calls 1 of 1",
  "e-taken-out=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | processed 0 | card: done with 1+2, draft of 2 | calls 1 of 1",
  "e-asked-again=ran 1 1 1 | interval completed | asked 1 and for 1 pictures | processed 1 | card: done with 2+1, draft of 3 | calls 1 of 1+1 of 1",
  "f-off=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | processed 0 | card: waiting tried 0 due, draft of 0",
  "f-rows=rows 75",
  "f-forgotten=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | processed 0",
  "f-rows-left=rows 72",
  "f-on=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1+2, draft of 2 | calls 1 of 1",
  "g-goes-on=ran 1 1 1 | ran 1 1 1 | interval completed | asked 1 and for 14 pictures | slow: done with 1+2+3+4+5+6+7+8+9+10+11+12, draft of 12 | quick: done with 1+2, draft of 2 | calls 1 of 1",
  "g-stopped=ran 1 1 1 | interval completed | asked 1 and for 9 pictures | slow: waiting with 1+2+3+4+5+6+7+8 tried 1 due in 180 s held, draft of 8 | quick: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "g-held=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | slow: waiting with 1+2+3+4+5+6+7+8 tried 1 due later held, draft of 8 | quick: waiting tried 1 due later held, draft of 0 | calls 1 of 1",
  "g-taken-up=ran 1 1 1 | interval completed | asked 1 and for 6 pictures | slow: done with 1+2+3+4+5+6+7+8+9+10+11+12, draft of 12 | quick: done with 1+2, draft of 2 | calls 1 of 1+1 of 1",
  "h-claiming=died | interval unfinished | asked 0 and for 0 pictures | card and other: waiting tried 0 due, draft of 0",
  "h-claiming-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1",
  "h-asked=died | interval unfinished | asked 1 and for 0 pictures | card and other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-asked-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-kept=died | interval unfinished | asked 1 and for 1 pictures | card and other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-kept-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-recording=died | interval unfinished | asked 1 and for 1 pictures | card and other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-recording-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-recorded=died | interval unfinished | asked 1 and for 1 pictures | card: waiting tried 1 due in 180 s held, draft of 1 | other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-recorded-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-ending=died | interval unfinished | asked 1 and for 1 pictures | card: waiting tried 1 due in 180 s held, draft of 0 | other: waiting with 1 tried 1 due in 180 s held, draft of 1 | calls 1 of 1",
  "h-ending-mended=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-stolen=lease lost | interval unfinished | asked 1 and for 0 pictures | card and other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-stolen-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-stolen-later=lease lost | interval unfinished | asked 1 and for 1 pictures | card and other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-stolen-later-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-cut=drain unconfirmed | interval unfinished | asked 1 and for 0 pictures | card and other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-cut-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-cut-later=drain unconfirmed | interval unfinished | asked 1 and for 1 pictures | card: waiting tried 1 due in 180 s held, draft of 1 | other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-cut-later-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-cut-off=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1",
  "h-cut-off-mended=ran 0 0 0 | interval completed | asked 0 and for 0 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1",
  "h-taken=ran 1 1 0 | interval completed | asked 1 and for 0 pictures | card and other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-taken-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "h-taken-later=ran 1 1 1 | interval completed | asked 1 and for 1 pictures | card: waiting tried 1 due in 180 s held, draft of 1 | other: waiting tried 1 due in 180 s held, draft of 0 | calls 1 of 1",
  "h-taken-later-mended=ran 1 1 1 | interval completed | asked 1 and for 3 pictures | card: done with 1+2, draft of 2 | other: done with 1, draft of 1 | calls 1 of 1+1 of 1",
  "i-handed-over-native=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | card: waiting with 1 tried 1 due in 60 s, draft of 1 | calls 1 of 1",
  "i-handed-over-incumbent=processed 1 | asked 1 and for 1 pictures | card: done with 1+2, draft of 2 | calls 1 of 1+1 of 1",
  "i-handed-back-incumbent=processed 1 | asked 1 and for 2 pictures | card: waiting with 1 tried 1 due in 60 s, draft of 1 | calls 1 of 1",
  "i-handed-back-native=ran 1 1 1 | interval completed | asked 1 and for 1 pictures | card: done with 1+2, draft of 2 | calls 1 of 1+1 of 1",
  "i-at-once=ran 1 1 1 | processed 1",
  "i-one=card: done with 1+2, draft of 2 | calls 1 of 1",
  "i-two=card: done with 1+2, draft of 2 | calls 1 of 1",
  "j-found=ran 1 1 1 | interval completed | asked 1 and for 18 pictures | processed 23 | 8 cards: done with 1+2, draft of 2 | 14 cards: waiting tried 1 due in 60 s, draft of 0 | closed: failed closed, draft of 0 | calls 1 of 1",
  "j-found-later=ran 1 1 1 | interval completed | asked 1 and for 4 pictures | processed 14 | 9 cards: done with 1+2, draft of 2 | 13 cards: waiting tried 2 due in 300 s, draft of 0 | closed: failed closed, draft of 0 | calls 1 of 1+1 of 1",
  "j-none=ran 1 1 0 | interval completed | asked 0 and for 0 pictures | processed 1 | card: waiting tried 1 due in 60 s, draft of 0",
  "j-no-list=ran 1 1 0 | interval completed | asked 0 and for 0 pictures | processed 1 | card: waiting tried 1 due in 60 s, draft of 0",
  "j-own=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 2 | one: done with 1+2, draft of 2 | two: waiting tried 1 due in 60 s, no draft | calls 1 of 1",
  "j-renumbered=ran 1 1 0 | interval completed | asked 1 and for 1 pictures | processed 1 | card: waiting tried 1 due in 60 s, draft of 0 | calls 1 of 1",
  "j-numbered-back=ran 1 1 1 | interval completed | asked 1 and for 2 pictures | processed 1 | card: done with 1+2, draft of 2 | calls 1 of 1+1 of 1",
];

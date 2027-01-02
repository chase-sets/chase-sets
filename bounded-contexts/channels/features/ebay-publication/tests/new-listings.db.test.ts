import { describe, expect, it, vi } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createEbayListingMatches } from "../../ebay-connection/api/listing-matches";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import type { SetupProblem } from "../../ebay-connection/domain/setup-problems";
import type { SellerSetupResult } from "../../ebay-connection/domain/setup-reconciliation";
import { ebayPublicationScope } from "../../ebay-connection/read-model/listing-matches";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK } from "../../listing-composition/domain/allocation";
import { deriveChannelListingId } from "../../listing-composition/domain/canonical";
import { createEbayNewListings } from "../api/new-listings";
import type { OwnPhoto } from "../domain/new-listing";
import { claimNewListings } from "../read-model/new-listings";

const f = fixture("new_listings");
const paymentGone = { item: "payment", key: "payment-1", reason: "missing" } as const;
const { form, condition, gradingCompany, grade } = catalogSeedIds.dimensions;
const options = JSON.stringify([
  { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
  { dimensionId: condition.dimensionId, optionId: condition.optionIds.nearMint },
]);
const slabOptions = JSON.stringify([
  { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
  { dimensionId: gradingCompany.dimensionId, optionId: gradingCompany.optionIds.psa },
  { dimensionId: grade.dimensionId, optionId: grade.optionIds.mint9 },
]);
const photo = (listingId: string) => `https://photos.example/${listingId}.webp`;
const own = (listingId: string): OwnPhoto => ({ url: photo(listingId), side: null });

const unlimited = {
  cooldownSeconds: 0,
  sellerChecksPerDay: 10000,
  appCallsPerDay: 1000000,
  callsPerCheck: 33,
  windowSeconds: 86400,
};

type Step = "item" | "offers" | "draft" | "publish";
type Offer = { offerId: string; sku: string; listingId: string | null };

/** eBay's side: the items, offers and listings it holds, and what it does wrong next. */
function fakeEbay() {
  const items = new Map<string, Record<string, unknown>>();
  const offers: Offer[] = [];
  const failures = new Map<Step, "unreachable" | "lost-answer" | string>();
  const published: string[] = [];
  /** SKUs whose offers were asked for. */
  const looked: (string | null)[] = [];
  /** What happens here while eBay stores a draft, and how eBay still shows an offer it already published. */
  const meanwhile: { drafting: (() => Promise<unknown>) | null; shows: "listing" | "draft" | "nothing" } = {
    drafting: null,
    shows: "listing",
  };
  const answer = (step: Step, success: () => Response) => {
    const failure = failures.get(step);
    if (failure === "unreachable") throw new TypeError("synthetic network failure");
    if (failure === "lost-answer") {
      success();
      throw new TypeError("synthetic lost answer");
    }
    return failure ? Response.json({ errors: [{ errorId: 25002, longMessage: failure }] }, { status: 400 }) : success();
  };
  const transport = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace("/sell/inventory/v1/", "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const [resource, id, action] = path.split("/");
    if (resource === "inventory_item") {
      await meanwhile.drafting?.();
      return answer("item", () => {
        items.set(id!, body);
        return new Response(null, { status: 204 });
      });
    }
    if (path === "offer" && init?.method === "GET")
      return answer("offers", () => {
        const sku = url.searchParams.get("sku");
        looked.push(sku);
        const found = meanwhile.shows === "nothing" ? [] : offers.filter((offer) => offer.sku === sku);
        return found.length
          ? Response.json({
              total: found.length,
              offers: found.map(({ listingId, ...offer }) => ({
                ...offer,
                marketplaceId: "EBAY_US",
                format: "FIXED_PRICE",
                ...(listingId && meanwhile.shows === "listing"
                  ? { status: "PUBLISHED", listing: { listingId } }
                  : { status: "UNPUBLISHED" }),
              })),
            })
          : Response.json({ errors: [{ errorId: 25713 }] }, { status: 404 });
      });
    if (path === "offer")
      return answer("draft", () => {
        const offerId = String(900 + offers.length);
        offers.push({ offerId, sku: body.sku, listingId: null });
        return Response.json({ offerId }, { status: 201 });
      });
    const offer = offers.find(({ offerId }) => offerId === id);
    if (resource !== "offer" || !offer) throw new Error(`Unexpected eBay call: ${path}`);
    if (!action) return answer("draft", () => new Response(null, { status: 204 }));
    return answer("publish", () => {
      offer.listingId = `listing-${offer.offerId}`;
      published.push(offer.sku);
      return Response.json({ listingId: offer.listingId });
    });
  }) as typeof fetch;
  return { items, offers, failures, published, looked, meanwhile, transport };
}

/** A PSA 9 slab as eBay's Listing API reports it, listed there without Chase Sets. */
function listedElsewhere(certificate: string, changes: { product?: string; quantity?: number } = {}) {
  const descriptor = (id: string, value: string | null, additionalInformation: string | null = null) => ({
    conditionDescriptor: { conditionDescriptorId: id },
    conditionDescriptorValues: value ? [{ conditionDescriptorValueId: value }] : null,
    additionalInformation,
  });
  return {
    listingId: "110001",
    listing: {
      __typename: "SingleSkuListing",
      listingId: "110001",
      marketplace: "EBAY_US",
      listingOnHoldPolicies: null,
      listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
      sellerProduct: {
        title: "Dragonite Fossil PSA 9",
        itemCondition: {
          conditionDescriptors: [
            descriptor("27501", "275010"),
            descriptor("27502", "275022"),
            descriptor("27503", null, certificate),
          ],
        },
      },
      items: [
        {
          sku: null,
          itemSellerProduct: changes.product
            ? { productIdentifiers: { ebayProduct: { productId: changes.product } } }
            : null,
          itemTerms: {
            availability: { quantityAvailable: changes.quantity ?? 1 },
            pricingTerms: { fixedPrice: { original: { value: "150.00", currency: "USD" } } },
          },
        },
      ],
    },
  };
}

/** The same slab listed through eBay's Inventory API by another tool. */
function otherTool(listing: { listingStatus: string; listingOnHold?: boolean }, availableQuantity = 1) {
  const sku = "other-tool-1";
  return {
    item: {
      sku,
      condition: "LIKE_NEW",
      conditionDescriptors: [
        { name: "27501", values: ["275010"] },
        { name: "27502", values: ["275022"] },
        { name: "27503", additionalInfo: "12345678" },
      ],
      product: { title: "Dragonite from another tool" },
    },
    offer: {
      sku,
      offerId: "700",
      status: "PUBLISHED",
      format: "FIXED_PRICE",
      marketplaceId: "EBAY_US",
      merchantLocationKey: "elsewhere",
      availableQuantity,
      pricingSummary: { price: { currency: "USD", value: "150.00" } },
      listing: { listingId: "110002", ...listing },
    },
  };
}

/** A seller whose eBay is connected and set up, with cards for sale here. */
async function shop(cards: readonly string[], censusLimits = unlimited) {
  const db = f.db();
  await db.query(`TRUNCATE channels_inventory_item_facts,channels_listing_publication_facts,
    channels_catalog_item_category_facts,channels_connection_facts,channels_connection_publication_settings,
    channels_ebay_listing_checks,channels_ebay_setup_cycles,channels_ebay_setup_lifecycle`);
  const r = f.runtime();
  const { authorizationUrl } = await r.service.start(owner, true);
  const state = new URL(authorizationUrl).searchParams.get("state")!;
  const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
  const target = { accountId: owner, connectionId };
  const setup = createEbaySellerSetupRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    read: setupRead,
    censusLimits,
    storageLocationAuthority: {
      resolve: async ({ accountId, storageLocationId }) => ({
        accountId,
        storageLocationId,
        revision: 1,
        status: "active",
      }),
    },
  });
  await setup.select(target, choice(0), context());
  await db.query(
    `INSERT INTO channels_connection_facts
     (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
     VALUES ($1,$2,'ebay','sandbox','active',now(),1)`,
    [connectionId, owner],
  );
  await db.query(
    `INSERT INTO channels_catalog_item_category_facts
     (catalog_item_id,category_id,assigned,updated_at,catalog_item_stream_version) VALUES ('printing',$1,true,now(),1)`,
    [catalogSeedIds.categories.singles],
  );
  for (const card of cards) {
    await db.query(
      `INSERT INTO channels_inventory_item_facts
       (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
       VALUES ($1,$2,'printing','storage-1',2,now(),1)`,
      [`itm_${card}`, owner],
    );
    await db.query(
      `INSERT INTO channels_listing_publication_facts
       (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
        selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
       VALUES ($1,$2,$3,'printing','20.00','USD',2,$4,'near-mint','active',$5,now(),1)`,
      [`lst_${card}`, owner, `itm_${card}`, options, `${card} 1/99`],
    );
  }
  const ebay = fakeEbay();
  const photos = new Map(cards.map((card) => [`lst_${card}`, [own(`lst_${card}`)]]));
  const hold = { held: false };
  const service = createEbayNewListings({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    readHold: async () => ({ held: hold.held, sources: [] }) as never,
    resolveBuffer: async () => CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK,
    readPhotos: async () => photos,
    transport: ebay.transport,
  });
  /** What the seller has on eBay that Chase Sets did not make, by the API that reports it. */
  const outside: { listings: ReturnType<typeof listedElsewhere>[]; offers: ReturnType<typeof otherTool>[] } = {
    listings: [],
    offers: [],
  };
  /** What eBay answers when a listing check reads the seller's inventory. */
  const found: { read: (url: string) => Promise<unknown> } = {
    read: async (url) => {
      const { offers } = outside;
      if (!offers.length) return { total: 0 };
      return url.includes("/inventory_item")
        ? { total: offers.length, inventoryItems: offers.map(({ item }) => item) }
        : { total: offers.length, offers: offers.map(({ offer }) => offer) };
    },
  };
  const matches = createEbayListingMatches({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    censusLimits: unlimited,
    read: (url) => found.read(url),
    post: async () => ({
      status: 200,
      body: {
        data: {
          sellerListingSearch: {
            activeListings: {
              __typename: "SellerListings",
              ...(outside.listings.length
                ? {
                    listings: outside.listings,
                    pagination: { nextCursor: null, totalElements: outside.listings.length },
                  }
                : { listings: null, pagination: null }),
            },
          },
        },
      },
    }),
  });
  const settings = () =>
    db.query(
      `INSERT INTO channels_connection_publication_settings
       (connection_id,title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,updated_at,last_stream_version)
       VALUES ($1,'','','','null','[]',now(),1)`,
      [connectionId],
    );
  /** What the daily check of the seller's eBay setup last recorded. */
  const setupCheck = async (result: SellerSetupResult, problems?: readonly SetupProblem[]) => {
    const fact = {
      schemaVersion: "ChannelSellerSetupEligibility/v1",
      connectionId,
      setupGeneration: 1,
      scheduleGeneration: 1,
      result,
      eligible: result === "current",
      observedAt: "2026-12-01T00:00:00.000Z",
      problems,
    };
    await db.query("INSERT INTO channels_ebay_setup_lifecycle (connection_id) VALUES ($1) ON CONFLICT DO NOTHING", [
      connectionId,
    ]);
    await db.query(
      `INSERT INTO channels_ebay_setup_cycles
       (connection_id,setup_generation,account_id,selected_at,policy_revision,eligibility)
       VALUES ($1,1,$2,now(),'fallback',$3::jsonb)
       ON CONFLICT (connection_id,setup_generation) DO UPDATE SET eligibility=EXCLUDED.eligibility`,
      [connectionId, owner, JSON.stringify(fact)],
    );
  };
  const startCheck = () => matches.listingMatches(target, { context: context(), value: { intent: "scan" } });
  const check = async () => {
    await startCheck();
    expect(await matches.processListingCheck()).toBe(1);
  };
  /** The seller says none of the listings Chase Sets could not recognize are cards kept here. */
  const dismissUnknown = async () => {
    const seen = await matches.listingMatches(target);
    await matches.listingMatches(target, {
      context: context(),
      value: { intent: "review", proof: Reflect.get(seen, "proof"), choices: [], confirmUnknown: true },
    });
    expect(await matches.processListingCheck()).toBe(1);
  };
  const addSlab = async (card: string, certificationNumber: string) => {
    await db.query(
      `INSERT INTO channels_inventory_item_facts
       (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
       VALUES ($1,$2,'printing','storage-1',1,now(),1)`,
      [`itm_${card}`, owner],
    );
    await db.query(
      `INSERT INTO channels_listing_publication_facts
       (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,selected_options,
        selected_option_key,listing_status,item_title,graded_card,updated_at,listing_stream_version)
       VALUES ($1,$2,$3,'printing','150.00','USD',1,$4,'psa-9','active',$5,$6,now(),1)`,
      [
        `lst_${card}`,
        owner,
        `itm_${card}`,
        slabOptions,
        `${card} 4/62`,
        JSON.stringify({
          gradingCompany: "PSA",
          grade: "9",
          certificationNumber,
          population: null,
          conditionDescriptors: [],
        }),
      ],
    );
    photos.set(`lst_${card}`, [own(`lst_${card}`)]);
  };
  return {
    db,
    ...r,
    target,
    ebay,
    photos,
    hold,
    settings,
    outside,
    matches,
    dismissUnknown,
    addSlab,
    setupCheck,
    startCheck,
    check,
    found,
    /** Saves the seller's eBay setup again, over the one saved `previous` times before. */
    choose: (previous: number) => setup.select(target, choice(previous), context()),
    runCheck: () => matches.processListingCheck(),
    checks: async () =>
      (
        await db.query<{ state: string; intent: string | null; starts: number; lasts: number }>(
          `SELECT state,request->'action'->>'intent' AS intent,ceil(extract(epoch FROM due_at-now()))::integer AS starts,
             extract(epoch FROM deadline_at-due_at)::integer AS lasts
           FROM channels_ebay_listing_checks WHERE connection_id=$1`,
          [connectionId],
        )
      ).rows,
    /** How many checks still hold eBay calls they have not used. */
    reserved: async () =>
      (
        await db.query<{ count: number }>(
          `SELECT count(*)::integer AS count FROM channels_ebay_listing_census_reservations
           WHERE calls>used AND binding_id=(SELECT binding_id FROM channels_ebay_listing_checks WHERE connection_id=$1)`,
          [connectionId],
        )
      ).rows[0]!.count,
    view: () => service.newListings(target),
    list: (listings: unknown) => service.newListings(target, { context: context(), value: { listings } }),
    process: () => service.processNewListings(),
    due: () => db.query("UPDATE channels_ebay_new_listings SET due_at=now() WHERE due_at IS NOT NULL"),
    rows: async () =>
      (
        await db.query<{ listing_id: string; attempts: number; waits: number | null; publishing_at: Date | null }>(
          `SELECT listing_id,attempts,extract(epoch FROM due_at-now())::integer AS waits,publishing_at
           FROM channels_ebay_new_listings ORDER BY listing_id`,
        )
      ).rows,
    sales: async () =>
      (
        await db.query<{ external_listing_id: string; listing_id: string; counted_from: Date; sold_base: number }>(
          "SELECT external_listing_id,listing_id,counted_from,sold_base FROM channels_ebay_sale_links WHERE connection_id=$1 ORDER BY listing_id",
          [connectionId],
        )
      ).rows,
    link: (listingId: string) =>
      readCompleteStream(r.eventStore, {
        streamId: "channels.channel-listing-" + deriveChannelListingId(connectionId, listingId),
      }),
  };
}
type Shop = Awaited<ReturnType<typeof shop>>;
const ids = (group: { items: readonly { listingId: string }[] }) => group.items.map(({ listingId }) => listingId);

async function readyShop(cards: readonly string[], censusLimits = unlimited): Promise<Shop> {
  const s = await shop(cards, censusLimits);
  await s.settings();
  await s.check();
  return s;
}

describe("listing on eBay what it does not have yet", () => {
  it("asks for each missing step before it offers anything", async () => {
    const s = await shop(["alpha"]);
    expect(await s.view()).toMatchObject({ needs: "matches", ready: { count: 0 } });
    // The first check is the seller's to start.
    await s.choose(1);
    expect(await s.checks()).toEqual([]);
    await expect(s.list("ready")).rejects.toThrow("generation-conflict");
    await s.startCheck();
    expect(await s.view()).toMatchObject({ needs: "checking" });
    await s.check();
    expect(await s.view()).toMatchObject({ needs: "settings" });
    await s.settings();
    expect(await s.view()).toMatchObject({ needs: null, ready: { count: 1 } });
    await s.db.query(
      "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'inventoryPublication' WHERE current_connection_id=$1",
      [s.target.connectionId],
    );
    expect(await s.view()).toMatchObject({ needs: "access", ready: { count: 0 } });
    await expect(s.list("ready")).rejects.toThrow("read-only");
  });

  it("holds a damaged card back until the seller's photos show its front and its back", async () => {
    const s = await readyShop(["alpha", "beta"]);
    await s.db.query("UPDATE channels_listing_publication_facts SET selected_options=$1 WHERE listing_id='lst_alpha'", [
      JSON.stringify([
        { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
        { dimensionId: condition.dimensionId, optionId: condition.optionIds.damaged },
      ]),
    ]);
    const held = await s.view();
    expect(ids(held.ready)).toEqual(["lst_beta"]);
    expect(held.problems).toEqual([
      expect.objectContaining({ problem: "photos", items: [expect.objectContaining({ listingId: "lst_alpha" })] }),
    ]);
    await expect(s.list(["lst_alpha"])).rejects.toThrow("generation-conflict");
    const sides = (["front", "back"] as const).map((side) => ({ url: `https://photos.example/${side}.webp`, side }));
    s.photos.set("lst_alpha", sides);
    expect(ids((await s.list(["lst_alpha"])).waiting)).toEqual(["lst_alpha"]);
    expect(await s.process()).toBe(1);
    expect(s.ebay.items.get("itmalpha")).toMatchObject({ product: { imageUrls: sides.map(({ url }) => url) } });
  });

  it("lists what the seller asked for, then keeps it up to date and counts its sales", async () => {
    const s = await readyShop(["alpha", "beta", "gamma"]);
    s.photos.delete("lst_gamma");
    const before = await s.view();
    expect(before).toMatchObject({ withoutPhoto: 1, problems: [], waiting: { count: 0 } });
    expect(before.ready.items).toEqual([
      expect.objectContaining({ listingId: "lst_alpha", title: "alpha 1/99", priceMinor: 2000, quantity: 2 }),
      expect.objectContaining({ listingId: "lst_beta" }),
    ]);
    await expect(s.list(["lst_gamma"])).rejects.toThrow("generation-conflict");
    await expect(s.list([])).rejects.toThrow("invalid-selection");
    const asked = await s.list(["lst_alpha"]);
    expect([ids(asked.waiting), ids(asked.ready)]).toEqual([["lst_alpha"], ["lst_beta"]]);
    // Asking again changes nothing about a listing that is already waiting.
    await expect(s.list(["lst_alpha"])).resolves.toMatchObject({ waiting: { count: 1 } });
    expect(await s.process()).toBe(1);
    expect(s.ebay.published).toEqual(["itmalpha"]);
    expect(s.ebay.items.get("itmalpha")).toMatchObject({ product: { imageUrls: [photo("lst_alpha")] } });
    expect(await s.rows()).toEqual([]);
    const [link] = await s.link("lst_alpha");
    expect(link).toMatchObject({
      eventType: "channels.channel-listing.existing-managed",
      payload: expect.objectContaining({ externalListingId: "listing-900", externalOfferId: "900" }),
    });
    expect(await s.sales()).toEqual([
      expect.objectContaining({ external_listing_id: "listing-900", listing_id: "lst_alpha", sold_base: 0 }),
    ]);
    expect(await ebayPublicationScope(s.db, owner, s.target.connectionId, "lst_alpha")).toBe("current");
    const after = await s.view();
    expect([ids(after.ready), after.waiting.count, after.refused.count]).toEqual([["lst_beta"], 0, 0]);
    const skus = await s.db.query("SELECT skus FROM channels_ebay_listing_checks WHERE connection_id=$1", [
      s.target.connectionId,
    ]);
    expect(Object.values((skus.rows[0] as { skus: Record<string, string> }).skus)).toContain("itmalpha");
    await s.list("ready");
    expect(await s.process()).toBe(1);
    expect(s.ebay.published).toEqual(["itmalpha", "itmbeta"]);
    expect(await s.process()).toBe(0);
  });

  it("finds the listing eBay made when its answer was lost, instead of making a second", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    s.ebay.failures.set("publish", "lost-answer");
    expect(await s.process()).toBe(1);
    const [waiting] = await s.rows();
    expect(waiting).toMatchObject({ attempts: 1, publishing_at: expect.any(Date) });
    expect(waiting!.waits).toBeGreaterThan(30);
    expect(await s.view()).toMatchObject({ waiting: { count: 1 }, refused: { count: 0 } });
    expect(await s.process()).toBe(0);
    s.ebay.failures.clear();
    await s.due();
    expect(await s.process()).toBe(1);
    expect(s.ebay.published).toEqual(["itmalpha"]);
    // Sales count from the first try, which is the one that worked.
    expect(await s.sales()).toEqual([
      expect.objectContaining({ external_listing_id: "listing-900", counted_from: waiting!.publishing_at }),
    ]);
    expect(await s.rows()).toEqual([]);
  });

  it("keeps looking for a listing whose answer was lost while eBay does not show it yet", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    s.ebay.failures.set("publish", "lost-answer");
    await s.process();
    s.ebay.failures.set("publish", "This offer is already published.");
    const lookAgain = async (shows: typeof s.ebay.meanwhile.shows) => {
      s.ebay.meanwhile.shows = shows;
      await s.due();
      await s.process();
      expect((await s.rows())[0]).toMatchObject({ waits: expect.any(Number), publishing_at: expect.any(Date) });
      expect(s.ebay.offers).toHaveLength(1);
    };
    await lookAgain("nothing");
    await lookAgain("draft");
    // The card selling here does not end what may be up on eBay.
    await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0");
    await lookAgain("draft");
    s.ebay.meanwhile.shows = "listing";
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
    expect(s.ebay.offers).toHaveLength(1);
    expect(await s.sales()).toEqual([expect.objectContaining({ external_listing_id: "listing-900" })]);
    expect(await s.rows()).toEqual([]);
  });

  it("shows why eBay refused, and tries again when the seller asks", async () => {
    const s = await readyShop(["alpha"]);
    s.ebay.failures.set("item", "Add a set name.");
    await s.list("ready");
    await s.process();
    expect(await s.view()).toMatchObject({
      ready: { count: 0 },
      waiting: { count: 0 },
      refused: {
        count: 1,
        items: [expect.objectContaining({ listingId: "lst_alpha", reason: "refused", message: "Add a set name." })],
      },
    });
    expect(await s.process()).toBe(0);
    s.ebay.failures.clear();
    await s.list("refused");
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
    expect(await s.view()).toMatchObject({ refused: { count: 0 }, waiting: { count: 0 } });
  });

  it("waits through an outage and tells the seller only when eBay stays silent", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    s.ebay.failures.set("offers", "unreachable");
    for (let attempt = 1; attempt < 12; attempt++) {
      expect(await s.process()).toBe(1);
      const [row] = await s.rows();
      expect(row!.attempts).toBe(attempt);
      expect(row!.waits).toBeLessThanOrEqual(1800);
      await s.due();
    }
    await s.process();
    expect(await s.view()).toMatchObject({ refused: { items: [expect.objectContaining({ reason: "unanswered" })] } });
  });

  it("does not touch a card that is already on eBay another way", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    s.ebay.offers.push({ offerId: "900", sku: "itmalpha", listingId: "made-elsewhere" });
    await s.process();
    expect(s.ebay.published).toEqual([]);
    expect(s.ebay.items.size).toBe(0);
    expect(await s.view()).toMatchObject({
      refused: { items: [expect.objectContaining({ reason: "already-listed" })] },
    });
    expect(await s.sales()).toEqual([]);
  });

  it("does not list a card that sold here meanwhile", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0");
    await s.process();
    expect(s.ebay.published).toEqual([]);
    expect(await s.rows()).toEqual([]);
  });

  it("publishes only what is still true once eBay has the draft", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    const stock = (quantity: number) => async () => {
      s.ebay.meanwhile.drafting = null;
      await s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=$1", [quantity]);
    };
    s.ebay.meanwhile.drafting = stock(1);
    await s.process();
    expect(s.ebay.published).toEqual([]);
    expect((await s.rows())[0]).toMatchObject({ attempts: 1, publishing_at: null });
    // A listing check that starts meanwhile may find this card on eBay already.
    s.ebay.meanwhile.drafting = async () => {
      s.ebay.meanwhile.drafting = null;
      await s.startCheck();
    };
    await s.process();
    expect(s.ebay.published).toEqual([]);
    await s.check();
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
    expect(s.ebay.items.get("itmalpha")).toMatchObject({
      availability: { shipToLocationAvailability: { quantity: 1 } },
    });
  });

  it("publishes nothing when the last copy sells while eBay stores the draft", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    s.ebay.meanwhile.drafting = () => s.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0");
    await s.process();
    await s.process();
    expect(s.ebay.published).toEqual([]);
    expect(await s.rows()).toEqual([]);
  });

  it("sends nothing while updates are held or a check runs, without using up a try", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    s.hold.held = true;
    expect(await s.process()).toBe(1);
    expect((await s.rows())[0]).toMatchObject({ attempts: 0 });
    s.hold.held = false;
    await s.startCheck();
    await s.due();
    expect(await s.process()).toBe(1);
    expect((await s.rows())[0]).toMatchObject({ attempts: 0 });
    expect(s.ebay.items.size).toBe(0);
    await s.check();
    await s.due();
    expect(await s.process()).toBe(1);
    expect(s.ebay.published).toEqual(["itmalpha"]);
  });

  it("sends nothing new while a chosen policy is gone, keeps what was asked for and what is on eBay", async () => {
    const s = await readyShop(["alpha", "beta"]);
    await s.list(["lst_alpha"]);
    await s.process();
    await s.list(["lst_beta"]);
    await s.setupCheck("attention-required", [paymentGone]);
    await expect(s.list("ready")).rejects.toThrow("generation-conflict");
    expect(await s.process()).toBe(1);
    expect(s.ebay.published).toEqual(["itmalpha"]);
    expect([...s.ebay.items.keys()]).toEqual(["itmalpha"]);
    // The seller asked for it, so it waits without using up a try.
    expect(await s.view()).toMatchObject({ needs: "setup", ready: { count: 0 }, waiting: { count: 1 } });
    expect(await s.rows()).toMatchObject([{ listing_id: "lst_beta", attempts: 0, waits: 600 }]);
    // Price, stock and end updates ask only this.
    expect(await ebayPublicationScope(s.db, owner, s.target.connectionId, "lst_alpha")).toBe("current");
    // An outage does not repair the policy.
    await s.setupCheck("unknown", [paymentGone]);
    expect(await s.view()).toMatchObject({ needs: "setup" });
    await s.setupCheck("current");
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha", "itmbeta"]);
    expect(await s.rows()).toEqual([]);
  });

  it("gives up looking for a lost answer but not on the listing while the setup is broken", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    await s.setupCheck("attention-required", [paymentGone]);
    // eBay was asked to publish it once and never showed it.
    await s.db.query("UPDATE channels_ebay_new_listings SET publishing_at=now(),attempts=11");
    expect(await s.process()).toBe(1);
    expect(await s.rows()).toMatchObject([{ listing_id: "lst_alpha", attempts: 0, waits: 600 }]);
    // eBay said there is none, so it is not asked again until the setup works.
    expect(s.ebay.looked).toEqual(["itmalpha"]);
    await s.due();
    expect(await s.process()).toBe(1);
    expect(await s.rows()).toMatchObject([{ attempts: 0, waits: 600, publishing_at: null }]);
    expect(s.ebay.looked).toEqual(["itmalpha"]);
    // The tries used before the wait do not count, so one more failure does not end the request.
    await s.setupCheck("current");
    s.ebay.failures.set("offers", "unreachable");
    await s.due();
    await s.process();
    expect(await s.view()).toMatchObject({ waiting: { count: 1 }, refused: { count: 0 } });
    s.ebay.failures.clear();
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
  });

  it("checks eBay again and lists what was asked for once the seller chooses a new setup", async () => {
    const s = await readyShop(["alpha", "beta"]);
    await s.list(["lst_alpha"]);
    await s.process();
    await s.list(["lst_beta"]);
    await s.setupCheck("attention-required", [paymentGone]);
    await s.process();
    await s.choose(1);
    const waiting = { ready: { count: 0 }, waiting: { count: 1, items: [{ listingId: "lst_beta" }] } };
    expect(await s.view()).toMatchObject({ needs: "checking", ...waiting });
    expect(await s.checks()).toMatchObject([{ state: "checking", intent: "scan" }]);
    // A repeat of the same save changes nothing, and a later one replaces the check.
    await expect(s.choose(1)).rejects.toMatchObject({ code: "generation-conflict" });
    await s.choose(2);
    expect(await s.checks()).toMatchObject([{ state: "checking", intent: "scan" }]);
    // The replaced check gave back the calls it held.
    expect(await s.reserved()).toBe(1);
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
    s.found.read = async (url) =>
      url.includes("inventory_item")
        ? { total: 1, inventoryItems: [{ sku: "itmalpha", product: { title: "alpha" } }] }
        : {
            total: 1,
            offers: [
              {
                sku: "itmalpha",
                offerId: "900",
                listing: { listingId: "listing-900", listingStatus: "ACTIVE" },
                status: "PUBLISHED",
                availableQuantity: 2,
                pricingSummary: { price: { currency: "USD", value: "20.00" } },
                format: "FIXED_PRICE",
                marketplaceId: "EBAY_US",
                merchantLocationKey: "warehouse-1",
              },
            ],
          };
    expect([await s.runCheck(), await s.runCheck()]).toEqual([1, 0]);
    expect(await s.view()).toMatchObject({ needs: null, waiting: { count: 1 } });
    expect(await ebayPublicationScope(s.db, owner, s.target.connectionId, "lst_alpha")).toBe("current");
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha", "itmbeta"]);
    expect(await s.rows()).toEqual([]);
  });

  it("keeps the cards waiting and asks the seller when the new check finds a listing nobody knows", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    await s.choose(1);
    s.found.read = async (url) =>
      url.includes("inventory_item")
        ? { total: 1, inventoryItems: [{ sku: "unknown", product: { title: "Mystery" } }] }
        : {
            total: 1,
            offers: [
              {
                sku: "unknown",
                offerId: "77",
                listing: { listingId: "777", listingStatus: "ACTIVE" },
                status: "PUBLISHED",
                availableQuantity: 1,
                pricingSummary: { price: { currency: "USD", value: "15.00" } },
                format: "FIXED_PRICE",
                marketplaceId: "EBAY_US",
                merchantLocationKey: "warehouse-1",
              },
            ],
          };
    expect(await s.runCheck()).toBe(1);
    expect(await s.view()).toMatchObject({ needs: "review", waiting: { count: 1 } });
    await s.process();
    expect(s.ebay.published).toEqual([]);
  });

  it("starts the new check a little later when eBay was read moments ago", async () => {
    const s = await readyShop(["alpha"], { ...unlimited, cooldownSeconds: 120 });
    await s.choose(1);
    const [check] = await s.checks();
    expect(check).toMatchObject({ state: "checking", lasts: 900 });
    expect(check!.starts).toBeGreaterThan(60);
    expect(check!.starts).toBeLessThanOrEqual(120);
    expect(await s.runCheck()).toBe(0);
  });

  it("saves the setup and leaves the check to the seller when only the kept ones are left today", async () => {
    const s = await readyShop(["alpha"], { ...unlimited, sellerChecksPerDay: 3 });
    await s.list("ready");
    await expect(s.choose(1)).resolves.toMatchObject({ selection: { setupGeneration: 2 } });
    expect(await s.checks()).toMatchObject([{ state: "complete" }]);
    expect(await s.view()).toMatchObject({ needs: "matches", waiting: { count: 1 } });
  });

  it("does not replace a check that is moving listings on eBay", async () => {
    const s = await readyShop(["alpha"]);
    await s.db.query(
      `UPDATE channels_ebay_listing_checks SET state='checking',request='{"action":{"intent":"adopt"}}',
         lease_id=gen_random_uuid(),due_at=now()+interval '1 minute'`,
    );
    await s.choose(1);
    expect(await s.checks()).toMatchObject([{ state: "checking", intent: "adopt" }]);
    // Nor between two requests of the move, when no worker holds it.
    await s.db.query(
      `UPDATE channels_ebay_listing_checks SET request=request||'{"moving":true}',lease_id=NULL,due_at=now()`,
    );
    await s.choose(2);
    expect(await s.checks()).toMatchObject([{ state: "checking", intent: "adopt" }]);
  });

  it("replaces an answer the seller gave for the setup they changed with a new check", async () => {
    const s = await readyShop(["alpha"]);
    await s.db.query(
      `UPDATE channels_ebay_listing_checks SET state='checking',request='{"action":{"intent":"manage"}}'`,
    );
    await s.choose(1);
    expect(await s.checks()).toMatchObject([{ state: "checking", intent: "scan" }]);
  });

  it("lists as usual while eBay never answered the setup check", async () => {
    const s = await readyShop(["alpha"]);
    await s.setupCheck("unknown");
    await s.list("ready");
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
  });

  it("stops only the listings of a location eBay no longer uses, and says so", async () => {
    const s = await readyShop(["alpha"]);
    await s.setupCheck("attention-required", [{ item: "location", key: "warehouse-1", reason: "unusable" }]);
    expect(await s.view()).toMatchObject({ needs: null, ready: { count: 0 }, problems: [{ problem: "setup" }] });
    await s.setupCheck("attention-required", [{ item: "location", key: "warehouse-2", reason: "missing" }]);
    expect(await s.view()).toMatchObject({ needs: null, ready: { count: 1 }, problems: [] });
    // One already asked for waits for its location, and is named with it.
    await s.list("ready");
    await s.setupCheck("attention-required", [{ item: "location", key: "warehouse-1", reason: "missing" }]);
    await s.process();
    expect(await s.view()).toMatchObject({
      needs: null,
      ready: { count: 0 },
      waiting: { count: 0 },
      problems: [{ problem: "setup", count: 1 }],
    });
    expect(s.ebay.published).toEqual([]);
    await s.setupCheck("current");
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
  });

  it("still finds a listing that may be live when a policy goes meanwhile", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    s.ebay.failures.set("publish", "lost-answer");
    await s.process();
    await s.setupCheck("attention-required", [paymentGone]);
    await s.due();
    expect(await s.process()).toBe(1);
    expect(s.ebay.published).toEqual(["itmalpha"]);
    expect(await s.sales()).toEqual([expect.objectContaining({ external_listing_id: "listing-900" })]);
    expect(await s.rows()).toEqual([]);
  });

  it("waits without using up a try while the seller has to renew eBay access", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    await f.damage(s.target.connectionId);
    expect(await s.process()).toBe(1);
    expect(await s.rows()).toMatchObject([{ listing_id: "lst_alpha", attempts: 0, publishing_at: null }]);
    expect(s.ebay.items.size).toBe(0);
  });

  it("publishes each listing once when two workers look at the same time", async () => {
    const s = await readyShop(["alpha", "beta"]);
    await s.list("ready");
    const looked = await Promise.all([s.process(), s.process()]);
    expect(looked.reduce((sum, count) => sum + count, 0)).toBe(2);
    expect([...s.ebay.published].sort()).toEqual(["itmalpha", "itmbeta"]);
    expect(await s.sales()).toHaveLength(2);
  });

  it.each([
    ["a listing the seller dismissed as unknown", { product: undefined }],
    ["a listing of a product that was not in stock", { product: "567" }],
  ])("does not list a slab added after the check found it on eBay in %s", async (_, { product }) => {
    const s = await shop(["alpha"]);
    await s.settings();
    s.outside.listings.push(listedElsewhere("12345678", product ? { product } : {}));
    await s.check();
    if (!product) await s.dismissUnknown();
    expect(await s.view()).toMatchObject({ needs: null, ready: { count: 1 } });
    await s.addSlab("slab", "# 1234 5678");
    await s.addSlab("twin", "87654321");
    await s.list("ready");
    await s.process();
    expect([...s.ebay.published].sort()).toEqual(["itmalpha", "itmtwin"]);
    expect((await s.view()).problems).toEqual([
      {
        problem: "matches",
        count: 1,
        items: [
          expect.objectContaining({
            listingId: "lst_slab",
            onEbay: { title: "Dragonite Fossil PSA 9", certificate: "12345678" },
          }),
        ],
      },
    ]);
    await expect(s.list(["lst_slab"])).rejects.toThrow("generation-conflict");
  });

  it("lists the slab once a new check no longer finds it for sale on eBay", async () => {
    const s = await shop([]);
    await s.settings();
    s.outside.listings.push(listedElsewhere("12345678"));
    await s.check();
    await s.dismissUnknown();
    await s.addSlab("slab", "12345678");
    expect(await s.view()).toMatchObject({ ready: { count: 0 }, problems: [{ problem: "matches", count: 1 }] });
    // Checking again while the listing is up changes nothing.
    await s.check();
    expect(await s.view()).toMatchObject({ ready: { count: 0 }, problems: [{ problem: "matches", count: 1 }] });
    s.outside.listings.length = 0;
    expect(await s.view()).toMatchObject({ ready: { count: 0 } });
    await s.check();
    expect(await s.view()).toMatchObject({ ready: { count: 1 }, problems: [] });
    await s.list("ready");
    await s.process();
    expect(s.ebay.published).toEqual(["itmslab"]);
  });

  it.each([
    ["for sale", otherTool({ listingStatus: "ACTIVE" }), false],
    ["on hold", otherTool({ listingStatus: "ACTIVE", listingOnHold: true }), false],
    ["ended", otherTool({ listingStatus: "ENDED" }), true],
    ["sold out", otherTool({ listingStatus: "OUT_OF_STOCK" }, 0), true],
  ])("counts another tool's listing of the slab only while it is up: %s", async (_, listing, free) => {
    const s = await shop([]);
    await s.settings();
    s.outside.offers.push(listing);
    await s.check();
    await s.dismissUnknown();
    await s.addSlab("slab", "12345678");
    expect(await s.view()).toMatchObject(
      free
        ? { needs: null, ready: { count: 1 }, problems: [] }
        : {
            needs: null,
            ready: { count: 0 },
            problems: [{ problem: "matches", items: [{ onEbay: { title: "Dragonite from another tool" } }] }],
          },
    );
  });

  it("decides again at the moment it would publish", async () => {
    const s = await shop([]);
    await s.settings();
    await s.check();
    await s.addSlab("slab", "12345678");
    await s.list("ready");
    // The seller lists the slab on eBay themselves and checks, all while eBay stores our draft.
    s.ebay.meanwhile.drafting = async () => {
      s.ebay.meanwhile.drafting = null;
      s.outside.listings.push(listedElsewhere("12345678"));
      await s.check();
    };
    await s.process();
    expect(s.ebay.published).toEqual([]);
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual([]);
    expect(await s.rows()).toEqual([]);
    expect(await s.view()).toMatchObject({ ready: { count: 0 }, problems: [{ problem: "matches", count: 1 }] });
  });

  it("does not publish a slab whose certificate turns out to be on eBay while eBay stores the draft", async () => {
    const s = await shop([]);
    await s.settings();
    s.outside.listings.push(listedElsewhere("12345678"));
    await s.check();
    await s.dismissUnknown();
    await s.addSlab("slab", "87654321");
    await s.list("ready");
    s.ebay.meanwhile.drafting = async () => {
      s.ebay.meanwhile.drafting = null;
      await s.db.query(
        "UPDATE channels_listing_publication_facts SET graded_card=jsonb_set(graded_card,'{certificationNumber}','\"12345678\"')",
      );
    };
    await s.process();
    await s.process();
    expect(s.ebay.offers).toHaveLength(1);
    expect(s.ebay.published).toEqual([]);
    expect(await s.rows()).toEqual([]);
    expect(await s.view()).toMatchObject({ ready: { count: 0 }, problems: [{ problem: "matches", count: 1 }] });
  });

  it("still recognizes its own listing when the answer was lost and a check saw it first", async () => {
    const s = await shop([]);
    await s.settings();
    await s.check();
    await s.addSlab("slab", "12345678");
    await s.list("ready");
    s.ebay.failures.set("publish", "lost-answer");
    await s.process();
    s.ebay.failures.clear();
    s.outside.listings.push(listedElsewhere("12345678"));
    await s.check();
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmslab"]);
    expect(await s.rows()).toEqual([]);
    expect(await s.sales()).toEqual([expect.objectContaining({ external_listing_id: "listing-900" })]);
  });

  it("asks for a new check once a confirmation failed, and sends nothing until then", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    const seen = await s.matches.listingMatches(s.target);
    await s.matches.listingMatches(s.target, {
      context: context(),
      value: { intent: "review", proof: Reflect.get(seen, "proof"), choices: ["a".repeat(64)] },
    });
    expect(await s.matches.processListingCheck()).toBe(1);
    // The seller still sees the list, but it may be out of date.
    expect(await s.matches.listingMatches(s.target)).toMatchObject({ confirmationFailed: true, rows: [], proof: "" });
    expect(await s.view()).toMatchObject({ needs: "matches", ready: { count: 0 } });
    await s.process();
    expect(s.ebay.published).toEqual([]);
    expect((await s.rows())[0]).toMatchObject({ attempts: 0 });
    await s.check();
    await s.due();
    await s.process();
    expect(s.ebay.published).toEqual(["itmalpha"]);
  });

  it("takes the listings in the order they waited, however the database joins them", async () => {
    const s = await shop([]);
    // Stored in another order than they waited in, and so is the order of their ids. Two waited equally long.
    await s.db.query(
      `INSERT INTO channels_ebay_new_listings(connection_id,listing_id,account_id,photos,context,due_at)
       SELECT $1,waiting.listing_id,$2,'[]','{}',now()-make_interval(mins=>waiting.minutes)
       FROM (VALUES ('a-newest',1),('d-tied',3),('b-newer',2),('c-tied',3),('f-oldest',5),('e-older',4))
         AS waiting(listing_id,minutes)`,
      [s.target.connectionId, owner],
    );
    const waited = ["f-oldest", "e-older", "c-tied", "d-tied", "b-newer", "a-newest"];
    const joins = ["hashjoin", "mergejoin", "nestloop"];
    for (const join of joins)
      for (const rows of [10, 4]) {
        const client = await s.db.connect();
        try {
          await client.query("BEGIN");
          for (const other of joins) if (other !== join) await client.query(`SET LOCAL enable_${other}=off`);
          const claim = await claimNewListings(client, "sandbox", { rows, leaseSeconds: 60 });
          expect(
            claim?.listings.map(({ listingId }) => listingId),
            join,
          ).toEqual(waited.slice(0, rows));
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      }
  });

  it("forgets what was waiting when eBay is disconnected", async () => {
    const s = await readyShop(["alpha"]);
    await s.list("ready");
    await s.feed.disconnectChannelConnection(s.target, context());
    expect(await s.rows()).toEqual([]);
    expect(await s.process()).toBe(0);
  });

  it("keeps one seller's listings from another", async () => {
    const s = await readyShop(["alpha"]);
    const other = createEbayNewListings({
      db: s.db,
      eventStore: s.eventStore,
      ebayConnection: s.service,
      readHold: vi.fn(),
      resolveBuffer: vi.fn(),
      readPhotos: async () => s.photos,
    });
    await expect(other.newListings({ ...s.target, accountId: "acc_other" })).rejects.toThrow();
    await expect(
      other.newListings(s.target, { context: context("acc_other"), value: { listings: "ready" } }),
    ).rejects.toThrow("invalid-selection");
  });
});

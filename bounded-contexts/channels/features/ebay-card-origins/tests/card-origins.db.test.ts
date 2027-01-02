import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEbayListingMatches } from "../../ebay-connection/api/listing-matches";
import type { EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { context, finishListingCheck, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { createEbayCardOriginAuthority, createEbayCardOrigins } from "../api/runtime";
import { ebayCardOriginMigrations } from "../read-model/schema";
import { recordOriginReading, recordOriginSales } from "../read-model/store";

const f = fixture("card_origins");
const limits = {
  cooldownSeconds: 0,
  sellerChecksPerDay: 10000,
  appCallsPerDay: 1000000,
  callsPerCheck: 33,
  windowSeconds: 86400,
};
/** What the release does with the cards that were added before it. */
const backfill = ebayCardOriginMigrations[0]!.statements.at(-1)!;
// The card the seller manages on eBay, and the one that is only listed there.
const [managed, card] = ["managed", "card"];
const onEbay = { managed: "110000000001", card: "110000000002" };

beforeEach(async () => {
  await f
    .db()
    .query(
      "TRUNCATE channels_connection_facts,channels_ebay_listing_census_reservations,channels_inventory_item_facts," +
        "channels_listing_publication_facts,channels_external_product_reference_facts,channels_channel_mappings",
    );
});

/** A connected seller who added two graded cards from eBay and has both on sale here. */
async function shop() {
  const db = f.db();
  const r = f.runtime();
  const connect = async () => {
    const { authorizationUrl } = await r.service.start(owner, true);
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
    const target = { accountId: owner, connectionId };
    await setup.select(target, choice(0), context());
    return target;
  };
  const setup = createEbaySellerSetupRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    read: setupRead,
    storageLocationAuthority: {
      resolve: async ({ accountId, storageLocationId }) => ({
        accountId,
        storageLocationId,
        revision: 1,
        status: "active",
      }),
    },
  });
  const target = await connect();
  const { connectionId } = target;
  await db.query(
    `INSERT INTO channels_connection_facts
     (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
     VALUES ($1,$2,'ebay','sandbox','active',now(),1)`,
    [connectionId, owner],
  );
  await db.query(
    `INSERT INTO channels_inventory_item_facts
     (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
     SELECT id,$1,'printing-'||id,'storage-1',1,now(),1 FROM unnest($2::text[]) id`,
    [owner, [managed, card]],
  );
  await db.query(
    `INSERT INTO channels_listing_publication_facts
     (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
     SELECT 'listing-'||id,$1,id,'printing-'||id,1,'[{"dimensionId":"condition","optionId":"nm"}]','condition:nm','active','Title of '||id,now(),1
     FROM unnest($2::text[]) id`,
    [owner, [managed, card]],
  );
  await db.query(
    `INSERT INTO channels_external_product_reference_facts
     (provider_key,external_key,catalog_item_id,selected_options,selected_option_key,link_state,updated_at,reference_stream_version)
     VALUES ('ebay','567','printing-managed','[{"dimensionId":"condition","optionId":"nm"}]','condition:nm','linked',now(),1)`,
  );
  await db.query(
    `INSERT INTO channels_channel_mappings
     (connection_id,dimension,source_key,target_key,confidence_tier,review_status,provenance,evidence,updated_at,last_stream_version)
     VALUES ($1,'condition','selected-option:condition:nm','USED_GOOD','manual','accepted','operator','{}',now(),1)`,
    [connectionId],
  );
  await db.query(
    `INSERT INTO channels_ebay_listing_stock
     (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,storage_location_id,status,item_id,draft_id,position,updated_at)
     SELECT $1,listing_id,$2,'{}','printing-'||id,'grade','storage-1','added',id,'listing-'||id,1,now()-interval '1 hour'
     FROM unnest($3::text[],$4::text[]) added(id,listing_id)`,
    [connectionId, owner, [managed, card], [onEbay.managed, onEbay.card]],
  );

  const ebay = {
    /** Listings the search of every origin finds, with what is left of them. */
    search: { [onEbay.managed]: 1, [onEbay.card]: 1 } as Record<string, number>,
    /** Listings the Inventory API holds. */
    offers: {} as Record<string, { status?: string; quantity: number }>,
    fails: false,
    unreadable: false,
    /** The search says that there are more listings than it shows, and stops. */
    cutOff: false,
    /** The Inventory API says that it holds more than it shows. */
    short: false,
  };
  const post = vi.fn<EbayPost>(async (_url, _token, body) => {
    if (JSON.stringify(body).includes("pageCursor")) return { status: 503, body: {} };
    if (ebay.unreadable) return { status: 200, body: { data: null } };
    const listings = Object.entries(ebay.search).map(([listingId, quantityAvailable]) => ({
      listingId,
      listing: {
        __typename: "SingleSkuListing",
        listingId,
        marketplace: "EBAY_US",
        listingOnHoldPolicies: null,
        listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
        sellerProduct: { title: "On eBay " + listingId, itemCondition: null },
        items: [
          {
            sku: "sku-" + listingId,
            itemSellerProduct: null,
            itemTerms: {
              availability: { quantityAvailable },
              pricingTerms: { fixedPrice: { original: { value: "15.00", currency: "USD" } } },
            },
          },
        ],
      },
    }));
    return {
      status: 200,
      body: {
        data: {
          sellerListingSearch: {
            activeListings: {
              __typename: "SellerListings",
              listings: listings.length ? listings : null,
              pagination: ebay.cutOff
                ? { nextCursor: "more", totalElements: listings.length + 1 }
                : listings.length
                  ? { nextCursor: null, totalElements: listings.length }
                  : null,
            },
          },
        },
      },
    };
  });
  const matches = createEbayListingMatches({
    db,
    censusLimits: limits,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    post,
    read: async (url) => {
      if (ebay.fails) throw new Error("eBay can't be reached");
      const listingId = /[?&]sku=sku-(\d+)/u.exec(url)?.[1];
      if (!listingId) {
        const ids = Object.keys(ebay.offers);
        return {
          total: ids.length + (ebay.short ? 1 : 0),
          size: ids.length,
          inventoryItems: ids.map((id) => ({
            sku: "sku-" + id,
            product: id === onEbay.managed ? { epid: "567", title: "Card" } : { title: "Card" },
            condition: "USED_GOOD",
          })),
        };
      }
      const offer = ebay.offers[listingId];
      if (!offer) return { total: 0 };
      const { status = "ACTIVE", quantity } = offer;
      return {
        total: 1,
        size: 1,
        offers: [
          {
            sku: "sku-" + listingId,
            offerId: "9" + listingId,
            listing: { listingId, listingStatus: status },
            status: "PUBLISHED",
            availableQuantity: quantity,
            pricingSummary: { price: { currency: "USD", value: "15.00" } },
            format: "FIXED_PRICE",
            marketplaceId: "EBAY_US",
            merchantLocationKey: "warehouse-1",
          },
        ],
      };
    },
  });
  const ask = async (value: unknown) => {
    await matches.listingMatches(target, { context: context(), value });
    await finishListingCheck(db, matches);
    return matches.listingMatches(target);
  };

  // Marketplace's side: it remembers what each run paused, and puts only that back, unless another run holds it too. A
  // run that paused a listing once, or let it go, never pauses it again.
  const held = new Map<string, Set<string>>();
  const letGo = new Set<string>();
  const holders = (listingId: string) => [...held.values()].filter((listings) => listings.has(listingId)).length;
  /** Listings that can't go back on sale for now. */
  const stuck = new Set<string>();
  const status = (ids: readonly string[], from: string, to: string) =>
    db
      .query<{ listing_id: string }>(
        `UPDATE channels_listing_publication_facts SET listing_status=$3
         WHERE listing_id=ANY($1::text[]) AND listing_status=$2 RETURNING listing_id`,
        [ids, from, to],
      )
      .then(({ rows }) => rows.map(({ listing_id }) => listing_id));
  const pause = async ({ runId, listingIds }: { runId: string; listingIds: readonly string[] }) => {
    const mine = held.get(runId) ?? new Set();
    const allowed = listingIds.filter((listingId) => !letGo.has(runId + listingId) && !mine.has(listingId));
    const paused = await status(allowed, "active", "paused");
    for (const listingId of allowed) if (paused.includes(listingId) || holders(listingId)) mine.add(listingId);
    held.set(runId, mine);
    const { rowCount } = await db.query(
      "SELECT 1 FROM channels_listing_publication_facts WHERE listing_id=ANY($1::text[]) AND listing_status='active'",
      [listingIds],
    );
    return { kind: rowCount ? ("recovery" as const) : ("engaged" as const) };
  };
  const engage = vi.fn(pause);
  const recover = vi.fn(async ({ runId }: { runId: string }) => {
    const mine = held.get(runId) ?? new Set();
    for (const listingId of mine) {
      if (stuck.has(listingId)) continue;
      mine.delete(listingId);
      letGo.add(runId + listingId);
      if (!holders(listingId)) await status([listingId], "paused", "active");
    }
    return { kind: mine.size ? ("recovery" as const) : ("released" as const), heldListingCount: mine.size };
  });
  /** A worker that just started, so it looks at everything again. */
  const worker = (censusLimits = limits) =>
    createEbayCardOrigins({
      db,
      ebayConnection: r.service,
      marketplaceClamp: { kind: "available", port: { engage, recover } as never },
      context,
      post,
      censusLimits,
    });
  const origins = worker();
  const authority = createEbayCardOriginAuthority(db);
  // What the seller's page showed last of each card.
  const page = new Map<string, string | null>();
  const open = async () => {
    for (const { itemId, seen } of (await origins.missingCards(owner)).cards) page.set(itemId, seen);
  };
  const answer = (itemId: string, accountId = owner) =>
    origins.confirmStillHere(accountId, { itemId, seen: page.get(itemId) ?? null, confirm: true });
  return {
    db,
    r,
    target,
    connect,
    ebay,
    post,
    ask,
    /** What the job does by itself. Answers how often it asked eBay. */
    look: async (censusLimits = limits) => {
      const before = post.mock.calls.length;
      await worker(censusLimits).processCardOrigins();
      return post.mock.calls.length - before;
    },
    /** As if this much time had passed for the cards and the day's look at them. */
    later: async (time: string) => {
      await db.query(
        "UPDATE channels_ebay_card_origins SET added_at=added_at-$1::interval,seen_at=seen_at-$1::interval",
        [time],
      );
      await db.query("UPDATE channels_ebay_seller_bindings SET cards_check_due_at=cards_check_due_at-$1::interval", [
        time,
      ]);
      await db.query("UPDATE channels_ebay_listing_census_reservations SET reserved_at=reserved_at-$1::interval", [
        time,
      ]);
    },
    check: () => ask({ intent: "scan" }),
    origins,
    engage,
    recover,
    pause,
    stuck,
    mayGoOnSale: (inventoryItemId: string, accountId = owner) => authority.mayGoOnSale({ accountId, inventoryItemId }),
    /** What is on sale here once the job has gone over the cards. */
    onSale: async () => {
      await origins.processCardOrigins();
      const { rows } = await db.query<{ id: string }>(
        "SELECT inventory_item_id AS id FROM channels_listing_publication_facts WHERE listing_status='active' ORDER BY id",
      );
      return rows.map(({ id }) => id);
    },
    open,
    /** From a page opened earlier. */
    answer,
    confirm: async (itemId: string, accountId = owner) => {
      await open();
      return answer(itemId, accountId);
    },
    due: () => db.query("UPDATE channels_ebay_card_origins SET retry_at=now()"),
    /** A second listing here of the same card. */
    listTwice: () =>
      db.query(
        `INSERT INTO channels_listing_publication_facts
         (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
         SELECT 'listing-second',account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,1
         FROM channels_listing_publication_facts WHERE listing_id='listing-card'`,
      ),
    /** Listings of the card that are for sale once the job has gone over it. */
    listed: async () => {
      await origins.processCardOrigins();
      const { rows } = await db.query<{ id: string }>(
        "SELECT listing_id AS id FROM channels_listing_publication_facts WHERE listing_status='active' AND inventory_item_id=$1 ORDER BY id",
        [card],
      );
      return rows.map(({ id }) => id);
    },
    /** Its eBay listing is found again and ends once more. */
    endsAgain: async () => {
      ebay.search[onEbay.card] = 1;
      await ask({ intent: "scan" });
      delete ebay.search[onEbay.card];
      await ask({ intent: "scan" });
    },
  };
}

describe("a card that was added from an eBay listing", () => {
  it("leaves sale here once a check no longer finds its listing, until the seller says it is still there", async () => {
    const s = await shop();
    await s.check();
    expect(await s.onSale()).toEqual([card, managed]);
    // Live on eBay and not managed: it may not be put on sale, and the seller can't wave that away.
    expect(await s.mayGoOnSale(card)).toBe(false);
    expect(await s.origins.missingCards(owner)).toEqual({ total: 0, cards: [] });
    await expect(s.confirm(card)).rejects.toMatchObject({ code: "generation-conflict" });

    delete s.ebay.search[onEbay.card];
    await s.check();
    expect(await s.onSale()).toEqual([managed]);
    expect(s.engage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ accountId: owner, listingIds: ["listing-card"] }),
      expect.anything(),
    );
    expect(await s.origins.missingCards(owner)).toEqual({
      total: 1,
      cards: [
        {
          itemId: card,
          title: "Title of card",
          subtitle: null,
          certificate: null,
          externalListingId: onEbay.card,
          state: "ended",
          missingAt: expect.any(Date),
          seen: expect.stringMatching(/^\d{16}$/u),
          listingId: "listing-card",
          listingStatus: "paused",
          staysOnSale: false,
        },
      ],
    });
    // Another look, and another check, change nothing.
    await s.check();
    await s.due();
    expect(await s.onSale()).toEqual([managed]);
    expect(s.engage).toHaveBeenCalledOnce();

    await expect(s.confirm(card, "acc_other")).rejects.toMatchObject({ code: "generation-conflict" });
    for (const asked of [
      { itemId: card, seen: null },
      { itemId: card, confirm: true },
    ])
      await expect(s.origins.confirmStillHere(owner, asked)).rejects.toMatchObject({ code: "invalid-selection" });
    expect(await s.confirm(card)).toEqual({ total: 0, cards: [] });
    expect(await s.confirm(card)).toEqual({ total: 0, cards: [] });
    expect(await s.mayGoOnSale(card)).toBe(true);
    expect(await s.onSale()).toEqual([card, managed]);
    // The listing stays ended, which the seller has answered.
    await s.check();
    expect(await s.onSale()).toEqual([card, managed]);
    expect(s.engage).toHaveBeenCalledOnce();
  });

  it.each([
    ["ended", { status: "ENDED", quantity: 1 }],
    ["sold out", { quantity: 0 }],
  ])("leaves sale here when eBay says the listing is %s", async (_, offer) => {
    const s = await shop();
    s.ebay.offers[onEbay.card] = offer;
    await s.check();
    expect(await s.onSale()).toEqual([managed]);
  });

  it.each(["fails", "unreadable", "cutOff", "short"] as const)("stays as it is after a check that %s", async (how) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await shop();
    // Neither card's listing is in what eBay does show.
    s.ebay.search = { "110000000009": 1 };
    s.ebay.offers = { "110000000008": { quantity: 1 } };
    s.ebay[how] = true;
    await s.check();
    warn.mockRestore();
    expect(await s.onSale()).toEqual([card, managed]);
    expect((await s.origins.missingCards(owner)).total).toBe(0);
    expect(s.engage).not.toHaveBeenCalled();
    // The same listings, read to the end, do say it.
    s.ebay[how] = false;
    await s.check();
    expect(await s.onSale()).toEqual([]);
  });

  it("is never paused once its listing is managed, also when it was managed before the release", async () => {
    const s = await shop();
    s.ebay.offers[onEbay.managed] = { quantity: 1 };
    delete s.ebay.search[onEbay.managed];
    const linked = await s.check();
    if (!("rows" in linked)) throw new Error("expected a screen, not " + JSON.stringify(linked));
    expect(linked).toMatchObject({ linked: 1 });
    expect(await s.mayGoOnSale(managed)).toBe(false);
    expect(await s.ask({ intent: "manage", proof: linked.proof, choices: [] })).toMatchObject({
      rows: [{ status: "managed" }],
    });
    expect(await s.mayGoOnSale(managed)).toBe(true);

    await s.db.query("DELETE FROM channels_ebay_card_origins");
    await s.db.query(backfill);
    expect(await s.mayGoOnSale(managed)).toBe(true);
    expect(await s.mayGoOnSale(card)).toBe(false);
    // Before eBay is read again, the release says nothing about any card.
    expect(await s.onSale()).toEqual([card, managed]);
    expect(await s.origins.missingCards(owner)).toEqual({ total: 0, cards: [] });
    expect(s.engage).not.toHaveBeenCalled();
    // Not one of the seller's listings can be found.
    s.ebay.offers = {};
    s.ebay.search = {};
    await s.check();
    expect(await s.onSale()).toEqual([managed]);
    expect(s.engage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ listingIds: ["listing-card"] }),
      expect.anything(),
    );
    expect((await s.origins.missingCards(owner)).cards.map(({ itemId }) => itemId)).toEqual([card]);

    // A disconnect ends the management. The card stays on sale, and is asked about.
    await s.r.feed.disconnectChannelConnection(s.target, context());
    await s.db.query("UPDATE channels_connection_facts SET status='disconnected'");
    await s.due();
    expect(await s.onSale()).toEqual([managed]);
    expect(await s.mayGoOnSale(managed)).toBe(false);
    expect((await s.origins.missingCards(owner)).cards).toContainEqual(
      expect.objectContaining({ itemId: managed, state: "unknown", listingStatus: "active", staysOnSale: true }),
    );
  });

  it.each(["the release", "Manage"])("stays on sale when eBay is disconnected right after %s", async (after) => {
    const s = await shop();
    s.ebay.offers[onEbay.managed] = { quantity: 1 };
    delete s.ebay.search[onEbay.managed];
    const linked = await s.check();
    if (!("rows" in linked)) throw new Error("expected a screen, not " + JSON.stringify(linked));
    await s.ask({ intent: "manage", proof: linked.proof, choices: [] });
    const managedAt = async () =>
      (
        await s.db.query<{ at: Date | null }>(
          "SELECT managed_at AS at FROM channels_ebay_card_origins WHERE item_id='managed'",
        )
      ).rows[0]!.at;
    expect(await managedAt()).not.toBeNull();
    if (after === "the release") {
      await s.db.query("DELETE FROM channels_ebay_card_origins");
      await s.db.query(backfill);
      expect(await managedAt()).not.toBeNull();
    } else {
      // Managed by a process of the previous release, which notes nothing.
      await s.db.query("UPDATE channels_ebay_card_origins SET managed_at=NULL");
    }
    await s.r.feed.disconnectChannelConnection(s.target, context());
    await s.db.query("UPDATE channels_connection_facts SET status='disconnected'");
    expect(await s.onSale()).toEqual([managed]);
    expect(await s.mayGoOnSale(managed)).toBe(false);
  });

  it("goes back on sale when its listing is found after all", async () => {
    const s = await shop();
    delete s.ebay.search[onEbay.card];
    await s.check();
    expect(await s.onSale()).toEqual([managed]);
    s.ebay.search[onEbay.card] = 1;
    await s.check();
    // Live and unmanaged: what was paused stays paused, and the seller is pointed at the move instead.
    expect(await s.onSale()).toEqual([managed]);
    expect((await s.origins.missingCards(owner)).total).toBe(0);
    expect(await s.mayGoOnSale(card)).toBe(false);
  });

  it("needs a new answer when eBay sells it again after the seller's word, and ignores a check begun before it", async () => {
    const s = await shop();
    const { rows } = await s.db.query<{ binding: string; before: Date }>(
      "SELECT binding_id AS binding,now() AS before FROM channels_ebay_seller_bindings",
    );
    delete s.ebay.search[onEbay.card];
    await s.check();
    await s.confirm(card);
    await recordOriginReading(s.db, rows[0]!.binding, { live: [onEbay.card], unclear: [] }, rows[0]!.before);
    expect(await s.mayGoOnSale(card)).toBe(true);
    s.ebay.search[onEbay.card] = 1;
    await s.check();
    expect(await s.mayGoOnSale(card)).toBe(false);
  });

  it("is asked for again when Marketplace could not pause it", async () => {
    const s = await shop();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    delete s.ebay.search[onEbay.card];
    await s.check();
    s.engage.mockRejectedValueOnce(new Error("down"));
    s.engage.mockResolvedValueOnce({ kind: "recovery" } as never);
    expect(await s.onSale()).toEqual([card, managed]);
    await s.due();
    expect(await s.onSale()).toEqual([card, managed]);
    await s.due();
    expect(await s.onSale()).toEqual([managed]);
    // All under one name, so Marketplace knows the repeat.
    expect(new Set(s.engage.mock.calls.map(([{ runId }]) => runId)).size).toBe(1);
    warn.mockRestore();
  });

  it("is paused again when something put it back on sale without asking", async () => {
    const s = await shop();
    delete s.ebay.search[onEbay.card];
    await s.check();
    await s.onSale();
    const publish = () => s.db.query("UPDATE channels_listing_publication_facts SET listing_status='active'");
    await publish();
    // What these facts say so soon may be older than the pause.
    expect(await s.onSale()).toEqual([card, managed]);
    await s.db.query(
      "UPDATE channels_ebay_card_origins SET held_at=held_at-interval '2 hours' WHERE held_at IS NOT NULL",
    );
    expect(await s.onSale()).toEqual([managed]);
    const runs = new Set(s.engage.mock.calls.map(([{ runId }]) => runId));
    expect(runs.size).toBe(2);
    await s.confirm(card);
    expect(await s.onSale()).toEqual([card, managed]);
    // Both pauses are let go, because the first may still be one of them.
    expect(new Set(s.recover.mock.calls.map(([{ runId }]) => runId))).toEqual(runs);
  });

  const names = (calls: readonly (readonly [{ runId: string }, ...unknown[]])[]) => calls.map(([{ runId }]) => runId);

  it.each(["is lost", "comes late"])(
    "is paused anew once its listings began to go back, when the answer to the last pause %s",
    async (answer) => {
      const s = await shop();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await s.listTwice();
      delete s.ebay.search[onEbay.card];
      await s.check();
      s.stuck.add("listing-second");
      s.engage.mockImplementationOnce(async (run) => {
        const paused = await s.pause(run);
        if (answer === "is lost") throw new Error("lost");
        // Another worker has begun to put them back by then.
        await s.confirm(card);
        await s.look();
        return paused;
      });
      await s.listed();
      if (answer === "is lost") await s.confirm(card);
      expect(await s.listed()).toEqual(["listing-card"]);

      await s.endsAgain();
      s.engage.mockRejectedValueOnce(new Error("down"));
      expect(await s.listed()).toEqual(["listing-card"]);
      await s.due();
      expect(await s.listed()).toEqual([]);
      const [first, again, retried, ...more] = names(s.engage.mock.calls);
      expect(again).not.toBe(first);
      // A repeat within the same time goes under the same name.
      expect([retried, more]).toEqual([again, []]);
      expect((await s.origins.missingCards(owner)).cards.map(({ itemId }) => itemId)).toEqual([card]);

      // Nothing puts them back before the seller says so.
      s.stuck.clear();
      s.recover.mockClear();
      await s.due();
      expect(await s.listed()).toEqual([]);
      expect(s.recover).not.toHaveBeenCalled();
      await s.confirm(card);
      expect(await s.listed()).toEqual(["listing-card", "listing-second"]);
      expect(names(s.recover.mock.calls)).toEqual([first, again]);
      warn.mockRestore();
    },
  );

  it("is paused again although the release before this one left no sign that its listings went back", async () => {
    const s = await shop();
    delete s.ebay.search[onEbay.card];
    await s.check();
    await s.onSale();
    const [[{ runId }]] = s.engage.mock.calls as unknown as [[{ runId: string }]];
    await s.recover({ runId });
    await s.db.query("UPDATE channels_ebay_card_origins SET held_at=NULL WHERE item_id=$1", [card]);
    for (let tries = 1; tries < 4; tries++) {
      await s.due();
      expect(await s.onSale()).toEqual([card, managed]);
    }
    await s.due();
    expect(await s.onSale()).toEqual([managed]);
  });

  it("is paused under a further name when an older release put a listing back behind the pause", async () => {
    const s = await shop();
    await s.listTwice();
    delete s.ebay.search[onEbay.card];
    await s.check();
    expect(await s.listed()).toEqual([]);
    s.stuck.add("listing-second");
    await s.confirm(card);
    expect(await s.listed()).toEqual(["listing-card"]);

    await s.endsAgain();
    s.engage.mockImplementationOnce(async (run) => {
      await s.pause(run);
      await s.db.query(
        "UPDATE channels_listing_publication_facts SET listing_status='active' WHERE listing_id='listing-second'",
      );
      return { kind: "recovery" };
    });
    for (let tries = 1; tries < 4; tries++) {
      expect(await s.listed()).toEqual(["listing-second"]);
      await s.due();
    }
    expect(await s.listed()).toEqual([]);
    const [first, second, ...tries] = names(s.engage.mock.calls);
    const third = tries.pop();
    expect(tries).toEqual([second, second]);
    expect(new Set([first, second, third]).size).toBe(3);

    s.stuck.clear();
    await s.confirm(card);
    expect(await s.listed()).toEqual(["listing-card", "listing-second"]);
  });

  it("is paused when it comes on sale only after its eBay listing was gone", async () => {
    const s = await shop();
    const becomes = (status: string) =>
      s.db.query("UPDATE channels_listing_publication_facts SET listing_status=$2 WHERE listing_id=$1", [
        "listing-card",
        status,
      ]);
    await becomes("draft");
    delete s.ebay.search[onEbay.card];
    await s.check();
    expect(await s.onSale()).toEqual([managed]);
    expect(s.engage).not.toHaveBeenCalled();
    await becomes("active");
    expect(await s.onSale()).toEqual([managed]);
    expect(s.engage).toHaveBeenCalledOnce();
  });

  it("leaves sale here as soon as eBay reports an order for it, unless it is managed or was answered since", async () => {
    const s = await shop();
    s.ebay.offers[onEbay.managed] = { quantity: 1 };
    delete s.ebay.search[onEbay.managed];
    const linked = await s.check();
    if (!("rows" in linked)) throw new Error("expected a screen, not " + JSON.stringify(linked));
    await s.ask({ intent: "manage", proof: linked.proof, choices: [] });
    const { rows } = await s.db.query<{ binding: string }>(
      "SELECT binding_id AS binding FROM channels_ebay_seller_bindings",
    );
    const sell = (soldAt: Date, binding = rows[0]!.binding) =>
      recordOriginSales(
        s.db,
        binding,
        [onEbay.managed, onEbay.card, onEbay.card].map((listingId) => ({ listingId, soldAt: soldAt.toISOString() })),
      );
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    // A check saw it for sale long after that order, and another seller's order says nothing.
    await sell(ago(24 * 60));
    await sell(ago(0), "another binding");
    expect(await s.onSale()).toEqual([card, managed]);

    const before = new Date();
    await sell(ago(1));
    expect(await s.onSale()).toEqual([managed]);
    expect((await s.origins.missingCards(owner)).cards).toMatchObject([{ itemId: card, state: "ended" }]);
    // A check that began before the order was read still found it for sale.
    await recordOriginReading(s.db, rows[0]!.binding, { live: [onEbay.card], unclear: [] }, before);
    expect((await s.origins.missingCards(owner)).total).toBe(1);

    await s.confirm(card);
    await sell(ago(1));
    expect(await s.onSale()).toEqual([card, managed]);
    // eBay sold it after the seller's word, which ends that word.
    await sell(new Date(Date.now() + 1000));
    expect(await s.mayGoOnSale(card)).toBe(false);
    expect(await s.onSale()).toEqual([managed]);
    // The page that answered the earlier sale can't answer this one.
    await expect(s.answer(card)).rejects.toMatchObject({ code: "generation-conflict" });
    // Neither can one that was opened before yet another sale.
    await s.open();
    await sell(new Date(Date.now() + 2000));
    await expect(s.answer(card)).rejects.toMatchObject({ code: "generation-conflict" });
    await s.open();
    await sell(new Date(Date.now() + 1000));
    await s.answer(card);
    expect(await s.onSale()).toEqual([card, managed]);
  });

  it.each([
    ["is waiting to be recorded", "pending", null, false, true],
    ["is being recorded", "recording", null, false, true],
    ["was cancelled while it was being recorded", "recording", null, true, true],
    ["is not clear about the stock", "in-check", null, false, true],
    ["was recorded and then cancelled", "recorded", null, true, true],
    ["was recorded and then refunded", "recorded", "refunded", false, true],
    ["was recorded with another quantity", "recorded", "quantity-changed", false, true],
    ["was recorded", "recorded", null, false, false],
  ])(
    "is asked about only once nothing is open about its order, which %s",
    async (_, state, detail, cancelled, open) => {
      const s = await shop();
      await s.check();
      const { rows } = await s.db.query<{ binding: string }>(
        "SELECT binding_id AS binding FROM channels_ebay_seller_bindings",
      );
      await recordOriginSales(s.db, rows[0]!.binding, [{ listingId: onEbay.card, soldAt: new Date().toISOString() }]);
      await s.open();
      await s.db.query(
        `INSERT INTO channels_ebay_sale_links
       (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from)
       VALUES ($1,$2,'added',$3,'listing-card','card',now()-interval '1 day',now()-interval '1 day')`,
        [s.target.connectionId, onEbay.card, owner],
      );
      await s.db.query(
        `INSERT INTO channels_ebay_order_lines
       (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,quantity,unit_price_amount,sold_at,state,detail,cancelled)
       VALUES ($1,'order-1','line-1',$2,$3,'added',1,'15.00',now(),$4,$5,$6)`,
        [s.target.connectionId, owner, onEbay.card, state, detail, cancelled],
      );
      expect((await s.origins.missingCards(owner)).total).toBe(open ? 0 : 1);
      if (open) {
        await expect(s.answer(card)).rejects.toMatchObject({ code: "generation-conflict" });
        await s.db.query("UPDATE channels_ebay_order_lines SET checked_at=now()");
      }
      expect((await s.origins.missingCards(owner)).total).toBe(1);
      await s.answer(card);
      expect(await s.mayGoOnSale(card)).toBe(true);
    },
  );

  it("takes a listing found soon after its sale for a search that lags, and the same order only once", async () => {
    const s = await shop();
    const { rows } = await s.db.query<{ binding: string }>(
      "SELECT binding_id AS binding FROM channels_ebay_seller_bindings",
    );
    const binding = rows[0]!.binding;
    await s.check();
    const soldAt = new Date();
    const order = () => recordOriginSales(s.db, binding, [{ listingId: onEbay.card, soldAt: soldAt.toISOString() }]);
    const found = (minutes: number) =>
      recordOriginReading(
        s.db,
        binding,
        { live: [onEbay.card, onEbay.managed], unclear: [] },
        new Date(soldAt.getTime() + minutes * 60_000),
      );
    await order();
    await found(30);
    expect((await s.origins.missingCards(owner)).total).toBe(1);
    await s.confirm(card);
    // Neither that search nor the order asks the seller again.
    await found(30);
    await order();
    expect(await s.mayGoOnSale(card)).toBe(true);
    expect((await s.origins.missingCards(owner)).total).toBe(0);
    // Long after the sale, it is for sale on eBay again.
    await found(90);
    expect(await s.mayGoOnSale(card)).toBe(false);
  });

  it("waits for the seller's word alone once eBay is disconnected, and is forgotten with the account", async () => {
    const s = await shop();
    await s.check();
    await s.r.feed.disconnectChannelConnection(s.target, context());
    await s.db.query("UPDATE channels_connection_facts SET status='disconnected'");
    expect(await s.mayGoOnSale(card)).toBe(false);
    // Neither was ever managed, so either may have sold.
    expect(await s.onSale()).toEqual([]);
    expect((await s.origins.missingCards(owner)).cards).toMatchObject([
      { itemId: card, state: "unknown", missingAt: null, listingStatus: "paused", staysOnSale: false },
      { itemId: managed, state: "unknown" },
    ]);
    await s.confirm(card);
    expect(await s.mayGoOnSale(card)).toBe(true);
    expect(await s.onSale()).toEqual([card]);

    await s.db.query("INSERT INTO channels_ebay_closed_accounts (account_id) VALUES ($1)", [owner]);
    await s.look();
    const { rows } = await s.db.query("SELECT 1 FROM channels_ebay_card_origins");
    expect(rows).toEqual([]);
  });
});

describe("the daily look at the eBay listings that cards were added from", () => {
  /** The seller added both cards two days ago and hasn't checked their listings since. */
  async function quietShop() {
    const s = await shop();
    // On the day they are added, they were just read from eBay.
    expect(await s.look()).toBe(0);
    await s.later("2 days");
    return s;
  }
  const missing = async (s: Awaited<ReturnType<typeof shop>>) =>
    (await s.origins.missingCards(owner)).cards.map(({ itemId }) => itemId).sort();
  const spent = async (s: Awaited<ReturnType<typeof shop>>) =>
    (
      await s.db.query<{ checks: number; calls: number }>(
        `SELECT count(*)::int AS checks,coalesce(sum(calls),0)::int AS calls FROM channels_ebay_listing_census_reservations
         WHERE binding_id IN (SELECT binding_id FROM channels_ebay_seller_bindings)`,
      )
    ).rows[0];

  it("takes a card off sale here whose listing ended, without the seller checking anything", async () => {
    const s = await quietShop();
    expect(await s.look()).toBe(1);
    expect(await s.look()).toBe(0);
    await s.later("23 hours");
    expect(await s.look()).toBe(0);
    expect(await missing(s)).toEqual([]);

    delete s.ebay.search[onEbay.card];
    await s.later("2 hours");
    expect(await s.look()).toBe(1);
    expect(await missing(s)).toEqual([card]);
    expect(await s.onSale()).toEqual([managed]);
    // None of it came out of the seller's own checks.
    expect(await spent(s)).toEqual({ checks: 0, calls: 0 });
  });

  it.each(["unreadable", "cutOff"] as const)("says nothing when it is %s, and tries again later", async (how) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await quietShop();
    s.ebay.search = {};
    s.ebay[how] = true;
    expect(await s.look()).toBeGreaterThan(0);
    expect(await missing(s)).toEqual([]);
    expect(warn).toHaveBeenLastCalledWith("[channels] the daily look at cards from eBay did not finish", {
      connectionId: s.target.connectionId,
      reason: expect.any(String),
    });
    s.ebay[how] = false;
    expect(await s.look()).toBe(0);
    await s.later("3 hours");
    expect(await s.look()).toBe(1);
    expect(await missing(s)).toEqual([card, managed]);
    warn.mockRestore();
  });

  it("is not needed on a day when the seller checked their listings", async () => {
    const s = await quietShop();
    await s.check();
    expect(await s.look()).toBe(0);
    await s.later("25 hours");
    expect(await s.look()).toBe(1);
  });

  it.each([
    ["the seller answered", "UPDATE channels_ebay_card_origins SET confirmed_at=now()"],
    ["the seller is being asked", "UPDATE channels_ebay_card_origins SET missing_at=now()"],
    ["none is in stock", "UPDATE channels_inventory_item_facts SET total_quantity=0"],
    [
      "both are managed",
      `INSERT INTO channels_ebay_sale_links
       (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from)
       SELECT 'chn',item_id,'sku',account_id,'listing-'||item_id,item_id,now(),now() FROM channels_ebay_card_origins`,
    ],
    [
      "the seller doesn't let Chase Sets search their listings",
      "UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'listingCensus'",
    ],
  ])("is not done when %s", async (_, change) => {
    const s = await quietShop();
    await s.db.query(change);
    expect(await s.look()).toBe(0);
  });

  it("goes on after the seller connected the same eBay account again", async () => {
    const s = await quietShop();
    await s.r.feed.disconnectChannelConnection(s.target, context());
    expect(await s.look()).toBe(0);
    await s.connect();
    delete s.ebay.search[onEbay.card];
    expect(await s.look()).toBe(1);
    expect(await missing(s)).toEqual([card]);
  });

  it("leaves half of what all sellers may ask of eBay to their own checks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await quietShop();
    const day = { ...limits, appCallsPerDay: 2000 };
    await s.db.query(
      `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls)
       VALUES (gen_random_uuid(),'another seller','scan',968)`,
    );
    expect(await s.look(day)).toBe(0);
    expect(warn).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ reason: "census-deferred" }));
    await s.db.query("UPDATE channels_ebay_listing_census_reservations SET calls=967");
    await s.later("3 hours");
    expect(await s.look(day)).toBe(1);
    warn.mockRestore();
  });

  it("leaves a listing alone that eBay was asked to move and does not show yet, for a day", async () => {
    const s = await quietShop();
    await s.check();
    const { rows } = await s.db.query<{ stream_id: string; payload: object; version: string }>(
      `SELECT stream_id,payload,stream_version::text AS version FROM event_store_events
       WHERE event_type='channels.ebay-listing-scan.completed' ORDER BY global_position DESC LIMIT 1`,
    );
    await s.r.eventStore.appendToStream({
      streamId: rows[0]!.stream_id,
      expectedVersion: Number(rows[0]!.version),
      context: context(),
      events: [
        {
          eventType: "channels.ebay-listing-scan.completed",
          payload: { ...rows[0]!.payload, adopted: [onEbay.managed] },
        },
      ],
    });
    s.ebay.search = {};
    await s.later("25 hours");
    expect(await s.look()).toBe(1);
    expect(await missing(s)).toEqual([card]);
    // The seller never checked again, so the scan still names the listing. It has ended since.
    await s.db.query("UPDATE event_store_events SET recorded_at=recorded_at-interval '2 days' WHERE stream_id=$1", [
      rows[0]!.stream_id,
    ]);
    await s.later("25 hours");
    expect(await s.look()).toBe(1);
    expect(await missing(s)).toEqual([card, managed]);
  });

  it("goes by the reading that began last, whichever ends last", async () => {
    const s = await quietShop();
    const { rows } = await s.db.query<{ binding: string }>(
      "SELECT binding_id AS binding FROM channels_ebay_seller_bindings",
    );
    const start = Date.now();
    const read = (seconds: number, ...live: string[]) =>
      recordOriginReading(s.db, rows[0]!.binding, { live, unclear: [] }, new Date(start + seconds * 1000));
    const both = [onEbay.card, onEbay.managed];
    await read(20, ...both);
    await read(10);
    expect(await missing(s)).toEqual([]);
    // Missing already when the later one still doesn't find it.
    await read(30, onEbay.managed);
    await read(50, onEbay.managed);
    await read(40, ...both);
    expect(await missing(s)).toEqual([card]);
    // A check that moves listings reads once more at its end.
    await read(50);
    expect(await missing(s)).toEqual([card, managed]);
    // What it finds there counts as well.
    await read(60, ...both);
    await read(70);
    await read(70, ...both);
    expect(await missing(s)).toEqual([]);
  });
});

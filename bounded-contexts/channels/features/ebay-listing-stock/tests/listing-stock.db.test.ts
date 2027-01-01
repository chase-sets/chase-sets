import { beforeEach, describe, expect, it, vi } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import type { EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { createEbayListingStock, type ListedSlabPort } from "../api/runtime";
import { slabOptions, stockReadsPerDay } from "../domain/listing-stock";

const f = fixture("listing_stock");
const { gradingCompany, grade } = catalogSeedIds.dimensions;
const number = (card: number) => String(110_000_000_000 + card);
const certificate = (card: number) => String(70_000_000 + card);
const generous = {
  cooldownSeconds: 0,
  sellerChecksPerDay: 10000,
  appCallsPerDay: 1000000,
  callsPerCheck: 33,
  windowSeconds: 86400,
};
type Slab = Parameters<ListedSlabPort["addListedSlab"]>[0];
type Listing = { price: string; certificate: string; grade: string };

/** A connected seller with graded cards in their eBay listings, a finished listing check and an empty inventory. */
async function shop(cards: number) {
  const db = f.db();
  await db.query("TRUNCATE channels_connection_facts,channels_ebay_listing_census_reservations");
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
    "INSERT INTO channels_connection_facts (connection_id,account_id,provider_key,environment,status,updated_at," +
      "connection_stream_version) VALUES ($1,$2,'ebay','sandbox','active',now(),1)",
    [connectionId, owner],
  );
  const listings = new Map<string, Listing>();
  for (let card = 1; card <= cards; card++)
    listings.set(number(card), { price: "15.00", certificate: certificate(card), grade: "275022" });
  let reads = 0;
  const ebay = { fails: null as Error | null };
  const post: EbayPost = async () => {
    reads++;
    if (ebay.fails) throw ebay.fails;
    const shown = [...listings].map(([listingId, { price, certificate, grade }]) => ({
      listingId,
      listing: {
        __typename: "SingleSkuListing",
        listingId,
        marketplace: "EBAY_US",
        listingOnHoldPolicies: null,
        listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
        sellerProduct: {
          title: "Card " + certificate,
          itemCondition: {
            conditionDescriptors: [
              ["27501", ["275010"], null],
              ["27502", [grade], null],
              ["27503", null, certificate],
            ].map(([conditionDescriptorId, values, additionalInformation]) => ({
              conditionDescriptor: { conditionDescriptorId },
              conditionDescriptorValues:
                values && (values as string[]).map((conditionDescriptorValueId) => ({ conditionDescriptorValueId })),
              additionalInformation,
            })),
          },
        },
        items: [
          {
            sku: null,
            itemSellerProduct: null,
            itemTerms: {
              availability: { quantityAvailable: 1 },
              pricingTerms: { fixedPrice: { original: { value: price, currency: "USD" } } },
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
              listings: shown.length ? shown : null,
              pagination: shown.length ? { nextCursor: null, totalElements: shown.length } : null,
            },
          },
        },
      },
    };
  };
  /** The seller's last finished listing check, which saw these cards for sale. */
  const checked = (...seen: number[]) =>
    db.query(
      `INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state,result)
       SELECT binding_id,account_id,$1,'fence','complete',$2 FROM channels_ebay_seller_bindings WHERE current_connection_id=$1
       ON CONFLICT (binding_id) DO UPDATE SET result=$2`,
      [
        connectionId,
        JSON.stringify({
          rows: [],
          legacy: { rows: seen.map((card) => ({ certificate: certificate(card), title: "Card", quantity: 1 })) },
        }),
      ],
    );
  await checked(...Array.from({ length: cards }, (_, index) => index + 1));

  /** Inventory's side: one item per source, as its own tests prove. */
  const inventory = {
    items: new Map<string, Slab>(),
    known: [] as { gradingCompany: string; certificationNumber: string }[],
    calls: [] as string[],
    add: null as ((slab: Slab) => Promise<Awaited<ReturnType<ListedSlabPort["addListedSlab"]>> | null>) | null,
  };
  const slabs: ListedSlabPort = {
    readKnownSlabs: async ({ accountId }) => {
      expect(accountId).toBe(owner);
      return inventory.known;
    },
    listedSlabItemId: ({ source }) => "inv_" + source,
    addListedSlab: async (slab) => {
      inventory.calls.push(slab.certificationNumber);
      const other = await inventory.add?.(slab);
      if (other) return other;
      inventory.items.set(slab.source, slab);
      return { outcome: "added", itemId: "inv_" + slab.source, listingId: "lst_" + slab.source };
    },
  };
  const create = (change: Partial<Parameters<typeof createEbayListingStock>[0]> = {}) =>
    createEbayListingStock({
      db,
      ebayConnection: r.service,
      enabled: true,
      slabs,
      post,
      censusLimits: generous,
      ...change,
    });
  const service = create();
  const on = (shown: Awaited<ReturnType<typeof service.listingStock>>) => {
    if (!shown.enabled) throw new Error("expected this to be on");
    return shown;
  };
  const view = async (by = service) => on(await by.listingStock(target));
  const ask = async (value: unknown, by = service) => on(await by.listingStock(target, { value, context: context() }));
  const list = async () => {
    await ask({ intent: "read" });
    expect(await service.processStockLists()).toBe(1);
    const shown = await view();
    if (!shown.list) throw new Error("expected a list, not " + JSON.stringify(shown));
    return shown.list;
  };
  const order = (shown: Awaited<ReturnType<typeof list>>, cards: readonly number[], change = {}) => ({
    intent: "add",
    proof: shown.proof,
    storageLocationId: "storage-1",
    listings: cards.map((card) => {
      const chosen = shown.choices.find(({ listingId }) => listingId === number(card))!;
      return { key: chosen.key, catalogItemId: "cat_" + card, gradeId: chosen.grades[0]!.optionId };
    }),
    ...change,
  });
  /** Lets this much time pass since the list was asked for and read. */
  const pass = (seconds: number) =>
    db.query(
      "UPDATE channels_ebay_stock_runs SET asked_at=asked_at-make_interval(secs=>$1)," +
        "read_at=read_at-make_interval(secs=>$1),due_at=due_at-make_interval(secs=>$1)",
      [seconds],
    );
  const added = (shown: Awaited<ReturnType<typeof view>>) =>
    shown.results.map(({ listingId, added, reason }) => [listingId, added ? "added" : reason]);
  const harness = { target, listings, ebay, checked, inventory, create, service, view, ask, list, order, pass, added };
  return { db, ...r, ...harness, reads: () => reads };
}
const refused = (code: string) => expect.objectContaining({ code });

describe("inventory from the graded cards in a seller's eBay listings", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  beforeEach(() => warn.mockClear());

  it("adds the one listing the seller confirms, exactly as eBay showed it", async () => {
    const s = await shop(2);
    expect(await s.view()).toEqual({
      enabled: true,
      needs: null,
      stage: null,
      reason: null,
      list: null,
      storageLocationIds: ["storage-1"],
      photos: false,
      unfinished: 0,
      results: [],
    });
    expect(await s.ask({ intent: "read" })).toMatchObject({ stage: "reading", list: null });
    // Asking again while a list is on its way starts nothing new.
    await s.ask({ intent: "read" });
    expect(await s.service.processStockLists()).toBe(1);
    expect(await s.service.processStockLists()).toBe(0);
    expect(s.reads()).toBe(1);
    const { list } = await s.view();
    expect(list).toMatchObject({ total: 2, skipped: [] });
    // Nothing is added for a list alone.
    expect(s.inventory.calls).toEqual([]);

    const shown = await s.ask(s.order(list!, [2]));
    const source = "ebay:sandbox:" + number(2);
    expect([...s.inventory.items.values()]).toEqual([
      {
        accountId: owner,
        source,
        catalogItemId: "cat_2",
        selectedOptions: slabOptions(gradingCompany.optionIds.psa, grade.optionIds.mint9),
        certificationNumber: certificate(2),
        storageLocationId: "storage-1",
        priceUsd: "15.00",
        confirmedAt: expect.any(Date),
      },
    ]);
    expect(shown).toMatchObject({ stage: "ready", unfinished: 0 });
    expect(shown.results).toEqual([
      {
        listingId: number(2),
        title: "Card " + certificate(2),
        certificate: certificate(2),
        added: true,
        reason: null,
        itemId: "inv_" + source,
        draftId: "lst_" + source,
      },
    ]);
    // The rest can still be added from the same list, and eBay was not asked again.
    expect(shown.list!.choices.map(({ listingId }) => listingId)).toEqual([number(1)]);
    expect(s.added(await s.ask(s.order(list!, [1])))).toEqual([
      [number(1), "added"],
      [number(2), "added"],
    ]);
    expect(s.reads()).toBe(1);
  });

  it("knows which eBay listing a card comes from before the card is in stock", async () => {
    const s = await shop(1);
    const list = await s.list();
    const origins = async () =>
      (await s.db.query("SELECT item_id,external_listing_id FROM channels_ebay_card_origins")).rows;
    const known = [{ item_id: "inv_ebay:sandbox:" + number(1), external_listing_id: number(1) }];
    const before: unknown[] = [];
    s.inventory.add = async () => {
      before.push(await origins());
      // Inventory has it, and its answer is lost.
      throw new Error("gone");
    };
    expect(await s.ask(s.order(list, [1]))).toMatchObject({ unfinished: 1 });
    expect(before).toEqual([known]);
    expect(await origins()).toEqual(known);
    s.inventory.add = null;
    expect(await s.ask({ intent: "finish" })).toMatchObject({ unfinished: 0 });
    expect(await origins()).toEqual(known);
  });

  it("adds 25 at once and keeps every other result when one is refused", async () => {
    const s = await shop(26);
    const list = await s.list();
    s.inventory.add = async ({ certificationNumber }) =>
      certificationNumber === certificate(13) ? { outcome: "refused", reason: "card" } : null;
    const cards = Array.from({ length: 25 }, (_, index) => index + 1);
    const shown = await s.ask(s.order(list, cards));
    expect(shown.unfinished).toBe(0);
    expect(s.added(shown)).toEqual(cards.map((card) => [number(card), card === 13 ? "card" : "added"]));
    // The refused one can be chosen again, with another card.
    expect(shown.list!.choices.map(({ listingId }) => listingId)).toEqual([number(13), number(26)]);
    s.inventory.add = null;
    expect(s.added(await s.ask(s.order(list, [13])))[0]).toEqual([number(13), "added"]);
  });

  it("names the item of a card that is sold out, and does not say it was added", async () => {
    const s = await shop(1);
    const list = await s.list();
    s.inventory.add = async () => ({ outcome: "refused", reason: "sold-out", itemId: "inv_old" });
    const shown = await s.ask(s.order(list, [1]));
    expect(shown.results).toMatchObject([{ added: false, reason: "sold-out", itemId: "inv_old", draftId: null }]);
    // Another answer later leaves nothing of this one.
    s.inventory.add = async () => ({ outcome: "refused", reason: "location" });
    expect((await s.ask(s.order(list, [1]))).results).toMatchObject([{ reason: "location", itemId: null }]);
  });

  it("tells inventory when the seller confirmed, also when it goes on later", async () => {
    const s = await shop(1);
    const list = await s.list();
    const confirmed: Date[] = [];
    s.inventory.add = async ({ confirmedAt }) => {
      confirmed.push(confirmedAt);
      if (confirmed.length === 1) throw new Error("synthetic lost answer");
      return null;
    };
    await s.ask(s.order(list, [1]));
    await s.ask({ intent: "finish" });
    expect(confirmed).toEqual([expect.any(Date), confirmed[0]]);
  });

  it("keeps what was added when one listing fails, and goes on with it when asked", async () => {
    const s = await shop(3);
    const list = await s.list();
    s.inventory.add = async ({ certificationNumber }) => {
      if (certificationNumber === certificate(2)) throw new Error("synthetic database failure");
      return null;
    };
    const shown = await s.ask(s.order(list, [1, 2, 3]));
    expect(shown.unfinished).toBe(1);
    expect(s.added(shown)).toEqual([
      [number(1), "added"],
      [number(3), "added"],
    ]);
    // A listing that waits is not offered a second time.
    expect(shown.list!.choices).toEqual([]);
    expect(warn).toHaveBeenCalledWith("[channels] a card from an eBay listing was not added to inventory", {
      connectionId: s.target.connectionId,
      listingId: number(2),
      error: "Error",
    });
    s.inventory.add = null;
    s.inventory.calls.length = 0;
    const done = await s.ask({ intent: "finish" });
    expect(done.unfinished).toBe(0);
    expect(s.inventory.calls).toEqual([certificate(2)]);
    expect(s.inventory.items.size).toBe(3);
  });

  it("stops when its time is up, shows what it did and goes on from there", async () => {
    const s = await shop(4);
    const list = await s.list();
    const slow = s.create({ addMs: 40 });
    s.inventory.add = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return null;
    };
    const first = await s.ask(s.order(list, [1, 2, 3, 4]), slow);
    expect(first.results.length).toBeGreaterThan(0);
    expect(first.unfinished).toBeGreaterThan(0);
    expect(first.results.length + first.unfinished).toBe(4);
    const done = await s.ask({ intent: "finish" });
    expect(done.unfinished).toBe(0);
    expect(s.inventory.calls).toEqual([1, 2, 3, 4].map(certificate));
  });

  it("adds nothing twice when a confirmation is sent again", async () => {
    const s = await shop(2);
    const list = await s.list();
    await s.ask(s.order(list, [1]));
    const again = await s.ask(s.order(list, [1, 2]));
    expect(s.inventory.calls).toEqual([certificate(1), certificate(2)]);
    expect(again.results.every(({ added }) => added)).toBe(true);
    expect(again.results).toHaveLength(2);
  });

  it("offers no certificate inventory has already, however it is written there", async () => {
    const s = await shop(3);
    s.inventory.known = [
      { gradingCompany: "psa", certificationNumber: " " + certificate(1) },
      { gradingCompany: "CGC", certificationNumber: certificate(2) },
    ];
    const list = await s.list();
    expect(list.choices.map(({ listingId }) => listingId)).toEqual([number(2), number(3)]);
    expect(list.skipped).toEqual([{ reason: "in-inventory", count: 1, titles: ["Card " + certificate(1)] }]);
  });

  it("asks for a listing check first, and adds only what that check saw for sale", async () => {
    const s = await shop(2);
    await s.checked(1);
    const list = await s.list();
    expect(list.choices.map(({ listingId }) => listingId)).toEqual([number(1)]);
    expect(list.skipped).toEqual([{ reason: "unchecked", count: 1, titles: ["Card " + certificate(2)] }]);
    const order = s.order(list, [1]);
    // A check that ends in between and no longer sees the card counts.
    await s.checked(2);
    expect(s.added(await s.ask(order))).toEqual([[number(1), "unchecked"]]);
    expect(s.inventory.calls).toEqual([]);
    await s.db.query("DELETE FROM channels_ebay_listing_checks");
    expect(await s.view()).toMatchObject({ needs: "check", list: { choices: [], total: 0 } });
    await expect(s.ask(order)).rejects.toEqual(refused("generation-conflict"));
  });

  it("adds nothing from a list that is an hour old, was replaced or names something else", async () => {
    const s = await shop(2);
    const list = await s.list();
    const order = s.order(list, [1]);
    await expect(s.ask({ ...order, storageLocationId: "storage-2" })).rejects.toEqual(refused("invalid-selection"));
    await expect(
      s.ask({ ...order, listings: [{ ...order.listings[0], gradeId: grade.optionIds.pristine10 }] }),
    ).rejects.toEqual(refused("invalid-selection"));
    await expect(
      s.ask({ ...order, listings: [order.listings[0], { ...order.listings[0], key: "b".repeat(64) }] }),
    ).rejects.toEqual(refused("invalid-selection"));
    s.listings.get(number(1))!.price = "16.00";
    await s.list();
    await expect(s.ask(order)).rejects.toEqual(refused("generation-conflict"));
    const current = s.order((await s.view()).list!, [1]);
    await s.pass(3601);
    expect(await s.view()).toMatchObject({ stage: "expired", list: null });
    await expect(s.ask(current)).rejects.toEqual(refused("generation-conflict"));
    await expect(s.ask({ intent: "finish" })).rejects.toEqual(refused("generation-conflict"));
    expect(s.inventory.calls).toEqual([]);
    expect((await s.view()).unfinished).toBe(0);
  });

  it("forgets a listing that still waited when the seller reads a new list, and keeps the results", async () => {
    const s = await shop(2);
    const list = await s.list();
    s.inventory.add = async ({ certificationNumber }) => {
      if (certificationNumber === certificate(2)) throw new Error("synthetic");
      return null;
    };
    expect((await s.ask(s.order(list, [1, 2]))).unfinished).toBe(1);
    const again = await s.list();
    expect(again.choices.map(({ listingId }) => listingId)).toEqual([number(2)]);
    expect(await s.view()).toMatchObject({ unfinished: 0, results: [{ listingId: number(1), added: true }] });
  });

  it("tries a read that failed again, and says so when it keeps failing", async () => {
    const s = await shop(1);
    s.ebay.fails = new TypeError("synthetic network failure");
    await s.ask({ intent: "read" });
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await s.view()).toMatchObject({ stage: "reading" });
      expect(await s.service.processStockLists()).toBe(1);
      await s.pass(20);
    }
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "incomplete" });
    s.ebay.fails = null;
    expect((await s.list()).total).toBe(1);
  });

  it("reads a seller's listings only so often in a day", async () => {
    const s = await shop(1);
    // Short reads go on past the day's number; once they have cost many calls, they stop at it.
    for (let read = 0; read <= stockReadsPerDay; read++) await s.list();
    await s.db.query("UPDATE channels_ebay_listing_census_reservations SET calls=10,used=10");
    await s.ask({ intent: "read" });
    expect(await s.service.processStockLists()).toBe(1);
    expect(await s.view()).toMatchObject({ stage: "failed", reason: "seller-daily" });
    expect(s.reads()).toBe(stockReadsPerDay + 1);
  });

  it("does nothing where the setting is off, for another account or without access to the listings", async () => {
    const s = await shop(1);
    for (const off of [s.create({ enabled: false }), s.create({ slabs: undefined })]) {
      expect(await off.listingStock(s.target)).toEqual({ enabled: false });
      await expect(off.listingStock(s.target, { value: { intent: "read" }, context: context() })).rejects.toEqual(
        refused("unavailable"),
      );
    }
    await s.ask({ intent: "read" });
    expect(await s.create({ enabled: false }).processStockLists()).toBe(0);
    expect(s.reads()).toBe(0);
    await expect(
      s.service.listingStock(s.target, { value: { intent: "read" }, context: context("acc_other") }),
    ).rejects.toEqual(refused("invalid-selection"));
    await expect(s.service.listingStock({ ...s.target, accountId: "acc_other" })).rejects.toThrow();
    await s.db.query("UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'listingCensus'");
    expect(await s.view()).toMatchObject({ needs: "access" });
    await expect(s.ask({ intent: "read" })).rejects.toEqual(refused("read-only"));
  });

  it("removes a list and its results once the connection has ended, and old results after 90 days", async () => {
    const s = await shop(2);
    await s.ask(s.order(await s.list(), [1, 2]));
    await s.db.query("UPDATE channels_ebay_listing_stock SET asked_at=now()-interval '91 days' WHERE listing_id=$1", [
      number(1),
    ]);
    const kept = async () =>
      (
        await s.db.query<{ runs: number; stock: number }>(
          "SELECT (SELECT count(*)::integer FROM channels_ebay_stock_runs) AS runs," +
            "(SELECT count(*)::integer FROM channels_ebay_listing_stock) AS stock",
        )
      ).rows[0];
    await s.create().processStockLists();
    expect(await kept()).toEqual({ runs: 1, stock: 1 });
    await s.feed.disconnectChannelConnection(s.target, context());
    // Also where the setting was turned off in the meantime.
    await s.create({ enabled: false }).processStockLists();
    expect(await kept()).toEqual({ runs: 0, stock: 0 });
  });
});

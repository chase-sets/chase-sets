import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { createEbayListingPhotos, type DraftPhotoPort, type DraftPhotosView } from "../api/runtime";
import type { PictureAnswer } from "../api/pictures";
import { maximumPhotoCards, photoReadsPerDay } from "../domain/listing-photos";
import { requestPhotosWithCards } from "../read-model/store";
import { ebayListingPhotosWaitingSql } from "../read-model/waiting-photos";

const f = fixture("listing_photos");
const number = (card: number) => String(110_000_000_000 + card);
const draftOf = (card: number) => "lst_" + card;
const address = (card: number, picture: number) => `https://i.ebayimg.com/images/g/c${card}p${picture}/s-l500.jpg`;
const generous = {
  cooldownSeconds: 0,
  sellerChecksPerDay: 10000,
  appCallsPerDay: 1000000,
  callsPerCheck: 33,
  windowSeconds: 86400,
};
type Draft = {
  slab?: [company: string, number: string | null];
  open: boolean;
  room: number;
  photos: { photoId: string; side: string | null; body: string }[];
};

/** A connected seller with cards from their eBay listings in inventory, each with a draft and two photos on eBay. */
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

  const listed = new Map<string, string[]>();
  const drafts = new Map<string, Draft>();
  /** A card from this listing, which is in inventory unless `status` says otherwise. */
  const stock = (card: number, status: "waiting" | "added" = "added") =>
    db.query(
      `INSERT INTO channels_ebay_listing_stock (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
         storage_location_id,status,item_id,draft_id,position)
       VALUES ($1,$2,$3,$4,'ci_1','opt_1','storage-1',$5,$6,$7,$8)
       ON CONFLICT (connection_id,listing_id) DO UPDATE SET status=$5,item_id=$6,draft_id=$7`,
      [
        connectionId,
        number(card),
        owner,
        JSON.stringify({ listingId: number(card), title: "Card " + card, certificate: "C" + card }),
        status,
        ...(status === "added" ? ["inv_" + card, draftOf(card)] : [null, null]),
        card,
      ],
    );
  for (let card = 1; card <= cards; card++) {
    await stock(card);
    listed.set(number(card), [address(card, 1), address(card, 2)]);
    drafts.set(draftOf(card), { open: true, room: 24, photos: [] });
  }

  const asked: string[][] = [];
  const ebay = { fails: null as Error | null, status: 200 };
  const post: EbayPost = async (_url, _token, body) => {
    const { listingIds } = (body as { variables: { input: { filters: { listingIds: string[] } } } }).variables.input
      .filters;
    asked.push(listingIds);
    if (ebay.fails) throw ebay.fails;
    const listings = listingIds
      .filter((listingId) => listed.has(listingId))
      .map((listingId) => ({
        listingId,
        listing: {
          __typename: "SingleSkuListing",
          sellerProduct: { images: listed.get(listingId)!.map((ebayImageUrl, order) => ({ ebayImageUrl, order })) },
        },
      }));
    return {
      status: ebay.status,
      body: { data: { sellerListingSearch: { activeListings: { __typename: "SellerListings", listings } } } },
    };
  };
  /** What eBay's picture server answers for an address, where it is not simply the picture. */
  const answers = new Map<string, PictureAnswer>();
  const fetched: string[] = [];
  const fetchPicture = async ({ href }: URL): Promise<PictureAnswer> => {
    fetched.push(href);
    return answers.get(href) ?? { body: new TextEncoder().encode(href), contentType: "image/jpeg" };
  };

  /** Marketplace's side, as its own tests prove it: one photo per picture, and only in the seller's open drafts. */
  const contexts: unknown[] = [];
  const port = { add: null as ((listingId: string) => Awaited<ReturnType<DraftPhotoPort["addPhoto"]>> | null) | null };
  const view = ({ open, room, photos }: Draft): DraftPhotosView => ({
    open,
    room: room - photos.length,
    confirmed: ["front", "back"].every((side) => photos.some((photo) => photo.side === side)),
    photos: photos.map(({ photoId, side }) => ({ photoId, side, url: null, largeUrl: null })),
  });
  const draftPhotos: DraftPhotoPort = {
    readDrafts: async ({ accountId, listingIds }) =>
      new Map(
        accountId === owner
          ? listingIds.flatMap((listingId): [string, DraftPhotosView][] => {
              const draft = drafts.get(listingId);
              return draft ? [[listingId, view(draft)]] : [];
            })
          : [],
      ),
    readLimit: async () => 1000,
    addPhoto: async ({ accountId, listingId, body, isCard }, by) => {
      const other = port.add?.(listingId);
      if (other) return other;
      const draft = drafts.get(listingId);
      if (accountId !== owner || !draft?.open) return { outcome: "closed" };
      const [gradingCompany, certificationNumber] = draft.slab ?? [];
      if (isCard && !isCard(gradingCompany ? { gradingCompany, certificationNumber: certificationNumber! } : null))
        return { outcome: "other-card" };
      contexts.push(by);
      const picture = new TextDecoder().decode(body);
      const known = draft.photos.find((photo) => photo.body === picture);
      if (known) return { outcome: "known", photoId: known.photoId };
      if (draft.photos.length >= draft.room) return { outcome: "full" };
      const photoId = createId("lpho");
      draft.photos.push({ photoId, side: null, body: picture });
      return { outcome: "added", photoId };
    },
    confirmPhotos: async ({ listingId, front, back }) => {
      const draft = drafts.get(listingId);
      if (!draft?.open) return { outcome: "closed" };
      if (![front, back].every((id) => draft.photos.some(({ photoId }) => photoId === id)))
        return { outcome: "changed" };
      for (const photo of draft.photos)
        photo.side = photo.photoId === front ? "front" : photo.photoId === back ? "back" : null;
      return { outcome: "confirmed" };
    },
  };
  const create = (change: Partial<Parameters<typeof createEbayListingPhotos>[0]> = {}) =>
    createEbayListingPhotos({
      db,
      ebayConnection: r.service,
      enabled: true,
      drafts: draftPhotos,
      post,
      fetchPicture,
      censusLimits: generous,
      ...change,
    });
  const service = create();
  const on = (shown: Awaited<ReturnType<typeof service.listingPhotos>>) => {
    if (!shown.enabled) throw new Error("expected this to be on");
    return shown;
  };
  const shown = async (page = 1) => on(await service.listingPhotos(target, page));
  const by = context();
  const ask = async (value: unknown) => on(await service.listingPhotos(target, 1, { value, context: by }));
  const bring = (...cards: number[]) => ask({ intent: "bring", listingIds: cards.map(number) });
  /** Lets the cards that wait for another try have it now. */
  const later = () =>
    db.query("UPDATE channels_ebay_listing_photos SET due_at=now()-interval '1 second' WHERE due_at IS NOT NULL");
  const run = () => service.processListingPhotos();
  const card = async (wanted: number) => (await shown()).cards.find(({ listingId }) => listingId === number(wanted))!;
  const world = { target, stock, listed, drafts, ebay, answers, asked, fetched, contexts, port, by, draftPhotos };
  return { db, ...r, ...world, create, service, shown, ask, bring, later, run, card };
}
const refused = (code: string) => expect.objectContaining({ code });

describe("the photos of a seller's eBay listings in the drafts of the same cards", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  beforeEach(() => warn.mockClear());

  it("brings both photos of a card in, under the name of the seller who asked, and publishes nothing", async () => {
    const s = await shop(2);
    expect(await s.card(1)).toEqual({
      listingId: number(1),
      title: "Card 1",
      certificate: "C1",
      draftId: draftOf(1),
      listOld: false,
      status: "none",
      reason: null,
      missed: [],
      leftOut: 0,
      draft: { open: true, room: 24, confirmed: false, photos: [] },
    });
    // Nothing is read until the seller asks.
    expect(await s.run()).toBe(0);
    expect((await s.bring(1)).cards.find(({ listingId }) => listingId === number(1))).toMatchObject({
      status: "waiting",
    });
    expect(await s.run()).toBe(1);
    expect(await s.run()).toBe(0);
    expect(s.asked).toEqual([[number(1)]]);
    expect(await s.card(1)).toMatchObject({
      status: "done",
      missed: [],
      leftOut: 0,
      draft: { room: 22, confirmed: false },
    });
    expect(s.drafts.get(draftOf(1))!.photos.map(({ body }) => body)).toEqual([address(1, 1), address(1, 2)]);
    expect(s.contexts).toEqual([s.by, s.by]);
    expect(s.drafts.get(draftOf(2))!.photos).toEqual([]);
  });

  it("uses the one open listing of the card's item when Marketplace made no draft", async () => {
    const s = await shop(2);
    await s.db.query("TRUNCATE channels_listing_publication_facts");
    const list = (listingId: string, card: number, { account = owner, status = "draft" } = {}) =>
      s.db.query(
        `INSERT INTO channels_listing_publication_facts (listing_id,account_id,inventory_item_id,catalog_item_id,
           quantity_cap,selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
         VALUES ($1,$2,$3,'ci_1',1,'[]','',$4,now(),1) ON CONFLICT (listing_id) DO UPDATE SET listing_status=$4`,
        [listingId, account, "inv_" + card, status],
      );
    s.drafts.delete(draftOf(1));
    s.drafts.set("lst_own", { open: true, room: 24, photos: [] });
    await s.bring(1);
    await s.run();
    expect(await s.card(1)).toMatchObject({ draftId: draftOf(1), draft: null, status: "waiting" });
    expect(s.asked).toEqual([]);

    // The seller creates the listing themselves, so the next try finds it. Others with the item do not count.
    await list("lst_own", 1);
    await list("lst_removed", 1, { status: "withdrawn" });
    await list("lst_theirs", 1, { account: "acc_other" });
    await list("lst_2_own", 2, { status: "withdrawn" });
    expect(await s.card(1)).toMatchObject({ draftId: "lst_own", draft: { open: true } });
    expect(await s.card(2)).toMatchObject({ draftId: draftOf(2) });
    await s.later();
    await s.run();
    expect(await s.card(1)).toMatchObject({ draftId: "lst_own", status: "done", missed: [] });
    const { photos } = s.drafts.get("lst_own")!;
    expect(photos.map(({ body }) => body)).toEqual([address(1, 1), address(1, 2)]);
    const [front, back] = photos.map(({ photoId }) => photoId);
    expect(await s.ask({ intent: "confirm", cards: [{ listingId: number(1), front, back }] })).toMatchObject({
      unsaved: [],
    });

    // With two, neither is meant more than the other.
    await list("lst_second", 1, { status: "paused" });
    expect(await s.card(1)).toMatchObject({ draftId: draftOf(1) });
  });

  describe("for a slab added on its own, which the list of slabs never added", () => {
    const slab = "6037232123";
    type Change = { account?: string; status?: string; slab?: object | null };

    /** An eBay listing in the seller's last list, and one draft here with the same grading company and number. */
    async function single() {
      const s = await shop(1);
      const list = (card: number) =>
        s.db.query(
          `INSERT INTO channels_ebay_stock_runs (connection_id,account_id,stage,list,read_at)
           VALUES ($1,$2,'ready',$3,now()) ON CONFLICT (connection_id) DO UPDATE SET list=$3`,
          [
            s.target.connectionId,
            owner,
            JSON.stringify({
              choices: [
                {
                  listingId: number(card),
                  title: "Card " + card,
                  company: "CGC",
                  certificate: slab,
                  grades: [{ optionId: "opt_9", label: "Mint 9" }],
                },
              ],
            }),
          ],
        );
      const listing = (listingId: string, { account = owner, status = "draft", slab: other = {} }: Change = {}) =>
        s.db.query(
          `INSERT INTO channels_listing_publication_facts (listing_id,account_id,inventory_item_id,catalog_item_id,
             quantity_cap,selected_options,selected_option_key,listing_status,graded_card,updated_at,listing_stream_version)
           VALUES ($1,$2,$3,'ci_1',1,'[]','',$4,$5,now(),1) ON CONFLICT (listing_id) DO UPDATE SET listing_status=$4`,
          [
            listingId,
            account,
            "inv_" + listingId,
            status,
            other &&
              JSON.stringify({ gradingCompany: "cgc", grade: "Mint 9", certificationNumber: "#6037 232123", ...other }),
          ],
        );
      await s.db.query("TRUNCATE channels_listing_publication_facts");
      await list(9);
      await listing("lst_goodra");
      s.listed.set(number(9), [address(9, 1), address(9, 2)]);
      s.drafts.set("lst_goodra", { slab: ["cgc", "#6037 232123"], open: true, room: 24, photos: [] });
      const ids = async () => (await s.shown()).cards.map(({ listingId }) => listingId);
      return { ...s, list, listing, ids };
    }

    it("offers its draft and brings its photos in", async () => {
      const s = await single();
      expect(await s.card(9)).toMatchObject({ draftId: "lst_goodra", certificate: slab, status: "none" });
      expect(await s.ids()).toEqual([number(9), number(1)]);
      await s.bring(9, 1);
      expect(await s.run()).toBe(2);
      expect(await s.card(9)).toMatchObject({ status: "done", missed: [] });
      const { photos } = s.drafts.get("lst_goodra")!;
      expect(photos.map(({ body }) => body)).toEqual([address(9, 1), address(9, 2)]);
      expect(s.drafts.get(draftOf(1))!.photos.map(({ body }) => body)).toEqual([address(1, 1), address(1, 2)]);
      const [front, back] = photos.map(({ photoId }) => photoId);
      expect(await s.ask({ intent: "confirm", cards: [{ listingId: number(9), front, back }] })).toMatchObject({
        unsaved: [],
      });
    });

    it("offers nothing without exactly one listing here, a draft, with the same company, number and grade", async () => {
      const s = await single();
      await s.listing("lst_other");
      expect(await s.ids()).toEqual([number(1)]);
      await expect(s.bring(9)).rejects.toEqual(refused("invalid-selection"));
      await s.listing("lst_other", { status: "active" });
      expect(await s.ids()).toEqual([number(1)]);
      const changes: Change[] = [
        { account: "acc_other" },
        { status: "active" },
        { slab: { gradingCompany: "PSA" } },
        { slab: { gradingCompany: null } },
        { slab: { certificationNumber: null } },
        { slab: { grade: "Mint 9.5" } },
        { slab: { grade: null } },
        { slab: null },
      ];
      for (const change of changes) {
        await s.db.query("TRUNCATE channels_listing_publication_facts");
        await s.listing("lst_goodra", change);
        expect(await s.ids(), JSON.stringify(change)).toEqual([number(1)]);
      }
      // Another seller's draft with the same number changes nothing, and neither does a withdrawn listing.
      await s.db.query("TRUNCATE channels_listing_publication_facts");
      await s.listing("lst_goodra");
      await s.listing("lst_theirs", { account: "acc_other" });
      await s.listing("lst_gone", { status: "withdrawn" });
      expect(await s.ids()).toEqual([number(9), number(1)]);
    });

    it("shows a card once, with the draft the list gave it", async () => {
      const s = await single();
      await s.stock(9, "waiting");
      expect(await s.ids()).toEqual([number(1)]);
      await s.stock(9);
      const { cards } = await s.shown();
      expect(cards.filter(({ listingId }) => listingId === number(9))).toMatchObject([{ draftId: draftOf(9) }]);
      // The same slab is on eBay again under another number, and its draft already belongs to the first.
      await s.list(8);
      await s.listing("lst_goodra", { status: "withdrawn" });
      await s.listing(draftOf(9));
      expect(await s.ids()).not.toContain(number(8));
    });

    /** The card came in with the list and its draft was removed, so the seller added it again by hand with another grade. */
    async function addedAgain() {
      const s = await single();
      await s.stock(9);
      await s.db.query("UPDATE channels_ebay_listing_stock SET listing=listing||$1 WHERE listing_id=$2", [
        JSON.stringify({ company: "CGC", certificate: slab }),
        number(9),
      ]);
      await s.db.query("TRUNCATE channels_listing_publication_facts");
      await s.listing(draftOf(9));
      s.drafts.set(draftOf(9), { open: true, room: 24, photos: [] });
      const remove = async () => {
        await s.listing(draftOf(9), { status: "withdrawn" });
        s.drafts.get(draftOf(9))!.open = false;
      };
      const again = () => s.listing("lst_goodra", { slab: { grade: "Mint+ 9.5" } });
      return { ...s, remove, again };
    }

    it("offers the photos of a card again when its draft was removed and the same slab has a new one", async () => {
      const s = await addedAgain();
      await s.bring(9);
      await s.run();
      const first = [...s.drafts.get(draftOf(9))!.photos];
      expect(await s.card(9)).toMatchObject({ draftId: draftOf(9), status: "done" });
      await s.remove();
      expect(await s.card(9)).toMatchObject({ draftId: draftOf(9), draft: { open: false } });

      // However old the list is: the card is known from the day it was added.
      await s.again();
      await s.db.query("UPDATE channels_ebay_stock_runs SET read_at=now()-interval '2 days'");
      expect(await s.ids()).toEqual([number(9), number(1)]);
      expect(await s.card(9)).toMatchObject({
        draftId: "lst_goodra",
        certificate: slab,
        listOld: false,
        status: "none",
        missed: [],
        draft: { open: true, photos: [] },
      });
      await s.bring(9, 1);
      expect(await s.card(9)).toMatchObject({ draftId: "lst_goodra", status: "waiting" });
      expect(await s.run()).toBe(2);
      expect(await s.card(9)).toMatchObject({ draftId: "lst_goodra", status: "done", missed: [] });
      const { photos } = s.drafts.get("lst_goodra")!;
      expect(photos.map(({ body }) => body)).toEqual([address(9, 1), address(9, 2)]);
      expect(s.drafts.get(draftOf(9))!.photos).toEqual(first);
      const [front, back] = photos.map(({ photoId }) => photoId);
      expect(await s.ask({ intent: "confirm", cards: [{ listingId: number(9), front, back }] })).toMatchObject({
        unsaved: [],
      });
    });

    it("adds nothing once the seller gave the draft another number, before Channels knows it", async () => {
      const s = await single();
      await s.bring(9);
      const draft = s.drafts.get("lst_goodra")!;
      for (const number of ["6037232124", null]) {
        draft.slab = ["CGC", number];
        await s.later();
        await s.run();
        expect(draft.photos).toEqual([]);
        expect(await s.card(9)).toMatchObject({ status: "waiting" });
      }
      draft.slab = ["CGC", slab];
      await s.later();
      await s.run();
      expect(draft.photos).toHaveLength(2);
    });

    it("keeps to the first draft while it is there, and to neither when two others have the number", async () => {
      const s = await addedAgain();
      await s.again();
      expect(await s.card(9)).toMatchObject({ draftId: draftOf(9) });
      await s.remove();
      await s.listing("lst_other");
      expect(await s.card(9)).toMatchObject({ draftId: draftOf(9), draft: { open: false } });
      await s.listing("lst_other", { status: "withdrawn" });
      expect(await s.card(9)).toMatchObject({ draftId: "lst_goodra" });
      // It was asked for the new draft, which is then no longer the only one.
      await s.bring(9);
      await s.listing("lst_other", { status: "active" });
      await s.run();
      expect(s.drafts.get("lst_goodra")!.photos).toEqual([]);
      expect(s.asked).toEqual([]);
    });

    it("offers an eBay listing for a new draft of another grade when a removed one here had eBay's grade", async () => {
      const s = await single();
      await s.listing("lst_goodra", { status: "withdrawn" });
      await s.listing("lst_second", { slab: { grade: "Mint+ 9.5" } });
      expect(await s.card(9)).toMatchObject({ draftId: "lst_second", status: "none" });
      // The same slab was listed on eBay a second time, and its first listing was added with the list.
      await s.stock(9);
      await s.db.query(
        "UPDATE channels_ebay_listing_stock SET listing=listing||$1,draft_id='lst_goodra' WHERE listing_id=$2",
        [JSON.stringify({ company: "CGC", certificate: slab }), number(9)],
      );
      await s.list(8);
      const { cards } = await s.shown();
      expect(cards.filter(({ draftId }) => draftId === "lst_second")).toMatchObject([{ listingId: number(8) }]);
      expect(cards.filter(({ listingId }) => listingId === number(9))).toMatchObject([{ draftId: "lst_goodra" }]);
    });

    it("adds nothing to a draft that was published, or lost its match, after the seller asked", async () => {
      const s = await single();
      await s.bring(9);
      s.drafts.get("lst_goodra")!.open = false;
      await s.run();
      const { rows } = await s.db.query("SELECT status,reason FROM channels_ebay_listing_photos");
      expect(rows).toEqual([{ status: "failed", reason: "closed" }]);
      s.drafts.get("lst_goodra")!.open = true;
      await s.bring(9);
      await s.listing("lst_other");
      expect(await s.run()).toBe(1);
      expect(s.drafts.get("lst_goodra")!.photos).toEqual([]);
      // Neither cost a read of eBay.
      expect([s.asked, s.fetched]).toEqual([[], []]);
    });

    it("takes no request from a list older than an hour, and goes on with what was asked before", async () => {
      const s = await single();
      const age = (minutes: number) =>
        s.db.query("UPDATE channels_ebay_stock_runs SET read_at=now()-make_interval(mins=>$1)", [minutes]);
      await age(61);
      expect(await s.card(9)).toMatchObject({ listOld: true, status: "none" });
      expect(await s.card(1)).toMatchObject({ listOld: false });
      await expect(s.bring(9)).rejects.toEqual(refused("invalid-selection"));
      await expect(s.bring(1, 9)).rejects.toEqual(refused("invalid-selection"));
      expect(await s.run()).toBe(0);
      await age(59);
      expect(await s.card(9)).toMatchObject({ listOld: false });
      await s.bring(9);
      await age(61);
      await s.run();
      expect(await s.card(9)).toMatchObject({ listOld: true, status: "done" });
      const [front, back] = s.drafts.get("lst_goodra")!.photos.map(({ photoId }) => photoId);
      expect(await s.ask({ intent: "confirm", cards: [{ listingId: number(9), front, back }] })).toMatchObject({
        unsaved: [],
      });
    });

    it("needs one database connection to ask, for cards from the list too", async () => {
      const s = await single();
      const url = new URL(process.env.TEST_DATABASE_URL!);
      const { rows } = await s.db.query<{ name: string }>("SELECT current_database() AS name");
      url.pathname = "/" + rows[0]!.name;
      const db = createPgPool(url.toString(), { max: 1, connectionTimeoutMillis: 3_000 });
      try {
        const value = { intent: "bring", listingIds: [number(9), number(1)] };
        const service = s.create({ db, ebayConnection: f.runtime({ db }).service });
        await service.listingPhotos(s.target, 1, { value, context: s.by });
      } finally {
        await closeMultiContextTestPools({ channels: db });
      }
      expect(await s.card(9)).toMatchObject({ status: "waiting" });
      expect(await s.card(1)).toMatchObject({ status: "waiting" });
    });

    it("is found by the worker's question when it is the only card waiting, and left alone by the one for old rows", async () => {
      const s = await single();
      const waiting = async (enabled: boolean, sql = ebayListingPhotosWaitingSql) =>
        (await s.db.query(sql, [enabled])).rows.length > 0;
      // Old rows are looked for in a few seconds of every ten minutes, so the clock is left out here.
      const window = "extract(epoch FROM now())::bigint % 600 < 5";
      expect(ebayListingPhotosWaitingSql).toContain(window);
      const always = ebayListingPhotosWaitingSql.replace(window, "true");
      const never = ebayListingPhotosWaitingSql.replace(window, "false");
      expect(await waiting(true, never)).toBe(false);
      await s.bring(9);
      const { rows } = await s.db.query("SELECT listing_id,draft_id FROM channels_ebay_listing_photos");
      expect(rows).toEqual([{ listing_id: number(9), draft_id: "lst_goodra" }]);
      expect(await waiting(true)).toBe(true);
      expect(await waiting(true, never)).toBe(true);
      expect(await waiting(false, always)).toBe(false);
      expect(await s.run()).toBe(1);
      expect(await s.card(9)).toMatchObject({ status: "done" });
      expect(await waiting(true, always)).toBe(false);
      await s.db.query("UPDATE channels_ebay_listing_photos SET draft_id=NULL");
      expect(await waiting(false, always)).toBe(true);
    });

    it("keeps its request, and can be asked again after an older worker removed it", async () => {
      const s = await single();
      await s.bring(9);
      // Off, the job only removes what is no longer kept.
      await s.create({ enabled: false }).processListingPhotos();
      expect(await s.card(9)).toMatchObject({ status: "waiting" });
      await s.db.query(`DELETE FROM channels_ebay_listing_photos photos WHERE NOT EXISTS (SELECT 1
        FROM channels_ebay_listing_stock stock WHERE stock.listing_id=photos.listing_id)`);
      expect(await s.card(9)).toMatchObject({ status: "none" });
      await s.bring(9);
      await s.run();
      expect(await s.card(9)).toMatchObject({ status: "done" });
    });
  });

  it("brings the photos of 25 cards in with one read of eBay", async () => {
    const s = await shop(maximumPhotoCards + 1);
    const cards = Array.from({ length: maximumPhotoCards }, (_, index) => index + 1);
    await s.bring(...cards);
    expect(await s.run()).toBe(maximumPhotoCards);
    expect(s.asked).toHaveLength(1);
    expect(cards.every((card) => s.drafts.get(draftOf(card))!.photos.length === 2)).toBe(true);
    expect(await s.shown()).toMatchObject({ total: maximumPhotoCards + 1, page: 1, pages: 2 });
    expect((await s.shown(2)).cards).toHaveLength(1);
    expect((await s.shown(9)).page).toBe(2);
  });

  it("adds nothing twice when it is asked again", async () => {
    const s = await shop(1);
    await s.bring(1);
    // A second request while the first waits starts nothing new.
    await s.bring(1);
    await s.run();
    await s.bring(1);
    await s.run();
    expect(s.fetched).toHaveLength(2);
    expect(s.drafts.get(draftOf(1))!.photos).toHaveLength(2);
    // A photo that is new on eBay comes along, and one the seller removed here comes again because they ask again.
    s.listed.get(number(1))!.push(address(1, 3));
    s.drafts.get(draftOf(1))!.photos.shift();
    await s.bring(1);
    await s.run();
    expect(s.drafts.get(draftOf(1))!.photos.map(({ body }) => body)).toEqual([
      address(1, 2),
      address(1, 1),
      address(1, 3),
    ]);
  });

  it("brings the one photo a listing has", async () => {
    const s = await shop(1);
    s.listed.set(number(1), [address(1, 1)]);
    await s.bring(1);
    await s.run();
    expect(await s.card(1)).toMatchObject({ status: "done", missed: [], draft: { confirmed: false } });
    expect(s.drafts.get(draftOf(1))!.photos).toHaveLength(1);
  });

  it("counts what does not fit and keeps the first ones", async () => {
    const s = await shop(1);
    s.listed.set(
      number(1),
      [1, 2, 3, 4, 5].map((picture) => address(1, picture)),
    );
    s.drafts.get(draftOf(1))!.room = 3;
    await s.bring(1);
    await s.run();
    expect(await s.card(1)).toMatchObject({ status: "done", leftOut: 2, draft: { room: 0 } });
    expect(s.fetched).toHaveLength(3);
    expect(s.drafts.get(draftOf(1))!.photos.map(({ body }) => body)).toEqual([1, 2, 3].map((p) => address(1, p)));
  });

  it("names the photo that is gone, too large or unreadable and keeps the others", async () => {
    const s = await shop(1);
    s.listed.set(
      number(1),
      [1, 2, 3, 4].map((picture) => address(1, picture)),
    );
    s.answers.set(address(1, 1), "gone");
    s.answers.set(address(1, 2), "too-large");
    s.answers.set(address(1, 4), "unreadable");
    await s.bring(1);
    await s.run();
    expect(await s.card(1)).toMatchObject({
      status: "done",
      missed: [
        { position: 1, reason: "gone" },
        { position: 2, reason: "too-large" },
        { position: 4, reason: "unreadable" },
      ],
    });
    expect(s.drafts.get(draftOf(1))!.photos.map(({ body }) => body)).toEqual([address(1, 3)]);
  });

  it("tries a photo again that eBay was too busy to send, and only that one", async () => {
    const s = await shop(1);
    s.answers.set(address(1, 2), "busy");
    await s.bring(1);
    await s.run();
    expect(await s.card(1)).toMatchObject({ status: "waiting" });
    expect(await s.run()).toBe(0);
    s.answers.clear();
    await s.later();
    await s.run();
    expect(await s.card(1)).toMatchObject({ status: "done", missed: [] });
    expect(s.fetched).toEqual([address(1, 1), address(1, 2), address(1, 2)]);
    expect(s.drafts.get(draftOf(1))!.photos).toHaveLength(2);
  });

  it("gives up after four tries and names what is missing", async () => {
    const s = await shop(1);
    s.answers.set(address(1, 2), "busy");
    await s.bring(1);
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await s.card(1)).toMatchObject({ status: "waiting" });
      expect(await s.run()).toBe(1);
      await s.later();
    }
    expect(await s.card(1)).toMatchObject({ status: "done", missed: [{ position: 2, reason: "unavailable" }] });
    expect(await s.run()).toBe(0);
    s.ebay.status = 503;
    await s.bring(1);
    for (let attempt = 1; attempt <= 4; attempt++) {
      await s.run();
      await s.later();
    }
    expect(await s.card(1)).toMatchObject({ status: "failed", reason: "incomplete" });
    // The photo that came in before stays.
    expect(s.drafts.get(draftOf(1))!.photos).toHaveLength(1);
  });

  it("goes on with the next card when one fails", async () => {
    const s = await shop(3);
    s.port.add = (listingId) => {
      if (listingId === draftOf(1)) throw new Error("synthetic database failure");
      return null;
    };
    s.listed.set(number(2), []);
    await s.bring(1, 2, 3);
    expect(await s.run()).toBe(3);
    expect(await s.card(1)).toMatchObject({ status: "waiting" });
    expect(await s.card(2)).toMatchObject({ status: "failed", reason: "no-photos" });
    expect(await s.card(3)).toMatchObject({ status: "done" });
    expect(warn).toHaveBeenCalledExactlyOnceWith("[channels] the photos of an eBay listing were not brought in", {
      connectionId: s.target.connectionId,
      listingId: number(1),
      reason: "Error",
    });
  });

  it("says when the listing has ended on eBay or the draft was published or removed here", async () => {
    const s = await shop(2);
    s.listed.delete(number(1));
    s.drafts.get(draftOf(2))!.open = false;
    await s.bring(1, 2);
    await s.run();
    expect(await s.card(1)).toMatchObject({ status: "failed", reason: "not-listed" });
    expect(await s.card(2)).toMatchObject({ status: "failed", reason: "closed" });
    // eBay was not asked about the one that can't take photos.
    expect(s.asked).toEqual([[number(1)]]);
    expect(s.fetched).toEqual([]);
  });

  it("waits for a draft Marketplace has not made yet, without asking eBay, and says when it never comes", async () => {
    const s = await shop(2);
    const draft = s.drafts.get(draftOf(1))!;
    s.drafts.clear();
    await s.bring(1, 2);
    expect(await s.run()).toBe(2);
    expect(await s.card(1)).toMatchObject({ status: "waiting", draft: null });
    expect(s.asked).toEqual([]);
    s.drafts.set(draftOf(1), draft);
    for (let attempt = 2; attempt <= 4; attempt++) {
      await s.later();
      await s.run();
    }
    expect(await s.card(1)).toMatchObject({ status: "done" });
    expect(draft.photos).toHaveLength(2);
    expect(await s.card(2)).toMatchObject({ status: "failed", reason: "no-draft", draft: null });
    expect(s.asked).toEqual([[number(1)]]);
  });

  it("waits with photos asked for together with a card until the card is in inventory", async () => {
    const s = await shop(0);
    s.listed.set(number(7), [address(7, 1)]);
    s.drafts.set(draftOf(7), { open: true, room: 24, photos: [] });
    await s.stock(7, "waiting");
    await requestPhotosWithCards(s.db, s.target, [number(7)], true, s.by);
    expect(await s.run()).toBe(0);
    // The seller changed their mind before the card was added.
    await requestPhotosWithCards(s.db, s.target, [number(7)], false, s.by);
    await s.stock(7);
    expect(await s.run()).toBe(0);
    await s.stock(7, "waiting");
    await requestPhotosWithCards(s.db, s.target, [number(7)], true, s.by);
    await s.stock(7);
    expect(await s.run()).toBe(1);
    expect(s.drafts.get(draftOf(7))!.photos).toHaveLength(1);
  });

  it("saves which photo is the front and which the back, and names cards that changed meanwhile", async () => {
    const s = await shop(2);
    await s.bring(1, 2);
    await s.run();
    const [first, second] = [1, 2].map((card) => {
      const photos = s.drafts.get(draftOf(card))!.photos;
      return { listingId: number(card), front: photos[1]!.photoId, back: photos[0]!.photoId };
    });
    s.drafts.get(draftOf(2))!.photos.pop();
    const shown = await s.ask({ intent: "confirm", cards: [first, second] });
    expect(shown.unsaved).toEqual([number(2)]);
    expect(await s.card(1)).toMatchObject({ draft: { confirmed: true, open: true } });
    expect(s.drafts.get(draftOf(1))!.photos.map(({ side }) => side)).toEqual(["back", "front"]);
    expect(await s.card(2)).toMatchObject({ draft: { confirmed: false } });
  });

  it("stops when another worker holds the card, without a photo more", async () => {
    const s = await shop(1);
    await s.bring(1);
    s.port.add = () => null;
    const slow = s.create({
      fetchPicture: async () => {
        await s.db.query("UPDATE channels_ebay_listing_photos SET lease_id=gen_random_uuid()");
        return { body: new Uint8Array([1]), contentType: "image/jpeg" };
      },
    });
    expect(await slow.processListingPhotos()).toBe(1);
    expect(s.drafts.get(draftOf(1))!.photos.length).toBeLessThanOrEqual(1);
    expect(await s.card(1)).toMatchObject({ status: "waiting" });
  });

  it("reads a seller's photos only so often in a day", async () => {
    const s = await shop(1);
    // Each read is one call, so there are four times as many as the day's number.
    const reads = photoReadsPerDay * 4;
    await s.db.query(
      `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls,used)
       SELECT gen_random_uuid(),'photos:'||binding_id,'review',1,1 FROM channels_ebay_seller_bindings,
         generate_series(1,$1::integer) WHERE current_connection_id=$2`,
      [reads - 1, s.target.connectionId],
    );
    await s.bring(1);
    await s.run();
    expect(await s.card(1)).not.toMatchObject({ status: "failed" });
    await s.bring(1);
    await s.run();
    expect(await s.card(1)).toMatchObject({ status: "failed", reason: "seller-daily" });
    expect(s.asked).toHaveLength(1);
  });

  it("refuses a card that is not from the seller's own listings, and another account", async () => {
    const s = await shop(1);
    await s.stock(5, "waiting");
    for (const listingIds of [[number(9)], [number(1), number(9)], [number(5)]])
      await expect(s.ask({ intent: "bring", listingIds })).rejects.toEqual(refused("invalid-selection"));
    expect(await s.card(1)).toMatchObject({ status: "none" });
    await expect(
      s.ask({ intent: "confirm", cards: [{ listingId: number(9), front: "lpho_1", back: "lpho_2" }] }),
    ).rejects.toEqual(refused("invalid-selection"));
    const value = { intent: "bring", listingIds: [number(1)] };
    await expect(s.service.listingPhotos(s.target, 1, { value, context: context("acc_other") })).rejects.toEqual(
      refused("invalid-selection"),
    );
    const stranger = { ...s.target, accountId: "acc_other" };
    expect(await s.service.listingPhotos(stranger)).toMatchObject({ cards: [], total: 0 });
    await expect(s.service.listingPhotos(stranger, 1, { value, context: context("acc_other") })).rejects.toThrow();
    expect(await s.run()).toBe(0);
  });

  it("does nothing where the setting is off or without access to the listings", async () => {
    const s = await shop(1);
    await s.bring(1);
    const value = { intent: "bring", listingIds: [number(1)] };
    for (const off of [s.create({ enabled: false }), s.create({ drafts: undefined })]) {
      expect(await off.listingPhotos(s.target)).toEqual({ enabled: false });
      await expect(off.listingPhotos(s.target, 1, { value, context: s.by })).rejects.toEqual(refused("unavailable"));
      expect(await off.processListingPhotos()).toBe(0);
    }
    await s.db.query("UPDATE channels_ebay_seller_bindings SET capabilities=capabilities-'listingCensus'");
    await expect(s.bring(1)).rejects.toEqual(refused("read-only"));
    await s.run();
    expect(s.asked).toEqual([]);
    expect(await s.card(1)).toMatchObject({ status: "failed" });
  });

  it("forgets rows after 90 days, without their card and once the connection has ended", async () => {
    const s = await shop(3);
    await s.bring(1, 2, 3);
    await s.run();
    const kept = async () =>
      (
        await s.db.query<{ listing_id: string }>("SELECT listing_id FROM channels_ebay_listing_photos ORDER BY 1")
      ).rows.map((row) => row.listing_id);
    expect(await kept()).toEqual([number(1), number(2), number(3)]);
    await s.db.query("UPDATE channels_ebay_listing_photos SET asked_at=now()-interval '91 days' WHERE listing_id=$1", [
      number(1),
    ]);
    await s.db.query("DELETE FROM channels_ebay_listing_stock WHERE listing_id=$1", [number(2)]);
    await s.create().processListingPhotos();
    expect(await kept()).toEqual([number(3)]);
    await s.feed.disconnectChannelConnection(s.target, context());
    // Also where the setting was turned off in the meantime.
    await s.create({ enabled: false }).processListingPhotos();
    expect(await kept()).toEqual([]);
  });
});

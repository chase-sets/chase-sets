import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Answers, Ask, Commits } from "./compare";
import { sides, type DatabaseName } from "./databases";
import {
  atEbay,
  bySlab,
  cardsAdded,
  cardsLeavingOut,
  certificate,
  digit,
  draftOf,
  drafts,
  grades,
  places,
  proof,
  replaced,
  seenByCheck,
  slabs,
  stockList,
} from "./ebay-listed-slabs-seed";
import { ebaySettings, type EbaySettings } from "./ebay-notices";
import { connectionNames, connectionOf, readable, type ConnectionName } from "./ebay-sellers-subject";
import { contextOf, event } from "./inventory-stock";
import { listing, photoId } from "./marketplace-words";

export const stockOf = (name: ConnectionName) => `/ebay/connections/${connectionOf(name)}/listing-stock`;
export const photosOf = (name: ConnectionName) => `/ebay/connections/${connectionOf(name)}/listing-photos`;
const sends = (body: unknown): Omit<Ask, "path"> => ({
  method: "POST",
  body,
  headers: { "content-type": "application/json" },
});
const read = sends({ intent: "read" });
const finish = sends({ intent: "finish" });
const pick = (n: number, catalogItemId = "cat_card", gradeId: string = grades.ten) => ({
  key: digit(n),
  catalogItemId,
  gradeId,
});
const add = (listings: readonly unknown[], more: object = {}) =>
  sends({ intent: "add", proof, storageLocationId: "loc_shelf", listings, ...more });
const words = (n: number) => atEbay(n);

const change = async ({ databases }: Bench, context: DatabaseName, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, values);
};
/** Puts a list where the worker would have brought it. */
const bring = (bench: Bench, stage: "ready" | "failed" | "reading", readFor: string | null = "1 second") =>
  change(
    bench,
    "channels",
    `INSERT INTO channels_ebay_stock_runs AS run (connection_id, account_id, stage, reason, list, read_at, due_at)
      VALUES ($1, $2, $3, $4, $5, now() - $6::interval, $7)
      ON CONFLICT (connection_id) DO UPDATE SET stage = EXCLUDED.stage, reason = EXCLUDED.reason, list = EXCLUDED.list,
        read_at = EXCLUDED.read_at, due_at = EXCLUDED.due_at`,
    [
      connectionOf("slabs"),
      accounts.owner,
      stage,
      stage === "failed" ? "incomplete" : null,
      stage === "ready" ? JSON.stringify(stockList) : null,
      readFor,
      stage === "reading" ? "2199-01-01Z" : null,
    ],
  );

type Stock = Readonly<{
  stage: string | null;
  list: Readonly<{ total: number }> | null;
  unfinished: number;
  results: readonly Readonly<{ listingId: string; added: boolean; reason: string | null }>[];
}>;
/** Asks both sides, and sees what each of these listings came to. */
const stockCases =
  ({ compare, at }: Bench, commits?: Commits) =>
  async (name: string, ask: Omit<Ask, "path">, became: Readonly<Record<number, string>>, left = 0) => {
    const { native } = await compare.same(name, 200, at(stockOf("slabs"), "owner", ask), { commits });
    if (native.status !== 200) return;
    const { results, unfinished } = native.json<Stock>();
    const told = Object.keys(became).map((n) => {
      const result = results.find(({ listingId }) => listingId === words(Number(n)));
      return result ? (result.added ? "added" : result.reason) : "nothing";
    });
    const isRight = String(told) === String(Object.values(became)) && unfinished === left;
    compare.note(name, isRight ? null : `says ${String(told)}, and ${unfinished} are left`);
  };

export async function listingStock(bench: Bench) {
  const { compare, at, databases } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}, name: ConnectionName = "slabs") => at(stockOf(name), "owner", ask);
  const became = stockCases(bench);
  for (const name of connectionNames) {
    const status = readable.includes(name) ? 200 : 409;
    await compare.same(`stock of ${name}`, status, asks({}, name));
    await compare.same(`a confirmation for ${name} without a list`, 409, asks(add([pick(1)]), name));
    await compare.same(`going on for ${name} without a list`, 409, asks(finish, name));
    // The cards with photos are in the list this one has.
    if (name !== "pictured")
      await compare.same(`a list for ${name}`, name === "read-only" ? 409 : status, asks(read, name));
  }
  await compare.same("a list that is being read", 200, asks(read));
  await compare.same("somebody else's", 409, at(stockOf("slabs"), "stranger"));
  await compare.same("nobody's", 409, at("/ebay/connections/nobody-knows/listing-stock", "owner"));

  await bring(bench, "failed");
  await compare.same("a list that failed", 200, asks());
  await compare.same("a confirmation of it", 409, asks(add([pick(1)])));
  await bring(bench, "ready", "1 hour 1 minute");
  await compare.same("an old list", 200, asks());
  await compare.same("a confirmation of an old list", 409, asks(add([pick(1)])));
  await compare.same("going on with an old list", 409, asks(finish));
  await bring(bench, "ready", "59 minutes");
  await compare.same("a list at the other host", 200, asks(), { door: "back" });
  const { native: shown } = await compare.same("a list", 200, asks());
  const total = shown.status === 200 ? shown.json<Stock>().list?.total : null;
  compare.note("a list", total === 22 ? null : `has ${total} to choose from`);

  for (const [name, ask] of [
    ["another wish", sends({ intent: "write" })],
    ["no wish", sends({})],
    ["a wish to read and more", sends({ intent: "read", proof })],
    ["a list", sends([])],
    ["null", sends("null")],
    ["nothing chosen", add([])],
    ["more than can be chosen", add(Array.from({ length: 26 }, (_, n) => pick(n + 1)))],
    ["one chosen twice", add([pick(1), pick(1)])],
    ["a card that is no name", add([pick(1, "card")])],
    ["a grade that is no name", add([pick(1, "cat_card", "10")])],
    ["more of one listing", add([{ ...pick(1), more: 1 }])],
    ["photos that are no answer", add([pick(1)], { photos: null })],
    ["no place", add([pick(1)], { storageLocationId: "" })],
    ["a proof that is none", add([pick(1)], { proof: "a" })],
    ["another list's proof", add([pick(1)], { proof: "b".repeat(64) })],
    ["a place they did not match", add([pick(1)], { storageLocationId: "loc_other" })],
    ["a listing that is not in it", add([pick(1), pick(99)])],
    ["a grade the listing does not have", add([pick(1, "cat_card", grades.pristine)])],
  ] as const)
    await compare.same(`a confirmation with ${name}`, 409, asks(ask));
  await compare.same("a confirmation that is no JSON", 409, asks(sends("{")), { relayed: true });
  await became("going on with nothing", finish, {});

  await became("one card", add([pick(slabs.first)], { photos: true }), { [slabs.first]: "added" });
  await became("the same again", add([pick(slabs.first)]), { [slabs.first]: "added" });
  await became("one that is in stock", add([pick(slabs.known)]), { [slabs.known]: "certificate" });
  await became("one the check did not see", add([pick(slabs.unseen)]), { [slabs.unseen]: "unchecked" });
  const { tried } = slabs;
  for (const place of [...places.filter((place) => place !== "loc_shelf"), "storage-1"])
    await became(`one for ${place}`, add([pick(tried)], { storageLocationId: place }), { [tried]: "location" });
  const refused = ["cat_draft", "cat_box", "cat_odd", "cat_unnamed", "cat_unheard", "cat_ungraded", "cat_nobody"];
  for (const [reason, cards] of Object.entries({ card: refused, grade: cardsLeavingOut }))
    for (const card of cards)
      await became(`one that is to be ${card}`, add([pick(tried, card)], { photos: true }), { [tried]: reason });
  await became("the same as what it is", add([pick(tried)], { photos: false }), { [tried]: "added" });
  await became(
    "several at once",
    add([pick(slabs.nameless), pick(slabs.two, "cat_card", grades.pristine), pick(slabs.known)], { photos: true }),
    { [slabs.nameless]: "added", [slabs.two]: "added", [slabs.known]: "certificate" },
  );
  await compare.same("one at the other host", 200, asks(add([pick(slabs.behind)])), { door: "back" });
  await became("what was added there", {}, { [slabs.behind]: "added" });

  // The card was sold, and its listing is confirmed once more.
  const { rows } = await databases.on("native", "channels").query<{
    item: string;
  }>("SELECT item_id AS item FROM channels_ebay_listing_stock WHERE connection_id = $1 AND listing_id = $2", [connectionOf("slabs"), words(slabs.first)]);
  const itemId = rows[0]?.item ?? "inv_nobody";
  const forget = (n: number) =>
    change(bench, "channels", "DELETE FROM channels_ebay_listing_stock WHERE connection_id = $1 AND listing_id = $2", [
      connectionOf("slabs"),
      words(n),
    ]);
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStream({
      streamId: `inventory.item-${itemId}`,
      expectedVersion: 1,
      context: contextOf(accounts.owner),
      events: [event("inventory.item.adjusted", { itemId, quantityDelta: -1, reason: "Counted" })],
    });
  await forget(slabs.first);
  await became("one that was sold since", add([pick(slabs.first)]), { [slabs.first]: "sold-out" });
  await forget(tried);
  await became("one that is there still", add([pick(tried)]), { [tried]: "added" });
  // Its answer was lost, and the card was sold before the seller asked again.
  const waits = (n: number) =>
    change(
      bench,
      "channels",
      `UPDATE channels_ebay_listing_stock SET status = 'waiting', reason = NULL, item_id = NULL, draft_id = NULL,
        asked_at = '2026-12-30T11:00:00.123456Z' WHERE connection_id = $1 AND listing_id = $2`,
      [connectionOf("slabs"), words(n)],
    );
  await waits(slabs.first);
  await became("one whose answer was lost", finish, { [slabs.first]: "added" });
  await waits(tried);
  await became("one that waits, shown", {}, { [tried]: "nothing" }, 1);

  const check = (set: string, values: readonly unknown[] = []) =>
    change(bench, "channels", `UPDATE channels_ebay_listing_checks SET ${set} WHERE connection_id = $1`, [
      connectionOf("slabs"),
      ...values,
    ]);
  for (const result of [{ ...seenByCheck, state: "failed" }, { state: "failed" }, null]) {
    await check("result = $2", [JSON.stringify(result)]);
    await compare.same("a list without a check", 200, asks());
    await compare.same("going on without a check", 409, asks(finish));
  }
  await check("result = $2", [JSON.stringify({ rows: [] })]);
  await became("going on after a check that saw nothing", finish, { [tried]: "unchecked" });
  await check("result = $2", [JSON.stringify(seenByCheck)]);
  await became("the same after one that saw it", add([pick(tried)]), { [tried]: "added" });
  await waits(tried);
  await compare.same("a new list, which forgets what waits", 200, asks(read));
  await bring(bench, "ready");
  await became("what is left of it", {}, { [tried]: "nothing" });
}

const inInventory = (when: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when,
});
const settles = {
  table: "channels_ebay_listing_stock",
  on: "BEFORE UPDATE ON channels_ebay_listing_stock",
  when: "NEW.status = 'added'",
} as const;

/** What is confirmed stays so until it is added, whatever fails meanwhile. */
export async function failingStock(bench: Bench) {
  const { compare, at, databases } = bench;
  const became = stockCases(bench, "elsewhere");
  const failing = async (context: "channels" | "inventory", write: Caught, during: () => Promise<void>) => {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, context), true, write)));
    try {
      await during();
    } finally {
      for (const one of undo) await one();
    }
  };
  const last = slabs.free;
  await failing("inventory", inInventory("true"), () =>
    became("a card that cannot be stored", add([pick(last)]), { [last]: "nothing" }, 1),
  );
  await became("the same once it can", finish, { [last]: "added" });
  const outbox = "inventory_import_draft_listing_outbox";
  await failing("inventory", { table: outbox, on: `BEFORE INSERT ON ${outbox}`, when: "true" }, () =>
    became("a draft that cannot be asked for", add([pick(last + 1)]), { [last + 1]: "nothing" }, 1),
  );
  await became("the same once it can be", finish, { [last + 1]: "added" });
  await failing("channels", settles, () =>
    became("an answer that cannot be kept", add([pick(last + 2)]), { [last + 2]: "nothing" }, 1),
  );
  await became("the same once it can be kept", finish, { [last + 2]: "added" });
  await failing(
    "channels",
    { table: settles.table, on: `BEFORE INSERT ON ${settles.table}`, when: "true" },
    async () => {
      const ask = at(stockOf("slabs"), "owner", add([pick(last + 3)]));
      await compare.same("a confirmation that cannot be kept", 409, ask);
    },
  );

  const origins = "channels_ebay_card_origins";
  await failing("channels", { table: origins, on: `BEFORE INSERT ON ${origins}`, when: "true" }, () =>
    became("a card whose listing cannot be noted", add([pick(last + 8)]), { [last + 8]: "nothing" }, 1),
  );
  await became("the same once it can be noted", finish, { [last + 8]: "added" });

  const ask = at(stockOf("slabs"), "owner", add([pick(last + 4)], { photos: true }));
  await atOnce(bench, "one card at once", [200], [ask, ask, ask, ask]);
  await compare.alone("the same for the TypeScript API", "typescript", ask, "front", 200);
  await became("what they came to", {}, { [last + 4]: "added" });
  for (const [n, context, write, isStored] of [
    [last + 5, "inventory", inInventory("true"), false],
    [
      last + 6,
      "inventory",
      {
        ...inInventory("true"),
        on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
        kind: "CONSTRAINT",
      },
      true,
    ],
    [last + 7, "channels", settles, false],
  ] as const) {
    const one = at(stockOf("slabs"), "owner", add([pick(n)]));
    const name = `${context} ${isStored ? "after" : "before"} the write`;
    await strike(bench, context, name, one, write, isStored);
    await compare.alone(`${name}, gone on with`, "native", at(stockOf("slabs"), "owner", finish), "front", 200);
    await compare.alone(`${name}, TypeScript`, "typescript", one, "front", 200);
    await became(`${name}, shown`, {}, { [n]: "added" });
  }
}

type Cards = Readonly<{
  cards: readonly Readonly<{
    listingId: string;
    draft: Readonly<{ open: boolean; confirmed: boolean; photos: readonly Readonly<{ url: string | null }>[] }> | null;
  }>[];
  total: number;
  page: number;
  unsaved: readonly string[];
}>;
const sidesOf = (n: number, front: string = photoId(1), back: string = photoId(3)) => ({
  listingId: words(n),
  front,
  back,
});
type Row = Readonly<Record<string, unknown>>;
const confirm = (...cards: readonly unknown[]) => sends({ intent: "confirm", cards });
const brings = (...numbers: readonly number[]) => sends({ intent: "bring", listingIds: numbers.map(words) });

export async function listingPhotos(bench: Bench) {
  const { compare, at, databases } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}, query = "", name: ConnectionName = "pictured") =>
    at(photosOf(name) + query, "owner", ask);
  const told = ({ native }: Answers) => (native.status === 200 ? native.json<Cards>() : null);
  for (const name of connectionNames) {
    await compare.same(`photos of ${name}`, 200, asks({}, "", name));
    if (name !== "pictured") {
      await compare.same(`photos for ${name}`, 409, asks(brings(1), "", name === "slabs" ? "shop" : name));
      await compare.same(`sides for ${name}`, 409, asks(confirm(sidesOf(77)), "", name));
    }
  }
  await compare.same("somebody else's", 200, at(photosOf("pictured"), "stranger"));
  const first = told(await compare.same("the first page", 200, asks()));
  const isWhole = first?.total === cardsAdded + 2 && first.cards.length === 25;
  compare.note("the first page", isWhole ? null : `has ${first?.cards.length} of ${first?.total}`);
  const drawn = first?.cards.flatMap(({ draft }) => draft?.photos ?? []).filter(({ url }) => url).length ?? 0;
  // The smallest size of five of the seventeen has no address.
  compare.note("the first page", drawn === 12 ? null : `shows ${drawn} photos`);
  await compare.same("the same at the other host", 200, asks(), { door: "back" });
  for (const [query, status] of [
    ["?page=1", 200],
    ["?page=%32", 200],
    ["?page=9999", 200],
    ["?page=10000", 409],
    ["?page=0", 409],
    ["?page=01", 409],
    ["?page=", 409],
    ["?page", 409],
    ["?page=1&page=1", 409],
    ["?page=1&more=1", 409],
    ["?more", 409],
    ["?=1", 409],
  ] as const)
    await compare.same(`photos ${query}`, status, asks({}, query));
  for (const [name, ask] of [
    ["another wish", sends({ intent: "take", listingIds: [words(1)] })],
    ["a list", sends([])],
    ["null", sends("null")],
    ["no card", brings()],
    ["more cards than at once", brings(...Array.from({ length: 26 }, (_, n) => n + 1))],
    ["one card twice", brings(1, 1)],
    ["a card nobody has", brings(1, 99)],
    ["a slab of another grade", brings(bySlab.otherGrade)],
    ["a slab that is here twice", brings(bySlab.several)],
    ["a slab that is on sale", brings(bySlab.onSale)],
    ["a slab that is not here", brings(bySlab.nowhere)],
    ["no sides", confirm()],
    ["one photo for both sides", confirm(sidesOf(1, photoId(1), photoId(1)))],
    ["the sides of one card twice", confirm(sidesOf(1), sidesOf(1))],
    ["the sides of a card nobody has", confirm(sidesOf(1), sidesOf(99))],
    ["a photo that is no name", confirm(sidesOf(1, "a b"))],
  ] as const)
    await compare.same(`a command with ${name}`, 409, asks(ask));
  await compare.same("a command that is no JSON", 409, asks(sends("")), { relayed: true });

  await compare.same("photos of some", 200, asks(brings(1, 2, 3, 4, bySlab.same)));
  await compare.same("the same again", 200, asks(brings(1, bySlab.same)));
  await compare.same("one at the other host", 200, asks(brings(5)), { door: "back" });
  const age = (of: string) =>
    change(
      bench,
      "channels",
      "UPDATE channels_ebay_stock_runs SET read_at = now() - $2::interval WHERE connection_id = $1",
      [connectionOf("pictured"), of],
    );
  await age("2 hours");
  await compare.same("cards of an old list", 200, asks());
  await compare.same("photos from an old list", 409, asks(brings(bySlab.written)));
  await compare.same("photos of what it added", 200, asks(brings(6)));
  await age("1 minute");

  const saves = async (name: string, ask: Omit<Ask, "path">, ...unsaved: readonly number[]) => {
    const said = told(await compare.same(name, 200, asks(ask)))?.unsaved;
    compare.note(name, String(said) === String(unsaved.map(words)) ? null : `leaves out ${String(said)}`);
  };
  await saves("the sides of a card", confirm(sidesOf(drafts.mixed)));
  await saves("the same again, which changes nothing", confirm(sidesOf(drafts.mixed)));
  await saves("the other way round", confirm(sidesOf(drafts.mixed, photoId(3), photoId(1))));
  await saves("sides that were told already", confirm(sidesOf(drafts.named, photoId(1), photoId(2))));
  await saves("the sides of a slab from the list", confirm(sidesOf(bySlab.same)), bySlab.same);
  const all = [drafts.empty, drafts.listed, drafts.theirs, drafts.own, 11];
  await saves(
    "sides of many, of which one is saved",
    confirm(...all.map((n) => sidesOf(n)), sidesOf(drafts.named, photoId(1), photoId(9)), sidesOf(drafts.mixed)),
    ...all,
    drafts.named,
  );
  await compare.same("sides at the other host", 200, asks(confirm(sidesOf(drafts.named, photoId(2), photoId(1)))), {
    door: "back",
  });

  // Before requests that run at once or fail, which use up positions differently.
  await draftsReplaced(bench);

  const raced = asks(confirm(sidesOf(drafts.twice)));
  const answers = await atOnce(bench, "one word at once", [200], [raced, raced, raced, raced]);
  const left = answers.filter(({ text }) => !text.includes('"unsaved":[]')).length;
  compare.note("one word at once", left ? `was not taken ${left} times` : null);
  await compare.alone("the same for the TypeScript API", "typescript", raced, "front", 200);
  const write = inInventory("NEW.event_type LIKE 'marketplace.listing.photo%'");
  const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "marketplace"), true, write)));
  try {
    await compare.same("sides that cannot be stored", 409, asks(confirm(sidesOf(drafts.kept))));
  } finally {
    for (const one of undo) await one();
  }
  const after: Caught = {
    ...write,
    on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
    kind: "CONSTRAINT",
  };
  for (const [n, caught, isStored] of [
    [drafts.lost, write, false],
    [drafts.kept, after, true],
  ] as const) {
    const one = asks(confirm(sidesOf(n)));
    const name = `sides ${isStored ? "after" : "before"} the write`;
    await strike(bench, "marketplace", name, one, caught, isStored);
    await compare.alone(`${name}, again`, "native", one, "front", 200);
    await compare.alone(`${name}, TypeScript`, "typescript", one, "front", 200);
  }
  await compare.same("all of them after that", 200, asks());
}

/** A removed draft makes room for a new one of the same slab. */
async function draftsReplaced(bench: Bench) {
  const { compare, at } = bench;
  const asks = (ask: Omit<Ask, "path"> = {}, query = "") => at(photosOf("pictured") + query, "owner", ask);
  /** What the page says of a card. */
  const said = async (name: string, n: number, expected: object, ask: Omit<Ask, "path"> = {}, query = "") => {
    const { native } = await compare.same(name, 200, asks(ask, query));
    const card = native.json<{ cards: readonly Row[] }>().cards.filter(({ listingId }) => listingId === words(n));
    const wrong = Object.entries(expected).filter(([member, value]) => card[0]?.[member] !== value);
    compare.note(
      name,
      card.length === 1 && !wrong.length ? null : `says ${card.length} times ${JSON.stringify(card[0])}`,
    );
  };
  const here = (id: number, slab: number, status: string, grade = "Gem Mint 10") =>
    change(
      bench,
      "channels",
      `INSERT INTO channels_listing_publication_facts (listing_id, account_id, inventory_item_id, catalog_item_id,
          quantity_cap, selected_options, selected_option_key, listing_status, graded_card, updated_at, listing_stream_version)
        VALUES ($1, $2, $3, 'cat_card', 1, '[]', 'none', $4, $5, now(), 1)
        ON CONFLICT (listing_id) DO UPDATE SET listing_status = EXCLUDED.listing_status`,
      [
        listing(id),
        accounts.owner,
        `inv_${id}`,
        status,
        JSON.stringify({ gradingCompany: "PSA", grade, certificationNumber: certificate(slab) }),
      ],
    );
  const { added, twice, listed, by, without, had } = replaced;
  const first = { draftId: listing(draftOf(added)), status: "waiting", listOld: false };
  await said("a card that has its first draft", added, first, brings(added));
  await here(draftOf(added), added, "withdrawn");
  await said("a card whose draft was removed", added, first);
  await here(by, added, "draft", "Mint 9");
  const second = { draftId: listing(by), certificate: certificate(added), listOld: false };
  await said("a card whose slab has a new draft", added, { ...second, status: "none" });
  await change(
    bench,
    "channels",
    "UPDATE channels_ebay_stock_runs SET read_at = now() - interval '2 hours' WHERE connection_id = $1",
    [connectionOf("pictured")],
  );
  await said("the same with an old list", added, { ...second, status: "none" });
  await said("photos for the new draft", added, { ...second, status: "waiting" }, brings(added));
  await said("the same again", added, { ...second, status: "waiting" }, brings(added));
  await said("its sides", added, { ...second, status: "waiting" }, confirm(sidesOf(added)));
  // The same slab was added from a second listing at eBay, and only one of them can have the draft.
  await here(draftOf(twice), added, "withdrawn");
  const same = JSON.stringify({ certificate: certificate(added) });
  await change(
    bench,
    "channels",
    "UPDATE channels_ebay_listing_stock SET listing = listing || $2 WHERE connection_id = $1 AND listing_id = $3",
    [connectionOf("pictured"), same, words(twice)],
  );
  await said("a slab that was added twice", added, second);
  await said("the other of the two", twice, { draftId: listing(draftOf(twice)) });
  await here(without, added, "paused");
  await said("a card whose slab is here twice", added, { draftId: listing(draftOf(added)), status: "none" });
  await compare.same("photos for neither", 200, asks(brings(added)));
  // A removed listing here had the grade eBay gives the slab.
  await here(had, listed, "withdrawn");
  const old = { draftId: listing(draftOf(listed)), status: "none", listOld: true };
  await said("a slab whose first draft had another grade", listed, old);
  await compare.same("photos for it from an old list", 409, asks(brings(listed)));
}

const without = (...names: readonly string[]): EbaySettings =>
  Object.fromEntries(Object.entries(ebaySettings).filter(([name]) => !names.includes(name)));

export async function listedSlabSettings({ compare, at, hear }: Bench) {
  const asks = async (name: string, statuses: readonly number[]) => {
    const all: readonly Ask[] = [
      at(stockOf("slabs"), "owner"),
      at(stockOf("slabs"), "owner", add([pick(23)], { photos: true })),
      at(stockOf("slabs"), "owner", add([pick(23)])),
      at(stockOf("open"), "owner", read),
      at(stockOf("slabs"), "owner", sends({})),
      at(photosOf("pictured"), "owner"),
      at(photosOf("pictured"), "owner", brings(6)),
      at(photosOf("pictured"), "owner", confirm(sidesOf(drafts.mixed))),
      at(`${photosOf("pictured")}?page=0`, "owner"),
    ];
    for (const [n, ask] of all.entries())
      await compare.same(`${name}: ${ask.method ?? "GET"} ${ask.path} ${n}`, statuses[n]!, ask, {
        commits: "elsewhere",
      });
  };
  await hear({ ...ebaySettings, EBAY_LISTING_STOCK_ENABLED: "false", EBAY_LISTING_PHOTOS_ENABLED: "false" });
  await asks("without either", [200, 409, 409, 409, 409, 200, 409, 409, 409]);
  await hear(without("EBAY_LISTING_PHOTOS_ENABLED"));
  await asks("without photos", [200, 409, 200, 200, 409, 200, 409, 409, 409]);
  await hear(without("EBAY_LISTING_STOCK_ENABLED"));
  await asks("without stock", [200, 409, 409, 409, 409, 200, 200, 200, 409]);
  await hear(without("EBAY_OAUTH_RUNAME"));
  await asks("without an application", [409, 409, 409, 409, 409, 200, 409, 200, 409]);
  await hear();
}

/** What became stock here, what the worker is to do, and what Marketplace is told. */
export async function storedSlabs({ compare, databases }: Bench) {
  const is = (column: string) => `'${column}', told.${column} IS NOT NULL`;
  for (const [context, table, order, times, least, where = ""] of [
    ["channels", "channels_ebay_stock_runs", "connection_id", ["asked_at", "read_at", "due_at"], 6],
    ["channels", "channels_ebay_listing_stock", "connection_id, listing_id", ["asked_at", "updated_at"], 42],
    ["channels", "channels_ebay_listing_photos", "connection_id, listing_id", ["asked_at", "due_at"], 10],
    ["channels", "channels_ebay_card_origins", "account_id, item_id", ["added_at"], 12],
    ["inventory", "inventory_certificate_holders", "told::text", [], 12],
    ["inventory", "inventory_import_draft_listing_outbox", "message_id", [], 12],
  ] as const) {
    const { rows } = await databases.on("native", context).query<{
      name: string;
    }>("SELECT column_name AS name FROM information_schema.columns WHERE table_name = $1 AND data_type LIKE 'timestamp%'", [table]);
    // A time is there or not. When it is differs between two hosts.
    const all = [...new Set<string>([...times, ...rows.map(({ name }) => name)])];
    const dropped = all.length ? `- ARRAY['${all.join("', '")}'] || jsonb_build_object(${all.map(is).join(", ")})` : "";
    const message = table.endsWith("outbox") ? " #- '{message,snapshot,committedAt}'" : "";
    const found = await compare.rows(
      table,
      (side) => databases.on(side, context),
      `SELECT ((to_jsonb(told) ${dropped})${message})::text AS row FROM ${table} AS told ${where} ORDER BY ${order}`,
    );
    compare.note(table, found >= least ? null : `has only ${found} rows`);
  }
  for (const context of ["inventory", "marketplace"] as const) {
    const found = await compare.rows(
      `the events of ${context}`,
      (side) => databases.on(side, context),
      `SELECT jsonb_build_array(stream_id, stream_version, event_type, payload, tenant_id, performed_by_user_id,
          for_account_id)::text AS row
        FROM event_store_events ORDER BY stream_id, stream_version`,
    );
    compare.note(`the events of ${context}`, found >= 12 ? null : `are only ${found}`);
  }
}

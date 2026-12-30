import { everyCaller, type Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { batches, outcomes, type Batch } from "./marketplace-batches";
import { items } from "./marketplace-fixtures";
import { channel, manyChanges, native as marketplace } from "./marketplace-histories";
import {
  card,
  cards,
  crowd,
  item,
  listing,
  listings,
  ownWords,
  photoId,
  product,
  words,
  type Row,
} from "./marketplace-words";
import { expected } from "./payments-reads";

type Items = Readonly<{ items: readonly Row[]; total: number; count: number }>;

export const all = "/account/listings";
export const single = (n: number) => `${all}/${listing(n)}`;
export const coverage = (n: number) => `${single(n)}/evidence-coverage`;
export const fees = (n: number) => `${single(n)}/fee-history`;
export const feeLocks = `${all}/fee-lock-report`;
export const targets = `${all}/target-prices`;
export const batch = ({ id, family, isBulk }: Batch) => `${all}/batch/${id}?family=${family}&bulk=${isBulk}`;
export const inventory = "/account/listing-inventory";
export const named = (name: string) => `/account/supply-locations/exists?name=${encodeURIComponent(name)}`;
export const availability = "/account/listing-availability";
export const capacity = "/account/order-capacity";
export const summary = (n: number) => `/products/${product(n)}/market-summary`;
export const offered = (n: number, query = "") => `/products/${product(n)}/listings${query}`;

const shown = (answer: Answer) => {
  const { items: page, total, count } = answer.json<Items>();
  return [page.length, total, count];
};

/** Limits and offsets that are held within what a list allows, with how many of thirteen rows each tells. */
const pages = [
  ["limit=2", 2],
  ["limit=2&offset=12", 1],
  ["offset=13", 0],
  ["limit=0", 1],
  ["limit=-3&offset=-3", 1],
  ["limit=1000", 13],
  ["limit=&offset=", 1],
  ["limit=0x2&offset=1e0", 2],
  ["limit=%203%20&limit=5", 3],
] as const;

export async function lists(bench: Bench) {
  const { compare, at } = bench;
  for (const [caller, right] of [
    ["owner", [13, 13, 13]],
    ["owner by bearer", [13, 13, 13]],
    ["stranger", [50, 54, 50]],
    ["recovery", [2, 2, 2]],
  ] as const) {
    const { native } = await compare.same(`the listings of ${caller}`, 200, at(all, caller));
    expected(bench, `the listings of ${caller}`, native, () => shown(native), right);
  }
  const { native } = await compare.same("the owner's listings", 200, at(all, "owner"));
  const facts = () => {
    const { statusCounts, items: page } = native.json<Items & Readonly<{ statusCounts: Row }>>();
    return [statusCounts, page.map((one) => [one.listing_id, one.visible_quantity])];
  };
  expected(bench, "the owner's listings", native, facts, [
    { active: 8, draft: 3, paused: 1, withdrawn: 1 },
    [
      [listing(listings.full), 3],
      [listing(listings.cheap), 1],
      [listing(listings.draft), 3],
      [listing(listings.withdrawn), 0],
      [listing(listings.paused), 0],
      [listing(listings.unstocked), 0],
      [listing(listings.euro), 4],
      [listing(listings.dollar), 4],
      [listing(listings.graded), 1],
      [listing(listings.soldOut), 0],
      [listing(listings.odd), 4],
      [listing(listings.onChannel), 0],
      [listing(listings.pageAlone), 0],
    ],
  ]);
  const { native: theirs } = await compare.same("listings beside each other", 200, at(all, "recovery"));
  const leftOf = (one: Row) => [one.listing_id, one.visible_quantity, one.pause_reason_before_sold];
  const left = () => theirs.json<Items>().items.map(leftOf);
  const usedUp = [listing(listings.usedUp), 0, "seller"];
  expected(bench, "listings beside each other", theirs, left, [[listing(listings.ofAway), 4, null], usedUp]);
  const { native: sold } = await compare.same(
    "a listing that is used up",
    200,
    at(single(listings.usedUp), "recovery"),
  );
  expected(bench, "a listing that is used up", sold, () => leftOf(sold.json<Row>()), usedUp);
  for (const [query, count] of [
    [{ status: "draft" }, 3],
    [{ status: " paused " }, 1],
    [{ status: "ACTIVE" }, 13],
    [{ status: "sold" }, 13],
    [{ status: "" }, 13],
    [{ search: "glurak" }, 1],
    [{ search: " LISTING " }, 10],
    [{ search: "listing", status: "active" }, 6],
    [{ search: "100%" }, 1],
    [{ search: "%" }, 1],
    [{ search: "_" }, 1],
    [{ search: "\\" }, 2],
    [{ search: "'" }, 1],
    [{ search: "pokémon" }, 1],
    [{ search: "🐉" }, 1],
    [{ search: "  " }, 13],
    [{ search: "nothing like it" }, 0],
    [{ search: "x".repeat(500) }, 0],
  ] as const) {
    const title = `listings like ${JSON.stringify(query).slice(0, 60)}`;
    const { native } = await compare.same(title, 200, at(`${all}?${String(new URLSearchParams(query))}`, "owner"));
    expected(bench, title, native, () => native.json<Items>().total, count);
  }
  await compare.same("a status given twice", 200, at(`${all}?status=draft&status=active`, "owner"));
  await compare.same("a search with a letter no text has", 500, at(`${all}?search=%00`, "owner"));
  for (const path of [all, feeLocks])
    for (const [query, count] of pages) {
      const { native } = await compare.same(`${path} by ${query}`, 200, at(`${path}?${query}`, "owner"));
      expected(bench, `${path} by ${query}`, native, () => shown(native), [count, 13, count]);
    }
  for (const [caller, right] of [
    ["owner", [13, 13, 13]],
    ["stranger", [54, 54, 54]],
    ["recovery", [2, 2, 2]],
  ] as const) {
    const { native } = await compare.same(`the fees of ${caller}`, 200, at(feeLocks, caller));
    expected(bench, `the fees of ${caller}`, native, () => shown(native), right);
  }
}

type Readiness = Readonly<{
  evidence_readiness: Readonly<{ ready: boolean; nextActions: readonly Readonly<{ code: string }>[] }>;
}>;

export async function one(bench: Bench, name: string, n: number, right: unknown) {
  const { native } = await bench.compare.same(name, 200, bench.at(single(n), "owner"));
  const told = () => {
    const { ready, nextActions } = native.json<Readiness>().evidence_readiness;
    return [ready, nextActions.map(({ code }) => code)];
  };
  expected(bench, name, native, told, right);
}

const few = "min-photo-count-unmet";
const missing = "slot-missing";
export async function details(bench: Bench) {
  const { compare, at } = bench;
  for (const [name, right] of [
    ["full", [false, ["slot-expired"]]],
    ["cheap", [true, []]],
    ["draft", [false, [few, missing]]],
    ["paused", [false, [few, missing]]],
    ["withdrawn", [false, ["duplicate-source", few]]],
    ["unstocked", [false, [few, missing]]],
    ["graded", [false, [few, missing]]],
    ["odd", [false, [few, missing]]],
  ] as const)
    await one(bench, `a listing: ${name}`, listings[name], right);
  for (const [name, n, caller] of [
    ["without an event", listings.pageAlone, "owner"],
    ["without a page", listings.eventsAlone, "owner"],
    ["another's", listings.ofStranger, "owner"],
    ["the owner's", listings.full, "stranger"],
    ["none", 999, "owner"],
  ] as const)
    await compare.same(`a listing: ${name}`, 404, at(single(n), caller));
  await compare.same("a listing: an odd one", 404, at(`${all}/%F0%9F%90%89`, "owner"));
}

export async function evidence(bench: Bench) {
  const { compare, at } = bench;
  for (const n of [
    listings.full,
    listings.cheap,
    listings.draft,
    listings.withdrawn,
    listings.graded,
    listings.odd,
    listings.eventsAlone,
  ])
    for (const now of [undefined, "", "2026-10-01T00:00:00.000Z", "2026-12-31T23:59:59+02:00"]) {
      const query = now === undefined ? "" : `?now=${encodeURIComponent(now)}`;
      await compare.same(`the evidence of ${n} at ${now}`, 200, at(`${coverage(n)}${query}`, "owner"));
    }
  for (const [n, caller] of [
    [listings.ofStranger, "owner"],
    [listings.full, "stranger"],
    [listings.pageAlone, "owner"],
    [999, "owner"],
  ] as const) {
    await compare.same(`the evidence of ${n}, asked by ${caller}`, 404, at(coverage(n), caller));
    await compare.same(`the fees of ${n}, asked by ${caller}`, 404, at(fees(n), caller));
  }
}

export async function prices(bench: Bench) {
  const { compare, at } = bench;
  await evidence(bench);
  for (const [n, versions] of [
    [listings.full, [10, 9, 8, 1]],
    [listings.unstocked, [1]],
    [listings.onChannel, [1]],
    [listings.eventsAlone, [1]],
  ] as const) {
    const { native } = await compare.same(`the fees of ${n}`, 200, at(fees(n), "owner"));
    const told = () => native.json<Items>().items.map((entry) => entry.stream_version);
    expected(bench, `the fees of ${n}`, native, told, versions);
  }

  const ask = (asked: unknown, caller: CallerName = "owner") =>
    at(`${targets}?targets=${encodeURIComponent(typeof asked === "string" ? asked : JSON.stringify(asked))}`, caller);
  const of = (n: number, target: unknown = marketplace) => ({ listingId: listing(n), target });
  const { onChannel } = listings;
  type Prices = Readonly<{
    items: readonly Readonly<{
      acceptedTargetPrice: Readonly<{ priceAmount: string }> | null;
      activationRevision: unknown;
      listingRevision: number;
    }>[];
  }>;
  const every = [of(onChannel, channel(1)), of(onChannel, channel(2)), of(onChannel, channel(3)), of(onChannel)];
  const { native } = await compare.same("prices for channels", 200, ask([...every, of(listings.unstocked), every[0]]));
  const told = () =>
    native
      .json<Prices>()
      .items.map((one) => [one.acceptedTargetPrice?.priceAmount, one.activationRevision !== null, one.listingRevision]);
  const first = ["13.00", true, 5];
  expected(bench, "prices for channels", native, told, [
    first,
    ["12.00", false, 5],
    [undefined, false, 5],
    [undefined, false, 5],
    [undefined, false, manyChanges],
    first,
  ]);
  await compare.same("no prices", 200, at(targets, "owner"));
  await compare.same("prices for nothing", 200, ask([]));
  await compare.same("a price beside spaces", 200, ask([{ listingId: ` ${listing(onChannel)} `, target: channel(1) }]));
  await compare.same("prices asked for twice", 200, at(`${targets}?targets=[]&targets=x`, "owner"));
  for (const [name, asked, caller] of [
    ["another's", [of(listings.ofStranger)], "owner"],
    ["the owner's", every, "stranger"],
    ["one's own beside another's", [...every, of(listings.ofStranger)], "owner"],
    ["none", [of(999)], "owner"],
  ] as const)
    await compare.same(`prices of ${name}, asked by ${caller}`, 409, ask(asked, caller));
  for (const asked of [
    "",
    "[",
    "null",
    "{}",
    '["lst_1"]',
    "\ufeff[]",
    JSON.stringify([{ listingId: " ", target: marketplace }]),
    JSON.stringify([{ listingId: 1, target: marketplace }]),
    JSON.stringify([{ ...of(1), accountId: accounts.stranger }]),
    JSON.stringify([of(1, { kind: "elsewhere" })]),
    JSON.stringify([of(1, { kind: "channel-connection" })]),
    JSON.stringify([of(1, { ...marketplace, connectionId: "chc_1" })]),
    JSON.stringify([of(1, channel(1)), of(1, null)]),
  ])
    await compare.same(`prices by ${asked.slice(0, 60)}`, 400, ask(asked));
}

type Recovery = Readonly<{
  phase: string;
  items: readonly Readonly<{ outcome: string }>[];
  retryTargetIds: readonly string[];
  reentry?: unknown;
}>;
export async function commands(bench: Bench) {
  const { compare, at } = bench;
  for (const name of Object.keys(batches) as (keyof typeof batches)[]) {
    const { native } = await compare.same(`a batch: ${name}`, 200, at(batch(batches[name]), "owner"));
    const told = () => {
      const { phase, items: each } = native.json<Recovery>();
      return [phase, each.map(({ outcome }) => outcome)];
    };
    expected(bench, `a batch: ${name}`, native, told, outcomes[name]);
  }
  const { done, ofAnother, waiting } = batches;
  for (const [name, path, caller] of [
    ["a batch of the owner's", batch(done), "stranger"],
    ["a batch of one's own", batch(ofAnother), "stranger"],
    ["a batch by a member", batch(done), "manager"],
    ["one of many as of one", batch({ ...done, isBulk: false }), "owner"],
    ["one of one as of many", batch({ ...waiting, isBulk: true }), "owner"],
    ["one of another family", batch({ ...waiting, family: "listing.withdraw" }), "owner"],
  ] as const)
    await compare.same(`${name}, asked by ${caller}`, 200, at(path, caller));
  const { id, family } = done;
  for (const path of [
    `${all}/batch/${id}`,
    `${all}/batch/${id}?family=${family}`,
    `${all}/batch/${id}?bulk=true`,
    `${all}/batch/${id}?family=${family}&bulk=TRUE`,
    `${all}/batch/${id}?family=listing.create&bulk=true`,
    `${all}/batch/${id}?family=&bulk=true`,
    `${all}/batch/short?family=${family}&bulk=true`,
    `${all}/batch/${"a".repeat(129)}?family=${family}&bulk=true`,
    `${all}/batch/${id}%F0%9F%90%89?family=${family}&bulk=true`,
  ])
    await compare.same(`a batch by ${path.slice(24, 120)}`, 400, at(path, "owner"));
}

export async function stock(bench: Bench) {
  const { compare, at } = bench;
  for (const [query, right] of [
    // One is counted, and not told: where it is kept is not known.
    ["", [10, 11, 10]],
    ["limit=3&offset=1", [3, 11, 3]],
    ["offset=11", [0, 11, 0]],
    ["limit=0", [1, 11, 1]],
    [`catalogItemId=${card(cards.whole)}`, [4, 5, 4]],
    [`catalogItemId=${card(cards.whole)}&limit=1`, [1, 5, 1]],
    [`catalogItemId=%20${card(cards.whole)}`, [0, 0, 0]],
    [`catalogItemId=${card(cards.popular)}`, [0, 0, 0]],
    ["catalogItemId=%20", [10, 11, 10]],
    [`inventoryItemId=${item(listings.full)}`, [1, 1, 1]],
    [`inventoryItemId=%20${item(listings.full)}%20&limit=9`, [1, 1, 1]],
    [`inventoryItemId=${item(listings.full)}&catalogItemId=${card(cards.plain)}`, [1, 1, 1]],
    [`inventoryItemId=${item(items.named)}`, [1, 1, 1]],
    [`inventoryItemId=${item(items.odd)}`, [1, 1, 1]],
    [`inventoryItemId=${item(items.misplaced)}`, [0, 0, 0]],
    [`inventoryItemId=${item(listings.soldOut)}`, [0, 0, 0]],
    [`inventoryItemId=${item(listings.ofStranger)}`, [0, 0, 0]],
    ["inventoryItemId=%20", [10, 11, 10]],
  ] as const) {
    const { native } = await compare.same(`stock by ${query}`, 200, at(`${inventory}?${query}`, "owner"));
    expected(bench, `stock by ${query}`, native, () => shown(native), right);
  }
  await compare.same("the stock of stranger", 200, at(inventory, "stranger"));
  await compare.same("the stock of recovery", 200, at(inventory, "recovery"));
  for (const [name, caller, exists] of [
    ["Main", "owner", true],
    [" Main ", "owner", true],
    ["main", "owner", false],
    [words, "owner", true],
    ["Attic", "owner", false],
    ["Loft", "owner", false],
    ["Loft", "stranger", true],
    ["", "owner", false],
    [" ", "owner", false],
  ] as const) {
    const title = `a place called ${JSON.stringify(name)} by ${caller}`;
    const { native } = await compare.same(title, 200, at(named(name), caller));
    expected(bench, title, native, () => native.json(), { exists });
  }
  await compare.same("a place without a name", 200, at("/account/supply-locations/exists", "owner"));
}

export async function seller(bench: Bench) {
  const { compare, at } = bench;
  for (const caller of ["owner", "stranger", "recovery", "manager"] as const)
    for (const path of [availability, capacity]) await compare.same(`${path} of ${caller}`, 200, at(path, caller));
}

/** What a reader who is no one in particular must never be told. */
const hidden = [
  ownWords,
  "storageKey",
  "originalFilename",
  "sourceHash",
  "account_id",
  "inventory_item_id",
  "ship_from",
  "fee",
  "old.example.test",
  ...Object.values(accounts),
];

export async function open(bench: Bench) {
  const { compare, at } = bench;
  const none = { lowest_price_amount: null, lowest_price_currency_code: null };
  for (const [name, right] of [
    [
      "whole",
      {
        lowest_price_amount: "9.50",
        lowest_price_currency_code: "USD",
        active_listing_count: 3,
        total_visible_quantity: 8,
      },
    ],
    ["mixed", { ...none, active_listing_count: 2, total_visible_quantity: 8 }],
    [
      "slab",
      {
        lowest_price_amount: "25.00",
        lowest_price_currency_code: "USD",
        active_listing_count: 1,
        total_visible_quantity: 1,
      },
    ],
    [
      "popular",
      {
        lowest_price_amount: "0.00",
        lowest_price_currency_code: "USD",
        active_listing_count: crowd.length,
        total_visible_quantity: 4 * crowd.length,
      },
    ],
    ["unknown", { ...none, active_listing_count: 0, total_visible_quantity: 0 }],
  ] as const) {
    const { native } = await compare.same(`the market of ${name}`, 200, at(summary(cards[name]), "nobody"));
    expected(bench, `the market of ${name}`, native, () => native.json(), right);
  }
  const whole = [listings.cheap, listings.ofStranger, listings.full].map(listing);
  for (const [name, path, right] of [
    ["the whole", offered(cards.whole), whole],
    ["one of them", offered(cards.whole, `?listingId=${listing(listings.full)}`), whole.slice(2)],
    ["one sold out", offered(cards.whole, `?listingId=${listing(listings.soldOut)}`), []],
    ["one of a seller nobody knows", offered(cards.whole, `?listingId=${listing(listings.ofUnnamed)}`), []],
    ["one of a seller who is away", offered(cards.whole, `?listingId=${listing(listings.ofAway)}`), []],
    ["one that is paused", offered(cards.whole, `?listingId=${listing(listings.paused)}`), []],
    ["one without a version", offered(cards.whole, `?listingId=${listing(listings.odd)}`), []],
    ["one of another product", offered(cards.plain, `?listingId=${listing(listings.full)}`), []],
    ["the mixed", offered(cards.mixed), [listing(listings.euro), listing(listings.dollar)]],
    ["the graded", offered(cards.slab), [listing(listings.graded)]],
    ["one that is a draft", offered(cards.plain), []],
    ["nothing", offered(cards.unknown), []],
  ] as const)
    for (const caller of ["nobody", "owner", "checkout guest", "agent"] as const) {
      const { native } = await compare.same(`offered: ${name}, to ${caller}`, 200, at(path, caller));
      const told = () => native.json<Items>().items.map((one) => one.listing_id);
      expected(bench, `offered: ${name}, to ${caller}`, native, told, right);
      for (const word of hidden)
        compare.note(`offered: ${name}, to ${caller}`, native.text.includes(word) ? `tells ${word}` : null);
    }
  const { native } = await compare.same("offered: the crowd", 200, at(offered(cards.popular), "nobody"));
  expected(bench, "offered: the crowd", native, () => shown(native), [50, crowd.length, 50]);
  const last = listing(crowd.at(-2)!);
  const { native: named } = await compare.same(
    "offered: one of the crowd",
    200,
    at(offered(cards.popular, `?listingId=${last}`), "nobody"),
  );
  expected(bench, "offered: one of the crowd", named, () => shown(named), [1, 1, 1]);

  type Gallery = Readonly<{ public_gallery: readonly Readonly<{ photoId: string; assets: readonly unknown[] }>[] }>;
  const { native: pictured } = await compare.same("its photos", 200, at(offered(cards.whole), "nobody"));
  const photos = () =>
    pictured
      .json<Readonly<{ items: readonly Gallery[] }>>()
      .items.map((one) => one.public_gallery.map((photo) => [photo.photoId, photo.assets.length]));
  expected(bench, "its photos", pictured, photos, [[], [], [1, 6, 2, 9].map((n) => [photoId(n), 3])]);

  for (const query of ["?listingId=", "?listingId=%20", "?listingId=a%00", "?listingId=a&listingId=b"])
    await compare.same(`offered by ${query}`, 400, at(offered(cards.whole, query), "nobody"));
  await compare.same("offered: a product with a space", 200, at("/products/%20/listings", "nobody"));
  await compare.same("a product nobody can write", 200, at("/products/%F0%9F%90%89/market-summary", "nobody"));
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "listings.view", [
    ["GET", all, 200],
    ["GET", feeLocks, 200],
    ["GET", targets, 200],
    ["GET", single(999), 404],
    ["GET", coverage(999), 404],
    ["GET", fees(999), 404],
    ["GET", `${all}/batch/short`, 400],
    ["GET", inventory, 200],
    ["GET", named("Main"), 200],
    ["GET", availability, 200],
    ["GET", capacity, 200],
    ["GET", summary(cards.whole), 200, { needs: "nothing" }],
    ["GET", offered(cards.whole), 200, { needs: "nothing" }],
  ]);
}

/** What must never be in a log, besides what each caller sent. */
export const unspoken = [accounts.owner, listing(listings.full), item(listings.full), batches.done.id, words];

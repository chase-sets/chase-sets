import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { everywhere } from "./marketplace-offer-changes";
import { listing, listings, words, type Row } from "./marketplace-words";
import { expected } from "./payments-reads";
import { ago, day, hour } from "./times";

const { owner, stranger, recovery } = accounts;
const [pricing, before] = ["pricing-2", "pricing-1"];

const review = (account_id: string, change: Row = {}): Row => ({
  account_id,
  pricing_id: pricing,
  revision: 3,
  status: "ready",
  priced_at: ago(hour),
  updated_at: ago(hour),
  ...change,
});
const reviews: readonly Row[] = [
  review(owner),
  // A minute more than a day old, and priced again since.
  review(stranger, { priced_at: ago(day + 60_000), revision: 2_147_483_647 }),
  review(recovery, { status: "pricing", priced_at: null, revision: 1 }),
];

/** As many of each as its number says. */
const item = (n: number, change: Row = {}): Row => ({
  account_id: owner,
  inventory_item_id: id("inv", 1_200 + n),
  pricing_id: pricing,
  item_title: words,
  quantity: n,
  updated_at: ago(hour),
  ...change,
});
const usd = (price_amount: string | null, price_basis: string): Row => ({
  price_amount,
  price_basis,
  price_currency_code: "USD",
});
const items: readonly Row[] = [
  item(1, { ...usd("1.25", "rules"), product_summary: "b", item_subtitle: words }),
  item(2, { ...usd("2.5", "market"), product_summary: "a" }),
  item(3, { ...usd("3", "seller"), price_currency_code: "EUR", item_title: null }),
  item(4, { reason: "no-market-price" }),
  item(5, { reason: "rules-set-no-price", price_currency_code: "EUR" }),
  item(6, usd(null, "seller")),
  item(7, { ...usd("7", "rules"), blocked: true, reason: "photos-required" }),
  item(8, { ...usd("9999999999.99", "rules"), outcome: "listed", listing_id: id("lst", 1_208), attempts: 1 }),
  item(9, { ...usd("9", "seller"), blocked: true, outcome: "not-listed", reason: "listing-price-invalid" }),
  // Of the pricing before this one.
  item(10, { ...usd("10", "rules"), pricing_id: before }),
  item(11, { ...usd("11", "rules"), account_id: stranger }),
  item(12, { ...usd("12", "rules"), account_id: recovery, outcome: "listed", listing_id: id("lst", 1_212) }),
];

export async function seedUnlisted(db: PgTransactionalPool) {
  for (const row of reviews) await insert(db, "marketplace_unlisted_stock_reviews", row);
  for (const row of items) await insert(db, "marketplace_unlisted_stock_review_items", row);
}

export const unlisted = "/account/unlisted-stock";
export const unlistedItems = `${unlisted}/items`;

type Tally = Readonly<{ items: number; units: number }>;
type Summary = Readonly<{
  unlisted: Tally;
  review: Readonly<{
    status: string;
    pricesExpired: boolean;
    views: Readonly<Record<string, Tally>>;
    askingTotals: readonly Readonly<{ amount: string; currencyCode: string }>[];
  }> | null;
}>;

/** What a seller has not listed, what it would be listed at, and what became of it. */
export async function unlistedStock(bench: Bench) {
  const { compare, at } = bench;
  const flat = ({ items, units }: Tally) => [items, units];
  const none = [0, 0];
  for (const [caller, stock, right] of [
    // Three things that are in stock and that no listing is of.
    [
      "owner",
      [3, 12],
      [
        "ready",
        false,
        [
          [3, 6],
          [2, 9],
          [1, 6],
          [1, 7],
          [1, 8],
          [1, 9],
        ],
        ["9.00 EUR", "6.25 USD"],
      ],
    ],
    ["stranger", [0, 0], ["ready", true, [[1, 11], none, none, none, none, none], ["121.00 USD"]]],
    ["recovery", [0, 0], ["pricing", false, [none, none, none, none, [1, 12], none], []]],
  ] as const) {
    const name = `the unlisted stock of ${caller}`;
    const { native } = await compare.same(name, 200, at(unlisted, caller));
    const told = () => {
      const { unlisted, review } = native.json<Summary>();
      const { status, pricesExpired, views, askingTotals } = review!;
      const totals = askingTotals.map(({ amount, currencyCode }) => `${amount} ${currencyCode}`);
      return [flat(unlisted), [status, pricesExpired, Object.values(views).map(flat), totals]];
    };
    expected(bench, name, native, told, [stock, right]);
  }

  // What is left of a thing is not listed once the only listing of it is withdrawn.
  const became = (status: string) =>
    everywhere(bench, "UPDATE marketplace_listing_pages SET status = $1 WHERE listing_id = $2", [
      status,
      listing(listings.full),
    ]);
  await became("withdrawn");
  const more = await compare.same("unlisted stock with a withdrawn listing", 200, at(unlisted, "owner"));
  const left = () => flat(more.native.json<Summary>().unlisted);
  expected(bench, "unlisted stock with a withdrawn listing", more.native, left, [4, 15]);
  await became("active");

  const page = async (query: string, caller: CallerName, right: readonly number[]) => {
    const name = `unlisted items of ${caller} by ${query}`;
    const { native } = await compare.same(name, 200, at(`${unlistedItems}?${query}`, caller));
    const told = () => native.json<{ items: readonly { quantity: number }[] }>().items.map(({ quantity }) => quantity);
    expected(bench, name, native, told, right);
  };
  for (const [query, right] of [
    ["", [2, 1, 3]],
    ["view=ready&limit=2", [2, 1]],
    ["view=ready&limit=2&offset=2", [3]],
    ["offset=3", []],
    ["offset=9007199254740991", []],
    ["limit=0x2&offset=-0", [2, 1]],
    ["limit=%2B2&offset=%20", [2, 1]],
    ["limit=1&limit=ten", [2]],
    ["l%69mit=1&limit=2", [2]],
    ["%76iew=needs-price", [4, 5]],
    ["view=left-out&view=none", [6]],
    ["view=cannot-list", [7]],
    ["view=listed", [8]],
    ["view=not-listed&limit=200", [9]],
  ] as const)
    await page(query, "owner", right);
  await page("", "stranger", [11]);
  await page("view=listed", "recovery", [12]);
  await page("", "recovery", []);

  for (const query of [
    "limit=",
    "limit=0",
    "limit=201",
    "limit=1.5",
    "limit=ten",
    "limit=NaN",
    "offset=-1",
    "offset=Infinity",
    "offset=9007199254740992",
    "view=",
    "view=Ready",
    "view=%20ready",
    "sort=price",
    "view=ready&Limit=1",
    "constructor=1",
    "__proto__=1",
  ])
    await compare.same(`unlisted items by ${query}`, 400, at(`${unlistedItems}?${query}`, "owner"));
  // Without a name there is nothing a route finds.
  await page("=1&&", "owner", [2, 1, 3]);

  // A seller who never asked for prices has no review, and is told so.
  await everywhere(bench, "DELETE FROM marketplace_unlisted_stock_reviews WHERE account_id = $1", [recovery]);
  const { native } = await compare.same("unlisted stock without a review", 200, at(unlisted, "recovery"));
  expected(bench, "unlisted stock without a review", native, () => native.json<Summary>().review, null);
  await page("view=listed", "recovery", []);

  await everyCaller(bench, "listings.view", [
    ["GET", unlisted, 200],
    ["GET", unlistedItems, 200],
    ["GET", `${unlistedItems}?limit=0`, 400],
  ]);
}

import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench, Subject } from "./bench";
import { accounts, id, insert } from "./callers";
import { expected } from "./checkout-cart-changes";
import { added, noted } from "./checkout-cart-fixtures";
import {
  checkoutConfirms,
  confirm,
  feeOf,
  kindsOf,
  level,
  paid,
  payments,
  refused,
  required,
  says,
  usual,
  working,
} from "./checkout-confirms";
import { begin, judge, type Begun } from "./checkout-entry";
import { fill } from "./checkout-entry-fixtures";
import { sides, type ContextUrls } from "./databases";
import { composeTypeScriptApi, patience } from "./hosts";
import { contextOf, event } from "./inventory-stock";
import { measure, origin } from "./ordering-checkout-fixtures";
import { makes, ready } from "./payments-start";
import { stripeOf } from "./settlement-stripe";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Pools = ReturnType<typeof composeTypeScriptApi>["pools"];

/** The most cards an order takes. */
const most = 250;
/** From how many sellers they are bought, each time others. */
const crowds = [1, 25, most, most] as const;
/** The last of them, which are bought where there is no room for so many. */
const handed = crowds.length - 1;
/** Room for the largest confirmation, in MiB. As it is set in an environment a write may hold 32 in all. */
const roomy = { PLATFORM_API_NATIVE_ANSWERS_MIB: "256" };

/** As long as the names of real cards are. */
const names = {
  title: "Blastoise ex, Stellar Crown Special Illustration Rare",
  subtitle: "Pokemon, 2024, English, card 200 of 165",
};
const summary = "Near Mint, Holofoil, English";
const selectedOptions = ["condition", "finish", "language"].map((name) => ({
  dimensionId: `dim_${name.padEnd(26, "0")}`,
  optionId: `opt_${name.padEnd(26, "0")}`,
}));
const seller = (n: number) => id("acc", 10_000 + n);
const shelf = (n: number) => id("loc", 10_000 + n);

/** The number of a card that one of these crowds sells. */
const numberOf = (crowd: number, n: number) => 10_000 + crowd * 1_000 + n;
const known = (at: number) => ({
  catalog_catalog_item_id: id("cat", at),
  product_id: `${id("cat", at)}::near-mint`,
});

async function seedCard({ checkout, ordering, inventory }: Pools, at: number, by: number) {
  const ids = { ...known(at), seller_account_id: seller(by) };
  const offered = {
    ...ids,
    listing_id: id("lst", at),
    price_amount: "2.00",
    price_currency_code: "USD",
    listing_stream_version: 3,
    product_measure_snapshot: { catalogItemId: id("cat", at), productId: ids.product_id, ...measure },
    status: "active",
    updated_at: ago(hour),
  };
  await insert(checkout, "checkout_catalog_items", {
    catalog_item_id: id("cat", at),
    ...names,
    status: "active",
    updated_at: ago(day),
  });
  await insert(checkout, "checkout_marketplace_seller_options", { ...offered, listing_quantity_cap: 5 });
  await insert(ordering, "ordering_market_listing_inputs", {
    ...offered,
    inventory_item_id: id("inv", at),
    item_title: names.title,
    item_subtitle: names.subtitle,
    selected_options: selectedOptions,
    product_summary: summary,
    ship_from_code: "AUS",
    ship_from_address: origin,
    marketplace_sales_fee_unit_amount: "0.10",
    seller_net_unit_amount: "1.90",
    terms_schedule_id: "sch_1",
    terms_agreement_id: null,
    terms_resolved_at: "2026-11-01T00:00:00.000Z",
    quantity_cap: 5,
  });
  await insert(ordering, "ordering_inventory_item_inputs", {
    ...ids,
    item_id: id("inv", at),
    total_quantity: 5,
    last_stream_version: 1,
    updated_at: ago(day),
  });
  await createPostgresEventStore({ pool: inventory }).appendToStream({
    streamId: `inventory.item-${id("inv", at)}`,
    expectedVersion: "no_stream",
    context: contextOf(seller(by)),
    events: [
      event("inventory.item.created", {
        itemId: id("inv", at),
        accountId: seller(by),
        catalogItemId: id("cat", at),
        productId: ids.product_id,
        selectedOptions,
        gradedCard: null,
        storageLocationId: shelf(by),
        totalQuantity: 5,
        acquisitionCostAmount: null,
        acquisitionCostCurrencyCode: null,
      }),
    ],
  });
}

async function seedCards(urls: ContextUrls) {
  const api = composeTypeScriptApi(urls);
  const { checkout, ordering, inventory } = api.pools;
  try {
    for (let n = 0; n < most; n += 1) {
      const account = { account_id: seller(n), display_name: `Seller ${n}` };
      await insert(checkout, "checkout_seller_accounts", { ...account, slug: `large${n}` });
      await insert(ordering, "ordering_account_pages", { ...account, status: "active" });
      await insert(inventory, "inventory_storage_locations", {
        storage_location_id: shelf(n),
        account_id: seller(n),
        name: "A shelf",
        ship_from_code: "AUS",
      });
    }
    for (const [crowd, sellers] of crowds.entries())
      for (let n = 0; n < most; n += 1) await seedCard(api.pools, numberOf(crowd, n), n % sellers);
    await api.sync("inventory");
  } finally {
    await api.close();
  }
}

/** As many cards as an order takes, of one seller and of many. */
export const checkoutLarge: Subject = {
  ...checkoutConfirms,
  seed: async (urls) => {
    // Both hosts and their databases have more to do here than a buyer's page waits for.
    patience.timeoutMs = 20_000;
    const fixture = await checkoutConfirms.seed(urls);
    await seedCards(urls);
    return fixture;
  },
};

const line = (at: number): Row => ({
  ...known(at),
  buyer_account_id: accounts.stranger,
  line_id: id("cli", at),
  item_title: names.title,
  item_subtitle: names.subtitle,
  product_summary: summary,
  quantity: 1,
  selected_options: selectedOptions,
  created_at: ago(day + at * 1_000),
  updated_at: ago(hour + at * 1_000),
});

/** As the cart has them, so that each has to be taken out of it. */
const inCart = (at: number) =>
  added(accounts.stranger, at, "sold", {
    catalogItemId: known(at).catalog_catalog_item_id,
    productId: known(at).product_id,
    itemTitle: names.title,
    itemSubtitle: names.subtitle,
    selectedOptions,
    productSummary: summary,
    quantity: 1,
  });

/** A checkout of a cart of all that one of these crowds sells. */
async function opens(bench: Bench, name: string, crowd: number) {
  const { compare, databases } = bench;
  await ready(bench);
  says(bench);
  await level(bench);
  const all = Array.from({ length: most }, (_, n) => numberOf(crowd, n));
  for (const side of sides) {
    const db = databases.on(side, "checkout");
    const { rows } = await db.query<{ version: number }>(
      "SELECT coalesce(max(stream_version), 0)::int AS version FROM event_store_events WHERE stream_id = $1",
      [`checkout.cart-${accounts.stranger}`],
    );
    await noted(db, accounts.stranger, all.map(inCart), rows[0]!.version);
  }
  await bench.sync();
  await fill(bench, accounts.stranger, all.map(line));
  const source = await judge(bench, "stranger", {});
  const { typescript } = await compare.same(`${name}, begun`, 201, begin(bench, { source }, "stranger"));
  const opened = typescript.json<Begun>().session_id;
  const { rows } = await databases.on("native", "checkout").query<{ bytes: number }>(
    `SELECT octet_length(payload::text) AS bytes FROM event_store_events
        WHERE stream_id = $1 AND event_type = 'checkout.session.started'`,
    [`checkout.session-${opened}`],
  );
  compare.note(name, rows[0]!.bytes > 256 * 1024 ? null : `begins with only ${rows[0]!.bytes} bytes`);
  await bench.sync();
  await level(bench);
  stripeOf(bench).answers([], makes());
  return opened;
}

const ordered = (bench: Bench) => kindsOf(bench, "ordering", "ordering.order.created");

/**
 * It is told its fee, ordered and paid by the native host itself, which has the room. Each card is taken out of the cart
 * by itself, which took a release build 9 to 17 seconds and a debug build on a busy machine more than 30.
 */
export const from = (crowd: number) => async (bench: Bench) => {
  const sellers = crowds[crowd]!;
  const name = `${most} cards of ${sellers}`;
  await bench.restart(roomy);
  const opened = await opens(bench, name, crowd);
  const orders = await ordered(bench);
  const began = Date.now();
  const early = await refused(
    bench,
    `${name}, at another fee`,
    409,
    required,
    confirm(bench, opened, usual, "stranger"),
  );
  const right = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early) };
  const made = Date.now();
  await paid(bench, name, opened, "stranger", right);
  console.info(`${name}: ordered at both hosts in ${made - began} ms, and paid and told again in ${Date.now() - made}`);
  expected(bench, `the orders of ${name}`, (await ordered(bench)) - orders, sellers);
};

/** With the usual room it stores nothing of it and leaves each request whole to the TypeScript API, which pays once. */
export async function handsOver(bench: Bench) {
  const { compare } = bench;
  const name = `${most} cards there is no room for`;
  const relay = { relayed: true };
  await bench.restart();
  const opened = await opens(bench, name, handed);
  const orders = await ordered(bench);
  const early = await working(bench, () =>
    compare.same(`${name}, at another fee`, 409, confirm(bench, opened, usual, "stranger"), relay),
  );
  const right = { ...usual, marketplaceCheckoutFeeQuoteFingerprint: feeOf(early) };
  const ask = confirm(bench, opened, right, "stranger");
  await working(bench, () => compare.same(name, 200, ask, relay));
  for (const door of ["front", "back"] as const)
    await compare.same(`${name}, again, ${door}`, 200, ask, { ...relay, door });
  expected(bench, `the orders of ${name}`, (await ordered(bench)) - orders, crowds[handed]!);
  expected(bench, `the payments of ${name}`, payments(bench).length, 1);
}

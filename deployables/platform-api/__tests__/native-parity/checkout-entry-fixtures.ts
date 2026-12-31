import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench, Fixture } from "./bench";
import { accounts, id, insert } from "./callers";
import { carts } from "./checkout-cart-fixtures";
import { seedCheckout, sessionId } from "./checkout-fixtures";
import { sides, type ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";
import { contextOf, event } from "./inventory-stock";
import { buyer, measure, origin } from "./ordering-checkout-fixtures";
import { guest } from "./ordering-fixtures";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Cards that Checkout, Ordering and Inventory all know, by what is special about each. */
export const wares = {
  plain: 601,
  other: 602,
  /** Another seller has it for less. */
  cheaper: 603,
  /** It costs more by now, which Checkout has not heard. */
  dearer: 604,
  /** Nobody sells it any more, which Checkout has not heard. */
  gone: 605,
  /** The Catalog does not list it. */
  draft: 606,
  /** Checkouts keep it. */
  kept: 607,
  /** Only Checkout's copy of the Catalog has it. */
  unsold: 608,
} as const;
export type Ware = keyof typeof wares;
/** The Listing of another seller. */
export const lessAt = 653;

export const seller = { usual: id("acc", 61), other: id("acc", 62) } as const;
const shelf = (by: string) => id("loc", by === seller.usual ? 61 : 62);
export const card = (ware: Ware) => id("cat", wares[ware]);
export const product = (ware: Ware) => `${card(ware)}::`;
export const listing = (n: number) => id("lst", n);
export const item = (n: number) => id("inv", n);

type Sold = Readonly<{ n?: number; price?: string; asks?: string; seller?: string; total?: number }>;
/** `price` is what Checkout has heard, and `asks` what Ordering has. */
const sold: readonly (readonly [Ware, Sold])[] = [
  ["plain", { total: 400 }],
  ["other", { price: "7.25", seller: seller.other, total: 400 }],
  ["cheaper", {}],
  ["cheaper", { n: lessAt, price: "12.34", seller: seller.other }],
  ["dearer", { price: "5.00", asks: "6.00" }],
  ["gone", { asks: "" }],
  ["kept", { price: "3.10", total: 400 }],
];

const inCheckout = (ware: Ware, { n = wares[ware], price = "20.00", seller: by = seller.usual }: Sold): Row => ({
  listing_id: listing(n),
  seller_account_id: by,
  product_id: product(ware),
  catalog_catalog_item_id: card(ware),
  price_amount: price,
  price_currency_code: "USD",
  listing_stream_version: 3,
  listing_quantity_cap: 50,
  product_measure_snapshot: { catalogItemId: card(ware), productId: product(ware), ...measure },
  status: "active",
  updated_at: ago(hour),
});
const inOrdering = (
  ware: Ware,
  { n = wares[ware], price = "20.00", asks = price, seller: by = seller.usual, total = 40 }: Sold,
) => {
  const known = {
    seller_account_id: by,
    catalog_catalog_item_id: card(ware),
    product_id: product(ware),
    updated_at: ago(day),
  };
  return [
    [
      "ordering_market_listing_inputs",
      {
        ...known,
        listing_id: listing(n),
        inventory_item_id: item(n),
        item_title: `Card ${ware}`,
        item_subtitle: "Near mint",
        selected_options: [],
        product_summary: null,
        product_measure_snapshot: { catalogItemId: card(ware), productId: product(ware), ...measure },
        ship_from_code: "AUS",
        ship_from_address: origin,
        price_amount: asks,
        price_currency_code: "USD",
        listing_stream_version: 3,
        marketplace_sales_fee_unit_amount: "0.10",
        seller_net_unit_amount: (Number(asks) - 0.1).toFixed(2),
        terms_schedule_id: "sch_1",
        terms_agreement_id: null,
        terms_resolved_at: "2026-11-01T00:00:00.123456Z",
        quantity_cap: 50,
        status: "active",
      },
    ],
    ["ordering_inventory_item_inputs", { ...known, item_id: item(n), total_quantity: total, last_stream_version: 1 }],
  ] as const;
};

/** What Checkout and a preview of Ordering's know of the buyers, and what a checkout keeps of the sellers' stock. */
export async function seedCheckoutEntry(urls: ContextUrls): Promise<Fixture> {
  const fixture = await seedCheckout(urls);
  const api = composeTypeScriptApi(urls);
  try {
    const { checkout, ordering, inventory } = api.pools;
    // What the stranger had before they signed in is of cards that only Checkout knows.
    await checkout.query("DELETE FROM checkout_cart_line_pages WHERE buyer_account_id = $1", [carts.ofStranger]);
    for (const [n, by] of Object.values(seller).entries())
      await insert(checkout, "checkout_seller_accounts", {
        account_id: by,
        display_name: `Seller ${n}`,
        slug: `s${n}`,
      });
    for (const by of Object.values(seller))
      await insert(inventory, "inventory_storage_locations", {
        storage_location_id: shelf(by),
        account_id: by,
        name: "A shelf",
        ship_from_code: "AUS",
      });
    for (const [n, by] of [...Object.values(seller), ...Object.values(accounts), guest].entries())
      await insert(ordering, "ordering_account_pages", {
        account_id: by,
        display_name: `Account ${n}`,
        status: "active",
      });
    for (const ware of Object.keys(wares) as Ware[])
      await insert(checkout, "checkout_catalog_items", {
        catalog_item_id: card(ware),
        title: `Card ${ware}`,
        subtitle: "Near mint",
        status: ware === "draft" ? "draft" : "active",
        updated_at: ago(day),
      });
    const store = createPostgresEventStore({ pool: inventory });
    for (const [ware, of] of sold) {
      await insert(checkout, "checkout_marketplace_seller_options", inCheckout(ware, of));
      if (of.asks === "") continue;
      for (const [table, row] of inOrdering(ware, of)) await insert(ordering, table, row);
      const by = of.seller ?? seller.usual;
      await store.appendToStream({
        streamId: `inventory.item-${item(of.n ?? wares[ware])}`,
        expectedVersion: "no_stream",
        context: contextOf(by),
        events: [
          event("inventory.item.created", {
            itemId: item(of.n ?? wares[ware]),
            accountId: by,
            catalogItemId: card(ware),
            productId: product(ware),
            selectedOptions: [],
            gradedCard: null,
            storageLocationId: shelf(by),
            totalQuantity: of.total ?? 40,
            acquisitionCostAmount: null,
            acquisitionCostCurrencyCode: null,
          }),
        ],
      });
    }
    await api.sync("inventory");
    return { ...fixture, secrets: [...fixture.secrets, buyer.name, buyer.line1, buyer.email] };
  } finally {
    await api.close();
  }
}

/** A line of a cart: one of what is cheapest, unless it is said which Listing it is of. */
export const cartLine = (owner: string, n: number, ware: Ware, quantity = 1, of?: number): Row => ({
  buyer_account_id: owner,
  line_id: id("cli", n),
  catalog_catalog_item_id: card(ware),
  product_id: product(ware),
  item_title: `Card ${ware}`,
  quantity,
  selected_options: [],
  created_at: ago(day + n * 1_000),
  updated_at: ago(hour + n * 1_000),
  ...(of === undefined
    ? {}
    : {
        fulfillment_mode: "locked-listing",
        locked_listing_id: listing(of),
        selected_listing_id: listing(of),
        selected_listing_seller_account_id: seller.usual,
        selected_listing_price_amount: "20.00",
        selected_listing_price_currency_code: "USD",
        selected_listing_stream_version: 3,
        selected_listing_snapshot_source: "checkout-cart-request",
        selected_listing_snapshot_captured_at: "2026-12-01T10:00:00.120Z",
      }),
});

/** Puts these lines into a cart on both sides, and nothing else. */
export async function fill({ databases }: Bench, owner: string, lines: readonly Row[]) {
  for (const side of sides) {
    const db = databases.on(side, "checkout");
    await db.query("DELETE FROM checkout_cart_line_pages WHERE buyer_account_id = $1", [owner]);
    for (const line of lines) await insert(db, "checkout_cart_line_pages", line);
  }
}

/** A hold of a checkout in Inventory, and how its session names it. */
export const holdOf = (n: number, nth = 1) => id("hld", n * 10 + nth);
export const placed = (n: number, quantity: number, expiresAt: string, nth = 1) =>
  event("inventory.hold.placed", {
    holdId: holdOf(n, nth),
    accountId: seller.usual,
    itemId: item(wares.kept),
    quantity,
    reason: "Checkout reservation",
    notes: null,
    purpose: "checkout",
    sourceRef: { checkoutSessionId: sessionId(n), lineKey: `line_${nth}` },
    expiresAt,
  });
export const reservation = (n: number, quantity: number, expiresAt: string, nth = 1): Row => ({
  holdId: holdOf(n, nth),
  sellerAccountId: seller.usual,
  inventoryItemId: item(wares.kept),
  lineKey: `line_${nth}`,
  quantity,
  expiresAt,
  extensionCount: 0,
  status: "active",
});

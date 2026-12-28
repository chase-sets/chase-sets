import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { noted } from "./discovery-fixtures";
import { alerts, item, overlay, recent } from "./discovery-reads";
import * as fresh from "./freshness";
import type { Subscribed } from "./freshness";

/** Runs one statement on the discovery database of both sides. */
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "discovery").query(sql, [...values]);
};

/** What Google was sent of a listing, in a form nobody writes. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  const sent = (payload: string) =>
    everywhere(bench, "UPDATE discovery_google_shopping_feed_rows SET payload = $1 WHERE listing_id = $2", [
      payload,
      id("lst", 1),
    ]);
  await sent('"{ no JSON"');
  await compare.same("a listing whose feed cannot be read", 500, at("/listings/listing-1", "nobody"));
  await sent('{"offer": 1}');
  await compare.same("a listing whose feed can be read", 200, at("/listings/listing-1", "nobody"));
}

const ofItems: Subscribed = ["discovery-item-detail-projection", 3];
const ofMarket = "discovery-market-projection";
/** What else follows the Catalog, and what follows Marketplace. */
const restOfCatalog: readonly Subscribed[] = [
  ["discovery-category-projection", 2],
  ["discovery-google-shopping-feed-row-projection", 2],
  ["discovery-search-item-projection", 9],
];
const restOfMarketplace: readonly Subscribed[] = [
  ["discovery.offer-standing-projection", 1],
  ["discovery-product-alert-notification-projection", 2],
  ["discovery-listing-photo-projection", 1],
];

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const applied = (source: string, position: number, projections: readonly Subscribed[]) =>
    fresh.applied(bench, "discovery", source, position, projections);
  /** Eight contexts share the prefix, and the apps name the one they read. */
  const after = (path: string, sources: Readonly<Record<string, number>>, reads = "discovery"): Ask => {
    const ask = fresh.after(bench, path, sources);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: reads } };
  };
  const [aPage, aListing, categories] = [item(1), "/listings/listing-1", "/categories"];
  const details = overlay("charizard");

  for (const path of [aPage, details, aListing, categories])
    await compare.same(`${path} before it began`, 503, after(path, { catalog: noted.catalog }));
  await applied("catalog", noted.catalog, [ofItems]);
  await compare.same("a page waits for its market too", 503, after(aPage, { catalog: noted.catalog }));
  await applied("catalog", noted.catalog - 1, [[ofMarket, 2]]);
  await compare.same("one event behind", 503, after(aPage, { catalog: noted.catalog }));
  await compare.same("up to the event before", 200, after(aPage, { catalog: noted.catalog - 1 }));
  await applied("catalog", noted.catalog, [[ofMarket, 2]]);
  for (const path of [aPage, details])
    await compare.same(`${path} is there`, 200, after(path, { catalog: noted.catalog }));
  for (const path of [aListing, categories, "/accounts/stranger", "/sitemap-entity-counts", alerts])
    await compare.same(`${path} waits for the rest`, 503, after(path, { catalog: noted.catalog }));
  await applied("catalog", noted.catalog, restOfCatalog);
  for (const path of [aListing, categories, "/categories/pokemon", "/sitemap-entities/sets/1", alerts])
    await compare.same(`${path} when all is there`, 200, after(path, { catalog: noted.catalog }));

  // The TypeScript API waits for whichever context is named, and for all eight when none is. The
  // native host waits for the one it reads.
  const another = after(categories, { catalog: noted.catalog }, "marketplace");
  await compare.alone("a read that names another context", "typescript", another, "front", 503);
  await compare.alone("a read that names another context", "native", another, "front", 200);

  await compare.same("a page after an offer", 503, after(aPage, { marketplace: noted.marketplace }));
  await applied("marketplace", noted.marketplace, [[ofMarket, 3]]);
  await compare.same(
    "a page with the offer",
    200,
    after(aPage, { catalog: noted.catalog, marketplace: noted.marketplace }),
  );
  await compare.same("a listing after an offer", 503, after(aListing, { marketplace: noted.marketplace }));
  await applied("marketplace", noted.marketplace, restOfMarketplace);
  await compare.same("a listing with the offer", 200, after(aListing, { marketplace: noted.marketplace }));
  for (const [source, version] of [
    ["checkout", 1],
    ["identity", 2],
    ["inventory", 1],
    ["ordering", 1],
  ] as const) {
    await compare.same(`a page after a change in ${source}`, 503, after(aPage, { [source]: noted[source] }));
    await applied(source, noted[source], [[ofMarket, version]]);
    await compare.same(`a page with the change in ${source}`, 200, after(aPage, { [source]: noted[source] }));
  }

  await compare.same("a list that was just changed", 503, after(recent, { collections: noted.collections }));
  await compare.same("a page does not wait for a list", 200, after(aPage, { collections: noted.collections }));
  await applied("collections", noted.collections, [["discovery-saved-list-picker-projection", 1]]);
  await compare.same("a list with the change", 200, after(recent, { collections: noted.collections }));
  await compare.same("a list does not wait for the Catalog", 200, after(recent, { catalog: 99 }));

  await compare.same("an alert that was just set", 503, after(alerts, { discovery: noted.discovery }));
  await applied("discovery", noted.discovery, [
    ["discovery-product-alert-page-projection", 1],
    ["platform-policy-document-projection", 1],
  ]);
  await compare.same("an alert that is there", 200, after(alerts, { discovery: noted.discovery }));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  for (const [name, status, ask] of [
    ["a search for a cart", 200, at("/items/bulk-cart-preview", "nobody")],
    ["the printings of a page's items", 200, at("/items/card-variants?catalogItemIds=charizard,nothing", "nobody")],
    ["the printings of no item", 400, at("/items/card-variants", "nobody")],
    ["what somebody types", 200, at("/items/suggest?q=char", "nobody")],
    ["items like it", 404, at("/items/nothing/similar", "nobody")],
    ["what operators run", 401, at("/google-shopping/feed-rows", "nobody")],
    ["an alert that is paused", 401, at("/account/product-alerts/alr_1/pause", "nobody", { method: "POST", body: {} })],
    ["a path with a slash at its end", 404, at("/items/charizard/", "nobody")],
    ["no such path", 404, at("/nothing", "nobody")],
    ["a method the path does not have", 404, at("/items/charizard", "nobody", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/items/{id}" });
  await compare.same("handed back", 200, at("/items/charizard", "nobody"), relay);
  await compare.same("not handed back", 200, at("/categories", "nobody"));
  await bench.restart();
}

/** Nothing has been written, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["discovery_item_detail_pages", "catalog_item_id"],
    ["discovery_item_detail_product_contents", "line_id"],
    ["discovery_market_listings", "listing_id"],
    ["discovery_market_accounts", "account_id"],
    ["discovery_market_account_reviews", "review_id"],
    ["discovery_offer_demand_matches", "offer_id"],
    ["discovery_market_supply_items", "item_id"],
    ["discovery_categories", "category_id"],
    ["discovery_slug_redirects", "entity_kind, slug"],
    ["discovery_saved_list_picker", "list_id"],
    ["discovery_product_alert_pages", "alert_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "discovery");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/items/{id}/seller-overlay"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const secret of [...fixture.secrets, accounts.owner])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import { noted } from "./discovery-fixtures";
import { alerts, item, overlay, recent } from "./discovery-reads";
import { find } from "./discovery-item-search";
import { alike, pikachu, preview, printings, suggest } from "./discovery-search";
import { searched } from "./discovery-search-fixtures";
import { diagnostics, operator, syncJob } from "./discovery-shopping";
import * as fresh from "./freshness";
import type { Subscribed } from "./freshness";
import { ago, day } from "./times";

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

/** How long the TypeScript API may keep a policy it has read. */
const remembered = () => new Promise((resolve) => setTimeout(resolve, 1_200));

/** The words that stand for others are a policy. */
export async function vocabulary(bench: Bench) {
  const { compare, databases, at } = bench;
  const document = async (n: number, value: unknown, change: Readonly<Record<string, unknown>> = {}) => {
    for (const side of sides)
      await insert(databases.on(side, "discovery"), "platform_policy_documents", {
        document_id: id("pol", n),
        policy_key: "discovery.query-vocabulary",
        context_name: "discovery",
        schema_summary: "parity",
        status: "active",
        value,
        effective_from: ago(day),
        created_at: ago(day),
        updated_at: ago(day),
        ...change,
      });
    await remembered();
  };
  const finds = async (policy: string, word: string, count: number) => {
    const name = `${word} with ${policy}`;
    const found = await compare.same(name, 200, at(suggest(`q=${word}`), "nobody"));
    const told = found.native.json<Readonly<{ count: number }>>().count;
    compare.note(name, told === count ? null : `is ${told}, not ${count}`);
    await compare.same(`a cart of ${name}`, 200, at(preview(`search=${word}`), "nobody"));
  };
  await document(1, { expansions: { raichu: "pikachu" } });
  await finds("a policy of its own", "raichu", 2);
  await finds("a policy of its own", "zard", 0);
  await document(2, { expansions: { raichu: "wartortle" } }, { effective_from: ago(2 * day) });
  await document(3, { expansions: { raichu: "blastoise" } }, { effective_from: ago(-day) });
  await document(4, { expansions: { raichu: "lonely" } }, { effective_from: ago(day / 2), effective_until: ago(1) });
  await document(5, { expansions: { raichu: "eclair" } }, { effective_from: ago(day / 2), status: "archived" });
  await finds("policies that are not in force", "raichu", 2);
  await document(6, { expansions: {} }, { effective_from: ago(day / 3) });
  await finds("a policy without words", "raichu", 0);
  for (const [n, value] of [{ expansions: { Raichu: "pikachu" } }, { expansions: { raichu: 5 } }, []].entries()) {
    await document(7 + n, value, { effective_from: ago(day / (4 + n)) });
    for (const path of [suggest("q=pika"), preview()])
      await compare.same(`${path} with policy ${n} nobody can read`, 500, at(path, "nobody"));
    await compare.same(`nothing is typed with policy ${n}`, 200, at(suggest("q="), "nobody"));
  }
  await everywhere(bench, "DELETE FROM platform_policy_documents");
  await remembered();
  await finds("no policy", "zard", 1);
}

/** Rows of the search index and of the Catalog beside it, in forms nobody writes. */
export async function damaged(bench: Bench) {
  const { compare, at } = bench;
  const change = (table: string, column: string, key: string, value: unknown, of: string) =>
    everywhere(bench, `UPDATE ${table} SET ${column} = $1 WHERE ${key} = $2`, [value, of]);
  const names = (value: string) =>
    change("discovery_search_items", "category_names", "catalog_item_id", value, id("cit", searched.odd));
  await names("{}");
  await compare.same("what is typed of an item whose categories are no list", 500, at(suggest("q=wart"), "nobody"));
  await names('["Odd"]');
  await compare.same("what is typed of an item whose categories are a list", 200, at(suggest("q=wart"), "nobody"));

  const rule = (column: string, value: string) =>
    change("discovery_search_catalog_blueprint_dimensions", column, "blueprint_id", value, "blu_odd");
  const cart = at(preview("search=blastoise"), "nobody");
  await rule("allowed_option_ids", "{}");
  await compare.same("a cart of an item whose options are no list", 500, cart);
  await rule("allowed_option_ids", "[]");
  await compare.same("a cart of an item without options", 200, cart);
  await rule("applies_when", '[{"dimensionId": 5}]');
  await compare.alone("a cart of an item with a condition nobody can read", "native", cart, "front", 500);
  await rule("applies_when", "[]");

  // The prices are part of a set's page, and nothing a cart's preview tells.
  const price = (value: string) =>
    change("discovery_market_listings", "price_amount", "listing_id", value, id("lst", 401));
  await price("call me");
  await compare.same("a set with a price that is no number", 500, at("/sets/scarlet-violet", "nobody"));
  await compare.alone("a cart beside such a price", "native", at(preview("search=pikachu"), "nobody"), "front", 200);
  await price("12.50");
  await compare.same("a set whose prices are numbers", 200, at("/sets/scarlet-violet", "nobody"));

  await everywhere(bench, "ALTER TABLE discovery_search_items RENAME TO discovery_search_items_away");
  for (const path of [suggest("q=pika"), preview(), printings(pikachu), "/sets/scarlet-violet"])
    await compare.same(`${path.slice(0, 40)} without the index`, 500, at(path, "nobody"));
  await compare.alone("items like one without the index", "native", at(alike(pikachu), "nobody"), "front", 500);
  await everywhere(bench, "ALTER TABLE discovery_search_items_away RENAME TO discovery_search_items");
  await compare.same("items like one with the index", 200, at(alike(pikachu), "nobody"));
}

const ofItems: Subscribed = ["discovery-item-detail-projection", 3];
const ofMarket = "discovery-market-projection";
/** What else follows the Catalog, and what follows Marketplace. */
const restOfCatalog: readonly Subscribed[] = [
  ["discovery-category-projection", 2],
  ["discovery-google-shopping-feed-row-projection", 2],
  ["discovery-search-item-projection", 9],
  ["discovery-reference-artwork-projection", 1],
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
  const after = (
    path: string,
    sources: Readonly<Record<string, number>>,
    reads = "discovery",
    caller?: CallerName,
  ): Ask => {
    const ask = fresh.after(bench, path, sources, caller);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: reads } };
  };
  const [aPage, aListing, categories] = [item(1), "/listings/listing-1", "/categories"];
  const details = overlay("charizard");
  const [typed, cart, named, like] = [suggest("q=pika"), preview("search=pikachu"), printings(pikachu), alike(pikachu)];
  const [set, search] = ["/sets/scarlet-violet", find("tag=mouse")];

  for (const path of [aPage, details, aListing, categories, typed, cart, named, like, set, search])
    await compare.same(`${path} before it began`, 503, after(path, { catalog: noted.catalog }));
  await applied("catalog", noted.catalog, [ofItems]);
  await compare.same("a page waits for its market too", 503, after(aPage, { catalog: noted.catalog }));
  await applied("catalog", noted.catalog - 1, [[ofMarket, 2]]);
  await compare.same("one event behind", 503, after(aPage, { catalog: noted.catalog }));
  await compare.same("up to the event before", 200, after(aPage, { catalog: noted.catalog - 1 }));
  await applied("catalog", noted.catalog, [[ofMarket, 2]]);
  for (const path of [aPage, details, cart, named])
    await compare.same(`${path} is there`, 200, after(path, { catalog: noted.catalog }));
  for (const path of [
    ...[aListing, categories, "/accounts/stranger", "/sitemap-entity-counts", alerts],
    ...[typed, like, set, search],
  ])
    await compare.same(`${path} waits for the rest`, 503, after(path, { catalog: noted.catalog }));
  for (const path of [diagnostics(), syncJob("nothing")])
    await compare.same(`${path} waits too`, 503, after(path, { catalog: noted.catalog }, "discovery", operator));
  await applied("catalog", noted.catalog, restOfCatalog);
  for (const [path, status] of [
    [diagnostics(), 200],
    [syncJob("nothing"), 404],
  ] as const)
    await compare.same(`${path} is there`, status, after(path, { catalog: noted.catalog }, "discovery", operator));
  for (const path of [
    ...[aListing, categories, "/categories/pokemon", "/sitemap-entities/sets/1", alerts],
    ...[typed, like, set, search],
  ])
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
    ["a path with a slash at its end", 404, at("/items/charizard/", "nobody")],
    ["no such path", 404, at("/nothing", "nobody")],
    ["a method the path does not have", 404, at("/items/charizard", "nobody", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/items/{id}" });
  await compare.same("handed back", 200, at("/items/charizard", "nobody"), relay);
  await compare.same("not handed back", 200, at("/categories", "nobody"));
  await bench.restart({ DISCOVERY_SUGGESTION_READER_ORIGIN: "http://reader.example.test:8080" });
  await compare.same("what another service looks up", 200, at(suggest("q=pika"), "nobody"), relay);
  await compare.same("what it does not", 200, at(preview("search=pikachu"), "nobody"));
  await bench.restart();
}

/** Both sides have stored the same, and nothing private is in what the native host tells others. */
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
    ["discovery_search_items", "catalog_item_id"],
    ["discovery_search_catalog_reference_records", "reference_record_id"],
    ["discovery_google_shopping_feed_rows", "row_id"],
    ["discovery_google_shopping_sync_jobs", "created_at, job_id"],
    ["discovery_google_shopping_sync_job_events", "created_at, job_id, sequence"],
    ["discovery_anonymous_product_alert_intents", "created_at, intent_id"],
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "discovery");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/items/{id}/seller-overlay"],
    ...["search_queries_total", "search_query_duration_ms"].map(
      (metric) => ["what was counted", hosts.exported(), `chase_sets_discovery_${metric}`] as const,
    ),
    ...["waiter", "load"].map(
      (of) => ["what was timed", hosts.exported(), `chase_sets_discovery_query_embedding_${of}_duration_ms`] as const,
    ),
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const secret of [...fixture.secrets, accounts.owner])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

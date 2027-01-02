import { UCP_CAPABILITIES, UCP_VERSION } from "@chase-sets/platform-runtime/ucp-contracts";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { Subject } from "./bench";
import { accounts, id, insert } from "./callers";
import { seedDiscovery } from "./discovery-fixtures";
import { searched } from "./discovery-search-fixtures";
import { discovery } from "./discovery-subject";
import { composeTypeScriptApi } from "./hosts";
import { offer, orders as made, seedOrderingCheckout } from "./ordering-checkout-fixtures";
import { seedOrdering } from "./ordering-fixtures";
import { ordering } from "./ordering-subject";
import { ago, day } from "./times";

const { catalogSearch, catalogLookup, checkout, order } = UCP_CAPABILITIES;
const spec = "https://agent.example.test/spec";
const offers = (...names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, [{ version: UCP_VERSION, spec, schema: spec }]]));

/** What a platform says of itself. */
export const platform = (capabilities: unknown, more: object = {}) => ({
  ucp: { version: UCP_VERSION, services: {}, payment_handlers: {}, capabilities, ...more },
});
const whole = platform(offers(catalogSearch, catalogLookup, checkout, order));

/** Where platforms say it. Nobody answers there, so only what is kept can be read. */
const at = (name: string) => `https://agent.example.test/${name}`;
export const profiles = {
  /** Under which every agent of the fixtures was let in. */
  granted: at("profile"),
  other: at("other"),
  searching: at("searching"),
  finding: at("finding"),
  older: at("older"),
  newer: at("newer"),
  without: at("without"),
  expired: at("expired"),
  misshapen: at("misshapen"),
  unknown: at("unknown"),
} as const;

const kept: readonly (readonly [address: string, profile: unknown, expires: string])[] = [
  [profiles.granted, whole, ago(-day)],
  [profiles.other, whole, ago(-day)],
  [profiles.searching, platform(offers(catalogSearch)), ago(-day)],
  [profiles.finding, platform(offers(catalogLookup)), ago(-day)],
  [profiles.older, platform(offers(catalogSearch, catalogLookup), { version: "2025-01-01" }), ago(-day)],
  [
    profiles.newer,
    platform(
      Object.fromEntries(
        [catalogSearch, catalogLookup].map((name) => [name, [{ version: "2099-01-01", spec, schema: spec }]]),
      ),
    ),
    ago(-day),
  ],
  [profiles.without, platform(undefined), ago(-day)],
  [profiles.expired, whole, ago(day)],
  [profiles.misshapen, { ucp: { version: UCP_VERSION } }, ago(-day)],
];

export const profileGrants = ["SELECT, INSERT, UPDATE, DELETE ON platform_ucp_agent_profiles"];

/** `keys` is what those say they sign with that agents and people come from. */
export async function seedProfiles(control: PgQueryable, keys?: Readonly<Record<string, readonly unknown[]>>) {
  for (const [profile_url, profile, expires_at] of kept)
    await insert(control, "platform_ucp_agent_profiles", {
      profile_url,
      profile: { ...(profile as object), ...(keys?.[profile_url] && { keys: keys[profile_url] }) },
      fetched_at: ago(2 * day),
      expires_at,
      updated_at: ago(2 * day),
    });
}

/** Pages of what a search finds. The box has nothing to be sold at, and the rest of the index has no page. */
export async function seedPages(db: PgQueryable) {
  const page = (n: number, title: string, more: object = {}) =>
    insert(db, "discovery_item_detail_pages", {
      catalog_item_id: id("cit", n),
      slug: `searched-${n}`,
      title,
      title_i18n: { defaultLocale: "en", values: { en: title } },
      status: "active",
      updated_at: ago(day),
      ...more,
    });
  await page(searched.pikachu, "Pikachu", {
    description: "A mouse. “Rúnir” \u{1f409} <b>",
    // One on a site of ours, one elsewhere, one that is no address and one that is not safe.
    image_urls: ["https://cdn.example/a.jpg", "https://else.example/b.jpg", "none", "http://cdn.example/c.jpg"],
    image_fallback: { url: "https://cdn.example/f.jpg", alt: "", usage: "permanent", variants: {} },
  });
  await page(searched.reversed, "Pikachu", { image_urls: ["/relative.jpg", "https://photos.example.test/p.jpg"] });
  await page(searched.charizard, "Charizard VMAX", {
    product_asset_sets: [{ selectedOptions: [], imageUrls: ["https://cdn.example/set.jpg"] }],
  });
  await page(searched.box, "Scarlet Elite Trainer Box");
  // Without decimals, with three, one nobody can express, and one that is no currency.
  for (const [n, price_amount, price_currency_code] of [
    [601, "1200", "JPY"],
    [602, "1200.00", "JPY"],
    [603, "1200.50", "JPY"],
    [604, "1.234", "KWD"],
    [605, "9.99", "USD"],
    [606, "5.00", "XQQ"],
    [607, "7.999", "USD"],
  ] as const)
    await insert(db, "discovery_market_listings", {
      listing_id: id("lst", n),
      listing_slug: `priced-${n}`,
      account_id: accounts.stranger,
      inventory_item_id: id("inv", n),
      catalog_catalog_item_id: id("cit", searched.charizard),
      product_id: `product_${n}`,
      item_title: n % 2 ? "Charizard VMAX" : null,
      product_summary: n % 3 ? "Near Mint" : null,
      selected_options: [],
      product_measure_snapshot: {},
      price_amount,
      price_currency_code,
      listing_stream_version: 1,
      quantity_cap: 1,
      supply_total_quantity: 1,
      status: "active",
      created_at: ago(5 * day),
      updated_at: ago(day),
    });
}

/** The mount has the address of each of these, and may read nothing where a subject does not say so. */
const addresses = {
  discovery: [],
  ordering: [],
  checkout: [],
  "commercial-terms": [],
  inventory: [],
  marketplace: [],
  pricing: [],
  fulfillment: [],
  settlement: [],
  channels: [],
};

/** What agents read of the catalog is Discovery's, and what their platforms said is the platform's own. */
export const agentCommerce: Subject = {
  ...discovery,
  mount: "agent-commerce",
  others: [...discovery.others, "commercial-terms", "pricing", "fulfillment", "settlement", "channels"],
  grants: { ...addresses, ...discovery.grants, control: profileGrants },
  hasStreams: false,
  seed: async (urls) => {
    const fixture = await seedDiscovery(urls);
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      await seedPages(pools.discovery!);
      await seedProfiles(pools.control!);
      return fixture;
    } finally {
      await close();
    }
  },
};

/** The same as tools, whose calls are counted in the platform's own database. */
export const agentShopTools: Subject = { ...agentCommerce, hasStreams: true, keepsCalls: true };

const orderGrant = `SELECT ON ordering_order_pages, ordering_order_line_pages, ordering_account_pages,
        ordering_payment_deadline_inputs, ordering_fulfillment_cancellation_inputs, ordering_order_payment_disputes`;

/** The same mount over Ordering's orders. Its grants are all that an order takes. */
export const agentOrders: Subject = {
  ...ordering,
  mount: "agent-commerce",
  others: [...ordering.others, "discovery", "pricing", "channels"],
  grants: {
    ...addresses,
    ordering: [orderGrant],
    control: profileGrants,
  },
  seed: async (urls) => {
    const fixture = await seedOrdering(urls);
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      await seedProfiles(pools.control!);
      return fixture;
    } finally {
      await close();
    }
  },
};

/** Orders that came of checkouts, by how far each is. The owner bought all but one of them. */
export const bought = {
  waiting: made.made[0],
  ready: made.made[1],
  readyToo: made.inPart[0],
  cancelled: made.finished[1],
  ofAnother: made.finished[0],
  unknown: 9_999,
} as const;

/** The same mount over checkouts. Its grants are all that a checkout and what it would come to take. */
export const agentCheckouts: Subject = {
  ...ordering,
  mount: "agent-commerce",
  others: [...ordering.others, "discovery", "pricing", "channels"],
  grants: {
    ...addresses,
    ordering: [
      orderGrant,
      `SELECT ON ordering_market_listing_inputs, ordering_inventory_item_inputs, ordering_inventory_hold_inputs,
        ordering_catalog_card_variants, ordering_offer_order_admissions, ordering_order_source_claims,
        ordering_seller_open_order_claims, ordering_seller_order_capacity_inputs,
        ordering_listing_purchase_limit_claims, ordering_listing_purchase_limit_usage, ordering_listing_quantities,
        ordering_listing_quantity_claims, ordering_listing_quantity_start, ordering_postage_policy_pages,
        ordering_postage_policy_history, platform_policy_documents`,
    ],
    checkout: ["SELECT ON checkout_session_pages, checkout_payment_summary_pages, event_store_events"],
    "commercial-terms": ["SELECT ON platform_policy_documents"],
    control: profileGrants,
  },
  seed: async (urls) => {
    const fixture = await seedOrderingCheckout(urls);
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      await seedProfiles(pools.control!);
      const db = pools.ordering;
      const { waiting, ready, readyToo, ofAnother } = bought;
      const named = (...orders: readonly number[]) => orders.map((order) => id("ord", order));
      await db.query(
        `UPDATE ordering_order_pages SET status = 'ready-for-fulfillment', ready_for_fulfillment_at = $1
          WHERE order_id = ANY($2)`,
        [ago(day), named(ready, readyToo)],
      );
      await db.query("UPDATE ordering_order_pages SET buyer_account_id = $1 WHERE order_id = ANY($2)", [
        accounts.stranger,
        named(ofAnother),
      ]);
      await db.query("UPDATE ordering_order_line_pages SET listing_id = $1 WHERE order_id = ANY($2)", [
        offer("plain"),
        named(waiting, ready, readyToo),
      ]);
      return fixture;
    } finally {
      await close();
    }
  },
};

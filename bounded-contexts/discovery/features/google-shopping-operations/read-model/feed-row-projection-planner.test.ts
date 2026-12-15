import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryResult } from "@chase-sets/event-core-postgres";
import { afterEach, expect, it, vi } from "vitest";
import { buildGoogleShoppingFeedRowProjectionHandlers } from "../api/projection";

type Facts = Record<string, unknown>;
type Case = {
  name: string;
  type?: string;
  streamId?: string;
  data?: Record<string, unknown>;
  listings?: string[];
  facts?: Facts[];
  indexing?: boolean;
  throws?: boolean;
};

const base: Facts = {
  listing_id: "lst_1",
  listing_slug: "charizard-lst_1",
  account_id: "acct_1",
  catalog_catalog_item_id: "item_1",
  product_id: "prod_1",
  item_title: "Charizard",
  item_subtitle: "Base Set",
  selected_options: [{ dimensionId: "condition", optionId: "near-mint", optionCode: "NM", optionLabel: "Near Mint" }],
  product_summary: "Holo rare",
  ship_from_code: "78701",
  price_amount: "51.25",
  price_currency_code: "USD",
  listing_stream_version: 7,
  shipping_allowance_percentage_bps: 500,
  quantity_cap: 3,
  status: "active",
  seller_listing_availability_status: "available",
  seller_account_status: "active",
  catalog_title: "Charizard",
  catalog_subtitle: "4/102",
  catalog_description: "Fire-type Pokémon",
  catalog_status: "published",
  image_urls: ["https://images.chasesets.com/charizard.jpg"],
  product_asset_sets: [],
  image_fallback: null,
  product_schema: { productForm: "single", dimensions: [{ dimensionId: "condition", dimensionName: "Condition" }] },
};

const option = (dimensionId: string, optionId: string, extra: Record<string, unknown> = {}) => [
  { dimensionId, optionId, ...extra },
];
const variant = (publicUrl: unknown, width: unknown, extra: Record<string, unknown> = {}) => ({
  role: "catalog-detail",
  publicUrl,
  width,
  height: 600,
  ...extra,
});
const noImages = { image_urls: [], product_asset_sets: [], image_fallback: null };

const listingCases: [string, Facts, boolean?][] = [
  ["eligible", {}],
  ["indexing off", {}, false],
  ["withdrawn tombstone", { status: "withdrawn" }],
  ["exact half rounds up", { price_amount: "0.125" }],
  ["binary value below half", { price_amount: "1.005", shipping_allowance_percentage_bps: 333 }],
  ["hex price and padded currency", { price_amount: " 0x1F ", price_currency_code: " usd " }],
  ["price from 1e21 keeps exponent", { price_amount: "1e21", shipping_allowance_percentage_bps: 10000 }],
  ["infinite price", { price_amount: "Infinity" }],
  ["negative price", { price_amount: "-5" }],
  ["blank price", { price_amount: " \u00a0 " }],
  ["sharp s uppercases to three letters", { price_amount: "12.345", price_currency_code: "uß" }],
  ["short currency", { price_currency_code: "US" }],
  ["negative allowance drops shipping price", { shipping_allowance_percentage_bps: -100 }],
  ["sold out", { quantity_cap: 0 }],
  ["seller defaults", { seller_listing_availability_status: null, seller_account_status: "" }],
  ["seller away and suspended", { seller_listing_availability_status: "away", seller_account_status: "suspended" }],
  ["no ship from", { ship_from_code: " \ufeff" }],
  ["encoded slug", { listing_slug: " Café/ß \u00a0" }],
  ["next line is not trimmed", { listing_slug: "\u0085" }],
  ["blank slug", { listing_slug: "  " }],
  ["empty catalog title wins", { catalog_title: "" }],
  ["item title and blank subtitle", { catalog_title: null, catalog_subtitle: "\ufeff", item_subtitle: "Ignored" }],
  ["summary fallback", { catalog_description: "  ", product_summary: " Summary " }],
  ["no description", { catalog_description: null, product_summary: null }],
  ["condition from option text", { selected_options: option("finish", "x", { optionLabel: "Mint" }) }],
  ["factory sealed", { selected_options: option("edition", "Factory_Sealed") }],
  ["brand new", { selected_options: option("state", "brand-new") }],
  ["renewed is ambiguous", { selected_options: option("Condition", "renewed") }],
  ["sealed form without condition", { selected_options: [], product_schema: { productForm: "sealed" } }],
  ["lot form without condition", { selected_options: [], product_schema: { productForm: "lot" } }],
  [
    "malformed options and later dimension names",
    {
      selected_options: [
        null,
        5,
        "x",
        [1],
        { dimensionId: " ", optionId: "a" },
        { dimensionId: "foil", optionId: "rainbow" },
        { dimensionId: "condition", optionId: "lp", optionCode: "LP", optionLabel: "  ", numericValue: 3 },
      ],
      product_schema: {
        productForm: " single",
        canonicalDimensionOrder: [{ dimensionId: "condition", dimensionName: "Cond A" }, "x"],
        dimensions: [{ dimensionId: "condition", dimensionName: "Condition" }, { dimensionId: "foil" }],
      },
    },
  ],
  [
    "double encoded json columns",
    {
      selected_options: JSON.stringify(option("condition", "lightly-played")),
      product_schema: JSON.stringify({ productForm: "single" }),
      image_urls: JSON.stringify(["https://images.chasesets.com/x.jpg"]),
    },
  ],
  [
    "asset variants sort and skip",
    {
      ...noImages,
      product_asset_sets: [
        {
          variants: [
            5,
            "x",
            [1],
            { role: "thumbnail", publicUrl: "https://images.chasesets.com/t.jpg", width: 9000 },
            variant("https://images.chasesets.com/400.jpg", 400),
            variant("https://images.chasesets.com/800a.jpg", 800, { density: 1 }),
            variant("http://images.chasesets.com/1200.jpg", "1200"),
            variant("https://images.chasesets.com/800b.jpg", 800, { density: 2 }),
          ],
        },
      ],
    },
  ],
  [
    "small asset dimensions",
    {
      ...noImages,
      product_asset_sets: [
        { variants: [variant("https://images.chasesets.com/a.jpg", "50")] },
        { variants: [variant("https://images.chasesets.com/b.jpg", 120, { height: [99] })] },
        { variants: [variant("https://images.chasesets.com/c.jpg", {}, { height: undefined })] },
      ],
    },
  ],
  ["trimmed url after non strings", { image_urls: [5, null, " https://images.chasesets.com/b.jpg\u00a0"] }],
  [
    "non public hosts",
    {
      image_urls: [
        "http://localhost/a.png",
        "https://cdn.staging.chasesets.com/x",
        "https://foo.local/x",
        "https://127.0.0.1/y",
        "ftp://x/y",
      ],
    },
  ],
  ["invalid url", { image_urls: ["not a url"] }],
  ["no images", noImages],
  [
    "permanent fallback",
    { ...noImages, image_fallback: { url: "https://images.chasesets.com/f.jpg", usage: "permanent" } },
  ],
  [
    "loading fallback",
    { ...noImages, image_fallback: { url: "https://images.chasesets.com/f.jpg", usage: "loading-only" } },
  ],
  ["unreached non string fallback", { image_fallback: { url: 7, usage: "permanent" } }],
  ["fallback without url", { ...noImages, image_fallback: { usage: "permanent" } }],
  [
    "missing widths sort by density",
    {
      ...noImages,
      product_asset_sets: [
        {
          variants: [
            variant("https://images.chasesets.com/a.jpg", undefined, { density: 1 }),
            variant("https://images.chasesets.com/b.jpg", undefined, { density: 2 }),
          ],
        },
      ],
    },
  ],
  [
    "infinite widths stay consistent",
    {
      ...noImages,
      product_asset_sets: [
        {
          variants: [
            variant("https://images.chasesets.com/a.jpg", 300),
            variant("https://images.chasesets.com/b.jpg", "Infinity", { density: 1 }),
            variant("http://images.chasesets.com/c.jpg", "Infinity", { density: 2 }),
          ],
        },
      ],
    },
  ],
  [
    "one missing width of two",
    {
      ...noImages,
      product_asset_sets: [
        {
          variants: [
            variant("https://images.chasesets.com/a.jpg", "wide"),
            variant("https://images.chasesets.com/b.jpg", 300, { density: 2 }),
          ],
        },
      ],
    },
  ],
  [
    "equal keys keep order and extreme widths",
    {
      ...noImages,
      product_asset_sets: [
        {
          variants: [
            variant("https://images.chasesets.com/low.jpg", -1e308),
            variant("http://images.chasesets.com/first.jpg", 1e308),
            variant("http://images.chasesets.com/second.jpg", 1e308),
            variant("https://images.chasesets.com/middle.jpg", 300),
          ],
        },
      ],
    },
  ],
  [
    "coerced small dimensions",
    {
      ...noImages,
      product_asset_sets: [
        { variants: [variant("https://images.chasesets.com/a.jpg", true)] },
        { variants: [variant("https://images.chasesets.com/b.jpg", 300, { height: " 0x10 " })] },
      ],
    },
  ],
  [
    "unreached non string asset url",
    {
      ...noImages,
      product_asset_sets: [{ variants: [variant("https://images.chasesets.com/a.jpg", 800), variant(5, 400)] }],
    },
  ],
  [
    "fallback stored as json text",
    { ...noImages, image_fallback: JSON.stringify({ url: "https://images.chasesets.com/f.jpg", usage: "permanent" }) },
  ],
  [
    "fallback stored as json scalar",
    { ...noImages, image_fallback: JSON.stringify("https://images.chasesets.com/f.jpg") },
  ],
  ["ligature currency", { price_currency_code: "ﬀx" }],
  ["dotless i currency", { price_currency_code: "usdı" }],
  ["long s currency", { price_currency_code: "uſd" }],
  ["dotted capital i before new", { selected_options: option("state", "İnew") }],
  ["capital condition dimension", { selected_options: option("CONDITION", "x", { optionLabel: "Peppermint" }) }],
  ["unicode title", { catalog_title: "Pokémon 😀\u2028", catalog_subtitle: '"quoted" \\ \u0001' }],
];

const cases: Case[] = [
  ...listingCases.map(
    ([name, overrides, indexing]): Case => ({
      name,
      facts: [{ ...base, ...overrides }],
      indexing,
    }),
  ),
  { name: "created", type: "catalog.catalog-item.created", streamId: "other", data: { itemId: "item_1" } },
  {
    name: "display identity",
    type: "catalog.catalog-item.display-identity-resolved",
    streamId: "other",
    data: { catalogItemId: "item_1", itemId: "ignored" },
  },
  ...[
    "field-value-cleared",
    "published",
    "metadata-revised",
    "image-urls-set",
    "product-asset-sets-set",
    "image-fallback-set",
    "image-fallback-cleared",
    "retired",
    "archived",
  ].map((kind): Case => ({ name: kind, type: "catalog.catalog-item." + kind, data: { itemId: "ignored" } })),
  {
    name: "several listings and a vanished one",
    listings: ["lst_a", "lst_b", "lst_gone"],
    facts: [
      { ...base, listing_id: "lst_a" },
      { ...base, listing_id: "lst_b", listing_slug: "b", price_amount: "3" },
    ],
  },
  ...(
    [
      ["unparseable options", { selected_options: "not json" }],
      ["null asset set", { product_asset_sets: [null] }],
      ["asset set without variant list", { product_asset_sets: [{ variants: "x" }] }],
      ["null variant", { product_asset_sets: [{ variants: [null] }] }],
      ["reached non string fallback", { ...noImages, image_fallback: { url: 7, usage: "permanent" } }],
      ["reached non string asset url", { ...noImages, product_asset_sets: [{ variants: [variant(1, 300)] }] }],
      ["string dimension order that is not json", { product_schema: { canonicalDimensionOrder: "nope" } }],
      ["empty array asset set", { product_asset_sets: [[]] }],
      ["string asset set", { product_asset_sets: ["x"] }],
    ] as const
  ).map(([name, overrides]): Case => ({ name, facts: [{ ...base, ...overrides }], throws: true })),
];

afterEach(() => {
  vi.unstubAllEnvs();
});

// Record the incumbent's actual binds, not a second implementation of the mapping.
it("pins every incumbent feed row write for the Rust projection", async () => {
  const records: string[] = [];
  const statements: Record<string, string> = {};
  for (const entry of cases) {
    const type = entry.type ?? "catalog.catalog-item.field-value-set";
    const streamId = entry.streamId ?? "catalog.item-item_1";
    const data = entry.data ?? { fieldId: "f" };
    const facts = entry.facts ?? [base];
    const listings = entry.listings ?? facts.map((row) => String(row.listing_id));
    const indexing = entry.indexing ?? true;
    vi.stubEnv("CHASE_SETS_MARKETPLACE_INDEXING", indexing ? "true" : "off");
    const writes: unknown[][] = [];
    const handlers = buildGoogleShoppingFeedRowProjectionHandlers({
      async query<Row>(sql: string, values: readonly unknown[] = []): Promise<PgQueryResult<Row>> {
        if (sql.includes("LEFT JOIN discovery_market_accounts")) {
          statements.facts = sql;
          return { rows: facts.filter((row) => row.listing_id === values[0]) as Row[] };
        }
        if (sql.includes("INSERT INTO discovery_google_shopping_feed_rows")) {
          statements.upsert = sql;
          writes.push(["upsert", ...values]);
        } else if (sql.includes("INSERT INTO discovery_google_shopping_incremental_sync_requests")) {
          statements.enqueue = sql;
          writes.push(["enqueue", ...values]);
        } else {
          expect(sql).toMatch(/^SELECT .*listing_id.* FROM .*discovery_market_listings/u);
          writes.push(["affected", ...values]);
          return { rows: listings.map((listing_id) => ({ listing_id }) as Row) };
        }
        return { rows: [], rowCount: 1 };
      },
    });
    const event = buildTransportEvent(type, data, {
      streamId,
      timing: { occurredAt: "2026-01-01T00:00:00.000Z", recordedAt: "2026-03-04T05:06:07.089Z" },
    });
    const run = handlers[type]!(event);
    if (entry.throws) {
      await expect(run, entry.name).rejects.toThrow();
    } else {
      await run;
      expect(writes.filter(([kind]) => kind === "upsert").length, entry.name).toBeGreaterThan(0);
    }
    records.push(
      JSON.stringify({
        name: entry.name,
        event: { type, streamId, data, timing: { recordedAt: event.timing.recordedAt } },
        indexing,
        listings,
        facts,
        ...(entry.throws ? { throws: true } : { writes }),
      }),
    );
  }
  expect(
    Object.keys(buildGoogleShoppingFeedRowProjectionHandlers({ query: async () => ({ rows: [] }) })).sort(),
  ).toEqual([...new Set(cases.map((entry) => entry.type ?? "catalog.catalog-item.field-value-set"))].sort());
  await expect(records.join("\n") + "\n").toMatchFileSnapshot("./feed-row-projection-backend/feed-row-binds.ndjson");
  // The Rust statements must be these texts; only the paged listing read differs.
  await expect(JSON.stringify(statements, null, 2) + "\n").toMatchFileSnapshot(
    "./feed-row-projection-backend/incumbent-statements.json",
  );
});

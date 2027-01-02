import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { accounts, id, insert } from "./callers";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

const item = (n: number) => id("cit", n);
const card = "bpr_seed_pokemon_card_single";
const oddBlueprint = "blu_odd";

/** Items of the search index, by what is known of them. */
export const searched = {
  pikachu: 401,
  reversed: 402,
  native: 403,
  box: 404,
  charizard: 405,
  odd: 406,
  alone: 407,
  sold: 408,
  tied: 409,
  tiedToo: 410,
  oddlyAsked: 411,
  hidden: 412,
} as const;
/** More of one kind than a preview or a set's page tells. */
export const many = 260;

const printing = (valueLabel: unknown) => ({ fieldId: "fld_seed_card_variant", value: "printing", valueLabel });
const rarity = (value: string) => ({ fieldId: "fld_rarity", label: "Rarity", value, valueLabel: value.toUpperCase() });
const ofSet = (referenceId: string) => ({ typeKey: "set", label: "Set", referenceId, referenceLabel: "A set" });
const may = (dimensionId: string, optionId: string) => ({ dimensionId, optionId, optionLabel: optionId });
const thumbnail = (publicUrl: unknown, width: unknown, density: unknown = 1) => ({
  role: "thumbnail",
  publicUrl,
  width,
  density,
});
/** Numbers as PostgreSQL keeps them, which is not how a server writes them. */
const numbers = JSON.parse('{"whole":1.0,"small":1e-7,"large":1e21,"half":0.5}') as unknown;

const inIndex = (n: number, title: string, change: Row = {}): Row => ({
  catalog_item_id: item(n),
  slug: `searched-${n}`,
  title,
  title_i18n: { defaultLocale: "en", values: { en: title } },
  status: "active",
  updated_at: ago(n * hour),
  ...change,
});
/** What a search may name in words: a condition, a grading company and a grade. */
const named = [
  ["chc_seed_condition_mint", "dim_seed_condition", "Mint", { code: "mint" }],
  ["chc_seed_grading_company_psa", "dim_seed_grading_company", "PSA", { code: "psa" }],
  ["chc_seed_grade_gem_mint_10", "dim_seed_grade", "Gem Mint 10", { code: "gem-mint-10", numeric_value: "10" }],
] as const;
const terms = [
  [searched.pikachu, "pikachu"],
  [searched.reversed, "pikachu"],
  [searched.charizard, "charizard"],
  [searched.charizard, "vmax"],
  [searched.odd, "wartortle"],
  [searched.oddlyAsked, "blastoise"],
  [searched.alone, "lonely"],
] as const;
const itemRows: readonly Row[] = [
  inIndex(searched.pikachu, "Pikachu", {
    subtitle: "Scarlet & Violet",
    subtitle_i18n: { defaultLocale: "en", values: { en: "Scarlet & Violet" } },
    display_badges: [{ key: "holo", label: "Holo" }],
    description: "A mouse. \u201cR\u00fanir\u201d \u{1f409} <b>",
    blueprint_id: card,
    blueprint_name: "Single",
    category_names: ["Pok\u00e9mon", "Cards", "Cards"],
    category_slugs: ["pokemon", "cards"],
    tags: ["lightning", "mouse"],
    field_filter_values: [rarity("rare"), printing("  Holofoil ")],
    reference_filter_values: [ofSet("ref-sv1")],
    dimension_filter_values: [
      may("dim_form", "opt_raw"),
      may("dim_form", "opt_slab"),
      may("dim_grade", "opt_ten"),
      may("dim_grade", "opt_nine"),
      may("dim_label", "opt_gold"),
      may("dim_finish", "opt_blank"),
    ],
    image_urls: ["", "  ", 7, null, "https://cdn.example/raw.jpg", "https://cdn.example/raw.jpg"],
    product_asset_sets: [
      { variants: [{ role: "search-card", publicUrl: "https://cdn.example/card.png", width: 350, density: 1 }] },
      {
        variants: [
          thumbnail("https://cdn.example/800.png", 800, 2),
          thumbnail("https://cdn.example/400.png", "400", "1"),
          thumbnail("https://cdn.example/none.png", "wide"),
          thumbnail("  ", 100),
          thumbnail("https://cdn.example/200.png", 200.5, 2),
        ],
        more: numbers,
      },
    ],
    image_fallback: { url: "https://cdn.example/f.jpg", more: numbers },
    set_code: "sv1",
    card_number: "25",
    lowest_price_amount: "9.99",
    lowest_price_currency_code: "USD",
    visible_quantity: 3,
  }),
  inIndex(searched.reversed, "Pikachu", {
    blueprint_id: card,
    category_names: ["Pok\u00e9mon"],
    category_slugs: [],
    field_filter_values: [rarity("common"), printing("Parallel Set - Reverse Foil")],
    reference_filter_values: [ofSet("ref-sv1"), ofSet("ref-other")],
    dimension_filter_values: [may("dim_form", "opt_raw")],
    product_asset_sets: [{ variants: [thumbnail("https://cdn.example/only.png", null, 3)] }],
    lowest_price_amount: "0.50",
    lowest_price_currency_code: "USD",
    visible_quantity: 0,
  }),
  inIndex(searched.native, "\u30ea\u30b6\u30fc\u30c9\u30f3 ex", {
    language_code: "ja",
    category_names: [],
    category_slugs: ["pokemon"],
    tags: ["fire"],
    field_values_text: "\u30ea\u30b6 \u30b6\u30fc \u30fc\u30c9 \u30c9\u30f3",
  }),
  inIndex(searched.box, "Scarlet Elite Trainer Box", {
    category_names: ["Sealed"],
    category_slugs: ["sealed"],
    blueprint_id: "blu_nobody_knows",
    field_filter_values: [printing("Of an unknown kind")],
  }),
  inIndex(searched.charizard, "Charizard VMAX", {
    category_names: ["Pok\u00e9mon"],
    category_slugs: ["pokemon"],
    tags: ["fire"],
    set_code: "cel",
    card_number: "20",
    field_values_text: "020 189 cel",
    reference_filter_values: [ofSet("ref-sv1")],
    blueprint_id: card,
    field_filter_values: [printing(""), printing("Second")],
  }),
  inIndex(searched.odd, "Wartortle", {
    slug: "",
    category_names: ["Odd"],
    category_slugs: ["odd"],
    tags: {},
    image_urls: '"none"',
    product_asset_sets: {},
    image_fallback: "[]",
    field_filter_values: [printing(9.5)],
    blueprint_id: "bpr_seed_magic_card_print",
    title_i18n: "5",
  }),
  inIndex(searched.alone, "Lonely", {
    image_fallback: '"text"',
    dimension_filter_values: named.map(([optionId, dimensionId]) => may(dimensionId, optionId)),
  }),
  inIndex(searched.sold, "Pikachu of old", { status: "archived", category_slugs: ["pokemon"] }),
  // The same distance from the first one, so that their titles decide, and then their ids.
  inIndex(searched.tied, "\u00c9clair", { category_slugs: ["pokemon"] }),
  inIndex(searched.tiedToo, "eclair", { category_slugs: ["pokemon"] }),
  inIndex(searched.oddlyAsked, "Blastoise", {
    blueprint_id: oddBlueprint,
    dimension_filter_values: [may("dim_odd", "opt_odd")],
  }),
  inIndex(searched.hidden, "Pikachu to come", { status: "draft", blueprint_id: card }),
];
/** The cards of `editionSet`, by Catalog's words for their printing. */
export const editionItems: readonly Row[] = [
  ["1st Edition", "first"],
  ["1st Edition", "first"],
  ["Shadowless", "shadowless"],
  [" Shadowless - Red Cheeks ", "red-cheeks"],
  ["Standard Set", "standard"],
  ["Standard Set", "standard"],
  ["Standard Set Foil", "standard-foil"],
  ["1999-2000 Print", "last-print"],
  ["Special Print - Cosmos Foil", "special-cosmos"],
  ["Parallel Set - Reverse Foil", "reverse"],
  ["1st Edition", "first", "draft"],
  // No search finds a blank value.
  ["1st Edition", " "],
].map(([valueLabel, value, status = "active"], n) =>
  inIndex(421 + n, `Card ${n} of an edition`, {
    status,
    field_filter_values: [rarity("common"), { ...printing(valueLabel), value }],
    // The first is of a section too, and is found under both.
    reference_filter_values: [ofSet("ref-editions"), ...(n === 0 ? [ofSet("ref-gallery")] : [])],
  }),
);

const dimensions = [
  ["dim_form", "Form"],
  ["dim_grade", "Grade"],
  ["dim_label", "Label"],
  ["dim_finish", "Finish"],
  ["dim_odd", "Odd"],
] as const;
const options = [
  ["opt_raw", "dim_form", "Raw"],
  ["opt_slab", "dim_form", "Slab"],
  ["opt_gone", "dim_form", "Gone", { status: "retired" }],
  ["opt_ten", "dim_grade", "10", { numeric_value: "10.0", applies_when: [asks("dim_form", "opt_slab")] }],
  ["opt_nine", "dim_grade", "9", { numeric_value: "NaN" }],
  ["opt_gold", "dim_label", "Gold", { applies_when: [asks("dim_grade", "opt_ten")] }],
  ["opt_blank", "dim_finish", ""],
  ["opt_odd", "dim_odd", "Odd", { applies_when: { odd: true } }],
  ...named,
] as const;
function asks(dimensionId: string, ...optionIds: readonly string[]) {
  return { dimensionId, optionIds };
}
const rules: readonly Row[] = [
  { dimension_id: "dim_form", required: true, allowed_option_ids: ["opt_raw", "opt_slab", "opt_gone", "opt_none"] },
  // Before the grade it depends on.
  { dimension_id: "dim_label", allowed_option_ids: ["opt_gold"], display_order: 1 },
  {
    dimension_id: "dim_grade",
    required: true,
    applies_when: [asks("dim_form", "opt_slab")],
    allowed_option_ids: ["opt_nine", "opt_ten"],
    display_order: 2,
  },
  { dimension_id: "dim_finish", allowed_option_ids: ["opt_blank"], display_order: 3 },
  { dimension_id: "dim_nobody_knows", required: true, display_order: 4 },
  {
    blueprint_id: oddBlueprint,
    dimension_id: "dim_odd",
    required: true,
    applies_when: { odd: true },
    allowed_option_ids: ["opt_odd"],
  },
];

const pictured = (name: string) => ({ url: `https://cdn.example/${name}.webp`, width: 640, height: 231 });
const related = (referenceId: unknown) => ({ relationshipType: "part-of", referenceId });
const reference = (key: string, type_key: string, change: Row = {}): Row => ({
  reference_record_id: `ref-${key}`,
  type_key,
  key,
  name: `The ${key}`,
  status: "active",
  updated_at: ago(3 * day),
  ...change,
});
const references: readonly Row[] = [
  reference("sv1", "set", {
    slug: "scarlet-violet",
    attributes: { abbreviation: " ", "scrydex-set-code": "SV1", "release-date": "2023-03-31", "card-count": " 0198 " },
    relationships: [related("ref-series"), related("ref-nobody"), related(5), { odd: true }],
  }),
  reference("series", "series", { slug: "a-series", relationships: [related("ref-sv1"), related("ref-game")] }),
  reference("game", "product-line", { name: "Pok\u00e9mon TCG", relationships: [related("ref-other-game")] }),
  reference("other-game", "product-line"),
  reference("other", "expansion", {
    slug: "other-set",
    attributes: { code: "", "a-set-code": 5, "release-date": "", "card-count": 0.5 },
    relationships: {},
  }),
  reference("empty", "set", { slug: "empty-set", attributes: [], relationships: '"none"' }),
  reference("counted", "set", { slug: "counted-set", attributes: { "card-count": 151 } }),
  reference("broken", "set", { slug: "broken-set", relationships: [null] }),
  reference("retired", "set", { slug: "retired-set", status: "retired" }),
  reference("many", "set", { slug: "many-set" }),
  // The game is looked for four steps away, and not five.
  ...[0, 1, 2, 3, 4].map((n) =>
    reference(`step-${n}`, "set", {
      slug: `step-${n}`,
      relationships: [related(n === 4 ? "ref-game" : `ref-step-${n + 1}`)],
    }),
  ),
];
/** A release printed in several editions. The index has its id in lower case. */
export const editionSet = reference("Editions", "set", { slug: "edition-set", updated_at: ago(day) });
const sectionOf = (referenceId: string) => ({ relationshipType: "section-of", referenceId });
/** The parts of it, and what is none: one not public yet and one that only belongs to it. */
export const editionSections: readonly Row[] = [
  reference("Gallery", "set", {
    name: "The Editions: Gallery",
    slug: "edition-gallery",
    relationships: [related("ref-series"), sectionOf("ref-Editions")],
  }),
  reference("vault", "expansion", { slug: "edition-vault", relationships: [sectionOf("ref-Editions")] }),
  reference("later", "set", { slug: "edition-later", status: "draft", relationships: [sectionOf("ref-Editions")] }),
  reference("beside", "set", { slug: "edition-beside", relationships: [related("ref-Editions")] }),
  reference("lost", "set", { slug: "edition-lost", relationships: [sectionOf("ref-nobody")] }),
];

const selected = (optionId: string) => [{ dimensionId: "dim_form", optionId }];
const listing = (n: number, of: number, price: string, change: Row = {}): Row => ({
  listing_id: id("lst", n),
  listing_slug: `searched-listing-${n}`,
  account_id: accounts.stranger,
  inventory_item_id: id("inv", n),
  catalog_catalog_item_id: item(of),
  product_id: `product_${n}`,
  selected_options: selected("opt_raw"),
  product_measure_snapshot: { weightOunces: 0.07 },
  price_amount: price,
  price_currency_code: "USD",
  listing_stream_version: 1,
  quantity_cap: 4,
  supply_total_quantity: 3,
  status: "active",
  created_at: ago(5 * day),
  updated_at: ago(day),
  ...change,
});
const listings: readonly Row[] = [
  listing(401, searched.pikachu, "12.50"),
  listing(402, searched.pikachu, "9.990", { selected_options: selected("opt_slab") }),
  listing(403, searched.pikachu, "1.00", { status: "paused" }),
  // Prices in two currencies are not compared.
  listing(404, searched.reversed, "3.00"),
  listing(405, searched.reversed, "2.00", { price_currency_code: "CAD" }),
];

const vector = (...first: readonly number[]) => [...first, ...new Array<number>(1_024 - first.length).fill(0)];
const embeddings = [
  [searched.pikachu, vector(1)],
  [searched.reversed, vector(0.98, 0.1)],
  [searched.charizard, vector(0.97)],
  [searched.box, vector(0.99)],
  [searched.tied, vector(0.5)],
  [searched.tiedToo, vector(0.5)],
  [searched.odd, vector(-0.25)],
  [searched.sold, vector(1)],
] as const;

export async function seedSearch(db: PgQueryable) {
  const ordered = (rows: readonly Row[]) => rows.map((row) => ({ updated_at: ago(day), ...row }));
  for (const [table, rows] of [
    ["discovery_search_items", itemRows],
    ["discovery_search_catalog_dimensions", dimensions.map(([dimension_id, name]) => ({ dimension_id, name }))],
    [
      "discovery_search_catalog_dimension_options",
      options.map(([option_id, dimension_id, label, change = {}]) => ({ option_id, dimension_id, label, ...change })),
    ],
    [
      "discovery_search_catalog_blueprint_dimensions",
      ordered(rules).map((rule) => ({
        blueprint_id: card,
        applies_when: [],
        allowed_option_ids: [],
        ...rule,
      })),
    ],
    ["discovery_search_catalog_reference_records", references],
    [
      "discovery_reference_artwork",
      // The others have no row, as every set has none before its first picture.
      [
        { reference_record_id: "ref-sv1", logo: pictured("sv1-logo"), symbol: pictured("sv1-symbol") },
        { reference_record_id: "ref-game", logo: pictured("game-logo") },
        { reference_record_id: "ref-other", logo: null, symbol: null },
      ],
    ],
    ["discovery_search_item_identity_terms", terms.map(([n, term]) => ({ catalog_item_id: item(n), term }))],
    ["discovery_market_listings", listings],
    [
      "discovery_slug_redirects",
      [
        ["old-scarlet", "ref-sv1", "a-name-in-between"],
        ["older-scarlet", "ref-nobody", "scarlet-violet"],
        // The set that has the name now comes before the one that had it.
        ["other-set", "ref-sv1", "scarlet-violet"],
        ["lost-scarlet", "ref-nobody", "nowhere"],
      ].map(([slug, entity_id, target_slug]) => ({ entity_kind: "reference-record", slug, entity_id, target_slug })),
    ],
  ] as const satisfies readonly (readonly [string, readonly Row[]])[])
    for (const row of rows) await insert(db, table, row);

  await db.query(
    `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, reference_filter_values, tags, updated_at)
      SELECT 'many-' || lpad(n::text, 3, '0'), 'many-' || n, 'Many ' || n % 7, 'active', $2::jsonb, '["many"]', $3
      FROM generate_series(1, $1::integer) AS n`,
    // To the millisecond, as events are recorded and as a page after another one asks for them.
    [many, JSON.stringify([ofSet("ref-many")]), ago(day).replace("456Z", "Z")],
  );
  await db.query(
    `UPDATE discovery_search_items SET
      search_text = setweight(to_tsvector('english', title), 'A') || to_tsvector('english', field_values_text),
      search_text_simple = setweight(to_tsvector('simple', title), 'A') || to_tsvector('simple', field_values_text)`,
  );
  for (const [n, embedding] of embeddings)
    await db.query("UPDATE discovery_search_items SET search_embedding = $1::halfvec WHERE catalog_item_id = $2", [
      JSON.stringify(embedding),
      item(n),
    ]);
}

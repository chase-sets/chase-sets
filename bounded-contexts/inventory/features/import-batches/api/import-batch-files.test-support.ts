import {
  SELLER,
  type CreateRequest,
  type Data,
  type ImportJobs,
  type SavedListRequest,
} from "../../../tests/import-batch-jobs-native-parity-test-harness";

// What the import lane's parity specs ask it to import: files of every source, and
// the Catalog, links and shelves that their rows are matched to. All of it is made up.

export type Values = Readonly<Record<string, string>>;

export const numbered = (rows: readonly Values[]) => rows.map((values, i) => ({ rowNumber: i + 2, values }));
/** What is asked for with a seller's file of these rows. */
export const file = (
  sourceKey: NonNullable<CreateRequest["sourceKey"]>,
  rows: readonly Values[],
  given: Partial<CreateRequest> = {},
): CreateRequest => ({ sourceKey, parsedRows: numbered(rows), defaultStorageLocationId: "loc_main", ...given });
export const own = (...rows: Values[]) => file("native-csv", rows, { defaultStorageLocationId: null });
/** A row that is accepted as it is. */
export const good = { catalogItemId: "cat_sealed", storageLocationId: "loc_main", totalQuantity: "3" };
export const many = (count: number) => own(...Array.from({ length: count }, () => good));
export const priced = { Quantity: "1", Price: "4.99", Currency: "USD" };
/** A row of a TCGplayer Live export. */
export const live = (id: string, total = "1", given: Values = {}): Values => ({
  ...{ "TCGplayer Id": id, "Product Line": "Test", "Set Name": "Test Set", "Product Name": "Test Dragon", Title: "" },
  ...{ Number: "012/165", Rarity: "Rare", Condition: "Near Mint", "TCG Market Price": "4.50", "TCG Direct Low": "" },
  ...{ "TCG Low Price With Shipping": "5.10", "TCG Low Price": "4.25", "Total Quantity": total },
  ...{ "Add to Quantity": "0", "TCG Marketplace Price": "4.99", "Photo URL": "", ...given },
});
/** A file of each source, and what its rows come to. */
export const files: Readonly<Record<string, CreateRequest>> = {
  own: own(
    {
      ...{ catalogItemId: "cat_card", "option:Condition": "Near Mint", "option:Printing": "normal" },
      ...{ Location: "back room", totalQuantity: "2", "Purchase Date": "2026-11-30T10:00:00+02:00" },
      ...{ acquisitionCostAmount: "1.5", acquisitionCostCurrencyCode: "USD", sellerSku: "Own-1", rowNote: "A note" },
      ...{ listingPriceAmount: "4.99", listingPriceCurrencyCode: "usd", listingQuantityCap: "2" },
    },
    { Barcode: "012345678905", storageLocationId: "loc_main", totalQuantity: "1" },
    { sellerSku: "NM-1", storageLocationId: "loc_main", totalQuantity: "1" },
    { sellerSku: "Twin-1", storageLocationId: "loc_main", totalQuantity: "1" },
    { ...good, productId: "cat_sealed::older" },
    { ...good, importSkipReason: "Left out by its source.", rowNote: "A note" },
    { totalQuantity: "1" },
  ),
  "own-replaces": {
    ...own({ ...good, totalQuantity: "0" }, { ...good, totalQuantity: "-1" }),
    quantityMode: "replace",
  },
  tcgplayer: file("tcgplayer-csv", [
    { SKU: "5001", "Product ID": "9001", "Product Name": "Test Dragon", Condition: "Near Mint", ...priced },
    { SKU: "5005", ...priced },
    { SKU: "7001", ...priced },
    { SKU: "5999", "Product ID": "9002", ...priced },
    { SKU: "5999", "Seller SKU": "Box-1", ...priced },
    { SKU: "5999", "Product ID": "9999", ...priced },
    { SKU: "5001", Quantity: "1" },
  ]),
  "tcgplayer-live": file(
    "tcgplayer-csv",
    [
      live("7001"),
      live("5002", "4"),
      live("5003", "0"),
      live("C-1001"),
      live("5999", "2", { "Add to Quantity": "-1" }),
    ],
    { quantityMode: "replace" },
  ),
  ebay: file("ebay-csv", [
    { "Item number": "11001", "Custom label": "Own-1", "Available quantity": "1", "Current price": "4.99" },
    { "Variation ID": "12001", "Available quantity": "1", "Start price": "$40", Currency: "USD" },
    { "Item ID": "11999", ePID: "13001", "Condition Name": "graded", ...priced },
    { "Item ID": "11998", UPC: "012345678905", ...priced },
    { "Item ID": "11997", SKU: "Slab-1", ...priced },
  ]),
  shopify: file("shopify-csv", [
    { "Variant ID": "21001", "Variant Inventory Qty": "3", "Variant Price": "4.99", Currency: "USD" },
    { "Product ID": "22001", "Option1 Value": "Lightly Played", "option:Printing": "Holofoil", ...priced },
    { Handle: "Sealed-Box", "New On Hand": "1,000", Price: "1,250.00", Currency: "USD" },
  ]),
  whatnot: file("whatnot-csv", [
    { "Listing ID": "31001", Condition: "Near Mint", ...priced },
    { "Inventory ID": "32001", ...priced },
    { "Product ID": "33001", ...priced },
    { SKU: "Words-1", ...priced },
  ]),
  cardtrader: file("cardtrader-csv", [
    { "Article ID": "41001", ...priced },
    { "Blueprint ID": "43001", Condition: "Near Mint", ...priced },
    { "TCGplayer ID": "9001", Condition: "Near Mint", ...priced },
    { idProduct: "44001", ...priced },
  ]),
};
/** The Product of `cat_card` that most rows name. */
export const NEAR = "cat_card::dim_condition:opt_nm|dim_printing:opt_normal";
export const savedList = {
  requestId: "3f0c1a52-7d64-4b1e-9a35-5c2d8e7f6b10",
  source: {
    ...{ sourceKind: "saved-list", listId: "list_b", listVersion: 3 },
    lines: [
      ["cat_card", NEAR, { dim_condition: "opt_nm", dim_printing: "opt_normal" }, 2] as const,
      ["cat_card", "cat_card::older", { dim_condition: "opt_nm", dim_printing: "opt_normal" }, 1] as const,
      ["cat_sealed", "cat_sealed::", {}, 0] as const,
    ].map(([catalogItemId, productId, options, trackedQuantity], i) => ({
      ...{ rowId: `row_${i}`, lineId: `line_${i}`, trackedQuantity },
      product: {
        ...{ catalogItemId, productId },
        selectedOptions: Object.entries(options).map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
      },
    })),
  },
} as unknown as SavedListRequest;

type Option = Readonly<{ optionId: string; code: string; label: string; appliesWhen?: unknown }>;
export const option = (optionId: string, code: string, label: string): Option => ({ optionId, code, label });
export const dimension = (
  dimensionId: string,
  dimensionName: string,
  options: readonly Option[],
  given: Data = {},
) => ({
  ...{ dimensionId, dimensionName, required: true, appliesWhen: [] as unknown, allowedOptions: options as unknown },
  ...given,
});
export const when = (dimensionId: string, ...optionIds: string[]) => ({ appliesWhen: [{ dimensionId, optionIds }] });
export const schemaOf = (...dimensions: ReturnType<typeof dimension>[]) => ({
  canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
  dimensions,
});
const nearMint = option("opt_nm", "near-mint", "Near Mint");
const condition = dimension("dim_condition", "Condition", [
  nearMint,
  option("opt_lp", "lightly-played", "Lightly Played"),
]);
const printing = dimension("dim_printing", "Printing", [
  option("opt_normal", "normal", "Normal"),
  option("opt_holo", "holofoil", "Holofoil"),
]);
const form = dimension("dim_form", "Form", [option("opt_raw", "raw", "Raw"), option("opt_graded", "graded", "Graded")]);
const grader = dimension("dim_grader", "Grader", [option("opt_psa", "psa", "PSA")], when("dim_form", "opt_graded"));
const wear = dimension("dim_wear", "Wear", [option("opt_new", "new", "New")], when("dim_form", "opt_raw"));
const finish = dimension("dim_finish", "Finish", [option("opt_foil", "foil", "Foil")], { required: false });

/** Catalog Items by the schema of their Products. The odd ones Catalog never writes. */
const catalog: Readonly<Record<string, unknown>> = {
  cat_card: schemaOf(condition, printing),
  cat_slab: schemaOf(form, grader, wear),
  cat_finish: schemaOf(finish),
  cat_plain: schemaOf(),
  cat_sealed: null,
  cat_draft: schemaOf(condition),
  odd_empty: {},
  odd_list: [],
  odd_text: "none",
  odd_undimensioned: { canonicalDimensionOrder: [] },
  odd_unordered: { dimensions: [condition] },
  odd_incomplete: { canonicalDimensionOrder: [], dimensions: [condition] },
  odd_unknown: { canonicalDimensionOrder: [{ dimensionId: "dim_gone" }], dimensions: [condition] },
  odd_twice: schemaOf(condition, condition),
  odd_same_option: schemaOf({ ...condition, allowedOptions: [nearMint, nearMint] }),
  odd_nameless: schemaOf({ ...condition, dimensionId: "" }),
  odd_untitled: schemaOf({ ...condition, dimensionName: "" }),
  odd_untold: { ...schemaOf(condition), dimensions: [{ ...condition, required: undefined }] },
  odd_optionless: { ...schemaOf(condition), dimensions: [{ ...condition, allowedOptions: undefined }] },
  odd_ruleless: { ...schemaOf(condition), dimensions: [{ ...condition, appliesWhen: undefined }] },
  odd_rule: schemaOf({ ...condition, ...when("dim_gone", "opt_gone") }),
  // Near Mint only as a foil.
  cat_guarded: schemaOf({ ...condition, allowedOptions: [{ ...nearMint, ...when("dim_finish", "opt_foil") }] }, finish),
};
export const catalogItems = Object.keys(catalog);

const chosen = (options: Readonly<Record<string, string>>) =>
  Object.entries(options).map(([dimensionId, optionId]) => ({ dimensionId, optionId }));
const near = chosen({ dim_condition: "opt_nm", dim_printing: "opt_normal" });
const holo = chosen({ dim_condition: "opt_lp", dim_printing: "opt_holo" });
const graded = chosen({ dim_form: "opt_graded", dim_grader: "opt_psa" });
const inWords = chosen({ Condition: "near mint", printing: "HOLOFOIL" });

/** Which Product each provider's own ids name. */
const products: readonly (readonly [string, string, string, unknown])[] = [
  ["tcgplayer", "sku:5001", "cat_card", near],
  ["tcgplayer", "sku:5002", "cat_card", holo],
  ["tcgplayer", "sku:5003", "cat_sealed", []],
  ["tcgplayer", "sku:5004", "cat_draft", near],
  ["tcgplayer", "sku:5005", "cat_card", inWords],
  ["tcgplayer", "sku:5006", "cat_card", chosen({ dim_condition: "opt_gone", dim_printing: "opt_normal" })],
  ["tcgplayer", "sku:5007", "cat_missing", []],
  // Its link is still being matched, and what the Catalog says of it can be read.
  ["tcgplayer", "sku:7008", "cat_sealed", []],
  ["tcgplayer", "sku:7012", "cat_sealed", []],
  ["tcgplayer", "sku:7013", "cat_sealed", []],
  ["tcgplayer", "sku:7015", "cat_sealed", []],
  ["ebay", "listing:11001", "cat_card", near],
  ["ebay", "listing:11002", "cat_sealed", {}],
  ["ebay", "variation:12001", "cat_slab", graded],
  ["shopify", "variant:21001", "cat_card", near],
  ["whatnot", "listing:31001", "cat_card", holo],
  ["whatnot", "inventory:32001", "cat_sealed", []],
  ["cardtrader", "article:41001", "cat_card", near],
];
const items: readonly (readonly [string, string, string])[] = [
  ["tcgplayer", "product:9001", "cat_card"],
  ["tcgplayer", "product:9002", "cat_sealed"],
  ["ebay", "epid:13001", "cat_slab"],
  ["shopify", "product:22001", "cat_card"],
  ["shopify", "handle:sealed-box", "cat_sealed"],
  ["whatnot", "product:33001", "cat_finish"],
  ["cardtrader", "product:42001", "cat_card"],
  ["cardtrader", "blueprint:43001", "cat_slab"],
  ["cardmarket", "product:44001", "cat_finish"],
];
const barcodes: readonly (readonly [string, string])[] = [
  ["00012345678905", "cat_sealed"],
  ["00000096385074", "cat_card"],
  ["04006381333931", "cat_plain"],
  ["10012345678902", "cat_slab"],
];
/** What sellers call their Products. Two of one name are in doubt. */
const mappings: readonly (readonly [string, string, string, unknown])[] = [
  [SELLER, "NM-1", "cat_card", near],
  [SELLER, "Slab-1", "cat_slab", graded],
  [SELLER, "Box-1", "cat_sealed", []],
  [SELLER, "Words-1", "cat_card", inWords],
  [SELLER, "Twin-1", "cat_card", near],
  [SELLER, "TWIN-1", "cat_sealed", []],
  [SELLER, "Gone-1", "cat_missing", []],
  [SELLER, "Left-1", "cat_sealed", near],
  ["acc_other", "Theirs-1", "cat_sealed", []],
];
const locations: readonly (readonly [string, string, string])[] = [
  [SELLER, "loc_main", "Main shelf"],
  [SELLER, "loc_back", "Back Room"],
  [SELLER, "loc_twin_1", "Twin"],
  [SELLER, "loc_twin_2", "twin!"],
  [SELLER, "loc_old", "Old shelf"],
  // Without a Latin letter or a digit.
  [SELLER, "loc_shelf", "\u68da"],
  [SELLER, "loc_bare", "Bare shelf"],
  ["acc_other", "loc_theirs", "Their shelf"],
];
const address = {
  ...{ name: "Test Shop", line1: "1 Test Street", city: "Testville", state: "NY", postalCode: "10001" },
  country: "US",
};

const matched = (item: string, product: string, options: unknown = []) => ({
  ...{ catalog_item_id: item, product_id: product, selected_options: options },
});
const asking = (reason: string) => ({
  ...{ reason, catalog_item_id: "cat_card", dimension_id: "dim_condition", question_options: [nearMint] },
});
/** A seller's own links, one for each thing that they can say of a listing. */
const links: readonly (readonly [string, string, Data])[] = [
  ["7001", "matched", matched("cat_card", NEAR, near)],
  ["7002", "matched", matched("cat_sealed", "cat_sealed::")],
  ["7003", "matched", { ...matched("cat_sealed", "cat_sealed::"), ignored: true }],
  ["7004", "matched", matched("cat_card", "cat_card::from-an-older-schema", near)],
  ["7005", "matched", matched("cat_draft", "cat_draft::dim_condition:opt_nm", near.slice(0, 1))],
  ["7006", "matching", {}],
  ["7007", "matching", { facts: {} }],
  ["7008", "matching", {}],
  ["7009", "matching", { listing: { productName: "Test Dragon", number: "012/165", setName: "Test Set" } }],
  ["7010", "matching", { ignored: true }],
  ["7011", "matched", matched("cat_missing", "cat_missing::")],
  ...[
    "choose-condition",
    "choose-printing",
    "choose-language",
    "choose-details",
    "choose-form",
    "confirm-raw-listings",
    "of-a-later-release",
  ].map((reason, i) => [`${7021 + i}`, "needs-you", asking(reason)] as const),
  ...[
    "not-in-catalog",
    "language-not-in-catalog",
    "printing-not-in-catalog",
    "condition-not-in-catalog",
    "catalog-reference-conflict",
    "not-found-on-channel",
    "of-a-later-release",
  ].map((reason, i) => [`${7031 + i}`, "excluded", { reason }] as const),
];
export const linkedSkus = links.map(([sku]) => sku);
/** Links that TCGplayer was asked about often, and the last that has nothing to ask it by. */
const askedOften: typeof links = [
  ["7012", "matching", { attempts: 7 }],
  ["7013", "matching", { attempts: 8 }],
  ["7014", "matching", { attempts: 8, facts: {} }],
  ["7015", "matching", { attempts: 8, ignored: true }],
  ["7016", "matching", { attempts: 8 }],
];
export const askedOftenSkus = askedOften.map(([sku]) => sku);

/** What the rows of every case are matched to. */
export async function stockCatalog({ insert, onBoth }: Pick<ImportJobs, "insert" | "onBoth">) {
  const at = "2026-12-01T10:00:00.000Z";
  for (const [id, schema] of Object.entries(catalog))
    await insert("inventory_catalog_items", {
      catalog_item_id: id,
      ...{ title: id === "cat_card" ? "Test Dragon" : id, card_number: id === "cat_card" ? "012/165" : null },
      status: id === "cat_draft" ? "draft" : "active",
      product_schema: schema === null ? null : JSON.stringify(schema),
    });
  for (const [provider_key, external_key, catalog_item_id, selected_options] of products)
    await insert("inventory_catalog_external_product_references", {
      ...{ provider_key, external_key, catalog_item_id, selected_options },
    });
  for (const [provider_key, external_key, catalog_item_id] of items)
    await insert("inventory_catalog_external_catalog_item_references", { provider_key, external_key, catalog_item_id });
  for (const [gtin, catalog_item_id] of barcodes) await insert("inventory_catalog_gtins", { gtin, catalog_item_id });
  for (const [i, [account_id, seller_sku, catalog_item_id, selected_options]] of mappings.entries())
    await insert("inventory_import_account_sku_mappings", {
      ...{ mapping_id: `map_${i}`, account_id, seller_sku, normalized_seller_sku: seller_sku.toLowerCase() },
      ...{ catalog_item_id, selected_options, created_at: at, updated_at: at },
    });
  for (const [account_id, storage_location_id, name] of locations)
    await insert("inventory_storage_locations", {
      ...{
        storage_location_id,
        account_id,
        name,
        ship_from_code: "MAIN",
        // Nothing can be sent from a shelf without one.
        ship_from_address: storage_location_id === "loc_bare" ? {} : address,
        is_archived: storage_location_id === "loc_old",
      },
    });
  for (const [sku_id, state, given] of [...links, ...askedOften])
    await insert("inventory_channel_sku_links", {
      ...{ account_id: SELLER, provider_key: "tcgplayer", sku_id, connection_id: "conn_links", listing: {}, state },
      ...{ evidence_digest: "d".repeat(64), next_attempt_at: at, updated_at: at, ...given },
    });
  await onBoth("ANALYZE");
}

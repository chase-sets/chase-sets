import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { holding, trap, until } from "./collections-failures";
import { send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { blocking, waiting } from "./identity-attempts";
import { files } from "./inventory-file-reads";
import { batches, batchId } from "./inventory-files";
import { locations } from "./inventory-fixtures";
import { count, finished, says } from "./inventory-locations";
import { card, cards, item, product, raw, whole as shape, type Row } from "./inventory-words";
import { ago, day } from "./times";

/** What a row says of itself. None of it may be logged. */
export const unlogged = ["Tidewater Charizard", "TW-7731"] as const;
const [title, sku] = unlogged;

/** When every row here was last stored. A row that was fixed is put back to it on both sides. */
const version = "2026-12-01T10:00:00.123456Z";
export const place = (n: number) => id("loc", n);

type File = Readonly<{
  source?: string;
  mode?: "add" | "replace";
  /** What the row's columns say. */
  says?: Row;
  /** What is stored of it. */
  row?: Row;
  batch?: Row;
  /** The rows after it. */
  others?: readonly Row[];
}>;
export type Made = Readonly<{ batch: string; row: string }>;
const listed = { listingPriceAmount: "12.50", listingPriceCurrencyCode: "USD", listingQuantityCap: "1" };
const own = { totalQuantity: "2", ...listed };
let last = 100;

/** A card whose options an import can read, as each of them has its place in the order. */
export const single = card(121);
const nearMint = `${single}::form:raw|condition:nm|grade:-`;
const graded = `${single}::form:slab|condition:-|grade:ten`;
/** Listings no other phase answers about. */
const linked = { matched: "181", asked: "177", ignored: "182" } as const;
const known = new WeakSet<Bench>();

/** Stores the card on both sides, once, with stock of it at two places and listings that are linked in each way. */
async function introduce(bench: Bench) {
  if (known.has(bench)) return;
  known.add(bench);
  const canonicalDimensionOrder = shape.canonicalDimensionOrder.filter(({ dimensionId }) => dimensionId !== "gone");
  for (const side of sides) {
    const db = bench.databases.on(side, "inventory");
    await insert(db, "inventory_catalog_items", {
      catalog_item_id: single,
      title: "Card 121",
      status: "active",
      product_schema: { ...shape, canonicalDimensionOrder },
      updated_at: ago(day),
    });
    for (const [n, at] of [
      [301, locations.main],
      [302, locations.main],
      [303, locations.side],
    ] as const)
      await insert(db, "inventory_items", {
        item_id: item(n),
        account_id: accounts.owner,
        catalog_catalog_item_id: single,
        product_id: nearMint,
        selected_options: JSON.stringify(raw),
        storage_location_id: place(at),
        total_quantity: 3,
        last_stream_version: 1,
        created_at: ago(day),
        updated_at: ago(day),
      });
    const matched = { state: "matched", product_id: nearMint, question_options: "[]" };
    const asked = { state: "needs-you", reason: "choose-condition", dimension_id: "condition" };
    for (const [sku_id, change] of [
      [linked.matched, matched],
      [linked.asked, { ...asked, question_options: '["nm", "lp"]' }],
      [linked.ignored, { ...matched, ignored: true }],
    ] as const)
      await insert(db, "inventory_channel_sku_links", {
        account_id: accounts.owner,
        provider_key: "tcgplayer",
        sku_id,
        connection_id: "chc_1",
        evidence_digest: "0".repeat(64),
        listing: { productName: `Listing ${sku_id}` },
        facts: { printing: "Holofoil" },
        catalog_item_id: single,
        next_attempt_at: ago(0),
        revision: 1,
        updated_at: ago(day),
        ...change,
      });
  }
}

/** Stores a file on both sides whose first row waits for its seller, or says something else. */
export async function filed(
  bench: Bench,
  { source = "native-csv", mode = "add", says: columns = own, row = {}, batch = {}, others = [] }: File = {},
): Promise<Made> {
  await introduce(bench);
  const { databases } = bench;
  const n = (last += 1);
  const made = { batch: id("imb", n), row: id("imr", n * 100 + 1) };
  const rows = [row, ...others];
  for (const side of sides) {
    const db = databases.on(side, "inventory");
    await insert(db, "inventory_import_batches", {
      batch_id: made.batch,
      account_id: accounts.owner,
      status: "validated",
      source_key: source,
      quantity_mode: mode,
      total_count: rows.length,
      accepted_count: others.length,
      rejected_count: 1,
      created_at: ago(day),
      updated_at: ago(day),
      ...batch,
    });
    for (const [index, change] of rows.entries())
      await insert(db, "inventory_import_batch_rows", {
        row_id: id("imr", n * 100 + index + 1),
        batch_id: made.batch,
        row_number: index + 1,
        status: "rejected",
        raw_row: columns,
        row_fingerprint: `${source}|${index + 1}`,
        quantity_mode: mode,
        resolution_status: "unresolved",
        validation_errors: '["Catalog item was not found."]',
        held_reason: index === 0 ? "tcgplayer_listing_review" : null,
        created_at: ago(day),
        updated_at: version,
        ...change,
      });
  }
  return made;
}

/** A row of a file that sets the stock of something. */
export const setting = (of: number, at: number, quantity: number, change: Row = {}): Row => ({
  status: "accepted",
  resolution_status: "resolved",
  validation_errors: "[]",
  catalog_item_id: card(of),
  product_id: product(of),
  selected_options: "[]",
  storage_location_id: place(at),
  set_quantity: quantity,
  total_quantity: quantity,
  ...change,
});

const named = (n: number) => `9b2c4d1e-5f60-4a71-8b92-${String(n).padStart(12, "0")}`;
let asked = 0;
export const next = () => named((asked += 1));

type Sent = Readonly<{
  /** What differs from a fix that is whole. */
  with?: Row;
  body?: unknown;
  attempt?: string | null;
  caller?: CallerName;
}>;
const whole: Row = {
  catalogItemId: single,
  selectedOptions: raw,
  storageLocationId: place(locations.main),
  expectedRowVersion: version,
  expectedRowFingerprint: "native-csv|1",
};
function fix(
  { at }: Bench,
  { batch, row }: Made,
  { with: change = {}, body = { ...whole, ...change }, attempt = next(), caller = "owner" }: Sent = {},
) {
  const headers: Readonly<Record<string, string>> = attempt === null ? {} : { "Inventory-Mutation-Attempt": attempt };
  return at(`${files}/${batch}/rows/${row}/resolve`, caller, { method: "POST", body, headers });
}

/** Puts a row that was fixed back to the time all of them have, as the other side has another. */
async function still({ databases }: Bench, { batch }: Made) {
  for (const side of sides)
    await databases
      .on(side, "inventory")
      .query("UPDATE inventory_import_batch_rows SET updated_at = $1 WHERE batch_id = $2", [version, batch]);
}

const receipts = (bench: Bench) => count(bench, "inventory_mutation_attempts");
export const unchanged = async (bench: Bench, name: string, during: () => Promise<unknown>) => {
  const before = await receipts(bench);
  await during();
  const kept = (await receipts(bench)) - before;
  bench.compare.note(name, kept === 0 ? null : `kept ${kept} receipts`);
};

export async function refused(bench: Bench) {
  const { compare } = bench;
  const made = await filed(bench);
  const long = "x".repeat(257);
  const option = (change: Row) => [{ ...raw[0], ...change }];
  const many = Array.from({ length: 65 }, (_, n) => ({ dimensionId: `d${n}`, optionId: "1" }));
  const bodies: Readonly<Record<string, readonly (readonly [string, Sent])[]>> = {
    invalid_resolve_request: [
      ["a body that is no JSON", { body: "{" }],
      ["no body", { body: "" }],
      ["null", { body: "null" }],
      ["a list", { body: [] }],
      ["nothing in it", { body: {} }],
      ["a field nobody knows", { with: { accountId: accounts.owner } }],
      ["a card that is a number", { with: { catalogItemId: 1 } }],
      ["a card that is too long", { with: { catalogItemId: long } }],
      ["a place that is null", { with: { storageLocationId: null } }],
      ["options that are a text", { with: { selectedOptions: "raw" } }],
      ["an option that is a text", { with: { selectedOptions: ["raw"] } }],
      ["an option that says more", { with: { selectedOptions: option({ label: "Raw" }) } }],
      ["an option without a value", { with: { selectedOptions: option({ optionId: "" }) } }],
      ["an option that is too long", { with: { selectedOptions: option({ optionId: long }) } }],
      ["too many options", { with: { selectedOptions: many } }],
      ["no attempt", { attempt: null }],
      ["an attempt that is no name", { attempt: "again" }],
    ],
    missing_row_facts: [
      ["no version", { with: { expectedRowVersion: "" } }],
      ["no fingerprint", { with: { expectedRowFingerprint: "", expectedRowVersion: 1 } }],
    ],
    invalid_row_facts: [
      ["a version that is null", { with: { expectedRowVersion: null } }],
      ["a version of another shape", { with: { expectedRowVersion: "2026-12-01T10:00:00.123Z" } }],
      ["a version of no month", { with: { expectedRowVersion: "2026-13-01T10:00:00.123456Z" } }],
      ["a fingerprint of two lines", { with: { expectedRowFingerprint: "a\nb" } }],
      ["a fingerprint that is too long", { with: { expectedRowFingerprint: "x".repeat(2_049) } }],
    ],
    "Duplicate selected option dimension.": [
      ["an option chosen twice", { with: { selectedOptions: [...raw, { dimensionId: " form ", optionId: "slab" }] } }],
    ],
  };
  await unchanged(bench, "fixes that say too little", async () => {
    for (const [word, sent] of Object.entries(bodies))
      for (const [name, one] of sent)
        says(bench, `a fix with ${name}`, await compare.same(`a fix with ${name}`, 400, fix(bench, made, one)), word);
    const noDay = fix(bench, made, { with: { expectedRowVersion: "2026-02-30T10:00:00.123456Z" } });
    await compare.alone("a fix with a version of no day", "native", noDay, "front", 400);
  });

  await unchanged(bench, "fixes of rows that cannot be", async () => {
    const other = await filed(bench);
    for (const [name, file, code] of [
      ["of no file", { ...made, batch: batchId(999) }, "row_not_found"],
      ["of no row", { ...made, row: id("imr", 999) }, "row_not_found"],
      ["of another file", { ...made, row: other.row }, "row_not_found"],
      ["of a stranger's file", { batch: batchId(batches.ofStranger), row: id("imr", 41) }, "row_not_found"],
      ["that is in stock", await filed(bench, { row: { status: "committed" } }), "terminal_row"],
      ["of a file that expired", await filed(bench, { batch: { status: "expired" } }), "batch_not_resolvable"],
      ["stored without a fingerprint", await filed(bench, { row: { row_fingerprint: "" } }), "missing_row_facts"],
    ] as const) {
      const status = code === "missing_row_facts" ? 400 : 409;
      says(bench, `a row ${name}`, await compare.same(`a row ${name}`, status, fix(bench, file)), code);
    }
    const shadow = { batch: batchId(batches.shadow), row: id("imr", 31) };
    await compare.same("a row a connector sent", 400, fix(bench, shadow));
    for (const [state, n] of [
      ["is being put into stock", batches.committing],
      ["could not be read", batches.failed],
      ["is still read", batches.validating],
      ["was asked for and never ended", batches.ambiguous],
    ] as const) {
      const row = id("imr", 5_000 + n);
      for (const side of sides)
        await insert(bench.databases.on(side, "inventory"), "inventory_import_batch_rows", {
          row_id: row,
          batch_id: batchId(n),
          row_number: 1,
          status: "accepted",
          raw_row: own,
          row_fingerprint: "native-csv|1",
          created_at: ago(day),
          updated_at: version,
        });
      const title = `a row of a file that ${state}`;
      const answers = await compare.same(title, 409, fix(bench, { batch: batchId(n), row }));
      says(bench, title, answers, "batch_not_resolvable");
    }
    for (const [name, change] of [
      ["another version", { expectedRowVersion: "2026-12-01T10:00:00.123457Z" }],
      ["another fingerprint", { expectedRowFingerprint: "native-csv|2" }],
    ] as const) {
      const title = `a row that has ${name}`;
      says(bench, title, await compare.same(title, 409, fix(bench, made, { with: change })), "stale_row_facts");
    }
  });
}

export async function callers(bench: Bench) {
  const { compare } = bench;
  const none = { batch: batchId(999), row: id("imr", 999) };
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, "inventory.manage");
    await compare.same(`a row fixed by ${name}`, turned ?? 409, fix(bench, none, who));
    await compare.same(`a row fixed by ${name}, without a body`, turned ?? 400, fix(bench, none, { ...who, body: "" }));
  }
  const made = await filed(bench);
  await compare.same("a row fixed by a stranger", 409, fix(bench, made, { caller: "stranger" }));
  await compare.same("a row fixed by a colleague", 200, fix(bench, made, { caller: "manager" }));
}

const slab = [
  { dimensionId: "form", optionId: "slab" },
  { dimensionId: "grade", optionId: "ten" },
];
const plain = { catalogItemId: card(cards.plain), selectedOptions: [] };

type Read = readonly [name: string, file: File, status: number, change?: Row];
const tcgplayer = {
  Quantity: "3",
  "TCG Marketplace Price": "$1,050.00",
  "Product Name": title,
  "Set Name": "Base Set",
  Condition: "Near Mint",
  Currency: "USD",
  "Seller SKU": sku,
};
const ofTcgplayer = (change: Row): File => ({ source: "tcgplayer-csv", says: { ...tcgplayer, ...change } });
const live = (change: Row): File => ({
  source: "tcgplayer-csv",
  says: {
    "TCGplayer Id": "5001",
    "Product Name": title,
    "Total Quantity": "3",
    "Add to Quantity": "-1",
    "TCG Marketplace Price": "1.5",
    ...change,
  },
});
const ours = (change: Row): File => ({ says: { ...own, ...change } });
const picks = (name: string, status: number, change: Row): Read => [name, {}, status, change];

const bySource: readonly Read[] = [
  ["in our own words", {}, 200],
  [
    "that says all it can",
    ours({
      catalogItemId: card(cards.draft),
      storageLocation: "Nowhere",
      acquisitionCostAmount: "1.05",
      acquisitionCostCurrencyCode: "USD",
      acquisitionOccurredAt: "2026-11-01T10:00:00Z",
      listingPriceCurrencyCode: "usd",
      rowNote: ` ${title} `,
      "option:condition": "lp",
    }),
    200,
  ],
  ["of a saved list", { source: "saved-list", batch: { default_storage_location_id: place(locations.side) } }, 200],
  ["of TCGplayer", ofTcgplayer({}), 200],
  ["of a Live export", live({}), 200],
  [
    "of a Live export that was read before",
    {
      source: "tcgplayer-csv",
      says: {
        tcgplayerSku: "5001",
        pendingQuantityDelta: "0",
        totalQuantity: "4",
        askingPriceAmount: "2",
        rowNote: title,
      },
    },
    200,
  ],
  ["of a Live export nobody can count", live({ "Total Quantity": "some" }), 400],
  ["of a listing of their own", live({ "TCGplayer Id": "C-12" }), 400],
  ["that was left out", ours({ importSkipReason: "sold-out" }), 400],
  [
    "of eBay",
    {
      source: "ebay-csv",
      says: {
        "Item number": "1001",
        "Custom label": sku,
        "CD:Professional Grader - (ID: 27501)": "PSA",
        "CDA:Certification Number - (ID: 27503)": "7101",
        Title: title,
        "Available quantity": "1",
        "Current price": "$99.99",
        Currency: "USD",
        Location: "Austin, Texas",
      },
    },
    200,
    { selectedOptions: slab },
  ],
  [
    "of Shopify",
    {
      source: "shopify-csv",
      says: {
        "Variant SKU": sku,
        Title: title,
        "Variant Inventory Qty": "1,200",
        "Variant Price": "3",
        Currency: "USD",
      },
    },
    200,
    plain,
  ],
  [
    "of Whatnot",
    { source: "whatnot-csv", says: { "Listing ID": "9", Title: title, Quantity: "1", Price: "4.00", Currency: "USD" } },
    200,
    plain,
  ],
  [
    "of Cardtrader",
    {
      source: "cardtrader-csv",
      says: { "Article ID": "7001", Name: title, Quantity: "2", Price: "0.07", Currency: "USD" },
    },
    200,
  ],
];
const byColumns: readonly Read[] = [
  ["without a quantity", { says: { listingPriceAmount: "1" } }, 400],
  ["of nothing", ours({ totalQuantity: "0" }), 400],
  ["that takes away", { says: { totalQuantity: "-1" } }, 200],
  ["of half a card", ours({ totalQuantity: "1.5" }), 400],
  ["of too many", ours({ totalQuantity: "2147483648" }), 400],
  ["at a price nobody can read", ours({ listingPriceAmount: "12,50" }), 400],
  ["without a currency", ours({ listingPriceCurrencyCode: "" }), 400],
  ["of a file without a currency", ofTcgplayer({ Currency: "" }), 400],
  ["in a currency there is not", ours({ listingPriceCurrencyCode: "dollars" }), 400],
  ["without a cap", ours({ listingQuantityCap: "" }), 400],
  ["with a cap above its stock", ours({ listingQuantityCap: "3" }), 400],
  ["bought in the future", ours({ acquisitionOccurredAt: "2999-01-01T00:00:00Z" }), 400],
  ["bought on no day", ours({ acquisitionOccurredAt: "2026-02-30T00:00:00Z" }), 400],
  ["bought on a day without a time", ours({ acquisitionOccurredAt: "2026-11-01" }), 400],
  ["whose listing is matched", ofTcgplayer({ "TCGplayer SKU": linked.matched }), 200],
  ["whose listing is matched to another", ofTcgplayer({ "TCGplayer SKU": linked.matched }), 400, plain],
  ["whose listing waits for an answer", ofTcgplayer({ "TCGplayer SKU": linked.asked }), 400],
  ["whose listing is ignored", ofTcgplayer({ "TCGplayer SKU": linked.ignored }), 400],
];
/** What a row names by itself, where its seller picks no card. */
const byReference = (
  [
    ["by nothing", {}, 400],
    ["by its barcode", ours({ gtin: "4006381333931" }), 200],
    ["by a barcode nobody knows", ours({ gtin: "4006381333948" }), 400],
    ["by a SKU", ours({ sellerSku: "CARD-2" }), 200],
    ["by a SKU of two cards", ours({ sellerSku: "card-4" }), 400],
    [
      "by a product",
      { source: "cardtrader-csv", says: { "Article ID": "7001", Quantity: "2", Price: "1", Currency: "USD" } },
      200,
    ],
    [
      "by a card",
      { source: "shopify-csv", says: { "Product ID": "7002", Available: "2", Price: "1", Currency: "USD" } },
      200,
    ],
  ] as const satisfies readonly Read[]
).map(([name, file, status]): Read => [`named ${name}`, file, status, { catalogItemId: " ", selectedOptions: [] }]);
const byPicks: readonly Read[] = [
  picks("of a card that is not on sale", 400, { catalogItemId: card(cards.draft) }),
  picks("of no card", 400, { catalogItemId: card(999) }),
  picks("of a card nobody can read", 400, { catalogItemId: card(cards.misshapen) }),
  picks("of a card that orders what it does not have", 400, { catalogItemId: card(cards.whole) }),
  picks("without its options", 400, { selectedOptions: [] }),
  picks("with an option it does not have", 400, {
    selectedOptions: [raw[0], { dimensionId: "condition", optionId: "hp" }],
  }),
  picks("with a dimension it does not have", 400, {
    selectedOptions: [...raw, { dimensionId: "size", optionId: "xl" }],
  }),
  picks("with its options the other way round", 200, { selectedOptions: [...raw].reverse() }),
  picks("with options in other words", 400, { selectedOptions: [{ dimensionId: "Form", optionId: "Raw" }] }),
  picks("with spaces around its options", 400, {
    selectedOptions: [{ dimensionId: " form", optionId: "raw " }, raw[1]],
  }),
  picks("with spaces around its card and its place", 200, {
    catalogItemId: ` ${single} `,
    storageLocationId: `\u00a0${place(locations.main)} `,
  }),
  picks("that is graded", 200, { selectedOptions: slab }),
  picks("with no place", 400, { storageLocationId: "" }),
  ["with a place it names itself", ours({ storageLocation: " \u00c1NGEL " }), 200, { storageLocationId: "" }],
  ["with a place there is not", ours({ storageLocation: "angel" }), 400, { storageLocationId: "" }],
  picks("at a place that was put away", 400, { storageLocationId: place(locations.left) }),
  picks("at a stranger's place", 400, { storageLocationId: place(locations.ofStranger) }),
  ["that was fixed before", { row: { status: "accepted", resolution_status: "resolved" } }, 200],
];

/** What each source says of a row, and what comes of what its seller picks. */
export async function read(bench: Bench) {
  const { compare, databases } = bench;
  for (const side of sides) {
    const db = databases.on(side, "inventory");
    await insert(db, "inventory_catalog_gtins", { gtin: "04006381333931", catalog_item_id: card(cards.plain) });
    for (const [kind, provider_key, external_key] of [
      ["product", "cardtrader", "article:7001"],
      ["catalog_item", "shopify", "product:7002"],
    ] as const)
      await insert(db, `inventory_catalog_external_${kind}_references`, {
        provider_key,
        external_key,
        catalog_item_id: card(cards.plain),
        updated_at: ago(day),
      });
  }
  for (const [name, file, status, change = {}] of [...bySource, ...byColumns, ...byReference, ...byPicks]) {
    const made = await filed(bench, file);
    const facts = { expectedRowFingerprint: `${file.source ?? "native-csv"}|1` };
    await compare.same(`a row ${name}`, status, fix(bench, made, { with: { ...facts, ...change } }));
  }
}

/** Rows that set stock, beside the others of their file that set the same. */
export async function planned(bench: Bench) {
  const { compare } = bench;
  const replaces = (quantity: string, others: readonly Row[] = []): File => ({
    mode: "replace",
    says: { totalQuantity: quantity },
    others,
  });
  const fresh = { catalogItemId: card(cards.accented), selectedOptions: [], storageLocationId: place(locations.side) };
  const alike = { storageLocationId: place(locations.side) };
  const again = (quantity: number, change: Row = {}) => setting(cards.accented, locations.side, quantity, change);
  const atBare = { selectedOptions: slab, storageLocationId: place(locations.bare) };
  const another = (change: Row = {}) =>
    setting(cards.plain, locations.bare, 1, {
      catalog_item_id: single,
      product_id: graded,
      selected_options: JSON.stringify(slab),
      ...change,
    });
  // An eBay file has a place for certificates, so what is said of graded cards differs.
  const ebay = (certificate: Row): File => {
    const says = { "Item number": "1003", "Available quantity": "1", "Current price": "9", Currency: "USD" };
    return {
      source: "ebay-csv",
      mode: "replace",
      says: { ...says, ...certificate },
      others: [another({ raw_row: says })],
    };
  };
  for (const [name, file, status, change] of [
    ["of nothing there", replaces("4"), 200, fresh],
    ["of one item", replaces("7"), 200, alike],
    ["of what there is already", replaces("3"), 200, alike],
    ["to nothing", replaces("0"), 200, alike],
    ["below nothing", replaces("-1"), 400, alike],
    ["of several items", replaces("4"), 400, {}],
    ["that another row sets too", replaces("4", [again(2)]), 400, fresh],
    ["that another row sets to nothing", replaces("0", [again(0)]), 200, fresh],
    ["that a refused row sets too", replaces("4", [again(2, { status: "rejected" })]), 200, fresh],
    ["that a stocked row set", replaces("4", [again(2, { status: "committed" })]), 400, fresh],
    [
      "that another row sets elsewhere",
      replaces("4", [again(2, { storage_location_id: place(locations.bare) })]),
      200,
      fresh,
    ],
    ["that another row adds to", replaces("4", [again(2, { quantity_mode: "add" })]), 200, fresh],
    ["of a graded card another row sets too", replaces("1", [another()]), 400, atBare],
    [
      "of a graded card of eBay with a certificate",
      ebay({ "Professional Grader": "PSA", "Certification Number": "7102" }),
      400,
      { ...atBare, expectedRowFingerprint: "ebay-csv|1" },
    ],
    ["of a graded card of eBay", ebay({}), 400, { ...atBare, expectedRowFingerprint: "ebay-csv|1" }],
  ] as const satisfies readonly Read[])
    await compare.same(`stock ${name}`, status, fix(bench, await filed(bench, file), { with: change }));
}

/** What a seller's own SKU names from then on. */
export async function mapped(bench: Bench) {
  const { compare, databases } = bench;
  const names = async (sellerSku: string) => {
    const { rows } = await databases.on("native", "inventory").query<{ card: string }>(
      `SELECT catalog_item_id AS card FROM inventory_import_account_sku_mappings
          WHERE account_id = $1 AND normalized_seller_sku = $2 ORDER BY 1`,
      [accounts.owner, sellerSku.trim().toLowerCase()],
    );
    return rows.map((row) => row.card).join();
  };
  for (const [name, source, sellerSku, status, change, right] of [
    ["that is new", "native-csv", `${sku}-\u00c4`, 200, {}, single],
    ["that names a card already", "native-csv", ` ${sku}-\u00e4 `, 200, plain, card(cards.plain)],
    ["that names two", "native-csv", "Card-4", 400, plain, `${card(cards.plain)},${card(cards.accented)}`],
    ["of another source", "shopify-csv", `${sku}-9`, 200, plain, ""],
    ["of nothing but space", "native-csv", "  ", 200, plain, ""],
  ] as const) {
    const says =
      source === "native-csv" ? { ...own, sellerSku } : { SKU: sellerSku, Available: "1", Price: "1", Currency: "USD" };
    const made = await filed(bench, { source, says });
    const facts = { ...change, expectedRowFingerprint: `${source}|1` };
    await compare.same(`a SKU ${name}`, status, fix(bench, made, { with: facts }));
    const found = await names(sellerSku);
    compare.note(`a SKU ${name}`, found === right ? null : `names ${found}`);
  }
}

/** The same fix again gets the file as it is, and stores nothing. */
export async function repeated(bench: Bench) {
  const { compare } = bench;
  const made = await filed(bench, { others: [{ status: "rejected" }] });
  const second = { batch: made.batch, row: `${made.row.slice(0, -1)}2` };
  const attempt = next();
  const { native } = await compare.same("a row that is fixed", 200, fix(bench, made, { attempt }));
  const told = native.json<Readonly<{ next_needs_seller_row_id: string; accepted_count: number }>>();
  compare.note("a row that is fixed", told.accepted_count === 1 ? null : `${told.accepted_count} are accepted`);
  compare.note("the row after it", told.next_needs_seller_row_id === second.row ? null : "is another");
  await still(bench, made);
  await unchanged(bench, "a fix sent again", async () => {
    for (const door of ["front", "back"] as const) {
      await compare.same(`the same fix again, ${door}`, 200, fix(bench, made, { attempt }), { door });
      const spaced = { catalogItemId: ` ${single}`, selectedOptions: [...raw].reverse() };
      const same = fix(bench, made, { attempt, with: spaced });
      await compare.same(`the same fix in other words, ${door}`, 200, same, { door });
      for (const [name, sent, status, word] of [
        ["for another place", { with: { storageLocationId: place(locations.side) } }, 409, "attempt_conflict"],
        [
          "for another version",
          { with: { expectedRowVersion: "2026-12-01T10:00:00.123457Z" } },
          409,
          "attempt_conflict",
        ],
        ["by a colleague", { caller: "manager" }, 400, "Inventory mutation is not authorized."],
        ["by a stranger", { caller: "stranger" }, 400, "Inventory mutation is not authorized."],
      ] as const) {
        const title = `the same attempt ${name}, ${door}`;
        says(bench, title, await compare.same(title, status, fix(bench, made, { attempt, ...sent }), { door }), word);
      }
      const title = `the fix with another attempt, ${door}`;
      says(bench, title, await compare.same(title, 409, fix(bench, made), { door }), "stale_row_facts");
    }
  });
  await compare.same("what became of it", 200, bench.at(`/mutation-attempts/${attempt}`, "owner"));
  // The row is another one now, and can be fixed anew by whoever saw that.
  const { rows } = await bench.databases.on("native", "inventory").query<{
    print: string;
  }>("SELECT row_fingerprint AS print FROM inventory_import_batch_rows WHERE row_id = $1", [made.row]);
  const anew = { expectedRowFingerprint: rows[0]!.print, storageLocationId: place(locations.side) };
  await compare.same("the row fixed anew", 200, fix(bench, made, { with: anew }));
  const facts = { expectedRowFingerprint: "native-csv|2" };
  const all = await compare.same("the last row of a file", 200, fix(bench, second, { with: facts }));
  says(bench, "the last row of a file", all, '"next_needs_seller_row_id":null');
}

const locked = (made: Made) => (client: PgPoolClient) =>
  client.query("SELECT FROM inventory_import_batch_rows WHERE row_id = $1 FOR UPDATE", [made.row]);

/** Nothing writes such a file or row. */
async function misstored(bench: Bench) {
  for (const [name, status, source, row] of [
    ["a file of no known source", 500, "another-shop", {}],
    ["a row whose values are a text", 400, "native-csv", { raw_row: '"text"' }],
  ] as const) {
    const made = await filed(bench, { source, row });
    const ask = fix(bench, made, { with: { expectedRowFingerprint: `${source}|1` } });
    await bench.compare.same(`a fix in ${name}`, status, ask);
  }
}

export async function heldUp(bench: Bench) {
  const { compare } = bench;
  await misstored(bench);
  const made = await filed(bench);
  const attempt = next();
  await blocking(
    bench,
    locked(made),
    async () => {
      const { native } = await compare.same("a row held for long", 409, fix(bench, made, { attempt }));
      compare.note("a row held for long", native.text.includes('"code":"conflict"') ? null : `says ${native.text}`);
    },
    "inventory",
  );
  await blocking(
    bench,
    locked(made),
    async (release) => {
      const asked = compare.same("a row held for a moment", 200, fix(bench, made, { attempt }));
      await waiting(bench, "inventory");
      await release();
      await asked;
    },
    "inventory",
  );
  const late = await filed(bench);
  await blocking(
    bench,
    (client) =>
      client.query("UPDATE inventory_import_batch_rows SET updated_at = $1 WHERE row_id = $2", [
        "2026-12-01T10:00:00.999999Z",
        late.row,
      ]),
    async (release) => {
      const asked = compare.same("a row somebody else changes first", 409, fix(bench, late));
      await waiting(bench, "inventory");
      await release();
      says(bench, "a row somebody else changes first", await asked, "stale_row_facts");
    },
    "inventory",
  );
}

const atItsRow = {
  table: "inventory_import_batch_rows",
  on: "BEFORE UPDATE ON inventory_import_batch_rows",
  when: "NEW.resolution_status = 'resolved'",
};
const atItsCommit = {
  ...atItsRow,
  kind: "CONSTRAINT",
  on: "AFTER UPDATE ON inventory_import_batch_rows DEFERRABLE INITIALLY DEFERRED",
} as const;

/** The host dies before or while a fix is committed, and the fix is sent again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  for (const [word, write, isStored] of [
    ["at its row", atItsRow, false],
    ["at its receipt", finished, false],
    ["at its commit", atItsCommit, true],
  ] as const) {
    const made = await filed(bench, { says: { ...own, sellerSku: `${sku} ${word}` } });
    const ask = fix(bench, made);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(`a fix cut off ${word}, on the other side`, "typescript", ask, "front", isStored ? 200 : 500);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died ${word}`, await answer);
    });
    await until("the end of the write", async () => {
      const { rows } = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await bench.restart();
    const isFixed = `inventory_import_batch_rows WHERE row_id = '${made.row}' AND resolution_status = 'resolved'`;
    const kept = async (side: Side) => (await count(bench, isFixed, side)) === 1;
    for (const side of sides)
      compare.note(`a fix cut off ${word}, ${side}`, (await kept(side)) === isStored ? null : "is the other way round");
    for (const door of ["front", "back"] as const)
      await compare.same(`a fix cut off ${word}, again, ${door}`, 200, ask, { door });
  }
}

const crowded = 12;

/** Many at once, half of them at either host. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const many = (ask: (n: number) => Ask) => Array.from({ length: crowded }, (_, n) => ask(n));
  for (let n = 0; n < 3; n += 1) {
    const [one, before, attempt] = [await filed(bench), await receipts(bench), next()];
    const once = many(() => fix(bench, one, { attempt }));
    const same = await atOnce(bench, "one fix many times", [200], once);
    must("one fix many times: answers", new Set(same.map(({ text }) => text)).size, 1);
    must("one fix many times: receipts", (await receipts(bench)) - before, 1);

    const other = await filed(bench);
    const places = [locations.main, locations.side].map(place);
    const fixes = many((at) => fix(bench, other, { with: { storageLocationId: places[(at >> 1) % 2] } }));
    const answers = await atOnce(bench, "fixes of one row", [200, 409], fixes);
    must("fixes of one row: answers", answers.filter(({ status }) => status === 200).length, 1);
    must("fixes of one row: receipts", (await receipts(bench)) - before, 2);
  }
}

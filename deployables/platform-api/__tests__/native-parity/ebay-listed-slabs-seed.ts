import { catalogSeedIds } from "@chase-sets/catalog-seed";
import {
  initializeConfigurationConsumer,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { insert } from "./callers";
import { consumer } from "./inventory-fixtures";
import { appendListing, created, published, type Told } from "./marketplace-histories";
import { listing, photo, photoId } from "./marketplace-words";

const { form, gradingCompany, grade } = catalogSeedIds.dimensions;
const [ten, pristine] = [grade.optionIds.gemMint10, grade.optionIds.pristine10];
export const grades = { ten, pristine, nine: grade.optionIds.mint9 } as const;
const at = "2026-12-30T11:00:00.000Z";
type Shop = Readonly<{ connectionId: string; accountId: string }>;
type Row = Readonly<Record<string, unknown>>;

export const digit = (n: number) => n.toString(16).padStart(64, "0");
export const proof = "a".repeat(64);
/** The name of a listing at eBay, and the certificate of the slab in it. */
export const atEbay = (n: number) => String(110_000_000_000 + n);
export const certificate = (n: number) => String(70_000_000 + n);
/** A listing as the worker keeps it in a seller's list. */
const choice = (n: number, more: Row = {}) => ({
  key: digit(n),
  listingId: atEbay(n),
  title: n % 5 ? `parity-title slab \u732b ${n}` : null,
  priceUsd: `${n}.50`,
  certificate: certificate(n),
  companyId: gradingCompany.optionIds.psa,
  company: "PSA",
  grades: [{ optionId: ten, label: "Gem Mint 10" }],
  ...more,
});
const both = [
  { optionId: ten, label: "Gem Mint 10" },
  { optionId: pristine, label: "Pristine 10" },
];
/** Cards, by what becomes of them: one is in stock here, one was not seen by the last check, and one is free. */
export const slabs = { first: 1, known: 2, tried: 3, two: 4, nameless: 5, behind: 6, unseen: 9, free: 12 } as const;
const skipped = [{ reason: "not-a-slab", count: 2, titles: ["a raw one"] }];
export const stockList = {
  proof,
  choices: Array.from({ length: 24 }, (_, n) => choice(n + 1, n + 1 === slabs.two ? { grades: both } : {})),
  skipped,
};

/** The places a seller's setup names besides those of their listings here. None is there by the name of `loc_gone`. */
export const places = ["loc_bare", "loc_gone", "loc_old", "loc_shelf"] as const;
const address = {
  name: "parity-own-words",
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
const dimension = (dimensionId: string, dimensionName: string, options: Row, graded = true) => ({
  dimensionId,
  dimensionName,
  required: true,
  appliesWhen: graded ? [{ dimensionId: form.dimensionId, optionIds: [form.optionIds.graded] }] : [],
  allowedOptions: Object.entries(options).map(([label, optionId]) => ({ optionId, code: optionId, label })),
});
const schemaOf = (company: Row, form_ = "Graded") => {
  const dimensions = [
    dimension(form.dimensionId, "Form", { Raw: form.optionIds.raw, [form_]: form.optionIds.graded }, false),
    dimension(gradingCompany.dimensionId, "Grading Company", company),
    dimension(grade.dimensionId, "Grade", { "Gem Mint 10": ten, "Pristine 10": pristine }),
  ];
  return {
    canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
    dimensions,
  };
};
const psa = { PSA: gradingCompany.optionIds.psa };
type Schema = ReturnType<typeof schemaOf>;
/** A card's schema with other choices for its grade. */
const graded = (
  schema: Schema,
  allowedOptions: (options: Schema["dimensions"][number]["allowedOptions"]) => unknown,
) => ({
  ...schema,
  dimensions: schema.dimensions.map((of) =>
    of.dimensionId === grade.dimensionId ? { ...of, allowedOptions: allowedOptions(of.allowedOptions) } : of,
  ),
});
const only = (schema: ReturnType<typeof graded>, ...ids: readonly string[]) => ({
  canonicalDimensionOrder: schema.canonicalDimensionOrder.filter(({ dimensionId }) => ids.includes(dimensionId)),
  dimensions: schema.dimensions.filter(({ dimensionId }) => ids.includes(dimensionId)),
});
const { psa: byPsa, cgc: byCgc } = gradingCompany.optionIds;
/** Cards that leave out the grading company or the grade of the listings here. */
const leftOut = {
  cat_other: schemaOf({ CGC: byCgc }),
  cat_lower: graded(schemaOf(psa), (options) => options.filter(({ optionId }) => optionId !== ten)),
  // Another company's grade.
  cat_apart: graded(schemaOf({ ...psa, CGC: byCgc }), (options) =>
    options.map((option) => ({
      ...option,
      appliesWhen: [{ dimensionId: gradingCompany.dimensionId, optionIds: [byCgc] }],
    })),
  ),
};
export const cardsLeavingOut = Object.keys(leftOut);

/** What is in stock, where it can be kept, and the cards an item can be of. */
async function seedStock(inventory: PgTransactionalPool, { accountId }: Shop) {
  for (const [id, row] of [
    ["loc_shelf", { ship_from_address: address }],
    ["loc_old", { ship_from_address: address, is_archived: true }],
    ["loc_bare", { ship_from_address: {} }],
  ] as const)
    await insert(inventory, "inventory_storage_locations", {
      storage_location_id: id,
      account_id: accountId,
      name: `Shelf ${id}`,
      ship_from_code: "S1",
      updated_at: at,
      ...row,
    });
  for (const [id, product_schema, status = "active"] of [
    ["cat_card", schemaOf(psa)],
    ["cat_draft", schemaOf(psa), "draft"],
    ["cat_box", null],
    ...Object.entries(leftOut).map(([id, schema]) => [id, schema] as const),
    // It only sounds like a graded one.
    ["cat_odd", schemaOf(psa, "Graded card")],
    // It does not say who graded it.
    ["cat_unnamed", schemaOf({ " ": byPsa })],
    // Nothing is known of its company, or of any of its grading.
    [
      "cat_unheard",
      only(
        graded(schemaOf(psa), () => []),
        form.dimensionId,
        grade.dimensionId,
      ),
    ],
    ["cat_ungraded", only(schemaOf(psa), form.dimensionId)],
  ] as const)
    await insert(inventory, "inventory_catalog_items", {
      catalog_item_id: id,
      title: "Dragonite",
      status,
      product_schema,
      updated_at: at,
    });
  for (const [id, number, company, quantity] of [
    ["inv_known", `# 7000 000${slabs.known}`, "psa", 1],
    ["inv_sold", certificate(slabs.first), "PSA", 0],
    ["inv_of_others", certificate(slabs.first), "CGC", 1],
  ] as const)
    await insert(inventory, "inventory_items", {
      item_id: id,
      account_id: accountId,
      catalog_catalog_item_id: "cat_card",
      product_id: "prd_known",
      selected_options: [],
      storage_location_id: "loc_shelf",
      total_quantity: quantity,
      graded_card: { gradingCompany: company, grade: "10", certificationNumber: number, conditionDescriptors: [] },
      updated_at: at,
    });
}

const seen = (number: string, more: Row = {}) => ({ certificate: number, title: null, quantity: 1, ...more });
/** What the seller's last check saw for sale: every slab but one, and one that had ended. */
export const seenByCheck = {
  rows: stockList.choices.flatMap(({ certificate: number }, n) =>
    n + 1 === slabs.unseen ? [seen(number, { ended: true })] : [seen(n % 2 ? `#${number}` : number)],
  ),
  legacy: { census: "complete", rows: [] },
};

/** A card of the seller's whose photos are asked for, as their draft has it. */
const plain = { slotId: null, viewKind: null } as const;
const front = { slotId: "front", viewKind: "front" } as const;
const back = { slotId: "back", viewKind: "back" } as const;
const sized = (of: number, n: number, more: Row) => {
  const shown = photo(of, n, more);
  const { variants, ...set } = shown.assetSet as Row & { variants: readonly Row[] };
  const detail = variants.find(({ role }) => role === "catalog-detail")!;
  const key = `marketplace/listings/${listing(of)}/${photoId(n)}`;
  const other = (width: number, storageKey: string) => ({ ...detail, width, storageKey });
  return {
    ...shown,
    assetSet: {
      ...set,
      variants: [...variants, other(1_200, `${key}/catalog-detail-1200.webp`), other(200, `${key}/detail-1.webp`)],
    },
  };
};
const has = (...evidence: readonly Row[]): Told => ["photos-added", { evidence }];
/** The drafts there are, by the number of their card in the list. */
export const drafts = {
  mixed: 1,
  empty: 2,
  listed: 3,
  named: 5,
  theirs: 6,
  own: 7,
  twice: 8,
  kept: 9,
  lost: 10,
} as const;
export const draftOf = (n: number) => 900 + n;
const three = (of: number): Told =>
  has(
    sized(of, 1, { ...plain, sortOrder: 2 }),
    photo(of, 2, { ...front, sortOrder: 0 }),
    photo(of, 3, { ...back, sortOrder: 1 }),
  );
const histories: Readonly<Record<number, readonly Told[]>> = {
  [drafts.mixed]: [three(draftOf(drafts.mixed))],
  [drafts.empty]: [],
  [drafts.listed]: [three(draftOf(drafts.listed)), published(draftOf(drafts.listed))],
  [drafts.named]: [has(photo(905, 1, { ...front, sortOrder: 0 }), photo(905, 2, { ...back, sortOrder: 1 }))],
  [drafts.twice]: [three(draftOf(drafts.twice))],
  [drafts.kept]: [three(draftOf(drafts.kept))],
  [drafts.lost]: [three(draftOf(drafts.lost))],
};
/** More cards than one page shows. Most of their drafts were never made. */
export const cardsAdded = 28;
/** Cards of the list that came into stock another way, by what is here of their slab. */
export const bySlab = { same: 41, otherGrade: 42, several: 43, onSale: 44, written: 45, nowhere: 46 } as const;

async function seedPhotos(
  channels: PgTransactionalPool,
  marketplace: PgTransactionalPool,
  shop: Shop,
  stranger: string,
) {
  const of = { connection_id: shop.connectionId, account_id: shop.accountId };
  const facts = (n: number, more: Row) =>
    insert(channels, "channels_listing_publication_facts", {
      account_id: shop.accountId,
      listing_id: listing(draftOf(n)),
      inventory_item_id: `inv_${n}`,
      catalog_item_id: "cat_card",
      price_amount: "3.50",
      price_currency_code: "USD",
      quantity_cap: 1,
      selected_options: [],
      selected_option_key: "none",
      listing_status: "draft",
      item_title: "parity-title",
      updated_at: at,
      listing_stream_version: 1,
      ...more,
    });
  const slab = (n: number, more: Row = {}) => ({
    graded_card: { gradingCompany: "PSA", grade: "Gem Mint 10", certificationNumber: certificate(n), ...more },
  });
  for (let n = 1; n <= cardsAdded; n += 1)
    await insert(channels, "channels_ebay_listing_stock", {
      ...of,
      listing_id: atEbay(n),
      listing: choice(n),
      catalog_item_id: "cat_card",
      grade_id: ten,
      storage_location_id: "loc_shelf",
      status: "added",
      item_id: `inv_${n}`,
      draft_id: listing(draftOf(n)),
      asked_at: at,
      position: n,
    });
  for (const [n, events] of Object.entries(histories))
    await appendListing(marketplace, draftOf(Number(n)), [created(draftOf(Number(n))), ...events], shop.accountId);
  await appendListing(marketplace, 906, [created(906, { accountId: stranger })], stranger);
  // Its seller listed the item themselves.
  await appendListing(marketplace, 970, [created(970)], shop.accountId);
  await appendListing(marketplace, replaced.by, [created(replaced.by), three(replaced.by)], shop.accountId);
  await facts(drafts.own, { listing_id: listing(970) });
  for (const n of [bySlab.same, bySlab.written])
    await appendListing(marketplace, draftOf(n), [created(draftOf(n))], shop.accountId);
  await facts(bySlab.same, slab(bySlab.same));
  await facts(bySlab.otherGrade, slab(bySlab.otherGrade, { grade: "Mint 9" }));
  await facts(bySlab.several, slab(bySlab.several));
  await facts(bySlab.several, { ...slab(bySlab.several), listing_id: listing(971), listing_status: "paused" });
  await facts(bySlab.onSale, { ...slab(bySlab.onSale), listing_status: "active", price_currency_code: "EUR" });
  await facts(
    bySlab.written,
    slab(bySlab.written, {
      gradingCompany: " psa",
      grade: " gem mint 10 ",
      certificationNumber: `# ${certificate(bySlab.written)}`,
    }),
  );
  const asked = { ...of, authority: { tenantId: "tnt_identity", userId: "usr_parity" }, asked_at: at };
  for (const [n, row] of [
    [1, { status: "done", missed: [{ position: 2, reason: "unreadable" }], left_out: 3 }],
    [2, { status: "failed", reason: "closed", attempts: 2 }],
    [3, { status: "waiting", due_at: "2199-01-01Z" }],
  ] as const)
    await insert(channels, "channels_ebay_listing_photos", { ...asked, listing_id: atEbay(n), ...row });
  await insert(channels, "channels_ebay_stock_runs", {
    ...of,
    stage: "ready",
    list: { proof, choices: Object.values(bySlab).map((n) => choice(n)), skipped: [] },
    asked_at: at,
    read_at: new Date(),
  });
}

/** The draft that takes the place of the removed one of a card the list added, or of a slab on it. */
export const replaced = { added: 12, twice: 13, listed: bySlab.otherGrade, by: 972, without: 973, had: 974 } as const;

/** What the last check of a seller saw, where nothing was matched. */
async function seedCheck(channels: PgQueryable, shop: Shop) {
  await channels.query(
    `INSERT INTO channels_ebay_listing_checks (binding_id, account_id, connection_id, fence, state, result)
      SELECT binding_id, $2, $1, 'parity', 'complete', $3 FROM channels_ebay_seller_bindings
        WHERE current_connection_id = $1`,
    [shop.connectionId, shop.accountId, JSON.stringify(seenByCheck)],
  );
}

/** What sellers can make stock of, and the drafts whose photos eBay has. */
export async function seedListedSlabs(
  pools: Readonly<Record<"channels" | "inventory" | "marketplace", PgTransactionalPool>>,
  stock: Shop,
  photos: Shop,
  stranger: string,
) {
  const { channels, inventory, marketplace } = pools;
  // Before a host starts, which would make up one of its own.
  await initializeConfigurationConsumer(inventory, { ...consumer, storeId: "inventory" });
  await initializeConfigurationConsumer(marketplace, consumer);
  await seedStock(inventory, stock);
  await seedCheck(channels, stock);
  await seedPhotos(channels, marketplace, photos, stranger);
}

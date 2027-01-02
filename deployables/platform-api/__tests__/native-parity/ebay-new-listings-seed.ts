import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { insert } from "./callers";

const { form, condition, gradingCompany, grade } = catalogSeedIds.dimensions;
const chosen = {
  raw: [
    { dimensionId: form.dimensionId, optionId: form.optionIds.raw },
    { dimensionId: condition.dimensionId, optionId: condition.optionIds.nearMint },
  ],
  slab: [
    { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
    { dimensionId: gradingCompany.dimensionId, optionId: gradingCompany.optionIds.psa },
    { dimensionId: grade.dimensionId, optionId: grade.optionIds.gemMint10 },
  ],
  /** Nothing that eBay has a condition for. */
  odd: [{ dimensionId: "dimension-of-nobody", optionId: "option-of-nobody" }],
  none: [],
} as const;

/** What its options come to as one text, in the order of their ids. */
const keyOf = (options: keyof typeof chosen) =>
  chosen[options]
    .map(({ dimensionId, optionId }) => `${dimensionId}:${optionId}`)
    .sort()
    .join("|");

type Card = Readonly<{
  options?: keyof typeof chosen;
  certificate?: string;
  price?: string | null;
  currency?: string;
  total?: number;
  held?: number;
  storage?: string | null;
  filed?: readonly string[];
  /** The photo Marketplace has of it, or none. */
  photo?: "small" | "elsewhere" | null;
  /** How Marketplace has it, where that is not active. */
  page?: "draft" | null;
  status?: "paused";
  /** What it is to cost on each channel. */
  prices?: Readonly<{ tcgplayer?: string; ebay?: string }>;
  /** The card whose stock this listing sells too. */
  of?: string;
  product?: string;
  title?: string | null;
  subtitle?: string;
}>;
const { singles, magicCardPrints } = catalogSeedIds.categories;
const named = "category-with-a-game";
/** What the owner sells here, by what becomes of it at eBay. */
const cards: Readonly<Record<string, Card>> = {
  raw: { total: 3, subtitle: "Base Set \u732b" },
  slab: { options: "slab", certificate: "11111111", prices: { tcgplayer: "40.00", ebay: "41.50" } },
  reserved: { total: 3, held: 2 },
  game: { filed: [named] },
  asked: {},
  askedsold: { total: 0 },
  askedsetup: { storage: "storage-3" },
  askedsealed: { options: "none" },
  refused: {},
  refusedlisted: {},
  refusedsealed: { options: "none" },
  lost: {},
  kept: {},
  // What its seller can put right.
  cheap: { price: "0.50" },
  priceless: { price: null },
  cheapthere: { price: "20.00", prices: { tcgplayer: "20.00", ebay: "0.50" } },
  pricelessthere: { price: "20.00", prices: { tcgplayer: "20.00" } },
  sealed: { options: "none" },
  othergame: { filed: ["category-of-nobody"] },
  twogames: { filed: [singles, magicCardPrints] },
  unfiled: { filed: [] },
  odd: { options: "odd" },
  place: { storage: "storage-2" },
  noplace: { storage: null },
  setup: { storage: "storage-3" },
  excluded: {},
  held: {},
  product: { product: "product-held" },
  review: {},
  onebay: { options: "slab", certificate: "22222222" },
  // Nothing to say of it.
  managed: {},
  sold: { total: 1, held: 1 },
  gone: { total: 0 },
  paused: { status: "paused" },
  untitled: { title: null },
  // Without a photo that eBay takes.
  small: { photo: "small" },
  elsewhere: { photo: "elsewhere" },
  unseen: { photo: null },
  draft: { page: "draft" },
  cheapunseen: { photo: null, price: "0.50" },
  dearer: { photo: null, price: "0.95" },
  abroad: { photo: null, currency: "EUR" },
  sealedunseen: { photo: null, options: "none" },
  slabunseen: {
    photo: null,
    options: "slab",
    certificate: "33333333",
    price: "0.50",
    prices: { ebay: "0.99" },
  },
  cheapthereunseen: { photo: null, price: "20.00", prices: { tcgplayer: "20.00", ebay: "0.98" } },
  pricelessthereunseen: { photo: null, price: "20.00", prices: { tcgplayer: "20.00" } },
  goneunseen: { photo: null, total: 1, held: 1 },
  reviewunseen: { photo: null, of: "review" },
};
export const listingOf = (name: string) => `lst_${name}`;
const at = "2026-12-30T11:00:00.000Z";

const picture = (listing: string, n: number, side: number, of = listing) => ({
  photoId: `pho_${n}`,
  sortOrder: n,
  status: "active",
  uploadedAt: at,
  assetSet: {
    kind: "listing-photo",
    sourceHash: "0123456789abcdef0123456789abcdef",
    variants: [side, side / 2].map((width) => ({
      role: "catalog-detail",
      storageKey: `marketplace/listings/${of}/pho_${n}/catalog-detail-${width}.webp`,
      width,
      height: width / 2,
      density: null,
      mediaType: "image/webp",
    })),
  },
});

export const shopContext = (account: string) =>
  ({
    tenantId: "tnt_identity",
    audit: { performedByUserId: "usr_parity", forAccountId: account },
  }) as unknown as EventStoreContext;

type Shop = Readonly<{ connectionId: string; accountId: string }>;
const bindingOf = async (db: PgQueryable, { connectionId }: Shop) => {
  const { rows } = await db.query<{ binding_id: string }>(
    "SELECT binding_id FROM channels_ebay_seller_bindings WHERE current_connection_id = $1",
    [connectionId],
  );
  return rows[0]!.binding_id;
};

/** Writes down what a check found, as the worker does when it ends. */
export async function scan(db: PgTransactionalPool, shop: Shop, change: Readonly<Record<string, unknown>> = {}) {
  const bindingId = await bindingOf(db, shop);
  const streamId = `channels.ebay-listing-scan-${bindingId}`;
  const { rows } = await db.query<{ version: number }>(
    "SELECT coalesce(max(stream_version), 0)::int AS version FROM event_store_events WHERE stream_id = $1",
    [streamId],
  );
  const link = (name: string, managed: boolean) => ({
    connectionId: shop.connectionId,
    bindingId,
    channelListingId: `channel-listing-${name}`,
    listingId: listingOf(name),
    inventoryItemId: `itm_${name}`,
    externalListingId: `external-${name}`,
    externalOfferId: `offer-${name}`,
    variation: "",
    managed,
  });
  const payload = {
    connectionId: shop.connectionId,
    bindingId,
    setupGeneration: 1,
    heldItems: ["itm_held"],
    heldProducts: ["product-held"],
    unidentified: false,
    assigned: [link("managed", true), link("review", false)],
    dismissed: [],
    proof: "a".repeat(64),
    legacy: "complete",
    ...change,
  };
  const version = rows[0]!.version;
  await createPostgresEventStore({ pool: db }).appendToStream({
    streamId,
    expectedVersion: version || "no_stream",
    context: shopContext(shop.accountId),
    events: [{ eventType: "channels.ebay-listing-scan.completed", payload: JSON.parse(JSON.stringify(payload)) }],
  });
}

const seen = (certificate: string | null, title: string | null, more: object = {}) => ({
  certificate,
  title,
  quantity: 1,
  ...more,
});
/** What the list of that check shows. */
export const shownByCheck = {
  rows: [
    seen("22222222", "parity-title on eBay"),
    seen("11111111", "one that ended", { ended: true }),
    seen("33333333", "one that is sold", { quantity: 0 }),
    seen(null, "a raw one"),
  ],
  legacy: { census: "complete", rows: [seen("44444444", null)] },
};

const settled = (shop: Shop, excluded: readonly string[] = [], percent: number | null = null) => ({
  connection_id: shop.connectionId,
  title_prefix: "",
  title_suffix: "",
  description_footer: "",
  category_allowlist: "null",
  excluded_listing_ids: excluded,
  updated_at: at,
  last_stream_version: 1,
  price_increase_percent: percent,
});

/** What the check of a seller's setup found wrong with it. */
export const eligibility = (shop: Shop, problems: readonly object[]) => ({
  schemaVersion: "ChannelSellerSetupEligibility/v1",
  connectionId: shop.connectionId,
  setupGeneration: 1,
  scheduleGeneration: 1,
  result: problems.length ? "attention-required" : "current",
  eligible: problems.length === 0,
  observedAt: at,
  ...(problems.length ? { problems } : {}),
});
export const brokenPlace = { item: "location", key: "warehouse-3", reason: "missing" };

async function listed(channels: PgQueryable, marketplace: PgQueryable, account: string, name: string, card: Card) {
  const { options = "raw", certificate, price = "15.00", currency = "USD", total = 1, held = 0 } = card;
  const {
    storage = "storage-1",
    filed = [singles],
    photo,
    page = "active",
    status = "active",
    of = name,
    prices,
  } = card;
  const { title = `parity-title ${name} 1/99`, subtitle = null, product } = card;
  const listing = listingOf(name);
  const catalog = `cat_${of}`;
  if (of === name) {
    await insert(channels, "channels_inventory_item_facts", {
      item_id: `itm_${name}`,
      account_id: account,
      catalog_item_id: catalog,
      storage_location_id: storage,
      total_quantity: total,
      updated_at: at,
      item_stream_version: 1,
    });
    for (const category of filed)
      await insert(channels, "channels_catalog_item_category_facts", {
        catalog_item_id: catalog,
        category_id: category,
        assigned: true,
        updated_at: at,
        catalog_item_stream_version: 1,
      });
    if (held)
      await insert(channels, "channels_inventory_hold_facts", {
        hold_id: `hold-${name}`,
        item_id: `itm_${name}`,
        quantity: held,
        status: "active",
        updated_at: at,
        hold_stream_version: 1,
      });
  }
  await insert(channels, "channels_listing_publication_facts", {
    listing_id: listing,
    account_id: account,
    inventory_item_id: `itm_${of}`,
    catalog_item_id: catalog,
    price_amount: price,
    price_currency_code: currency,
    channel_prices: prices ?? null,
    quantity_cap: 10,
    selected_options: chosen[options],
    selected_option_key: keyOf(options),
    graded_card: certificate
      ? { gradingCompany: "PSA", grade: "10", certificationNumber: certificate, conditionDescriptors: [] }
      : null,
    listing_status: status,
    item_title: title,
    item_subtitle: subtitle,
    updated_at: at,
    listing_stream_version: 1,
  });
  if (product)
    await insert(channels, "channels_external_product_reference_facts", {
      provider_key: "ebay",
      external_key: product,
      catalog_item_id: catalog,
      selected_options: chosen[options],
      selected_option_key: keyOf(options),
      link_state: "linked",
      updated_at: at,
      reference_stream_version: 1,
    });
  const photos =
    photo === null
      ? []
      : photo === "small"
        ? [picture(listing, 1, 400)]
        : photo === "elsewhere"
          ? [picture(listing, 1, 900, "lst_raw")]
          : [picture(listing, 2, 900), picture(listing, 1, 1_200)];
  await insert(marketplace, "marketplace_listing_pages", {
    listing_id: listing,
    account_id: account,
    inventory_item_id: `itm_${of}`,
    catalog_catalog_item_id: catalog,
    product_id: `prd_${of}`,
    price_amount: price ?? "1.00",
    quantity_cap: 10,
    evidence: photos,
    status: page,
  });
}

/** What sellers have here for eBay, and what the worker found of them there. */
export async function seedNewListings(
  channels: PgTransactionalPool,
  marketplace: PgTransactionalPool,
  owner: Shop,
  stranger: Shop,
) {
  await insert(channels, "channels_catalog_category_facts", {
    category_id: named,
    ebay_game_name: " A Game of its own ",
    updated_at: at,
    category_stream_version: 1,
  });
  for (const [name, card] of Object.entries(cards)) await listed(channels, marketplace, owner.accountId, name, card);
  // One that Channels has not heard of yet.
  await insert(marketplace, "marketplace_listing_pages", {
    listing_id: listingOf("unheard"),
    account_id: owner.accountId,
    inventory_item_id: "itm_unheard",
    catalog_catalog_item_id: "cat_unheard",
    product_id: "prd_unheard",
    price_amount: "1.00",
    quantity_cap: 1,
    evidence: [picture(listingOf("unheard"), 1, 900)],
    status: "active",
  });
  // More than are told at once.
  for (let n = 1; n <= 130; n += 1)
    await listed(channels, marketplace, stranger.accountId, `many${n}`, { title: `parity-title ${n % 50}` });
  for (const [shop, excluded, percent] of [
    [owner, [listingOf("excluded")], 10],
    [stranger, [], null],
  ] as const) {
    await scan(channels, shop);
    await insert(channels, "channels_ebay_listing_checks", {
      binding_id: await bindingOf(channels, shop),
      account_id: shop.accountId,
      connection_id: shop.connectionId,
      fence: "parity",
      state: "complete",
      result: shownByCheck,
    });
    await insert(channels, "channels_connection_publication_settings", settled(shop, excluded, percent));
  }
  await insert(channels, "channels_ebay_setup_lifecycle", { connection_id: owner.connectionId });
  await insert(channels, "channels_ebay_setup_cycles", {
    connection_id: owner.connectionId,
    setup_generation: 1,
    account_id: owner.accountId,
    selected_at: at,
    policy_revision: "fallback",
    due_at: "2199-01-01Z",
    eligibility: eligibility(owner, [brokenPlace]),
  });
  const requests: readonly (readonly [name: string, reason: string | null, message: string | null])[] = [
    ["asked", null, null],
    ["askedsold", null, null],
    ["askedsetup", null, null],
    ["askedsealed", null, null],
    ["unknown", null, null],
    ["refused", "refused", "eBay said no \u00e9"],
    ["refusedlisted", "already-listed", null],
    ["refusedsealed", "unanswered", null],
  ];
  for (const [n, [name, reason, message]] of requests.entries())
    await insert(channels, "channels_ebay_new_listings", {
      connection_id: owner.connectionId,
      listing_id: listingOf(name),
      account_id: owner.accountId,
      photos: ["https://photos.example.test/before.webp"],
      context: shopContext(owner.accountId),
      requested_at: `2026-12-30T10:0${n}:00Z`,
      due_at: reason ? null : "2199-01-01Z",
      attempts: n,
      reason,
      message,
    });
}

import { createHash } from "node:crypto";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import { accounts, id, insert } from "./callers";
import { addressWords, seedStreams, type Data, type Stored } from "./fulfillment-histories";
import { ago, day, hour, minute } from "./times";

/** Who picks. Nothing else is sold through a channel by this account. */
const seller = accounts.recovery;
/** The tenant of the worker that accepted the orders, which no session has. */
const worker = "tnt_channels_worker";
export const channels = {
  tcgplayer: { connection: id("con", 5), surface: "list", ready: "Ready to Ship" },
  ebay: { connection: id("con", 6), surface: "ebay", ready: "ready" },
} as const;

/** Places whose numbers a server and a person order differently, one without a name, and a stranger's. */
export const places = { ten: id("loc", 1), nine: id("loc", 2), nameless: id("loc", 3), foreign: id("loc", 4) } as const;
const placed: readonly Data[] = [
  { storage_location_id: places.ten, name: "Bin 10", ship_from_code: "SF-2" },
  { storage_location_id: places.nine, name: "bin 9", ship_from_code: "SF-10" },
  { storage_location_id: places.nameless, name: "", ship_from_code: "SF-1" },
  { storage_location_id: places.foreign, name: "Bin 1", ship_from_code: "SF-1", account_id: accounts.stranger },
];

/** What Catalog knows of each card, by the SKU TCGplayer sells it by. */
const cards = {
  /** By what was observed of its SKU. */
  observed: { n: 9_001, sku: "1001" },
  /** By the seller's own link of the SKU, which names a printing Catalog does not. */
  linked: { n: 9_002, sku: "2001" },
  /** Nothing says which printing it is. */
  unconfirmed: { n: 9_003, sku: "3001" },
  /** A box, which has no condition. */
  sealed: { n: 9_004, sku: "4001" },
  /** Catalog has no such product. */
  unknown: { n: 9_005, sku: "5001" },
  /** Sold on eBay as what Catalog says it is. */
  raw: { n: 9_006, sku: "6001" },
  /** By a link that names neither printing nor language. */
  bare: { n: 9_007, sku: "7001" },
} as const;
type Card = keyof typeof cards;
const itemOf = (card: Card) => id("cit", cards[card].n);
const productOf = (card: Card) => `product_${cards[card].n}`;

type Line = Readonly<{
  /** None for a card that is not linked to stock. */
  card?: Card;
  sku?: string;
  at?: keyof typeof places;
  quantity?: number;
  refused?: number;
  /** What the channel keeps of the sale otherwise. None at all when it is null. */
  sale?: Data | null;
  title?: string;
  listing?: Data;
}>;
export type Order = Readonly<{
  on?: keyof typeof channels;
  lines: readonly Line[];
  /** What its record says otherwise. */
  record?: Data;
  /** What was done with it after it was accepted. */
  then?: readonly Stored[];
  inParts?: true;
  /** How the channel shows it, unless it is ready. */
  shown?: string;
  /** What its row says otherwise. */
  row?: Data;
}>;

export const unlinked = (n: number, change: Line = {}): Line => ({
  sku: String(700_000 + n),
  title: `Card ${n}`,
  listing: { condition: null, singleCard: true },
  ...change,
});
export const did = (step: string): Stored => [`fulfillment.channel-fulfillment-record.${step}`, {}];
const listed = (card: string, condition: string, singleCard = true): Line => ({
  title: `${card.split("/").slice(0, 2).join(" \u00b7 ")} \u00b7 ${card.split("/").slice(2).join("/")}`,
  listing: { condition, singleCard },
});
const unplanned = (missing: string): Data => ({
  exceptions: ["missing-product-measures"],
  packagePlan: { packageCount: 0, packages: [], missingProductIds: [missing] },
});
const identityOf = (order: string, sku: string) =>
  JSON.stringify(["tcgplayer-order-line/v1", order, sku.slice(0, 2), sku]);

/** How many rows the largest list has: more than one event keeps the counts of. */
export const largest = 310;
/** Small orders: with the others, more than a page. */
export const smallOnes = Array.from({ length: 60 }, (_, n) => `small ${n}`);
const orders: Readonly<Record<string, Order>> = {
  linked: {
    lines: [
      { card: "linked", quantity: 2, title: "Glurak" },
      { card: "observed", at: "nine", quantity: 3, refused: 1 },
    ],
  },
  // The same card of the same place as in the one before.
  observed: { lines: [{ card: "observed", at: "nine" }] },
  bare: {
    lines: [
      { card: "bare", title: "\u00e9clair" },
      { card: "linked", at: "nine" },
    ],
  },
  unconfirmed: { lines: [{ card: "unconfirmed" }] },
  unknown: { lines: [{ card: "unknown" }] },
  listed: {
    lines: [
      unlinked(9_000, listed("Umbreon/Neo Discovery/13/75", "Near Mint")),
      unlinked(9_001, listed("Umbreon/Neo Discovery/9/75", "Near Mint")),
      unlinked(9_002, listed("Umbreon/Neo Discovery/1", "", false)),
      unlinked(9_003, { ...listed("Umbreon//1", "Good"), at: "nine" }),
    ],
  },
  "no size": { lines: [unlinked(9_004)], record: unplanned(identityOf("no size", "709004")) },
  "no plan": { lines: [{ card: "linked" }], record: unplanned(productOf("linked")) },
  "two packages": {
    lines: [{ card: "linked" }],
    record: { packagePlan: { packageCount: 2, packages: [{ packageId: "a" }, { packageId: "b" }] } },
  },
  "eBay \u00ab1\u00bb": {
    on: "ebay",
    lines: [
      { card: "sealed", quantity: 2, title: "Booster Box" },
      { card: "raw", at: "nine", title: "Pikachu" },
    ],
  },
  "eBay 2": { on: "ebay", lines: [{ card: "raw", title: "Pikachu, as another seller says" }] },
  nameless: { lines: [{ card: "linked", at: "nameless" }] },
  foreign: { lines: [{ card: "linked", at: "foreign" }] },
  large: { inParts: true, lines: Array.from({ length: largest }, (_, n) => unlinked(n, { quantity: 1 + (n % 3) })) },
  labelled: { lines: [unlinked(9_005)], then: [did("label-attached")] },
  dispatched: { lines: [unlinked(9_006)], then: [did("label-attached"), did("dispatched")] },
  "no sale": { lines: [{ card: "linked", sale: null }] },
  "another quantity": { lines: [{ card: "linked", sale: { requestedQuantity: 7 } }] },
  "another place": { lines: [{ card: "linked", sale: { storageLocationId: places.nine } }] },
  "half refused": { lines: [{ card: "linked", quantity: 2, sale: { refusedQuantity: 1, appliedQuantity: 0 } }] },
  shipped: { lines: [unlinked(9_007)], shown: "Shipped" },
  // It is tried again a quarter of an hour after it failed, which is none of these runs.
  failed: { lines: [unlinked(9_008)], row: { pick_summary: { repairFailedAt: ago(-day) } } },
  quarantined: { lines: [unlinked(9_009)], row: { status: "quarantined" } },
  "of a stranger": { lines: [unlinked(9_010)], row: { seller_account_id: accounts.stranger } },
  cancelled: { lines: [unlinked(9_011)], record: { status: "cancelled" } },
  ...Object.fromEntries(smallOnes.map((name, n) => [name, { lines: [unlinked(1_000 + n)] }])),
};

const providerOf = ({ on = "tcgplayer" }: Order) => on;
/** Where the orders were sold that a spec stored itself. */
const soldOn = new Map<string, keyof typeof channels>();
/** `channelFulfillmentRecordId`. One that nobody stored was sold on TCGplayer. */
export function recordOf(name: string) {
  const provider = soldOn.get(name) ?? providerOf(orders[name] ?? { lines: [] });
  const identity = JSON.stringify([channels[provider].connection, provider, name]);
  return `cfr_${createHash("sha256").update(identity).digest("hex")}`;
}

const linesOf = (name: string, order: Order) =>
  order.lines.map((line, n) => {
    const { card, at = "ten", quantity = 1, title = "Charizard", listing } = line;
    const provider = providerOf(order);
    const { connection } = channels[provider];
    return {
      lineId: `line-${n}`,
      saleKey: {
        version: "v1",
        providerKey: provider,
        sellerEnvironmentLineage: JSON.stringify([`${provider}-connector/v1`, seller, connection]),
        orderLineIdentity: provider === "ebay" ? `${name}/${n}` : identityOf(name, line.sku ?? cards[card!].sku),
      },
      inventoryItemId: card ? id("inv", cards[card].n) : null,
      storageLocationId: places[at],
      catalogItemId: card ? itemOf(card) : null,
      productId: card ? productOf(card) : null,
      itemTitle: title,
      quantity,
      ...(listing ? { listing } : {}),
    };
  });

type Recorded = Readonly<{
  exceptions: readonly string[];
  packagePlan: Readonly<{ packageCount: number; packages: readonly Readonly<{ packageId: string }>[] }>;
}>;
function recordedAs(name: string, order: Order) {
  const provider = providerOf(order);
  const usual: Recorded = {
    exceptions: [],
    packagePlan: { packageCount: 1, packages: [{ packageId: `package of ${name}` }] },
  };
  return {
    channelFulfillmentRecordId: recordOf(name),
    providerKey: provider,
    connectionId: channels[provider].connection,
    externalOrderReference: name,
    sellerAccountId: seller,
    status: "active",
    orderedAt: ago(3 * day),
    createdAt: ago(2 * day),
    lines: linesOf(name, order),
    origins: Object.values(places).map((storageLocationId) => ({
      storageLocationId,
      shipFrom: { name: addressWords },
    })),
    shipTo: { name: addressWords },
    ...usual,
    ...order.record,
  };
}

/** What a large record is kept in: its bytes in parts, and what they come to. */
function inParts(record: ReturnType<typeof recordedAs>): readonly Stored[] {
  const bytes = Buffer.from(JSON.stringify(record));
  const { channelFulfillmentRecordId, sellerAccountId, createdAt } = record;
  const size = 45_000;
  const parts = Array.from({ length: Math.ceil(bytes.length / size) }, (_, partIndex) => ({
    channelFulfillmentRecordId,
    partIndex,
    bytes: bytes.subarray(partIndex * size, (partIndex + 1) * size).toString("base64"),
  }));
  const whole = {
    channelFulfillmentRecordId,
    sellerAccountId,
    createdAt,
    partCount: parts.length,
    snapshotSha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return [
    ...parts.map((part): Stored => ["fulfillment.channel-fulfillment-record.snapshot-part", part]),
    ["fulfillment.channel-fulfillment-record.created", whole],
  ];
}

const streamOf = (name: string, order: Order) => {
  const record = recordedAs(name, order);
  const began: readonly Stored[] = order.inParts
    ? inParts(record)
    : [["fulfillment.channel-fulfillment-record.created", record]];
  return {
    stream: `fulfillment.channel-fulfillment-record-${recordOf(name)}`,
    events: [...began, ...(order.then ?? [])],
    tenant: worker,
    account: seller,
  };
};
const streams = Object.entries(orders).map(([name, order]) => streamOf(name, order));
/** How many events there are of what was accepted to be picked. */
export const pickEvents = streams.reduce((sum, { events }) => sum + events.length, 0);

/** What the queue is made of, as `projectPickSummary` writes it. */
function summaryOf(record: ReturnType<typeof recordedAs>) {
  const { packages, packageCount } = record.packagePlan;
  return {
    recordId: record.channelFulfillmentRecordId,
    providerKey: record.providerKey,
    connectionId: record.connectionId,
    externalOrderReference: record.externalOrderReference,
    orderedAt: record.orderedAt,
    packageId: record.exceptions.length === 0 && packageCount === 1 ? packages[0]!.packageId : null,
    lines: record.lines.map(({ saleKey, inventoryItemId, storageLocationId, catalogItemId, productId, quantity }) => ({
      saleKey,
      inventoryItemId,
      storageLocationId,
      catalogItemId,
      productId,
      quantity,
    })),
  };
}

const condition = { dimensionId: id("dim", 1), optionId: id("opt", 1) };
const form = { dimensionId: id("dim", 2), optionId: id("opt", 2) };
const set = id("ref", 1);
const field = (name: string, value: unknown) => ({ fieldId: `fld_seed_${name}`, value });

const known: readonly (readonly [Card, Data])[] = [
  [
    "observed",
    {
      field_values: [field("set", { referenceId: set }), field("card_number", " 13/75 ")],
      image_urls: ["https://assets.chasesets.com/parity.jpg"],
    },
  ],
  [
    "linked",
    {
      language_code: "ja",
      field_values: [
        field("set", { referenceId: id("ref", 9) }),
        field("expansion", { reference_record_id: set }),
        field("card_number", "9/75"),
        field("card_variant", "Holofoil"),
      ],
      image_urls: ["https://elsewhere.example.test/parity.jpg"],
    },
  ],
  ["unconfirmed", {}],
  ["sealed", { field_values: [field("card_variant", "Unlimited")] }],
  [
    "raw",
    {
      language_code: "pt-BR",
      field_values: [field("card_variant", " Reverse Holofoil "), field("card_number", " ")],
      image_urls: ["/fake-cdn/parity.jpg"],
    },
  ],
  ["bare", { language_code: "la", field_values: [field("card_number", "9/75")] }],
];

async function seedCards(catalog: PgTransactionalPool) {
  for (const [{ dimensionId, optionId }, key, code, label] of [
    [condition, "condition", "near-mint", "Near Mint"],
    [form, "form", "booster-box", "Booster Box"],
  ] as const) {
    await insert(catalog, "catalog_dimensions", { dimension_id: dimensionId, key, name: key });
    await insert(catalog, "catalog_dimension_options", { option_id: optionId, dimension_id: dimensionId, code, label });
  }
  await insert(catalog, "catalog_reference_records", {
    reference_record_id: set,
    type_key: "set",
    key: "parity-set",
    name: "\u62e1\u5f35\u30d1\u30c3\u30af",
  });
  for (const [alias_text, alias_language_code, confidence, review_status] of [
    ["Expansion Pack", "en", "high", "accepted"],
    ["Base Expansion", "en-US", "exact", "auto-accepted"],
    ["Not accepted", "en", "exact", "pending"],
    ["Extension", "fr", "exact", "accepted"],
  ] as const)
    await insert(catalog, "catalog_reference_record_aliases", {
      alias_hash: `parity ${alias_text}`,
      reference_record_id: set,
      type_key: "set",
      alias_text,
      normalized_alias_text: alias_text.toLowerCase(),
      alias_language_code,
      alias_type: "set-equivalent",
      confidence,
      review_status,
      provider_key: "parity",
      source_category: "parity",
      source_profile_key: "parity",
      source_profile_version: "1",
      mapping_fingerprint: "parity",
      policy_version: "1",
    });
  for (const [card, item] of known) {
    const [catalog_item_id, selected_options] = [itemOf(card), card === "sealed" ? [form] : [condition]];
    await insert(catalog, "catalog_items", { catalog_item_id, title: card, ...item });
    const product_id = productOf(card);
    // The item's one row: its Product with its selected options, and no measure known for it.
    await insert(catalog, "catalog_item_product_measures", {
      catalog_item_id,
      measures: [null],
      products: { [product_id]: [0, selected_options] },
    });
    await insert(catalog, "catalog_external_product_references", {
      provider_key: "tcgplayer",
      external_key: `sku:${cards[card].sku}`,
      catalog_item_id,
      selected_options,
    });
  }
  for (const [card, facts] of [
    ["observed", { variant: " Holofoil ", language: "English" }],
    ["unconfirmed", { variant: null, language: "English" }],
  ] as const) {
    const { n, sku } = cards[card];
    const source = { provider_key: "tcgplayer", external_key: `product:${n}` };
    await insert(catalog, "catalog_external_catalog_item_references", { ...source, catalog_item_id: itemOf(card) });
    await insert(catalog, "catalog_source_observations", {
      ...source,
      observation_id: `parity-${card}`,
      source_url: "https://example.test/",
      language_code: "en",
      source_record_hash: `hash-${card}`,
      observed_at: ago(day),
      source_profile_key: "parity",
      source_profile_version: "1",
      source_mapping_fingerprint: "parity",
      normalized: {},
      source_payload: {
        productId: n,
        skus: [
          { sku, condition: " Near Mint", ...facts },
          { sku: "1", variant: "x" },
        ],
      },
      status: "promoted",
      promoted_catalog_item_id: itemOf(card),
    });
  }
}

type Pools = Readonly<Record<"catalog" | "channels" | "fulfillment" | "inventory", PgTransactionalPool>>;

/** The orders one seller has to pick, with what each context knows of them. */
export async function seedPicks({ catalog, channels: channel, fulfillment, inventory }: Pools) {
  await seedCards(catalog);
  for (const place of placed) await insert(inventory, "inventory_storage_locations", { account_id: seller, ...place });
  for (const [card, facts] of [
    ["linked", { printing: "1st Edition Holofoil", language: "Japanese" }],
    ["bare", {}],
  ] as const)
    await insert(inventory, "inventory_channel_sku_links", {
      account_id: seller,
      provider_key: "tcgplayer",
      sku_id: cards[card].sku,
      connection_id: channels.tcgplayer.connection,
      evidence_digest: "0".repeat(64),
      listing: {},
      state: "matched",
      facts,
      catalog_item_id: itemOf(card),
      product_id: productOf(card),
      next_attempt_at: ago(day),
      updated_at: ago(day),
    });
  for (const [provider_key, { connection }] of Object.entries(channels))
    await insert(channel, "channels_connection_facts", {
      connection_id: connection,
      account_id: seller,
      provider_key,
      environment: "sandbox",
      status: "active",
      updated_at: ago(day),
      connection_stream_version: 1,
    });
  await seedStreams(fulfillment, streams);
  for (const [n, [name, order]] of Object.entries(orders).entries())
    // Two at a time are of the same moment.
    await accept({ channels: channel, fulfillment }, name, order, ago(day - Math.floor(n / 2) * minute));
  const { connection } = channels.ebay;
  for (const value of ["cancel-requested", "check-sale", "on-ebay"])
    await insert(
      channel,
      "channel_fulfillment_orders",
      shownAs(connection, `eBay ${value}`, ago(hour), { surface: "ebay", value }),
    );
}

type Accepting = Pick<Pools, "channels" | "fulfillment">;

/** What both contexts keep of an order that was accepted, besides its events. */
async function accept({ channels: channel, fulfillment }: Accepting, name: string, order: Order, accepted_at: string) {
  const { connection, surface, ready } = channels[providerOf(order)];
  const shown = { surface, value: order.shown ?? ready };
  await insert(channel, "channel_fulfillment_orders", shownAs(connection, name, accepted_at, shown));
  const record = recordedAs(name, order);
  await insert(fulfillment, "fulfillment_channel_fulfillment_record_tenant_resolutions", {
    channel_fulfillment_record_id: recordOf(name),
    tenant_id: worker,
    seller_account_id: seller,
    status: "resolved",
    reason_code: "parity",
    resolved_at: accepted_at,
    pick_summary: summaryOf(record),
    ...order.row,
  });
  for (const [at, line] of record.lines.entries()) await seedSale(channel, name, at, line, order.lines[at]!);
}

/** One more order of the same seller, sold on TCGplayer. */
export async function seedOrder(pools: Accepting, name: string, order: Order) {
  if (order.on) soldOn.set(name, order.on);
  await seedStreams(pools.fulfillment, [streamOf(name, order)]);
  await accept(pools, name, order, ago(hour));
}

const shownAs = (connection_id: string, order_reference: string, accepted_at: string, shown: Data) => ({
  connection_id,
  order_reference,
  account_id: seller,
  status: "active",
  last_sequence: 1,
  accepted_at,
  provider_order_status: shown,
});

/** What the channel keeps of the stock that a line took. */
async function seedSale(
  channel: PgTransactionalPool,
  order: string,
  at: number,
  { saleKey, inventoryItemId, storageLocationId, quantity }: ReturnType<typeof linesOf>[number],
  { sale = {}, refused = 0 }: Line,
) {
  if (inventoryItemId === null || sale === null) return;
  const committed_sale = {
    accountId: seller,
    saleKey,
    inventoryItemId,
    storageLocationId,
    requestedQuantity: quantity,
    refusedQuantity: refused,
    appliedQuantity: quantity - refused,
    ...sale,
  };
  if (saleKey.providerKey === "tcgplayer")
    await insert(channel, "channel_order_lines", {
      connection_id: channels.tcgplayer.connection,
      sale_key_fingerprint: `${order} ${at}`,
      facts_fingerprint: "parity",
      committed_sale,
      backdated: false,
    });
  else
    await insert(channel, "channels_ebay_order_lines", {
      connection_id: channels.ebay.connection,
      order_id: order,
      line_item_id: String(at),
      account_id: seller,
      external_listing_id: "parity",
      quantity,
      sold_at: ago(2 * day),
      state: "recorded",
      committed_sale,
    });
}

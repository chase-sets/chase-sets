import { createHash } from "node:crypto";
import { initializeConfigurationConsumer, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { composeTypeScriptApi } from "./hosts";
import { fileTables } from "./inventory-files";
import { seedReceipts } from "./inventory-receipts";
import { card, cards, item, odd, ownWords, product, raw, whole, words, type Row } from "./inventory-words";
import { guest } from "./ordering-fixtures";
import { ago, day, hour } from "./times";

/** What Marketplace calls itself in the requests that rest on stock. */
export const consumer = { storeId: "marketplace", incarnation: "parity" } as const;

/** How many events each context has that Inventory follows. */
export const noted = { catalog: 3, ordering: 2, fulfillment: 3, inventory: 5, marketplace: 4 } as const;

const cardRow = (n: number, change: Row = {}): Row => ({
  catalog_item_id: card(n),
  title: `Card ${n}`,
  status: "active",
  updated_at: ago(n * day),
  ...change,
});
/** The whole card, with an option that may be chosen only beside another. */
const guarded = (optionId: string, clause: Row) => ({
  ...whole,
  dimensions: whole.dimensions.map((one) => ({
    ...one,
    allowedOptions: one.allowedOptions.map((option) =>
      option.optionId === optionId ? { ...option, appliesWhen: [clause] } : option,
    ),
  })),
});
const cardRows: readonly Row[] = [
  cardRow(cards.whole, {
    language_code: "de",
    title: words,
    subtitle: "Base Set",
    blueprint_id: "bpr_seed_pokemon_card_single",
    product_schema: whole,
    card_variant: "Holofoil",
    card_number: "4/102",
  }),
  // Its printing is told, though nothing says what kind of item it is.
  cardRow(cards.plain, { card_variant: "Foil" }),
  cardRow(cards.draft, { status: "draft", product_schema: whole }),
  cardRow(cards.unnamed, { title: " ", product_schema: { dimensions: [] } }),
  cardRow(cards.misshapen, { product_schema: {} }),
  // What may be left out is not guessed.
  cardRow(cards.optional, {
    product_schema: { ...whole, dimensions: whole.dimensions.map((one) => ({ ...one, required: false })) },
  }),
  cardRow(cards.quoted, { product_schema: '"a text"' }),
  // Its one dimension is named twice.
  cardRow(cards.twice, {
    product_schema: {
      canonicalDimensionOrder: [{ dimensionId: "form" }, { dimensionId: "form" }],
      dimensions: [
        { dimensionId: "form", dimensionName: "Form", required: true, allowedOptions: [{ optionId: "raw" }] },
      ],
    },
  }),
  // Near mint is only for a graded one, so a raw one has one condition left.
  cardRow(cards.beside, { product_schema: guarded("nm", { dimensionId: "form", optionIds: ["slab"] }) }),
  // Whether it can be graded depends on the grade, which is chosen after it.
  cardRow(cards.awaiting, { product_schema: guarded("slab", { dimensionId: "grade", optionIds: ["ten"] }) }),
  // It says who graded it too. One of its options only sounds like a graded one, and one company has no name.
  cardRow(cards.slabbed, {
    product_schema: {
      canonicalDimensionOrder: [{ dimensionId: "form" }, { dimensionId: "company" }, { dimensionId: "grade" }],
      dimensions: [
        {
          dimensionId: "form",
          dimensionName: "Form",
          required: true,
          allowedOptions: [
            { optionId: "raw", label: "Raw" },
            { optionId: "slab", label: "Graded" },
            { optionId: "odd", label: "Graded card" },
          ],
        },
        {
          dimensionId: "company",
          dimensionName: "Grading Company",
          required: true,
          appliesWhen: [{ dimensionId: "form", optionIds: ["slab"] }],
          allowedOptions: [
            { optionId: "psa", label: " PSA " },
            { optionId: "none", label: " " },
          ],
        },
        {
          dimensionId: "grade",
          dimensionName: "Grade",
          required: true,
          appliesWhen: [{ dimensionId: "form", optionIds: ["slab"] }],
          allowedOptions: [
            { optionId: "ten", label: "10" },
            { optionId: "nine", label: "9" },
          ],
        },
      ],
    },
  }),
  // No card, so it has no printing.
  cardRow(cards.accented, {
    title: "Pokémon Übung",
    subtitle: "100%_sure",
    card_number: "007",
    blueprint_id: "bpr_seed_magic_sealed_product",
  }),
];

/** Where stock is kept, by what is special about each. */
export const locations = { main: 1, side: 2, left: 3, bare: 4, ofStranger: 5 } as const;
const location = (n: number, name: string, change: Row = {}): Row => ({
  storage_location_id: id("loc", n),
  account_id: accounts.owner,
  name,
  ship_from_code: `SF-${n}`,
  ship_from_address: {
    name: ownWords,
    line1: "1 Main St",
    city: "Austin",
    state: "TX",
    postalCode: "78701",
    country: "US",
  },
  updated_at: ago(n * day),
  ...change,
});
const locationRows: readonly Row[] = [
  location(locations.main, "Main", { description: words }),
  location(locations.side, "Ángel", { ship_from_address: { name: 1, line1: "2", more: true, postalCode: null } }),
  location(locations.left, "Another", { is_archived: true }),
  location(locations.bare, "bare", { ship_from_address: "null" }),
  location(locations.ofStranger, "Main", { account_id: accounts.stranger }),
];

/** Items, by what is special about each. */
export const items = {
  held: 1,
  alike: 2,
  graded: 3,
  putAway: 4,
  soldOut: 5,
  ofUnknown: 6,
  bare: 7,
  ofStranger: 11,
} as const;
const stock = (n: number, at: number, of: number, change: Row = {}): Row => ({
  item_id: item(n),
  account_id: accounts.owner,
  catalog_catalog_item_id: card(of),
  product_id: product(of),
  storage_location_id: id("loc", at),
  total_quantity: 3,
  last_stream_version: n,
  created_at: ago((10 + n) * day),
  updated_at: ago(n * hour),
  ...change,
});
const itemRows: readonly Row[] = [
  stock(items.held, locations.main, cards.whole, {
    selected_options: raw,
    total_quantity: 10,
    acquisition_cost_amount: "12.50",
    acquisition_cost_currency_code: "USD",
  }),
  // Of the same time, and of the same product written the other way round.
  stock(items.alike, locations.side, cards.whole, { selected_options: [...raw].reverse(), updated_at: ago(hour) }),
  stock(items.graded, locations.main, cards.whole, {
    product_id: `${card(cards.whole)}::form:slab|condition:-|gone:-|grade:ten`,
    selected_options: [
      { dimensionId: "form", optionId: "slab" },
      { dimensionId: "grade", optionId: "ten" },
    ],
    graded_card: { company: "PSA", grade: "10", certificationNumber: "123", note: words },
    total_quantity: 1,
  }),
  stock(items.putAway, locations.left, cards.plain, { total_quantity: 4 }),
  stock(items.soldOut, locations.main, cards.accented, { total_quantity: 0, acquisition_cost_amount: "0" }),
  stock(items.ofUnknown, locations.main, 999, { selected_options: "{}", graded_card: "[]" }),
  stock(items.bare, locations.bare, cards.plain, {
    selected_options: '[null, "x"]',
    updated_at: "1969-12-31T23:59:59.9999Z",
  }),
  stock(items.ofStranger, locations.ofStranger, cards.whole, { account_id: accounts.stranger, selected_options: raw }),
];
const hold = (n: number, of: number, change: Row = {}): Row => ({
  hold_id: id("hld", n),
  account_id: accounts.owner,
  item_id: item(of),
  quantity: 2,
  reason: words,
  created_at: ago(day),
  updated_at: ago(hour),
  ...change,
});
const holdRows: readonly Row[] = [
  hold(1, items.held),
  hold(2, items.held, { quantity: 1, purpose: "order", source_ref: { orderId: id("ord", 1), more: [1, 2.5] } }),
  hold(3, items.held, { status: "released", released_at: ago(hour), release_reason: "manual", notes: ownWords }),
  hold(4, items.alike, { quantity: 5, expires_at: ago(-hour) }),
  hold(5, items.ofStranger, { account_id: accounts.stranger }),
];
/** An item tells no more than fifty of these. */
export const entries = 52;
const entry = (n: number, change: Row = {}): Row => ({
  ledger_entry_id: `entry-${String(n).padStart(3, "0")}`,
  item_id: item(items.held),
  account_id: accounts.owner,
  // Two at a time.
  occurred_at: ago((n - (n % 2)) * hour),
  kind: "adjusted",
  quantity_delta: n % 5 === 0 ? -n : n,
  reason: words,
  actor: id("usr", 1),
  event_type: "inventory.item.adjusted",
  stream_id: `inventory.item-${item(items.held)}`,
  stream_version: n,
  recorded_at: ago(n * hour),
  ...change,
});
const entryRows: readonly Row[] = Array.from({ length: entries }, (_, n) =>
  entry(
    n + 1,
    n === 1
      ? {
          kind: "offline-sale",
          quantity_delta: null,
          sale_price_amount: "4.5",
          channel: "in person",
          source_ref: { a: null },
          note: ownWords,
        }
      : n === 2
        ? { reason_code: "damaged", hold_quantity: 1, purpose: "order" }
        : {},
  ),
);
const allocation = (of: number, change: Row = {}): Row => ({
  account_id: accounts.owner,
  inventory_item_id: item(of),
  mode: "partitioned",
  partitions: JSON.stringify([
    { units: 2, channelConnectionId: "chc_1", more: 1 },
    { channelConnectionId: "chc_2", units: 1.5 },
    null,
    { channelConnectionId: "chc_3", units: 0 },
  ]),
  set_at: ago(day),
  allocation_revision: "9007199254740991",
  ...change,
});
const allocationRows: readonly Row[] = [
  allocation(items.held),
  allocation(items.alike, { mode: "shared-pool", partitions: "[]", allocation_revision: 1 }),
  allocation(items.ofUnknown, { partitions: "{}", allocation_revision: 2 }),
  allocation(items.ofStranger, { account_id: accounts.stranger }),
];

const decision = (n: number, change: Row = {}): Row => ({
  decision_id: id("rsd", n),
  account_id: accounts.owner,
  order_id: id("ord", n),
  item_id: item(items.held),
  quantity: n,
  source: "return",
  source_ref: { returnId: id("ret", n), more: 1.5 },
  status: "pending",
  pending_at: ago(day),
  updated_at: ago(hour),
  last_stream_version: n,
  ...change,
});
const decisionRows: readonly Row[] = [
  // Of the same time.
  decision(2),
  decision(1, { shipment_id: id("shp", 1), return_reason: words, last_stream_version: "9007199254740991" }),
  decision(3, { item_id: item(items.ofUnknown), pending_at: ago(hour) }),
  decision(4, { status: "recorded", outcome: "restocked", decided_at: ago(hour) }),
  decision(5, { account_id: accounts.stranger, item_id: item(items.ofStranger), damage_note: ownWords }),
];

/** What came back, by its state. */
export const recovered = { unknown: 1, sellable: 2, disposed: 3, quarantined: 4 } as const;
const recoveredRow = (n: number, status: string, change: Row = {}): Row => ({
  recovered_item_id: id("rci", n),
  return_shipment_id: id("rsh", n),
  remedy_id: id("rem", n),
  custody_location_id: "facility",
  custody_identifier: words,
  evidence_references: JSON.stringify([ownWords]),
  status,
  received_at: ago(3 * day),
  updated_at: ago(day),
  last_stream_version: n,
  ...change,
});
const recoveredRows: readonly Row[] = [
  recoveredRow(recovered.quarantined, "quarantined"),
  recoveredRow(recovered.unknown, "awaiting-identification"),
  recoveredRow(recovered.sellable, "sellable", {
    catalog_item_id: card(cards.whole),
    product_id: product(cards.whole),
    selected_options: JSON.stringify(raw),
    condition_grade: "nm",
    authenticity_review_required: true,
    authenticity_outcome: "authentic",
    disposition_authority: { by: ownWords },
    disposition: "resell",
    target_account_id: accounts.platform,
    storage_location_id: id("loc", locations.main),
    sellable_at: ago(day),
    received_at: ago(5 * day),
  }),
  recoveredRow(recovered.disposed, "disposed", { received_at: ago(4 * day) }),
];
const audit = (n: number, change: Row = {}): Row => ({
  event_id: id("evt", n),
  recovered_item_id: id("rci", recovered.sellable),
  action: "received",
  actor_user_id: id("usr", 9),
  evidence_references: JSON.stringify([ownWords, { a: 1 }]),
  payload: { b: 1, a: [2.5, null] },
  occurred_at: ago(n * hour),
  stream_version: n,
  ...change,
});
const auditRows: readonly Row[] = [
  audit(2, { actor_user_id: null }),
  audit(1),
  audit(3, { recovered_item_id: id("rci", recovered.disposed) }),
];
const value = (n: number, of: number, gross: string, cost: string): Row => ({
  recovery_id: id("rcv", n),
  recovered_item_id: id("rci", of),
  remedy_id: id("rem", of),
  recovery_type: "resale",
  gross_amount: gross,
  cost_amount: cost,
  currency_code: "USD",
  policy_version: "v1",
  evidence_references: "[]",
  recorded_at: ago(hour),
});
const valueRows: readonly Row[] = [
  value(2, recovered.sellable, "0.1", "0.2"),
  value(1, recovered.sellable, "10", "2.5"),
  value(3, recovered.disposed, "0", "1"),
];

/** An id a caller made up for a change. */
export const attemptId = (n: number) => `6f1e0f0a-1b2c-4d3e-8f90-${String(n).padStart(12, "0")}`;
export const derivedId = `iat_${"0123456789abcdef".repeat(4)}`;
/** Changes, by what is stored of each. */
export const attempts = {
  done: 1,
  waiting: 2,
  changed: 3,
  ofLaterReceipt: 4,
  ofLaterIntent: 5,
  ofUnknownFamily: 6,
  ofAnotherMember: 7,
  forAnother: 8,
  byAnother: 9,
  ofGuest: 10,
  ofStranger: 11,
} as const;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const result = { a: words, bb: [1, null, 2.5], ccc: { d: true, ee: ownWords } };
const attempt = (name: string, change: Row = {}): Row => ({
  attempt_key: sha(`${name}\n`),
  tenant_id: "tnt_identity",
  actor_user_id: id("usr", 1),
  account_id: accounts.owner,
  family: "item-adjust",
  target_id: item(items.held),
  fingerprint_version: 1,
  intent_hash: sha("intent"),
  receipt_version: 1,
  status: "succeeded",
  result,
  result_hash: sha(`inventory-intent/v1\n${JSON.stringify(result)}`),
  completed_at: ago(hour),
  ...change,
});
const attemptRows: readonly Row[] = [
  attempt(attemptId(attempts.done)),
  attempt(derivedId, { family: "restock-record" }),
  attempt(attemptId(attempts.waiting), { status: "accepted", result: null, result_hash: null, completed_at: null }),
  attempt(attemptId(attempts.changed), { result: { ...result, a: "another" } }),
  attempt(attemptId(attempts.ofLaterReceipt), { receipt_version: 2 }),
  attempt(attemptId(attempts.ofLaterIntent), { fingerprint_version: 2 }),
  attempt(attemptId(attempts.ofUnknownFamily), { family: "item-remove" }),
  attempt(attemptId(attempts.ofAnotherMember), { actor_user_id: id("usr", 7) }),
  attempt(attemptId(attempts.forAnother), { account_id: accounts.stranger, requesting_account_id: accounts.owner }),
  attempt(attemptId(attempts.byAnother), { requesting_account_id: accounts.stranger }),
  attempt(attemptId(attempts.ofGuest), { actor_user_id: "usr_guest_checkout", account_id: guest }),
  attempt(attemptId(attempts.ofStranger), { actor_user_id: id("usr", 3), account_id: accounts.stranger }),
];

const sku = (n: number, change: Row = {}): Row => ({
  account_id: accounts.owner,
  provider_key: "tcgplayer",
  sku_id: String(n),
  connection_id: "chc_1",
  evidence_digest: sha("evidence"),
  listing: { productName: `Listing ${n}`, setName: words, number: String(n), more: 1.5 },
  state: "needs-you",
  reason: "choose-condition",
  facts: { printing: "Holofoil" },
  catalog_item_id: card(cards.whole),
  dimension_id: "condition",
  question_options: '["nm", "lp"]',
  next_attempt_at: ago(0),
  revision: n,
  updated_at: ago(hour),
  ...change,
});
const bare = { catalog_item_id: null, dimension_id: null, question_options: "[]" };
/** What Catalog names no product for is not read, and is told apart from what still will be. */
const matching = { ...bare, state: "matching", reason: null, facts: null };
const resembling = { productName: "Glurak ex", number: "004/102", setName: "Base: Base Set" };
const skuRows: readonly Row[] = [
  sku(1001, { reason: "a later reason", revision: "9007199254740991" }),
  sku(77),
  sku(78, {
    reason: "choose-printing",
    dimension_id: "channel-sku:printing",
    question_options: '["printing:holofoil"]',
  }),
  sku(79, { reason: "confirm-raw-listings", dimension_id: "form", question_options: '["raw"]' }),
  sku(80, { ...bare, state: "excluded", reason: "not-found-on-channel" }),
  sku(81, { state: "matched", reason: null, product_id: product(cards.whole) }),
  sku(82, { ignored: true }),
  sku(83, matching),
  sku(84, matching),
  sku(85, { ...matching, facts: {} }),
  sku(86, { ...matching, listing: resembling }),
  sku(87, { ...matching, listing: resembling, refused_product_ids: "{555}" }),
  // TCGplayer was asked about these often.
  sku(88, { ...matching, listing: resembling, attempts: 7 }),
  sku(89, { ...matching, listing: resembling, attempts: 8 }),
  sku(90, { ...matching, facts: {}, attempts: 8 }),
  sku(91, { ...matching, listing: resembling, attempts: 8, ignored: true }),
  sku(92, { ...matching, attempts: 8 }),
  // Its card has nothing to choose.
  sku(1000, { catalog_item_id: card(cards.plain) }),
  sku(77, { account_id: accounts.stranger, ...matching, facts: {} }),
  sku(77, { account_id: accounts.recovery, state: "matched", reason: null, product_id: product(cards.whole) }),
];
/** How many of the owner's there are of each kind. */
export const linked = { matched: 1, needsYou: 4, awaitingForm: 1, excluded: 7, matching: 5, answered: 0 } as const;
const productReference = (key: string, of: number, options: unknown = raw): Row => ({
  provider_key: "tcgplayer",
  external_key: key,
  catalog_item_id: card(of),
  selected_options: JSON.stringify(options),
  updated_at: ago(day),
});
const cardReference = (key: string, of: number): Row => ({
  provider_key: "tcgplayer",
  external_key: key,
  catalog_item_id: card(of),
  updated_at: ago(day),
});

const sold = (n: number, change: Row = {}): Row => ({
  event_id: id("evt", 100 + n),
  account_id: accounts.owner,
  item_id: item(items.held),
  currency_code: "USD",
  gross_cents: 5_000,
  applied_quantity: 1,
  refused_quantity: 0,
  sold_at: ago((20 - n) * day),
  recorded_at: ago(day),
  ...change,
});
const sales: readonly Row[] = [
  sold(1, { gross_cents: 10_000, fee_cents: 1_000 }),
  sold(2),
  sold(3, { fee_cents: 100, refused_quantity: 1 }),
  sold(4, { currency_code: null, gross_cents: null }),
  sold(5, { sold_at: null }),
  sold(6, { currency_code: "EUR" }),
  // More than a number holds, and a fee above the price.
  sold(7, { currency_code: "JPY", gross_cents: "123456789012345678901234567890" }),
  sold(8, { currency_code: "JPY", gross_cents: 1, fee_cents: 2 }),
];
const receipt = (name: string, change: Row = {}): Row => ({
  entry_id: name,
  receipt_id: name,
  item_id: item(items.held),
  quantity: 1,
  cost_status: "actual",
  currency_code: "USD",
  total_cents: 12_000,
  occurred_at: ago(15 * day),
  occurrence_source: "seller-supplied",
  recorded_at: ago(14 * day),
  ...change,
});
const receipts: readonly Row[] = [
  receipt("b-first"),
  receipt("c-correction", {
    receipt_id: "b-first",
    corrects_entry_id: "b-first",
    total_cents: 11_000,
    recorded_at: ago(day),
  }),
  receipt("a-second", { occurred_at: ago(12 * day), item_id: item(items.alike), occurrence_source: "import-supplied" }),
  receipt("d-estimate", { cost_status: "estimated" }),
  receipt("e-undated", { occurred_at: null, occurrence_source: null }),
  receipt("f-unknown", { cost_status: "unknown", currency_code: null, total_cents: null }),
  receipt("g-euro", { currency_code: "EUR", occurred_at: ago(hour) }),
  receipt("h-yen", { currency_code: "JPY", total_cents: "23456789012345678901234567890", occurred_at: ago(2 * day) }),
];
const listed = (n: number, listing: number, state: string, days: number): Row => ({
  event_id: id("evt", 200 + n),
  listing_id: id("lst", listing),
  stream_version: n,
  state,
  at: ago(days * day),
});

/**
 * Purchases of cards that were corrected, and so became other items. Each is in a currency of its own and
 * paid by one sale in it, so what is told of that currency is what the purchase cost.
 */
type CorrectedEntry = Readonly<{
  name: string;
  /** The receipt and the entry it goes on from; none for the purchase. */
  from?: readonly [receipt: string, entry: string];
  /** Which of the items the card has been. */
  item: number;
  quantity?: number;
  cents: number | null;
  change?: Row;
}>;
const bought = (cents: number, quantity = 1): CorrectedEntry => ({ name: "r1", item: 1, quantity, cents });
const became = (name: string, entry: string, itemNo: number, cents: number, of = "r1"): CorrectedEntry => ({
  name,
  from: [of, entry],
  item: itemNo,
  cents,
});
const costs = (name: string, entry: string, itemNo: number, cents: number | null, of: string): CorrectedEntry => ({
  name,
  from: [of, entry],
  item: itemNo,
  cents,
});
const twice = [
  bought(1_000, 2),
  became("r2", "r1", 2, 500),
  costs("c2", "r2", 2, 600, "r2"),
  became("r3", "c2", 3, 600, "r2"),
];
const lastCost = (cents: number | null, change: Row = {}): CorrectedEntry => ({
  ...costs("c3", "r3", 3, cents, "r3"),
  change,
});
export const correctedCards: Readonly<
  Record<string, Readonly<{ entries: readonly CorrectedEntry[]; cost: number | null; isListed?: boolean }>>
> = {
  AUD: { entries: [bought(1_000), became("r2", "r1", 2, 1_000), costs("c2", "r2", 2, 1_500, "r2")], cost: 1_500 },
  // Only the new item was ever on sale.
  BRL: { entries: [bought(1_000), became("r2", "r1", 2, 1_000)], cost: 1_000, isListed: true },
  // One of two cards was corrected twice, and its cost changed after each.
  CAD: { entries: [...twice, lastCost(700)], cost: 1_200 },
  CHF: { entries: [...twice, lastCost(700, { cost_status: "estimated" })], cost: null },
  CNY: { entries: [...twice, lastCost(null, { cost_status: "unknown" })], cost: null },
  CZK: { entries: [...twice, lastCost(700, { currency_code: "XTS" })], cost: null },
  // The cost of the earlier item changes after its card left it.
  DKK: {
    entries: [
      bought(1_000),
      became("r2", "r1", 2, 1_000),
      costs("c1", "r1", 1, 1_200, "r1"),
      costs("c2", "r2", 2, 1_500, "r2"),
    ],
    cost: 1_500,
  },
  GBP: {
    entries: [
      bought(2_000, 2),
      became("r2", "r1", 2, 1_000),
      { ...costs("c1", "r1", 1, 1_200, "r1"), quantity: 2 },
      costs("c2", "r2", 2, 1_500, "r2"),
    ],
    cost: 1_700,
  },
  // Every card left, and what they cost now is all there is to know.
  HKD: {
    entries: [
      { ...bought(1_000, 2), change: { cost_status: "estimated" } },
      became("r2", "r1", 2, 450),
      became("r3", "r1", 3, 650),
    ],
    cost: 1_100,
  },
  // The cards that left were worth more than the receipt.
  INR: { entries: [bought(1_000, 3), became("r2", "r1", 2, 700), became("r3", "r1", 3, 400)], cost: 1_100 },
  // An entry of another receipt is not one of these.
  KRW: { entries: [bought(1_000), became("r2", "r1", 2, 1), costs("x", "r2", 2, 9, "other")], cost: 1 },
  // What the card that stayed cost is only an estimate.
  MXN: {
    entries: [{ ...bought(2_000, 2), change: { cost_status: "estimated" } }, became("r2", "r1", 2, 1_000)],
    cost: null,
  },
};
const correctedRows = Object.entries(correctedCards).map(([currency, { entries, isListed }], at) => {
  const itemOf = (n: number) => item(900 + at * 10 + n);
  const nameOf = (name: string) => `${currency}-${name}`;
  return {
    items: [1, 2, 3].map((n) => ({ item_id: itemOf(n), account_id: accounts.recovery })),
    sale: sold(50 + at, {
      account_id: accounts.recovery,
      item_id: itemOf(1),
      currency_code: currency,
      gross_cents: 100_000,
      sold_at: ago(19 * day),
    }),
    receipts: entries.map((entry, n) =>
      receipt(nameOf(entry.name), {
        receipt_id: nameOf(entry.from?.[0] ?? entry.name),
        corrects_entry_id: entry.from ? nameOf(entry.from[1]) : null,
        item_id: itemOf(entry.item),
        quantity: entry.quantity ?? 1,
        currency_code: currency,
        total_cents: entry.cents,
        ...(entry.from ? { occurred_at: null, occurrence_source: null } : {}),
        recorded_at: ago((14 - n) * day),
        ...entry.change,
      }),
    ),
    listing: { listing_id: id("lst", 50 + at), item_id: itemOf(2), account_id: accounts.recovery },
    states: isListed ? [listed(50 + at, 50 + at, "active", 4)] : [],
  };
});

async function seedTables(db: PgTransactionalPool) {
  const tables: readonly (readonly [string, readonly Row[]])[] = [
    ["inventory_catalog_items", cardRows],
    [
      "inventory_catalog_dimension_options",
      (
        [
          ["raw", "form", "Raw"],
          ["nm", "condition", "Near Mint"],
          ["lp", "condition", ""],
        ] as const
      ).map(([option_id, dimension_id, label]) => ({ option_id, dimension_id, label })),
    ],
    [
      "inventory_catalog_external_product_references",
      [
        productReference("sku:84", cards.accented, []),
        productReference("sku:501", cards.whole),
        productReference("sku:502", cards.whole),
        productReference("sku:503", cards.plain, []),
      ],
    ],
    [
      "inventory_catalog_external_catalog_item_references",
      [cardReference("product:555", cards.whole), cardReference("product:556", cards.accented)],
    ],
    ["inventory_storage_locations", locationRows],
    ["inventory_items", itemRows],
    ["inventory_holds", holdRows],
    ["inventory_item_ledger", entryRows],
    ["inventory_channel_stock_allocations", allocationRows],
    ["inventory_restock_decisions", decisionRows],
    ["inventory_recovered_items", recoveredRows],
    ["inventory_recovered_item_audit", auditRows],
    ["inventory_recovered_item_values", valueRows],
    ["inventory_mutation_attempts", attemptRows],
    ["inventory_channel_sku_links", skuRows],
    [
      "inventory_channel_sku_form_assertions",
      [
        {
          account_id: accounts.owner,
          provider_key: "tcgplayer",
          assertion: "some-graded",
          asserted_at: ago(day),
          asserted_by: id("usr", 1),
          revision: 7,
          updated_at: ago(day),
        },
        { account_id: accounts.stranger, provider_key: "tcgplayer", updated_at: ago(day) },
      ],
    ],
    [
      "inventory_turnaround_items",
      [
        { item_id: item(items.held), account_id: accounts.owner },
        { item_id: item(items.alike), account_id: accounts.owner },
        { item_id: item(items.ofStranger), account_id: accounts.stranger },
        ...correctedRows.flatMap((of) => of.items),
      ],
    ],
    ["inventory_turnaround_sales", [...sales, ...correctedRows.map((of) => of.sale)]],
    ["inventory_turnaround_receipt_entries", [...receipts, ...correctedRows.flatMap((of) => of.receipts)]],
    [
      "inventory_turnaround_listings",
      [
        { listing_id: id("lst", 1), item_id: item(items.held), account_id: accounts.owner },
        { listing_id: id("lst", 2), item_id: item(items.held), account_id: accounts.owner },
        // Another's listing of an item that is not theirs.
        { listing_id: id("lst", 3), item_id: item(items.alike), account_id: accounts.stranger },
        ...correctedRows.map((of) => of.listing),
      ],
    ],
    [
      "inventory_turnaround_listing_states",
      [
        listed(1, 1, "active", 18),
        listed(2, 1, "inactive", 16),
        listed(3, 2, "active", 13),
        listed(4, 3, "active", 11),
        ...correctedRows.flatMap((of) => of.states),
      ],
    ],
    ...fileTables,
  ];
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
}

export async function seedInventory(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await seedTables(api.pools.inventory);
    // Before a host starts, which would make up one of its own.
    await initializeConfigurationConsumer(api.pools.inventory, { ...consumer, storeId: "inventory" });
    await initializeConfigurationConsumer(api.pools.marketplace, consumer);
    for (const source of Object.keys(noted) as (keyof typeof noted)[])
      await noteEvents(api.pools[source], source, noted[source]);
    // After those a read is made to wait for.
    await seedReceipts(api.pools.inventory, items);
    return { callers, secrets: [...tokens, ownWords, odd] };
  } finally {
    await api.close();
  }
}

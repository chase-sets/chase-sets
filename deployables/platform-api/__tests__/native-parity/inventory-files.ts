import { createHash } from "node:crypto";
import { accounts, id } from "./callers";
import { card, cards, item, ownWords, product, raw, words, type Row } from "./inventory-words";
import { ago, day, hour } from "./times";

export const batchId = (n: number) => id("imb", n);
/** Files a seller imported, by how far each got. */
export const batches = {
  partial: 1,
  fromList: 2,
  expired: 3,
  committed: 4,
  failed: 5,
  validating: 6,
  committing: 7,
  ambiguous: 8,
  uploaded: 9,
  replacedShadow: 10,
  shadow: 11,
  ofStranger: 12,
} as const;
const batch = (n: number, change: Row = {}): Row => ({
  batch_id: batchId(n),
  account_id: accounts.owner,
  status: "validated",
  source_key: "tcgplayer-csv",
  total_count: 3,
  accepted_count: 2,
  rejected_count: 1,
  created_at: ago((n + 1) * day),
  // The last two are of the same time.
  updated_at: ago(Math.min(n, 8) * hour),
  ...change,
});
const batchRows: readonly Row[] = [
  batch(batches.partial, {
    total_count: 9,
    accepted_count: 5,
    rejected_count: 4,
    committed_count: 1,
    quantity_mode: "set",
    default_storage_location_id: id("loc", 1),
  }),
  batch(batches.fromList, { source_key: "saved-list", accepted_count: 0, rejected_count: 1, total_count: 1 }),
  batch(batches.expired, { status: "expired" }),
  batch(batches.committed, { committed_count: 2 }),
  batch(batches.failed),
  batch(batches.validating),
  batch(batches.committing),
  batch(batches.ambiguous),
  batch(batches.uploaded, { total_count: 0, accepted_count: 0, rejected_count: 0, source_key: "native-csv" }),
  batch(batches.replacedShadow),
  batch(batches.shadow, { status: "expired" }),
  batch(batches.ofStranger, { account_id: accounts.stranger }),
];
const row = (n: number, change: Row = {}): Row => ({
  row_id: id("imr", n),
  batch_id: batchId(batches.partial),
  row_number: n,
  status: "accepted",
  raw_row: { title: words, quantity: "2" },
  row_fingerprint: `fingerprint-${n}`,
  catalog_item_id: card(cards.whole),
  product_id: product(cards.whole),
  selected_options: JSON.stringify(raw),
  storage_location_id: id("loc", 1),
  total_quantity: 2,
  created_at: ago(day),
  updated_at: ago(hour),
  ...change,
});
const held = "tcgplayer_listing_review";
const rejected = { status: "rejected", resolution_status: "unresolved", product_id: null };
const rowRows: readonly Row[] = [
  row(1, {
    raw_row: { acquisitionCostCurrencyCode: "USD", listingPriceCurrencyCode: "", b: 1.5, a: [null] },
    external_reference: { provider: "tcgplayer", key: "sku:1" },
    source_price_amount: "4.5",
    acquisition_cost_amount: "1",
    acquisition_occurred_at: "1900-01-01T00:00:00Z",
    seller_sku: words,
    listing_price_amount: "5",
    listing_quantity_cap: 1,
    row_note: ownWords,
    committed_inventory_item_id: item(1),
    committed_listing_id: id("lst", 1),
    committed_at: ago(hour),
    held_reason: held,
  }),
  row(2, {
    source_price_amount: "3",
    committed_listing_id: id("lst", 2),
    acquisition_occurred_at: "1899-12-31T23:59:59Z",
  }),
  // Without a price, and one that waits for its quantity.
  row(3),
  row(4, { raw_row: { pendingQuantityDelta: 1 }, set_quantity: 4, quantity_delta: -1, quantity_mode: "set" }),
  row(5, { total_quantity: 0, catalog_item_id: card(999) }),
  row(6, { ...rejected, held_reason: held, validation_errors: '["first", 2, "second", null]' }),
  row(7, { ...rejected, raw_row: { importSkipReason: "sold-out" }, catalog_item_id: "", held_reason: "another" }),
  row(8, {
    ...rejected,
    raw_row: "[]",
    external_reference: '"text"',
    selected_options: "{}",
    validation_errors: "{}",
    catalog_item_id: card(cards.unnamed),
  }),
  // Its card cannot be read, which leaves out only the words for what was chosen.
  row(9, { status: "rejected", resolution_status: "resolved", catalog_item_id: card(cards.misshapen) }),
  row(21, { batch_id: batchId(batches.fromList), status: "rejected", resolution_status: "resolved" }),
  row(31, { batch_id: batchId(batches.shadow), ...rejected, held_reason: held }),
  row(32, { batch_id: batchId(batches.shadow) }),
  row(41, { batch_id: batchId(batches.ofStranger), row_note: ownWords }),
];
const outbox = (n: number, state: string): Row => ({
  message_id: id("imr", n),
  tenant_id: "tnt_identity",
  account_id: accounts.owner,
  performed_by_user_id: id("usr", 1),
  import_batch_id: batchId(batches.partial),
  import_row_id: id("imr", n),
  message: {},
  state,
});
const shadow = (n: number, change: Row = {}): Row => ({
  batch_id: batchId(n),
  account_id: accounts.owner,
  provider_key: "tcgplayer",
  connection_id: "chc_1",
  snapshot_id: `snapshot-${n}`,
  export_sequence: n,
  job_id: id("imj", n),
  input_id: id("imi", n),
  captured_at: "2026-12-01T10:00:00.1234Z",
  ...change,
});

export const jobId = (n: number) => id("imj", n);
/** Work on a file, by who asked for it. */
export const jobs = {
  failed: batches.failed,
  validating: batches.validating,
  committing: batches.committing,
  ambiguous: batches.ambiguous,
  ofAnotherMember: 21,
  ofStranger: 22,
  ofAnotherTenant: 23,
  withoutContext: 24,
  withoutAudit: 25,
} as const;
export const asked = (user: number, account: string, tenantId = "tnt_identity") => ({
  tenantId,
  audit: { performedByUserId: id("usr", user), forAccountId: account },
});
const job = (n: number, kind: string, status: string, change: Row = {}): Row => ({
  job_id: jobId(n),
  job_kind: kind,
  status,
  payload: { accountId: accounts.owner, batchId: batchId(n), note: ownWords },
  progress: { total: 3, processed: 1, more: { b: 1, a: 2.5 } },
  event_context: asked(1, accounts.owner),
  created_at: ago(day),
  updated_at: ago(hour),
  ...change,
});
const jobRows: readonly Row[] = [
  job(jobs.failed, "create", "failed", { error_message: words, started_at: ago(day), completed_at: ago(hour) }),
  job(jobs.validating, "create-snapshot-v1", "queued"),
  job(jobs.committing, "commit", "running", { started_at: ago(hour) }),
  job(jobs.ambiguous, "create-connector-shadow-v1", "completed", {
    progress: { total: 4 },
    result: { batchId: batchId(batches.ambiguous), rows: [1, null] },
    completed_at: ago(hour),
  }),
  job(jobs.ofAnotherMember, "commit", "queued", { event_context: asked(7, accounts.owner) }),
  job(jobs.ofStranger, "commit", "queued", {
    payload: { accountId: accounts.stranger },
    event_context: asked(3, accounts.stranger),
  }),
  job(jobs.ofAnotherTenant, "commit", "queued", { event_context: asked(1, accounts.owner, "tnt_other") }),
  job(jobs.withoutContext, "commit", "queued", { event_context: null }),
  job(jobs.withoutAudit, "commit", "queued", { event_context: { tenantId: "tnt_identity" } }),
];

export const runId = (n: number) => `7a2f1f1b-2c3d-4e4f-9a01-${String(n).padStart(12, "0")}`;
/** Records of a seller's own stock, by what is special about each. The first is the last one seen. */
export const runs = { whole: 1, inParts: 2, ofFile: 3, withoutStock: 4, short: 5, agreeing: 6, ofStranger: 7 } as const;
type Fact = Readonly<{ kind: string; id: string }> & Row;
const stock = (name: string, sku: string, location: string, quantity: number, change: Row = {}): Fact => ({
  kind: "stock",
  id: name,
  revision: 1,
  sku,
  location,
  game: "Magic",
  form: "Raw",
  language: "English",
  currency: "USD",
  quantity,
  price: "2.50",
  cost: null,
  occurredAt: null,
  ...change,
});
const other = (kind: string, name: string, quantity: number, cost: Row | null): Fact => ({
  ...stock(name, "CARD-1", "Main", quantity),
  kind,
  price: null,
  cost,
  occurredAt: "2026-09-01T00:00:00Z",
});
const fromFile = (sku: string, quantity: number, change: Row = {}, pending = 0): Fact =>
  stock(sku, sku, "", quantity, {
    form: "Near Mint",
    language: "",
    sourceCard: { title: words, printing: "", condition: "Near Mint", pending },
    ...change,
  });
/** What is recorded at places that have nothing. A page of it, and of its places, is not all. */
export const elsewhere = 30;
const factsOf: Readonly<Record<number, readonly Fact[]>> = {
  [runs.whole]: [
    // Seven are free.
    stock("a-agrees", " card-1 ", "Main", 7),
    stock("b-differs", "Card-1-TÓO", "Ángel", 1, { price: null }),
    stock("c-twice", "card-2", "Main", 1),
    stock("d-twice", "CARD-2", "Main", 0),
    stock("e-nothing", "card-3", "Main", 0),
    // Two cards answer to it.
    stock("f-unclear", "card-4", "Main", 2),
    ...Array.from({ length: elsewhere }, (_, n) =>
      stock(`g-${String(n).padStart(2, "0")}`, "card-9", `Shelf ${n}`, n % 7),
    ),
    other("receipt", "r-1", 1, { kind: "unknown" }),
    other("receipt", "r-2", 2, { kind: "actual", totalAmount: "1.00", currencyCode: "USD" }),
    other("order", "o-1", 1, null),
    other("pending", "p-1", 2_147_483_647, { kind: "unknown" }),
    other("pending", "p-2", 3, { kind: "estimated", totalAmount: "1.00", currencyCode: "USD" }),
  ],
  [runs.inParts]: [stock("a", "card-1", "Main", 7)],
  [runs.ofFile]: [
    fromFile("501", 6),
    fromFile("503", 3, {}, 1),
    fromFile("777", 0),
    fromFile("778", 2, { price: null }),
  ],
  [runs.withoutStock]: [other("order", "o-1", 1, null)],
  [runs.short]: [stock("a", "card-1", "Main", 7)],
  // No item is of this product.
  [runs.agreeing]: [fromFile("503", 0)],
  [runs.ofStranger]: [stock("a", "card-1", "Main", 1)],
};
const ownerOf = (n: number) => (n === runs.ofStranger ? accounts.stranger : accounts.owner);
/** A file is named by what it holds. */
const sourceOf = (n: number) => (n === runs.ofFile || n === runs.agreeing ? `tcgplayer/${n}` : `ledger-${n}`);
const runRows = Object.entries(factsOf).map(([text, facts]): Row => {
  const n = Number(text);
  const staged = facts.length;
  return {
    account_id: ownerOf(n),
    run_id: runId(n),
    source: sourceOf(n),
    as_of: ago(n * day),
    parts: n === runs.inParts ? 3 : 1,
    received: 1,
    expected: n === runs.inParts ? 9 : n === runs.short ? staged + 1 : staged,
    staged: n === runs.short ? staged + 1 : staged,
    touched_at: ago(n * hour),
  };
});
const digest = createHash("sha256").update("record").digest("hex");
const each = <Made>(make: (n: number, fact: Fact) => Made) =>
  Object.entries(factsOf).flatMap(([n, facts]) => facts.map((fact) => make(Number(n), fact)));
const record = (n: number, fact: Fact): Row => ({
  account_id: ownerOf(n),
  source: sourceOf(n),
  kind: fact.kind,
  record_id: fact.id,
  revision: 1,
});
const mapping = (
  n: number,
  sellerSku: string,
  of: number,
  options: unknown,
  account: string = accounts.owner,
): Row => ({
  mapping_id: id("ism", n),
  account_id: account,
  seller_sku: sellerSku,
  normalized_seller_sku: sellerSku.trim().toLowerCase(),
  catalog_item_id: card(of),
  selected_options: JSON.stringify(options),
  created_at: ago(day),
  updated_at: ago(day),
});

/** What the files a seller imported, and the records of their own, are stored as. */
export const fileTables: readonly (readonly [string, readonly Row[]])[] = [
  ["inventory_import_batches", batchRows],
  ["inventory_import_batch_rows", rowRows],
  ["inventory_import_draft_listing_outbox", [outbox(1, "accepted"), outbox(2, "failed")]],
  [
    "inventory_import_connector_shadows",
    [shadow(batches.replacedShadow, { superseded_at: ago(hour) }), shadow(batches.shadow)],
  ],
  ["inventory_import_batch_jobs", jobRows],
  [
    "inventory_import_account_sku_mappings",
    [
      mapping(1, "Card-1", cards.whole, raw),
      mapping(2, "card-1-tóo", cards.whole, [...raw].reverse()),
      mapping(3, "CARD-2", cards.accented, []),
      mapping(4, "card-4", cards.plain, []),
      mapping(5, "Card-4", cards.accented, []),
      mapping(6, "card-1", cards.whole, raw, accounts.stranger),
      // Nobody has one of these.
      mapping(7, "card-5", cards.plain, [{ dimensionId: "form", optionId: "none" }]),
    ],
  ],
  ["inventory_switch_runs", runRows],
  ["inventory_switch_parts", runRows.map(({ account_id, run_id }): Row => ({ account_id, run_id, part: 1, digest }))],
  ["inventory_switch_revisions", each((n, fact): Row => ({ ...record(n, fact), digest, facts: fact }))],
  ["inventory_switch_members", each((n, fact): Row => ({ ...record(n, fact), run_id: runId(n), part: 1 }))],
  [
    "inventory_switch_cutover_baselines",
    [
      {
        account_id: accounts.owner,
        baseline_id: runId(90),
        run_id: runId(runs.whole),
        source: sourceOf(runs.whole),
        digest,
        status: "awaiting-shadow",
        old_writer_stopped_at: ago(day),
        drift: JSON.stringify([{ sku: "1", b: 1, a: 2.5 }]),
      },
      {
        account_id: accounts.stranger,
        baseline_id: runId(91),
        run_id: runId(runs.ofStranger),
        source: sourceOf(runs.ofStranger),
        digest,
        status: "active",
        old_writer_stopped_at: ago(day),
        drift: "{}",
      },
    ],
  ],
];

import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { IsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { bootstrapPlatformControlPlane } from "@chase-sets/platform-runtime/control-plane";
import type { Fixture } from "./bench";
import { accounts, id, insert } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";
import { seedPlatformOperations } from "./platform-operations-fixtures";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** What a provider wrote of a payment, which no answer and no log may hold. */
const theirs = "what the provider wrote";
/** A time so long ago, as an event has it. */
const when = (before: number) => ago(before).replace("456Z", "Z") as IsoUtcTimestamp;

const trade = (n: number, soldAt: string | null, change: Row = {}): Row => ({
  order_id: `ord_t${n}`,
  line_id: "1",
  seller_account_id: accounts.owner,
  buyer_account_id: `acc_buyer_${n % 4}`,
  catalog_catalog_item_id: `cat_${n % 13}`,
  product_id: "near-mint",
  unit_price_amount: `${n}.37`,
  quantity: 1 + (n % 3),
  sale_channel: "listing",
  sold_at: soldAt,
  updated_at: ago(day),
  ...change,
});
const trades: readonly Row[] = [
  ...Array.from({ length: 26 }, (_, n) => trade(n, `2025-11-${String(n + 2).padStart(2, "0")}T10:00:00Z`)),
  // On both sides of the first and the last midnight.
  trade(30, "2025-11-01T00:00:00Z", { verified: true }),
  trade(31, "2025-10-31T23:59:59.999999Z"),
  trade(32, "2025-11-30T23:59:59.999999Z", { verified: true, line_id: "2", order_id: "ord_t1" }),
  trade(33, "2025-12-01T00:00:00Z"),
  trade(34, "2025-11-10T00:00:00Z", { excluded: true, exclusion_reason: "refunded" }),
  trade(35, null),
  trade(36, "2025-11-11T00:00:00Z", { seller_account_id: accounts.stranger, unit_price_amount: "9999999999.99" }),
  trade(37, ago(3 * day)),
  trade(38, ago(40 * day), { seller_account_id: accounts.stranger }),
];

const rollup = (on: string, n: number): Row => ({
  day: on,
  gmv_amount: `${n * 10}.05`,
  trade_count: n,
  unit_volume: 2 * n,
  order_count: n,
  verified_trade_count: n % 2,
  updated_at: ago(day),
});
const rollups: readonly Row[] = [
  ...Array.from({ length: 30 }, (_, n) => rollup(`2025-11-${String(n + 1).padStart(2, "0")}`, n)),
  rollup("2025-10-31", 5),
  rollup("2025-12-01", 6),
  rollup("2025-12-31", 7),
  rollup("2026-01-01", 8),
  ...[1, 2, 40, 100, 200].map((n) => rollup(ago(n * day).slice(0, 10), n)),
];

const listing = (n: number, change: Row = {}): Row => ({
  listing_id: `lst_e${n}`,
  account_id: accounts.owner,
  inventory_item_id: `inv_e${n}`,
  catalog_catalog_item_id: "cat_1",
  product_id: "near-mint",
  price_amount: "4.99",
  quantity_cap: 1,
  marketplace_sales_fee_unit_amount: 0,
  terms_agreement_id: "cta_1",
  created_at: `2025-11-${String(n + 1).padStart(2, "0")}T12:00:00Z`,
  ...change,
});
const listings: readonly Row[] = [
  ...Array.from({ length: 9 }, (_, n) => listing(n)),
  listing(11, { marketplace_sales_fee_unit_amount: "0.01" }),
  listing(12, { terms_agreement_id: null }),
  listing(13, { created_at: "2025-10-31T23:59:59.999999Z" }),
  listing(14, { created_at: "2025-11-30T23:59:59.999999Z", account_id: "acc_never_sold" }),
  listing(15, { created_at: "2025-12-01T00:00:00Z", account_id: accounts.stranger }),
  listing(16, { created_at: ago(2 * day), account_id: accounts.stranger }),
];

export const schedules = "commercial-terms.marketplace-sales-fee-schedule";
export const schedule = (documentId: string, change: Row = {}): Row => ({
  document_id: documentId,
  policy_key: schedules,
  context_name: "commercial-terms",
  schema_summary: "{ label }",
  status: "active",
  value: {
    label: `Fees of ${documentId}`,
    marketplaceSalesFeePercentageBps: 650,
    marketplaceSalesFeeFixedAmount: "0.30",
  },
  effective_from: ago(10 * day),
  effective_until: null,
  created_at: ago(20 * day),
  updated_at: ago(5 * day),
  ...change,
});

const fact = (n: number, recordedAt: string, change: Row = {}): Row => ({
  fact_id: `fact_${n}`,
  fact_kind: "contribution",
  order_id: `ord_f${n}`,
  payment_id: `pay_f${n}`,
  payment_stream_version: 1,
  protection_amount: "1.25",
  allowance_amount: "1.00",
  overage_amount: "0.25",
  recorded_at: recordedAt,
  ...change,
});

const order = (n: number, change: Row = {}): Row => ({
  order_id: `ord_L${n}`,
  source_type: "checkout",
  buyer_account_id: accounts.owner,
  seller_account_id: accounts.stranger,
  shipping_option: "standard",
  item_subtotal_amount: 1,
  shipping_base_amount: 0,
  shipping_discount_amount: 0,
  shipping_charge_amount: 0,
  total_amount: 1,
  marketplace_sales_fee_amount: 0,
  seller_net_amount: 1,
  terms_resolved_at: ago(day),
  status: "pending-payment",
  display_reference: `ORD-L${n}`,
  payment_deadline_at: ago(hour),
  ...change,
});
/** An order that nobody paid for in time. */
export const late = (n: number) => order(n, { payment_deadline_at: ago(2 * hour + n * minute) });
export const orders: readonly Row[] = [
  order(1),
  order(2, { payment_deadline_at: ago(3 * day), display_reference: "" }),
  // Not late for long enough, and what a payment's own deadline makes late, not late, or later.
  order(3, { payment_deadline_at: ago(5 * minute) }),
  order(4, { payment_deadline_at: ago(-day) }),
  order(5, { payment_deadline_at: ago(3 * day) }),
  order(6, { payment_deadline_at: null }),
  order(7, { payment_deadline_at: null }),
  order(8, { status: "paid" }),
  order(9, { status: "cancelled", display_reference: "ORD-A1_B2" }),
  // Of one time, and told apart by their ids alone.
  ...["b", "B", "a"].map((one, n) => order(20 + n, { order_id: `ord_${one}`, payment_deadline_at: ago(4 * hour) })),
];
/** A paid order that nobody sent, and a dispute of its payment. */
export const unsent = (n: number, change: Row = {}) => order(n, { status: "ready-for-fulfillment", ...change });
export const dispute = (n: number, state: string, before: number | null, change: Row = {}): Row => ({
  order_id: `ord_L${n}`,
  provider_dispute_id: `dp_${n}`,
  payment_id: `pay_L${n}`,
  state,
  opened_at: ago(5 * day),
  reported_at: ago(3 * hour),
  ended_at: before === null ? null : ago(before),
  ...change,
});
const disputedOrders: readonly Row[] = [
  unsent(30),
  unsent(31, { display_reference: "" }),
  // Lost a moment ago, disputed again, sent, won, and cancelled since.
  ...[32, 33, 34, 35].map((n) => unsent(n)),
  order(36, { status: "cancelled" }),
  // Lost without a time, and lost twice.
  ...[37, 38].map((n) => unsent(n)),
  ...["d", "D"].map((one) => unsent(39, { order_id: `ord_${one}`, display_reference: `ORD-L39${one}` })),
];
const disputes: readonly Row[] = [
  dispute(30, "lost", 2 * day),
  dispute(31, "lost", 2 * hour),
  dispute(32, "lost", 30 * minute),
  dispute(33, "lost", 2 * day),
  dispute(33, "open", null, { provider_dispute_id: "dp_again" }),
  dispute(34, "lost", 2 * day),
  dispute(35, "won", 2 * day),
  dispute(35, "inquiry", null, { provider_dispute_id: "dp_asked" }),
  dispute(36, "lost", 2 * day),
  dispute(37, "lost", null),
  dispute(38, "lost", 30 * minute),
  dispute(38, "lost", 25 * hour, { provider_dispute_id: "dp_before" }),
  ...["d", "D"].map((one) => dispute(39, "lost", 4 * hour, { order_id: `ord_${one}` })),
];
const parcel = (n: number, status: string): Row => ({
  order_id: `ord_L${n}`,
  shipment_id: `shp_L${n}`,
  shipment_status: status,
  package_status: "packed",
  created_at: ago(day),
  updated_at: ago(day),
});
const deadline = (n: number, at: string): Row => ({
  order_id: `ord_L${n}`,
  payment_deadline_at: at,
  payment_deadline_policy: "card",
  updated_at: ago(day),
});

const shipment = (shipmentId: string, reference: string): Row => ({
  shipment_id: shipmentId,
  order_id: "ord_L1",
  buyer_account_id: accounts.owner,
  seller_account_id: accounts.stranger,
  shipping_option: "standard",
  status: "in-transit",
  package_status: "packed",
  display_reference: reference,
  created_at: ago(day),
  updated_at: ago(day),
});
const payout = (payoutId: string, reference: string): Row => ({
  payout_id: payoutId,
  account_id: accounts.owner,
  amount: "10.00",
  currency_code: "USD",
  display_reference: reference,
  status: "failed",
  provider_failure_message: theirs,
  requested_at: ago(day),
  updated_at: ago(day),
});
const adjustment: Row = {
  adjustment_id: "wad_01ABC",
  status: "requested",
  target_account_id: accounts.owner,
  display_reference: "WAD-01ABC",
  direction: "credit",
  amount: "1.00",
  currency_code: "USD",
  reason_code: "goodwill",
  explanation: theirs,
  requested_by: id("usr", 9),
  requested_at: ago(day),
  updated_at: ago(day),
};

const session = (n: number, reference: string, change: Row = {}): Row => ({
  session_id: `chk_${n}`,
  buyer_account_id: accounts.owner,
  source_type: "cart",
  shipping_option: "standard",
  split_group_handoff: { supportReference: reference, groups: [{ supportReference: `${reference}GROUP` }] },
  created_at: ago(2 * day),
  updated_at: ago(day),
  ...change,
});
const sessions: readonly Row[] = [
  session(1, "CSG-WAITS"),
  session(2, "CSG-ORDERED", { order_ids: ["", "ord_L1"] }),
  session(3, "CSG-OFFERED", { submitted_offer_id: "off_1" }),
  session(4, "CSG-BLANK", { order_ids: [" ", 7], submitted_offer_id: "  " }),
  // Two of one reference, of which the later counts.
  session(5, "CSG-TWICE", { order_ids: ["ord_L1"], updated_at: ago(hour) }),
  session(6, "CSG-TWICE"),
  session(7, "CSG-LIST", { split_group_handoff: ["CSG-LIST"], order_ids: { "0": "ord_L1" } }),
];

export const ulid = "01JZ6DKP7S7Z4AZ5N5E6K7M8N9";
export const confirmations: readonly (readonly [confirmation: string, summary: unknown])[] = [
  ["nothing", {}],
  ["accepted", { acceptedOfferCount: 1, sideEffects: { sale: "handoff-recorded" } }],
  ["published", { publishedListingCount: 2, skippedLineCount: 3 }],
  ["skipped", { skippedLineCount: 3 }],
  ["lines", { lineOutcomes: [null, 7, { status: "skipped" }] }],
  ["list_in_lines", { lineOutcomes: [[]] }],
  ["no_lines", { lineOutcomes: [null, 7, "skipped"] }],
  ["fraction", { acceptedOfferCount: 1.5, publishedListingCount: "2", skippedLineCount: -1 }],
  ["sold", { sideEffects: { sale: "handoff-recorded" } }],
  ["failed", { acceptedOfferCount: 1, sideEffects: { payout: "failed" } }],
  ["odd_effect", { sideEffects: { sale: "sold", label: 7 } }],
  ["text", "a text"],
  ["a_list", [1]],
  [`chk_${ulid}`, { skippedLineCount: 1 }],
];

/** The three kinds, and what one of them holds. */
export const warned = "payments.payment-fraud-warning-received";
const opened = "payments.payment-fraud-review-opened";
const closed = "payments.payment-fraud-review-closed";
type Signal = readonly [payment: string, kind: string, before: number, change?: Row];
const signals: readonly Signal[] = [
  ["new", warned, hour, { orderIds: ["ord_L1", "ord_L2"] }],
  ["three-days", warned, 3 * day + hour],
  ["two-weeks", warned, 14 * day + hour],
  ["odd", warned, 2 * hour, { orderIds: ["ord 1/é:more"] }],
  ["no-order", warned, 3 * hour, { orderIds: [] }],
  ["open", opened, 30 * day, { providerReviewId: "prv_open" }],
  ["open-long", opened, 91 * day, { providerReviewId: "prv_long" }],
  ["reviewed", opened, 5 * day, { providerReviewId: "prv_reviewed" }],
  ["reviewed", closed, 4 * day, { providerReviewId: "prv_reviewed" }],
  ["reviewed-again", closed, 3 * day, { providerReviewId: "prv_before" }],
  ["reviewed-again", opened, 2 * day, { providerReviewId: "prv_again" }],
  // What does not hold all of a signal.
  ["blank-payment", warned, 4 * hour, { paymentId: " " }],
  ["a-number", opened, 5 * hour, { paymentId: 7 }],
  ["blank-order", closed, 6 * hour, { orderIds: ["ord_L1", ""] }],
  ["no-orders", warned, 4 * day, { orderIds: null }],
];
export async function signal(pool: PgTransactionalPool, [payment, kind, before, change]: Signal, count = 1) {
  await createPostgresEventStore({ pool }).appendToStream({
    streamId: `payments.payment-${payment}`,
    expectedVersion: "any",
    context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
    } as unknown as EventStoreContext,
    events: Array.from({ length: count }, () => ({
      eventType: kind,
      occurredAt: when(before),
      payload: {
        paymentId: `pay_${payment}`,
        orderIds: [`ord_${payment}`],
        providerChargeReference: theirs,
        ...change,
      } as never,
    })),
  });
}

const spreads = ["1.00", "2.50", "2.51", null, "-3.00"];
const pricingRows: readonly (readonly [table: string, rows: readonly Row[]])[] = [
  ["pricing_market_trades", trades],
  ["pricing_platform_daily_rollups", rollups],
  [
    "pricing_catalog_item_inputs",
    [0, 1, 2, 3, 4].map((n) => ({
      catalog_item_id: `cat_${n}`,
      title: `Card ${n} é`,
      status: "active",
      updated_at: ago(day),
    })),
  ],
  [
    "pricing_product_market_aggregates",
    [3, 4].map((volume_30d) => ({
      catalog_catalog_item_id: "cat_1",
      product_id: `of-${volume_30d}`,
      currency_code: "USD",
      volume_30d,
      updated_at: ago(day),
    })),
  ],
  [
    "pricing_market_listing_inputs",
    ["active", "active", "paused"].map((status, n) => ({
      listing_id: `lst_p${n}`,
      seller_account_id: accounts.owner,
      catalog_catalog_item_id: "cat_1",
      product_id: "near-mint",
      price_amount: "4.99",
      quantity_cap: 5 + n,
      status,
      updated_at: ago(day),
    })),
  ],
  [
    "pricing_market_state_snapshots",
    spreads.map((spread_amount, n) => ({
      catalog_catalog_item_id: "cat_1",
      product_id: `of-${n}`,
      day: "2025-11-30",
      spread_amount,
      updated_at: ago(day),
    })),
  ],
];

async function fill(db: PgQueryable, tables: readonly (readonly [table: string, rows: readonly Row[]])[]) {
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
}

export async function seedPlatformReads(urls: ContextUrls): Promise<Fixture> {
  const { callers, secrets } = await seedPlatformOperations(urls);
  const { pools, close } = composeTypeScriptApi(urls);
  try {
    const own = pools["platform-operations"]!;
    await bootstrapPlatformControlPlane(own);
    await fill(pools.pricing!, pricingRows);
    await fill(pools.marketplace!, [["marketplace_listing_pages", listings]]);
    const terms = pools["commercial-terms"]!;
    await terms.query("DELETE FROM platform_policy_documents WHERE policy_key = $1", [schedules]);
    await fill(terms, [
      [
        "platform_policy_documents",
        [
          schedule("cts_now"),
          schedule("cts_off", { status: "inactive" }),
          schedule("cts_past", { effective_until: ago(day) }),
          schedule("cts_next", { effective_from: ago(-day) }),
          schedule("cts_other", { policy_key: "commercial-terms.parity" }),
        ],
      ],
    ]);
    await fill(pools.settlement!, [
      [
        "settlement_protection_reserve_facts",
        [
          fact(1, "2025-11-01T00:00:00Z"),
          fact(2, "2025-11-30T23:59:59.999999Z"),
          fact(3, "2025-12-01T00:00:00Z"),
          fact(4, "2025-10-31T23:59:59.999999Z"),
          fact(5, "2025-11-15T00:00:00Z", {
            fact_kind: "reversal",
            order_id: "ord_f1",
            protection_amount: "4.00",
            allowance_amount: "4.00",
            overage_amount: 0,
          }),
          fact(6, "2025-11-16T00:00:00Z"),
          fact(7, ago(day)),
        ],
      ],
      ["settlement_payout_pages", [payout("pyo_01ABC", "PYO-01ABC"), payout("pyo_NAMELESS", "")]],
      ["settlement_wallet_adjustment_pages", [adjustment]],
    ]);
    await fill(pools.ordering!, [
      ["ordering_order_pages", [...orders, ...disputedOrders]],
      ["ordering_order_payment_disputes", disputes],
      ["ordering_fulfillment_cancellation_inputs", [parcel(34, "dispatched"), parcel(31, "packing")]],
      [
        "ordering_payment_deadline_inputs",
        [deadline(4, ago(2 * day)), deadline(5, ago(-day)), deadline(6, ago(6 * hour))],
      ],
    ]);
    await fill(pools.fulfillment!, [
      ["fulfillment_shipment_pages", [shipment("shp_01ABC", "SHP-01ABC"), shipment("shp_SS", "SHP-SS")]],
    ]);
    await fill(pools.checkout!, [
      ["checkout_session_pages", sessions],
      [
        "checkout_sell_list_confirmation_pages",
        confirmations.map(([confirmation, summary]) => ({
          seller_account_id: accounts.owner,
          confirmation_id: `slc_${confirmation}`,
          confirmed_at: ago(day),
          handoff_summary: JSON.stringify(summary),
        })),
      ],
    ]);
    for (const one of signals) await signal(pools.payments!, one);
    return { callers, secrets: [...secrets, theirs] };
  } finally {
    await close();
  }
}

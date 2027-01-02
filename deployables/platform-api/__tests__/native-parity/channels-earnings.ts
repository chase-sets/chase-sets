import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { connections, failsAlike, named, number, print, words, type Row } from "./channels-words";
import { sides } from "./databases";
import { expected } from "./payments-reads";
import { ago, day } from "./times";

const { selling, ebay, setup, gone, resting, quiet } = connections;
export const path = "/sale-earnings";

const item = (n: number) => id("inv", 1_000 + n);
/** What a seller has, by how much is known of what it cost. */
const items = {
  known: 1,
  estimated: 2,
  unknown: 3,
  corrected: 4,
  strangers: 5,
  foreign: 6,
  own: 7,
  emptied: 8,
  became: 9,
} as const;

/** What moved the stock of each item, in turn: how many came with which receipt, or went. */
type Move = readonly [event: number, quantity: number, receipt?: Row];
const receipt = (
  status: string,
  parts: readonly (readonly [quantity: number, unitCents: string])[],
  change: Row = {},
) => ({
  status,
  currencyCode: "USD",
  allocation: parts.map(([quantity, unitCents]) => ({ quantity, unitCents })),
  ...change,
});
const none = { status: "unknown", currencyCode: null, allocation: [] };
const moves: Readonly<Record<keyof typeof items, readonly Move[]>> = {
  known: [
    [10, 4, receipt("known", [[4, "100"]])],
    [11, -2],
    [12, 6, receipt("known", [[6, "125"]])],
    [13, -3],
    [14, -1],
    [15, -1],
  ],
  estimated: [
    [20, 3, receipt("estimated", [[3, "40"]])],
    [21, -2],
  ],
  unknown: [
    [30, 5, none],
    [31, -1],
  ],
  corrected: [
    [40, 2, none],
    [41, -1],
  ],
  strangers: [
    [50, 1, receipt("known", [[1, "9"]])],
    [51, -1],
  ],
  foreign: [
    [60, 1, receipt("known", [[1, "9"]], { currencyCode: "EUR" })],
    [61, -1],
  ],
  own: [
    [70, 5, receipt("known", [[5, "250"]])],
    [71, -2],
    [72, -1],
  ],
  // A card whose details were corrected is another item from then on.
  emptied: [
    [90, 1, receipt("known", [[1, "11"]])],
    [91, -1],
  ],
  became: [
    [92, 1, receipt("known", [[1, "700"]])],
    [93, -1],
  ],
};
const event = (n: number) => id("evt", 1_000 + n);

/** A sale of one line that took stock, `applied` of what it asked for. */
const took = (name: keyof typeof items, by: number, applied = 1) => ({
  inventoryItemId: item(items[name]),
  inventoryAdjustmentEventId: event(by),
  appliedQuantity: applied,
  requestedQuantity: 1,
});

const one = { productId: "501", skuId: "9001" };
const two = { productId: "502", skuId: "9002" };
const lines = (...all: readonly Row[]) => ({
  lines: all.map((line) => ({ quantity: 1, unitPriceAmount: "1.00", ...line })),
});
/** What orders of the seller's history say that is not what the others say. */
export const facts: Readonly<Record<number, Row>> = {
  1: lines({ ...one, quantity: 2 }),
  2: lines(one, two),
  3: lines(one, one),
  4: lines(one),
  6: { ...lines(one), fees: 150 },
  7: lines(one),
  8: lines(one),
  9: { ...lines(one), fees: 150 },
  11: lines(one),
  18: { ...lines(one), fees: 150 },
  19: { gross: 5_000 },
  21: lines({ ...one, quantity: 21 }),
  22: { status: "ready" },
  23: { gross: null },
  24: { ...lines(one), refund: 100 },
  27: { ...lines({ ...one, quantity: 20 }), gross: 4_999 },
  28: { status: "shipped", ...lines(two, { ...one, skuId: null }) },
  32: lines(one),
  33: lines(one),
};
let recorded = 0;
const line = (order: number, { productId, skuId }: typeof one, sale: Row, connection: number = selling) => {
  recorded += 1;
  return {
    connection_id: named(connection),
    sale_key_fingerprint: print(`sale ${recorded}`),
    facts_fingerprint: print("facts"),
    committed_sale: {
      saleKey: {
        providerKey: "tcgplayer",
        orderLineIdentity: JSON.stringify(["tcgplayer-order-line/v1", number(order), productId, skuId]),
      },
      ...sale,
    },
    backdated: false,
  };
};

const onEbay = (order: number, days: number, own: number, change: Row = {}) => ({
  connection_id: named(ebay),
  order_id: `12-${order}`,
  line_item_id: `line-${own}`,
  account_id: accounts.owner,
  external_listing_id: "110000000001",
  quantity: 1,
  unit_price_amount: "10.00",
  sold_at: ago(days * day),
  state: "recorded",
  ...change,
});
const totals = (gross: number, fees: number | null, refund: number | null, quantity: number | null) => ({
  order_totals: { gross, fees, refund, quantity },
});
const sale = (committed_sale: Row) => ({ committed_sale });
const listed = (order: number, change: Row = {}) => ({
  connection_id: named(ebay),
  order_reference: `12-${order}`,
  account_id: accounts.owner,
  status: "active",
  last_sequence: 1,
  provider_order_status: { value: "closed" },
  ...change,
});

/** What Channels has of the sales themselves. */
export const rows: Readonly<Record<string, readonly Row[]>> = {
  channel_order_lines: [
    line(1, one, took("known", 11)),
    line(2, one, took("known", 13)),
    line(2, two, took("estimated", 21, 2)),
    line(3, one, took("known", 14)),
    // Two connections recorded this one against different stock, and the next one against the same.
    line(4, one, took("known", 14)),
    line(4, one, took("known", 15), resting),
    line(6, one, took("known", 14)),
    line(6, one, took("known", 14), quiet),
    line(7, one, took("estimated", 21)),
    line(8, one, took("unknown", 31)),
    line(9, one, took("corrected", 41)),
    line(11, one, { appliedQuantity: 1, requestedQuantity: 1 }),
    line(18, one, took("strangers", 51)),
    line(24, one, took("foreign", 61)),
    // The sale names the item the card was, and the stock left the one it is.
    line(32, one, took("emptied", 93)),
    line(33, one, took("emptied", 51)),
  ],
  channels_ebay_order_lines: [
    onEbay(1, 1, 1, { ...totals(2_000, 260, 0, 2), ...sale(took("known", 11)) }),
    onEbay(1, 2, 2, sale(took("corrected", 41))),
    onEbay(2, 3, 1, sale(took("known", 13))),
    onEbay(3, 3, 1, { ...totals(900, 90, 0, 2), cancelled: true }),
    onEbay(3, 3, 2),
    onEbay(4, 4, 1, { ...totals(3_000, 300, null, 3), ...sale(took("known", 13)) }),
    onEbay(5, 4, 1, { ...totals(800, 0, 800, 1), ...sale(took("known", 14)) }),
    onEbay(6, 40, 1, { ...totals(800, 80, 0, 1), ...sale(took("known", 14)) }),
    onEbay(7, 5, 1, { ...totals(700, 70, 10, 1), ...sale(took("known", 14)), detail: "quantity-changed" }),
    onEbay(8, 5, 1, { ...totals(700, null, 0, 1), quantity: null, state: "refused" }),
    onEbay(9, 6, 1, { ...totals(600, 60, 0, 1), ...sale(took("known", 14)), connection_id: named(setup) }),
    onEbay(10, 100, 1, totals(500, 50, 0, 1)),
  ],
  channel_fulfillment_orders: [
    listed(1),
    listed(2),
    listed(4, { status: "cancelled" }),
    listed(5),
    listed(7),
    listed(8, { provider_order_status: { value: "open" } }),
  ],
};

const record = (connection: number, provider: "tcgplayer" | "ebay", order: string) =>
  `cfr_${print(JSON.stringify([named(connection), provider, order]))}`;
const past = (order: number, connection: number = selling) => record(connection, "tcgplayer", number(order));
const operation = (n: number, subject: string, change: Row = {}) => ({
  operation_key: `key-${n}`,
  operation_id: `operation-${n}`,
  operation_kind: "purchase-usps-label",
  subject_kind: "channel-fulfillment-record",
  subject_id: subject,
  tenant_id: "tnt_identity",
  seller_account_id: accounts.owner,
  provider_name: "parity",
  provider_mode: "production",
  idempotency_key: `key-${n}`,
  request_json: {},
  status: "effect-applied",
  created_at: ago(day),
  updated_at: ago(day),
  ...change,
});
const paid = (postageAmountCents: number) => ({ provider_result_json: { postageAmountCents } });
const voided = { status: "failed-safe", closed_reason: "label-voided" };
/** What asked for the money of a label back, by the operation that bought it. */
const back = (n: number, of: number, subject: string, status: string) =>
  operation(n, subject, {
    operation_kind: "void-label",
    key_digest: print(`channel-postage-void/v1\noperation-${of}`),
    status,
  });
const homeward = (n: number, subject: string, change: Row) =>
  operation(n, subject, { operation_kind: "purchase-return-label", ...change });
const resolved = (subject: string, change: Row = {}) => ({
  channel_fulfillment_record_id: subject,
  tenant_id: "tnt_identity",
  seller_account_id: accounts.owner,
  status: "resolved",
  reason_code: "parity",
  resolved_at: ago(day),
  ...change,
});

const order = (n: number, change: Row = {}) => ({
  order_id: id("ord", 5_000 + n),
  source_type: "checkout",
  buyer_account_id: accounts.stranger,
  seller_account_id: accounts.owner,
  shipping_option: "standard",
  item_subtotal_amount: "10.00",
  shipping_base_amount: "1.00",
  shipping_discount_amount: "0.00",
  shipping_charge_amount: "1.00",
  total_amount: "11.00",
  marketplace_sales_fee_amount: "0.90",
  protection_allowance_amount: "0.10",
  seller_net_amount: "10.00",
  seller_payout_amount: "10.00",
  terms_resolved_at: ago(9 * day),
  status: "ready-for-fulfillment",
  ready_for_fulfillment_at: ago(2 * day),
  display_reference: `CS-${n} ${words}`,
  ...change,
});
const sold = (of: number, n: number, quantity: number) => ({
  order_id: id("ord", 5_000 + of),
  line_id: `line-${n}`,
  line_index: n,
  listing_id: id("lst", n),
  inventory_item_id: item(items.own),
  catalog_catalog_item_id: id("cat", 1),
  product_id: "product",
  item_title: words,
  unit_price_amount: "5.00",
  quantity,
  line_total_amount: "10.00",
  marketplace_sales_fee_unit_amount: "0.45",
  marketplace_sales_fee_total_amount: "0.90",
  seller_net_unit_amount: "4.55",
  seller_net_total_amount: "9.10",
});
const charge = (n: number, of: number, kind: string, direction: string, amount: string) => ({
  ledger_entry_id: id("led", n),
  account_id: accounts.owner,
  kind,
  direction,
  amount,
  currency_code: "USD",
  funds_status: "available",
  order_id: id("ord", 5_000 + of),
  posted_at: ago(day),
  updated_at: ago(day),
});
const parcel = (n: number, of: number) => ({
  shipment_id: id("shp", n),
  order_id: id("ord", 5_000 + of),
  buyer_account_id: accounts.stranger,
  seller_account_id: accounts.owner,
  status: "dispatched",
  created_at: ago(day),
  updated_at: ago(day),
});
const label = (n: number, on: number, of: number, cents: number | null, change: Row = {}) => ({
  shipment_id: id("shp", on),
  label_identity: `label-${n}`,
  source_event_id: event(500 + n),
  order_id: id("ord", 5_000 + of),
  seller_account_id: accounts.owner,
  postage_amount_cents: cents,
  postage_currency: "USD",
  outcome: "debit-posted",
  debit_ledger_entry_id: id("led", 100 + n),
  policy_version: "parity",
  source_recorded_at: ago(day),
  label_attached_at: ago(day),
  last_stream_version: 1,
  updated_at: ago(day),
  ...change,
});
const returned = (n: number) => ({
  refund_ledger_entry_id: id("led", 200 + n),
  refunded_at: ago(day),
  refund_status: "refunded",
});
const held = (n: number, of: number, quantity: number, change: Row = {}) => ({
  hold_id: id("hld", 1_000 + n),
  account_id: accounts.owner,
  item_id: item(items.own),
  quantity,
  reason: "order",
  source_ref: { orderId: id("ord", 5_000 + of) },
  status: "consumed",
  consumed_at: ago(day),
  ...change,
});

/** What the other contexts have of the same sales. */
const elsewhere: Readonly<Partial<Record<PlatformApiContextName, Readonly<Record<string, readonly Row[]>>>>> = {
  fulfillment: {
    fulfillment_postage_label_operations: [
      operation(1, past(1), paid(100)),
      operation(6, past(6), paid(60)),
      operation(7, past(6, gone), paid(70)),
      operation(9, past(9), { ...paid(80), ...voided }),
      back(109, 9, past(9), "ambiguous"),
      operation(11, past(11), { ...paid(80), ...voided }),
      back(111, 11, past(11), "effect-applied"),
      operation(12, past(12), { ...paid(88), ...voided }),
      back(112, 12, past(12), "failed-safe"),
      // One package of two orders. The cent that does not divide goes to the first.
      operation(13, past(13), { ...paid(501), request_json: { orders: [past(13), past(14)] } }),
      operation(14, past(14), { request_json: { combinedInto: past(13) } }),
      operation(16, past(16), { ...paid(90), provider_mode: "test" }),
      operation(17, past(17), { status: "reserved" }),
      operation(26, past(26), { request_json: { amountCents: 65 } }),
      operation(29, past(29), { ...paid(80), ...voided }),
      // Its record is nobody's yet, so its answer is not looked at.
      back(129, 29, past(29), "effect-applied"),
      operation(32, past(32), { ...paid(70), seller_account_id: accounts.stranger }),
      operation(33, past(33), { ...paid(70), tenant_id: "tnt_other" }),
      operation(209, record(ebay, "ebay", "12-9"), paid(300)),
      // What brought an order back is added to what it was sent with, and says nothing without that.
      homeward(307, past(7), paid(40)),
      homeward(326, past(26), { request_json: { amountCents: 35 } }),
      homeward(314, past(14), { ...paid(40), provider_mode: "test" }),
      homeward(312, past(12), paid(40)),
      back(412, 312, past(12), "effect-applied"),
      homeward(313, past(12), paid(12)),
      back(413, 313, past(12), "failed-safe"),
      operation(19, past(19), paid(50)),
      homeward(319, past(19), paid(40)),
      back(419, 319, past(19), "ambiguous"),
      operation(21, past(21), paid(50)),
      homeward(321, past(21), { status: "invoking" }),
    ],
    fulfillment_channel_fulfillment_record_tenant_resolutions: [
      ...[9, 11, 12, 19].map((n) => resolved(past(n))),
      resolved(past(29), { status: "quarantined" }),
    ],
  },
  ordering: {
    ordering_order_pages: [
      order(1),
      order(2, { display_reference: "", seller_payout_amount: "33.33" }),
      order(3, { ready_for_fulfillment_at: ago(40 * day) }),
      order(4, { status: "cancelled" }),
      order(5, { seller_account_id: accounts.stranger }),
      order(6, { ready_for_fulfillment_at: ago(6 * day) }),
      order(7, { status: "pending-payment", ready_for_fulfillment_at: null }),
    ],
    ordering_order_line_pages: [sold(1, 1, 1), sold(1, 2, 1), sold(2, 1, 3), sold(5, 1, 1), sold(6, 1, 1)],
  },
  settlement: {
    settlement_wallet_pages: [
      {
        account_id: accounts.owner,
        currency_code: "USD",
        pending_balance_amount: "0.00",
        available_balance_amount: "0.00",
        total_credited_amount: "0.00",
        total_debited_amount: "0.00",
      },
    ],
    settlement_ledger_entry_pages: [
      charge(1, 1, "refund", "debit", "2.50"),
      charge(2, 1, "adjustment", "credit", "0.50"),
      charge(3, 1, "sale", "credit", "10.00"),
      charge(4, 2, "adjustment", "credit", "0.05"),
    ],
    settlement_order_fulfillment_sources: [parcel(1, 1), parcel(2, 2), parcel(3, 2), parcel(4, 6)],
    settlement_marketplace_label_postage: [
      label(1, 1, 1, 80),
      label(2, 2, 2, 70),
      label(3, 3, 2, null, { outcome: "skipped-null-amount", debit_ledger_entry_id: null }),
      label(4, 4, 6, 70, returned(4)),
      label(5, 4, 6, 90),
    ],
  },
  inventory: {
    inventory_storage_locations: [
      { storage_location_id: id("loc", 1_000), account_id: accounts.owner, name: "Box", ship_from_code: "10001" },
    ],
    inventory_items: Object.entries(items).map(([name, n]) => ({
      item_id: item(n),
      account_id: name === "strangers" ? accounts.stranger : accounts.owner,
      catalog_catalog_item_id: id("cat", 1),
      product_id: "product",
      storage_location_id: id("loc", 1_000),
      total_quantity: 1,
    })),
    inventory_holds: [held(1, 1, 2), held(2, 2, 1), held(3, 6, 1, { status: "active", consumed_at: null })],
  },
};

type Stored = Readonly<{ event_id: string; event_type: string; payload: Row; metadata?: Row }>;
/** Events with ids of their own, which other rows name. */
async function store(db: PgTransactionalPool, stream: string, events: readonly Stored[]) {
  await insert(db, "event_store_streams", {
    stream_id: stream,
    current_version: events.length,
    updated_at: ago(day),
  });
  for (const [index, { metadata = {}, ...own }] of events.entries())
    await insert(db, "event_store_events", {
      ...own,
      stream_id: stream,
      stream_version: index + 1,
      tenant_id: "tnt_identity",
      stream_context_name: "inventory",
      stream_category: stream.slice(0, stream.indexOf("-")),
      metadata,
      occurred_at: ago(day),
      recorded_at: ago(day),
      performed_by_user_id: id("usr", 1),
      for_account_id: accounts.owner,
    });
}

/** Everything outside Channels that a sale's earnings are made of. */
export async function seedElsewhere(
  pools: Readonly<Record<"fulfillment" | "inventory" | "ordering" | "settlement", PgTransactionalPool>>,
) {
  for (const [name, n] of Object.entries(items) as [keyof typeof items, number][]) {
    const itemId = item(n);
    const accountId = name === "strangers" ? accounts.stranger : accounts.owner;
    const events = moves[name].map(([by, quantity, received], index) => ({
      event_id: event(by),
      event_type: `inventory.item.${index === 0 ? "created" : "adjusted"}`,
      payload: {
        itemId,
        ...(index === 0 ? { accountId, totalQuantity: quantity } : { quantityDelta: quantity }),
        ...(received ? { receipt: received } : {}),
      },
    }));
    await store(pools.inventory, `inventory.item-${itemId}`, events);
  }
  // The seller said twice what it had cost, and the last one stands.
  const said = (n: number, cents: string) => ({
    event_id: event(n),
    event_type: "inventory.receipt.cost-corrected",
    payload: { itemId: item(items.corrected), receiptId: event(40), receipt: receipt("known", [[2, cents]]) },
  });
  await store(pools.inventory, `inventory.receipt-cost-${item(items.corrected)}`, [said(42, "1"), said(43, "333")]);
  for (const [n, version] of [
    [1, 2],
    [2, 3],
  ] as const)
    await store(pools.inventory, `inventory.hold-${id("hld", 1_000 + n)}`, [
      {
        event_id: event(80 + n),
        event_type: "inventory.hold.consumed",
        payload: {},
        metadata: {
          inventoryConsumptionPair: {
            pairId: `pair-${n}`,
            pairedStreamId: `inventory.item-${item(items.own)}`,
            pairedStreamVersion: String(version),
          },
        },
      },
    ]);
  for (const [context, tables] of Object.entries(elsewhere) as [keyof typeof pools, typeof rows][])
    for (const [table, all] of Object.entries(tables)) for (const row of all) await insert(pools[context], table, row);
}

type Item = Readonly<{
  orderNumber: string;
  postage: string | null;
  stamped: boolean;
  cost: string | null;
  earned: string | null;
  uncostedItemId: string | null;
}>;
type Told = Readonly<{
  orderCount: number;
  stampCount: number;
  stampCost: string | null;
  items: readonly Item[];
  next: number | null;
}>;

/** What is to be known of each sale that is there for a reason: its postage, its cost, and what lacks one. */
const known: Readonly<
  Record<string, readonly [postage: string | null, cost: string | null, uncosted?: keyof typeof items]>
> = {
  [number(1)]: ["1.00", "2.00"],
  [number(2)]: ["stamp", null],
  [number(3)]: ["stamp", null],
  [number(4)]: ["stamp", null],
  [number(6)]: ["1.30", "1.25"],
  [number(7)]: ["stamp", "0.80"],
  [number(8)]: ["stamp", null, "unknown"],
  [number(9)]: [null, "3.33"],
  [number(11)]: ["stamp", null],
  [number(12)]: ["1.00", null],
  [number(13)]: ["2.51", null],
  [number(14)]: ["2.50", null],
  [number(16)]: [null, null],
  [number(17)]: [null, null],
  [number(18)]: ["stamp", null],
  [number(19)]: [null, null],
  [number(21)]: [null, null],
  [number(22)]: [null, null],
  [number(23)]: [null, null],
  [number(24)]: ["stamp", null, "foreign"],
  [number(26)]: ["1.00", null],
  [number(27)]: ["stamp", null],
  [number(28)]: ["stamp", null],
  [number(29)]: [null, null],
  [number(32)]: ["stamp", "7.00"],
  [number(33)]: ["stamp", null],
  "12-1": ["stamp", "5.33"],
  "12-2": [null, null],
  "12-4": [null, null],
  "12-5": [null, "1.25"],
  "12-7": ["stamp", null],
  "12-8": [null, null],
  "12-9": ["3.00", "1.25"],
  [`CS-1 ${words}`]: ["0.80", "5.00"],
  [id("ord", 5_002)]: [null, null],
  [`CS-6 ${words}`]: ["0.90", null],
};

/** Every page of a period. */
async function pages({ compare, at }: Bench, days: number) {
  const all: Item[] = [];
  for (let next: number | null = 0; next !== null && all.length < 200; ) {
    const asked = `${path}?days=${days}&offset=${next}`;
    const { native } = await compare.same(asked, 200, at(asked, "owner"));
    const told = native.json<Told>();
    all.push(...told.items);
    next = told.next;
  }
  return all;
}

export async function earned(bench: Bench) {
  const { compare, at, databases } = bench;
  const same = (status: number, query: string, caller: "owner" | "stranger" | "recovery" = "owner") =>
    compare.same(`${path}${query} by ${caller}`, status, at(path + query, caller));
  const failed = (name: string) => failsAlike(bench, name, at(path, "owner"), "no-store");
  const counted = async (query: string, right: readonly [orders: number, stamps: number, stamp: string | null]) => {
    const { native } = await same(200, query);
    const told = () => {
      const { orderCount, stampCount, stampCost } = native.json<Told>();
      return [orderCount, stampCount, stampCost];
    };
    expected(bench, `sales of ${query}`, native, told, right);
  };
  const judged = async (stamp: string | null) => {
    const all = await pages(bench, 30);
    for (const [order, [postage, cost, uncosted]] of Object.entries(known)) {
      const found = all.find(({ orderNumber }) => orderNumber === order);
      const is = JSON.stringify(found && [found.postage, found.stamped, found.cost, found.uncostedItemId]);
      const isStamped = postage === "stamp" && stamp !== null;
      const right = [postage === "stamp" ? stamp : postage, isStamped, cost, uncosted ? item(items[uncosted]) : null];
      compare.note(
        `the sale ${order}`,
        is === JSON.stringify(right) ? null : `has ${is}, not ${JSON.stringify(right)}`,
      );
    }
  };

  await counted("", [46, 24, null]);
  await counted("?days=7", [21, 8, null]);
  await counted("?days=90", [48, 24, null]);
  await judged(null);
  await pages(bench, 7);
  await pages(bench, 90);
  for (const caller of ["stranger", "recovery"] as const) await same(200, "?days=90", caller);
  for (const right of [
    "?days=3e1",
    "?days=%2030%20",
    "?days=30.0&offset=2e1",
    "?days=7&days=8",
    "?offset=",
    "?offset=-0",
    "?offset=5",
    "?offset=45",
    "?offset=46",
    "?offset=10000",
    "?anything=1",
  ])
    await same(200, right);
  for (const wrong of [
    "?days=",
    "?days=8",
    "?days=ten",
    "?days=-7",
    "?offset=-1",
    "?offset=1.5",
    "?offset=ten",
    "?offset=10001",
    "?offset=Infinity",
  ])
    await same(400, wrong);

  const stream = `channels.stamp-cost-${accounts.owner}`;
  let version = 0;
  const say = async (cents: unknown, change: Row = {}) => {
    version += 1;
    for (const side of sides) {
      const db = databases.on(side, "channels");
      await db.query(
        `INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, $2, now())
          ON CONFLICT (stream_id) DO UPDATE SET current_version = EXCLUDED.current_version`,
        [stream, version],
      );
      await insert(db, "event_store_events", {
        event_id: event(900 + version),
        stream_id: stream,
        stream_version: version,
        tenant_id: "tnt_identity",
        stream_context_name: "channels",
        stream_category: "channels.stamp-cost",
        event_type: "channels.stamp-cost.set",
        payload: { cents },
        metadata: {},
        occurred_at: ago(0),
        recorded_at: ago(0),
        performed_by_user_id: id("usr", 1),
        for_account_id: accounts.owner,
        ...change,
      });
    }
  };
  await say(78);
  await counted("", [46, 24, "0.78"]);
  await judged("0.78");
  await pages(bench, 7);
  await say(null);
  await counted("", [46, 24, null]);
  // What no command writes is not taken for a cost.
  for (const [cents, change] of [
    ["78", {}],
    [0, {}],
    [7.5, {}],
    [78, { for_account_id: accounts.stranger }],
    [78, { event_type: "channels.stamp-cost.told" }],
  ] as const) {
    await say(cents, change);
    await failed(`a stamp that costs ${JSON.stringify([cents, change])}`);
  }
  await say(1_000);
  await counted("?days=90", [48, 24, "10.00"]);

  for (const [context, table] of [
    ["channels", "channel_order_lines"],
    ["channels", "channels_ebay_order_lines"],
    ["fulfillment", "fulfillment_postage_label_operations"],
    ["fulfillment", "fulfillment_channel_fulfillment_record_tenant_resolutions"],
    ["inventory", "event_store_events"],
    ["inventory", "inventory_holds"],
    ["ordering", "ordering_order_line_pages"],
    ["settlement", "settlement_ledger_entry_pages"],
    ["settlement", "settlement_marketplace_label_postage"],
  ] as const) {
    const rename = async (from: string, to: string) => {
      for (const side of sides) await databases.on(side, context).query(`ALTER TABLE ${from} RENAME TO ${to}`);
    };
    await rename(table, "parity_gone");
    await failed(`earnings without ${table}`);
    await rename("parity_gone", table);
  }
  await same(200, "");
}

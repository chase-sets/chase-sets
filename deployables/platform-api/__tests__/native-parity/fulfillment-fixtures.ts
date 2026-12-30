import { createHash, randomBytes } from "node:crypto";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { noteEvents } from "./freshness";
import { addressWords, historied, seedHistories } from "./fulfillment-histories";
import { channelRecords, seedChannelOrders, seedOperator } from "./fulfillment-operated";
import { parcelEvents, seedParcels } from "./fulfillment-parcels";
import { pickEvents, seedPicks } from "./fulfillment-picked";
import { returnEvents, returnSecrets, seedReturns } from "./fulfillment-returns";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;

const words = "Glurak: “Rúnir” 🐉 <b>&amp;</b> \\ \"\t'";
/** What only the two sides of a shipment may see. No log holds it. */
const ownWords = "parity-own-words";
/** What only the seller of a shipment may see. No answer to its buyer holds it. */
export const sellerWords = "parity-seller-words";

/** An agent of the owner that may read what is sent, and nothing else. */
export const agentToken = `ucp_at_${randomBytes(24).toString("base64url")}`;

const unknown = id("acc", 999);

/** How many of those events say something. */
const told = { fulfillment: historied + returnEvents + channelRecords + pickEvents + parcelEvents, identity: 1 };
/** How many events each context has that Fulfillment follows. */
export const noted = {
  identity: 2,
  ordering: 3,
  payments: 1,
  "platform-operations": 2,
  channels: 4,
  fulfillment: told.fulfillment + 5,
} as const;

/** Numbers as PostgreSQL keeps them, which is not how a server writes them. */
const numbers = '{"whole":1.0,"small":1e-7,"large":1e21,"exact":12345678901234567890,"minus":-0.0}';

const shipment = (of: string, n: number, change: Row = {}) => ({
  shipment_id: of,
  order_id: id("ord", n),
  buyer_account_id: accounts.owner,
  seller_account_id: accounts.stranger,
  shipping_option: "standard",
  shipping_destination_snapshot: { name: ownWords, line1: "1 Main St", countryCode: "US" },
  shipping_origin_snapshot: { name: sellerWords, line1: "2 Side St" },
  shipping_plan_snapshot: { packageCount: 1, missingProductIds: [] },
  display_reference: `SHP-${n}`,
  status: "awaiting-package",
  package_status: "awaiting-package",
  // Two at a time are of the same microsecond.
  created_at: ago((20 + Math.floor(n / 2)) * day),
  updated_at: ago(day + Math.floor(n / 2) * hour),
  ...change,
});
export const numbered = (n: number, change: Row = {}) => shipment(id("shp", n), n, change);

const label = {
  shipping_method: "expedited",
  carrier_name: "USPS",
  label_reference: sellerWords,
  label_document_url: `https://labels.example.test/${sellerWords}.pdf`,
  tracking_identifier: "9400100000000000000000",
  postage_provider_name: sellerWords,
  postage_provider_mode: sellerWords,
  postage_provider_shipment_id: sellerWords,
  postage_provider_label_id: sellerWords,
  postage_rate_id: sellerWords,
  postage_service_level: sellerWords,
  postage_amount_cents: 512,
  postage_currency: sellerWords,
  label_status: "purchased",
  label_attached_at: ago(5 * hour),
};
/** A label the carrier sold once. */
const labelled = (n: number) => ({ ...label, postage_provider_label_id: `${sellerWords}-${n}` });
/** A plan with what a buyer is not told of it, and what only looks like it. */
const plan = {
  postagePolicySnapshot: { policyVersion: sellerWords, insuredValueAmount: "12.00" },
  missingProductIds: [sellerWords],
  letterEligibility: { eligible: false, reasons: [sellerWords], units: 3.5 },
  packages: [{ weightOunces: 1.25, reasons: ["kept"] }],
  packageCount: 1,
};

/** Shipments the stranger sends the owner, by what is special about each. */
export const parcels = {
  full: 201,
  emptyPlan: 202,
  noPlan: 203,
  noLetter: 204,
  falseLetter: 205,
  bare: 206,
  unknown: 207,
  own: 208,
  odd: 209,
} as const;
const special: readonly Row[] = [
  numbered(parcels.full, {
    ...label,
    shipping_plan_snapshot: plan,
    label_error_code: sellerWords,
    label_error_message: sellerWords,
    label_refund_status: sellerWords,
    label_refund_reference: sellerWords,
    label_voided_at: ago(hour),
    status: "exception",
    package_status: "packed",
    package_count: 1,
    current_exception_type: "carrier-delay",
    current_exception_notes: words,
    packing_started_at: ago(9 * hour),
    package_prepared_at: ago(8 * hour),
    cancelled_at: ago(7 * hour),
    dispatched_at: ago(4 * hour),
    delivered_at: ago(3 * hour),
    returned_at: ago(2 * hour),
    exception_raised_at: ago(hour),
  }),
  numbered(parcels.emptyPlan, { shipping_plan_snapshot: {} }),
  numbered(parcels.noPlan, { shipping_plan_snapshot: "null" }),
  numbered(parcels.noLetter, { shipping_plan_snapshot: `{"letterEligibility":null,"more":${numbers}}` }),
  numbered(parcels.falseLetter, { shipping_plan_snapshot: '{"letterEligibility":0.0,"missingProductIds":null}' }),
  numbered(parcels.bare),
  numbered(parcels.unknown, { seller_account_id: unknown, display_reference: "" }),
  numbered(parcels.own, { seller_account_id: accounts.owner }),
  numbered(parcels.odd, {
    shipping_destination_snapshot: numbers,
    shipping_origin_snapshot: "[]",
    shipping_plan_snapshot: `{"letterEligibility":${numbers},"packages":${numbers}}`,
    display_reference: words,
    // A time before 1970, whose milliseconds are rounded down.
    created_at: "1969-12-31T23:59:59.999900Z",
  }),
];

/** Shipments the owner sends, all of one millisecond. PostgreSQL and a server order such ids differently. */
export const alike = [
  ...["b", "B", "a", "A", "10", "9", "a-b", "ab", "a b", "é", "e", "z", "ä", "_", "ß", "ss", "Zz", "a/b?c"],
].map((name) => `shp_${name}`);
const statuses = [
  "awaiting-package",
  "packing",
  "awaiting-label",
  "label-attached",
  "cancelled",
  "dispatched",
  "delivered",
  "returned",
  "exception",
] as const;
const labels = ["not-purchased", "purchased", "void-requested", "voided", "void-rejected", "purchase-error"] as const;

type Conflict = readonly [kind: string, origin: string, reason: string | null];
const cancelled = (reason: string | null): Conflict => ["cancellation", "order-cancelled", reason];
const conflicts: readonly (readonly Conflict[])[] = [
  [],
  [cancelled("support-cancel-order")],
  [cancelled("seller-cannot-fulfill"), ["cancellation", "Order-cancelled", "support-cancel-order"]],
  [cancelled(null)],
  [["destination-correction", "order-cancelled", "support-cancel-order"]],
  [
    ["destination-correction", "support", words],
    ["cancellation", "order_cancelled", "fraud"],
    ["cancellation", "Support", sellerWords],
    cancelled("fraud"),
  ],
];
/** Shipments the stranger sends the recovery account: every state a next action depends on. */
export const states = statuses.flatMap((status, s) =>
  labels.flatMap((label, l) =>
    conflicts.map((conflicts, c) => ({ n: 1_000 + (s * labels.length + l) * 10 + c, status, label, conflicts })),
  ),
);
const conflict = (n: number, [kind, origin, reason]: Conflict) => ({
  shipment_id: id("shp", n),
  order_id: id("ord", n),
  conflict_kind: kind,
  origin,
  reason,
  shipment_status: "packing",
  detected_at: ago(2 * hour),
});

/** How many the owner is sent and sends: more than one page of either. */
export const bought = 60 + special.length;
export const sold = 55 + alike.length + 1;

const line = (of: string, n: number, change: Row = {}) => ({
  shipment_id: of,
  line_id: id("spl", n),
  line_index: n,
  order_line_id: id("oln", n),
  catalog_catalog_item_id: id("cit", n),
  product_id: `product_${n}`,
  item_title: `Charizard ${n}`,
  item_subtitle: "Base Set",
  product_summary: "Near Mint, Foil",
  quantity: 2,
  ...change,
});
const full = id("shp", parcels.full);
const lines: readonly Row[] = [
  ...Array.from({ length: 60 }, (_, n) => line(id("shp", n + 1), 1, { quantity: n + 1 })),
  ...Array.from({ length: 55 }, (_, n) => line(id("shp", 101 + n), 1, { item_title: words })),
  line(alike[0]!, 1),
  // The order of its lines is not that of their ids.
  line(full, 1, { packing_confirmed_quantity: 2, packing_confirmed_at: ago(9 * hour) }),
  line(full, 3, { line_index: 0, item_title: words, item_subtitle: null, product_summary: null }),
  line(full, 2, { line_index: 0, quantity: 2_147_483 }),
];

/** What was sold: the printing of a card is told from here. */
const order = (of: string) => ({
  order_id: of,
  buyer_account_id: accounts.owner,
  seller_account_id: accounts.stranger,
  shipping_option: "standard",
  status: "ready-for-fulfillment",
  created_at: ago(2 * day),
  updated_at: ago(day),
});
const soldLine = (of: string, n: number, card_variant: string | null) => ({
  order_id: of,
  line_id: id("oln", n),
  line_index: n,
  catalog_catalog_item_id: id("cit", n),
  product_id: `product_${n}`,
  item_title: "Sold as",
  quantity: 2,
  card_variant,
});
/** Whose first and third lines came back in a return, and what that return was sent out as. */
const [cameBack, sentOutAs] = [id("ord", 1), id("ord", 8_001)];
const orders = [id("ord", parcels.full), id("ord", parcels.bare), cameBack, sentOutAs] as const;
const soldLines: readonly Row[] = [
  soldLine(orders[0], 1, words),
  // An order from before the printing was kept. The third line has no order line at all.
  soldLine(orders[0], 2, null),
  // The same order line of another order.
  soldLine(orders[1], 1, "Reverse Holofoil"),
  soldLine(orders[1], 3, sellerWords),
  soldLine(cameBack, 1, "Reverse Holofoil"),
  soldLine(cameBack, 3, null),
  // A return is told by its own order, not by that of the shipment it came out with.
  soldLine(sentOutAs, 1, "Holofoil"),
  soldLine(sentOutAs, 3, "Holofoil"),
];

const operation = (n: number, change: Row = {}) => ({
  operation_key: `operation-${n}`,
  operation_id: id("plo", n),
  operation_kind: "purchase-usps-label",
  subject_kind: "shipment",
  subject_id: full,
  provider_name: sellerWords,
  provider_mode: "test",
  idempotency_key: `key-${n}`,
  request_json: {},
  status: "effect-applied",
  created_at: ago(2 * day + Math.floor(n / 3) * minute),
  updated_at: ago(day),
  ...change,
});
const operations: readonly Row[] = [
  // More than are told, three at a time of the same moment.
  ...Array.from({ length: 28 }, (_, n) => operation(n)),
  operation(50, {
    created_at: ago(hour),
    completed_at: ago(minute),
    request_json: {
      serviceLevel: "Priority",
      deliveryConfirmation: "SIGNATURE",
      insuranceAmount: "12.00",
      labelSize: "4x6",
      package: { mailpieceClass: "parcel", weightOunces: 4.5 },
      addressOverride: { changedSide: "recipient", reason: words },
      postagePolicySnapshot: {
        policyVersion: "postage-1",
        parcelRequired: true,
        signatureRequired: false,
        insuranceRequired: null,
        insuredValueAmount: 12,
        shippingEvidenceTier: "tracked",
      },
    },
    provider_result_json: { refundStatus: "submitted" },
    provider_shipment_id: sellerWords,
    provider_label_id: sellerWords,
    tracking_identifier: "9400",
    closed_reason: words,
    error_message: sellerWords,
  }),
  // What is no text is told as the text of it.
  operation(51, {
    created_at: ago(2 * hour),
    operation_kind: "void-label",
    status: "failed-safe",
    request_json: `{"serviceLevel":${numbers},"labelSize":[1.50,null],"insuranceAmount":1.0,"package":"small"}`,
    provider_result_json: "[]",
  }),
  operation(52, { subject_kind: "return-shipment", created_at: ago(minute) }),
  operation(53, { subject_id: id("shp", parcels.bare), created_at: ago(minute) }),
];

const providerEvent = (n: number, change: Row = {}) => ({
  provider_event_id: `event-${n}`,
  provider_name: "easypost",
  provider_mode: "test",
  event_kind: "tracking-status",
  provider_object_reference: sellerWords,
  subject_kind: "shipment",
  subject_id: full,
  tracking_identifier: "9400",
  status: "in_transit",
  status_detail: `Scan ${n}`,
  occurred_at: ago(2 * day + Math.floor(n / 3) * minute),
  received_at: ago(day),
  processing_result: sellerWords,
  payload_json: { private: sellerWords },
  ...change,
});
const providerEvents: readonly Row[] = [
  ...Array.from({ length: 28 }, (_, n) => providerEvent(n)),
  providerEvent(50, { occurred_at: ago(hour), status_detail: null }),
  // A buyer is told of neither.
  providerEvent(51, { occurred_at: ago(minute), status: null, status_detail: sellerWords }),
  providerEvent(52, { occurred_at: ago(minute), event_kind: "refund-status", status_detail: sellerWords }),
  providerEvent(53, { occurred_at: ago(minute), subject_kind: "return-shipment", status_detail: sellerWords }),
  providerEvent(54, { occurred_at: ago(minute), subject_id: id("shp", parcels.bare), status_detail: words }),
];

const audit = (before: number, change: Row = {}) => ({
  shipment_id: full,
  recorded_at: ago(before),
  changed_side: "sender",
  reason: sellerWords,
  actor: id("usr", 3),
  original_sender_snapshot: { name: sellerWords },
  submitted_sender_address: numbers,
  original_recipient_snapshot: { name: ownWords },
  submitted_recipient_address: "[]",
  ...change,
});

export async function seedFulfillment(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await insert(api.pools.identity, "identity_linked_platform_authorizations", {
      authorization_id: id("upa", 90),
      platform_profile_url: "https://agent.example.test/profile",
      client_id: "parity-agent",
      user_id: id("usr", 1),
      account_id: accounts.owner,
      scopes: ["fulfillment:read"],
      status: "active",
      access_token_hash: createHash("sha256").update(agentToken).digest("hex"),
      access_token_expires_at: ago(-hour),
      granted_at: ago(day),
    });
    await seedTables(api.pools.fulfillment);
    await seedHistories(api.pools.fulfillment);
    await seedReturns(api.pools.fulfillment);
    await seedChannelOrders(api.pools.channels, api.pools.fulfillment);
    await seedPicks(api.pools);
    await seedParcels(api.pools.fulfillment);
    await seedOperator(api.pools.identity);
    for (const source of Object.keys(noted) as (keyof typeof noted)[])
      await noteEvents(
        api.pools[source],
        source,
        noted[source] - (source in told ? told[source as keyof typeof told] : 0),
      );
    return {
      callers,
      secrets: [...tokens, agentToken, ownWords, sellerWords, addressWords, ...returnSecrets, "Rúnir"],
    };
  } finally {
    await api.close();
  }
}

async function seedTables(db: PgTransactionalPool) {
  for (const [table, rows] of [
    [
      "fulfillment_account_pages",
      [
        { account_id: accounts.owner, display_name: words },
        { account_id: accounts.stranger, display_name: "Shop stranger" },
      ].map((account) => ({ ...account, status: "active", updated_at: ago(day) })),
    ],
    [
      "fulfillment_shipment_pages",
      [
        ...Array.from({ length: 60 }, (_, n) => numbered(n + 1, n % 3 === 0 ? labelled(n) : {})),
        ...Array.from({ length: 55 }, (_, n) =>
          numbered(101 + n, {
            buyer_account_id: accounts.recovery,
            seller_account_id: accounts.owner,
            status: statuses[n % statuses.length],
          }),
        ),
        ...special,
        ...alike.map((of, n) =>
          shipment(of, 600 + n, {
            buyer_account_id: accounts.recovery,
            seller_account_id: accounts.owner,
            created_at: `2026-12-01T00:00:00.123${String(999 - n).padStart(3, "0")}Z`,
          }),
        ),
        ...states.map(({ n, status, label }) =>
          numbered(n, {
            buyer_account_id: accounts.recovery,
            status,
            label_status: label,
            created_at: ago(day + (n % 7) * hour),
            // They are older than what the lists of the stranger begin with.
            updated_at: ago(n * day),
          }),
        ),
      ],
    ],
    ["fulfillment_shipment_line_pages", lines],
    ["fulfillment_order_sources", orders.map(order)],
    ["fulfillment_order_source_lines", soldLines],
    [
      "fulfillment_shipment_exception_pages",
      [
        { shipment_id: full, raised_at: ago(3 * hour), exception_type: "other", notes: null },
        { shipment_id: full, raised_at: ago(hour), exception_type: "carrier-delay", notes: words },
      ],
    ],
    [
      "fulfillment_shipment_conflict_pages",
      [
        ...states.flatMap(({ n, conflicts }) => conflicts.map((one) => conflict(n, one))),
        conflict(parcels.full, cancelled(sellerWords)),
        // The same shipment sent two orders.
        { ...conflict(1_001, cancelled("fraud")), order_id: id("ord", 9_001), detected_at: "2026-12-01T00:00:00Z" },
      ],
    ],
    ["fulfillment_label_address_override_audit_pages", [audit(3 * hour), audit(hour, { changed_side: "recipient" })]],
    ["fulfillment_postage_label_operations", operations],
    ["fulfillment_postage_provider_events", providerEvents],
  ] as const satisfies readonly (readonly [string, readonly Row[]])[])
    for (const row of rows) await insert(db, table, row);
}

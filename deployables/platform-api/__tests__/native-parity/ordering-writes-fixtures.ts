import type { JsonValue } from "@chase-sets/primitives/json";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Data = Readonly<Record<string, JsonValue>>;
export type Event = readonly [kind: string, data: Data, metadata?: Data];

/** Who bought an order. No log holds it. */
export const buyerEmail = "parity-buyer@example.test";
const at = "2026-08-22T12:00:00.000Z";

/** Orders the owner bought of the stranger, by what is special about each. */
export const orders = {
  reserving: 1,
  paying: 2,
  confirming: 3,
  declined: 4,
  ready: 5,
  readyToo: 6,
  unshipped: 7,
  packing: 8,
  packed: 9,
  stopped: 10,
  over: 11,
  limited: 12,
  limitedToo: 13,
  withoutSource: 14,
  withoutLines: 15,
  settled: 16,
  untold: 17,
  overAlready: 18,
  // The page of one is there, and nothing else.
  onlyAPage: 19,
  noted: 20,
  oddEmail: 21,
  crowded: 22,
  held: 23,
  overtaken: 24,
  dead: 25,
  deadToo: 26,
  raced: 27,
  racedToo: 28,
  bySeller: 29,
} as const;
/** What every order but the ones of its own kind is made of. */
export const source = (n: number) => id("cks", n);
export const listing = (n: number, line = 1) => id("lst", n * 10 + line);
export const streamOf = (n: number) => `ordering.order-${id("ord", n)}`;

const line = (n: number, of: number, quantity: number) => ({
  lineId: id("oln", n * 10 + of),
  listingId: listing(n, of),
  inventoryItemId: id("inv", n * 10 + of),
  catalogItemId: id("cit", 1),
  productId: "product_1",
  itemTitle: "Glurak",
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  gradedCard: null,
  unitPriceAmount: "20.00",
  quantity,
  lineTotalAmount: "20.00",
  marketplaceSalesFeeUnitAmount: "1.00",
  marketplaceSalesFeeTotalAmount: "1.00",
  sellerNetUnitAmount: "19.00",
  sellerNetTotalAmount: "19.00",
});
const request = (n: number, of: number, quantity = 1) => ({
  reservationRequestId: id("rsv", n * 1_000 + of),
  inventoryItemId: id("inv", n * 10 + of),
  sellerAccountId: accounts.stranger,
  quantity,
});

export const created = (n: number, more: Data = {}): Event => [
  "ordering.order.created",
  {
    orderId: id("ord", n),
    sourceType: "cart-checkout",
    sourceReferenceId: source(n),
    buyerAccountId: accounts.owner,
    sellerAccountId: accounts.stranger,
    shippingOption: "standard",
    itemSubtotalAmount: "20.00",
    shippingBaseAmount: "4.99",
    shippingDiscountAmount: "0.00",
    shippingChargeAmount: "4.99",
    shippingPlanSnapshot: {},
    salesTaxAmount: "0.00",
    taxSnapshot: {
      taxableAmount: "20.00",
      salesTaxAmount: "0.00",
      jurisdictionCountry: "US",
      jurisdictionState: null,
      rateBps: 0,
      providerName: "parity",
      providerQuoteReference: null,
      quotedAt: at,
    },
    totalAmount: "24.99",
    commercialTermsSnapshot: {
      marketplaceSalesFeeAmount: "1.00",
      sellerNetAmount: "19.00",
      termsScheduleId: "terms_1",
      termsAgreementId: null,
      termsResolvedAt: at,
    },
    shippingDestinationSnapshot: { name: "Parity", line1: "1 Main St", countryCode: "US", email: ` ${buyerEmail} ` },
    shippingOriginSnapshot: { name: "Parity", line1: "2 Side St", countryCode: "US" },
    lines: [line(n, 1, 1)],
    reservationRequests: [request(n, 1)],
    ...more,
  },
];
const confirmed = (n: number, of = 1): Event => [
  "ordering.order.reservation-confirmed",
  { orderId: id("ord", n), ...request(n, of), holdId: id("hld", n * 1_000 + of), confirmedAt: at },
];
export const pending = (n: number): Event => [
  "ordering.order.pending-payment-recorded",
  {
    orderId: id("ord", n),
    pendingPaymentAt: at,
    paymentDeadlineAt: "2026-08-22T12:30:00.000Z",
    paymentDeadlinePolicy: "card-30m",
  },
];
const ready = (n: number): Event => [
  "ordering.order.ready-for-fulfillment-recorded",
  { orderId: id("ord", n), readyForFulfillmentAt: at },
];
export const cancelled = (n: number): Event => [
  "ordering.order.cancelled",
  {
    orderId: id("ord", n),
    cancelledAt: at,
    reason: "payment-deadline",
    buyerEmail,
    buyerAccountId: accounts.owner,
    statusBeforeCancellation: "pending-payment",
    reservationRequests: [],
  },
];

const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;
/** Stores events of an order, or of anything else. */
export const tell = (pool: PgTransactionalPool, streamId: string, events: readonly Event[], expectedVersion = 0) =>
  createPostgresEventStore({ pool }).appendToStream({
    streamId,
    expectedVersion: expectedVersion || "no_stream",
    context,
    events: events.map(([eventType, payload, metadata]) => ({ eventType, payload, ...(metadata && { metadata }) })),
  });

const paid = [confirmed, pending, ready] as const;
/** As many as fit the event of an order that is made, and not the larger one of its cancellation. */
const many = Array.from({ length: 5_500 }, (_, n) => ({
  ...request(orders.crowded, 1),
  reservationRequestId: id("rsv", 1_000_000 + n),
}));
/** What happened to each after it was made. The others wait for their stock. */
const histories: Readonly<Partial<Record<keyof typeof orders, readonly Event[]>>> = {
  paying: [confirmed(orders.paying), pending(orders.paying)],
  confirming: [confirmed(orders.confirming), pending(orders.confirming)],
  declined: [confirmed(orders.declined), pending(orders.declined)],
  ...Object.fromEntries(
    (["ready", "readyToo", "unshipped", "packing", "packed", "stopped"] as const).map((name) => [
      name,
      paid.map((next) => next(orders[name])),
    ]),
  ),
  over: [confirmed(orders.over), pending(orders.over), cancelled(orders.over)],
  settled: [
    confirmed(orders.settled),
    [
      "ordering.order.reservation-rejected",
      { orderId: id("ord", orders.settled), ...request(orders.settled, 2), reason: "gone", rejectedAt: at },
    ],
    confirmed(orders.settled, 3),
    [
      "ordering.order.reservation-released",
      {
        orderId: id("ord", orders.settled),
        ...request(orders.settled, 3),
        holdId: id("hld", orders.settled * 1_000 + 3),
        releasedAt: at,
      },
    ],
  ],
};
/** How each is made, where that is not as all are. */
const births: Readonly<Partial<Record<keyof typeof orders, Data>>> = {
  limited: {
    lines: [1, 2, 3, 4, 5].map((of) => line(orders.limited, of, of)),
    reservationRequests: [1, 2, 3, 4, 5].map((of) => request(orders.limited, of, of)),
  },
  limitedToo: { sourceType: "buy-now" },
  withoutSource: { sourceReferenceId: null },
  withoutLines: { lines: [] },
  settled: { reservationRequests: [1, 2, 3, 4].map((of) => request(orders.settled, of)) },
  untold: { shippingDestinationSnapshot: { name: "Parity", line1: "1 Main St", countryCode: "US", email: " " } },
  oddEmail: { shippingDestinationSnapshot: { name: "Parity", email: 5 } },
  crowded: { reservationRequests: many },
};

const shipment = (of: number, change: Row = {}) => ({
  order_id: id("ord", of),
  shipment_id: id("shp", of),
  shipment_status: "awaiting-package",
  package_status: "awaiting-package",
  created_at: ago(day),
  updated_at: ago(hour),
  ...change,
});
const payment = (of: number, change: Row = {}) => ({
  order_id: id("ord", of),
  payment_id: id("pay", of),
  payment_method_category: "card",
  payment_deadline_at: ago(-day),
  payment_deadline_policy: "card-30m",
  updated_at: ago(hour),
  ...change,
});
const claim = (of: number, n: number, quantity: number, change: Row = {}) => ({
  claim_id: id("plc", of * 10 + n),
  source_type: "cart-checkout",
  source_reference_id: source(of),
  buyer_account_id: accounts.owner,
  listing_id: listing(of, n),
  quantity,
  status: "claimed",
  claimed_at: "2026-08-22T23:59:59.999999Z",
  ...change,
});
const usage = (of: number, n: number, today: number, all: number, change: Row = {}) => ({
  buyer_account_id: accounts.owner,
  listing_id: listing(of, n),
  marketplace_day: "2026-08-22",
  day_quantity: today,
  customer_account_quantity: all,
  updated_at: ago(day),
  ...change,
});

/** What a checkout says it made: the name of the checkout, and what of it is out of the ordinary. */
export const checkouts = {
  made: 901,
  boughtNow: 902,
  ofAnother: 903,
  pending: 904,
  pendingInPart: 905,
  pendingForAnother: 906,
  compensating: 907,
  empty: 908,
  blank: 909,
  numbered: 910,
  pendingNoted: 911,
} as const;
const made = (of: number, orderIds: unknown, change: Row = {}) => ({
  source_type: "cart-checkout",
  source_reference_id: source(of),
  buyer_account_id: accounts.owner,
  order_ids: orderIds,
  status: "created",
  created_at: ago(day),
  updated_at: ago(day),
  ...change,
});
/** Orders of a checkout that has not said it is done. */
export const ofPending = [930, 931, 932] as const;
const [ownOne, ownTwo, ofElse] = ofPending;
const ids = (...of: readonly number[]) => of.map((n) => id("ord", n));

export async function seedOrderingWrites(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const db = api.pools.ordering;
    for (const [name, n] of Object.entries(orders) as [keyof typeof orders, number][])
      if (n !== orders.onlyAPage) await tell(db, streamOf(n), [created(n, births[name]), ...(histories[name] ?? [])]);
    const ofCheckout = (n: number) => ({ sourceReferenceId: source(n) });
    await tell(db, streamOf(ownOne), [created(ownOne, ofCheckout(checkouts.pending))]);
    await tell(db, streamOf(ownTwo), [created(ownTwo, ofCheckout(checkouts.pending)), cancelled(ownTwo)]);
    await tell(db, streamOf(ofElse), [
      created(ofElse, { ...ofCheckout(checkouts.pendingForAnother), buyerAccountId: accounts.recovery }),
    ]);
    await api.sync("ordering");
    await seedTables(db);
    return { callers, secrets: [...tokens, buyerEmail] };
  } finally {
    await api.close();
  }
}

async function seedTables(db: PgTransactionalPool) {
  // As the page of another order, but for its id.
  await db.query(
    `INSERT INTO ordering_order_pages
        SELECT page.* FROM ordering_order_pages AS known,
          jsonb_populate_record(known, jsonb_build_object('order_id', $2::text, 'display_reference', 'CS-PARITY')) AS page
        WHERE known.order_id = $1`,
    [id("ord", orders.reserving), id("ord", orders.onlyAPage)],
  );
  const { limited, limitedToo, overAlready } = orders;
  for (const [table, rows] of [
    [
      "ordering_fulfillment_cancellation_inputs",
      [
        shipment(orders.ready),
        shipment(orders.readyToo),
        shipment(orders.packing, { shipment_status: "packing", packing_started_at: ago(hour) }),
        shipment(orders.packed, { package_prepared_at: ago(hour) }),
        shipment(orders.stopped, { cancelled_at: ago(hour) }),
      ],
    ],
    [
      "ordering_payment_deadline_inputs",
      [
        payment(orders.paying, { payment_id: null }),
        payment(orders.confirming),
        payment(orders.declined, { terminal_failure_at: ago(hour), failure_code: "declined" }),
      ],
    ],
    [
      "ordering_listing_purchase_limit_claims",
      [
        claim(limited, 1, 1),
        // Of the next day, of one that is given back, and more than is known of.
        claim(limited, 2, 2, { claimed_at: "2026-08-23T00:00:00Z", usage_residue_upper_bound_units: 1 }),
        claim(limited, 3, 3, { status: "released", released_at: ago(day) }),
        claim(limited, 4, 40),
        claim(limited, 5, 5),
        // One of another listing, one of another buyer, and one of another source of the same name.
        claim(limited, 6, 1),
        claim(limited, 7, 1, { listing_id: listing(limited, 1), buyer_account_id: accounts.recovery }),
        claim(limited, 8, 1, { listing_id: listing(limited, 1), source_type: "buy-now" }),
        claim(limitedToo, 1, 1, { source_type: "buy-now" }),
        claim(overAlready, 1, 1),
        claim(orders.overtaken, 1, 1),
        claim(orders.held, 1, 1),
        claim(orders.dead, 1, 1),
        claim(orders.deadToo, 1, 1),
        claim(orders.raced, 1, 1),
        claim(orders.racedToo, 1, 1),
      ],
    ],
    [
      "ordering_listing_purchase_limit_usage",
      [
        usage(limited, 1, 5, 9),
        usage(limited, 2, 5, 9),
        usage(limited, 3, 5, 9),
        usage(limited, 4, 5, 9),
        usage(limited, 1, 5, 9, { buyer_account_id: accounts.recovery }),
        ...[limitedToo, overAlready, orders.overtaken, orders.held, orders.dead, orders.deadToo, orders.raced].map(
          (of) => usage(of, 1, 5, 9),
        ),
        usage(orders.racedToo, 1, 5, 9),
      ],
    ],
    [
      "ordering_order_source_claims",
      [
        made(checkouts.made, ids(1, 2), { ordered_lines: [{ lineKey: "cli_1", quantity: 2 }] }),
        made(checkouts.boughtNow, ids(3), { source_type: "buy-now", ordered_lines: [] }),
        made(checkouts.ofAnother, ids(4), { buyer_account_id: accounts.recovery, ordered_lines: { lineKey: "cli_1" } }),
        made(checkouts.pending, ids(ownOne, ownTwo), { status: "pending" }),
        made(checkouts.pendingInPart, ids(ownOne, 999), { status: "pending" }),
        made(checkouts.pendingForAnother, ids(ofElse), { status: "pending" }),
        made(checkouts.compensating, ids(ownOne), { status: "compensating" }),
        made(checkouts.empty, []),
        made(checkouts.blank, [id("ord", 1), " "], { buyer_account_id: accounts.recovery }),
        made(checkouts.numbered, [1]),
        made(checkouts.pendingNoted, ids(orders.noted), { status: "pending" }),
      ],
    ],
  ] as const satisfies readonly (readonly [string, readonly Row[]])[])
    for (const row of rows) await insert(db, table, row);
}

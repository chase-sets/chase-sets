import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";
import { cancelled, created, listing, source, streamOf, tell, type Event } from "./ordering-writes-fixtures";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** Who sells. `capped` may have two open orders, `narrow` one, and `promised` has promised its only one. */
export const sellers = {
  usual: id("acc", 21),
  other: id("acc", 22),
  capped: id("acc", 23),
  promised: id("acc", 24),
  suspended: id("acc", 25),
  crowded: id("acc", 26),
  released: id("acc", 27),
  narrow: id("acc", 28),
} as const;

/** What can be bought, by what is special about each. */
export const things = {
  plain: 1,
  another: 2,
  locks: 3,
  dear: 4,
  perOrder: 5,
  perDay: 6,
  perAccount: 7,
  held: 8,
  capped: 9,
  promised: 10,
  variant: 11,
  untitled: 12,
  free: 13,
  own: 14,
  twice: 15,
  many: 16,
  nowhere: 17,
  unmeasured: 18,
  taken: 19,
  graded: 20,
  withheld: 21,
  spread: 22,
  raced: 23,
  crowded: 24,
  undone: 25,
  foreign: 26,
  oddLocks: 27,
  signal: 28,
  heavy: 29,
  heldOfDay: 30,
  heldMost: 31,
  heldByGuest: 32,
  fromHere: 33,
  fromThere: 34,
  beside: 35,
  wide: 36,
  // The fourteen wide ones take the numbers of 37 too.
  counted: 38,
  following: 39,
  rushed: 40,
  bulky: 41,
  overlong: 42,
  overtaken: 43,
  elsewhere: 44,
  shared: 45,
} as const;
export type Thing = keyof typeof things;

export const product = (thing: Thing) => `${id("cit", things[thing])}::near-mint`;
/** One of the listings of a thing. */
export const offer = (thing: Thing, n = 1) => listing(things[thing], n);
const item = (thing: Thing, n = 1) => id("inv", things[thing] * 10 + n);

/** Where a buyer has it sent. No log holds any of it. */
export const buyer = {
  name: "Wilhelmina Parityhurst",
  company: null,
  line1: "77 Quietwater Close",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: null,
  email: "quietwater@example.test",
} as const;

export const origin = {
  name: "Seller Shipping",
  company: "Chase Sets",
  line1: "1 Warehouse Way",
  line2: null,
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
  phone: "5125550100",
  email: "shipping@example.test",
} as const;
export const measure = {
  selectedOptions: [],
  measureVersion: "parity-card-v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.012,
  unitWeightOunces: 0.064,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
} as const;

type Offered = Readonly<{ total?: number; seller?: string; listed?: Row; n?: number; item?: number }>;

/** The rows of one listing, and of its stock unless another listing has that. */
function offered(thing: Thing, { total = 6, seller = sellers.usual, listed = {}, n = 1, item: of = n }: Offered = {}) {
  const catalog = id("cit", things[thing]);
  const known = {
    seller_account_id: seller,
    catalog_catalog_item_id: catalog,
    product_id: product(thing),
    updated_at: ago(day),
  };
  const row = {
    ...known,
    listing_id: offer(thing, n),
    inventory_item_id: item(thing, of),
    item_title: `Card ${thing}`,
    item_subtitle: "Near mint",
    selected_options: [{ dimensionId: "condition", optionId: "near-mint" }],
    product_summary: "One card",
    product_measure_snapshot: { catalogItemId: catalog, productId: product(thing), ...measure },
    ship_from_code: "AUS",
    ship_from_address: origin,
    price_amount: "20.00",
    price_currency_code: "USD",
    listing_stream_version: 3,
    marketplace_sales_fee_unit_amount: "1.00",
    seller_net_unit_amount: "19.00",
    terms_schedule_id: "sch_1",
    terms_agreement_id: null,
    terms_resolved_at: "2026-11-01T00:00:00.123456Z",
    quantity_cap: 50,
    status: "active",
    ...listed,
  };
  const stock = { ...known, item_id: item(thing, of), total_quantity: total, last_stream_version: 1 };
  return [
    ["ordering_market_listing_inputs", row],
    ...(of === n ? [["ordering_inventory_item_inputs", stock] as const] : []),
  ] as const;
}

const lock = (unitCount: unknown, fee: string, net: string, terms: Row = {}) => ({
  unitCount,
  marketplaceSalesFeeUnitAmount: fee,
  sellerNetUnitAmount: net,
  terms: {
    marketplaceSalesFeePercentageBps: 500,
    marketplaceSalesFeeFixedAmount: "0.10",
    marketplaceSalesFeeCapAmount: "50.00",
    shippingAllowancePercentageBps: 300,
    termsScheduleId: "sch_2",
    termsAgreementId: "cag_1",
    termsResolvedAt: "2026-10-01T00:00:00.000Z",
    ...terms,
  },
});

const usual = (Object.keys(things) as Thing[]).filter(
  (thing) =>
    ![
      "locks",
      "oddLocks",
      "many",
      "spread",
      "held",
      "crowded",
      "undone",
      "capped",
      "promised",
      "wide",
      "elsewhere",
      "shared",
    ].includes(thing),
);
/** How each is sold, where that is not as all are. */
const kinds: Readonly<Partial<Record<Thing, Offered>>> = {
  another: { seller: sellers.other, listed: { price_amount: "7.25", marketplace_sales_fee_unit_amount: "0.36" } },
  dear: { listed: { price_amount: "149.99", marketplace_sales_fee_unit_amount: "7.50" } },
  perOrder: { listed: { max_units_per_order: 2 } },
  perDay: { listed: { max_units_per_day: 3, max_units_per_customer_account: 9 } },
  perAccount: { listed: { max_units_per_customer_account: 3 } },
  untitled: { listed: { item_title: null, item_subtitle: null, product_summary: null, selected_options: [] } },
  free: { listed: { price_amount: "0.00", marketplace_sales_fee_unit_amount: "0.00" } },
  own: { seller: accounts.owner },
  twice: {
    listed: {
      selected_options: [
        { dimensionId: "a", optionId: "1" },
        { dimensionId: " a ", optionId: "2" },
      ],
    },
  },
  nowhere: { listed: { ship_from_address: {} } },
  unmeasured: { listed: { product_measure_snapshot: null } },
  taken: { listed: { price_amount: "200.00", marketplace_sales_fee_unit_amount: "200.00" } },
  overtaken: { listed: { price_amount: "20.00", marketplace_sales_fee_unit_amount: "20.01" } },
  graded: {
    listed: { graded_card: { gradingCompany: "PSA", grade: "10", certificationNumber: "12345678" } },
  },
  withheld: { seller: sellers.suspended },
  foreign: { listed: { price_currency_code: "EUR" } },
  raced: { total: 40, listed: { max_units_per_day: 3 } },
  rushed: { total: 40 },
  // An order of the first is larger than most events may be, and one of the second larger than any.
  bulky: { listed: { item_title: "Long ".repeat(20_000).trimEnd() } },
  overlong: { listed: { item_title: "Long ".repeat(220_000).trimEnd() } },
  signal: { seller: sellers.released },
  heldOfDay: { total: 2, listed: { max_units_per_day: 2 } },
  heldMost: { total: 3 },
  beside: { listed: { max_units_per_day: 5 } },
  heldByGuest: { total: 1, listed: { max_units_per_customer_account: 1 } },
  fromHere: { seller: sellers.narrow, listed: { max_units_per_day: 5 } },
  fromThere: {
    seller: sellers.narrow,
    listed: { max_units_per_day: 5, ship_from_code: "DAL", ship_from_address: { ...origin, city: "Dallas" } },
  },
  heavy: {
    total: 90,
    listed: {
      quantity_cap: 90,
      product_measure_snapshot: { ...measure, unitWeightOunces: 1.7, unitHeightInches: 0.4 },
    },
  },
};
const listings = [
  ...usual.map((thing) => offered(thing, kinds[thing])),
  offered("locks", {
    listed: {
      fee_locks: [
        lock(2, "1.10", "18.90"),
        lock(1, "0.80", "19.20", { marketplaceSalesFeePercentageBps: 350, termsAgreementId: null }),
      ],
    },
  }),
  // What is recorded wrong is not counted, or counted for what it says.
  offered("oddLocks", {
    listed: {
      fee_locks: [
        null,
        "x",
        { unitCount: "2", marketplaceSalesFeeUnitAmount: "0.90", sellerNetUnitAmount: "19.10", terms: 7 },
        lock(1.5, "1.00", "19.00"),
        { unitCount: 9, marketplaceSalesFeeUnitAmount: "1.00", sellerNetUnitAmount: "19.00" },
      ],
    },
  }),
  // The cheapest first, of two sellers, and two listings of one item.
  offered("many", { total: 2, listed: { price_amount: "3.00", marketplace_sales_fee_unit_amount: "0.15" } }),
  offered("many", { n: 2, item: 1, listed: { price_amount: "3.10", marketplace_sales_fee_unit_amount: "0.15" } }),
  offered("many", {
    n: 3,
    total: 4,
    seller: sellers.other,
    listed: { price_amount: "3.05", marketplace_sales_fee_unit_amount: "0.15" },
  }),
  // The cheaper one is sent from nowhere.
  offered("elsewhere", {
    listed: { price_amount: "1.00", marketplace_sales_fee_unit_amount: "0.05", ship_from_address: {} },
  }),
  offered("elsewhere", { n: 2 }),
  // The cheaper two are of a seller who has promised the only place they have.
  offered("shared", { total: 2, seller: sellers.promised, listed: { price_amount: "9.00" } }),
  offered("shared", { n: 2, seller: sellers.other }),
  offered("spread", { total: 1, listed: { price_amount: "1.00", marketplace_sales_fee_unit_amount: "0.05" } }),
  offered("spread", {
    n: 2,
    total: 9,
    seller: sellers.other,
    listed: { price_amount: "2.50", marketplace_sales_fee_unit_amount: "0.12" },
  }),
  offered("spread", {
    n: 3,
    total: 1,
    listed: { price_amount: "1.20", quantity_cap: 1, marketplace_sales_fee_unit_amount: "0.06" },
  }),
  offered("held", { total: 2 }),
  // Two copies of each, from two places of two sellers. Some ask the same.
  ...Array.from({ length: 14 }, (_, at) =>
    offered("wide", {
      n: at + 1,
      total: 2,
      seller: at % 2 ? sellers.other : sellers.usual,
      listed: {
        price_amount: `5.${(at * 7) % 5}0`,
        marketplace_sales_fee_unit_amount: "0.25",
        ...(at % 4 > 1 ? { ship_from_code: "DAL", ship_from_address: { ...origin, city: "Dallas" } } : {}),
      },
    }),
  ),
  offered("capped", { seller: sellers.capped }),
  offered("promised", { seller: sellers.promised, listed: { max_units_per_day: 5 } }),
  offered("crowded", { total: 40, seller: sellers.crowded }),
  offered("undone", { seller: sellers.capped }),
].flat();

const hold = (n: number, thing: Thing, quantity: number, change: Row = {}) => ({
  hold_id: id("hld", 800 + n),
  item_id: item(thing),
  seller_account_id: sellers.usual,
  quantity,
  status: "active",
  updated_at: ago(hour),
  last_stream_version: 1,
  ...change,
});
/** A checkout that holds stock, as Checkout's own events say. */
const holding = (n: number, change: Row = {}, sourceType = "cart", by: string = accounts.owner): readonly Event[] => [
  [
    "checkout.session.started",
    {
      sessionId: source(n),
      buyerAccountId: by,
      sourceType,
      shippingOption: "standard",
      lines: [],
      createdAt: ago(hour),
    },
  ],
  [
    "checkout.session.reservations-recorded",
    {
      sessionId: source(n),
      reservations: [
        {
          holdId: id("hld", 801),
          sellerAccountId: sellers.usual,
          inventoryItemId: item("held"),
          listingId: offer("held"),
          quantity: 2,
          status: "active",
          expiresAt: "2099-01-01T00:00:00.000Z",
          ...change,
        },
      ],
      recordedAt: ago(hour),
    } as Event[1],
  ],
];

/** The account of the checkout guest among the callers. */
const guest = id("acc", 90);

/** Checkouts something is known of before they are confirmed. */
export const checkouts = {
  holds: 701,
  held: 702,
  expired: 703,
  ended: 704,
  ofAnother: 705,
  boughtNow: 706,
  holdsOfDay: 707,
  holdsMost: 708,
  ofGuest: 709,
  made: 711,
  madeByAnother: 712,
  finished: 713,
  inPart: 714,
  busy: 715,
  interrupted: 716,
  compensating: 717,
  compensatingAnother: 718,
  empty: 720,
  numbered: 721,
  interruptedAnother: 722,
} as const;
/** The orders of those that made some. */
export const orders = {
  made: [741, 742],
  finished: [743, 744],
  inPart: [745, 746],
  interrupted: [747],
  none: [748],
} as const;

const claim = (n: number, of: readonly number[], change: Row = {}) => ({
  source_type: "cart-checkout",
  source_reference_id: source(n),
  buyer_account_id: accounts.owner,
  order_ids: of.map((order) => id("ord", order)),
  status: "pending",
  created_at: ago(day),
  updated_at: ago(hour),
  ...change,
});
const limited = (n: number, thing: Thing, status: string, quantity = 1) => ({
  claim_id: id("plc", n * 100 + things[thing]),
  source_type: "cart-checkout",
  source_reference_id: source(n),
  buyer_account_id: accounts.owner,
  listing_id: offer(thing),
  quantity,
  status,
  claimed_at: "2026-08-22T12:00:00Z",
});
const usage = (thing: Thing, today: number, all: number, change: Row = {}) => ({
  buyer_account_id: accounts.owner,
  listing_id: offer(thing),
  marketplace_day: "2026-08-22",
  day_quantity: today,
  customer_account_quantity: all,
  updated_at: ago(day),
  ...change,
});
const open = (order: number, seller: string, change: Row = {}) => ({
  order_id: id("ord", order),
  seller_account_id: seller,
  status: "claimed",
  claimed_at: ago(hour),
  ...change,
});

/** How many units a listing offers. */
const quantity = (thing: Thing, quantity: number, change: Row = {}) => ({
  listing_id: offer(thing),
  quantity,
  follows_stock: false,
  stream_version: 3,
  ...change,
});
/** Units of the counted listing that an offer took. */
const units = (attempt: string, units: number, change: Row = {}) => ({
  attempt_id: attempt,
  claim_id: "offer_units",
  listing_id: offer("counted"),
  source_id: "offer_units",
  seller_account_id: sellers.usual,
  units,
  expires_at: "2099-01-01T00:00:00Z",
  ...change,
});

const cap = (seller: string, most: number) => ({
  seller_account_id: seller,
  max_open_orders: most,
  updated_at: ago(day),
});
const tables = [
  [
    "ordering_account_pages",
    [
      ...Object.values(sellers).map((seller, n) => ({
        account_id: seller,
        display_name: `Seller ${n}`,
        status: seller === sellers.suspended ? "suspended" : "active",
      })),
      { account_id: accounts.owner, display_name: "Owner", status: "active" },
    ],
  ],
  [
    "ordering_seller_order_capacity_inputs",
    [
      cap(sellers.capped, 2),
      cap(sellers.promised, 1),
      cap(sellers.crowded, 3),
      cap(sellers.released, 1),
      cap(sellers.narrow, 1),
    ],
  ],
  [
    "ordering_offer_order_admissions",
    [
      {
        attempt_id: "attempt_1",
        source_id: "offer_1",
        order_key: "key_1",
        seller_account_id: sellers.promised,
        status: "reserved",
        expires_at: "2099-01-01T00:00:00Z",
      },
      // One that is over, and one an order took.
      {
        attempt_id: "attempt_2",
        source_id: "offer_2",
        order_key: "key_1",
        seller_account_id: sellers.capped,
        status: "reserved",
        expires_at: ago(hour),
      },
      {
        attempt_id: "attempt_3",
        source_id: "offer_3",
        order_key: "key_1",
        seller_account_id: sellers.capped,
        status: "used",
        expires_at: "2099-01-01T00:00:00Z",
      },
    ],
  ],
  [
    "ordering_catalog_card_variants",
    [
      {
        catalog_item_id: id("cit", things.variant),
        blueprint_id: "bpr_seed_pokemon_card_single",
        card_variant: "Reverse Foil",
      },
      {
        catalog_item_id: id("cit", things.plain),
        blueprint_id: "bpr_seed_pokemon_sealed_product",
        card_variant: "Box",
      },
      { catalog_item_id: id("cit", things.another), blueprint_id: "bpr_seed_pokemon_card_single", card_variant: null },
    ],
  ],
  [
    "ordering_inventory_hold_inputs",
    [
      hold(1, "held", 2),
      hold(2, "plain", 1),
      hold(3, "plain", 3, { status: "released", released_at: ago(hour) }),
      hold(4, "heldOfDay", 2),
      hold(5, "heldMost", 2),
      hold(6, "heldByGuest", 1),
    ],
  ],
  [
    "ordering_order_source_claims",
    [
      claim(checkouts.made, orders.made, { status: "created" }),
      claim(checkouts.madeByAnother, orders.made, { status: "created", buyer_account_id: accounts.recovery }),
      claim(checkouts.finished, orders.finished),
      claim(checkouts.inPart, orders.inPart),
      // It says that somebody works on it now.
      claim(checkouts.busy, orders.none, { updated_at: ago(-hour) }),
      claim(checkouts.interrupted, orders.interrupted),
      claim(checkouts.compensating, orders.none, { status: "compensating" }),
      claim(checkouts.compensatingAnother, orders.none, {
        status: "compensating",
        buyer_account_id: accounts.recovery,
      }),
      claim(checkouts.empty, []),
      claim(checkouts.numbered, [], { order_ids: [1] }),
      claim(checkouts.interruptedAnother, [749], { buyer_account_id: accounts.recovery }),
    ],
  ],
  // Three of the counted ones are left, and none until the interrupted checkout is given back.
  [
    "ordering_listing_quantities",
    [
      quantity("counted", 5),
      quantity("following", 1, { follows_stock: true }),
      quantity("rushed", 3),
      quantity("plain", 9_000),
    ],
  ],
  [
    "ordering_listing_quantity_claims",
    [
      units("attempt_1", 2),
      units("attempt_2", 1),
      units("attempt_3", 9, { claim_id: "offer_over", expires_at: ago(hour) }),
      units(id("ord", orders.interrupted[0]), 3, {
        claim_id: id("ord", orders.interrupted[0]),
        source_id: source(checkouts.interrupted),
      }),
    ],
  ],
  [
    "ordering_listing_purchase_limit_claims",
    [
      limited(checkouts.interrupted, "perDay", "claimed", 2),
      limited(checkouts.interrupted, "perAccount", "pending"),
      limited(checkouts.interrupted, "perOrder", "released"),
      limited(checkouts.busy, "perAccount", "claimed"),
    ],
  ],
  ["ordering_listing_purchase_limit_usage", [usage("perDay", 3, 5), usage("perAccount", 1, 1)]],
  [
    "ordering_seller_open_order_claims",
    [
      open(orders.interrupted[0], sellers.released),
      open(orders.none[0], sellers.released, { status: "released", released_at: ago(hour) }),
    ],
  ],
] as const satisfies readonly (readonly [string, readonly Row[]])[];

export async function seedOrderingCheckout(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const db = api.pools.ordering;
    const ofCheckout = (n: number) => ({ sourceReferenceId: source(n) });
    for (const n of orders.made) await tell(db, streamOf(n), [created(n, ofCheckout(checkouts.made))]);
    const [first, second] = orders.finished;
    await tell(db, streamOf(first), [created(first, ofCheckout(checkouts.finished))]);
    await tell(db, streamOf(second), [created(second, ofCheckout(checkouts.finished)), cancelled(second)]);
    await tell(db, streamOf(orders.inPart[0]), [created(orders.inPart[0], ofCheckout(checkouts.inPart))]);
    // It was told of when the interrupted order was claimed.
    await tell(db, `ordering.seller-capacity-${sellers.released}`, [
      ["ordering.seller-capacity.reached", { accountId: sellers.released }],
    ]);
    await api.sync("ordering");
    await seedTables(db);
    await seedHolds(api.pools.checkout);
    return { callers, secrets: [...tokens, buyer.name, buyer.line1, buyer.email] };
  } finally {
    await api.close();
  }
}

async function seedTables(db: PgTransactionalPool) {
  for (const [table, row] of listings) await insert(db, table, row);
  for (const [table, rows] of tables) for (const row of rows) await insert(db, table, row);
  await db.query("UPDATE ordering_listing_quantity_start SET ready_at = $1", [ago(hour)]);
}

async function seedHolds(db: PgTransactionalPool) {
  const { holds, expired, ended, ofAnother, boughtNow, holdsOfDay, holdsMost, ofGuest } = checkouts;
  const of = (n: number, thing: Thing, quantity: number) => ({
    holdId: id("hld", 800 + n),
    inventoryItemId: item(thing),
    listingId: offer(thing),
    quantity,
  });
  for (const [n, events] of [
    [holds, holding(holds)],
    [holdsOfDay, holding(holdsOfDay, of(4, "heldOfDay", 2))],
    [holdsMost, holding(holdsMost, of(5, "heldMost", 2))],
    [ofGuest, holding(ofGuest, of(6, "heldByGuest", 1), "cart", guest)],
    [expired, holding(expired, { expiresAt: ago(hour) })],
    [
      ended,
      [
        ...holding(ended),
        [
          "checkout.session.cancelled",
          { sessionId: source(ended), cancelledAt: ago(hour), releasedReservationIds: [id("hld", 801)] },
        ],
      ],
    ],
    [ofAnother, holding(ofAnother, {}, "cart", accounts.recovery)],
    [boughtNow, holding(boughtNow, {}, "buy-now")],
  ] as const satisfies readonly (readonly [number, readonly Event[]])[])
    await tell(db, `checkout.session-${source(n)}`, events);
}

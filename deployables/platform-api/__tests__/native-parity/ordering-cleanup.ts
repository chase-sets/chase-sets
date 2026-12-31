import type { JsonValue } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { created, tell, type Event } from "./ordering-writes-fixtures";
import { purchase } from "./ordering-reads";

type Data = Readonly<Record<string, JsonValue>>;
type Report = Readonly<{ state: string; holdCounts: Readonly<{ total: number }> }>;
type Context = "ordering" | "inventory";

/** These orders are of nothing else here. */
const first = 7_000;
const windowOpenedAt = "2026-08-01T00:00:00Z";
const at = "2026-08-22T12:00:00.000Z";
const orderOf = (n: number) => id("ord", first + n);
const requestOf = (n: number, of: number) => id("rsv", (first + n) * 1_000 + of);
const holdOf = (n: number, of: number) => id("hld", (first + n) * 1_000 + of);
const request = (n: number, of: number) => ({
  reservationRequestId: requestOf(n, of),
  inventoryItemId: id("inv", first + n),
  sellerAccountId: accounts.stranger,
  quantity: of,
});
const orderStream = (n: number) => `ordering.order-${orderOf(n)}`;
const reservationStream = (n: number, of: number) => `inventory.reservation-${requestOf(n, of)}`;
const holdStream = (n: number, of: number) => `inventory.hold-${holdOf(n, of)}`;

const made = (n: number, count = 1, more: Data = {}): Event =>
  created(first + n, { reservationRequests: Array.from({ length: count }, (_, of) => request(n, of + 1)), ...more });
const orderEvent = (n: number, kind: string, more: Data = {}): Event => [
  `ordering.order.${kind}`,
  { orderId: orderOf(n), ...more },
];
const confirmed = (n: number, of = 1) =>
  orderEvent(n, "reservation-confirmed", { ...request(n, of), holdId: holdOf(n, of), confirmedAt: at });
const rejected = (n: number, of = 1) =>
  orderEvent(n, "reservation-rejected", { ...request(n, of), reason: "gone", rejectedAt: at });
const pending = (n: number) => orderEvent(n, "pending-payment-recorded", { pendingPaymentAt: at });
const ready = (n: number) => orderEvent(n, "ready-for-fulfillment-recorded", { readyForFulfillmentAt: at });
/** `what` says of each request what the order was told of it. */
const cancelled = (n: number, what: readonly ("pending" | "confirmed" | "rejected")[], more: Data = {}) =>
  orderEvent(n, "cancelled", {
    cancelledAt: at,
    reason: "buyer-cancelled",
    reservationRequests: what.map((status, of) => ({
      ...request(n, of + 1),
      status,
      holdId: status === "confirmed" ? holdOf(n, of + 1) : null,
      rejectionReason: status === "rejected" ? "gone" : null,
      releasedAt: null,
    })),
    ...more,
  });

const reserved = (n: number, of = 1, more: Data = {}): Event => [
  "inventory.reservation.confirmed",
  { ...request(n, of), orderId: orderOf(n), holdId: holdOf(n, of), confirmedAt: at, ...more },
];
const refused = (n: number, of = 1): Event => [
  "inventory.reservation.rejected",
  { ...request(n, of), orderId: orderOf(n), reason: "gone", rejectedAt: at },
];
const unreserved = (n: number, releaseReason: string): Event => [
  "inventory.reservation.released",
  { ...request(n, 1), orderId: orderOf(n), holdId: holdOf(n, 1), releasedAt: at, releaseReason },
];
const sourceRef = (n: number, of: number) => ({ orderId: orderOf(n), reservationRequestId: requestOf(n, of) });
const holdEvent = (n: number, of: number, kind: string, more: Data = {}): Event => [
  `inventory.hold.${kind}`,
  { holdId: holdOf(n, of), accountId: accounts.stranger, itemId: id("inv", first + n), ...more },
];
const placed = (n: number, of = 1, more: Data = {}) =>
  holdEvent(n, of, "placed", { quantity: of, purpose: "order", sourceRef: sourceRef(n, of), ...more });
/** Inventory stores one only beside the event of its item. */
const consumed = (n: number, of = 1): Event => {
  const [kind, data] = holdEvent(n, of, "consumed");
  const pairedStreamId = `inventory.item-${id("inv", first + n)}`;
  const inventoryConsumptionPair = { pairId: `pair-${n}-${of}`, pairedStreamId, pairedStreamVersion: "2" };
  return [kind, data, { inventoryConsumptionPair }];
};
const released = (n: number, of = 1, releaseReason = "order-cancelled") =>
  holdEvent(n, of, "released", { releaseReason, releasedAt: at });

/** What one order is, on both sides, and what is told of it. Null: that something of it is not as it must be. */
type Case = Readonly<{
  name: string;
  state: string | null;
  /** How many holds are told, where that is not one or none. */
  holds?: number;
  order: (n: number) => readonly Event[];
  stock?: (n: number) => Readonly<Record<string, readonly Event[]>>;
  /** What is changed of what was stored. */
  change?: (n: number) => readonly (readonly [Context, sql: string, values: readonly unknown[]])[];
}>;
const one = (reservation: (n: number) => readonly Event[], hold: (n: number) => readonly Event[]) => (n: number) => ({
  [reservationStream(n, 1)]: reservation(n),
  [holdStream(n, 1)]: hold(n),
});
const held = one(
  (n) => [reserved(n)],
  (n) => [placed(n)],
);
const over = (n: number) => [made(n), confirmed(n), cancelled(n, ["confirmed"])];
const timed = (context: Context, stream: string, version: number, time: string) =>
  [
    context,
    "UPDATE event_store_events SET recorded_at = $1 WHERE stream_id = $2 AND stream_version = $3",
    [time, stream, version],
  ] as const;
/** The hold was given back this long after the order's third event. */
const apart = (seconds: string) => (n: number) => [
  timed("ordering", orderStream(n), 3, "2030-01-01T00:00:01.000Z"),
  timed("inventory", holdStream(n, 1), 2, `2030-01-01T00:00:${seconds}Z`),
];
const givenBack = (reason?: string) =>
  one(
    (n) => [reserved(n)],
    (n) => [placed(n), released(n, 1, reason)],
  );
const most = 64;
const many = (count: number, of: (n: number, of: number) => readonly [string, readonly Event[]]) => (n: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => of(n, index + 1)));

const cases: readonly Case[] = [
  { name: "one that waits for its stock", state: "live-cancelable", order: (n) => [made(n)] },
  {
    name: "one that waits for its payment",
    state: "live-cancelable",
    order: (n) => [
      made(n, 2),
      orderEvent(n, "line-item-amounts-published", {
        lineItems: [{ lineId: id("oln", (first + n) * 10 + 1), amount: "20.00" }],
      }),
      confirmed(n),
      rejected(n, 2),
      pending(n),
    ],
  },
  {
    name: "one that is paid",
    state: "captured-remedy-required",
    order: (n) => [made(n), confirmed(n), pending(n), ready(n)],
  },
  {
    name: "one that was cancelled after it was paid",
    state: "captured-remedy-required",
    order: (n) => [
      made(n),
      confirmed(n),
      pending(n),
      ready(n),
      cancelled(n, ["confirmed"], { statusBeforeCancellation: "ready-for-fulfillment" }),
    ],
  },
  { name: "one whose stock is still held", state: "cancelled-release-pending", order: over, stock: held },
  {
    name: "one whose stock was given back",
    state: "cleanup-complete",
    order: (n) => [
      ...over(n),
      orderEvent(n, "reservation-released", { reservationRequestId: requestOf(n, 1), holdId: holdOf(n, 1) }),
    ],
    stock: one(
      (n) => [reserved(n), unreserved(n, "order-cancelled")],
      (n) => [placed(n), released(n)],
    ),
    change: apart("01.000"),
  },
  {
    name: "one that ran out of time",
    state: "cleanup-complete",
    order: (n) => [
      made(n),
      confirmed(n),
      cancelled(n, ["confirmed"], { reason: "payment-deadline", buyerAccountId: accounts.owner }),
    ],
    stock: givenBack("payment-deadline"),
    change: apart("02.000"),
  },
  {
    name: "stock given back before the order was cancelled",
    state: "cancelled-cleanup-blocked",
    order: over,
    stock: givenBack(),
    change: apart("00.999"),
  },
  {
    name: "stock given back for something else",
    state: "cancelled-cleanup-blocked",
    order: over,
    stock: givenBack("payment-deadline"),
    change: apart("02.000"),
  },
  ...(
    [
      ["consumed", consumed],
      ["expired", (n: number) => holdEvent(n, 1, "expired")],
    ] as const
  ).map(([kind, end]) => ({
    name: `stock that was ${kind}`,
    state: "cancelled-cleanup-blocked",
    order: over,
    stock: one(
      (n) => [reserved(n)],
      (n) => [placed(n), end(n)],
    ),
  })),
  {
    name: "one that never had stock",
    state: "cleanup-complete",
    order: (n) => [made(n), rejected(n), cancelled(n, ["rejected"])],
    stock: (n) => ({ [reservationStream(n, 1)]: [refused(n)] }),
  },
  {
    name: "stock the order was not told of",
    state: "cancelled-release-pending",
    order: (n) => [made(n), cancelled(n, ["pending"], { statusBeforeCancellation: "pending-reservation" })],
    stock: held,
  },
  {
    name: "stock a checkout held first",
    state: "cancelled-release-pending",
    order: over,
    stock: one(
      (n) => [reserved(n)],
      (n) => [
        placed(n, 1, { purpose: "checkout", sourceRef: { checkoutSessionId: "chk_1" } }),
        holdEvent(n, 1, "extended", { extensionCount: 1 }),
        holdEvent(n, 1, "extended", { extensionCount: 2 }),
        holdEvent(n, 1, "converted", { purpose: "order", sourceRef: sourceRef(n, 1) }),
      ],
    ),
  },
  {
    name: "one of several, some held and one used",
    state: "cancelled-cleanup-blocked",
    order: (n) => [
      made(n, 3),
      rejected(n, 2),
      confirmed(n, 3),
      confirmed(n),
      cancelled(n, ["confirmed", "rejected", "confirmed"]),
    ],
    stock: (n) => ({
      ...held(n),
      [reservationStream(n, 2)]: [refused(n, 2)],
      [reservationStream(n, 3)]: [reserved(n, 3)],
      [holdStream(n, 3)]: [placed(n, 3), consumed(n, 3)],
    }),
  },
  {
    name: "as many as there may be",
    state: "cancelled-release-pending",
    holds: most,
    order: (n) => [made(n, most), cancelled(n, Array<"pending">(most).fill("pending"))],
    stock: (n) => ({
      ...many(most, (n, of) => [reservationStream(n, of), [reserved(n, of)]])(n),
      ...many(most, (n, of) => [holdStream(n, of), [placed(n, of)]])(n),
    }),
  },
  { name: "one more than there may be", state: null, order: (n) => [made(n, most + 1)] },
  { name: "stock nobody knows", state: null, order: over },
  {
    name: "a hold without a history",
    state: null,
    order: over,
    stock: one(
      (n) => [reserved(n)],
      () => [],
    ),
  },
  {
    name: "a reservation that says otherwise than the order",
    state: null,
    order: (n) => [made(n), rejected(n), cancelled(n, ["rejected"])],
    stock: held,
  },
  {
    name: "a reservation of another hold",
    state: null,
    order: over,
    stock: one(
      (n) => [reserved(n, 1, { holdId: holdOf(n, 9) })],
      (n) => [placed(n)],
    ),
  },
  {
    name: "a reservation given back for something else",
    state: null,
    order: over,
    stock: one(
      (n) => [reserved(n), unreserved(n, "hold-collision")],
      (n) => [placed(n), released(n)],
    ),
  },
  {
    name: "a hold the order knows nothing of",
    state: null,
    order: over,
    stock: (n) => ({ ...held(n), [holdStream(n, 2)]: [placed(n, 2)] }),
  },
  {
    name: "a hold of another quantity",
    state: null,
    order: over,
    stock: one(
      (n) => [reserved(n)],
      (n) => [placed(n, 1, { quantity: 2 })],
    ),
  },
  {
    name: "a hold that goes on after its end",
    state: null,
    order: over,
    stock: one(
      (n) => [reserved(n)],
      (n) => [placed(n), released(n), consumed(n)],
    ),
  },
  {
    name: "stock of another tenant",
    state: null,
    order: over,
    stock: held,
    change: (n) => [
      ["inventory", "UPDATE event_store_events SET tenant_id = 'tnt_other' WHERE stream_id = $1", [holdStream(n, 1)]],
    ],
  },
  {
    name: "a history with a hole",
    state: null,
    order: (n) => [made(n), confirmed(n), pending(n)],
    change: (n) => [
      [
        "ordering",
        "UPDATE event_store_events SET stream_version = 9 WHERE stream_id = $1 AND stream_version = 3",
        [orderStream(n)],
      ],
    ],
  },
  { name: "a cancellation that says otherwise", state: null, order: (n) => [made(n), cancelled(n, ["confirmed"])] },
  {
    name: "a cancellation from another state",
    state: null,
    order: (n) => [made(n), cancelled(n, ["pending"], { statusBeforeCancellation: "pending-payment" })],
  },
  { name: "what nobody writes", state: null, order: (n) => [made(n), orderEvent(n, "parity-noted")] },
  { name: "an order without lines", state: null, order: (n) => [made(n, 1, { lines: [] })] },
];

const asking = ({ at }: Bench, n: number, body: unknown = { windowOpenedAt }, caller: CallerName = "owner"): Ask =>
  at(`${purchase(first + n)}/cleanup-authority`, caller, { method: "POST", body });

/** What is told of each, which only whole histories can say. */
export async function cleanups(bench: Bench) {
  const { compare, databases } = bench;
  // Inventory's first events were seeded with positions of their own.
  for (const side of sides)
    await databases
      .on(side, "inventory")
      .query(
        "SELECT setval('event_store_events_global_position_seq', (SELECT max(global_position) FROM event_store_events))",
      );
  for (const [n, { name, state, holds, order, stock, change }] of cases.entries()) {
    for (const side of sides) {
      await tell(databases.on(side, "ordering"), orderStream(n), order(n));
      for (const [stream, events] of Object.entries(stock?.(n) ?? {}))
        if (events.length > 0) await tell(databases.on(side, "inventory"), stream, events);
      for (const [context, sql, values] of change?.(n) ?? []) {
        const { rowCount } = await databases.on(side, context).query(sql, [...values]);
        compare.note(`${name}: what was changed`, rowCount ? null : "nothing");
      }
    }
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(name, state === null ? 409 : 200, asking(bench, n), { door });
      if (state === null) continue;
      const told = native.json<Report>();
      compare.note(name, told.state === state ? null : `is ${told.state}`);
      if (holds !== undefined)
        compare.note(name, told.holdCounts.total === holds ? null : `counts ${told.holdCounts.total}`);
    }
  }
}

/** Who may ask, and for what. */
export async function cleanupRefusals(bench: Bench) {
  const { compare } = bench;
  await everyCaller(bench, "orders.view", [
    ["POST", `${purchase(9_999)}/cleanup-authority`, 404, { body: { windowOpenedAt } }],
    ["POST", `${purchase(9_999)}/cleanup-authority`, 400],
  ]);
  await compare.same("of its seller", 404, asking(bench, 0, { windowOpenedAt }, "stranger"));
  await compare.same(
    "by a name of blanks",
    400,
    bench.at("/account/purchases/%20/cleanup-authority", "owner", {
      method: "POST",
      body: { windowOpenedAt },
    }),
  );
  for (const [body, status] of [
    [{ windowOpenedAt: "2026-08-01T00:00:00.123456789Z" }, 200],
    [{ windowOpenedAt: "0000-02-29T00:00:00Z" }, 200],
    // The order was made before.
    [{ windowOpenedAt: "9999-12-31T23:59:59Z" }, 409],
    [undefined, 400],
    ["{", 400],
    ["null", 400],
    [[windowOpenedAt], 400],
    [{ windowOpenedAt, orderId: orderOf(0) }, 400],
    [{ windowOpenedAt: null }, 400],
    [{ windowOpenedAt: 1 }, 400],
    [{ windowOpenedAt: "" }, 400],
    [{ windowOpenedAt: "2026-08-01" }, 400],
    [{ windowOpenedAt: "2026-08-01T00:00:00+00:00" }, 400],
    [{ windowOpenedAt: "2026-08-01T00:00:00.1234567890Z" }, 400],
    [{ windowOpenedAt: "2026-02-29T00:00:00Z" }, 400],
    [{ windowOpenedAt: "2026-08-01T24:00:00Z" }, 400],
    [{ windowOpenedAt: "2026-08-01T00:00:00Z " }, 400],
  ] as const)
    await compare.same(
      `when: ${JSON.stringify(body)}`,
      status,
      bench.at(`${purchase(first)}/cleanup-authority`, "owner", {
        method: "POST",
        ...(body === undefined ? {} : { body }),
      }),
    );
}

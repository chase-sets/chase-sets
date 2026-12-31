import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { agents } from "./marketplace-offers";
import type { Row } from "./marketplace-words";
import { expected, unread } from "./payments-reads";
import { ago, day, hour, minute } from "./times";

/** What was counted of the owner is of now, and of the stranger so old that it is counted again. */
const { owner, stranger, recovery } = accounts;

/** Sellers nobody signs in as, by what is special about each. */
const sellers = {
  /** One short of the least count of each kind. */
  few: id("acc", 60),
  /** Just past what each rate may be. */
  worse: id("acc", 61),
  unrated: id("acc", 62),
  /** A rate no number holds. */
  odd: id("acc", 63),
  /** Too old, with nothing left to count. */
  idle: id("acc", 64),
} as const;

const counted = (account: string, change: Row = {}): Row => ({
  seller_account_id: account,
  window_days: 90,
  orders_created_count: 20,
  seller_cancelled_count: 1,
  cancellation_rate: "0.05",
  shipments_dispatched_count: 10,
  shipments_on_time_count: 9,
  on_time_shipment_rate: "0.9",
  disputes_resolved_count: 3,
  disputes_against_seller_count: 2,
  dispute_rate: "0.02",
  missing_responsibility_count: 1,
  computed_at: ago(hour),
  updated_at: ago(2 * hour),
  ...change,
});
const summaries: readonly Row[] = [
  counted(owner),
  counted(stranger, { computed_at: ago(91 * day), updated_at: "2026-09-01T00:00:00Z" }),
  counted(sellers.few, { orders_created_count: 9, shipments_dispatched_count: 9 }),
  counted(sellers.worse, { cancellation_rate: "0.0501", on_time_shipment_rate: "0.8999", dispute_rate: "0.0201" }),
  counted(sellers.unrated, { cancellation_rate: null, on_time_shipment_rate: null, dispute_rate: null }),
  counted(sellers.odd, { cancellation_rate: "NaN", on_time_shipment_rate: "NaN", dispute_rate: "NaN" }),
  counted(sellers.idle, { computed_at: ago(91 * day) }),
];

/** Orders of the stranger, by how old each is in days, and what became of it. */
const orders: readonly Row[] = [
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 40, 41, 89].map((age) => ({ age })),
  { age: 10, reason: "seller-cancelled" },
  { age: 42, reason: "seller-cancelled" },
  { age: 11, reason: "buyer-cancelled" },
  { age: 91 },
  { age: 95, reason: "seller-cancelled" },
].map(({ age, reason }: Readonly<{ age: number; reason?: string }>) => ({
  order_id: id("ord", 1_100 + age),
  seller_account_id: stranger,
  created_at: ago(age * day),
  ready_for_fulfillment_at: age === 9 ? null : ago(age * day - hour),
  cancelled_at: reason ? ago(age * day - hour) : null,
  cancellation_reason: reason ?? null,
  updated_at: ago(hour),
}));
/** Shipments of those orders, by the hours each took to be sent. One is of an order nobody knows. */
const shipments: readonly Row[] = (
  [
    [1, 20],
    [2, 24],
    [3, 25],
    [4, 47],
    [5, 48],
    [6, 49],
    [7, null],
    [9, 1],
    [12, 1],
    [40, 1],
    [91, 1],
  ] as const
).map(([age, hours]) => ({
  shipment_id: id("shp", 1_100 + age),
  order_id: id("ord", 1_100 + age),
  seller_account_id: stranger,
  created_at: ago(age * day),
  dispatched_at: hours === null ? null : ago(age * day - hour - hours * hour),
  updated_at: ago(hour),
}));
const requests: readonly Row[] = (
  [
    [1, 1, "seller"],
    [2, 1, "seller"],
    [3, 2, "carrier"],
    [4, 3, null],
    [5, 40, "seller"],
    [6, 95, "seller"],
  ] as const
).map(([n, age, responsibility]) => ({
  support_request_id: id("srq", n),
  order_id: id("ord", 1_100 + age),
  seller_account_id: stranger,
  responsibility,
  resolved_at: ago(age * day),
  updated_at: ago(hour),
}));

/** What disputes of their payments changed: two sent late were held until then, and one was cancelled while it was. */
const disputed = (age: number, n: number, state: string, from: number | null, until: number | null): Row => ({
  order_id: id("ord", 1_100 + age),
  provider_dispute_id: `dp_${age}_${n}`,
  state,
  disputed_at: from === null ? null : ago(from),
  reported_at: ago(hour),
  ended_at: until === null ? null : ago(until),
});
const disputes: readonly Row[] = [
  disputed(5, 1, "won", 5 * day, 4 * day - 2 * hour),
  disputed(6, 1, "won", 6 * day, 5 * day),
  // An inquiry holds nothing, one that is lost gives no more time, and neither does one that ended after it was sent.
  disputed(4, 1, "won", null, 3 * day),
  disputed(3, 1, "lost", 3 * day, 2 * day),
  disputed(41, 1, "won", 41 * day, 39 * day),
  // The seller cancelled one while a dispute held it, and another after that was won.
  disputed(10, 1, "open", 10 * day, null),
  disputed(42, 1, "won", 42 * day, 42 * day - minute),
];

export async function seedMetrics(db: PgTransactionalPool) {
  for (const [table, rows] of [
    ["marketplace_seller_metrics_summary_pages", summaries],
    ["marketplace_seller_metrics_order_sources", orders],
    ["marketplace_seller_metrics_shipment_sources", shipments],
    ["marketplace_seller_metrics_support_request_sources", requests],
    ["marketplace_seller_metrics_payment_disputes", disputes],
  ] as const)
    for (const row of rows) await insert(db, table, row);
}

export const metrics = "/account/seller-metrics";
export const chips = (account: string) => `/accounts/${account}/behavioral-metrics-chips`;

const policyKey = "marketplace.seller-behavioral-metrics";
const policy = (change: Row = {}): Row => ({
  windowDays: 30,
  minDisplayOrderCount: 10,
  dispatchWindowHours: 24,
  buyerFacingChipsEnabled: true,
  ...change,
});

type Own = Readonly<Record<string, string | number | null>>;
type Chips = Readonly<{
  shipsOnTime: boolean | null;
  lowCancellationRate: boolean | null;
  lowDisputeRate: boolean | null;
}>;

/** How a seller does, to the seller and to a buyer, under each policy there can be. */
export async function sellerMetrics(bench: Bench) {
  const { compare, at } = bench;
  /** Orders, those the seller cancelled, shipments, those on time, and orders the seller was at fault in. */
  const own = async (when: string, caller: "owner" | "viewer" | "stranger" | "recovery", right: unknown) => {
    const { native } = await compare.same(`the metrics of ${caller} ${when}`, 200, at(metrics, caller));
    const told = () => {
      const one = native.json<Own>();
      return [
        one.window_days,
        one.orders_created_count,
        one.cancellation_rate,
        one.shipments_dispatched_count,
        one.on_time_shipment_rate,
        one.disputes_against_seller_count,
        one.dispute_rate,
        one.missing_responsibility_count,
      ];
    };
    expected(bench, `the metrics of ${caller} ${when}`, native, told, right);
  };
  const shown = async (when: string, account: string, right: readonly (boolean | null)[]) => {
    const name = `what a buyer is told of ${account} ${when}`;
    const { native } = await compare.same(name, 200, at(chips(account), "nobody"));
    const told = () => {
      const { shipsOnTime, lowCancellationRate, lowDisputeRate } = native.json<Chips>();
      return [shipsOnTime, lowCancellationRate, lowDisputeRate];
    };
    expected(bench, name, native, told, right);
  };
  const nothing = [null, null, null];
  const everyone = [owner, stranger, recovery, "nobody", "%20a%22%F0%9F%90%89", ...Object.values(sellers)];

  // Without a policy the one compiled in counts, which shows a buyer nothing.
  for (const caller of ["owner", "viewer"] as const)
    await own("by the policy compiled in", caller, [90, 20, "0.0500", 10, "0.9000", 2, "0.0200", 1]);
  await own("by the policy compiled in", "stranger", [90, 15, "0.0667", 9, "0.7778", 2, "0.1333", 1]);
  await own("by the policy compiled in", "recovery", [0, 0, null, 0, null, 0, null, 0]);
  for (const account of everyone) await shown("by the policy compiled in", account, nothing);

  await inForce(bench, policyKey, policy());
  await own("under a shorter policy", "owner", [90, 20, "0.0500", 10, "0.9000", 2, "0.0200", 1]);
  await own("under a shorter policy", "stranger", [30, 11, "0.0000", 8, "0.3750", 1, "0.0909", 1]);
  for (const [account, right] of [
    [owner, [true, true, true]],
    [stranger, [null, true, false]],
    [recovery, nothing],
    ["nobody", nothing],
    [sellers.few, nothing],
    [sellers.worse, [false, false, false]],
    [sellers.unrated, nothing],
    [sellers.odd, [false, false, false]],
    [sellers.idle, nothing],
  ] as const)
    await shown("under a shorter policy", account, right);

  await inForce(bench, policyKey, policy({ minDisplayOrderCount: 1 }));
  await shown("with a least of one", sellers.few, [true, true, true]);
  await shown("with a least of one", stranger, [false, true, false]);
  await inForce(bench, policyKey, policy({ minDisplayOrderCount: 1_000 }));
  for (const account of everyone) await shown("with a least of a thousand", account, nothing);
  await inForce(bench, policyKey, policy({ buyerFacingChipsEnabled: false }));
  for (const account of everyone) await shown("while buyers are told nothing", account, nothing);
  await own("while buyers are told nothing", "stranger", [30, 11, "0.0000", 8, "0.3750", 1, "0.0909", 1]);

  // Of a policy that cannot be read only what was counted already is told.
  for (const [name, value, typescript] of [
    ["that is empty", {}, 500],
    ["that is no object", [], 500],
    ["of too few days", policy({ windowDays: 6 }), 500],
    ["that says neither", policy({ buyerFacingChipsEnabled: "true" }), 500],
    // No command stores a number as text.
    ["with a number as text", policy({ minDisplayOrderCount: "10" }), 200],
  ] as const) {
    await inForce(bench, policyKey, value);
    await own(`under a policy ${name}`, "owner", [90, 20, "0.0500", 10, "0.9000", 2, "0.0200", 1]);
    await unread(bench, `metrics under a policy ${name}`, at(metrics, "stranger"), typescript);
    await unread(bench, `chips under a policy ${name}`, at(chips(owner), "nobody"), typescript);
  }
  await inForce(bench, policyKey, null);

  // A time the database writes as text is told as it is.
  for (const time of ["infinity", "0099-12-31T23:59:59.999999Z"]) {
    await everywhere(
      bench,
      "UPDATE marketplace_seller_metrics_summary_pages SET updated_at = $1 WHERE seller_account_id = $2",
      [time, owner],
    );
    await own(`written at ${time}`, "owner", [90, 20, "0.0500", 10, "0.9000", 2, "0.0200", 1]);
  }

  await everyCaller(bench, "listings.view", [
    ["GET", metrics, 200],
    ["GET", chips(owner), 200, { needs: "nothing" }],
  ]);
  for (const [name, status] of [
    ["offers", 403],
    ["listings", 200],
    ["both", 200],
  ] as const) {
    const headers = { authorization: `Bearer ${agents[name].secret}` };
    await compare.same(`the metrics by an agent of ${name}`, status, at(metrics, "nobody", { headers }));
    await compare.same(`the chips by an agent of ${name}`, 200, at(chips(owner), "nobody", { headers }));
  }
}

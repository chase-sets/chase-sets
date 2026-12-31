import type { PlatformApiContextName } from "../../src/config";
import { everyCaller, type Bench } from "./bench";
import { insert, refusal, type CallerName } from "./callers";
import { readable, type Answer } from "./compare";
import { sides } from "./databases";
import { after, applied } from "./freshness";
import { noted } from "./platform-operations-fixtures";
import {
  confirmations,
  dispute,
  late,
  orders,
  schedule,
  schedules,
  signal,
  ulid,
  unsent,
  warned,
} from "./platform-reads-fixtures";
import { ago, day, hour, minute } from "./times";

const operator: CallerName = "platform admin";
const own = "platform-operations";
const paths = {
  sales: "/insights/ops/summary",
  series: "/insights/ops/series",
  economics: "/insights/offer-economics/summary",
  lookup: "/support-reference-lookup",
  attention: "/operations-attention",
} as const;
const november = "from=2025-11-01&to=2025-11-30";

type Queue = Readonly<{
  items: readonly Readonly<{ id: string; source: string; severity: string; summary: Readonly<{ code: string }> }>[];
  sources: readonly Readonly<{ id: string; status: string; total: number | "unknown" }>[];
  degraded: boolean;
}>;

/** What an answer says of a source that failed is each host's own. */
const withoutReasons = ({ text }: Answer) =>
  readable(text).replace(/"reason":"(?:[^"\\]|\\.)*"/gu, '"reason":"some reason"');

const both = ({ databases }: Bench, context: PlatformApiContextName, sql: string, params?: readonly unknown[]) =>
  Promise.all(sides.map((side) => databases.on(side, context).query(sql, params)));

/** Does something while a table has another name, so that nobody finds it. */
async function without(bench: Bench, context: PlatformApiContextName, table: string, during: () => Promise<unknown>) {
  await both(bench, context, `ALTER TABLE ${table} RENAME TO put_away`);
  try {
    await during();
  } finally {
    await both(bench, context, `ALTER TABLE put_away RENAME TO ${table}`);
  }
}

async function queue(bench: Bench, name: string, caller: CallerName = operator) {
  const { typescript } = await bench.compare.same(name, 200, bench.at(paths.attention, caller), {
    told: withoutReasons,
  });
  return typescript.json<Queue>();
}

/** What a phase is about must be there, on the side that is the measure. */
const expected = (bench: Bench, name: string, told: unknown, right: unknown) =>
  bench.compare.note(name, JSON.stringify(told) === JSON.stringify(right) ? null : JSON.stringify(told));

export async function insights(bench: Bench) {
  const { compare, at } = bench;
  for (const path of [paths.sales, paths.series, paths.economics])
    for (const query of [
      "",
      november,
      "from=2025-11-10&to=2025-11-10",
      "from=2025-12-01&to=2025-11-01",
      "to=2025-11-30",
      "from=2025-11-20",
      "from=2020-01-01&to=2020-02-29",
      "to=1000-01-01",
      `${november}&from=2025-11-20&granularity=weekly&granularity=monthly`,
    ])
      await compare.same(`${path} by ${query}`, 200, at(`${path}?${query}`, operator));
  for (const path of [paths.sales, paths.series, paths.economics])
    for (const query of [
      "to=2025-02-29",
      "to=2025-13-01",
      "from=2025-11-31",
      "from=",
      "to=",
      "to=2025-1-01",
      "to=0999-12-31",
      "to=2025-11-01T00:00:00Z",
      "from=yesterday&to=2025-11-30",
      "to=%2025-11-01",
    ])
      await compare.same(`${path} by ${query}`, 400, at(`${path}?${query}`, operator));
  for (const limit of ["1", "3", "10", "100", "1e400"])
    await compare.same(`the ${limit} best`, 200, at(`${paths.sales}?${november}&limit=${limit}`, operator));
  for (const limit of ["ten", "2.5"])
    await compare.alone(
      `a limit of ${limit}`,
      "native",
      at(`${paths.sales}?${november}&limit=${limit}`, operator),
      "front",
      400,
    );
  for (const granularity of ["daily", "weekly", "monthly", "yearly", "Weekly", ""])
    for (const query of ["", `&${november}`, "&from=2025-10-01&to=2026-01-31"])
      await compare.same(
        `the series by ${granularity}${query}`,
        200,
        at(`${paths.series}?granularity=${granularity}${query}`, operator),
      );
  for (const type of ["all", "business", "", "none"])
    await compare.same(
      `the economics of ${type}`,
      200,
      at(`${paths.economics}?${november}&accountType=${type}`, operator),
    );

  type Sales = Readonly<{ summary: Readonly<{ tradeCount: number }>; topCatalogItems: readonly unknown[] }>;
  const { typescript } = await compare.same("sold", 200, at(`${paths.sales}?${november}`, operator));
  const { summary, topCatalogItems } = typescript.json<Sales>();
  expected(bench, "how much is sold", [summary.tradeCount, topCatalogItems.length], [29, 10]);
  type Economics = Readonly<{ snapshot: Readonly<Record<string, unknown>> }>;
  const answers = await compare.same("not charged", 200, at(`${paths.economics}?${november}`, operator));
  const { listingsCreatedCount, lockedSellerAccountCount, standardFeePercentageBps } =
    answers.typescript.json<Economics>().snapshot;
  expected(
    bench,
    "how much is not charged",
    [listingsCreatedCount, lockedSellerAccountCount, standardFeePercentageBps],
    [10, 2, 650],
  );
}

/** Two fees at once, none at all, and tables nobody finds. */
export async function terms(bench: Bench) {
  const { compare, at, databases } = bench;
  const ask = at(`${paths.economics}?${november}`, operator);
  for (const side of sides)
    await insert(databases.on(side, "commercial-terms"), "platform_policy_documents", schedule("cts_second"));
  await compare.same("two fees at once", 400, ask);
  await both(bench, "commercial-terms", "DELETE FROM platform_policy_documents WHERE document_id = 'cts_second'");
  for (const [name, value] of [
    ["a fee without a name", { marketplaceSalesFeePercentageBps: 0, marketplaceSalesFeeFixedAmount: "1.005" }],
    ["a fee in texts", { label: "", marketplaceSalesFeePercentageBps: "325", marketplaceSalesFeeFixedAmount: 0.5 }],
  ] as const) {
    await both(
      bench,
      "commercial-terms",
      "UPDATE platform_policy_documents SET value = $1 WHERE document_id = 'cts_now'",
      [JSON.stringify(value)],
    );
    await compare.same(name, 200, ask);
  }
  await both(bench, "commercial-terms", "DELETE FROM platform_policy_documents WHERE policy_key = $1", [schedules]);
  await compare.same("no fee", 200, ask);
  for (const [context, table, those] of [
    ["pricing", "pricing_market_trades", [paths.sales, paths.economics]],
    ["pricing", "pricing_platform_daily_rollups", [paths.series]],
    ["marketplace", "marketplace_listing_pages", [paths.economics]],
    ["commercial-terms", "platform_policy_documents", [paths.economics]],
    ["settlement", "settlement_protection_reserve_facts", [paths.economics]],
  ] as const)
    await without(bench, context, table, async () => {
      for (const path of those) await compare.same(`${path} without ${table}`, 500, at(path, operator));
    });
}

export async function references(bench: Bench) {
  const { compare, at } = bench;
  const found = async (reference: string, status: 200 | 400 | 404 | 500) =>
    compare.same(`the reference ${reference}`, status, at(`${paths.lookup}/${reference}`, operator));
  for (const reference of [
    "ORD-L1",
    "ord-l1",
    "ordl1",
    "%20ORD-L1%20",
    "ORD-A1_B2",
    "ord_L1",
    "ord_%20l1",
    "ORD_L2",
    "SHP-01ABC",
    "shp_01abc",
    "shp_%C3%9F",
    "PYO-01ABC",
    "pyo_nameless",
    "SUP-00000001",
    "SUP_%25%5C50",
    "WAD-01ABC",
    "wad_01abc",
    "CSG-WAITS",
    "csgwaits",
    "CSG-WAITSGROUP",
    "CSG-ORDERED",
    "CSG-OFFERED",
    "CSG-BLANK",
    "CSG-TWICE",
  ])
    await found(reference, reference.startsWith("SUP_") ? 404 : 200);
  for (const [confirmation] of confirmations) await found(`cs-sl-${confirmation}`, 200);
  await found(`CSSL${ulid}`, 404);
  for (const reference of [
    "none",
    "ORD-",
    "ord_",
    "ord_%20",
    "ord_none",
    "acc_L1",
    "PYO-",
    "PYO-NONE",
    "CSG-LIST",
    "CSG-NONE",
    "CS-SL-none",
    "CS-SL-a.b",
    `CS-SL-${"a".repeat(81)}`,
  ])
    await found(reference, 404);
  // The host leaves a path it could read otherwise than the TypeScript API to that.
  for (const [reference, status] of [
    ["ORD-L1%0A2", 404],
    ["ord_L1%0A2", 404],
    ["ORD-L1%27%20OR%20true", 404],
    ["%C2%A0%09", 400],
  ] as const)
    await compare.same(`the reference ${reference}`, status, at(`${paths.lookup}/${reference}`, operator), {
      relayed: true,
    });
  await found("%20", 400);
  await found("%C2%A0", 400);
  await without(bench, "settlement", "settlement_payout_pages", () => found("PYO-01ABC", 500));
  await without(bench, "checkout", "checkout_sell_list_confirmation_pages", async () => {
    await found("CSG-WAITS", 200);
    await found("CS-SL-accepted", 500);
  });
}

const payment = "settlement-payment-input-projection";
const stuckKey = `${payment}:payments:v3`;

export async function attention(bench: Bench) {
  const { compare, at, databases } = bench;
  const before = await queue(bench, "what waits before anything is read");
  expected(
    bench,
    "the sources",
    before.sources.map(({ status }) => status),
    new Array<string>(9).fill("available"),
  );
  const codes = new Set(before.items.map(({ summary }) => summary.code));
  for (const code of [
    "reportedContent",
    "supportRequest",
    "orderPaymentOverdue",
    "orderDisputeLost",
    "fraudWarning",
    "fraudReviewOpened",
    "fraudReviewClosed",
    "fraudSignalUnreadable",
    "feedbackUnreviewed",
  ])
    compare.note(`an item of ${code}`, codes.has(code) ? null : "there is none");
  const lost = before.items.filter(({ summary }) => summary.code === "orderDisputeLost").length;
  expected(bench, "orders held by a lost dispute", lost, 6);

  for (const side of sides) {
    const db = databases.on(side, "settlement");
    for (const [stream, state] of [
      ["payments.payment-b", "blocked"],
      ["payments.payment-a", "retrying"],
      ["payments.payment-c", "resolved"],
    ])
      await insert(db, "event_projection_blocked_streams", {
        projection_key: stuckKey,
        stream_id: stream,
        first_blocked_global_position: 1,
        first_blocked_stream_version: 1,
        last_seen_global_position: 1,
        deferred_event_count: 3,
        state,
        updated_at: ago(day),
      });
    for (const n of [1, 2])
      await insert(db, "event_projection_poison_events", {
        projection_key: stuckKey,
        event_id: `poison-${n}`,
        projection_name: payment,
        projection_kind: "subscription",
        target_context_name: "settlement",
        source_context_name: "payments",
        projection_revision: 1,
        subscription_version: 3,
        stream_id: "payments.payment-b",
        stream_version: n,
        event_type: "payments.payment-captured",
        global_position: n,
        failure_kind: "poison",
        error_message: "It broke.",
        state: "blocked",
        retry_count: n,
        first_seen_at: ago(n * hour),
        last_seen_at: ago(hour),
      });
    const control = databases.on(side, own);
    for (const [n, state, more] of [
      [1, "failed", {}],
      [2, "claimed", { claimed_until: ago(hour) }],
      [3, "expired", {}],
      [4, "queued", {}],
    ] as const)
      await insert(control, "platform_projection_wake_intents", {
        wake_intent_id: `intent-${n}`,
        coalescing_key: `key-${n}`,
        source_context_name: "catalog",
        target_context_name: "discovery",
        projection_name: "discovery-search-item-projection",
        checkpoint_key: "discovery-search-item-projection:catalog:v5",
        required_position: n,
        priority_lane: "hot",
        origin: "relay",
        state,
        created_at: ago(n * hour),
        next_eligible_at: ago(n * hour),
        expires_at: ago(-day),
        ...more,
      });
  }
  // What a host knows of a projection it learns when it is told to read.
  await Promise.all(
    sides.map((side) =>
      compare.alone("a refresh", side, at("/projections/refresh", operator, { method: "POST" }), "front", 200),
    ),
  );
  const stuck = await queue(bench, "what waits with what is stuck");
  const count = (told: Queue, code: string) => told.items.filter(({ summary }) => summary.code === code).length;
  expected(
    bench,
    "what is stuck",
    ["poisonEvent", "blockedStream", "wakeFailed", "wakeStaleClaims", "wakeExpired"].map((code) => count(stuck, code)),
    [2, 2, 1, 1, 1],
  );
}

/** More than is read, rows nobody can read, and tables nobody finds. */
export async function unread(bench: Bench) {
  const { databases, compare } = bench;
  const totalOf = ({ sources }: Queue, source: string) => sources.find(({ id }) => id === source)?.total;
  for (const side of sides) {
    const ordering = databases.on(side, "ordering");
    for (let n = 100; n < 200; n += 1) await insert(ordering, "ordering_order_pages", late(n));
    for (let n = 200; n < 300; n += 1) {
      await insert(ordering, "ordering_order_pages", unsent(n));
      await insert(ordering, "ordering_order_payment_disputes", dispute(n, "lost", 2 * hour + n * minute));
    }
    await signal(databases.on(side, "payments"), ["many", warned, 5 * hour], 201);
  }
  const many = await queue(bench, "more than is read");
  expected(
    bench,
    "how many there are",
    ["order-payment-overdue", "order-dispute-lost", "payment-fraud-signal"].map((source) => totalOf(many, source)),
    ["unknown", "unknown", "unknown"],
  );
  await both(bench, "ordering", "DELETE FROM ordering_order_pages WHERE order_id ~ '^ord_L[12][0-9][0-9]$'");

  await both(
    bench,
    "ordering",
    "UPDATE ordering_order_pages SET payment_deadline_at = '-infinity' WHERE order_id = 'ord_L1'",
  );
  const damaged = await queue(bench, "an order without a time");
  const statusOf = ({ sources }: Queue, source: string) => sources.find(({ id }) => id === source)?.status;
  expected(bench, "orders nobody can read", statusOf(damaged, "order-payment-overdue"), "unavailable");
  await both(bench, "ordering", "UPDATE ordering_order_pages SET payment_deadline_at = $1 WHERE order_id = 'ord_L1'", [
    orders[0]!.payment_deadline_at,
  ]);

  const ended = "UPDATE ordering_order_payment_disputes SET ended_at = $1 WHERE order_id = 'ord_L30'";
  await both(bench, "ordering", ended, ["-infinity"]);
  const unended = await queue(bench, "a dispute without a time");
  expected(bench, "disputes nobody can read", statusOf(unended, "order-dispute-lost"), "unavailable");
  await both(bench, "ordering", ended, [ago(2 * day)]);

  for (const [context, table] of [
    ["ordering", "ordering_payment_deadline_inputs"],
    ["ordering", "ordering_order_payment_disputes"],
    ["ordering", "ordering_fulfillment_cancellation_inputs"],
    ["payments", "event_store_events"],
    [own, "platform_operations_reported_content_queue_pages"],
    [own, "support_request_pages"],
    [own, "experience_platform_feedback_pages"],
    [own, "platform_projection_wake_intents"],
    ["settlement", "event_projection_blocked_streams"],
  ] as const)
    await without(bench, context, table, () => queue(bench, `without ${table}`));
  compare.note("whole again", (await queue(bench, "with all of them again")).degraded ? "it is not" : null);
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "insights-dashboards.view", [
    ["GET", paths.sales, 200],
    ["GET", paths.series, 200],
    ["GET", paths.economics, 200],
    ["GET", `${paths.sales}?to=none`, 400],
    ["GET", `${paths.lookup}/ORD-L1`, 200, { needs: "support.platform.manage" }],
    ["GET", `${paths.lookup}/none`, 404, { needs: "support.platform.manage" }],
    ["GET", `${paths.lookup}/%20`, 400, { needs: "support.platform.manage" }],
  ]);
  // Who may see no source is told of none.
  const { compare, at, fixture } = bench;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const method of ["GET", "HEAD"])
      await compare.same(
        `${method} ${paths.attention} by ${name}`,
        refusal(caller, "a caller") ?? 200,
        at(paths.attention, name as CallerName, { method }),
        { told: withoutReasons },
      );
}

/** Each of these waits for all that Platform Operations follows. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const those = [paths.sales, paths.series, paths.economics, paths.attention, `${paths.lookup}/ORD-L1`];
  const all = async (name: string, status: 200 | 503, source: string, position: number) => {
    for (const path of those)
      await compare.same(`${path} ${name}`, status, after(bench, path, { [source]: position }, operator), {
        told: withoutReasons,
      });
  };
  const follow: Readonly<Record<string, readonly (readonly [string, number])[]>> = {
    ordering: [
      ["support-order-source-projection", 1],
      ["support-affected-line-amount-projection", 1],
      ["support-order-refund-source-projection", 1],
      ["seller-compliance-sales-projection", 1],
    ],
    inventory: [["support-inventory-hold-collision", 1]],
  };
  for (const [source, projections] of Object.entries(follow)) {
    const position = noted[source as keyof typeof noted];
    await all(`before ${source} was applied`, 503, source, position);
    await applied(bench, own, source, position, projections);
    await all(`after ${source} was applied`, 200, source, position);
  }
  // Pricing's own events are nothing Platform Operations follows.
  await all("after an event of Pricing", 200, "pricing", 1);
}

/** The same with nothing in any table that is read. */
export async function empty(bench: Bench) {
  const { compare, at } = bench;
  for (const [context, tables] of [
    [
      "pricing",
      `pricing_catalog_item_inputs, pricing_market_listing_inputs, pricing_market_state_snapshots,
        pricing_market_trades, pricing_platform_daily_rollups, pricing_product_market_aggregates`,
    ],
    ["marketplace", "marketplace_listing_pages"],
    [
      "settlement",
      "settlement_protection_reserve_facts, event_projection_blocked_streams, event_projection_poison_events",
    ],
    [
      "ordering",
      `ordering_order_pages, ordering_payment_deadline_inputs, ordering_order_payment_disputes,
        ordering_fulfillment_cancellation_inputs`,
    ],
    ["payments", "event_store_events"],
    [
      own,
      `experience_platform_feedback_pages, platform_operations_reported_content_queue_pages, support_request_pages,
        platform_projection_wake_intents`,
    ],
  ] as const)
    await both(bench, context, `TRUNCATE ${tables} CASCADE`);
  for (const path of [paths.sales, paths.series, paths.economics])
    await compare.same(`${path} of nothing`, 200, at(`${path}?${november}`, operator));
  const told = await queue(bench, "nothing waits");
  expected(bench, "nothing", [told.items.length, told.degraded], [0, false]);
  await compare.same("a reference of nothing", 404, at(`${paths.lookup}/ORD-L1`, operator));
}

import { createHash } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject as Json } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Answer } from "./compare";
import { words } from "./pricing-words";
import { ago, day, hour } from "./times";

export const policies = "/account/repricing-policies";
export const halt = `${policies}/halt`;
export const requests = `${policies}/configuration-requests`;
/** The policies that have a stream of their own, by what is special about each. */
const numbers = {
  plain: 20,
  rich: 21,
  resuming: 22,
  deleted: 23,
  "of a stranger": 24,
  "listed for another": 25,
  "never installed": 26,
  "of before requests": 27,
  "stored unknown grading": 28,
} as const;
type Name = keyof typeof numbers;
const idOf = (name: Name) => id("rpp", numbers[name]);
export const policy = (name: Name) => `${policies}/${idOf(name)}`;

export const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

const rule = (change: Json, ...conditions: readonly Json[]) => ({
  conditions,
  directive: {
    currencyCode: "USD",
    anchorChain: [{ source: "market-estimate" }],
    offset: { mode: "percent", percent: -1.5 },
    floor: { mode: "absolute", amount: "1.00" },
    ceiling: null,
    tolerance: { mode: "absolute", amount: "0.01" },
    rounding: { mode: "none" },
    maxMovePercent: null,
    terminal: { kind: "hold" },
    ...change,
  },
});
const threshold = (change: Json) => ({
  kind: "shipping-threshold-snap",
  thresholdsCents: [5_000],
  netCostCents: [-125, 400],
  minimumSamples: 20,
  rangeBps: 1_000,
  ...change,
});
const fromOrders = { costSource: "orders", netCostCents: [] } as const;
/** What a rule may say of shipping, and every other word a rule may hold. */
export const everyRule = [
  rule({ guardrails: [threshold({})] }, { type: "category", categoryId: id("cat", 1) }),
  rule(
    { guardrails: [threshold({ ...fromOrders, minimumSamples: 100_000 })], ceiling: { mode: "percent", percent: 150 } },
    { type: "item-grading", grading: "graded" },
  ),
  rule(
    { guardrails: [threshold({ ...fromOrders, enabled: false })], terminal: { kind: "price-at-floor" } },
    { type: "quantity-at-least", quantity: 4 },
  ),
  rule(
    { guardrails: [threshold(fromOrders)], currencyCode: "EUR", ceiling: { mode: "absolute", amount: "900" } },
    { type: "listing-age-at-least", days: 30 },
  ),
  rule(
    {
      guardrails: [threshold(fromOrders), { kind: "market-evidence-floor", percentOfEstimate: 62.5 }],
      currencyCode: "CAD",
      floor: { mode: "cost-basis-plus-margin", marginPercent: 12.5, absoluteFallbackAmount: "2.50" },
      terminal: { kind: "fallback-price", amount: "15.00" },
    },
    { type: "cost-basis-present" },
    { type: "competing-listing-count-at-least", count: 2 },
  ),
  rule(
    { guardrails: [threshold({ thresholdsCents: [500, 5_000], netCostCents: [0, 1, 2] })], maxMovePercent: 0.5 },
    { type: "cost-basis-absent" },
  ),
  rule(
    {
      guardrails: [threshold({ thresholdsCents: "founder-usd", netCostCents: [0, 1, 2, 3], enabled: false })],
      rounding: { mode: "increment", incrementAmount: "0.25" },
      tolerance: { mode: "percent", percent: 2 },
      terminal: { kind: "pause", reason: words },
    },
    { type: "schedule-window", daysOfWeek: [0, 6], startTime: "09:00", endTime: "17:30" },
  ),
  rule({ currencyCode: "GBP", rounding: { mode: "charm" } }, { type: "item-grading", grading: "raw" }),
  rule({
    anchorChain: [
      {
        source: "lowest-competing-ask",
        strata: "any",
        band: { ground: "market-estimate", minPercentOfGround: 80 },
      },
      { source: "comp-percentile", percentile: 42.5 },
      { source: "curve-objective", goalId: "fixed-percentile", goalVersion: 1, parameters: { percentile: 65 } },
      { source: "last-sold" },
    ],
    guardrails: [{ kind: "hopeless-forecast-hold" }],
    offset: { mode: "absolute", amount: "-0.05" },
    terminal: { kind: "notify-only" },
  }),
];

/** What a rule says when nothing narrows it. */
export const body = {
  name: words,
  scope: { kind: "all-listings" },
  excludedListingIds: [] as readonly string[],
  rules: [rule({})] as readonly Json[],
  maxChangesPerDay: 5,
};

/** Services of Pricing that the composed API holds, as far as these fixtures use them. */
type Policies = Readonly<{
  setHalt: (account: string, engaged: boolean, by: EventStoreContext, key: string) => Promise<Receipt>;
  executeOwnedRepricingPolicy: (
    input: Readonly<{
      policyId: string;
      accountId: string;
      command: Json;
      context: EventStoreContext;
      requestKey: string;
      requireReleasedHalt?: boolean;
    }>,
  ) => Promise<Receipt | null>;
}>;
type Receipt = Readonly<{ status: string }>;

/** A request that was accepted before anything was installed under its key. */
async function waits(db: PgQueryable, account: string, key: string, requestKey: string) {
  const prepared = JSON.stringify({ append: {}, state: null });
  await insert(db, "pricing_repricing_configuration_heads", {
    key,
    seller_account_id: account,
    creation_revision: 0,
    requested_revision: 1,
    installed_revision: 0,
  });
  await insert(db, "pricing_repricing_configuration_requests", {
    key,
    seller_account_id: account,
    requested_revision: 1,
    request_key: requestKey,
    fingerprint: "{}",
    prepared,
    prepared_hash: createHash("sha256").update(prepared).digest("hex"),
    receipt: { requestKey, requestedRevision: 1, status: "accepted-pending" },
  });
}

/** Policies as Pricing's own writer stores them, and requests that still wait. */
export async function seedPolicies(db: PgTransactionalPool, services: unknown) {
  const own = services as Policies;
  const store = createPostgresEventStore({ pool: db });
  const kept = "pricing.repricing-policy";
  for (const [name, n] of Object.entries(numbers) as [Name, number][]) {
    const [policyId, isStrange] = [id("rpp", n), name === "of a stranger" || name === "listed for another"];
    const createdAt = ago(60 * day - n * hour).replace("456Z", "Z");
    const accountId = isStrange ? accounts.stranger : accounts.owner;
    const events: { eventType: string; payload: Json }[] = [
      { eventType: `${kept}.created`, payload: { policyId, accountId, ...body, createdAt } },
    ];
    if (name === "stored unknown grading")
      events[0]!.payload.rules = [
        rule({ guardrails: [threshold({})] }, { type: "item-grading", grading: "legacy" }),
        rule({}),
      ];
    if (name === "of before requests")
      events.push(
        { eventType: `${kept}.paused`, payload: { pausedAt: createdAt } },
        {
          eventType: `${kept}.revised`,
          payload: { ...body, name: "Zweite", authoringIntent: null, revisedAt: createdAt },
        },
        { eventType: `${kept}.resumed`, payload: { resumedAt: createdAt } },
      );
    await store.appendToStream({ streamId: `${kept}-${policyId}`, expectedVersion: "no_stream", context, events });
    await insert(db, "pricing_repricing_policies", {
      policy_id: policyId,
      seller_account_id: name === "of a stranger" ? accounts.stranger : accounts.owner,
      name: words,
      status: name === "deleted" ? "deleted" : "active",
      scope_kind: "all-listings",
      rules: JSON.stringify([]),
      max_changes_per_day: 5,
      created_at: createdAt,
      // Two of them changed at the same time.
      updated_at: ago(Math.floor(n / 2) * hour),
    });
  }

  let asked = 0;
  const ask = async (name: Name, expected: string, command: Json, requireReleasedHalt = false) => {
    const receipt = await own.executeOwnedRepricingPolicy({
      policyId: idOf(name),
      accountId: accounts.owner,
      command,
      context,
      requestKey: `parity request ${(asked += 1)}`,
      requireReleasedHalt,
    });
    if (receipt?.status !== expected) throw new Error(`${name}: ${receipt?.status} is not ${expected}`);
  };
  const at = (days: number) => ago(days * day).replace("456Z", "Z");
  const scope = { kind: "catalog-filter", categoryIds: [id("cat", 1), id("cat", 2)] };
  await ask("rich", "applied", {
    type: "ReviseRepricingPolicy",
    ...body,
    scope,
    excludedListingIds: [id("lst", 1)],
    rules: everyRule,
    revisedAt: at(9),
  });
  await ask("resuming", "applied", { type: "PauseRepricingPolicy", pausedAt: at(8) });
  await ask("deleted", "applied", { type: "DeleteRepricingPolicy", deletedAt: at(7) });
  const set = async (account: string, engaged: boolean) => {
    const { status } = await own.setHalt(account, engaged, context, `parity halt ${(asked += 1)}`);
    if (status !== "applied") throw new Error(`the halt is ${status}`);
  };
  for (const engaged of [true, false]) await set(accounts.stranger, engaged);
  await set(accounts.owner, true);
  // Nothing that waits for the halt to be released is installed.
  await ask("resuming", "accepted-pending", { type: "ResumeRepricingPolicy", resumedAt: at(6) }, true);
  await ask("resuming", "accepted-pending", { type: "ResumeRepricingPolicy", resumedAt: at(5) }, true);
  await ask("never installed", "accepted-pending", { type: "PauseRepricingPolicy", pausedAt: at(4) }, true);
  await waits(db, accounts.owner, `pricing.repricing-activation:${accounts.owner}:${id("rdr", 1)}`, "k".repeat(200));
  await waits(db, accounts.recovery, `pricing.repricing-halt:${accounts.recovery}`, "🐉");
}

type Order = Readonly<{
  currency?: string;
  unit?: number;
  lines?: number;
  postage?: number;
  /** What the trades, and the facts of the order and of its shipments, are instead. */
  trade?: Json;
  facts?: (facts: Readonly<Record<"order" | "payout" | "package", Json>>) => readonly Json[];
  shipment?: (label: Json) => readonly Json[];
}>;
const [bought, voided] = [{ version: 9 }, { kind: "void", version: 5 }];
/** Orders in euros, each for one reason an order says something of shipping or nothing. */
const europeans: readonly Order[] = [
  {},
  { lines: 3 },
  { lines: 2, shipment: (label) => [label, { kind: "count", count: 1 }] },
  { shipment: (label) => [voided, { ...label, ...bought }] },
  { shipment: (label) => [label, { ...label, ...bought, label: "second" }, refunded("first", true)] },
  { shipment: (label) => [label, refunded("first", false)] },
  // Settled, but not known well enough.
  { shipment: () => [] },
  { shipment: (label) => [label, { ...voided, version: 7 }] },
  { shipment: (label) => [{ ...label, currency: "USD" }] },
  { shipment: (label) => [label, { kind: "count", count: 2 }] },
  { shipment: (label) => [label, { kind: "excluded" }] },
  { facts: ({ order, payout }) => [order, payout] },
  { facts: ({ order, package: pack }) => [order, pack] },
  { facts: ({ order, payout, package: pack }) => [order, { ...payout, currency: "USD" }, pack] },
  { facts: ({ order, payout, package: pack }) => [order, { ...payout, shipping: 900 }, pack] },
  { facts: ({ order, payout, package: pack }) => [order, payout, { ...pack, packageId: null }] },
  { facts: ({ order, payout, package: pack }) => [{ ...order, subtotal: 1 }, payout, pack] },
  { facts: (all) => [...Object.values(all), { kind: "excluded" }] },
  // Not settled whole, or not of these days.
  { trade: { settled_at: null } },
  { trade: { settled_at: ago(-hour) } },
  { trade: { updated_at: ago(-hour) } },
  { trade: { shipment_id: null } },
  { trade: { excluded: true, exclusion_reason: "refunded" } },
  { trade: { sold_at: ago(91 * day) } },
];
function refunded(label: string, isRefunded: boolean) {
  return { kind: "refund", label, refunded: isRefunded };
}

/** Of how many orders in dollars the shipping gets dearer at fifty. */
export const dollars = 300;

export async function seedShipping(db: PgQueryable) {
  let fact = 0;
  const learn = (subject: string, of: Json) =>
    insert(db, "pricing_shipping_evidence", {
      subject_id: subject,
      event_id: id("evt", (fact += 1)),
      recorded_at: ago(day),
      fact: of,
    });
  const american = Array.from({ length: dollars }, (_, n): Order => {
    const unit = 2_000 + n * 20;
    return { currency: "USD", unit, postage: (unit < 5_000 ? 95 : 410) + (n % 7) };
  });
  for (const [n, order] of [...american, ...europeans].entries()) {
    const { currency = "EUR", unit = 2_550, lines: count = 1, postage = 321, trade = {}, facts, shipment } = order;
    const [orderId, shipmentId] = [id("ord", 5_000 + n), id("shp", n)];
    const members = Array.from({ length: count }, (_, line) => ({ lineId: id("oln", line), quantity: line + 1 }));
    for (const { lineId, quantity } of members)
      await insert(db, "pricing_market_trades", {
        order_id: orderId,
        line_id: lineId,
        inventory_item_id: id("inv", 5_000 + n),
        seller_account_id: accounts.owner,
        buyer_account_id: accounts.recovery,
        catalog_catalog_item_id: id("cat", 90),
        product_id: "near-mint",
        unit_price_amount: (unit / 100).toFixed(2),
        currency_code: currency,
        quantity,
        sale_channel: "listing",
        order_created_at: ago(31 * day),
        shipment_id: shipmentId,
        // Every fifth of them is of the last ten days.
        sold_at: ago((n % 5 === 0 ? 9 : 30) * day),
        settled_at: ago(2 * day),
        updated_at: ago(day),
        ...trade,
      });
    const seller = accounts.owner;
    const subtotal = members.reduce((sum, { quantity }) => sum + quantity * unit, 0);
    const known = {
      order: { kind: "order", seller, subtotal, buyerShipping: 130, lines: count },
      payout: { kind: "payout", seller, currency, shipping: 121 },
      package: { kind: "package", seller, shipmentId, packageId: "parcel", members },
    } as const;
    for (const of of facts?.(known) ?? Object.values(known)) await learn(orderId, of);
    const label = { kind: "label", label: "first", cents: postage, currency, version: 3 };
    for (const of of shipment?.(label) ?? [label]) await learn(shipmentId, { shipmentId, ...of });
  }
}

type Told = Readonly<{
  policyId: string;
  status: string;
  configuration: Readonly<{ installedRevision: number; requestedRevision: number; request: Receipt | null }>;
  shippingTerms: readonly Readonly<Record<string, unknown>>[];
}>;

export async function repricing({ compare, at }: Bench) {
  const holds = (name: string, { text }: Answer, ...parts: readonly string[]) => {
    for (const part of parts) compare.note(name, text.includes(part) ? null : `has no ${part}`);
  };
  const { native: all } = await compare.same("the policies of an owner", 200, at(policies, "owner"));
  const listed = all.json<readonly Told[]>().map(({ policyId }) => policyId);
  const expected = (
    ["plain", "rich", "resuming", "never installed", "of before requests", "stored unknown grading"] as const
  ).map(idOf);
  const isWhole = [...listed].sort().join() === [...expected].sort().join();
  compare.note("the policies of an owner", isWhole ? null : `are ${listed.join()}`);
  for (const caller of ["viewer", "stranger", "recovery"] as const) {
    await compare.same(`the policies of a ${caller}`, 200, at(policies, caller));
    await compare.same(`the halt of a ${caller}`, 200, at(halt, caller));
    await compare.same(`what a ${caller} waits for`, 200, at(requests, caller));
  }
  for (const path of [policies, halt, requests, policy("rich")])
    await compare.same(`${path} by a query`, 200, at(`${path}?policyId=x&a`, "owner"));

  const single = async (
    name: Name,
    revisions: readonly [installed: number, requested: number],
    request: string | null,
  ) => {
    const { native } = await compare.same(`the policy ${name}`, 200, at(policy(name), "owner"));
    const { configuration } = native.json<Told>();
    const told = [
      configuration.installedRevision,
      configuration.requestedRevision,
      configuration.request?.status ?? null,
    ];
    const isSo = told.join() === [...revisions, request].join();
    compare.note(`the policy ${name}`, isSo ? null : `is at ${told.join()}`);
    return native;
  };
  holds("the policy plain", await single("plain", [1, 1], null), '"suggestedThreshold":"50.00"');
  const rich = await single("rich", [2, 2], "applied");
  holds(
    "the policy rich",
    rich,
    '"costSource":"manual"',
    '"costSource":"orders"',
    '"costSource":"waiting"',
    '"nearbySalesNeeded":',
    '"multiple":true',
    '"costBelow":"-1.25"',
    '"observedBelow":"-',
    '"eligibleOrders":18',
    '"observedOrders":6',
    `"observedOrders":${dollars}`,
    '"eligibleOrders":0',
  );
  await single("resuming", [2, 4], "accepted-pending");
  await single("deleted", [2, 2], "applied");
  await single("never installed", [1, 2], "accepted-pending");
  await single("of before requests", [4, 4], null);
  holds(
    "the original rule and its shipping terms survive a full policy read",
    await single("stored unknown grading", [1, 1], null),
    '"grading":"legacy"',
    '"costSource":"manual"',
    '"ruleIndex":1',
  );
  const { native: halted } = await compare.same("the halt of an owner", 200, at(halt, "owner"));
  holds("the halt of an owner", halted, '"engaged":true', '"status":"applied"');
  const { native: waiting } = await compare.same("what an owner waits for", 200, at(requests, "owner"));
  compare.note("what an owner waits for", waiting.json<readonly unknown[]>().length === 3 ? null : waiting.text);

  await compare.same("a stranger's own policy", 200, at(policy("of a stranger"), "stranger"));
  for (const [name, path, caller] of [
    ["another's policy", policy("of a stranger"), "owner"],
    ["a policy that is another's by its stream", policy("listed for another"), "owner"],
    ["a policy that is another's by its row", policy("listed for another"), "stranger"],
    ["a policy without a stream", `${policies}/${id("rpp", 1)}`, "owner"],
    ["no such policy", `${policies}/${id("rpp", 999)}`, "owner"],
    ["a policy in capitals", policy("plain").replace("rpp_", "RPP_"), "owner"],
  ] as const)
    await compare.same(name, 404, at(path, caller));
}

/** A seller changes a policy and the halt, and reads each change. */
export async function changed({ compare, at }: Bench) {
  let asked = 0;
  const own = policy("of a stranger");
  const change = async (name: string, path: string, of: unknown) => {
    const headers = { "idempotency-key": `parity change ${(asked += 1)}` };
    return compare.same(name, 200, at(path, "stranger", { method: "POST", body: of, headers }));
  };
  const reread = async (when: string) => {
    for (const path of [own, policies, halt, requests])
      await compare.same(`${path} ${when}`, 200, at(path, "stranger"));
  };
  const preset = { knob: 5, name: words, currencyCode: "USD", floor: { mode: "absolute", amount: "2" } };
  for (const [kind, scope] of [
    ["premium", { kind: "all-listings" }],
    ["slow-stock", { kind: "listing-set", listingIds: [id("lst", 7)] }],
  ] as const) {
    const input = { ...preset, preset: kind, scope };
    const compiled = await change(`the preset ${kind}`, `${policies}/presets/compile`, input);
    await change(`a policy by the preset ${kind}`, `${own}/revise`, compiled.native.json<unknown>());
    await reread(`by the preset ${kind}`);
  }
  await change("a policy without its preset", `${own}/revise`, { ...body, rules: everyRule });
  await reread("without its preset");
  await change("terms of shipping", `${own}/shipping-terms`, {
    revision: 4,
    ruleIndex: 7,
    enabled: true,
    threshold: "9.5",
  });
  await reread("with other terms of shipping");
  await change("a policy that is paused", `${own}/pause`, {});
  await reread("when it is paused");
  await change("a policy that is paused again", `${own}/pause`, {});
  await reread("when it is paused again");
  for (const engaged of [true, false]) {
    await change(`a halt that is ${engaged}`, halt, { engaged });
    await reread(`with a halt that is ${engaged}`);
  }
  await change("a policy that is resumed", `${own}/resume`, {});
  await reread("when it is resumed");
}

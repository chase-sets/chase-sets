import { drawFrom } from "../../../tests/seeded-draw";
import type { RepricingEnginePolicyValue } from "../domain/policy";
import type { RepricingProductKey } from "../read-model/queries";
import { generateRound } from "./round-generator";

export type Row = Record<string, unknown>;

/** A page of rounds, and the rows of Pricing's tables it is loaded from. */
export type StoredPage = Readonly<{
  capturedAt: string;
  policy: RepricingEnginePolicyValue;
  products: readonly RepricingProductKey[];
  tables: Readonly<Record<string, readonly Row[]>>;
}>;

/** An order as Pricing holds it: a trade for each line, and the facts of the order and of its shipments. */
type StoredOrder = Readonly<{ trades: Row[]; facts: Row[]; postage: Row[] }>;

const DAY = 86_400_000;
const EPOCH = "1970-01-01T00:00:00Z";
export const sellers = ["acc_a", "acc_b", "acc_c"];

export const iso = (ms: number): string => new Date(Math.round(ms)).toISOString();
export const amount = (cents: number): string => (cents / 100).toFixed(2);

/** What can be wrong with an order. Each keeps it out of the baskets, the evidence of their postage or both. */
const flaws: readonly ((order: StoredOrder, at: number) => unknown)[] = [
  ({ trades: [first] }) => Object.assign(first!, { excluded: true, exclusion_reason: "refunded" }),
  ({ trades: [first] }) => Object.assign(first!, { sold_at: null }),
  ({ trades: [first] }, at) => Object.assign(first!, { sold_at: iso(at + 1) }),
  ({ trades: [first] }, at) => Object.assign(first!, { sold_at: iso(at - 400 * DAY) }),
  ({ trades: [first] }, at) => Object.assign(first!, { updated_at: iso(at + 1) }),
  ({ trades: [first] }, at) => Object.assign(first!, { settled_at: iso(at + 1) }),
  ({ trades: [first] }) => Object.assign(first!, { settled_at: null }),
  ({ trades: [first] }) => Object.assign(first!, { shipment_id: null }),
  ({ trades: [first] }) => Object.assign(first!, { currency_code: null }),
  ({ trades: [first] }) => Object.assign(first!, { currency_code: "ZAR" }),
  ({ trades: [first] }) => Object.assign(first!, { unit_price_amount: "0.00" }),
  ({ trades: [first] }) => Object.assign(first!, { inventory_item_id: null }),
  ({ trades: [first] }) => Object.assign(first!, { seller_account_id: "acc_d" }),
  ({ facts }) => facts.shift(),
  ({ facts }) => facts.splice(1, 1),
  ({ facts }) => facts.pop(),
  ({ facts }) => facts.push({ ...facts[1] }),
  ({ facts }) => facts.push({ kind: "excluded" }),
  ({ facts: [sale] }) => Object.assign(sale!, { subtotal: 1 }),
  ({ facts: [sale] }) => Object.assign(sale!, { lines: 9 }),
  ({ facts: [sale] }) => Object.assign(sale!, { buyerShipping: -1 }),
  ({ facts: [, payout] }) => Object.assign(payout!, { currency: "CAD" }),
  ({ facts: [, payout] }) => Object.assign(payout!, { seller: "acc_d" }),
  ({ facts }) => Object.assign(facts.at(-1)!, { packageId: null }),
  ({ facts }) => Object.assign(facts.at(-1)!, { members: [] }),
  ({ postage }) => postage.shift(),
  ({ postage }) => postage.push({ ...postage[0], label: "another" }),
  ({ postage }) => postage.push({ ...postage[0], cents: 1 }),
  ({ postage }) => postage.push({ ...postage[0], kind: "void", version: 9 }),
  ({ postage }) => postage.push({ ...postage[0], kind: "refund", refunded: true }),
  ({ postage }) => postage.push({ ...postage[0], kind: "excluded" }),
  ({ postage }) => Object.assign(postage.at(-1)!, { count: 2 }),
];

/** What a label can go through and still leave its order one certain cost. */
const replaced = (label: Row): readonly (readonly Row[])[] => [
  [{ ...label, kind: "refund", refunded: false }],
  [
    { ...label, kind: "refund", refunded: true },
    { ...label, label: "replacement", cents: 415, version: 7 },
  ],
  [
    { ...label, kind: "void", version: 5 },
    { ...label, kind: "refund", refunded: true },
    { ...label, label: "replacement", cents: 530, version: 7 },
  ],
];

/**
 * A page of generated rounds, whose times all count from one capture. Each kind of row has some beside it that its
 * read has to leave out.
 */
export function storedPage(seed: number): StoredPage {
  const { chance, between, int, pick, many } = drawFrom(seed);
  // Economics have no policy, and throw, for a capture from before their launch in September.
  const month = chance(0.97) ? int(9, 20) : int(0, 7);
  const at = Date.UTC(2026, month, int(1, 28), int(0, 23), int(0, 59), int(0, 59), int(0, 999));
  const drawn = many(int(1, 4), (place) => generateRound(seed * 8 + place, at));
  const historyDays = pick([undefined, 30, 90]);
  const windowStart = new Date(at - drawn[0]!.policy.lastSoldFreshForDays * DAY).getTime();
  const tables = {
    pricing_catalog_item_inputs: [] as Row[],
    pricing_inventory_item_inputs: [] as Row[],
    pricing_market_listing_inputs: [] as Row[],
    pricing_repricing_policies: [] as Row[],
    pricing_market_price_estimates: [] as Row[],
    pricing_demand_curve_versions: [] as Row[],
    pricing_demand_curve_points: [] as Row[],
    pricing_market_trades: [] as Row[],
    pricing_shipping_evidence: [] as Row[],
    event_subscription_checkpoints: [
      "pricing-inventory-input-projection:inventory:v3",
      "pricing-market-trades-projection:ordering:v3",
    ].map(
      (checkpoint_key): Row => ({
        checkpoint_key,
        projection_name: checkpoint_key,
        source_context_name: "round-parity",
        subscription_version: 1,
        last_global_position: 40,
        updated_at: iso(at),
      }),
    ),
  };
  const trade = (own: Row): Row => ({
    line_id: "line_0",
    seller_account_id: "acc_d",
    buyer_account_id: "acc_buyer",
    catalog_catalog_item_id: "cat_sold",
    product_id: "cat_sold::",
    quantity: 1,
    sale_channel: "listing",
    verified: false,
    excluded: false,
    updated_at: iso(at),
    ...own,
  });

  const products = drawn.map(({ round }, place): RepricingProductKey => {
    const product = { catalogItemId: `cat_${place >> 1}`, productId: `cat_${place >> 1}::${place}` };
    const of = { catalog_catalog_item_id: product.catalogItemId, product_id: product.productId };
    const list = (own: Row): void => {
      tables.pricing_market_listing_inputs.push({
        ...of,
        quantity_cap: 1,
        price_amount: "1.00",
        price_currency_code: "USD",
        status: "active",
        updated_at: iso(at),
        last_stream_version: 1,
        ...own,
      });
    };
    if (chance(0.9))
      tables.pricing_catalog_item_inputs.push({
        catalog_item_id: product.catalogItemId,
        language_code: "en",
        title: "generated",
        status: "active",
        category_ids: round.listings[0]!.categoryIds,
        updated_at: iso(at),
      });

    const assigned = new Map<string, string[]>();
    for (const [index, own] of round.listings.entries()) {
      const listing_id = `${own.listingId}_${place}_${index}`;
      const item_id = `itm_${place}_${index}`;
      const paused = chance(0.1);
      list({
        listing_id,
        seller_account_id: own.sellerAccountId,
        inventory_item_id: chance(0.95) ? item_id : null,
        price_amount: own.priceAmount,
        price_currency_code: own.priceCurrencyCode,
        quantity_cap: own.quantityCap,
        grading: own.grading,
        created_at: own.createdAt || null,
        last_stream_version: own.listingVersion,
        ...(paused ? { status: "paused", pause_reason: "policy-input-missing" } : {}),
      });
      if (chance(0.97))
        tables.pricing_inventory_item_inputs.push({
          item_id,
          ...of,
          seller_account_id: chance(0.97) ? own.sellerAccountId : "acc_d",
          total_quantity: int(1, 9),
          acquisition_cost_amount: own.costBasisAmount,
          acquisition_cost_currency_code: own.costBasisCurrencyCode,
          updated_at: iso(at),
          last_stream_version: 1,
        });
      assigned.set(own.policyId, [...(assigned.get(own.policyId) ?? []), listing_id]);
    }
    for (const [policyId, listings] of assigned) {
      const { sellerAccountId, rules } = round.listings.find((own) => own.policyId === policyId)!;
      const policy_id = `${policyId}_${place}`;
      const unread = [
        { status: "paused", pause_reason: "seller" },
        { status: "paused", pause_reason: null },
        { status: "withdrawn", pause_reason: "policy-input-missing" },
        { status: "draft", pause_reason: "policy-input-missing" },
      ].map((own, index) => ({ ...own, listing_id: `unread_${policy_id}_${index}` }));
      for (const own of unread) list({ seller_account_id: sellerAccountId, ...own });
      const policy: Row = {
        policy_id,
        seller_account_id: sellerAccountId,
        name: "generated",
        status: "active",
        scope_kind: "listing-set",
        scope_listing_ids: [...listings, ...unread.map((own) => own.listing_id)],
        excluded_listing_ids: [],
        rules: chance(0.1) ? JSON.stringify(rules) : rules,
        max_changes_per_day: int(1, 100),
        created_at: EPOCH,
        updated_at: `2026-01-0${int(1, 9)} 00:00:00.${int(1, 999_999)}+00`,
      };
      tables.pricing_repricing_policies.push(policy, {
        ...policy,
        policy_id: `off_${policy_id}`,
        status: "paused",
        rules: [],
        updated_at: iso(at),
      });
    }
    for (const [index, own] of round.competingAsks.entries())
      list({
        listing_id: `ask_${index}_${place}`,
        seller_account_id: own.sellerAccountId,
        price_amount: own.amount,
        price_currency_code: own.currencyCode,
      });

    if (round.marketEstimate)
      tables.pricing_market_price_estimates.push({
        ...of,
        estimate_version: 1,
        window_started_at: EPOCH,
        window_ended_at: EPOCH,
        amount: round.marketEstimate.amount,
        currency_code: chance(0.5)
          ? round.marketEstimate.currencyCode
          : round.marketEstimate.currencyCode.toLowerCase(),
        confidence: "high",
        platform_verified_trade_count: 0,
        platform_trade_count: 0,
        external_comp_count: 0,
        estimated_at: EPOCH,
        fresh_until: round.marketEstimate.freshUntil || iso(at),
        disclosure: "internal",
        updated_at: EPOCH,
      });
    const sales = round.recentSales.map((own, index) => ({
      ...of,
      order_id: `sale_${place}_${index}`,
      line_id: "line_1",
      unit_price_amount: own.amount,
      currency_code: own.currencyCode,
      // PostgreSQL holds microseconds, which a round leaves out.
      sold_at: chance(0.3) ? own.soldAt.replace("Z", "499Z") : own.soldAt,
      seller_account_id: own.sellerAccountId,
      buyer_account_id: own.buyerAccountId,
    }));
    tables.pricing_market_trades.push(...sales.map(trade));
    if (sales[0]) {
      const other = { ...sales[0], unit_price_amount: "0.07" };
      const unread = { ...other, buyer_account_id: "acc_unread" };
      tables.pricing_market_trades.push(
        // The same moment as the newest sale, which its line and its order then tell from these.
        trade({ ...other, line_id: "line_0" }),
        trade({ ...other, order_id: `sale_${place}_`, line_id: "line_2" }),
        trade({ ...other, order_id: `first_${place}`, buyer_account_id: "acc_first", sold_at: iso(windowStart) }),
        trade({ ...unread, order_id: `unread_${place}_0`, sold_at: iso(windowStart - 1) }),
        trade({ ...unread, order_id: `unread_${place}_1`, sold_at: null }),
        trade({ ...unread, order_id: `unread_${place}_2`, excluded: true, exclusion_reason: "cancelled" }),
      );
    }

    if (round.demandCurve) {
      const { version, currencyCode, freshUntil, points } = round.demandCurve;
      const key = { catalog_item_id: product.catalogItemId, product_id: product.productId };
      const curve: Row = {
        ...key,
        provider_condition: "Near Mint",
        provider_variant: "Normal",
        provider_language: "English",
        fingerprint: "f",
        model_version: "m1",
        policy_revision_id: "launch",
        ladder_method: "observed",
        anchor_condition: chance(0.5) ? "Near Mint" : null,
        exposure_start_reason: "history",
        sales_coverage: pick(["complete", "truncated"]),
        supply_status: "observed",
        own_seller_exclusion_applied: pick([true, false, null]),
        built_at: chance(0.1) ? iso(at) : `2026-01-01 00:00:00.${int(1, 999_999)}+00`,
        currency_code: currencyCode,
        // The parity spec stores a curve that is never stale by itself.
        fresh_until: !freshUntil || freshUntil === "infinity" ? null : freshUntil,
      };
      tables.pricing_demand_curve_versions.push(
        { ...curve, version: version + 1, superseded_at: chance(0.3) ? iso(at + 1) : null },
        { ...curve, version },
        { ...curve, version: version + 2, superseded_at: iso(at) },
        { ...curve, version: version + 3, built_at: iso(at + 1) },
      );
      const point = (own: (typeof points)[number], index: number): Row => ({
        ...key,
        version: version + 1,
        percentile: Math.min(99, 5 * (index + 1)),
        price_amount: own.priceAmount,
        buyer_arrival_interval_days: own.buyerArrivalIntervalDays,
        competing_seller_count: own.competingSellerCount,
        store_win_share: own.storeWinShare,
        median_sell_days: own.medianSellDays,
        qualifying_sale_count: own.qualifyingSaleCount,
        history_capped: own.historyCapped,
        hopeless: own.hopeless,
        supply_status: own.supplyStatus,
      });
      tables.pricing_demand_curve_points.push(...points.map(point));
      if (points[0]) tables.pricing_demand_curve_points.push({ ...point(points[0], 1), version });
    }
    return product;
  });

  // What the rules of the page call a threshold, near which its sellers sold.
  const thresholds = drawn
    .flatMap(({ round }) =>
      round.listings.flatMap((own) => own.rules.flatMap((rule) => rule.directive.guardrails ?? [])),
    )
    .flatMap((guard) => (guard.kind === "shipping-threshold-snap" ? [guard.thresholdsCents].flat() : []))
    .map((own) => (typeof own === "number" ? own : 5_000));
  const evidence = (subject_id: string, facts: readonly Row[]): void => {
    for (const fact of facts)
      tables.pricing_shipping_evidence.push({
        subject_id,
        event_id: `evt_${tables.pricing_shipping_evidence.length}`,
        recorded_at: iso(chance(0.01) ? at + 1 : at),
        fact,
      });
  };
  for (const seller of thresholds.length > 0 ? sellers : []) {
    const threshold = pick(thresholds);
    const settles = chance(0.9);
    for (let index = pick([0, int(1, 30), int(60, 160), chance(0.1) ? 560 : 120]); index > 0; index--) {
      const order_id = `ord_${seller}_${index}`;
      const currency = chance(0.97) ? "USD" : "EUR";
      const since = at - (historyDays ?? 90) * DAY;
      const sold = chance(0.95) ? between(since, at) : pick([at, since, since - 1, at + 1]);
      const lines = many(pick([1, 1, 2, 3]), (line) => ({
        lineId: `line_${line}`,
        cents: Math.max(1, Math.round(threshold * (line === 0 ? between(0.4, 1.6) : between(0.001, 0.8)))),
        quantity: pick([1, 1, 1, 2]),
        shipmentId: `shp_${seller}_${index}_${chance(0.85) ? 0 : line}`,
      }));
      const shipments = [...new Set(lines.map((line) => line.shipmentId))];
      const buyerShipping = int(0, 900);
      const order: StoredOrder = {
        trades: lines.map((line) =>
          trade({
            order_id,
            line_id: line.lineId,
            inventory_item_id: `itm_${line.lineId}`,
            seller_account_id: seller,
            unit_price_amount: amount(line.cents),
            currency_code: currency,
            quantity: line.quantity,
            shipment_id: line.shipmentId,
            sold_at: iso(sold),
            settled_at: settles ? iso(Math.min(at, sold + int(1, 6) * DAY)) : null,
          }),
        ),
        facts: [
          {
            kind: "order",
            seller,
            subtotal: lines.reduce((sum, line) => sum + line.cents * line.quantity, 0),
            buyerShipping,
            lines: lines.length,
          },
          { kind: "payout", seller, currency, shipping: chance(0.5) ? buyerShipping : int(0, buyerShipping) },
          ...shipments.map((shipmentId) => ({
            kind: "package",
            seller,
            shipmentId,
            packageId: `pkg_${shipmentId}`,
            members: lines
              .filter((line) => line.shipmentId === shipmentId)
              .map(({ lineId, quantity }) => ({ lineId, quantity })),
          })),
        ],
        postage: shipments.flatMap((shipmentId): Row[] => {
          const label = {
            kind: "label",
            shipmentId,
            label: `lbl_${shipmentId}`,
            currency,
            cents: int(60, 1_200),
            version: 3,
          };
          return [label, ...(chance(0.1) ? pick(replaced(label)) : []), { kind: "count", shipmentId, count: 1 }];
        }),
      };
      if (chance(0.12)) pick(flaws)(order, at);
      tables.pricing_market_trades.push(...order.trades);
      evidence(order_id, order.facts);
      for (const shipmentId of shipments)
        evidence(
          shipmentId,
          order.postage.filter((own) => own.shipmentId === shipmentId),
        );
    }
  }

  // One product no table knows, and one that is asked for twice.
  const asked = [...products, ...(chance(0.2) ? [{ catalogItemId: "cat_none", productId: "cat_none::" }] : [])];
  return {
    capturedAt: iso(at),
    policy: { ...drawn[0]!.policy, shippingBasketHistoryDays: historyDays } as RepricingEnginePolicyValue,
    products: chance(0.2) ? [...asked, asked[0]!] : asked,
    tables,
  };
}

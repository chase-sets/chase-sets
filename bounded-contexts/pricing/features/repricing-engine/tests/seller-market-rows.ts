import { drawFrom } from "../../../tests/seeded-draw";
import { DEMAND_CURVE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/demand-curve-policy";
import { MARKET_ESTIMATE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/estimate-policy";
import { PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE } from "../../price-signals/domain/provider-observation-policy";
import type { SellerMarketCurvePolicies } from "../read-model/seller-market-curve";
import type { MarketNames } from "../read-model/seller-market-names";
import { amount, iso, sellers, storedPage, type Row, type StoredPage } from "./round-rows";

/** A stored page, and what its sellers read of the provider's market and call their SKUs in Inventory. */
export type MarketPage = StoredPage & Readonly<{ policies: SellerMarketCurvePolicies; links: readonly Row[] }>;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LARGEST_CENTS = 999_999_999_999;
const { conditionOrder: conditions, percentiles } = DEMAND_CURVE_LAUNCH_POLICY_VALUE;
/** Those of the provider, one of which no order of conditions has. */
const provided = [...conditions, "Unopened"];

/** The variants the provider's shared sales call a product. A seller's SKUs here call it another. */
export const sharedVariants = ["Normal", "Foil"];
const ownVariants = ["Holofoil", "Reverse Holofoil"];

/** All that two sales of one moment can differ in. */
const saleParts = [
  "provider_condition",
  "provider_variant",
  "provider_language",
  "listing_type",
  "quantity",
  "unit_price_amount",
  "shipping_amount",
] as const;

const date = (ms: number): string => iso(ms).slice(0, 10);

/** The read every shared sale was last in. No page changes it. */
export const providerCapture: Row = {
  capture_id: "cap_generated",
  provider_key: "tcgplayer",
  catalog_item_id: "cat_generated",
  external_key: "ext_generated",
  signal_pass_started_at: iso(0),
  signal_policy_revision_id: "launch",
  products_per_pass: 1,
  capture_started_at: iso(0),
  capture_completed_at: iso(0),
  authenticated_request: true,
  recorded_signal_count: 1,
  unresolved_signal_count: 0,
  outcome_kind: "recorded",
  rejected_row_count: 0,
};

/** Another seller, and another Catalog item, than the page prices. */
const unlike = { seller: { seller_account_id: "acc_d" }, item: { catalog_item_id: "cat_other" } };

/** What makes a seller's own sale one that is not looked for in the provider's market. */
const unrelated: readonly Row[] = [
  { provider_key: "ebay" },
  { currency_code: "CAD" },
  { currency_code: null },
  { unit_price_amount: null },
  { sold_at: null },
  { seller_account_id: "acc_d" },
  { catalog_catalog_item_id: "cat_other", product_id: "cat_other::" },
  {
    source: "offline",
    provider_key: null,
    offline_channel: "other",
    requested_quantity: null,
    currency_code: null,
    sold_at: null,
  },
];

/**
 * The page of a seed with the evidence its private curves are built from, near the prices of its listings. It is
 * drawn apart from the page, and each kind of row has some beside it that its read has to leave out.
 */
export function marketPage(seed: number): MarketPage {
  const page = storedPage(seed);
  const { capturedAt } = page;
  const at = Date.parse(capturedAt);
  const { chance, between, int, spread, pick, many, shuffled, decimal } = drawFrom(seed + 2 ** 31);
  const within = (value: number, minimum: number, maximum: number) => Math.min(maximum, Math.max(minimum, value));
  const policies: SellerMarketCurvePolicies = {
    demandCurve: {
      ...DEMAND_CURVE_LAUNCH_POLICY_VALUE,
      conditionOrder: chance(0.6) ? conditions : shuffled(conditions).slice(0, int(2, 5)),
      decayHalfLifeDays: chance(0.5) ? 7 : within(decimal(spread(1, 365)), 1, 365),
      historyDays: pick([90, int(1, 365)]),
      salesLimit: pick([100, int(1, 30)]),
      hopelessHorizonDays: pick([365, int(1, 60)]),
      freshForHours: pick([48, int(1, 336)]),
      percentiles: chance(0.5) ? percentiles : [int(1, 9), int(10, 49), int(50, 99)],
      siblingRatioReachLimit: chance(0.5) ? 25 : within(decimal(spread(1, 1_000)), 1, 1_000),
    },
    marketEstimate: {
      ...MARKET_ESTIMATE_LAUNCH_POLICY_VALUE,
      sourceWeights: { platformVerifiedTrade: 1, platformTrade: 1, externalComp: pick([0.4, between(0.001, 1)]) },
      minimumEffectiveSampleSize: pick([2, between(1, 8)]),
    },
    providerObservation: {
      ...PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE,
      freeShippingThreshold: amount(pick([500, int(0, 30_000)])),
    },
  };
  const { conditionOrder, historyDays, freshForHours } = policies.demandCurve;
  const since = at - historyDays * DAY;

  /** A time PostgreSQL may hold to the microsecond. */
  const instant = (ms: number): string => (chance(0.2) ? iso(ms).replace("Z", `${int(1, 999)}Z`) : iso(ms));
  const name = (variants: readonly string[]): MarketNames => ({
    condition: pick(chance(0.95) ? conditionOrder : provided),
    variant: pick(variants),
    language: pick(["English", "English", "Japanese"]),
  });
  const called = ({ condition, variant, language }: MarketNames) => ({
    provider_condition: condition,
    provider_variant: variant,
    provider_language: language,
  });

  const products = [...new Map(page.products.map((own) => [own.productId, own] as const)).values()];
  const buckets: Row[] = [];
  /** The name each product mostly sold as. */
  const names = new Map<string, MarketNames>();
  for (const { catalogItemId, productId } of products) {
    const own = name(sharedVariants);
    const other = { ...own, variant: sharedVariants.find((variant) => variant !== own.variant)! };
    const sold = (as: MarketNames, row: Row = {}): void => {
      buckets.push({
        provider_key: "tcgplayer",
        external_key: `ext_${buckets.length}`,
        catalog_item_id: catalogItemId,
        catalog_product_key: productId,
        week_start: date(pick([since, at, between(since, at)])),
        ...called(as),
        transaction_count: 1,
        quantity_sold: 1,
        last_capture_id: providerCapture.capture_id,
        last_observed_at: iso(at - between(0, 9) * DAY),
        updated_at: capturedAt,
        ...row,
      });
    };
    if (chance(0.7)) {
      names.set(productId, own);
      for (let week = int(1, 3); week > 0; week--) sold(own);
    }
    if (chance(0.2))
      pick([
        () => sold(other),
        () => sold(own, { catalog_product_key: null }),
        () => sold(own, { catalog_product_key: "cat_other::" }),
      ])();
    for (const unread of [
      { provider_key: "other" },
      { catalog_item_id: "cat_other" },
      { week_start: date(since - DAY) },
      { week_start: date(at + DAY) },
      { last_observed_at: iso(at + 1) },
    ])
      if (chance(0.3)) sold(other, unread);
  }

  const links: Row[] = [];
  const captures: Row[] = [];
  const sales: Row[] = [];
  const asks: Row[] = [];
  const ownSales: Row[] = [];
  const listed = page.tables.pricing_market_listing_inputs!;
  for (const seller of sellers)
    for (const item of new Set(products.map((own) => own.catalogItemId))) {
      const listings = listed.filter((own) => own.seller_account_id === seller && own.catalog_catalog_item_id === item);
      if (listings.length === 0 || chance(0.1)) continue;
      const cents = Number(listings[0]!.price_amount) * 100;
      const worth = between(0.6, 1);
      const priced = ({ condition }: MarketNames, low: number, high: number): string =>
        amount(within(Math.round(cents * worth ** provided.indexOf(condition) * between(low, high)), 1, LARGEST_CENTS));

      const targets = products
        .filter((own) => own.catalogItemId === item)
        .map(({ productId }) => {
          const own = name(ownVariants);
          const other = { ...own, variant: ownVariants.find((variant) => variant !== own.variant)! };
          const match = ({ condition, variant: printing, language }: MarketNames, row: Row = {}): void => {
            links.push({
              account_id: seller,
              provider_key: "tcgplayer",
              sku_id: String(links.length + 1),
              connection_id: "con_generated",
              evidence_digest: "0".repeat(64),
              listing: {},
              state: "matched",
              reason: null,
              facts: { condition, printing, language },
              catalog_item_id: item,
              product_id: productId,
              ignored: false,
              next_attempt_at: capturedAt,
              updated_at: capturedAt,
              ...row,
            });
          };
          if (chance(0.8)) for (let sku = int(1, 2); sku > 0; sku--) match(own);
          if (chance(0.4))
            pick([
              () => match(other),
              () => match(own, { facts: { printing: own.variant, language: own.language } }),
            ])();
          for (const unread of [
            { account_id: "acc_d" },
            { ignored: true },
            { state: "matching" },
            { state: "excluded", reason: "generated" },
            { facts: null },
          ])
            if (chance(0.3)) match(other, unread);
          return (chance(0.95) && names.get(productId)) || own;
        });

      const market = targets.flatMap((target) => {
        const siblings = chance(0.6);
        // Most of some sales were for nothing, so that their condition has no price.
        const free = chance(0.15);
        return provided.flatMap((condition) => {
          const own = { ...target, condition };
          const count = condition === target.condition ? pick([int(0, 5), int(5, 40)]) : siblings ? int(0, 6) : 0;
          return many(count, () => ({
            ...called(own),
            listing_type: pick(["ListingWithoutPhotos", "ListingWithoutPhotos", "ListingWithPhotos"]),
            quantity: pick([1, 1, 1, 2, 3, 0]),
            unit_price_amount: free && chance(0.65) ? "0.00" : priced(own, 0.7, 1.4),
            shipping_amount: free ? "0.00" : amount(pick([0, int(0, 900)])),
            sold_at: instant(
              chance(0.95)
                ? at - pick([between(0, 1), between(0, 1) ** 4]) * historyDays * DAY
                : pick([since, at, since - 1, at + 1]),
            ),
          }));
        });
      });
      // Some sold much alike, at one moment or within days. Their order decides which count and which were the seller's.
      for (const sale of market.filter(() => chance(0.3))) {
        const other = pick(market);
        const changed = saleParts.filter(() => chance(0.3)).map((part) => [part, other[part]]);
        const sold_at = chance(0.7) ? sale.sold_at : instant(Date.parse(sale.sold_at) + between(-2, 2) * DAY);
        market.push({ ...sale, ...Object.fromEntries(changed), sold_at });
      }

      const read = (captured: number, row: Row = {}): void => {
        // One request reads several of the provider's products, and another reads the same ones.
        const key = { request_id: `req_${captures.length >> 1}`, provider_product_id: 1 + (captures.length % 2) };
        const capture = {
          ...key,
          seller_account_id: seller,
          connection_id: "con_generated",
          subject: "sub_generated",
          catalog_item_id: item,
          currency_code: "USD",
          captured_at: iso(captured),
          sales_status: "observed",
          sales_coverage: "complete",
          listings_status: chance(0.9) ? "observed" : pick(["unavailable", "not-requested"]),
          listings_coverage: chance(0.75) ? "complete" : pick(["ceiling-truncated", "inconsistent", "unknown"]),
          listings_printing: "",
          listings_language: "",
          recorded_at: capturedAt,
          ...row,
        };
        captures.push(capture);
        // A sale and an ask say themselves whose they are.
        const whose = chance(0.3) ? { seller_account_id: seller, catalog_item_id: item } : capture;
        const of = { ...key, seller_account_id: whose.seller_account_id, catalog_item_id: whose.catalog_item_id };
        const shown = market.filter(() => chance(0.7)).flatMap((own) => many(pick([1, 1, 1, 2]), () => ({ ...own })));
        if (shown.length > 0 && chance(0.2)) Object.assign(pick(shown), pick([unlike.seller, unlike.item]));
        sales.push(...shown.map((own, sale_index) => ({ ...of, sale_index, ...own })));
        const offered = many(chance(0.1) ? 0 : int(1, 25), (ask_index): Row => {
          const own = { ...pick(targets), condition: pick(provided) };
          return {
            ...of,
            ask_index,
            anonymous_capture_seller_ordinal: int(1, 9),
            ...called(own),
            delivered_amount: priced(own, 0.7, 1.6),
          };
        });
        if (offered.length > 0 && chance(0.2)) Object.assign(pick(offered), unlike.seller);
        asks.push(...offered);
      };
      const fresh = freshForHours * HOUR;
      const newest = at - (chance(0.85) ? between(0, fresh) : pick([0, fresh, fresh + 1, 2 * fresh]));
      for (let index = int(1, 4); index > 0; index--) read(chance(0.6) ? newest : newest - between(0, 9) * DAY);
      for (const unread of [unlike.seller, unlike.item, { currency_code: "CAD" }]) if (chance(0.15)) read(at, unread);
      if (chance(0.15)) read(at + 1);

      const own = (sale: (typeof market)[number], row: Row = {}): void => {
        ownSales.push({
          sale_event_id: `evt_${ownSales.length}`,
          seller_account_id: seller,
          inventory_item_id: "itm_sold",
          catalog_catalog_item_id: item,
          product_id: `${item}::`,
          source: "external-channel",
          provider_key: "tcgplayer",
          offline_channel: null,
          requested_quantity: Math.max(1, sale.quantity),
          applied_quantity: 1,
          unit_price_amount: sale.unit_price_amount,
          currency_code: "USD",
          sold_at: instant(Date.parse(sale.sold_at) + pick([0, between(-DAY, DAY), DAY, -DAY, DAY + 1, -DAY - 1])),
          recorded_at: capturedAt,
          updated_at: capturedAt,
          ...row,
        });
      };
      const share = pick([0.05, 0.1, 0.6]);
      for (const sale of market) if (chance(share)) own(sale);
      if (market.length > 0) for (const row of unrelated) if (chance(0.3)) own(pick(market), row);
    }
  // Drawn after all the rest, which stays what the seed made of it.
  for (const capture of captures)
    if (chance(0.25)) capture.sales_coverage = pick(["request-cap-truncated", "inconsistent", "unknown"]);
  // A read of as many sales as the provider ever returns says nothing of the time before them.
  for (const { request_id, provider_product_id } of captures.filter(() => chance(0.1))) {
    const shown = sales.filter(
      (row) => row.request_id === request_id && row.provider_product_id === provider_product_id,
    );
    if (shown.length > 0)
      sales.push(
        ...many(pick([99, 100]) - shown.length, (index) => ({ ...pick(shown), sale_index: shown.length + index })),
      );
  }
  for (const capture of captures) if (chance(0.1)) capture.sales_status = pick(["unavailable", "not-requested"]);
  // Some reads asked for the asks of one printing or one language, and an older worker didn't say.
  for (const capture of captures) {
    if (chance(0.3)) capture.listings_printing = pick([...sharedVariants, ...ownVariants]);
    if (chance(0.3)) capture.listings_language = pick(["English", "English", "Japanese"]);
    if (chance(0.1)) capture[pick(["listings_printing", "listings_language"])] = null;
  }

  return {
    ...page,
    policies,
    links,
    tables: {
      ...page.tables,
      pricing_external_weekly_sale_buckets: buckets,
      pricing_seller_market_captures: captures,
      pricing_seller_market_sales: sales,
      pricing_seller_market_asks: asks,
      pricing_own_sale_observations: ownSales,
    },
  };
}

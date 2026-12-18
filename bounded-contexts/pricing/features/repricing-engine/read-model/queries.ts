import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { normalizeMoneyAmount } from "@chase-sets/primitives/money";
import type { EconomicsServices } from "../../economics/api/services";
import type { EconomicsScope } from "../../economics/domain/contracts";
import { toEconomicsForPricingGoal, type EconomicsResolution } from "../../economics/domain/resolution";
import {
  listDemandCurvesAsOf,
  type DemandCurveWithPoints,
} from "../../market-estimates/read-model/demand-curve-queries";
import type { CreateRepricingPolicyCommand, RepricingRule } from "../../repricing-policies/domain/domain";
import { sha256 } from "../../repricing-policies/domain/portfolio/portfolio";
import {
  usesShippingThreshold,
  type ShippingBaskets,
} from "../../repricing-policies/domain/guardrails/shipping-threshold-snap";
import { candidateAssignmentSql } from "../../repricing-policies/read-model/schema";
import type { RepricingListingEconomics } from "../domain/evaluate";
import { REPRICING_ENGINE_LAUNCH_POLICY_VALUE, type RepricingEnginePolicyValue } from "../domain/policy";
import { readsDemandCurve, requiresGoalEconomics } from "../domain/round";
import { readShippingEvidencePage } from "../../market-trades/read-model/shipping-evidence";
import { DEMAND_CURVE_LAUNCH_POLICY_VALUE } from "../../market-estimates/domain/demand-curve-policy";
import { readSellerMarketEvidence } from "../../price-signals/read-model/seller-market-evidence-queries";
import { buildSellerMarketCurve, type SellerMarketCurvePolicies, type SellerMarketSource } from "./seller-market-curve";

/** A curve read that throws fails the round; an absent curve never does. */
export class RepricingDemandCurveReadError extends Error {
  constructor(options: Readonly<{ cause: unknown }>) {
    super("Repricing round could not read its Demand Curves.", options);
    this.name = "RepricingDemandCurveReadError";
  }
}

/** An Economics resolve that throws fails the round; an unavailable result never does. */
export class RepricingEconomicsResolveError extends Error {
  constructor(listingId: string, options: Readonly<{ cause: unknown }>) {
    super(`Repricing round could not resolve Economics for listing ${listingId}.`, options);
    this.name = "RepricingEconomicsResolveError";
  }
}

/** The instant a round captures its inputs at, and what it needs to decide which goal inputs to read. */
export type RepricingRoundCapture = Readonly<{
  capturedAt: string;
  policy: RepricingEnginePolicyValue;
  economics: Pick<EconomicsServices, "resolve">;
  includeHealth?: boolean;
  /** Exact acceptance has already captured the evaluated seller's canonical Listing and assignment. */
  ownAuthority?: RepricingRoundListing;
  capturedAsks?: RepricingRoundInputs["competingAsks"];
  economicsScope?: EconomicsScope;
  sellerMarketPolicies?: SellerMarketCurvePolicies;
}>;

export type RepricingRoundListing = Readonly<{
  listingId: string;
  sellerAccountId: string;
  inventoryItemId: string | null;
  catalogItemId: string;
  productId: string;
  priceAmount: string;
  priceCurrencyCode: string | null;
  quantityCap: number;
  listingVersion: number;
  listingStatus: "active" | "paused";
  pauseReason: string | null;
  categoryIds: readonly string[];
  grading: "graded" | "raw" | null;
  createdAt: string | null;
  costBasisAmount: string | null;
  costBasisCurrencyCode: string | null;
  policyId: string;
  policyRevision: string;
  rules: readonly RepricingRule[];
  maxChangesPerDay: number;
  /** Null unless the matched goal or guardrail requires Economics. */
  economics: RepricingListingEconomics | null;
  economicsRevision?: string | null;
  shippingBaskets?: ShippingBaskets | null;
}>;

export type RepricingRoundInputs = Readonly<{
  listings: readonly RepricingRoundListing[];
  competingAsks: readonly Readonly<{
    listingId: string;
    sellerAccountId: string;
    amount: string;
    currencyCode: string | null;
    pricingMode: "hard" | "derived";
  }>[];
  marketEstimate: Readonly<{ amount: string; currencyCode: string; freshUntil: string }> | null;
  lastSold: Readonly<{ amount: string; currencyCode: string | null; soldAt: string }> | null;
  /** Read only when a listing's rules read the curve; null when none does or none is served at capture. */
  demandCurve: DemandCurveWithPoints | null;
  healthDemandCurve?: DemandCurveWithPoints | null;
  healthEconomics?: ReadonlyMap<string, EconomicsResolution>;
  marketSources?: Readonly<{
    estimate: Readonly<{ version: number; estimatedAt: string }> | null;
    sale: Readonly<{ orderId: string; lineId: string; updatedAt: string }> | null;
  }>;
  sellerMarketCurves?: ReadonlyMap<string, DemandCurveWithPoints>;
  sellerMarketSources?: ReadonlyMap<string, SellerMarketSource>;
}>;

type ListingRow = Readonly<{
  listing_id: string;
  seller_account_id: string;
  inventory_item_id: string | null;
  catalog_catalog_item_id: string;
  product_id: string;
  price_amount: string;
  price_currency_code: string | null;
  quantity_cap: number;
  last_stream_version: number;
  status: "active" | "paused";
  pause_reason: string | null;
  grading: "graded" | "raw" | null;
  created_at: string | null;
  category_ids: readonly string[] | null;
  acquisition_cost_amount: string | null;
  acquisition_cost_currency_code: string | null;
  policy_id: string;
  policy_revision: string;
  rules: readonly RepricingRule[] | string;
  max_changes_per_day: number;
}>;

export type RepricingProductKey = Readonly<{ catalogItemId: string; productId: string }>;
export type RepricingCandidate = Readonly<{
  sellerAccountId: string;
  body: Pick<
    CreateRepricingPolicyCommand,
    "scope" | "excludedListingIds" | "rules" | "maxChangesPerDay" | "authoringIntent"
  >;
  replacingPolicyId?: string;
}>;

export const repricingProductKey = (product: RepricingProductKey): string =>
  JSON.stringify([product.catalogItemId, product.productId]);

export const repricingCandidateCte = `candidate AS (
  SELECT $3::jsonb->>'sellerAccountId' AS seller_account_id,
    $3::jsonb->>'replacingPolicyId' AS replacing_policy_id,
    $3::jsonb->'body'->'scope'->>'kind' AS scope_kind,
    ARRAY(SELECT jsonb_array_elements_text($3::jsonb->'body'->'scope'->'categoryIds')) AS scope_category_ids,
    ARRAY(SELECT jsonb_array_elements_text($3::jsonb->'body'->'scope'->'listingIds')) AS scope_listing_ids,
    ARRAY(SELECT jsonb_array_elements_text($3::jsonb->'body'->'excludedListingIds')) AS excluded_listing_ids,
    $3::jsonb->'body'->'rules' AS rules,
    ($3::jsonb->'body'->>'maxChangesPerDay')::integer AS max_changes_per_day
)`;

const productKeysCte = `products AS (
  SELECT * FROM unnest($1::text[], $2::text[]) AS keys(catalog_catalog_item_id, product_id)
)`;
const eligibleListingSql = `(listing.status = 'active'
  OR (listing.status = 'paused' AND listing.pause_reason = 'policy-input-missing'))`;

type ProductRow = { catalog_catalog_item_id: string; product_id: string };

export async function loadRepricingRoundInputs(
  db: PgQueryable,
  input: RepricingRoundCapture & Readonly<{ product: RepricingProductKey; candidate?: RepricingCandidate }>,
): Promise<RepricingRoundInputs> {
  const { product, ...page } = input;
  return (await loadRepricingRoundInputsPage(db, { ...page, products: [product] })).get(repricingProductKey(product))!;
}

export async function loadRepricingRoundInputsPage(
  db: PgQueryable,
  input: RepricingRoundCapture & Readonly<{ products: readonly RepricingProductKey[]; candidate?: RepricingCandidate }>,
): Promise<Map<string, RepricingRoundInputs>> {
  if (input.products.length > 500) throw new Error("Repricing pages cannot exceed 500 products.");
  const products = [...new Map(input.products.map((product) => [repricingProductKey(product), product])).values()];
  const rounds = new Map<string, PageRound>();
  for (const product of products) {
    rounds.set(repricingProductKey(product), {
      listings: [],
      competingAsks: [],
      marketEstimate: null,
      lastSold: null,
      demandCurve: null,
    });
  }
  if (!products.length) return rounds;
  if (input.ownAuthority && (products.length !== 1 || input.candidate))
    throw new Error("Exact authority captures one Product without a candidate.");
  const keys = [products.map((key) => key.catalogItemId), products.map((key) => key.productId)];
  const reads = [
    Promise.resolve().then(() =>
      input.ownAuthority
        ? { rows: [] }
        : db.query<ListingRow>(
            `WITH ${productKeysCte}, ${repricingCandidateCte}
       SELECT listing.listing_id, listing.seller_account_id, listing.inventory_item_id,
         listing.catalog_catalog_item_id, listing.product_id, listing.price_amount::text,
         listing.price_currency_code, listing.quantity_cap, listing.last_stream_version,
         listing.status, listing.pause_reason, listing.grading, listing.created_at::text,
         catalog_item.category_ids, inventory.acquisition_cost_amount::text,
         inventory.acquisition_cost_currency_code,
         CASE WHEN candidate.seller_account_id IS NULL THEN assignment.policy_id
           ELSE COALESCE(candidate.replacing_policy_id, 'repricing-candidate') END AS policy_id,
         CASE WHEN candidate.seller_account_id IS NULL THEN policy.updated_at::text
           ELSE statement_timestamp()::text END AS policy_revision,
         COALESCE(candidate.rules, policy.rules) AS rules,
         COALESCE(candidate.max_changes_per_day, policy.max_changes_per_day) AS max_changes_per_day
       FROM products
       JOIN pricing_market_listing_inputs AS listing USING (catalog_catalog_item_id, product_id)
       CROSS JOIN candidate
       LEFT JOIN pricing_catalog_item_inputs AS catalog_item
         ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id
       LEFT JOIN pricing_inventory_item_inputs AS inventory
         ON inventory.item_id = listing.inventory_item_id AND inventory.seller_account_id = listing.seller_account_id
       LEFT JOIN pricing_repricing_policy_assignments AS assignment
         ON candidate.seller_account_id IS NULL AND assignment.listing_id = listing.listing_id
       LEFT JOIN pricing_repricing_policies AS policy ON policy.policy_id = assignment.policy_id
       WHERE ${eligibleListingSql}
         AND ((candidate.seller_account_id IS NULL AND policy.status = 'active')
           OR (${candidateAssignmentSql}))
       ORDER BY policy_id, listing.listing_id`,
            [...keys, input.candidate ? JSON.stringify(input.candidate) : null],
          ),
    ),
    Promise.resolve().then(() =>
      input.capturedAsks
        ? { rows: [] }
        : db.query<
            ProductRow & {
              listing_id: string;
              seller_account_id: string;
              amount: string;
              price_currency_code: string | null;
              pricing_mode: "hard" | "derived";
            }
          >(
            `WITH ${productKeysCte}
       SELECT listing.catalog_catalog_item_id, listing.product_id, listing.listing_id,
         listing.seller_account_id, listing.price_amount::text AS amount, listing.price_currency_code,
         CASE WHEN assignment.listing_id IS NULL THEN 'hard' ELSE 'derived' END AS pricing_mode
       FROM products
       JOIN pricing_market_listing_inputs AS listing USING (catalog_catalog_item_id, product_id)
       LEFT JOIN pricing_repricing_policy_assignments AS assignment ON assignment.listing_id = listing.listing_id
       WHERE listing.status = 'active' ORDER BY listing.listing_id`,
            keys,
          ),
    ),
    Promise.resolve().then(() =>
      db.query<
        ProductRow & {
          amount: string;
          currency_code: string;
          fresh_until: string;
          estimate_version: string;
          estimated_at: string;
        }
      >(
        `WITH ${productKeysCte}
       SELECT estimate.catalog_catalog_item_id, estimate.product_id, estimate.amount::text,
         UPPER(estimate.currency_code) AS currency_code, estimate.fresh_until::text,
         estimate.estimate_version::text, estimate.estimated_at::text
       FROM products JOIN pricing_market_price_estimates AS estimate USING (catalog_catalog_item_id, product_id)`,
        keys,
      ),
    ),
    Promise.resolve().then(() =>
      db.query<
        ProductRow & {
          unit_price_amount: string;
          currency_code: string | null;
          sold_at: string;
          order_id: string;
          line_id: string;
          updated_at: string;
        }
      >(
        `WITH ${productKeysCte}
       SELECT DISTINCT ON (trade.catalog_catalog_item_id, trade.product_id)
         trade.catalog_catalog_item_id, trade.product_id, trade.unit_price_amount::text,
         NULL::text AS currency_code, trade.sold_at::text, trade.order_id, trade.line_id, trade.updated_at::text
       FROM products JOIN pricing_market_trades AS trade USING (catalog_catalog_item_id, product_id)
       WHERE trade.sold_at IS NOT NULL AND trade.excluded = false
       ORDER BY trade.catalog_catalog_item_id, trade.product_id, trade.sold_at DESC, trade.order_id DESC, trade.line_id DESC`,
        keys,
      ),
    ),
  ] as const;
  const [listings, asks, estimates, sales] = await Promise.all(reads).catch(async (error: unknown) => {
    await Promise.allSettled(reads);
    throw error;
  });
  const partition = (row: ProductRow) =>
    rounds.get(
      repricingProductKey({
        catalogItemId: row.catalog_catalog_item_id,
        productId: row.product_id,
      }),
    )!;
  if (input.ownAuthority) rounds.get(repricingProductKey(input.ownAuthority))!.listings.push(input.ownAuthority);
  if (input.capturedAsks) {
    if (products.length !== 1) throw new Error("Exact competitor capture belongs to one Product.");
    rounds.get(repricingProductKey(products[0]!))!.competingAsks.push(...input.capturedAsks);
  }
  for (const row of listings.rows)
    partition(row).listings.push({
      listingId: row.listing_id,
      sellerAccountId: row.seller_account_id,
      inventoryItemId: row.inventory_item_id,
      catalogItemId: row.catalog_catalog_item_id,
      productId: row.product_id,
      priceAmount: row.price_amount,
      priceCurrencyCode: row.price_currency_code,
      quantityCap: row.quantity_cap,
      listingVersion: Number(row.last_stream_version),
      listingStatus: row.status,
      pauseReason: row.pause_reason,
      categoryIds: row.category_ids ?? [],
      grading: row.grading,
      createdAt: row.created_at,
      costBasisAmount: row.acquisition_cost_amount,
      costBasisCurrencyCode: row.acquisition_cost_currency_code,
      policyId: row.policy_id,
      policyRevision: row.policy_revision,
      rules: typeof row.rules === "string" ? JSON.parse(row.rules) : row.rules,
      maxChangesPerDay: row.max_changes_per_day,
      economics: null,
    });
  for (const row of asks.rows)
    partition(row).competingAsks.push({
      listingId: row.listing_id,
      sellerAccountId: row.seller_account_id,
      amount: row.amount,
      currencyCode: row.price_currency_code,
      pricingMode: row.pricing_mode,
    });
  for (const row of estimates.rows)
    partition(row).marketEstimate = {
      amount: row.amount,
      currencyCode: row.currency_code,
      freshUntil: row.fresh_until,
    };
  for (const row of sales.rows)
    partition(row).lastSold = {
      amount: row.unit_price_amount,
      currencyCode: row.currency_code,
      soldAt: row.sold_at,
    };
  const privateCandidates = [
    ...listings.rows.map((row) => ({
      listing_id: row.listing_id,
      seller_account_id: row.seller_account_id,
      catalog_catalog_item_id: row.catalog_catalog_item_id,
      product_id: row.product_id,
      price_currency_code: row.price_currency_code,
    })),
    ...(input.ownAuthority
      ? [
          {
            listing_id: input.ownAuthority.listingId,
            seller_account_id: input.ownAuthority.sellerAccountId,
            catalog_catalog_item_id: input.ownAuthority.catalogItemId,
            product_id: input.ownAuthority.productId,
            price_currency_code: input.ownAuthority.priceCurrencyCode,
          },
        ]
      : []),
  ];
  const curveCandidates = privateCandidates.filter((row) => {
    const round = rounds.get(
      repricingProductKey({ catalogItemId: row.catalog_catalog_item_id, productId: row.product_id }),
    );
    return (
      round?.listings.some((listing) => listing.listingId === row.listing_id && readsDemandCurve(listing.rules)) ??
      false
    );
  });
  if (input.sellerMarketPolicies && curveCandidates.length > 0) {
    const evidenceCache = new Map<string, ReturnType<typeof readSellerMarketEvidence>>();
    const bindingCache = new Map<
      string,
      Promise<{ provider_condition: string; provider_variant: string; provider_language: string } | undefined>
    >();
    const privateCurves = await Promise.all(
      curveCandidates.map(async (row) => {
        if (!row.price_currency_code) return null;
        const bindingKey = `${row.catalog_catalog_item_id}:${row.product_id}`;
        let bindingPromise = bindingCache.get(bindingKey);
        if (!bindingPromise) {
          bindingPromise = db
            .query<{
              provider_condition: string;
              provider_variant: string;
              provider_language: string;
              catalog_product_key: string;
            }>(
              `SELECT provider_condition, provider_variant, provider_language
                 , catalog_product_key
                 FROM pricing_external_weekly_sale_buckets
                WHERE provider_key = 'tcgplayer' AND catalog_item_id = $1
                  AND week_start >= $2::timestamptz AND week_start <= $3::timestamptz
                  AND last_observed_at <= $3::timestamptz`,
              [
                row.catalog_catalog_item_id,
                new Date(
                  Date.parse(input.capturedAt) -
                    (input.sellerMarketPolicies?.demandCurve.historyDays ?? 90) * 86_400_000,
                ).toISOString(),
                input.capturedAt,
              ],
            )
            .then((result) => {
              const keys = new Set(result.rows.map((item) => item.catalog_product_key));
              if (keys.size !== 1 || !keys.has(row.product_id)) return undefined;
              const tuple = result.rows[0];
              return tuple
                ? {
                    provider_condition: tuple.provider_condition,
                    provider_variant: tuple.provider_variant,
                    provider_language: tuple.provider_language,
                  }
                : undefined;
            });
          bindingCache.set(bindingKey, bindingPromise);
        }
        const tuple = await bindingPromise;
        if (!tuple) return null;
        const evidenceKey = `${row.seller_account_id}:${row.catalog_catalog_item_id}:${row.price_currency_code}`;
        let evidencePromise = evidenceCache.get(evidenceKey);
        if (!evidencePromise) {
          evidencePromise = readSellerMarketEvidence(db, {
            sellerAccountId: row.seller_account_id,
            catalogItemId: row.catalog_catalog_item_id,
            currencyCode: row.price_currency_code,
            since: new Date(
              Date.parse(input.capturedAt) - DEMAND_CURVE_LAUNCH_POLICY_VALUE.historyDays * 86_400_000,
            ).toISOString(),
            asOf: input.capturedAt,
          });
          evidenceCache.set(evidenceKey, evidencePromise);
        }
        const evidence = await evidencePromise;
        const built = buildSellerMarketCurve({
          evidence,
          catalogItemId: row.catalog_catalog_item_id,
          productId: row.product_id,
          condition: tuple.provider_condition,
          variant: tuple.provider_variant,
          language: tuple.provider_language,
          currencyCode: row.price_currency_code,
          asOf: input.capturedAt,
          policies: input.sellerMarketPolicies,
        });
        return built ? { row, built } : null;
      }),
    );
    for (const privateCurve of privateCurves) {
      if (!privateCurve) continue;
      const round = rounds.get(
        repricingProductKey({
          catalogItemId: privateCurve.row.catalog_catalog_item_id,
          productId: privateCurve.row.product_id,
        }),
      )!;
      round.sellerMarketCurves ??= new Map();
      round.sellerMarketSources ??= new Map();
      round.sellerMarketCurves.set(privateCurve.row.listing_id, privateCurve.built.curve);
      round.sellerMarketSources.set(privateCurve.row.listing_id, privateCurve.built.source);
    }
  }
  if (input.ownAuthority) {
    const sealed = rounds.get(repricingProductKey(input.ownAuthority))!;
    const estimate = estimates.rows[0];
    const sale = sales.rows[0];
    sealed.marketSources = {
      estimate: estimate
        ? { version: Number(estimate.estimate_version), estimatedAt: new Date(estimate.estimated_at).toISOString() }
        : null,
      sale: sale
        ? { orderId: sale.order_id, lineId: sale.line_id, updatedAt: new Date(sale.updated_at).toISOString() }
        : null,
    };
  }
  await readGoalInputs(db, input, products, rounds);
  return rounds;
}

type PageRound = {
  listings: RepricingRoundListing[];
  competingAsks: Array<RepricingRoundInputs["competingAsks"][number]>;
  marketEstimate: RepricingRoundInputs["marketEstimate"];
  lastSold: RepricingRoundInputs["lastSold"];
  demandCurve: RepricingRoundInputs["demandCurve"];
  healthDemandCurve?: NonNullable<RepricingRoundInputs["demandCurve"]>;
  healthEconomics?: Map<string, EconomicsResolution>;
  marketSources?: NonNullable<RepricingRoundInputs["marketSources"]>;
  sellerMarketCurves?: Map<string, DemandCurveWithPoints>;
  sellerMarketSources?: Map<string, SellerMarketSource>;
};

/**
 * The page's curves in one versions and one points query, then one Economics
 * resolve per listing whose matched chain requires it, sequentially so a
 * 500-product page never fans out across the pool. A page whose rules read
 * no curve reads none.
 */
async function readGoalInputs(
  db: PgQueryable,
  input: RepricingRoundCapture,
  products: readonly RepricingProductKey[],
  rounds: ReadonlyMap<string, PageRound>,
): Promise<void> {
  const identities = input.includeHealth
    ? products
    : products.filter((product) =>
        rounds.get(repricingProductKey(product))!.listings.some((listing) => readsDemandCurve(listing.rules)),
      );
  if (identities.length === 0) return;
  const curves = await listDemandCurvesAsOf(db, { identities, asOf: input.capturedAt }).catch((error: unknown) => {
    throw new RepricingDemandCurveReadError({ cause: error });
  });
  for (const curve of curves) {
    const round = rounds.get(repricingProductKey(curve))!;
    if (input.includeHealth) round.healthDemandCurve = curve;
    if (round.listings.some((listing) => readsDemandCurve(listing.rules))) round.demandCurve = curve;
  }
  const readsBaskets = (listing: RepricingRoundListing) =>
    listing.rules.some((rule) => rule.directive.guardrails?.some(usesShippingThreshold));
  const automatic = new Set<string>();
  const sellers = new Set(
    Array.from(rounds.values()).flatMap((round) =>
      round.listings.filter(readsBaskets).map((listing) => {
        if (
          listing.rules.some((rule) =>
            rule.directive.guardrails?.some(
              (guard) =>
                guard.kind === "shipping-threshold-snap" && guard.enabled !== false && guard.costSource === "orders",
            ),
          )
        )
          automatic.add(listing.sellerAccountId);
        return listing.sellerAccountId;
      }),
    ),
  );
  // The Trades Tape describes native orders only. Never substitute that
  // basket mix for a connection's missing order history.
  const baskets =
    sellers.size && input.economicsScope?.kind !== "channel-connection"
      ? await readShippingBaskets(
          db,
          [...sellers],
          input.capturedAt,
          input.policy.shippingBasketHistoryDays ?? REPRICING_ENGINE_LAUNCH_POLICY_VALUE.shippingBasketHistoryDays,
          automatic,
        )
      : null;
  for (const round of rounds.values()) {
    for (const [index, listing] of round.listings.entries()) {
      if (!requiresGoalEconomics(round, listing, input.capturedAt, input.policy)) continue;
      const resolved = await resolveListingEconomics(input, round, listing);
      const resolution = resolved.resolution;
      round.listings[index] = {
        ...listing,
        economics: resolved.goal,
        ...(readsBaskets(listing)
          ? {
              economicsRevision:
                resolution?.kind === "resolved" ? resolution.economics.revision : (resolution?.revision ?? null),
              shippingBaskets: baskets?.get(listing.sellerAccountId)?.get(listing.priceCurrencyCode!) ?? null,
            }
          : {}),
      };
      if ((input.includeHealth || input.ownAuthority) && resolved.resolution) {
        round.healthEconomics ??= new Map();
        round.healthEconomics.set(listing.listingId, resolved.resolution);
      }
    }
  }
}

/** Reject an entire incomplete or
 * excluded order rather than treating its surviving lines as solo sales. */
async function readShippingBaskets(
  db: PgQueryable,
  sellers: readonly string[],
  capturedAt: string,
  historyDays: number,
  automatic: ReadonlySet<string>,
) {
  const result = await db.query<{
    seller_account_id: string;
    currency_code: string;
    samples: ShippingBaskets["samples"];
  }>(
    `WITH candidates AS MATERIALIZED (
       SELECT DISTINCT seller_account_id, order_id
       FROM pricing_market_trades
       WHERE seller_account_id = ANY($1::text[])
         AND sold_at BETWEEN $3::timestamptz AND $2::timestamptz
     ), orders AS (
       SELECT seller_account_id, order_id, min(currency_code) AS currency_code,
         sum(unit_price_amount * quantity) AS total
       FROM candidates JOIN pricing_market_trades USING (seller_account_id, order_id)
       GROUP BY seller_account_id, order_id
       HAVING bool_and(NOT excluded AND currency_code IS NOT NULL AND sold_at IS NOT NULL
         AND sold_at BETWEEN $3::timestamptz AND $2::timestamptz
         AND updated_at <= $2::timestamptz AND unit_price_amount > 0)
         AND min(currency_code) = max(currency_code)
     ), baskets AS (
       SELECT orders.seller_account_id, orders.currency_code, trade.unit_price_amount * 100 AS unit_cents,
         (orders.total - trade.unit_price_amount) * 100 AS remaining_cents, sum(trade.quantity) AS units
       FROM orders JOIN pricing_market_trades AS trade USING (seller_account_id, order_id)
       GROUP BY orders.seller_account_id, orders.currency_code, trade.unit_price_amount, orders.total
     )
     SELECT seller_account_id, currency_code, jsonb_agg(jsonb_build_object(
       'unitCents', unit_cents, 'remainingCents', remaining_cents, 'units', units
     ) ORDER BY unit_cents, remaining_cents) AS samples
     FROM baskets GROUP BY seller_account_id, currency_code`,
    [sellers, capturedAt, new Date(Date.parse(capturedAt) - historyDays * 86_400_000).toISOString()],
  );
  const bySeller = new Map<string, Map<string, ShippingBaskets>>();
  const coverage = await readShippingEvidencePage(
    db,
    result.rows
      .filter((row) => automatic.has(row.seller_account_id))
      .map((row) => ({ seller: row.seller_account_id, currency: row.currency_code })),
    historyDays,
    capturedAt,
  );
  for (const { seller_account_id: sellerAccountId, currency_code: currencyCode, samples } of result.rows) {
    const matched = automatic.has(sellerAccountId) ? coverage(sellerAccountId, currencyCode) : undefined;
    const observations = matched?.observations.map(({ subtotal, netCents }) => ({ subtotal, netCents }));
    const currencies = bySeller.get(sellerAccountId) ?? new Map<string, ShippingBaskets>();
    currencies.set(currencyCode, {
      sellerAccountId,
      currencyCode,
      samples,
      ...(matched ? { observations, observedSamples: matched.samples } : {}),
      version: sha256(
        observations
          ? [sellerAccountId, currencyCode, samples, observations, matched?.samples]
          : [sellerAccountId, currencyCode, samples],
      ),
    });
    bySeller.set(sellerAccountId, currencies);
  }
  return bySeller;
}

/** Economics at the capture instant for one unit, valued at the currency-equal estimate or else the listing price. */
async function resolveListingEconomics(
  input: RepricingRoundCapture,
  round: RepricingRoundInputs,
  listing: RepricingRoundListing,
): Promise<Readonly<{ goal: RepricingListingEconomics; resolution: EconomicsResolution | null }>> {
  if (listing.inventoryItemId === null) {
    return {
      goal: { availability: "unavailable", reason: "inventory-item-missing" },
      resolution: null,
    };
  }
  // A matched rule implies a denominated listing price.
  const currency = listing.priceCurrencyCode!.trim().toUpperCase();
  const estimate = round.marketEstimate;
  try {
    const resolution = await input.economics.resolve({
      accountId: listing.sellerAccountId,
      scope: input.economicsScope ?? { kind: "native-marketplace" },
      catalogItemId: listing.catalogItemId,
      inventoryItemId: listing.inventoryItemId,
      marketUnitPrice: {
        amount: normalizeMoneyAmount(
          estimate?.currencyCode.toUpperCase() === currency ? estimate.amount : listing.priceAmount,
        ),
        currency: currency.toLowerCase(),
      },
      quantity: 1,
      effectiveAt: input.capturedAt,
    });
    return { goal: toEconomicsForPricingGoal(resolution), resolution };
  } catch (error) {
    throw new RepricingEconomicsResolveError(listing.listingId, { cause: error });
  }
}

export async function listCandidateRepricingProducts(
  db: PgQueryable,
  candidate: RepricingCandidate,
  after: RepricingProductKey | null,
): Promise<readonly RepricingProductKey[]> {
  const result = await db.query<ProductRow>(
    `WITH ${repricingCandidateCte}
     SELECT DISTINCT listing.catalog_catalog_item_id, listing.product_id
     FROM pricing_market_listing_inputs AS listing
     CROSS JOIN candidate
     LEFT JOIN pricing_catalog_item_inputs AS catalog_item ON catalog_item.catalog_item_id = listing.catalog_catalog_item_id
     WHERE ${eligibleListingSql} AND (${candidateAssignmentSql})
       AND ($1::text IS NULL OR (listing.catalog_catalog_item_id, listing.product_id) > ($1::text, $2::text))
     ORDER BY listing.catalog_catalog_item_id, listing.product_id LIMIT 500`,
    [after?.catalogItemId ?? null, after?.productId ?? null, JSON.stringify(candidate)],
  );
  return result.rows.map((row) => ({ catalogItemId: row.catalog_catalog_item_id, productId: row.product_id }));
}

export async function getRepricingProductForListing(
  db: PgQueryable,
  listingId: string,
): Promise<Readonly<{ catalogItemId: string; productId: string }> | null> {
  const result = await db.query<{ catalog_catalog_item_id: string; product_id: string }>(
    `SELECT catalog_catalog_item_id, product_id
     FROM pricing_market_listing_inputs
     WHERE listing_id = $1`,
    [listingId],
  );
  const row = result.rows[0];
  return row ? { catalogItemId: row.catalog_catalog_item_id, productId: row.product_id } : null;
}

export async function listAssignedRepricingProducts(
  db: PgQueryable,
  params: Readonly<{
    after: Readonly<{ catalogItemId: string; productId: string }> | null;
    limit: number;
  }>,
): Promise<readonly Readonly<{ catalogItemId: string; productId: string }>[]> {
  const result = await db.query<{ catalog_catalog_item_id: string; product_id: string }>(
    `SELECT DISTINCT listing.catalog_catalog_item_id, listing.product_id
     FROM pricing_repricing_policy_assignments AS assignment
     JOIN pricing_market_listing_inputs AS listing
       ON listing.listing_id = assignment.listing_id
     JOIN pricing_repricing_policies AS policy
       ON policy.policy_id = assignment.policy_id
     WHERE (listing.status = 'active' OR (listing.status = 'paused' AND listing.pause_reason = 'policy-input-missing'))
       AND policy.status = 'active'
       AND ($1::text IS NULL OR (listing.catalog_catalog_item_id, listing.product_id) > ($1, $2))
     ORDER BY listing.catalog_catalog_item_id, listing.product_id
     LIMIT $3`,
    [params.after?.catalogItemId ?? null, params.after?.productId ?? null, params.limit],
  );
  return result.rows.map((row) => ({
    catalogItemId: row.catalog_catalog_item_id,
    productId: row.product_id,
  }));
}

export async function isRepricingPolicyRevisionActive(
  db: PgQueryable,
  input: Readonly<{ policyId: string; policyRevision: string }>,
): Promise<boolean> {
  const result = await db.query<{ active: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM pricing_repricing_policies
       WHERE policy_id = $1
         AND status = 'active'
         AND updated_at::text = $2
         AND NOT EXISTS (
           SELECT 1 FROM pricing_repricing_halts AS halt
           WHERE halt.seller_account_id = pricing_repricing_policies.seller_account_id AND halt.engaged
         )
     ) AS active`,
    [input.policyId, input.policyRevision],
  );
  return result.rows[0]?.active ?? false;
}

export async function hasEvaluationStream(db: PgQueryable, streamId: string): Promise<boolean> {
  const result = await db.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM event_store_streams WHERE stream_id = $1) AS present`,
    [streamId],
  );
  return result.rows[0]?.present ?? false;
}

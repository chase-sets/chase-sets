import { createHash } from "node:crypto";
import type {
  MarketplaceBulkListingPriceUpdateInput,
  MarketplaceCreateListingInput,
  MarketplaceListingServices,
} from "../../../support/request-support/marketplace-listings";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { isMarketEstimateCurrentAt } from "@chase-sets/market-estimate-display";
import { createInternalId } from "@chase-sets/primitives/typed-ids";
import {
  createDurableJobExecutionContext,
  createDurableJobProgressCheckpoint,
  createPostgresDurableJobStore,
  isDurableJobHandoffError,
  runDurableJobSideEffect,
  type DurableJobEvent,
  type DurableJobExecutionContext,
  type DurableJobPublicSnapshot,
  type DurableJobRecord,
  toDurableJobPublicSnapshot,
} from "@chase-sets/platform-runtime/durable-job-store";
import {
  createPostgresDurableJobWorkUnitStore,
  isDurableJobWorkUnitTerminalAccepted,
  refuseDurableJobWorkUnitWhoseClaimsRanOut,
  type DurableJobWorkUnitRecord,
  type DurableJobWorkUnitSummary,
  type DurableJobWorkUnitTerminalOutcome,
} from "@chase-sets/platform-runtime/durable-job-work-units";
import {
  getAccountRecommendation,
  explainAccountPricingSignals,
  listAccountRecommendations,
  listAccountRecommendationsByIds,
  recommendAccountPrice,
  type AccountRecommendationListItem,
} from "../read-model/queries";
import { buildPricingRecommendationProjectionHandlers } from "../read-model/projection";
import {
  decidePricingRecommendation,
  evolvePricingRecommendation,
  initialPricingRecommendationState,
  type PricingMarketSignalType,
  type PricingRecommendationCommand,
  type PricingRecommendationEvent,
  type PricingRecommendationState,
} from "../domain/domain";

type PricingRecommendationRuntimeDeps = Readonly<{
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
}>;

/** `unknown` means the target's commit could not be established; only those targets are re-sent. */
export type PricingMarketplaceListingOutcome = Readonly<{
  listingId: string;
  outcome: "applied" | "no_op" | "conflict" | "error" | "unknown";
  version: number;
  message?: string;
}>;

/** Marketplace refused the command and wrote nothing. Any other failure of a command may have been applied. */
export class PricingListingRefusedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PricingListingRefusedError";
  }
}

export type PricingMarketplaceListing = Pick<
  Awaited<ReturnType<MarketplaceListingServices["loadListingState"]>>,
  "priceAmount" | "priceCurrencyCode" | "quantityCap" | "status"
> &
  Readonly<{ version: number }>;

/**
 * The Marketplace ports `applyRecommendations` drives. Price updates for an
 * account's selected recommendations go through ONE bulk call (repeated only
 * for listings that changed while it was sent), part of the m113
 * repricing-at-scale throughput lane, instead of a
 * `previewListingTerms` + `updateListingPrice` round trip per listing --
 * Marketplace resolves the account's terms session and applies every
 * listing's price server-side, so there is nothing left to preview or
 * confirm from this side.
 */
export type PricingMarketplaceListingGateway = Readonly<{
  /** No batch id: each update is its own attempt, so a rerun is judged again instead of answered from a batch. */
  applyBulkListingPriceUpdates: (
    body: Readonly<{ updates: readonly MarketplaceBulkListingPriceUpdateInput[] }>,
    options?: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<Readonly<{ items: readonly PricingMarketplaceListingOutcome[] }>>;
  /** Rejects with `PricingListingRefusedError` when Marketplace refuses the draft. */
  createListing: (
    body: MarketplaceCreateListingInput,
    options?: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<{ id?: string; listing_id?: string }>;
  /** The listing as Marketplace holds it now, with its stream version, or null when this seller has no such listing. */
  readListing: (listingId: string) => Promise<PricingMarketplaceListing | null>;
}>;

export type RefreshCandidate = Readonly<{
  actionType: "active-listing-price-update" | "draft-listing-price-update" | "draft-listing-create";
  sellerAccountId: string;
  catalogItemId: string;
  productId: string;
  listingId: string | null;
  inventoryItemId: string | null;
  currentPriceAmount: string | null;
  currentPriceCurrencyCode: string | null;
  currentPriceSourceVersion: number | null;
  quantityCap: number | null;
  marketEstimateAmount: string | null;
  marketEstimateCurrencyCode: string | null;
  competitorPriceAmount: string | null;
  competitorPriceCurrencyCode: string | null;
  offerPriceAmount: string | null;
  offerPriceCurrencyCode: string | null;
}>;

export type PricingRecommendationJobAction = "refresh" | "apply" | "dismiss";

/** The prices the seller was shown when asking to apply a recommendation. */
export type PricingRecommendationApprovedPrice = Readonly<{
  recommendationId: string;
  /** The suggested price. */
  priceAmount: string;
  priceCurrencyCode: string;
  /** The listing's price beside it, in the same currency. Null for a listing that is still to be created. */
  currentPriceAmount: string | null;
}>;

export type PricingRecommendationJobPayload = Readonly<{
  action: PricingRecommendationJobAction;
  accountId: string;
  recommendationIds: readonly string[];
  /** For `apply`. Requests queued by earlier releases have none, and a recommendation without one is not sent. */
  approvedPrices?: readonly PricingRecommendationApprovedPrice[];
}>;

export type PricingRecommendationJobProgress = Readonly<{
  phase: "queued" | "processing" | "completed" | "failed";
  completed: number;
  total: number;
  message: string | null;
}>;

export type PricingRecommendationJobResult = Readonly<{
  proposedCount?: number;
  noRecommendationCount?: number;
  appliedCount?: number;
  failedCount?: number;
  alreadyHandledCount?: number;
  refusedRecommendations?: readonly PricingRecommendationRefusal[];
  unconfirmedRecommendationIds?: readonly string[];
  dismissedCount?: number;
}>;

export type PricingRecommendationRefusal = Readonly<{
  recommendationId: string;
  /** What the seller reads. */
  reason: string;
}>;

export type PricingRecommendationApplyResult = Readonly<{
  appliedCount: number;
  /** Refused, each with its reason on the recommendation. */
  failedCount: number;
  /** The same reasons, for a reader whose list of recommendations does not have them yet. */
  refusedRecommendations?: readonly PricingRecommendationRefusal[];
  /** Applied or dismissed by another request, so there was nothing left to do. */
  alreadyHandledCount?: number;
  /** Recommendations whose outcome is not known. They keep their status and can be applied again. */
  unconfirmedRecommendationIds?: readonly string[];
}>;

/** `refused` is recorded with its reason. `unconfirmed` is not recorded: it may have been applied, or may pass later. */
type RecommendationDecision =
  | Readonly<{ status: "applied"; listingId: string }>
  | Readonly<{ status: "refused"; reason: string }>
  | Readonly<{ status: "unconfirmed" }>;

type CurrentRecommendation = Readonly<{
  state: PricingRecommendationState;
  /** How many of its suggestions were applied, and when the last one was. */
  appliedCount: number;
  lastAppliedAt: string | null;
  /** Where in the event log its suggested price was last set. */
  suggestedAtPosition: bigint;
}>;

const RECORD_DECISION_ATTEMPTS = 3;
/** How often a price is judged against its listing again after the listing changed while the price was sent. */
const PRICE_UPDATE_ROUNDS = 3;
const LISTING_PRICE_CHANGED =
  "The listing's price has changed since this was recommended. Choose Refresh to update the suggestions, then choose again.";
const SUGGESTED_PRICE_CHANGED = "The suggested price has changed. Check it, then apply it again.";
const SUGGESTED_PRICE_NOT_SHOWN = "Check the suggested price, then apply it again.";
const NEWER_RECOMMENDATION = "Another recommendation for this listing is newer, so this one was not used.";
/** What the seller reads when a job stops. The error behind it is only logged. */
const JOB_STOPPED: Readonly<Record<PricingRecommendationJobAction, string>> = {
  refresh: "We couldn't finish refreshing these. Try again.",
  apply: "We couldn't finish applying these. Check the list, then apply the rest again.",
  dismiss: "We couldn't finish dismissing these. Try again.",
};
/** The same for one recommendation of a request to dismiss several. */
const DISMISS_FAILED = "We couldn't dismiss this one. Try again.";
/**
 * Queued under its own name, because workers of releases that know only `apply` do not look at the approved prices.
 * They leave such a job for a worker that does.
 */
const JOB_KINDS: Readonly<Record<PricingRecommendationJobAction, string>> = {
  refresh: "refresh",
  apply: "apply-approved",
  dismiss: "dismiss",
};

type PricingRecommendationWorkUnitPayload = Readonly<{
  recommendationId: string;
}>;

type PricingRecommendationWorkUnitResult = Readonly<{
  recommendationId: string;
  status: "dismissed" | "skipped" | "failed";
  message: string | null;
}>;

export type PricingRecommendationJob = DurableJobRecord<
  PricingRecommendationJobPayload,
  PricingRecommendationJobProgress,
  PricingRecommendationJobResult
>;

export type PricingRecommendationJobStatus = DurableJobPublicSnapshot<
  PricingRecommendationJobProgress,
  PricingRecommendationJobResult
>;

export type PricingRecommendationCommandSnapshot = Readonly<{
  recommendationId: string;
  accountId: string;
  status: PricingRecommendationState["status"];
  recommendedListAmount: number | null;
  recommendationReason: string | null;
  publishedAt: string | null;
  version: number;
}>;

export function toPricingRecommendationJobStatus(job: PricingRecommendationJob): PricingRecommendationJobStatus {
  return { ...toDurableJobPublicSnapshot(job), jobKind: job.payload.action };
}

function moneyNumber(value: string | number | null) {
  if (value === null) {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? Number(parsed.toFixed(2)) : null;
}

function moneyString(value: number) {
  return value.toFixed(2);
}

function safeIdPart(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function recommendationIdFor(candidate: RefreshCandidate) {
  const targetId = candidate.actionType === "draft-listing-create" ? candidate.inventoryItemId : candidate.listingId;
  return [
    "rec",
    safeIdPart(candidate.sellerAccountId),
    safeIdPart(candidate.actionType),
    safeIdPart(targetId ?? candidate.catalogItemId),
  ].join("_");
}

export function recommendedAmount(candidate: RefreshCandidate):
  | Readonly<{
      kind: "recommendation";
      marketPriceAmount: number;
      marketSignalType: PricingMarketSignalType;
      currencyCode: string;
      recommendedListAmount: number;
      reason: string;
    }>
  | Readonly<{ kind: "no-recommendation"; reason: "currency-input-incomplete-or-mismatched" | "no-anchor" }> {
  const targetCurrencyCode =
    candidate.currentPriceAmount === null
      ? (candidate.marketEstimateCurrencyCode ??
        candidate.competitorPriceCurrencyCode ??
        candidate.offerPriceCurrencyCode)
      : candidate.currentPriceCurrencyCode;
  if (
    (candidate.currentPriceAmount === null) !== (candidate.currentPriceCurrencyCode === null) ||
    (targetCurrencyCode !== null && !/^[A-Z]{3}$/.test(targetCurrencyCode)) ||
    (candidate.currentPriceAmount !== null && (!targetCurrencyCode || !candidate.currentPriceSourceVersion))
  ) {
    return { kind: "no-recommendation", reason: "currency-input-incomplete-or-mismatched" };
  }
  const anchors = [
    [candidate.marketEstimateAmount, candidate.marketEstimateCurrencyCode],
    [candidate.competitorPriceAmount, candidate.competitorPriceCurrencyCode],
    [candidate.offerPriceAmount, candidate.offerPriceCurrencyCode],
  ] as const;
  if (
    anchors.some(
      ([amount, currencyCode]) =>
        (amount === null) !== (currencyCode === null) ||
        (amount !== null && targetCurrencyCode !== null && currencyCode !== targetCurrencyCode),
    )
  ) {
    return { kind: "no-recommendation", reason: "currency-input-incomplete-or-mismatched" };
  }
  const compatible = (amount: string | null, currencyCode: string | null) =>
    amount !== null && currencyCode !== null && (targetCurrencyCode === null || currencyCode === targetCurrencyCode)
      ? moneyNumber(amount)
      : null;
  const estimate = compatible(candidate.marketEstimateAmount, candidate.marketEstimateCurrencyCode);
  const competitor = compatible(candidate.competitorPriceAmount, candidate.competitorPriceCurrencyCode);
  const offer = compatible(candidate.offerPriceAmount, candidate.offerPriceCurrencyCode);
  if (estimate !== null && candidate.marketEstimateCurrencyCode) {
    // A fresh estimate anchors the recommendation even when a competitor is
    // cheaper; competition is the fallback only when no current estimate exists.
    return {
      kind: "recommendation",
      marketPriceAmount: estimate,
      marketSignalType: "market-estimate" as PricingMarketSignalType,
      currencyCode: candidate.marketEstimateCurrencyCode,
      recommendedListAmount: Math.max(0.01, Number((estimate - 0.01).toFixed(2))),
      reason: "Priced one cent below the fresh Market Price estimate.",
    };
  }
  if (competitor !== null && candidate.competitorPriceCurrencyCode) {
    return {
      kind: "recommendation",
      marketPriceAmount: competitor,
      marketSignalType: "competition" as PricingMarketSignalType,
      currencyCode: candidate.competitorPriceCurrencyCode,
      recommendedListAmount: Math.max(0.01, Number((competitor - 0.01).toFixed(2))),
      reason: "Priced one cent below the lowest competing active listing.",
    };
  }
  if (offer !== null && candidate.offerPriceCurrencyCode) {
    return {
      kind: "recommendation",
      marketPriceAmount: offer,
      marketSignalType: "offer" as PricingMarketSignalType,
      currencyCode: candidate.offerPriceCurrencyCode,
      recommendedListAmount: offer,
      reason: "Matched to the highest submitted buyer offer.",
    };
  }
  return { kind: "no-recommendation", reason: "no-anchor" };
}

/** A stale estimate is withheld whole, so the candidate falls back to its next anchor. */
function currentMarketEstimate(
  row: Readonly<{
    market_estimate_amount: string | null;
    market_estimate_currency_code: string | null;
    market_estimate_fresh_until: Date | null;
  }>,
  asOf: string,
): Pick<RefreshCandidate, "marketEstimateAmount" | "marketEstimateCurrencyCode"> {
  const current =
    row.market_estimate_fresh_until !== null &&
    isMarketEstimateCurrentAt(new Date(row.market_estimate_fresh_until).toISOString(), asOf);
  return {
    marketEstimateAmount: current ? row.market_estimate_amount : null,
    marketEstimateCurrencyCode: current ? row.market_estimate_currency_code : null,
  };
}

async function listRefreshCandidates(db: PgQueryable, accountId: string, asOf: string): Promise<RefreshCandidate[]> {
  const listingResult = await db.query<{
    action_type: RefreshCandidate["actionType"];
    seller_account_id: string;
    catalog_catalog_item_id: string;
    product_id: string;
    listing_id: string;
    inventory_item_id: string | null;
    current_price_amount: string;
    current_price_currency_code: string | null;
    current_price_source_version: number;
    quantity_cap: number;
    market_estimate_amount: string | null;
    market_estimate_currency_code: string | null;
    market_estimate_fresh_until: Date | null;
    competitor_price_amount: string | null;
    competitor_price_currency_code: string | null;
    offer_price_amount: string | null;
    offer_price_currency_code: string | null;
  }>(
    `SELECT
       CASE
         WHEN listing.status = 'active' THEN 'active-listing-price-update'
         ELSE 'draft-listing-price-update'
       END AS action_type,
       listing.seller_account_id,
       listing.catalog_catalog_item_id,
       listing.product_id,
       listing.listing_id,
       listing.inventory_item_id,
       listing.price_amount::text AS current_price_amount,
       listing.price_currency_code AS current_price_currency_code,
       listing.last_stream_version AS current_price_source_version,
       listing.quantity_cap,
       estimate.amount::text AS market_estimate_amount,
       UPPER(estimate.currency_code) AS market_estimate_currency_code,
       estimate.fresh_until AS market_estimate_fresh_until,
       competitor.amount AS competitor_price_amount,
       CASE WHEN competitor.amount IS NULL THEN NULL ELSE listing.price_currency_code END AS competitor_price_currency_code,
       offer.amount AS offer_price_amount,
       CASE WHEN offer.amount IS NULL THEN NULL ELSE listing.price_currency_code END AS offer_price_currency_code
     FROM pricing_market_listing_inputs AS listing
     LEFT JOIN pricing_market_price_estimates AS estimate
       ON estimate.catalog_catalog_item_id = listing.catalog_catalog_item_id
      AND estimate.product_id = listing.product_id
      AND UPPER(estimate.currency_code) = listing.price_currency_code
     LEFT JOIN LATERAL (
         SELECT MIN(other.price_amount)::text AS amount
         FROM pricing_market_listing_inputs AS other
         WHERE other.catalog_catalog_item_id = listing.catalog_catalog_item_id
           AND other.product_id = listing.product_id
           AND other.status = 'active'
           AND other.seller_account_id <> listing.seller_account_id
           AND other.price_currency_code = listing.price_currency_code
           AND other.last_stream_version > 0
     ) AS competitor ON true
     LEFT JOIN LATERAL (
         SELECT MAX(candidate.price_amount)::text AS amount
         FROM pricing_buyer_offer_inputs AS candidate
         WHERE candidate.catalog_catalog_item_id = listing.catalog_catalog_item_id
           AND candidate.product_id = listing.product_id
           AND candidate.status = 'submitted'
           AND candidate.price_currency_code = listing.price_currency_code
           AND candidate.last_stream_version > 0
     ) AS offer ON true
     WHERE listing.seller_account_id = $1
       AND listing.status IN ('active', 'draft')`,
    [accountId],
  );

  const inventoryResult = await db.query<{
    seller_account_id: string;
    catalog_catalog_item_id: string;
    product_id: string;
    inventory_item_id: string;
    available_quantity: number;
    market_estimate_amount: string | null;
    market_estimate_currency_code: string | null;
    market_estimate_fresh_until: Date | null;
    competitor_price_amount: string | null;
    competitor_price_currency_code: string | null;
    offer_price_amount: string | null;
    offer_price_currency_code: string | null;
  }>(
    `SELECT
       item.seller_account_id,
       item.catalog_catalog_item_id,
       item.product_id,
       item.item_id AS inventory_item_id,
       GREATEST(
         item.total_quantity
           - COALESCE(active_holds.held_quantity, 0)
           - COALESCE(active_listings.listed_quantity, 0),
         0
       )::integer AS available_quantity,
       estimate.amount::text AS market_estimate_amount,
       UPPER(estimate.currency_code) AS market_estimate_currency_code,
       estimate.fresh_until AS market_estimate_fresh_until,
       competitor.amount AS competitor_price_amount,
       competitor.currency_code AS competitor_price_currency_code,
       offer.amount AS offer_price_amount,
       offer.currency_code AS offer_price_currency_code
     FROM pricing_inventory_item_inputs AS item
     LEFT JOIN pricing_market_price_estimates AS estimate
       ON estimate.catalog_catalog_item_id = item.catalog_catalog_item_id
      AND estimate.product_id = item.product_id
     LEFT JOIN LATERAL (
         SELECT MIN(other.price_amount)::text AS amount,
                MIN(other.price_currency_code) AS currency_code
         FROM pricing_market_listing_inputs AS other
         WHERE other.catalog_catalog_item_id = item.catalog_catalog_item_id
           AND other.product_id = item.product_id
           AND other.status = 'active'
           AND other.seller_account_id <> item.seller_account_id
           AND other.price_currency_code IS NOT NULL
           AND other.last_stream_version > 0
         HAVING COUNT(DISTINCT other.price_currency_code) = 1
     ) AS competitor ON true
     LEFT JOIN LATERAL (
         SELECT MAX(candidate.price_amount)::text AS amount,
                MIN(candidate.price_currency_code) AS currency_code
         FROM pricing_buyer_offer_inputs AS candidate
         WHERE candidate.catalog_catalog_item_id = item.catalog_catalog_item_id
           AND candidate.product_id = item.product_id
           AND candidate.status = 'submitted'
           AND candidate.price_currency_code IS NOT NULL
           AND candidate.last_stream_version > 0
         HAVING COUNT(DISTINCT candidate.price_currency_code) = 1
     ) AS offer ON true
     LEFT JOIN (
       SELECT item_id, SUM(quantity)::integer AS held_quantity
       FROM pricing_inventory_hold_inputs
       WHERE status = 'active'
       GROUP BY item_id
     ) AS active_holds ON active_holds.item_id = item.item_id
     LEFT JOIN (
       SELECT inventory_item_id, SUM(quantity_cap) AS listed_quantity
       FROM pricing_market_listing_inputs
       WHERE status IN ('active', 'draft')
         AND inventory_item_id IS NOT NULL
       GROUP BY inventory_item_id
     ) AS active_listings ON active_listings.inventory_item_id = item.item_id
     WHERE item.seller_account_id = $1`,
    [accountId],
  );

  return [
    ...listingResult.rows.map((row) => ({
      actionType: row.action_type,
      sellerAccountId: row.seller_account_id,
      catalogItemId: row.catalog_catalog_item_id,
      productId: row.product_id,
      listingId: row.listing_id,
      inventoryItemId: row.inventory_item_id,
      currentPriceAmount: row.current_price_amount,
      currentPriceCurrencyCode: row.current_price_currency_code,
      currentPriceSourceVersion: row.current_price_source_version,
      quantityCap: row.quantity_cap,
      ...currentMarketEstimate(row, asOf),
      competitorPriceAmount: row.competitor_price_amount,
      competitorPriceCurrencyCode: row.competitor_price_currency_code,
      offerPriceAmount: row.offer_price_amount,
      offerPriceCurrencyCode: row.offer_price_currency_code,
    })),
    ...inventoryResult.rows
      .filter((row) => row.available_quantity > 0)
      .map((row) => ({
        actionType: "draft-listing-create" as const,
        sellerAccountId: row.seller_account_id,
        catalogItemId: row.catalog_catalog_item_id,
        productId: row.product_id,
        listingId: null,
        inventoryItemId: row.inventory_item_id,
        currentPriceAmount: null,
        currentPriceCurrencyCode: null,
        currentPriceSourceVersion: null,
        quantityCap: row.available_quantity,
        ...currentMarketEstimate(row, asOf),
        competitorPriceAmount: row.competitor_price_amount,
        competitorPriceCurrencyCode: row.competitor_price_currency_code,
        offerPriceAmount: row.offer_price_amount,
        offerPriceCurrencyCode: row.offer_price_currency_code,
      })),
  ];
}

function isSettled(status: PricingRecommendationState["status"]) {
  return status === "applied" || status === "dismissed";
}

export type PricingRecommendationServices = Readonly<{
  commandHandler: CommandHandler<PricingRecommendationCommand, PricingRecommendationState, PricingRecommendationEvent>;
  captureMarketSnapshot: (
    params: Readonly<{
      recommendationId: string;
      catalogItemId: string;
      accountId: string;
      marketPriceAmount: number;
      marketCurrency: string;
      observedAt?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ recommendationId: string; version: number }>;
  publishRecommendation: (
    params: Readonly<{
      recommendationId: string;
      accountId: string;
      recommendedListAmount: number;
      reason: string;
      publishedAt?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<PricingRecommendationCommandSnapshot>;
  listAccountRecommendations: (
    params: Parameters<typeof listAccountRecommendations>[1],
  ) => ReturnType<typeof listAccountRecommendations>;
  getAccountRecommendation: (
    recommendationId: string,
    accountId: string,
  ) => ReturnType<typeof getAccountRecommendation>;
  recommendAccountPrice: (
    params: Parameters<typeof recommendAccountPrice>[1],
  ) => ReturnType<typeof recommendAccountPrice>;
  explainAccountPricingSignals: (
    params: Parameters<typeof explainAccountPricingSignals>[1],
  ) => ReturnType<typeof explainAccountPricingSignals>;
  refreshRecommendations: (
    params: Readonly<{ accountId: string }>,
    context: EventStoreContext,
    jobContext?: DurableJobExecutionContext<PricingRecommendationJobProgress, PricingRecommendationJobResult>,
  ) => Promise<{ proposedCount: number; noRecommendationCount: number }>;
  applyRecommendations: (
    params: Readonly<{
      accountId: string;
      /** Identifies the seller's request. Every run of one job passes the same value; a later request passes its own. */
      requestId: string;
      /** When the request first ran. Recommendations applied since then are counted, so a rerun reports them too. */
      firstRunAt?: string | null;
      /** When the seller asked. A price applied since then answers the request, even if it is suggested again. */
      requestedAt?: string | null;
      recommendationIds: readonly string[];
      /** Only a price given here is sent. */
      approvedPrices: readonly PricingRecommendationApprovedPrice[];
      marketplaceListings: PricingMarketplaceListingGateway;
      /** Told the error behind an unconfirmed outcome, which the seller does not see. */
      onUnconfirmed?: (error: unknown) => void;
    }>,
    context: EventStoreContext,
    jobContext?: DurableJobExecutionContext<PricingRecommendationJobProgress, PricingRecommendationJobResult>,
  ) => Promise<PricingRecommendationApplyResult>;
  dismissRecommendations: (
    params: Readonly<{ accountId: string; recommendationIds: readonly string[] }>,
    context: EventStoreContext,
    jobContext?: DurableJobExecutionContext<PricingRecommendationJobProgress, PricingRecommendationJobResult>,
  ) => Promise<{ dismissedCount: number }>;
  enqueueRecommendationJob: (
    params: Readonly<{
      action: PricingRecommendationJobAction;
      accountId: string;
      recommendationIds?: readonly string[];
      approvedPrices?: readonly PricingRecommendationApprovedPrice[];
    }>,
    context: EventStoreContext,
  ) => Promise<PricingRecommendationJob>;
  getRecommendationJob: (jobId: string) => Promise<PricingRecommendationJob | null>;
  listRecommendationJobEvents: (
    jobId: string,
    afterSequence?: number,
  ) => Promise<
    readonly DurableJobEvent<
      PricingRecommendationJobPayload,
      PricingRecommendationJobProgress,
      PricingRecommendationJobResult
    >[]
  >;
  waitForRecommendationJobEvents: (jobId: string, signal?: AbortSignal) => Promise<void>;
  pruneRecommendationJobRetention: (input?: { completedBefore?: string | Date; limit?: number }) => Promise<number>;
  processNextRecommendationJob: (input: {
    claimOwnerId: string;
    claimTtlMs: number;
    workflowMaxActiveClaims?: number;
    jobMaxActiveClaims?: number;
    laneName?: string | null;
    marketplaceListingGatewayForAccount: (accountId: string) => PricingMarketplaceListingGateway;
    onUnconfirmed?: (error: unknown) => void;
    /** Told the error that stopped a job, which the seller does not see. */
    onJobFailed?: (error: unknown, job: Readonly<{ jobId: string; action: PricingRecommendationJobAction }>) => void;
    signal?: AbortSignal;
    throwIfLeaseLost?: () => void;
  }) => Promise<number>;
  getRecommendationWorkUnitSummary: (input?: { jobId?: string | null }) => Promise<DurableJobWorkUnitSummary>;
  projectors: readonly ProjectionHandlerSet[];
}>;

function isTransactionalPool(db: PgQueryable): db is PgTransactionalPool {
  return typeof (db as { connect?: unknown }).connect === "function";
}

function createPricingRecommendationJobStores(db: PgQueryable) {
  const jobStore = createPostgresDurableJobStore<
    PricingRecommendationJobPayload,
    PricingRecommendationJobProgress,
    PricingRecommendationJobResult
  >(
    db,
    {
      jobsTable: "pricing_recommendation_jobs",
      eventsTable: "pricing_recommendation_job_events",
    },
    { eventSnapshot: toPricingRecommendationJobStatus },
  );
  const workUnitStore = createPostgresDurableJobWorkUnitStore<
    PricingRecommendationJobPayload,
    PricingRecommendationJobProgress,
    PricingRecommendationJobResult,
    PricingRecommendationWorkUnitPayload,
    PricingRecommendationWorkUnitResult
  >(
    db,
    {
      jobsTable: "pricing_recommendation_jobs",
      eventsTable: "pricing_recommendation_job_events",
      workUnitsTable: "pricing_recommendation_work_units",
    },
    {
      workflowName: "pricing.recommendations",
    },
  );
  return { jobStore, workUnitStore };
}

type PricingRecommendationJobStores = ReturnType<typeof createPricingRecommendationJobStores>;

export function createPricingRecommendationRuntime(
  deps: PricingRecommendationRuntimeDeps,
): PricingRecommendationServices {
  const pooledStores = createPricingRecommendationJobStores(deps.db);
  const { jobStore, workUnitStore } = pooledStores;
  const codec = createPassthroughDomainEventCodec<PricingRecommendationEvent>();
  const { commandHandler } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec,
    initialState: () => initialPricingRecommendationState,
    evolve: evolvePricingRecommendation,
    decide: decidePricingRecommendation,
  });

  /** A recommendation from its own stream, because the feed can be behind. */
  const readRecommendation = async (recommendationId: string): Promise<CurrentRecommendation> => {
    let state = initialPricingRecommendationState;
    let appliedCount = 0;
    let lastAppliedAt: string | null = null;
    let suggestedAtPosition = 0n;
    for (const stored of await readCompleteStream(deps.eventStore, {
      streamId: `pricing.recommendation-${recommendationId}`,
    })) {
      const event = codec.decode(stored);
      state = evolvePricingRecommendation(state, event);
      if (event.type === "pricing.recommendation.applied") {
        appliedCount += 1;
        lastAppliedAt = stored.recordedAt;
      } else if (
        event.type === "pricing.recommendation.proposed" ||
        event.type === "pricing.recommendation.published"
      ) {
        suggestedAtPosition = BigInt(stored.globalPosition);
      }
    }
    return { state, appliedCount, lastAppliedAt, suggestedAtPosition };
  };

  const refreshRecommendations: PricingRecommendationServices["refreshRecommendations"] = async (
    params,
    context,
    jobContext,
  ) => {
    const observedAt = new Date().toISOString();
    const candidates = await listRefreshCandidates(deps.db, params.accountId, observedAt);
    const progressCheckpoint = jobContext ? createPricingJobProgressCheckpoint(jobContext) : null;
    let proposedCount = 0;
    let noRecommendationCount = 0;
    let completed = 0;

    for (const candidate of candidates) {
      jobContext?.throwIfCancelled();
      const recommendation = recommendedAmount(candidate);
      const currentPriceAmount = moneyNumber(candidate.currentPriceAmount);
      if (recommendation.kind === "no-recommendation") {
        noRecommendationCount += 1;
        completed += 1;
        await progressCheckpoint?.checkpoint(
          pricingJobProgress("processing", completed, candidates.length, "Checked recommendation candidate."),
          { proposedCount, noRecommendationCount },
        );
        continue;
      }
      if (currentPriceAmount !== null && currentPriceAmount === recommendation.recommendedListAmount) {
        completed += 1;
        await progressCheckpoint?.checkpoint(
          pricingJobProgress("processing", completed, candidates.length, "Checked recommendation candidate."),
          { proposedCount, noRecommendationCount },
        );
        continue;
      }

      const recommendationId = recommendationIdFor(candidate);
      await runPricingJobSideEffect(jobContext, () =>
        commandHandler({
          streamId: `pricing.recommendation-${recommendationId}`,
          command: {
            type: "ProposeRecommendation",
            recommendationId,
            catalogItemId: candidate.catalogItemId,
            sellerAccountId: candidate.sellerAccountId,
            actionType: candidate.actionType,
            listingId: candidate.listingId,
            inventoryItemId: candidate.inventoryItemId,
            marketPriceAmount: recommendation.marketPriceAmount,
            marketCurrency: recommendation.currencyCode,
            marketSignalType: recommendation.marketSignalType,
            currentPriceAmount,
            recommendedListAmount: recommendation.recommendedListAmount,
            reason: recommendation.reason,
            quantityCap: candidate.quantityCap,
            observedAt,
          },
          context,
        }),
      );
      proposedCount += 1;
      completed += 1;
      await progressCheckpoint?.checkpoint(
        pricingJobProgress("processing", completed, candidates.length, "Proposed recommendation."),
        { proposedCount, noRecommendationCount },
      );
    }

    return { proposedCount, noRecommendationCount };
  };

  const applyRecommendations: PricingRecommendationServices["applyRecommendations"] = async (
    params,
    context,
    jobContext,
  ) => {
    const rows = await listAccountRecommendationsByIds(deps.db, {
      accountId: params.accountId,
      recommendationIds: params.recommendationIds,
    });
    const progressCheckpoint = jobContext ? createPricingJobProgressCheckpoint(jobContext) : null;
    const { marketplaceListings, firstRunAt, requestedAt } = params;
    const counts = { applied: 0, refused: 0, handled: 0 };
    const refusals: PricingRecommendationRefusal[] = [];
    const unconfirmedIds: string[] = [];
    const unconfirmed = (error: unknown): RecommendationDecision => {
      if (isPricingRecommendationJobHandoff(error, jobContext)) {
        throw error;
      }
      params.onUnconfirmed?.(error);
      return { status: "unconfirmed" };
    };

    const recommendations = new Map<string, CurrentRecommendation>();
    await runPricingJobSideEffect(jobContext, async (signal) => {
      for (const { recommendation_id: recommendationId } of rows) {
        signal.throwIfAborted();
        try {
          recommendations.set(recommendationId, await readRecommendation(recommendationId));
        } catch (error) {
          unconfirmed(error);
        }
      }
    });

    const openRows: AccountRecommendationListItem[] = [];
    for (const row of rows) {
      const recommendation = recommendations.get(row.recommendation_id);
      const appliedSince = (time: string | null | undefined) =>
        Boolean(time && recommendation?.lastAppliedAt && new Date(recommendation.lastAppliedAt) >= new Date(time));
      if (appliedSince(firstRunAt)) {
        counts.applied += 1;
      } else if (
        appliedSince(requestedAt) ||
        isSettled(recommendation?.state.status ?? null) ||
        isSettled(row.status)
      ) {
        counts.handled += 1;
      } else {
        openRows.push(row);
      }
    }

    type PriceUpdate = Readonly<{
      recommendationId: string;
      listingId: string;
      priceAmount: string;
      priceCurrencyCode: string;
      /** The listing's price, in the same currency, when this was recommended. */
      recommendedAgainstAmount: number | null;
    }>;
    // A listing keeps an earlier suggestion of the other kind after it is published or unpublished, so one request
    // can hold two for it. Only the newest is used, whatever became of it, so no run falls back to an older price.
    // The feed's times cannot order them: a published price keeps the time of the market reading before it. Null when
    // one of them could not be read, because that one may be the newest.
    const newestByListingId = new Map<string, CurrentRecommendation | null>();
    for (const row of rows) {
      if (row.action_type === "draft-listing-create" || !row.listing_id) {
        continue;
      }
      const recommendation = recommendations.get(row.recommendation_id) ?? null;
      const newest = newestByListingId.get(row.listing_id);
      if (
        newest === undefined ||
        recommendation === null ||
        (newest !== null && recommendation.suggestedAtPosition > newest.suggestedAtPosition)
      ) {
        newestByListingId.set(row.listing_id, recommendation);
      }
    }

    const approvedPrices = new Map(params.approvedPrices.map((price) => [price.recommendationId, price] as const));
    /** Why the recommendation's price cannot be sent as the one the seller approved, or null when it can. */
    const approvalRefusal = (recommendationId: string, priceAmount: string, priceCurrencyCode: string) => {
      const approved = approvedPrices.get(recommendationId);
      if (!approved) {
        return SUGGESTED_PRICE_NOT_SHOWN;
      }
      return moneyNumber(approved.priceAmount) === moneyNumber(priceAmount) &&
        approved.priceCurrencyCode === priceCurrencyCode
        ? null
        : SUGGESTED_PRICE_CHANGED;
    };

    const priceUpdates: PriceUpdate[] = [];
    const priceDecisions = new Map<string, RecommendationDecision>();

    for (const row of openRows) {
      if (row.action_type === "draft-listing-create") {
        continue;
      }
      const { recommendation_id: recommendationId, listing_id: listingId } = row;
      const refuse = (reason: string) => priceDecisions.set(recommendationId, { status: "refused", reason });
      const recommendation = recommendations.get(recommendationId);
      const newest = listingId ? newestByListingId.get(listingId) : recommendation;
      if (!recommendation || !newest) {
        priceDecisions.set(recommendationId, { status: "unconfirmed" });
        continue;
      }
      const { recommendedListAmount, marketCurrency, currentPriceAmount } = recommendation.state;
      if (recommendedListAmount === null || marketCurrency === null) {
        refuse("Recommendation is missing a recommended price.");
        continue;
      }
      if (!listingId) {
        refuse("Recommendation is missing a listing target.");
        continue;
      }
      if (newest !== recommendation) {
        refuse(NEWER_RECOMMENDATION);
        continue;
      }
      if (!row.current_price_currency_code) {
        refuse("Listing price is incomplete. A seller-authored currency is required.");
        continue;
      }
      priceUpdates.push({
        recommendationId,
        listingId,
        priceAmount: moneyString(recommendedListAmount),
        priceCurrencyCode: marketCurrency,
        recommendedAgainstAmount: currentPriceAmount,
      });
    }

    /** What the listing itself settles, or null when it still has the price the seller agreed to replace. */
    const decideFromListing = (
      update: PriceUpdate,
      listing: PricingMarketplaceListing | null,
    ): RecommendationDecision | null => {
      if (!listing) {
        return { status: "refused", reason: "Listing not found." };
      }
      if (listingHasPrice(listing, update.priceAmount, update.priceCurrencyCode)) {
        return { status: "applied", listingId: update.listingId };
      }
      const refusal = approvalRefusal(update.recommendationId, update.priceAmount, update.priceCurrencyCode);
      if (refusal !== null) {
        return { status: "refused", reason: refusal };
      }
      const seenPriceAmount = approvedPrices.get(update.recommendationId)!.currentPriceAmount;
      return [update.recommendedAgainstAmount, seenPriceAmount].every((amount) =>
        listingHasPrice(listing, amount, update.priceCurrencyCode),
      )
        ? null
        : { status: "refused", reason: LISTING_PRICE_CHANGED };
    };

    const decideFromOutcome = async (
      update: PriceUpdate,
      sentVersion: number,
      outcome: PricingMarketplaceListingOutcome | undefined,
    ): Promise<RecommendationDecision> => {
      switch (outcome?.outcome) {
        case "no_op":
          return { status: "applied", listingId: update.listingId };
        case "applied":
          // An answer from an earlier run's receipt names the version of that write, and the price has changed since.
          return outcome.version > sentVersion
            ? { status: "applied", listingId: update.listingId }
            : { status: "refused", reason: LISTING_PRICE_CHANGED };
        case "error":
          return { status: "refused", reason: outcome.message ?? "Marketplace did not accept this price." };
        default: {
          // The price may have been applied without an answer.
          const listing = await marketplaceListings.readListing(update.listingId);
          return listingHasPrice(listing, update.priceAmount, update.priceCurrencyCode)
            ? { status: "applied", listingId: update.listingId }
            : { status: "unconfirmed" };
        }
      }
    };

    /**
     * Reads each listing, then sends the prices that can still be applied in one Marketplace call, each only over
     * the version just read. Returns the updates whose listing changed in between.
     */
    const sendPriceUpdates = (updates: readonly PriceUpdate[]) =>
      runPricingJobSideEffect(jobContext, async (signal): Promise<readonly PriceUpdate[]> => {
        const bulkUpdates: Array<Readonly<{ update: PriceUpdate; version: number }>> = [];
        for (const update of updates) {
          signal.throwIfAborted();
          try {
            const listing = await marketplaceListings.readListing(update.listingId);
            const settled = decideFromListing(update, listing);
            if (settled) {
              priceDecisions.set(update.recommendationId, settled);
            } else {
              bulkUpdates.push({ update, version: listing!.version });
            }
          } catch (error) {
            priceDecisions.set(update.recommendationId, unconfirmed(error));
          }
        }
        if (bulkUpdates.length === 0) {
          return [];
        }
        signal.throwIfAborted();
        const outcomes = await marketplaceListings
          .applyBulkListingPriceUpdates(
            {
              updates: bulkUpdates.map(({ update, version }) => ({
                listingId: update.listingId,
                priceAmount: update.priceAmount,
                priceCurrencyCode: update.priceCurrencyCode,
                expectedVersion: version,
                idempotencyKey: pricingRecommendationAttemptKey(
                  params.accountId,
                  params.requestId,
                  update.recommendationId,
                  update.priceAmount,
                  update.priceCurrencyCode,
                ),
              })),
            },
            { signal },
          )
          .then(
            ({ items }) => new Map(items.map((item) => [item.listingId, item] as const)),
            (error: unknown) => {
              unconfirmed(error);
              return new Map<string, PricingMarketplaceListingOutcome>();
            },
          );
        const conflicting: PriceUpdate[] = [];
        for (const { update, version } of bulkUpdates) {
          const outcome = outcomes.get(update.listingId);
          if (outcome?.outcome === "conflict") {
            conflicting.push(update);
            continue;
          }
          priceDecisions.set(
            update.recommendationId,
            await decideFromOutcome(update, version, outcome).catch((error: unknown) => unconfirmed(error)),
          );
        }
        return conflicting;
      });

    let pendingUpdates: readonly PriceUpdate[] = priceUpdates;
    for (let round = 1; pendingUpdates.length > 0 && round <= PRICE_UPDATE_ROUNDS; round += 1) {
      jobContext?.throwIfCancelled();
      pendingUpdates = await sendPriceUpdates(pendingUpdates);
    }
    for (const { recommendationId, listingId } of pendingUpdates) {
      priceDecisions.set(
        recommendationId,
        unconfirmed(new Error(`Listing ${listingId} changed each time its price was sent.`)),
      );
    }

    const decideDraft = async (recommendationId: string): Promise<RecommendationDecision> => {
      const recommendation = recommendations.get(recommendationId);
      if (!recommendation) {
        return { status: "unconfirmed" };
      }
      const { recommendedListAmount, marketCurrency, inventoryItemId, quantityCap } = recommendation.state;
      if (recommendedListAmount === null || marketCurrency === null) {
        return { status: "refused", reason: "Recommendation is missing a recommended price." };
      }
      if (!inventoryItemId) {
        return { status: "refused", reason: "Recommendation is missing an inventory target." };
      }
      if (!quantityCap) {
        return { status: "refused", reason: "Recommendation is missing a draft quantity cap." };
      }
      const priceAmount = moneyString(recommendedListAmount);
      const draftListingId = listingIdForPricingRecommendation(recommendationId, recommendation.appliedCount);
      let listingId = draftListingId;
      let refusal: string | null = null;
      let listing = await marketplaceListings.readListing(listingId);
      if (!listing) {
        const notApproved = approvalRefusal(recommendationId, priceAmount, marketCurrency);
        if (notApproved !== null) {
          return { status: "refused", reason: notApproved };
        }
        try {
          const created = await runPricingJobSideEffect(jobContext, (signal) =>
            marketplaceListings.createListing(
              {
                inventoryItemId,
                idempotencyKey: pricingRecommendationAttemptKey(
                  params.accountId,
                  params.requestId,
                  recommendationId,
                  priceAmount,
                  marketCurrency,
                ),
                priceAmount,
                priceCurrencyCode: marketCurrency,
                quantityCap,
                listingIdOverride: draftListingId,
              },
              { signal },
            ),
          );
          listingId = created.id ?? created.listing_id ?? draftListingId;
        } catch (error) {
          if (error instanceof PricingListingRefusedError) {
            refusal = error.message;
          } else {
            unconfirmed(error);
          }
        }
        // Creating under an id that already has a listing answers that listing as it is.
        listing = await marketplaceListings.readListing(listingId);
      }
      if (!listing) {
        return refusal === null ? { status: "unconfirmed" } : { status: "refused", reason: refusal };
      }
      if (listing.status === "withdrawn") {
        return {
          status: "refused",
          reason: "The listing made from this recommendation was withdrawn. To sell this item, create a new listing.",
        };
      }
      return listingHasPrice(listing, priceAmount, marketCurrency) && listing.quantityCap === quantityCap
        ? { status: "applied", listingId }
        : {
            status: "refused",
            reason: "This item already has a listing with a different price or quantity. Change that listing instead.",
          };
    };

    /** A refresh can hold the recommendation's stream for a moment, so a failed record is tried again. */
    const record = async (recommendationId: string, command: PricingRecommendationCommand) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await runPricingJobSideEffect(jobContext, async () => {
            const { state } = await commandHandler({
              streamId: `pricing.recommendation-${recommendationId}`,
              command,
              context,
            });
            return state.status;
          });
        } catch (error) {
          if (isPricingRecommendationJobHandoff(error, jobContext) || attempt === RECORD_DECISION_ATTEMPTS) {
            throw error;
          }
        }
      }
    };

    /** Records the decision, so that everything counted as refused has its reason on the recommendation. */
    const recordDecision = async (
      recommendationId: string,
      decision: Exclude<RecommendationDecision, { status: "unconfirmed" }>,
    ): Promise<keyof typeof counts> => {
      const at = new Date().toISOString();
      const priceAmount = recommendations.get(recommendationId)?.state.recommendedListAmount ?? undefined;
      if (decision.status === "applied") {
        await record(recommendationId, {
          type: "MarkRecommendationApplied",
          appliedListingId: decision.listingId,
          appliedAt: at,
          priceAmount,
        });
        return "applied";
      }
      let { reason } = decision;
      let status = await record(recommendationId, {
        type: "MarkRecommendationFailed",
        errorMessage: reason,
        failedAt: at,
        priceAmount,
      });
      if (status === "proposed") {
        // Another price was suggested meanwhile, and the reason above was not about that one.
        reason = SUGGESTED_PRICE_CHANGED;
        status = await record(recommendationId, {
          type: "MarkRecommendationFailed",
          errorMessage: reason,
          failedAt: at,
        });
      }
      if (isSettled(status)) {
        return "handled";
      }
      refusals.push({ recommendationId, reason });
      return "refused";
    };

    const result = (): PricingRecommendationApplyResult => ({
      appliedCount: counts.applied,
      failedCount: counts.refused,
      ...(counts.handled > 0 ? { alreadyHandledCount: counts.handled } : {}),
      ...(unconfirmedIds.length > 0 ? { unconfirmedRecommendationIds: [...unconfirmedIds] } : {}),
    });

    for (const [index, { recommendation_id: recommendationId, action_type: actionType }] of openRows.entries()) {
      jobContext?.throwIfCancelled();
      let decision: RecommendationDecision;
      try {
        decision =
          actionType === "draft-listing-create"
            ? await decideDraft(recommendationId)
            : priceDecisions.get(recommendationId)!;
        if (decision.status !== "unconfirmed") {
          counts[await recordDecision(recommendationId, decision)] += 1;
        }
      } catch (error) {
        // Nothing was refused, so the recommendation stays as it was and the seller can apply it again.
        decision = unconfirmed(error);
      }
      if (decision.status === "unconfirmed") {
        unconfirmedIds.push(recommendationId);
      }
      await progressCheckpoint?.checkpoint(
        pricingJobProgress("processing", index + 1, openRows.length, "Applying recommendations."),
        result(),
      );
    }

    return refusals.length > 0 ? { ...result(), refusedRecommendations: refusals } : result();
  };

  const dismissRecommendations: PricingRecommendationServices["dismissRecommendations"] = async (
    params,
    context,
    jobContext,
  ) => {
    const rows = await listAccountRecommendationsByIds(deps.db, {
      accountId: params.accountId,
      recommendationIds: params.recommendationIds,
    });
    const selectedRows = rows.filter((row) => !isSettled(row.status));
    const progressCheckpoint = jobContext ? createPricingJobProgressCheckpoint(jobContext) : null;
    let dismissedCount = 0;
    let completed = 0;

    for (const row of selectedRows) {
      jobContext?.throwIfCancelled();
      await runPricingJobSideEffect(jobContext, () =>
        commandHandler({
          streamId: `pricing.recommendation-${row.recommendation_id}`,
          command: {
            type: "DismissRecommendation",
            dismissedAt: new Date().toISOString(),
          },
          context,
        }),
      );
      dismissedCount += 1;
      completed += 1;
      await progressCheckpoint?.checkpoint(
        pricingJobProgress("processing", completed, selectedRows.length, "Dismissed recommendation."),
        { dismissedCount },
      );
    }

    return { dismissedCount };
  };

  return {
    commandHandler,
    captureMarketSnapshot: async (params, context) => {
      const result = await commandHandler({
        streamId: `pricing.recommendation-${params.recommendationId}`,
        command: {
          type: "RecordMarketPriceSnapshot",
          recommendationId: params.recommendationId,
          catalogItemId: params.catalogItemId,
          sellerAccountId: params.accountId,
          marketPriceAmount: params.marketPriceAmount,
          marketCurrency: params.marketCurrency,
          observedAt: params.observedAt ?? new Date().toISOString(),
        },
        context,
      });

      return { recommendationId: params.recommendationId, version: result.version };
    },
    publishRecommendation: async (params, context) => {
      const current = await getAccountRecommendation(deps.db, params.recommendationId, params.accountId);
      if (!current) {
        throw new Error("Recommendation not found.");
      }

      const result = await commandHandler({
        streamId: `pricing.recommendation-${params.recommendationId}`,
        command: {
          type: "PublishRecommendation",
          recommendedListAmount: params.recommendedListAmount,
          reason: params.reason,
          publishedAt: params.publishedAt ?? new Date().toISOString(),
        },
        context,
      });

      return pricingRecommendationCommandSnapshot(result.state, result.version);
    },
    refreshRecommendations,
    applyRecommendations,
    dismissRecommendations,
    enqueueRecommendationJob: async (params, context) => {
      const recommendationIds = uniqueRecommendationIds(params.recommendationIds ?? []);
      if ((params.action === "apply" || params.action === "dismiss") && recommendationIds.length === 0) {
        throw new Error("Recommendation job requires at least one recommendation.");
      }
      const write = async (stores: PricingRecommendationJobStores) => {
        const job = await stores.jobStore.enqueue({
          jobId: createPricingRecommendationJobId(),
          jobKind: JOB_KINDS[params.action],
          payload: {
            action: params.action,
            accountId: params.accountId,
            recommendationIds,
            ...(params.action === "apply"
              ? {
                  approvedPrices: (params.approvedPrices ?? []).filter(({ recommendationId }) =>
                    recommendationIds.includes(recommendationId),
                  ),
                }
              : {}),
          },
          progress: pricingJobProgress("queued", 0, recommendationIds.length, "Recommendation job queued."),
          eventContext: context,
        });
        if (params.action === "dismiss") {
          await stores.workUnitStore.enqueue({
            jobId: job.jobId,
            units: recommendationIds.map((recommendationId) => ({
              unitId: recommendationId,
              unitKind: "dismiss",
              payload: { recommendationId },
            })),
          });
        }
        return job;
      };
      // One transaction, so no dismissal is left waiting for units that were never stored. The stores get
      // only the client's query, because they would take a client with connect() for a pool.
      return isTransactionalPool(deps.db)
        ? withPgTransaction(deps.db, (client) =>
            write(createPricingRecommendationJobStores({ query: client.query.bind(client) })),
          )
        : write(pooledStores);
    },
    getRecommendationJob: (jobId) => jobStore.get(jobId),
    listRecommendationJobEvents: (jobId, afterSequence = 0) => jobStore.listEvents(jobId, afterSequence),
    waitForRecommendationJobEvents: (jobId, signal) => jobStore.waitForEvents({ jobId, signal }),
    pruneRecommendationJobRetention: (input = {}) =>
      jobStore.pruneTerminalJobs({
        completedBefore: input.completedBefore ?? recommendationRetentionCutoff(7),
        limit: input.limit,
      }),
    processNextRecommendationJob: async (input) => {
      const processedDismissUnit = await processNextDismissWorkUnit(input);
      if (processedDismissUnit > 0) {
        return processedDismissUnit;
      }

      const claimed = await jobStore.claimNext({
        claimOwnerId: input.claimOwnerId,
        claimTtlMs: input.claimTtlMs,
        // `apply` is what earlier releases queued.
        jobKinds: ["refresh", "apply", JOB_KINDS.apply],
      });
      if (!claimed) {
        return 0;
      }

      try {
        input.throwIfLeaseLost?.();
        if (input.signal?.aborted) {
          throw new Error("Pricing recommendation job was cancelled.");
        }
        if (!claimed.eventContext) {
          throw new Error("Pricing recommendation job is missing event context.");
        }

        await requirePricingRecommendationJobClaim(
          jobStore.updateProgress({
            jobId: claimed.jobId,
            claimOwnerId: input.claimOwnerId,
            claimTtlMs: input.claimTtlMs,
            progress: pricingJobProgress(
              "processing",
              0,
              claimed.payload.recommendationIds.length,
              "Processing recommendation job.",
            ),
          }),
        );
        const jobContext = createDurableJobExecutionContext(jobStore, {
          jobId: claimed.jobId,
          claimOwnerId: input.claimOwnerId,
          claimTtlMs: input.claimTtlMs,
          signal: input.signal,
          throwIfLeaseLost: input.throwIfLeaseLost,
          cancelledMessage: "Pricing recommendation job was cancelled.",
          claimLostMessage: "Pricing recommendation job claim was lost before the status update completed.",
        });

        const result =
          claimed.payload.action === "refresh"
            ? await (async () => {
                const refreshed = await refreshRecommendations(
                  { accountId: claimed.payload.accountId },
                  claimed.eventContext!,
                  jobContext,
                );
                return {
                  proposedCount: refreshed.proposedCount,
                  noRecommendationCount: refreshed.noRecommendationCount,
                };
              })()
            : claimed.payload.action === "apply"
              ? await applyRecommendations(
                  {
                    accountId: claimed.payload.accountId,
                    requestId: claimed.jobId,
                    firstRunAt: claimed.startedAt,
                    requestedAt: claimed.createdAt,
                    recommendationIds: claimed.payload.recommendationIds,
                    approvedPrices: claimed.payload.approvedPrices ?? [],
                    marketplaceListings: input.marketplaceListingGatewayForAccount(claimed.payload.accountId),
                    onUnconfirmed: input.onUnconfirmed,
                  },
                  claimed.eventContext,
                  jobContext,
                )
              : await dismissRecommendations(
                  {
                    accountId: claimed.payload.accountId,
                    recommendationIds: claimed.payload.recommendationIds,
                  },
                  claimed.eventContext,
                  jobContext,
                );

        await requirePricingRecommendationJobClaim(
          jobStore.complete({
            jobId: claimed.jobId,
            claimOwnerId: input.claimOwnerId,
            progress: pricingJobProgress(
              "completed",
              claimed.payload.recommendationIds.length,
              claimed.payload.recommendationIds.length,
              "appliedCount" in result ? appliedRecommendationsMessage(result) : "Suggestions refreshed.",
            ),
            result,
          }),
        );
        return 1;
      } catch (error) {
        if (isPricingRecommendationJobHandoff(error, input)) {
          return 0;
        }
        const { action } = claimed.payload;
        input.onJobFailed?.(error, { jobId: claimed.jobId, action });
        await requirePricingRecommendationJobClaim(
          jobStore.fail({
            jobId: claimed.jobId,
            claimOwnerId: input.claimOwnerId,
            progress: {
              ...claimed.progress,
              phase: "failed",
              message: JOB_STOPPED[action],
            },
            errorMessage: JOB_STOPPED[action],
          }),
        );
        return 1;
      }
    },
    listAccountRecommendations: (params) => listAccountRecommendations(deps.db, params),
    getAccountRecommendation: (recommendationId, accountId) =>
      getAccountRecommendation(deps.db, recommendationId, accountId),
    recommendAccountPrice: (params) => recommendAccountPrice(deps.db, params),
    explainAccountPricingSignals: (params) => explainAccountPricingSignals(deps.db, params),
    getRecommendationWorkUnitSummary: (input = {}) => workUnitStore.summarize(input),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "pricing-recommendation-projection",
        handlers: buildPricingRecommendationProjectionHandlers(deps.db),
      }),
    ],
  };

  async function processNextDismissWorkUnit(input: {
    claimOwnerId: string;
    claimTtlMs: number;
    workflowMaxActiveClaims?: number;
    jobMaxActiveClaims?: number;
    laneName?: string | null;
    onJobFailed?: (error: unknown, job: Readonly<{ jobId: string; action: PricingRecommendationJobAction }>) => void;
    signal?: AbortSignal;
    throwIfLeaseLost?: () => void;
  }): Promise<number> {
    const claimResult = await workUnitStore.claimNext({
      claimOwnerId: input.claimOwnerId,
      claimTtlMs: input.claimTtlMs,
      workflowMaxActiveClaims: input.workflowMaxActiveClaims ?? 1,
      jobMaxActiveClaims: input.jobMaxActiveClaims ?? 1,
      jobKinds: [JOB_KINDS.dismiss],
      laneName: input.laneName ?? null,
    });
    const claim = claimResult.claim;
    if (!claim) {
      return 0;
    }

    try {
      input.throwIfLeaseLost?.();
      if (input.signal?.aborted) {
        throw new Error("Pricing recommendation job was cancelled.");
      }
      refuseDurableJobWorkUnitWhoseClaimsRanOut(claim, DISMISS_FAILED);
      if (!claim.job.eventContext) {
        throw new Error("Pricing recommendation job is missing event context.");
      }
      const result = await dismissRecommendations(
        {
          accountId: claim.job.payload.accountId,
          recommendationIds: [claim.unit.payload.recommendationId],
        },
        claim.job.eventContext,
      );
      const outcome: PricingRecommendationWorkUnitResult = {
        recommendationId: claim.unit.payload.recommendationId,
        status: result.dismissedCount > 0 ? "dismissed" : "skipped",
        message: null,
      };
      await requirePricingRecommendationJobClaim(
        workUnitStore.recordTerminal({
          jobId: claim.job.jobId,
          unitId: claim.unit.unitId,
          claimOwnerId: claim.claimOwnerId,
          claimToken: claim.claimToken,
          state: outcome.status === "dismissed" ? "completed" : "skipped",
          unitResult: outcome,
          parentProgress: claim.job.progress,
          parentResult: claim.job.result,
          resolveParentUpdate: (queryable) => pricingDismissParentUpdateFromWorkUnits(queryable, claim.job),
        }),
      );
      return 1;
    } catch (error) {
      if (isPricingRecommendationJobHandoff(error, input)) {
        await workUnitStore.releaseClaim({
          jobId: claim.job.jobId,
          unitId: claim.unit.unitId,
          claimOwnerId: claim.claimOwnerId,
          claimToken: claim.claimToken,
        });
        return 0;
      }
      input.onJobFailed?.(error, { jobId: claim.job.jobId, action: "dismiss" });
      await requirePricingRecommendationJobClaim(
        workUnitStore.recordTerminal({
          jobId: claim.job.jobId,
          unitId: claim.unit.unitId,
          claimOwnerId: claim.claimOwnerId,
          claimToken: claim.claimToken,
          state: "failed",
          unitResult: {
            recommendationId: claim.unit.payload.recommendationId,
            status: "failed",
            message: DISMISS_FAILED,
          },
          errorMessage: DISMISS_FAILED,
          parentProgress: claim.job.progress,
          parentResult: claim.job.result,
          resolveParentUpdate: (queryable) => pricingDismissParentUpdateFromWorkUnits(queryable, claim.job),
        }),
      );
      return 1;
    }
  }

  async function pricingDismissParentUpdateFromWorkUnits(
    queryable: PgQueryable,
    job: PricingRecommendationJob,
  ): Promise<
    Readonly<{
      parentProgress: PricingRecommendationJobProgress;
      parentResult: PricingRecommendationJobResult;
      completeJob: boolean;
    }>
  > {
    const units = await listPricingRecommendationWorkUnitsForJob(queryable, job.jobId);
    const terminalUnits = units.filter(
      (unit) => unit.state === "completed" || unit.state === "failed" || unit.state === "skipped",
    );
    const outcomes = terminalUnits.flatMap((unit) => (unit.result ? [unit.result] : []));
    const total = Math.max(job.progress.total, units.length, outcomes.length);
    const completeJob = total > 0 && terminalUnits.length >= total;
    const count = (status: PricingRecommendationWorkUnitResult["status"]) =>
      outcomes.filter((outcome) => outcome.status === status).length;
    const failedCount = count("failed");
    const alreadyHandledCount = count("skipped");
    const parentResult = {
      dismissedCount: count("dismissed"),
      ...(failedCount > 0 ? { failedCount } : {}),
      ...(alreadyHandledCount > 0 ? { alreadyHandledCount } : {}),
    };
    return {
      parentProgress: pricingJobProgress(
        completeJob ? "completed" : "processing",
        terminalUnits.length,
        total,
        completeJob ? dismissedRecommendationsMessage(parentResult) : "Dismissing recommendations.",
      ),
      parentResult,
      completeJob,
    };
  }
}

function pricingJobProgress(
  phase: PricingRecommendationJobProgress["phase"],
  completed: number,
  total: number,
  message: string | null,
): PricingRecommendationJobProgress {
  return { phase, completed, total, message };
}

async function runPricingJobSideEffect<T>(
  jobContext: DurableJobExecutionContext<PricingRecommendationJobProgress, PricingRecommendationJobResult> | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return runDurableJobSideEffect(jobContext, work, {
    renewIntervalMs: 5_000,
    claimLostMessage: "Pricing recommendation job claim was lost while applying a side effect.",
  });
}

function createPricingJobProgressCheckpoint(
  jobContext: DurableJobExecutionContext<PricingRecommendationJobProgress, PricingRecommendationJobResult>,
) {
  return createDurableJobProgressCheckpoint(jobContext, {
    minIntervalMs: 1_000,
    minCompletedDelta: 10,
    minRenewIntervalMs: 5_000,
    completed: (progress) => progress.completed,
    isTerminal: (progress) => progress.phase === "completed" || progress.phase === "failed",
  });
}

function pricingRecommendationCommandSnapshot(
  state: PricingRecommendationState,
  version: number,
): PricingRecommendationCommandSnapshot {
  if (!state.recommendationId || !state.sellerAccountId) {
    throw new Error("Recommendation command did not produce a publishable snapshot.");
  }

  return {
    recommendationId: state.recommendationId,
    accountId: state.sellerAccountId,
    status: state.status,
    recommendedListAmount: state.recommendedListAmount,
    recommendationReason: state.recommendationReason,
    publishedAt: state.publishedAt,
    version,
  };
}

/** What the seller reads when an apply request ends. */
export function appliedRecommendationsMessage(result: PricingRecommendationApplyResult): string {
  const { appliedCount: applied, failedCount: refused, alreadyHandledCount: handled = 0 } = result;
  const unconfirmed = result.unconfirmedRecommendationIds?.length ?? 0;
  return [
    applied + refused + unconfirmed === 0 && "Nothing to apply.",
    applied > 0 && `${applied} ${applied === 1 ? "recommendation" : "recommendations"} applied.`,
    refused === 1 && "1 wasn't applied. The reason is next to it.",
    refused > 1 && `${refused} weren't applied. The reason is next to each one.`,
    handled > 0 && `${handled} ${handled === 1 ? "was" : "were"} already applied or dismissed.`,
    unconfirmed === 1 && "1 couldn't be confirmed. Check its price, then try again.",
    unconfirmed > 1 && `${unconfirmed} couldn't be confirmed. Check their prices, then try again.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** What the seller reads when a dismiss request ends. */
export function dismissedRecommendationsMessage(
  result: Readonly<{ dismissedCount: number; failedCount?: number; alreadyHandledCount?: number }>,
): string {
  const { dismissedCount: dismissed, failedCount: failed = 0, alreadyHandledCount: handled = 0 } = result;
  return [
    dismissed + failed === 0 && "Nothing to dismiss.",
    dismissed > 0 && `${dismissed} ${dismissed === 1 ? "recommendation" : "recommendations"} dismissed.`,
    failed > 0 && `${failed} couldn't be dismissed. Try again.`,
    handled > 0 && `${handled} ${handled === 1 ? "was" : "were"} already applied or dismissed.`,
  ]
    .filter(Boolean)
    .join(" ");
}

function listingHasPrice(
  listing: PricingMarketplaceListing | null,
  priceAmount: string | number | null,
  priceCurrencyCode: string,
): boolean {
  return (
    listing !== null &&
    moneyNumber(listing.priceAmount) === moneyNumber(priceAmount) &&
    listing.priceCurrencyCode === priceCurrencyCode
  );
}

/** One draft per applied suggestion: until one is recorded as applied, every request for it resumes the same draft. */
function listingIdForPricingRecommendation(recommendationId: string, earlierAppliedCount: number): string {
  const id = `lst_pricing_${recommendationId.replace(/[^A-Za-z0-9_]+/g, "_")}`;
  return earlierAppliedCount === 0 ? id : `${id}_${earlierAppliedCount + 1}`;
}

/**
 * One target attempt per seller request and price: a rerun of the request replays its first receipt. A new request
 * is new, and so is a newer price that arrives while the request is still running.
 */
export function pricingRecommendationAttemptKey(
  accountId: string,
  requestId: string,
  recommendationId: string,
  priceAmount: string,
  priceCurrencyCode: string,
): string {
  const parts = [
    "pricing-recommendation-request",
    accountId,
    requestId,
    recommendationId,
    priceAmount,
    priceCurrencyCode,
  ];
  return `pricing_rec_${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 48)}`;
}

function createPricingRecommendationJobId(): string {
  return createInternalId("job");
}

async function listPricingRecommendationWorkUnitsForJob(
  queryable: PgQueryable,
  jobId: string,
): Promise<
  readonly DurableJobWorkUnitRecord<PricingRecommendationWorkUnitPayload, PricingRecommendationWorkUnitResult>[]
> {
  const result = await queryable.query<{
    unit_id: string;
    unit_kind: string;
    state: "queued" | "running" | "completed" | "failed" | "skipped";
    payload: unknown;
    result: unknown;
    error_message: string | null;
    claim_owner_id: string | null;
    claim_token: string | null;
    claimed_until: Date | string | null;
    attempt_count: number | string;
    created_at: Date | string;
    updated_at: Date | string;
    completed_at: Date | string | null;
  }>(
    `SELECT unit_id,
            unit_kind,
            state,
            payload,
            result,
            error_message,
            claim_owner_id,
            claim_token,
            claimed_until,
            attempt_count,
            created_at,
            updated_at,
            completed_at
     FROM pricing_recommendation_work_units
     WHERE job_id = $1
     ORDER BY created_at ASC, unit_id ASC`,
    [jobId],
  );
  return result.rows.map((row) => ({
    jobId,
    unitId: row.unit_id,
    unitKind: row.unit_kind,
    state: row.state,
    payload: readJsonValue(row.payload),
    result: row.result == null ? null : readJsonValue(row.result),
    errorMessage: row.error_message,
    claimOwnerId: row.claim_owner_id,
    claimToken: row.claim_token,
    claimedUntil: row.claimed_until == null ? null : formatTimestamp(row.claimed_until),
    attemptCount: Number(row.attempt_count),
    createdAt: formatTimestamp(row.created_at),
    updatedAt: formatTimestamp(row.updated_at),
    completedAt: row.completed_at == null ? null : formatTimestamp(row.completed_at),
  }));
}

function uniqueRecommendationIds(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function readJsonValue<T>(value: unknown): T {
  return typeof value === "string" ? (JSON.parse(value) as T) : (value as T);
}

function formatTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function recommendationRetentionCutoff(daysAgo: number): Date {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
}

async function requirePricingRecommendationJobClaim(
  succeeded: Promise<boolean | DurableJobWorkUnitTerminalOutcome> | boolean | DurableJobWorkUnitTerminalOutcome,
) {
  const outcome = await succeeded;
  if (!isDurableJobWorkUnitTerminalAccepted(outcome)) {
    throw new Error("Pricing recommendation job claim was lost before the status update completed.");
  }
}

function isPricingRecommendationJobHandoff(error: unknown, input?: { signal?: AbortSignal }) {
  return isDurableJobHandoffError(error, input);
}

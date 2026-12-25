import { createHash } from "node:crypto";
import type {
  MarketplaceApiClient,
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
import type { PgQueryable } from "@chase-sets/event-core-postgres";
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
>;

/**
 * The Marketplace ports `applyRecommendations` drives. Price updates for an
 * account's selected recommendations go through ONE bulk call, part of the
 * m113 repricing-at-scale throughput lane, instead of a
 * `previewListingTerms` + `updateListingPrice` round trip per listing --
 * Marketplace resolves the account's terms session and applies every
 * listing's price server-side, so there is nothing left to preview or
 * confirm from this side.
 */
export type PricingMarketplaceListingGateway = Readonly<{
  applyBulkListingPriceUpdates: (
    ...args: Parameters<MarketplaceApiClient["applyBulkListingPriceUpdates"]>
  ) => Promise<Readonly<{ items: readonly PricingMarketplaceListingOutcome[] }>>;
  /** Rejects with `PricingListingRefusedError` when Marketplace refuses the draft. */
  createListing: (
    body: MarketplaceCreateListingInput,
    options?: Readonly<{ signal?: AbortSignal }>,
  ) => Promise<{ id?: string; listing_id?: string }>;
  /** The listing as Marketplace holds it now, or null when this seller has no such listing. */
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

export type PricingRecommendationJobPayload = Readonly<{
  action: PricingRecommendationJobAction;
  accountId: string;
  recommendationIds: readonly string[];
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
  /** Recommendations whose outcome is not known. They keep their status and can be applied again. */
  unconfirmedCount?: number;
  dismissedCount?: number;
}>;

export type PricingRecommendationApplyResult = Readonly<{
  appliedCount: number;
  failedCount: number;
  unconfirmedCount?: number;
}>;

/** `refused` is recorded with its reason. `unconfirmed` is not recorded: it may have been applied, or may pass later. */
type RecommendationDecision =
  | Readonly<{ status: "applied"; listingId: string }>
  | Readonly<{ status: "refused"; reason: string }>
  | Readonly<{ status: "unconfirmed" }>;

const RECORD_DECISION_ATTEMPTS = 3;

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
  return toDurableJobPublicSnapshot(job);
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
       SELECT inventory_item_id, SUM(quantity_cap)::integer AS listed_quantity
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

function isSelectedProposedRecommendation(row: AccountRecommendationListItem) {
  return row.status === "proposed" || row.status === "failed";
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
      recommendationIds: readonly string[];
      marketplaceListings: PricingMarketplaceListingGateway;
      /** Told the error behind an unconfirmed outcome, which the seller only sees counted. */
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
    signal?: AbortSignal;
    throwIfLeaseLost?: () => void;
  }) => Promise<number>;
  getRecommendationWorkUnitSummary: (input?: { jobId?: string | null }) => Promise<DurableJobWorkUnitSummary>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createPricingRecommendationRuntime(
  deps: PricingRecommendationRuntimeDeps,
): PricingRecommendationServices {
  const jobStore = createPostgresDurableJobStore<
    PricingRecommendationJobPayload,
    PricingRecommendationJobProgress,
    PricingRecommendationJobResult
  >(deps.db, {
    jobsTable: "pricing_recommendation_jobs",
    eventsTable: "pricing_recommendation_job_events",
  });
  const workUnitStore = createPostgresDurableJobWorkUnitStore<
    PricingRecommendationJobPayload,
    PricingRecommendationJobProgress,
    PricingRecommendationJobResult,
    PricingRecommendationWorkUnitPayload,
    PricingRecommendationWorkUnitResult
  >(
    deps.db,
    {
      jobsTable: "pricing_recommendation_jobs",
      eventsTable: "pricing_recommendation_job_events",
      workUnitsTable: "pricing_recommendation_work_units",
    },
    {
      workflowName: "pricing.recommendations",
    },
  );
  const { commandHandler } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<PricingRecommendationEvent>(),
    initialState: () => initialPricingRecommendationState,
    evolve: evolvePricingRecommendation,
    decide: decidePricingRecommendation,
  });

  /**
   * The drafts this recommendation has led to, from its own stream because the feed can be behind: how many of its
   * suggestions were applied, and the listing of the current one if that is applied already.
   */
  const readRecommendationDrafts = async (recommendationId: string) => {
    const history = await readCompleteStream(deps.eventStore, {
      streamId: `pricing.recommendation-${recommendationId}`,
      omitPayloadOf: ["pricing.recommendation.proposed", "pricing.recommendation.failed"],
    });
    let appliedCount = 0;
    let currentListingId: string | null = null;
    for (const event of history) {
      if (event.eventType === "pricing.recommendation.applied") {
        appliedCount += 1;
        currentListingId = String(event.payload.appliedListingId);
      } else if (event.eventType === "pricing.recommendation.proposed") {
        currentListingId = null;
      }
    }
    return { appliedCount, currentListingId };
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
    const selectedRows = rows.filter(isSelectedProposedRecommendation);
    const progressCheckpoint = jobContext ? createPricingJobProgressCheckpoint(jobContext) : null;
    const { marketplaceListings } = params;
    const counts = { applied: 0, refused: 0, unconfirmed: 0 };

    type PriceUpdate = Readonly<{
      recommendationId: string;
      listingId: string;
      priceAmount: string;
      priceCurrencyCode: string;
      observedAt: number;
    }>;
    // A listing keeps an earlier suggestion of the other kind after it is published or unpublished, so one request
    // can hold two for it. Only the newest is sent. Rows this request already applied count too, so a rerun
    // cannot send the older price after the newer one.
    const priceUpdates = new Map<string, PriceUpdate>();
    const newestByListingId = new Map<string, PriceUpdate>();
    const refusedBeforeSending = new Map<string, string>();

    for (const row of rows) {
      if (row.status === "dismissed" || row.action_type === "draft-listing-create") {
        continue;
      }
      if (row.recommended_list_amount === null) {
        refusedBeforeSending.set(row.recommendation_id, "Recommendation is missing a recommended price.");
        continue;
      }
      if (!row.listing_id) {
        refusedBeforeSending.set(row.recommendation_id, "Recommendation is missing a listing target.");
        continue;
      }
      if (!row.current_price_currency_code) {
        refusedBeforeSending.set(
          row.recommendation_id,
          "Listing price is incomplete. A seller-authored currency is required.",
        );
        continue;
      }
      const update: PriceUpdate = {
        recommendationId: row.recommendation_id,
        listingId: row.listing_id,
        priceAmount: moneyString(Number(row.recommended_list_amount)),
        priceCurrencyCode: row.current_price_currency_code,
        observedAt: new Date(row.market_observed_at).getTime(),
      };
      priceUpdates.set(update.recommendationId, update);
      const newest = newestByListingId.get(update.listingId);
      if (!newest || update.observedAt > newest.observedAt) {
        newestByListingId.set(update.listingId, update);
      }
    }
    for (const update of priceUpdates.values()) {
      const newest = newestByListingId.get(update.listingId)!;
      if (update.priceAmount !== newest.priceAmount || update.priceCurrencyCode !== newest.priceCurrencyCode) {
        refusedBeforeSending.set(
          update.recommendationId,
          "Another recommendation for this listing is newer, so only that one was used.",
        );
      }
    }

    // m113 repricing-at-scale throughput lane: every listing-price-update
    // row for this account batches into ONE Marketplace bulk call instead
    // of a previewListingTerms + updateListingPrice round trip per row --
    // Marketplace resolves the account's terms session once and applies
    // each listing's price server-side. Draft-listing-create rows are
    // unaffected; they never previewed terms (createListing quotes
    // internally).
    const selectedIds = new Set(selectedRows.map((row) => row.recommendation_id));
    const bulkUpdates = [...newestByListingId.values()].filter((update) => selectedIds.has(update.recommendationId));
    const outcomeByListingId = new Map<string, PricingMarketplaceListingOutcome>();

    if (bulkUpdates.length > 0) {
      jobContext?.throwIfCancelled();
      try {
        // One batch per request, and one target attempt per recommendation in it: a target whose commit cannot be
        // established stays proposed, so a rerun re-sends only it and its attempt replays any first receipt.
        const bulkResult = await runPricingJobSideEffect(jobContext, (signal) =>
          marketplaceListings.applyBulkListingPriceUpdates(
            {
              batchId: pricingRecommendationBatchId(params.accountId, params.requestId),
              updates: bulkUpdates.map(({ recommendationId, listingId, priceAmount, priceCurrencyCode }) => ({
                listingId,
                priceAmount,
                priceCurrencyCode,
                idempotencyKey: pricingRecommendationAttemptKey(params.accountId, params.requestId, recommendationId),
              })),
            },
            { signal },
          ),
        );
        for (const outcome of bulkResult.items) {
          outcomeByListingId.set(outcome.listingId, outcome);
        }
      } catch (error) {
        if (isPricingRecommendationJobHandoff(error, jobContext)) {
          throw error;
        }
        // The call may have applied any of its prices. Each listing is read below.
        params.onUnconfirmed?.(error);
      }
    }

    const decidePriceUpdate = async (row: AccountRecommendationListItem): Promise<RecommendationDecision> => {
      const refusal = refusedBeforeSending.get(row.recommendation_id);
      if (refusal !== undefined) {
        return { status: "refused", reason: refusal };
      }
      const update = priceUpdates.get(row.recommendation_id)!;
      const outcome = outcomeByListingId.get(update.listingId);
      // The listing decides, not the answer: an attempt that ran before answers from its receipt whatever the
      // seller did since, and a failed or refused call can leave a listing that has the price.
      const listing = await marketplaceListings.readListing(update.listingId);
      if (listingHasPrice(listing, update.priceAmount, update.priceCurrencyCode)) {
        return { status: "applied", listingId: update.listingId };
      }
      if (
        !selectedIds.has(newestByListingId.get(update.listingId)!.recommendationId) ||
        outcome?.outcome === "applied" ||
        outcome?.outcome === "no_op"
      ) {
        return { status: "refused", reason: "This price was applied, but the listing's price has changed since." };
      }
      return outcome?.outcome === "error"
        ? { status: "refused", reason: outcome.message ?? "Marketplace did not accept this price." }
        : { status: "unconfirmed" };
    };

    const decideDraft = async (row: AccountRecommendationListItem): Promise<RecommendationDecision> => {
      const {
        recommendation_id: recommendationId,
        inventory_item_id: inventoryItemId,
        quantity_cap: quantityCap,
      } = row;
      if (row.recommended_list_amount === null) {
        return { status: "refused", reason: "Recommendation is missing a recommended price." };
      }
      if (!inventoryItemId) {
        return { status: "refused", reason: "Recommendation is missing an inventory target." };
      }
      if (!quantityCap) {
        return { status: "refused", reason: "Recommendation is missing a draft quantity cap." };
      }
      const priceAmount = moneyString(Number(row.recommended_list_amount));
      const drafts = await readRecommendationDrafts(recommendationId);
      let listingId = drafts.currentListingId;
      let refusal: string | null = null;
      if (!listingId) {
        const listingIdOverride = listingIdForPricingRecommendation(recommendationId, drafts.appliedCount);
        listingId = listingIdOverride;
        try {
          const created = await runPricingJobSideEffect(jobContext, (signal) =>
            marketplaceListings.createListing(
              {
                inventoryItemId,
                idempotencyKey: pricingRecommendationAttemptKey(params.accountId, params.requestId, recommendationId),
                priceAmount,
                priceCurrencyCode: row.market_currency,
                quantityCap,
                listingIdOverride,
              },
              { signal },
            ),
          );
          listingId = created.id ?? created.listing_id ?? listingIdOverride;
        } catch (error) {
          if (isPricingRecommendationJobHandoff(error, jobContext)) {
            throw error;
          }
          if (error instanceof PricingListingRefusedError) {
            refusal = error.message;
          } else {
            params.onUnconfirmed?.(error);
          }
        }
      }
      // Creating under an id that already has a listing answers that listing as it is.
      const listing = await marketplaceListings.readListing(listingId);
      if (!listing) {
        return refusal === null ? { status: "unconfirmed" } : { status: "refused", reason: refusal };
      }
      if (listing.status === "withdrawn") {
        return {
          status: "refused",
          reason: "The listing made from this recommendation was withdrawn. To sell this item, create a new listing.",
        };
      }
      return listingHasPrice(listing, priceAmount, row.market_currency) && listing.quantityCap === quantityCap
        ? { status: "applied", listingId }
        : {
            status: "refused",
            reason: "This item already has a listing with a different price or quantity. Change that listing instead.",
          };
    };

    /** A refresh can hold the recommendation's stream for a moment, so a failed record is tried again. */
    const recordDecision = async (
      row: AccountRecommendationListItem,
      decision: Exclude<RecommendationDecision, { status: "unconfirmed" }>,
    ) => {
      const at = new Date().toISOString();
      const priceAmount = row.recommended_list_amount ?? undefined;
      const command: PricingRecommendationCommand =
        decision.status === "applied"
          ? { type: "MarkRecommendationApplied", appliedListingId: decision.listingId, appliedAt: at, priceAmount }
          : { type: "MarkRecommendationFailed", errorMessage: decision.reason, failedAt: at, priceAmount };
      for (let attempt = 1; ; attempt += 1) {
        try {
          await runPricingJobSideEffect(jobContext, () =>
            commandHandler({ streamId: `pricing.recommendation-${row.recommendation_id}`, command, context }),
          );
          return;
        } catch (error) {
          if (isPricingRecommendationJobHandoff(error, jobContext) || attempt === RECORD_DECISION_ATTEMPTS) {
            throw error;
          }
        }
      }
    };

    const result = (): PricingRecommendationApplyResult => ({
      appliedCount: counts.applied,
      failedCount: counts.refused,
      ...(counts.unconfirmed > 0 ? { unconfirmedCount: counts.unconfirmed } : {}),
    });

    for (const [index, row] of selectedRows.entries()) {
      jobContext?.throwIfCancelled();
      let decision: RecommendationDecision;
      try {
        decision = await (row.action_type === "draft-listing-create" ? decideDraft(row) : decidePriceUpdate(row));
        if (decision.status !== "unconfirmed") {
          await recordDecision(row, decision);
        }
      } catch (error) {
        if (isPricingRecommendationJobHandoff(error, jobContext)) {
          throw error;
        }
        // Nothing was refused, so the recommendation stays as it was and the seller can apply it again.
        params.onUnconfirmed?.(error);
        decision = { status: "unconfirmed" };
      }
      counts[decision.status] += 1;
      await progressCheckpoint?.checkpoint(
        pricingJobProgress("processing", index + 1, selectedRows.length, "Applying recommendations."),
        result(),
      );
    }

    return result();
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
    const selectedRows = rows.filter(isSelectedProposedRecommendation);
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
      const job = await jobStore.enqueue({
        jobId: createPricingRecommendationJobId(),
        jobKind: params.action,
        payload: {
          action: params.action,
          accountId: params.accountId,
          recommendationIds,
        },
        progress: pricingJobProgress("queued", 0, recommendationIds.length, "Recommendation job queued."),
        eventContext: context,
      });
      if (params.action === "dismiss") {
        await workUnitStore.enqueue({
          jobId: job.jobId,
          units: recommendationIds.map((recommendationId) => ({
            unitId: recommendationId,
            unitKind: "dismiss",
            payload: { recommendationId },
          })),
        });
      }
      return job;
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
        jobKinds: ["refresh", "apply"],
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
                    recommendationIds: claimed.payload.recommendationIds,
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
              "appliedCount" in result ? appliedRecommendationsMessage(result) : "Recommendation job completed.",
            ),
            result,
          }),
        );
        return 1;
      } catch (error) {
        if (isPricingRecommendationJobHandoff(error, input)) {
          return 0;
        }
        await requirePricingRecommendationJobClaim(
          jobStore.fail({
            jobId: claimed.jobId,
            claimOwnerId: input.claimOwnerId,
            progress: {
              ...claimed.progress,
              phase: "failed",
              message: error instanceof Error ? error.message : "Pricing recommendation job failed.",
            },
            errorMessage: error instanceof Error ? error.message : "Pricing recommendation job failed.",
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
    signal?: AbortSignal;
    throwIfLeaseLost?: () => void;
  }): Promise<number> {
    const claimResult = await workUnitStore.claimNext({
      claimOwnerId: input.claimOwnerId,
      claimTtlMs: input.claimTtlMs,
      workflowMaxActiveClaims: input.workflowMaxActiveClaims ?? 1,
      jobMaxActiveClaims: input.jobMaxActiveClaims ?? 1,
      jobKinds: ["dismiss"],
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
            message: error instanceof Error ? error.message : "Recommendation dismiss failed.",
          },
          errorMessage: error instanceof Error ? error.message : "Recommendation dismiss failed.",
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
    const dismissedCount = outcomes.filter((outcome) => outcome.status === "dismissed").length;
    return {
      parentProgress: pricingJobProgress(
        completeJob ? "completed" : "processing",
        terminalUnits.length,
        total,
        completeJob ? "Recommendation job completed." : "Dismissed recommendation.",
      ),
      parentResult: { dismissedCount },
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
  const { appliedCount: applied, failedCount: refused, unconfirmedCount: unconfirmed = 0 } = result;
  const parts = [
    applied > 0 && `${applied} ${applied === 1 ? "recommendation" : "recommendations"} applied.`,
    refused === 1 && "1 wasn't applied. The reason is next to it.",
    refused > 1 && `${refused} weren't applied. The reason is next to each one.`,
    unconfirmed === 1 && "1 couldn't be confirmed. Check its price, then try again.",
    unconfirmed > 1 && `${unconfirmed} couldn't be confirmed. Check their prices, then try again.`,
  ].filter(Boolean);
  return parts.length > 0
    ? parts.join(" ")
    : "Nothing to apply. These recommendations were already applied or dismissed.";
}

function listingHasPrice(
  listing: PricingMarketplaceListing | null,
  priceAmount: string,
  priceCurrencyCode: string | null,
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

function pricingAttemptDigest(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 48);
}

/** One target attempt per seller request: a rerun of the request replays its first receipt, a new request is new. */
export function pricingRecommendationAttemptKey(
  accountId: string,
  requestId: string,
  recommendationId: string,
): string {
  return `pricing_rec_${pricingAttemptDigest(["pricing-recommendation-request", accountId, requestId, recommendationId])}`;
}

/** One batch per seller request: every run of its job returns the targets already settled, and a new request starts over. */
export function pricingRecommendationBatchId(accountId: string, requestId: string): string {
  return `pricing_batch_${pricingAttemptDigest(["pricing-recommendation-request", accountId, requestId])}`;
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

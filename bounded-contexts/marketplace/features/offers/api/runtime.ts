import { randomUUID } from "node:crypto";
import { t } from "@chase-sets/localization";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { AccountId, CatalogItemId, OfferId } from "@chase-sets/primitives/typed-ids";
import { isListedElsewhere, OutsideListingUnavailableError } from "../../../support/request-support/outside-listing";
import type { MarketplaceRuntimeDeps } from "../../../support/runtime-support";
import { quoteMarketplaceTerms } from "../../../support/runtime-support/fee-quotes";
import type { MarketplaceListingTermsPreview } from "../../listings/ui/contracts";
import {
  decideMarketplaceListing,
  evolveMarketplaceListing,
  initialMarketplaceListingState,
  type MarketplaceListingEvent,
} from "../../listings/domain/domain";
import { evaluateListingEvidenceReadiness } from "../../listings/domain/listing-evidence-readiness";
import { resolveListingEvidenceRequirements } from "../../listings/api/evidence-requirement-resolver";
import { ListingItemDetailsLoadingError } from "../../listings/domain/listing-error";
import { getMarketplaceAccountRisk } from "../../listings/read-model/queries";
import {
  decideSellerListingAvailability,
  evolveSellerListingAvailability,
  initialSellerListingAvailabilityState,
  type SellerListingAvailabilityEvent,
} from "../../listings/domain/seller-listing-availability";
import { buildListingEvidenceSnapshot, type ListingEvidenceSnapshot } from "../../listings/domain/evidence-snapshot";
import {
  decideMarketplaceOffer,
  decideManagedMarketplaceOffer,
  evolveMarketplaceOffer,
  initialMarketplaceOfferState,
  normalizeOfferPriceCurrencyCode,
  offerLifecycleTransition,
  type MarketplaceOfferCommand,
  type MarketplaceOfferEvent,
  type MarketplaceOfferState,
  type OfferLifecycleAction,
  type OfferStatus,
} from "../domain/domain";
import { assertOfferSubmissionAllowed, MarketplaceOfferAbuseControlError } from "../domain/offer-abuse-policy";
import {
  decideMarketplaceOfferSellerControl,
  evolveMarketplaceOfferSellerControl,
  initialMarketplaceOfferSellerControlState,
  type MarketplaceOfferSellerControlCommand,
  type MarketplaceOfferSellerControlEvent,
  type MarketplaceOfferSellerControlState,
} from "../domain/offer-seller-controls";
import { buildMarketplaceOfferProjectionHandlers } from "../read-model/projection";
import {
  getPublicOffer,
  getSubmittedOffer,
  getOfferMatch,
  getOfferMatchForListing,
  listSubmittedOffers,
  listOfferMatches,
} from "../read-model/queries";
import { createMarketplaceProductDescriptor, type MarketplaceVersionSchema } from "../domain/versioning";
import {
  createManagedOfferAuthority,
  isCurrentEvidence,
  ManagedOfferConflictError,
  type ManagedOfferTarget,
} from "./managed-authority";
import { BuyerOfferPolicyError } from "../../offer-policy/domain/domain";
import { createMarketplaceAttempt } from "../../mutation-recovery/api/attempt";
import { offerAttemptResultSchema, offerAcceptanceResultSchema, offerPriceAttemptResultSchema } from "./attempt-result";
import { isUnreadableHistory, marketplaceRecoveryLoader } from "../../mutation-recovery/api/repository";
import { marketplaceOfferRecoveryCodec } from "../domain/recovery-codec";
import type { RepresentativeMarketplaceServices } from "@chase-sets/catalog-seed";
import { assertAcceptanceBatch, assertOfferRequestIds, MarketplaceOfferDomainError } from "../domain/offer-error";
import { isPhotoCaptureTime } from "../../listings/domain/photo-capture-time";
import { MarketplaceOfferLifecycleClosedError } from "./lifecycle-admission";

export class MarketplaceOfferFeeQuoteStaleError extends Error {
  public constructor(public readonly currentQuote: MarketplaceListingTermsPreview) {
    super("Fee quote is stale. Refresh the fee preview before continuing.");
    this.name = "MarketplaceOfferFeeQuoteStaleError";
  }
}

export { MarketplaceOfferAbuseControlError };

export class MarketplaceOfferSubmissionAwayError extends Error {
  readonly code = "offer_not_open";

  constructor() {
    super("Offers are unavailable while you are Away from Offers.");
    this.name = "MarketplaceOfferSubmissionAwayError";
  }
}

export class MarketplaceOfferMatchRequiresListingError extends Error {
  readonly code = "offer_match_requires_listing";

  constructor() {
    super("This Offer Match is from inventory. List the item before responding to the Offer.");
    this.name = "MarketplaceOfferMatchRequiresListingError";
  }
}

export class MarketplaceOfferAcceptanceReadinessError extends Error {
  public constructor(
    public readonly code:
      | "offer_already_accepted"
      | "offer_not_open"
      | "listing_not_eligible"
      | "listing_evidence_incomplete"
      | "listing_item_details_loading"
      | "listing_seller_trust_incomplete"
      | "seller_order_capacity_reached"
      | "listing_quantity_reached"
      | "offer_order_admission_unavailable",
    public readonly details: Readonly<Record<string, unknown>> = {},
    options?: ErrorOptions,
  ) {
    super(
      code === "offer_already_accepted"
        ? "Offer has already been accepted."
        : code === "offer_not_open"
          ? "Offer is not open for acceptance."
          : code === "listing_evidence_incomplete"
            ? "Listing Evidence requirements are incomplete."
            : code === "listing_item_details_loading"
              ? t("marketplace.features.listings.api.route.error.itemDetailsLoading")
              : code === "listing_seller_trust_incomplete"
                ? "Seller trust requirements are incomplete for this Listing."
                : code === "seller_order_capacity_reached"
                  ? Number(details.needed) > 1
                    ? t("marketplace.features.offers.api.runtime.seller.order.capacity.reached.sale", {
                        limit: String(details.limit),
                        needed: String(details.needed),
                        fits: String(details.fits),
                      })
                    : t("marketplace.features.offers.api.runtime.seller.order.capacity.reached", {
                        limit: String(details.limit),
                      })
                  : code === "listing_quantity_reached"
                    ? t("marketplace.features.offers.api.runtime.listing.quantity.reached", {
                        left: String(details.left),
                        needed: String(details.needed),
                      })
                    : code === "offer_order_admission_unavailable"
                      ? t("marketplace.features.offers.api.runtime.offer.order.admission.unavailable")
                      : "The selected Listing is no longer eligible for this Offer.",
      options,
    );
    this.name = "MarketplaceOfferAcceptanceReadinessError";
  }
}

export class MarketplaceOfferLifecycleError extends Error {
  public constructor(public readonly code: "not_found" | "offer_transition_rejected" | "offer_conflict") {
    super(
      code === "not_found"
        ? "Offer not found."
        : code === "offer_conflict"
          ? "Offer changed while this request was running."
          : "Offer cannot make this lifecycle change.",
    );
    this.name = "MarketplaceOfferLifecycleError";
  }
}

export const MARKETPLACE_OFFER_BULK_LIFECYCLE_LIMIT = 250;

export type MarketplaceOfferLifecycleResult = Readonly<{
  offerId: OfferId;
  outcome: "changed" | "unchanged";
  status: OfferStatus;
  version: number;
}>;

export type MarketplaceOfferLifecycleOutcome =
  | MarketplaceOfferLifecycleResult
  | Readonly<{
      offerId: OfferId;
      outcome: "rejected";
      code: MarketplaceOfferLifecycleError["code"] | "history_incomplete";
    }>;

const offerLifecycleCommandTypes = {
  pause: "PauseOffer",
  resume: "ResumeOffer",
  withdraw: "WithdrawOffer",
} as const satisfies Record<OfferLifecycleAction, MarketplaceOfferCommand["type"]>;

export type MarketplaceOfferAcceptanceResult = Readonly<{
  offerId: OfferId;
  listingId: string;
  inventoryItemId: string;
  listingEvidenceSnapshot: ListingEvidenceSnapshot;
  version: number;
}>;

export type MarketplaceAcceptanceBatchOffer = Readonly<{ offerId: OfferId; listingId: string }>;

/** Offers of one batch a request may name to be counted before its first acceptance. The rest are never refused. */
export const MARKETPLACE_ACCEPTANCE_BATCH_OFFER_LIMIT = 100;
const BATCH_OFFER_LOADS_AT_ONCE = 5;

export type MarketplaceOfferServices = Readonly<{
  applyManagedOfferPage: (
    items: readonly { offerId: OfferId; operationId: string }[],
    context: EventStoreContext,
    workGuard: AppendToStreamInput,
  ) => Promise<void>;
  applyManagedOffer: (
    offerId: OfferId,
    operationId: string,
    context: EventStoreContext,
    workGuard?: AppendToStreamInput,
  ) => Promise<{ status: "applied" | "held" | "unchanged"; version: number }>;
  commandHandler: CommandHandler<MarketplaceOfferCommand, MarketplaceOfferState, MarketplaceOfferEvent>;
  sellerControlCommandHandler: CommandHandler<
    MarketplaceOfferSellerControlCommand,
    MarketplaceOfferSellerControlState,
    MarketplaceOfferSellerControlEvent
  >;
  submitOffer: (
    params: Parameters<RepresentativeMarketplaceServices["offers"]["submitOffer"]>[0],
    context: EventStoreContext,
  ) => Promise<{ offerId: OfferId; version: number }>;
  updateOfferPrice: (
    params: Readonly<{
      attemptId: string;
      requestHash?: string;
      offerId: OfferId;
      buyerAccountId: AccountId;
      priceAmount: string;
      priceCurrencyCode: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ offerId: OfferId; version: number; status: OfferStatus }>;
  changeOfferLifecycle: (
    params: Readonly<{ offerId: OfferId; buyerAccountId: AccountId; action: OfferLifecycleAction }>,
    context: EventStoreContext,
  ) => Promise<MarketplaceOfferLifecycleResult>;
  bulkChangeOfferLifecycle: (
    params: Readonly<{ buyerAccountId: AccountId; action: OfferLifecycleAction; offerIds: readonly OfferId[] }>,
    context: EventStoreContext,
  ) => Promise<readonly MarketplaceOfferLifecycleOutcome[]>;
  acceptOffer: (
    params: Parameters<RepresentativeMarketplaceServices["offers"]["acceptOffer"]>[0] &
      Readonly<{
        /** Every Offer of the batch, sent with its first acceptance, so a batch without room is refused whole. */
        acceptanceBatchOffers?: readonly MarketplaceAcceptanceBatchOffer[];
      }>,
    context: EventStoreContext,
  ) => Promise<MarketplaceOfferAcceptanceResult>;
  declineOfferMatch: (
    params: Readonly<{
      attemptId: string;
      requestHash?: string;
      offerId: OfferId;
      sellerAccountId: AccountId;
    }>,
    context: EventStoreContext,
  ) => Promise<{ offerId: OfferId; version: number }>;
  previewOfferAcceptanceTerms: (
    params: Readonly<{
      offerId: OfferId;
      sellerAccountId: AccountId;
      listingId: string;
    }>,
  ) => Promise<MarketplaceListingTermsPreview>;
  listSubmittedOffers: (params: Parameters<typeof listSubmittedOffers>[1]) => ReturnType<typeof listSubmittedOffers>;
  getSubmittedOffer: (offerId: string, buyerAccountId: string) => ReturnType<typeof getSubmittedOffer>;
  getPublicOffer: (offerId: string) => ReturnType<typeof getPublicOffer>;
  listOfferMatches: (params: Parameters<typeof listOfferMatches>[1]) => ReturnType<typeof listOfferMatches>;
  getOfferMatch: (offerId: string, sellerAccountId: string) => ReturnType<typeof getOfferMatch>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createMarketplaceOfferRuntime(deps: MarketplaceRuntimeDeps): MarketplaceOfferServices {
  const managed = createManagedOfferAuthority(deps.eventStore, deps.managedOfferPricing);
  const offerCodec = createPassthroughDomainEventCodec<MarketplaceOfferEvent>();
  const listingCodec = createPassthroughDomainEventCodec<MarketplaceListingEvent>();
  const sellerAvailabilityCodec = createPassthroughDomainEventCodec<SellerListingAvailabilityEvent>();
  const { commandHandler, repository: offerRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: offerCodec,
    initialState: () => initialMarketplaceOfferState,
    evolve: evolveMarketplaceOffer,
    decide: decideMarketplaceOffer,
  });
  const { commandHandler: sellerControlCommandHandler, repository: controlRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<MarketplaceOfferSellerControlEvent>(),
    initialState: () => initialMarketplaceOfferSellerControlState,
    evolve: evolveMarketplaceOfferSellerControl,
    decide: decideMarketplaceOfferSellerControl,
  });
  const { repository: rawListingRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: listingCodec,
    initialState: () => initialMarketplaceListingState,
    evolve: evolveMarketplaceListing,
    decide: decideMarketplaceListing,
  });
  const { repository: rawSellerAvailabilityRepository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: sellerAvailabilityCodec,
    initialState: () => initialSellerListingAvailabilityState,
    evolve: evolveSellerListingAvailability,
    decide: decideSellerListingAvailability,
  });
  const repository = {
    ...offerRepository,
    load: marketplaceRecoveryLoader(
      deps.eventStore,
      initialMarketplaceOfferState,
      marketplaceOfferRecoveryCodec,
      evolveMarketplaceOffer,
    ),
  };
  const sellerControlRepository = {
    ...controlRepository,
    load: marketplaceRecoveryLoader(
      deps.eventStore,
      initialMarketplaceOfferSellerControlState,
      createPassthroughDomainEventCodec<MarketplaceOfferSellerControlEvent>(),
      evolveMarketplaceOfferSellerControl,
    ),
  };
  const listingRepository = {
    ...rawListingRepository,
    load: marketplaceRecoveryLoader(
      deps.eventStore,
      initialMarketplaceListingState,
      listingCodec,
      evolveMarketplaceListing,
    ),
  };
  const sellerAvailabilityRepository = {
    ...rawSellerAvailabilityRepository,
    load: marketplaceRecoveryLoader(
      deps.eventStore,
      initialSellerListingAvailabilityState,
      sellerAvailabilityCodec,
      evolveSellerListingAvailability,
    ),
  };

  async function getCatalogItemSnapshot(catalogItemId: string) {
    const result = await deps.db.query<{
      catalog_item_id: string;
      title: string;
      subtitle: string | null;
      status: string;
      product_schema: unknown;
    }>(
      `SELECT catalog_item_id, title, subtitle, status, product_schema
       FROM marketplace_catalog_items
       WHERE catalog_item_id = $1`,
      [catalogItemId],
    );

    return result.rows[0] ?? null;
  }

  async function findOwnActiveListingForProduct(buyerAccountId: AccountId, productId: string) {
    const result = await deps.db.query<{ account_id: string }>(
      `SELECT account_id
       FROM marketplace_listing_pages
       WHERE account_id = $1
         AND product_id = $2
         AND status = 'active'
       LIMIT 1`,
      [buyerAccountId, productId],
    );

    return result.rows[0]?.account_id ?? null;
  }

  async function loadSubmissionGuard(buyerAccountId: AccountId) {
    const dailyWindowStart = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const buyerCountResult = await deps.db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM marketplace_offer_pages
       WHERE buyer_account_id = $1
         AND created_at >= $2`,
      [buyerAccountId, dailyWindowStart],
    );
    assertOfferSubmissionAllowed({
      buyerDailySubmissionCount: Number(buyerCountResult.rows[0]?.count ?? 0),
    });
  }

  async function quoteOfferAcceptanceTerms(offerId: OfferId, sellerAccountId: AccountId, listingId: string) {
    assertOfferRequestIds({ "offer ID": offerId, "listing ID": listingId });
    const offer = await getOfferMatchForListing(deps.db, offerId, sellerAccountId, listingId);
    if (!offer) {
      throw new MarketplaceOfferDomainError("Offer not found.");
    }

    const current = await repository.load(`marketplace.offer-${offerId}`);
    const quote = await quoteMarketplaceTerms(deps.commercialTermsResolver, {
      accountId: sellerAccountId,
      priceAmount: current.state.buyerOfferPolicyId ? current.state.priceAmount! : offer.price_amount,
    });
    if (!current.state.buyerOfferPolicyId) return quote;
    const listing = await listingRepository.load(`marketplace.listing-${listingId}`);
    return {
      ...quote,
      fee_quote_fingerprint: `${quote.fee_quote_fingerprint}|${offerId}:${current.version}|${listingId}:${listing.version}`,
    };
  }

  async function assertOfferLifecycleAdmitted() {
    const decision = deps.offerLifecycleAdmission
      ? await deps.offerLifecycleAdmission.check()
      : ({ admitted: false, reason: "admission_not_configured" } as const);
    if (!decision.admitted) throw new MarketplaceOfferLifecycleClosedError(decision.reason);
  }

  async function changeOfferLifecycle(
    params: Readonly<{ offerId: OfferId; buyerAccountId: AccountId; action: OfferLifecycleAction }>,
    context: EventStoreContext,
  ): Promise<MarketplaceOfferLifecycleResult> {
    const streamId = `marketplace.offer-${params.offerId}`;
    const classify = (state: MarketplaceOfferState) => {
      // Another buyer's Offer is indistinguishable from a missing one.
      if (state.offerId === null || state.buyerAccountId !== params.buyerAccountId)
        return new MarketplaceOfferLifecycleError("not_found");
      return offerLifecycleTransition(state.status, params.action) === "rejected"
        ? new MarketplaceOfferLifecycleError("offer_transition_rejected")
        : null;
    };
    const current = await repository.load(streamId);
    const rejection = classify(current.state);
    if (rejection) throw rejection;
    try {
      const result = await commandHandler({
        streamId,
        expectedVersion: current.version,
        command: {
          type: offerLifecycleCommandTypes[params.action],
          buyerAccountId: params.buyerAccountId,
          at: new Date().toISOString(),
        },
        context,
      });
      return {
        offerId: params.offerId,
        outcome: result.newEvents.length > 0 ? "changed" : "unchanged",
        status: result.state.status,
        version: result.version,
      };
    } catch (error) {
      // A concurrent change can land between the check above and the decision or append.
      const latest = classify((await repository.load(streamId)).state);
      if (latest) throw latest;
      if (typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict")
        throw new MarketplaceOfferLifecycleError("offer_conflict");
      throw error;
    }
  }

  /** The first acceptance's answer, when this seller accepted this Offer for this Listing. */
  function acceptedResult(
    accepted: Readonly<{ state: MarketplaceOfferState; version: number }>,
    params: Readonly<{ offerId: OfferId; sellerAccountId: AccountId; listingId: string }>,
  ): MarketplaceOfferAcceptanceResult | null {
    const { state, version } = accepted;
    return state.acceptedSellerAccountId === params.sellerAccountId &&
      state.acceptedListingId === params.listingId &&
      state.acceptedInventoryItemId &&
      state.listingEvidenceSnapshot
      ? {
          offerId: params.offerId,
          listingId: state.acceptedListingId,
          inventoryItemId: state.acceptedInventoryItemId,
          listingEvidenceSnapshot: state.listingEvidenceSnapshot,
          version,
        }
      : null;
  }

  function assertConfirmedFeeQuote(
    providedFingerprint: string | null | undefined,
    currentQuote: MarketplaceListingTermsPreview,
  ) {
    if (providedFingerprint !== currentQuote.fee_quote_fingerprint) {
      throw new MarketplaceOfferFeeQuoteStaleError(currentQuote);
    }
  }

  async function applyManagedOffer(
    offerId: OfferId,
    operationId: string,
    context: EventStoreContext,
    workGuard?: AppendToStreamInput,
    prepared?: {
      current: Awaited<ReturnType<typeof repository.load>>;
      policy: Awaited<ReturnType<typeof managed.load>>;
      target: ManagedOfferTarget;
    },
  ): Promise<{ status: "applied" | "held" | "unchanged"; version: number }> {
    const current = prepared?.current ?? (await repository.load(`marketplace.offer-${offerId}`));
    if (current.state.status !== "submitted" || !current.state.buyerOfferPolicyId)
      return { status: "unchanged", version: current.version };
    const prior = current.events.find(
      (event) => event.type === "marketplace.offer.managed-evaluated" && event.data.operationId === operationId,
    );
    if (prior?.type === "marketplace.offer.managed-evaluated")
      return { status: prior.data.status, version: current.version };
    const policy = prepared?.policy ?? (await managed.load(current.state));
    const target = prepared?.target ?? (await managed.evaluate(current.state, current.version, policy));
    // An Offer can stand at its policy's price without a record that says so: its buyer typed that price, it was held or
    // paused meanwhile, or the Market Price came back the same. Sellers can't accept it until the record is there.
    if (
      target.status === "target" &&
      target.unitItemAmount === current.state.priceAmount &&
      (!isCurrentEvidence(target.evidence) || managed.isConfirmed(policy, current.state, current.events))
    )
      return { status: "unchanged", version: current.version };
    const last = current.events.at(-1);
    if (
      target.status === "held" &&
      last?.type === "marketplace.offer.managed-evaluated" &&
      last.data.status === "held" &&
      last.data.policyId === policy.state.policyId &&
      last.data.reason === target.reason &&
      managed.hasSameConsentRevision(policy, last.data.policyVersion)
    )
      return { status: "held", version: current.version };
    const events: MarketplaceOfferEvent[] =
      target.status === "target"
        ? [
            ...decideManagedMarketplaceOffer(
              current.state,
              {
                type: "UpdateOfferPrice",
                buyerAccountId: current.state.buyerAccountId!,
                priceAmount: target.unitItemAmount,
                priceCurrencyCode: policy.state.currency!,
              },
              policy.state,
            ),
          ]
        : [];
    events.push({
      type: "marketplace.offer.managed-evaluated",
      data: {
        offerId,
        policyId: policy.state.policyId!,
        policyVersion: policy.version,
        operationId,
        status: target.status === "target" ? "applied" : "held",
        reason: target.status === "held" ? target.reason : "market-price-target",
        evidence: target.evidence,
      },
    });
    if (!deps.eventStore.appendToStreams) throw new Error("Managed Offers require atomic multi-stream append support.");
    try {
      await deps.eventStore.appendToStreams([
        managed.guard(policy, context),
        {
          streamId: `marketplace.offer-${offerId}`,
          expectedVersion: current.version,
          events: events.map(offerCodec.encode),
          context,
        },
        ...(workGuard ? [workGuard] : []),
      ]);
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict")
        throw new ManagedOfferConflictError("managed_offer_conflict");
      throw error;
    }
    return { status: target.status === "target" ? "applied" : "held", version: current.version + events.length };
  }
  return {
    applyManagedOffer,
    applyManagedOfferPage: async (items, context, workGuard) => {
      if (items.length > 100) throw new Error("Managed Offer work pages are bounded to 100 Offers.");
      const prepared = [];
      for (const item of items) {
        const current = await repository.load(`marketplace.offer-${item.offerId}`);
        if (
          current.state.status !== "submitted" ||
          !current.state.buyerOfferPolicyId ||
          current.events.some(
            (event) =>
              event.type === "marketplace.offer.managed-evaluated" && event.data.operationId === item.operationId,
          )
        )
          continue;
        try {
          prepared.push({ item, current, policy: await managed.load(current.state) });
        } catch (error) {
          if (!(error instanceof BuyerOfferPolicyError)) throw error;
        }
      }
      if (prepared.length === 0) return;
      const targets = await managed.evaluatePage(
        prepared.map(({ current, policy }) => managed.request(current.state, current.version, policy)),
      );
      for (const [index, entry] of prepared.entries())
        await applyManagedOffer(entry.item.offerId, entry.item.operationId, context, workGuard, {
          ...entry,
          target: targets[index]!,
        });
    },
    commandHandler,
    sellerControlCommandHandler,
    submitOffer: async (params, context) => {
      const { attemptId, requestHash, ...request } = params;
      if (context.audit.forAccountId !== params.buyerAccountId)
        throw new MarketplaceOfferDomainError("Offer actor account mismatch.");
      assertOfferRequestIds({
        "offer ID": params.offerId,
        "item ID": params.catalogItemId,
        "product ID": params.productId,
      });
      const attempt = createMarketplaceAttempt(
        deps.eventStore,
        {
          attemptId,
          requestHash,
          request,
          mutationKind: "offer.submit",
          accountId: params.buyerAccountId,
          target: { kind: "product", id: params.productId },
        },
        offerAttemptResultSchema,
      );
      const first = await attempt.read();
      if (first) return first;
      const priceCurrencyCode = normalizeOfferPriceCurrencyCode(params.priceCurrencyCode);
      const catalogItem = await getCatalogItemSnapshot(params.catalogItemId);
      if (!catalogItem) {
        throw new MarketplaceOfferDomainError("Catalog item not found.");
      }

      if (catalogItem.status !== "active") {
        throw new MarketplaceOfferDomainError("Offers may only reference active catalog items.");
      }

      const catalogVersion = createMarketplaceProductDescriptor({
        catalogItemId: params.catalogItemId,
        productSchema:
          typeof catalogItem.product_schema === "object" && catalogItem.product_schema !== null
            ? (catalogItem.product_schema as MarketplaceVersionSchema)
            : null,
        selection: params.selectedOptions,
      });

      if (params.productId.trim() !== catalogVersion.productId) {
        throw new MarketplaceOfferDomainError("Offer product id does not match the selected options.");
      }
      const ownSellerAccountId = await findOwnActiveListingForProduct(params.buyerAccountId, catalogVersion.productId);
      if (ownSellerAccountId) {
        throw new MarketplaceOfferDomainError("Accounts cannot offer on their own listings.");
      }
      await loadSubmissionGuard(params.buyerAccountId);
      const availabilityStreamId = `marketplace.seller-listing-availability-${params.buyerAccountId}`;
      let availability = await sellerAvailabilityRepository.load(availabilityStreamId);
      if (availability.state.offers.status === "unavailable") {
        const completed = await attempt.read();
        if (completed) return completed;
        throw new MarketplaceOfferSubmissionAwayError();
      }

      const offerId = params.offerId ?? (createId("off") as OfferId);
      const current = await repository.load(`marketplace.offer-${offerId}`);
      if (current.state.offerId !== null) {
        // The same request, sent at the same moment, may have made this Offer since the attempt was read.
        const completed = await attempt.read();
        if (completed) return completed;
      }
      const events = decideMarketplaceOffer(current.state, {
        type: "SubmitOffer",
        offerId,
        buyerAccountId: params.buyerAccountId,
        sellerAccountId: null,
        catalogItemId: params.catalogItemId as CatalogItemId,
        productId: catalogVersion.productId,
        itemTitle: params.itemTitle,
        itemSubtitle: params.itemSubtitle,
        selectedOptions: catalogVersion.selection,
        productSummary: params.productSummary,
        shippingDestinationSnapshot: params.shippingDestinationSnapshot,
        priceAmount: params.priceAmount,
        priceCurrencyCode,
        quantityRequested: params.quantityRequested,
      });
      const result = { offerId, version: current.version + events.length };
      const offerAppend = {
        streamId: `marketplace.offer-${offerId}`,
        expectedVersion: current.version,
        events: events.map(offerCodec.encode),
        context,
      };
      for (let retries = 0; ; retries += 1) {
        try {
          return await attempt.commit(
            [
              offerAppend,
              {
                streamId: availabilityStreamId,
                expectedVersion: availability.version === 0 ? "no_stream" : availability.version,
                events: [],
                context,
              },
            ],
            result,
            { id: offerId, version: result.version },
            context,
          );
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !("code" in error) ||
            error.code !== "concurrency_conflict" ||
            !("details" in error) ||
            typeof error.details !== "object" ||
            error.details === null ||
            !("streamId" in error.details) ||
            error.details.streamId !== availabilityStreamId
          ) {
            throw error;
          }
          availability = await sellerAvailabilityRepository.load(availabilityStreamId);
          if (availability.state.offers.status === "unavailable") throw new MarketplaceOfferSubmissionAwayError();
          if (retries === 1) throw error;
        }
      }
    },
    updateOfferPrice: async (params, context) => {
      const { attemptId, requestHash, ...request } = params;
      if (context.audit.forAccountId !== params.buyerAccountId)
        throw new MarketplaceOfferDomainError("Offer actor account mismatch.");
      assertOfferRequestIds({ "offer ID": params.offerId });
      const attempt = createMarketplaceAttempt(
        deps.eventStore,
        {
          attemptId,
          requestHash,
          request,
          mutationKind: "offer.update-price",
          accountId: params.buyerAccountId,
          target: { kind: "offer", id: params.offerId },
        },
        offerPriceAttemptResultSchema,
      );
      const first = await attempt.read();
      if (first) return first;
      const current = await repository.load(`marketplace.offer-${params.offerId}`);
      if (current.state.buyerOfferPolicyId) {
        const policy = await managed.load(current.state);
        const events = [
          ...decideManagedMarketplaceOffer(current.state, { type: "UpdateOfferPrice", ...params }, policy.state),
        ];
        if (events.length > 0)
          events.push({
            type: "marketplace.offer.managed-evaluated",
            data: {
              offerId: params.offerId,
              policyId: policy.state.policyId!,
              policyVersion: policy.version,
              operationId: `manual_${params.offerId}_${current.version}`,
              status: "applied",
              reason: "buyer-price-edit",
              evidence: {
                policyRevision: policy.state.revision,
                offerVersion: current.version,
                priceAmount: params.priceAmount,
                currency: policy.state.currency!,
              },
            },
          });
        if (!deps.eventStore.appendToStreams)
          throw new Error("Managed Offers require atomic multi-stream append support.");
        try {
          return await attempt.commit(
            [
              managed.guard(policy, context),
              {
                streamId: `marketplace.offer-${params.offerId}`,
                expectedVersion: current.version,
                events: events.map(offerCodec.encode),
                context,
              },
            ],
            { offerId: params.offerId, version: current.version + events.length, status: current.state.status },
            { id: params.offerId, version: current.version + events.length },
            context,
          );
        } catch (error) {
          if (typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict")
            throw new ManagedOfferConflictError("managed_offer_conflict");
          throw error;
        }
      }
      const events = decideMarketplaceOffer(current.state, {
        type: "UpdateOfferPrice",
        buyerAccountId: params.buyerAccountId,
        priceAmount: params.priceAmount,
        priceCurrencyCode: params.priceCurrencyCode,
      });
      const result = {
        offerId: params.offerId,
        version: current.version + events.length,
        status: current.state.status,
      };
      return attempt.commit(
        [
          {
            streamId: `marketplace.offer-${params.offerId}`,
            expectedVersion: current.version,
            events: events.map(offerCodec.encode),
            context,
          },
        ],
        result,
        { id: params.offerId, version: result.version },
        context,
      );
    },
    changeOfferLifecycle: async (params, context) => {
      assertOfferRequestIds({ "offer ID": params.offerId });
      await assertOfferLifecycleAdmitted();
      return changeOfferLifecycle(params, context);
    },
    bulkChangeOfferLifecycle: async (params, context) => {
      if (params.offerIds.length === 0 || params.offerIds.length > MARKETPLACE_OFFER_BULK_LIFECYCLE_LIMIT)
        throw new Error(`Bulk Offer changes take 1 to ${MARKETPLACE_OFFER_BULK_LIFECYCLE_LIMIT} Offers.`);
      for (const offerId of params.offerIds) assertOfferRequestIds({ "offer ID": offerId });
      await assertOfferLifecycleAdmitted();
      const outcomes: MarketplaceOfferLifecycleOutcome[] = [];
      for (const offerId of params.offerIds) {
        try {
          outcomes.push(
            await changeOfferLifecycle(
              { offerId, buyerAccountId: params.buyerAccountId, action: params.action },
              context,
            ),
          );
        } catch (error) {
          // An Offer that can never be read is refused by itself. Any other failure ends the request: sent again,
          // it answers "unchanged" for the Offers that were already changed.
          if (error instanceof MarketplaceOfferLifecycleError)
            outcomes.push({ offerId, outcome: "rejected", code: error.code });
          else if (isUnreadableHistory(error))
            outcomes.push({ offerId, outcome: "rejected", code: "history_incomplete" });
          else throw error;
        }
      }
      return outcomes;
    },
    declineOfferMatch: async (params, context) => {
      const { attemptId, requestHash, ...request } = params;
      if (context.audit.forAccountId !== params.sellerAccountId)
        throw new MarketplaceOfferDomainError("Offer actor account mismatch.");
      assertOfferRequestIds({ "offer ID": params.offerId });
      const attempt = createMarketplaceAttempt(
        deps.eventStore,
        {
          attemptId,
          requestHash,
          request,
          mutationKind: "offer.decline",
          accountId: params.sellerAccountId,
          target: { kind: "offer", id: params.offerId },
        },
        offerAttemptResultSchema,
      );
      const first = await attempt.read();
      if (first) return first;
      const offer = await getOfferMatch(deps.db, params.offerId, params.sellerAccountId);
      if (!offer) {
        // The same request, sent at the same moment, may have declined it since the attempt was read.
        const completed = await attempt.read();
        if (completed) return completed;
        throw new MarketplaceOfferDomainError("Offer not found.");
      }
      if (offer.fill_source === "inventory") throw new MarketplaceOfferMatchRequiresListingError();
      const streamId = `marketplace.offer-seller-control-${params.sellerAccountId}-${offer.buyer_account_id}-${offer.listing_id}`;
      const current = await sellerControlRepository.load(streamId);
      if (current.state.declinedOfferIds.includes(params.offerId)) {
        const completed = await attempt.read();
        if (completed) return completed;
      }
      const events = decideMarketplaceOfferSellerControl(current.state, {
        type: "DeclineOfferMatch",
        sellerAccountId: params.sellerAccountId,
        buyerAccountId: offer.buyer_account_id as AccountId,
        listingId: offer.listing_id,
        productId: offer.product_id,
        offerId: params.offerId,
        offerPriceAmount: offer.price_amount,
        offerPriceCurrencyCode: offer.price_currency_code!,
        listingPriceAmount: offer.listing_price_amount,
        listingPriceCurrencyCode: offer.listing_price_currency_code,
        declinedAt: new Date().toISOString(),
      });
      const result = { offerId: params.offerId, version: current.version + events.length };
      return attempt.commit(
        [
          {
            streamId,
            expectedVersion: current.version,
            events: events.map(createPassthroughDomainEventCodec<MarketplaceOfferSellerControlEvent>().encode),
            context,
          },
        ],
        result,
        { id: params.offerId, version: result.version },
        context,
      );
    },
    previewOfferAcceptanceTerms: async (params) =>
      quoteOfferAcceptanceTerms(params.offerId, params.sellerAccountId, params.listingId),
    acceptOffer: async (params, context) => {
      const { sourceActionKey, requestHash, ...request } = params;
      if (context.audit.forAccountId !== params.sellerAccountId)
        throw new MarketplaceOfferDomainError("Offer actor account mismatch.");
      assertOfferRequestIds({ "offer ID": params.offerId, "listing ID": params.listingId });
      const attempt = createMarketplaceAttempt(
        deps.eventStore,
        {
          attemptId: sourceActionKey,
          requestHash,
          request,
          mutationKind: "offer.accept",
          accountId: params.sellerAccountId,
          target: { kind: "offer", id: params.offerId },
        },
        offerAcceptanceResultSchema,
      );
      const first = await attempt.read();
      if (first) return first;
      const offerStreamId = `marketplace.offer-${params.offerId}`;
      const current = await repository.load(offerStreamId);
      if (current.state.status === "accepted") {
        const accepted = acceptedResult(current, params);
        if (accepted) return accepted;
        throw new MarketplaceOfferAcceptanceReadinessError("offer_already_accepted", {
          acceptedSellerAccountId: current.state.acceptedSellerAccountId,
          acceptedListingId: current.state.acceptedListingId,
        });
      }
      // Earlier releases took names this refuses, so a repeated acceptance gets its stored result above.
      assertAcceptanceBatch(params.acceptanceBatchId, params.acceptanceBatchSize);

      if (current.state.status !== "submitted") {
        throw new MarketplaceOfferAcceptanceReadinessError("offer_not_open", { status: current.state.status });
      }

      const buyerAccount = await deps.db.query<{ account_status: string }>(
        `SELECT status AS account_status FROM marketplace_account_pages WHERE account_id = $1`,
        [current.state.buyerAccountId],
      );
      if (buyerAccount.rows[0]?.account_status !== "active") {
        throw new MarketplaceOfferAcceptanceReadinessError("offer_not_open", {
          status: current.state.status,
        });
      }
      if (current.state.buyerAccountId === params.sellerAccountId) {
        throw new MarketplaceOfferDomainError("Accounts cannot accept their own offers.");
      }
      const buyerAvailabilityStreamId = `marketplace.seller-listing-availability-${current.state.buyerAccountId}`;
      const buyerAvailability = await sellerAvailabilityRepository.load(buyerAvailabilityStreamId);
      if (buyerAvailability.state.offers.status === "unavailable") {
        throw new MarketplaceOfferAcceptanceReadinessError("offer_not_open", { status: current.state.status });
      }

      const listingStreamId = `marketplace.listing-${params.listingId}`;
      const managedAcceptance = current.state.buyerOfferPolicyId
        ? await managed.acceptance(current.state, current.version, context)
        : null;
      const availabilityStreamId = `marketplace.seller-listing-availability-${params.sellerAccountId}`;
      const [offer, listing, sellerAvailability] = await Promise.all([
        getOfferMatchForListing(deps.db, params.offerId, params.sellerAccountId, params.listingId, {
          checkProjectedOffersAway: false,
        }),
        listingRepository.load(listingStreamId),
        sellerAvailabilityRepository.load(availabilityStreamId),
      ]);

      if (!offer) {
        throw new MarketplaceOfferAcceptanceReadinessError("listing_not_eligible", { listingId: params.listingId });
      }
      if (sellerAvailability.state.status === "unavailable") {
        throw new MarketplaceOfferDomainError("Seller listing availability is off.");
      }
      const exactListing = listing.state;
      if (
        exactListing.listingId !== params.listingId ||
        exactListing.accountId !== params.sellerAccountId ||
        exactListing.publicationScope === "channel-only" ||
        exactListing.status !== "active" ||
        !exactListing.productId ||
        !exactListing.catalogItemId ||
        !exactListing.priceAmount ||
        !exactListing.priceCurrencyCode ||
        !current.state.priceCurrencyCode ||
        exactListing.priceCurrencyCode !== current.state.priceCurrencyCode ||
        exactListing.productId !== current.state.productId ||
        exactListing.catalogItemId !== current.state.catalogItemId
      ) {
        throw new MarketplaceOfferAcceptanceReadinessError("listing_not_eligible", { listingId: params.listingId });
      }
      if (offer.managed_status) {
        throw new ManagedOfferConflictError(
          offer.managed_status === "refresh_required" ? "managed_offer_refresh_required" : "managed_offer_held",
        );
      }
      if (!exactListing.inventoryItemId || !offer.can_fulfill) {
        throw new MarketplaceOfferDomainError("Seller does not have enough active supply to accept this offer.");
      }
      const inventoryItemId = exactListing.inventoryItemId;
      const elsewhere = await isListedElsewhere(deps, params.sellerAccountId, inventoryItemId).catch(
        (cause: unknown) => {
          if (!(cause instanceof OutsideListingUnavailableError)) throw cause;
          throw new MarketplaceOfferAcceptanceReadinessError("offer_order_admission_unavailable", {}, { cause });
        },
      );
      if (elsewhere)
        throw new MarketplaceOfferAcceptanceReadinessError("listing_not_eligible", { listingId: params.listingId });
      const acceptedAt = new Date().toISOString();
      let evidenceRequirements;
      try {
        evidenceRequirements = await resolveListingEvidenceRequirements(deps, {
          accountId: params.sellerAccountId,
          catalogItemId: exactListing.catalogItemId,
          productId: exactListing.productId,
          selectedOptions: exactListing.selectedOptions,
          gradedItem: exactListing.gradedCard !== null,
          priceAmount: exactListing.priceAmount,
          evaluatedAt: acceptedAt,
          requireCatalogFacts: true,
        });
      } catch (error) {
        if (error instanceof ListingItemDetailsLoadingError)
          throw new MarketplaceOfferAcceptanceReadinessError("listing_item_details_loading", {
            listingId: params.listingId,
          });
        throw new Error("Listing evidence requirements are unavailable.");
      }
      const requiresSellerFacts = evidenceRequirements.requirements.sellerTrustRequirements.length > 0;
      const accountRisk = requiresSellerFacts
        ? await getMarketplaceAccountRisk(deps.db, params.sellerAccountId)
        : { review_count: 0, badges: [] as readonly string[] };
      const readiness = evaluateListingEvidenceReadiness({
        snapshot: evidenceRequirements,
        evidence: exactListing.evidence,
        seller: { reviewCount: accountRisk.review_count, badgeKeys: accountRisk.badges },
        now: acceptedAt,
      });
      if (!readiness.ready) {
        const code = readiness.unmetCodes.includes("seller-trust-requirement-unmet")
          ? "listing_seller_trust_incomplete"
          : "listing_evidence_incomplete";
        throw new MarketplaceOfferAcceptanceReadinessError(code, {
          listingId: params.listingId,
          unmetCodes: readiness.unmetCodes,
        });
      }
      const requirementEvents = decideMarketplaceListing(exactListing, {
        type: "RefreshListingEvidenceRequirements",
        evidenceRequirements,
      });
      const listingEvidenceSnapshot = buildListingEvidenceSnapshot({
        evidence: exactListing.evidence,
        policyHash: evidenceRequirements.policyHash,
        createdAt: acceptedAt,
      });
      if (listingEvidenceSnapshot.evidence.some((photo) => photo.capturedAt && !isPhotoCaptureTime(photo.capturedAt)))
        throw new MarketplaceOfferDomainError(
          "A photo on this listing has a capture time we can't read. Correct or clear it, then accept the offer.",
        );
      const quote = await quoteMarketplaceTerms(deps.commercialTermsResolver, {
        accountId: params.sellerAccountId,
        priceAmount: String(current.state.priceAmount),
      });
      const confirmedQuote = managedAcceptance
        ? {
            ...quote,
            fee_quote_fingerprint: `${quote.fee_quote_fingerprint}|${params.offerId}:${current.version}|${params.listingId}:${listing.version}`,
          }
        : quote;
      assertConfirmedFeeQuote(params.feeQuoteFingerprint, confirmedQuote);
      const acceptCommand = {
        type: "AcceptOffer",
        sellerAccountId: params.sellerAccountId,
        listingId: params.listingId,
        inventoryItemId,
        listingVersion: listing.version + requirementEvents.length,
        listingEvidencePolicyId: evidenceRequirements.policyId,
        listingEvidencePolicyVersion: evidenceRequirements.policyVersion,
        listingEvidencePolicyHash: evidenceRequirements.policyHash,
        listingEvidenceSnapshot,
        acceptedAt,
        marketplaceSalesFeePercentageBps: quote.marketplace_sales_fee_percentage_bps,
        marketplaceSalesFeeFixedAmount: quote.marketplace_sales_fee_fixed_amount,
        marketplaceSalesFeeCapAmount: quote.marketplace_sales_fee_cap_amount,
        marketplaceSalesFeeUnitAmount: quote.marketplace_sales_fee_unit_amount,
        sellerNetUnitAmount: quote.seller_net_unit_amount,
        shippingAllowancePercentageBps: quote.shipping_allowance_percentage_bps,
        termsScheduleId: quote.schedule_id,
        termsAgreementId: quote.agreement_id,
        termsResolvedAt: quote.resolved_at,
        feeQuoteFingerprint: confirmedQuote.fee_quote_fingerprint,
        acceptanceBatchId: params.acceptanceBatchId ?? null,
        acceptanceBatchSize: params.acceptanceBatchSize ?? null,
      } as const;
      const [acceptedEvent] = managedAcceptance
        ? decideManagedMarketplaceOffer(current.state, acceptCommand, managedAcceptance.policy.state)
        : decideMarketplaceOffer(current.state, acceptCommand);
      if (!acceptedEvent || acceptedEvent.type !== "marketplace.offer.accepted") {
        throw new Error("Offer acceptance did not produce a commitment fact.");
      }
      const listingCommitmentEvent: MarketplaceListingEvent = {
        type: "marketplace.listing.offer-commitment-recorded",
        data: {
          offerId: params.offerId,
          quantity: current.state.quantityRequested,
          evidenceSnapshotHash: listingEvidenceSnapshot.snapshotHash,
          committedAt: acceptedAt,
        },
      };
      const availabilityCheckEvent: SellerListingAvailabilityEvent = {
        type: "marketplace.seller-listing-availability.commitment-checked",
        data: { offerId: params.offerId, listingId: params.listingId, checkedAt: acceptedAt },
      };
      const appendToStreams = deps.eventStore.appendToStreams;
      if (!appendToStreams) {
        throw new Error("Offer acceptance requires atomic multi-stream append support.");
      }
      // A reciprocal acceptance locks the same two streams with the roles reversed.
      const availabilityAppends = [
        {
          streamId: availabilityStreamId,
          expectedVersion: sellerAvailability.version === 0 ? ("no_stream" as const) : sellerAvailability.version,
          events: [sellerAvailabilityCodec.encode(availabilityCheckEvent)],
          context,
        },
        {
          streamId: buyerAvailabilityStreamId,
          expectedVersion: buyerAvailability.version === 0 ? ("no_stream" as const) : buyerAvailability.version,
          events: [],
          context,
        },
      ].sort((a, b) => (a.streamId < b.streamId ? -1 : 1));

      if (deps.offerOrderAdmission?.kind !== "available") {
        throw new MarketplaceOfferAcceptanceReadinessError("offer_order_admission_unavailable");
      }
      const orderAdmission = deps.offerOrderAdmission.port;
      const admissionAttemptId = randomUUID();
      const { acceptanceBatchId } = params;
      const placeFor = (offer: MarketplaceOfferState, offerId: OfferId, listingId: string) => ({
        ...(acceptanceBatchId
          ? { sourceId: acceptanceBatchId, sourceType: "batch" as const }
          : { sourceId: offerId, sourceType: "offer" as const }),
        offerId,
        buyerAccountId: offer.buyerAccountId!,
        listingId,
        quantity: offer.quantityRequested,
        shippingDestinationSnapshot: offer.shippingDestinationSnapshot!,
      });
      // The rest of the batch only sizes the request. Each one is checked when its own turn comes.
      const namedOffers = acceptanceBatchId
        ? (params.acceptanceBatchOffers ?? [])
            .filter((offer) => offer.offerId !== params.offerId)
            .slice(0, Math.max(0, (params.acceptanceBatchSize ?? 1) - 1))
        : [];
      const batchOffers: (MarketplaceAcceptanceBatchOffer & { state: MarketplaceOfferState })[] = [];
      for (let start = 0; start < namedOffers.length; start += BATCH_OFFER_LOADS_AT_ONCE) {
        batchOffers.push(
          ...(await Promise.all(
            namedOffers.slice(start, start + BATCH_OFFER_LOADS_AT_ONCE).map(async (offer) => ({
              ...offer,
              state: (await repository.load(`marketplace.offer-${offer.offerId}`)).state,
            })),
          )),
        );
      }
      const admission = await orderAdmission
        .admit({
          attemptId: admissionAttemptId,
          sellerAccountId: params.sellerAccountId,
          offers: [
            placeFor(current.state, params.offerId, params.listingId),
            ...batchOffers
              .filter(({ state }) => state.status === "submitted")
              .map(({ state, offerId, listingId }) => placeFor(state, offerId, listingId)),
          ],
        })
        .catch(async (cause: unknown) => {
          // Nothing is accepted yet, but the place may have been stored before the answer was lost.
          await orderAdmission.cancel({ attemptId: admissionAttemptId }).catch(() => undefined);
          throw new MarketplaceOfferAcceptanceReadinessError("offer_order_admission_unavailable", {}, { cause });
        });
      if (admission.status === "refused") {
        // A concurrent request can have accepted this very Offer and taken the last place.
        const accepted = acceptedResult(await repository.load(offerStreamId), params);
        if (accepted) return accepted;
        if (admission.code === "listing_quantity_reached") {
          const { listingId, needed, left } = admission;
          throw new MarketplaceOfferAcceptanceReadinessError(admission.code, { listingId, needed, left });
        }
        const { limit, openOrders, needed, fits } = admission;
        throw new MarketplaceOfferAcceptanceReadinessError(admission.code, { limit, openOrders, needed, fits });
      }

      try {
        return await attempt.commit(
          [
            ...(managedAcceptance ? [managedAcceptance.append] : []),
            {
              streamId: offerStreamId,
              expectedVersion: current.version,
              events: [offerCodec.encode(acceptedEvent)],
              context,
            },
            {
              streamId: listingStreamId,
              expectedVersion: listing.version,
              events: [...requirementEvents, listingCommitmentEvent].map((event) => listingCodec.encode(event)),
              context,
            },
            ...availabilityAppends,
          ],
          {
            offerId: params.offerId,
            listingId: params.listingId,
            inventoryItemId,
            listingEvidenceSnapshot,
            version: current.version + 1,
          },
          { id: params.offerId, version: current.version + 1 },
          context,
        );
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict") {
          // Nothing committed, so the place is free again. After any other error it may have: Ordering then uses
          // the place or lets it expire.
          await orderAdmission.cancel({ attemptId: admissionAttemptId }).catch(() => undefined);
          const latest = await repository.load(offerStreamId);
          const accepted = acceptedResult(latest, params);
          if (accepted) return accepted;
          if (latest.state.status !== "submitted" && latest.state.status !== "accepted") {
            throw new MarketplaceOfferAcceptanceReadinessError("offer_not_open", { status: latest.state.status });
          }
          if (
            latest.state.status === "submitted" &&
            (await sellerAvailabilityRepository.load(buyerAvailabilityStreamId)).state.offers.status === "unavailable"
          ) {
            throw new MarketplaceOfferAcceptanceReadinessError("offer_not_open", { status: latest.state.status });
          }
          if (managedAcceptance) throw new ManagedOfferConflictError("managed_offer_conflict");
          throw new MarketplaceOfferAcceptanceReadinessError(
            latest.state.status === "accepted" ? "offer_already_accepted" : "listing_not_eligible",
            { listingId: params.listingId },
          );
        }
        throw error;
      }
    },
    listSubmittedOffers: (params) => listSubmittedOffers(deps.db, params),
    getSubmittedOffer: (offerId, buyerAccountId) => getSubmittedOffer(deps.db, offerId, buyerAccountId),
    getPublicOffer: (offerId) => getPublicOffer(deps.db, offerId),
    listOfferMatches: (params) => listOfferMatches(deps.db, params),
    getOfferMatch: (offerId, sellerAccountId) => getOfferMatch(deps.db, offerId, sellerAccountId),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "marketplace-offer-projection",
        handlers: buildMarketplaceOfferProjectionHandlers(deps.db),
      }),
    ],
  };
}

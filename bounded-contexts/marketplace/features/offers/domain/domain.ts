import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import { normalizeAddressSnapshot, type AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import type { AccountId, CatalogItemId, OfferId } from "@chase-sets/primitives/typed-ids";
import type { JsonObject } from "@chase-sets/primitives/json";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import type { ListingEvidenceSnapshot } from "../../listings/domain/evidence-snapshot";
import { MarketplaceOfferDomainError } from "./offer-error";
import { assertBuyerOfferPolicyAdmission, type BuyerOfferPolicyState } from "../../offer-policy/domain/domain";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new MarketplaceOfferDomainError(message);
  }
}

function ensurePositiveInteger(value: number, message: string): number {
  assert(Number.isInteger(value) && value > 0, message);
  return value;
}

/** The most units one Offer can ask for: what the read models can store. */
const MAX_OFFER_QUANTITY = 2_147_483_647;

function ensureOfferQuantity(value: number): number {
  ensurePositiveInteger(value, "Offer quantity requested must be a positive whole number.");
  assert(value <= MAX_OFFER_QUANTITY, `Offer quantity requested must be at most ${MAX_OFFER_QUANTITY}.`);
  return value;
}

function normalizeRequiredText(value: string, message: string): string {
  const normalized = value.trim();
  assert(normalized.length > 0, message);
  return normalized;
}

/** The longest text an Offer's history can be read back with. */
export const MAX_OFFER_TEXT_LENGTH = 1024;

function ensureReadableText(value: string, field: string): string {
  assert(value.length <= MAX_OFFER_TEXT_LENGTH, `${field} must be ${MAX_OFFER_TEXT_LENGTH} characters or fewer.`);
  return value;
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

function normalizeMoneyAmount(value: string): string {
  const normalized = value.trim();
  const cents = tryMoneyToCents(normalized);
  assert(cents !== null, "Offer price amount must be a valid decimal within the supported money range.");
  assert(cents > 0n, "Offer price amount must be greater than zero.");
  return centsToMoneyAmount(cents);
}

export function normalizeOfferPriceCurrencyCode(value: string): string {
  assert(typeof value === "string", "Offer price currency code must be a three-letter ISO-4217 code.");
  const normalized = value.trim().toUpperCase();
  assert(/^[A-Z]{3}$/.test(normalized), "Offer price currency code must be a three-letter ISO-4217 code.");
  return normalized;
}

function normalizeNonNegativeMoneyAmount(value: string, fieldName: string): string {
  const normalized = value.trim();
  const cents = tryMoneyToCents(normalized);
  assert(cents !== null, `${fieldName} must be a valid non-negative decimal within the supported money range.`);
  return centsToMoneyAmount(cents);
}

function normalizePercentageBps(value: number, fieldName: string): number {
  assert(Number.isInteger(value), `${fieldName} must be a whole number of basis points.`);
  assert(value >= 0, `${fieldName} must be zero or greater.`);
  return value;
}

function normalizeVersionSelection(value: readonly { dimensionId: string; optionId: string }[]) {
  const normalized = value
    .map((selection) => ({
      dimensionId: normalizeRequiredText(selection.dimensionId, "Offer selected options must include a dimension."),
      optionId: normalizeRequiredText(selection.optionId, "Offer selected options must include an option."),
    }))
    .sort(
      (left, right) => left.dimensionId.localeCompare(right.dimensionId) || left.optionId.localeCompare(right.optionId),
    );

  const seen = new Set<string>();

  for (const selection of normalized) {
    assert(!seen.has(selection.dimensionId), "Offer selected options cannot include duplicate dimensions.");
    seen.add(selection.dimensionId);
  }

  return normalized;
}

function normalizeShippingDestination(value: Parameters<typeof normalizeAddressSnapshot>[0]) {
  let address: AddressSnapshot;
  try {
    address = normalizeAddressSnapshot(value, "Shipping destination");
  } catch (error) {
    throw new MarketplaceOfferDomainError((error as Error).message, { cause: error });
  }
  for (const line of Object.values(address))
    if (typeof line === "string") ensureReadableText(line, "Each line of the shipping address");
  return address;
}

export type OfferStatus = "draft" | "submitted" | "paused" | "withdrawn" | "accepted";

export type OfferLifecycleAction = "pause" | "resume" | "withdraw";

const offerLifecycleTargets = {
  pause: { from: ["submitted"], to: "paused" },
  resume: { from: ["paused"], to: "submitted" },
  withdraw: { from: ["submitted", "paused"], to: "withdrawn" },
} as const satisfies Record<OfferLifecycleAction, { from: readonly OfferStatus[]; to: OfferStatus }>;

/**
 * One rule for the buyer lifecycle table: a command already at its target is
 * unchanged, a listed source status changes, and anything else (withdrawn,
 * accepted, draft) is rejected.
 */
export function offerLifecycleTransition(
  status: OfferStatus,
  action: OfferLifecycleAction,
): "changed" | "unchanged" | "rejected" {
  const target = offerLifecycleTargets[action];
  if (status === target.to) return "unchanged";
  return (target.from as readonly OfferStatus[]).includes(status) ? "changed" : "rejected";
}

export type MarketplaceOfferState = Readonly<{
  offerId: OfferId | null;
  buyerAccountId: AccountId | null;
  buyerOfferPolicyId: string | null;
  catalogItemId: CatalogItemId | null;
  productId: ProductKey | null;
  itemTitle: string | null;
  itemSubtitle: string | null;
  selectedOptions: readonly { dimensionId: string; optionId: string }[];
  productSummary: string | null;
  shippingDestinationSnapshot: AddressSnapshot | null;
  priceAmount: string | null;
  priceCurrencyCode: string | null;
  quantityRequested: number;
  status: OfferStatus;
  acceptedSellerAccountId: AccountId | null;
  acceptedListingId: string | null;
  acceptedInventoryItemId: string | null;
  acceptedListingVersion: number | null;
  listingEvidencePolicyId: string | null;
  listingEvidencePolicyVersion: number | null;
  listingEvidencePolicyHash: string | null;
  listingEvidenceSnapshot: ListingEvidenceSnapshot | null;
  acceptedAt: string | null;
  marketplaceSalesFeePercentageBps: number | null;
  marketplaceSalesFeeFixedAmount: string | null;
  marketplaceSalesFeeCapAmount: string | null;
  marketplaceSalesFeeUnitAmount: string | null;
  sellerNetUnitAmount: string | null;
  shippingAllowancePercentageBps: number | null;
  termsScheduleId: string | null;
  termsAgreementId: string | null;
  termsResolvedAt: string | null;
  feeQuoteFingerprint: string | null;
  acceptanceBatchId: string | null;
  acceptanceBatchSize: number | null;
}>;

export const initialMarketplaceOfferState: MarketplaceOfferState = {
  offerId: null,
  buyerAccountId: null,
  buyerOfferPolicyId: null,
  catalogItemId: null,
  productId: null,
  itemTitle: null,
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  shippingDestinationSnapshot: null,
  priceAmount: null,
  priceCurrencyCode: null,
  quantityRequested: 0,
  status: "draft",
  acceptedSellerAccountId: null,
  acceptedListingId: null,
  acceptedInventoryItemId: null,
  acceptedListingVersion: null,
  listingEvidencePolicyId: null,
  listingEvidencePolicyVersion: null,
  listingEvidencePolicyHash: null,
  listingEvidenceSnapshot: null,
  acceptedAt: null,
  marketplaceSalesFeePercentageBps: null,
  marketplaceSalesFeeFixedAmount: null,
  marketplaceSalesFeeCapAmount: null,
  marketplaceSalesFeeUnitAmount: null,
  sellerNetUnitAmount: null,
  shippingAllowancePercentageBps: null,
  termsScheduleId: null,
  termsAgreementId: null,
  termsResolvedAt: null,
  feeQuoteFingerprint: null,
  acceptanceBatchId: null,
  acceptanceBatchSize: null,
};

export type SubmitOfferCommand = Readonly<{
  type: "SubmitOffer";
  offerId: OfferId;
  buyerAccountId: AccountId;
  sellerAccountId?: AccountId | null;
  catalogItemId: CatalogItemId;
  productId: ProductKey;
  itemTitle: string;
  itemSubtitle: string | null;
  selectedOptions: readonly { dimensionId: string; optionId: string }[];
  productSummary: string | null;
  shippingDestinationSnapshot: AddressSnapshot;
  priceAmount: string;
  priceCurrencyCode: string;
  quantityRequested: number;
}>;

export type UpdateOfferPriceCommand = Readonly<{
  type: "UpdateOfferPrice";
  buyerAccountId: AccountId;
  priceAmount: string;
  priceCurrencyCode: string;
}>;

export type AcceptOfferCommand = Readonly<{
  type: "AcceptOffer";
  sellerAccountId: AccountId;
  listingId: string;
  inventoryItemId: string;
  listingVersion: number;
  listingEvidencePolicyId: string | null;
  listingEvidencePolicyVersion: number | null;
  listingEvidencePolicyHash: string;
  listingEvidenceSnapshot: ListingEvidenceSnapshot;
  acceptedAt: string;
  marketplaceSalesFeePercentageBps: number;
  marketplaceSalesFeeFixedAmount: string;
  marketplaceSalesFeeCapAmount: string | null;
  marketplaceSalesFeeUnitAmount: string;
  sellerNetUnitAmount: string;
  shippingAllowancePercentageBps?: number;
  termsScheduleId: string | null;
  termsAgreementId: string | null;
  termsResolvedAt: string;
  feeQuoteFingerprint: string;
  acceptanceBatchId?: string | null;
  acceptanceBatchSize?: number | null;
}>;

type OfferLifecycleCommand<Type extends string> = Readonly<{
  type: Type;
  buyerAccountId: AccountId;
  at: string;
}>;

export type PauseOfferCommand = OfferLifecycleCommand<"PauseOffer">;
export type ResumeOfferCommand = OfferLifecycleCommand<"ResumeOffer">;
export type WithdrawOfferCommand = OfferLifecycleCommand<"WithdrawOffer">;

export type BindOfferToBuyerPolicyCommand = Readonly<{
  type: "BindOfferToBuyerPolicy";
  buyerAccountId: AccountId;
  policyId: string;
}>;
export type MarketplaceOfferCommand =
  | SubmitOfferCommand
  | UpdateOfferPriceCommand
  | AcceptOfferCommand
  | BindOfferToBuyerPolicyCommand
  | PauseOfferCommand
  | ResumeOfferCommand
  | WithdrawOfferCommand;

export type OfferSubmittedEvent = DomainEvent<
  "marketplace.offer.submitted",
  Readonly<{
    offerId: OfferId;
    buyerAccountId: AccountId;
    catalogItemId: CatalogItemId;
    productId: ProductKey;
    itemTitle: string;
    itemSubtitle: string | null;
    selectedOptions: { dimensionId: string; optionId: string }[];
    productSummary: string | null;
    shippingDestinationSnapshot: AddressSnapshot;
    priceAmount: string;
    /** Missing only when decoding historical amount-only Offer events. */
    priceCurrencyCode?: string | null;
    quantityRequested: number;
  }>
>;

export type OfferPriceUpdatedEvent = DomainEvent<
  "marketplace.offer.price-updated",
  Readonly<{
    offerId: OfferId;
    buyerAccountId: AccountId;
    priceAmount: string;
    priceCurrencyCode: string;
  }>
>;

export type OfferAcceptedEvent = DomainEvent<
  "marketplace.offer.accepted",
  Readonly<{
    offerId: OfferId;
    buyerAccountId: AccountId;
    sellerAccountId: AccountId;
    listingId: string;
    inventoryItemId: string;
    listingVersion: number;
    catalogItemId: CatalogItemId;
    productId: ProductKey;
    itemTitle: string;
    itemSubtitle: string | null;
    selectedOptions: { dimensionId: string; optionId: string }[];
    productSummary: string | null;
    shippingDestinationSnapshot: AddressSnapshot;
    priceAmount: string;
    /** Missing only when decoding historical amount-only Offer events. */
    priceCurrencyCode?: string | null;
    quantityRequested: number;
    acceptedAt: string;
    marketplaceSalesFeePercentageBps?: number;
    marketplaceSalesFeeFixedAmount?: string;
    marketplaceSalesFeeCapAmount?: string | null;
    marketplaceSalesFeeUnitAmount: string;
    sellerNetUnitAmount: string;
    shippingAllowancePercentageBps: number;
    termsScheduleId: string | null;
    termsAgreementId: string | null;
    termsResolvedAt: string;
    feeQuoteFingerprint: string;
    listingEvidencePolicyId: string | null;
    listingEvidencePolicyVersion: number | null;
    listingEvidencePolicyHash: string;
    listingEvidenceSnapshot: ListingEvidenceSnapshot;
    acceptanceBatchId: string | null;
    acceptanceBatchSize: number | null;
    csatOutcomeFact?: JsonObject;
  }>
>;

export type OfferBuyerPolicyBoundEvent = DomainEvent<
  "marketplace.offer.buyer-policy-bound",
  Readonly<{ offerId: OfferId; buyerAccountId: AccountId; policyId: string }>
>;
type OfferLifecycleEventData = Readonly<{ offerId: OfferId; buyerAccountId: AccountId; at: string }>;
export type OfferPausedEvent = DomainEvent<"marketplace.offer.paused", OfferLifecycleEventData>;
export type OfferResumedEvent = DomainEvent<"marketplace.offer.resumed", OfferLifecycleEventData>;
export type OfferWithdrawnEvent = DomainEvent<"marketplace.offer.withdrawn", OfferLifecycleEventData>;

const offerLifecycleCommands = {
  PauseOffer: { action: "pause", eventType: "marketplace.offer.paused" },
  ResumeOffer: { action: "resume", eventType: "marketplace.offer.resumed" },
  WithdrawOffer: { action: "withdraw", eventType: "marketplace.offer.withdrawn" },
} as const;

export type MarketplaceOfferEvent =
  | OfferSubmittedEvent
  | OfferPriceUpdatedEvent
  | OfferAcceptedEvent
  | OfferBuyerPolicyBoundEvent
  | OfferPausedEvent
  | OfferResumedEvent
  | OfferWithdrawnEvent
  | DomainEvent<
      "marketplace.offer.managed-evaluated",
      Readonly<{
        offerId: string;
        policyId: string;
        policyVersion: number;
        operationId: string;
        status: "applied" | "held";
        reason: string;
        evidence: JsonObject;
      }>
    >;

export const decideMarketplaceOffer: AggregateDecider<
  MarketplaceOfferState,
  MarketplaceOfferCommand,
  MarketplaceOfferEvent
> = (state, command) => decideOffer(state, command, false);

export function decideManagedMarketplaceOffer(
  state: MarketplaceOfferState,
  command: UpdateOfferPriceCommand | AcceptOfferCommand,
  policy: BuyerOfferPolicyState,
): readonly MarketplaceOfferEvent[] {
  assertBuyerOfferPolicyAdmission(
    policy,
    command.type === "UpdateOfferPrice"
      ? {
          ...state,
          priceAmount: normalizeMoneyAmount(command.priceAmount),
          priceCurrencyCode: normalizeOfferPriceCurrencyCode(command.priceCurrencyCode),
        }
      : state,
  );
  return decideOffer(state, command, true);
}

function decideOffer(
  state: MarketplaceOfferState,
  command: MarketplaceOfferCommand,
  managed: boolean,
): readonly MarketplaceOfferEvent[] {
  switch (command.type) {
    case "BindOfferToBuyerPolicy":
      assert(state.offerId !== null && state.status === "submitted", "Only submitted Offers can join a policy.");
      assert(state.buyerAccountId === command.buyerAccountId, "Only the buyer can authorize policy membership.");
      assert(
        !state.buyerOfferPolicyId || state.buyerOfferPolicyId === command.policyId,
        "Offer policy membership is permanent.",
      );
      if (state.buyerOfferPolicyId === command.policyId) return [];
      return [
        {
          type: "marketplace.offer.buyer-policy-bound",
          data: {
            offerId: state.offerId,
            buyerAccountId: command.buyerAccountId,
            policyId: normalizeRequiredText(command.policyId, "Buyer Offer Policy identity is required."),
          },
        },
      ];
    case "SubmitOffer":
      assert(state.offerId === null, "Offer has already been submitted.");
      if (command.sellerAccountId) {
        assert(command.buyerAccountId !== command.sellerAccountId, "Accounts cannot offer on their own listings.");
      }

      return [
        {
          type: "marketplace.offer.submitted",
          data: {
            offerId: command.offerId,
            buyerAccountId: command.buyerAccountId,
            catalogItemId: normalizeRequiredText(
              command.catalogItemId,
              "Offer must reference a catalog item.",
            ) as CatalogItemId,
            productId: command.productId,
            itemTitle: ensureReadableText(
              normalizeRequiredText(command.itemTitle, "Offer must include an item title snapshot."),
              "The item's title",
            ),
            itemSubtitle: normalizeOptionalText(command.itemSubtitle),
            selectedOptions: normalizeVersionSelection(command.selectedOptions),
            productSummary: normalizeOptionalText(command.productSummary),
            shippingDestinationSnapshot: normalizeShippingDestination(command.shippingDestinationSnapshot),
            priceAmount: normalizeMoneyAmount(command.priceAmount),
            priceCurrencyCode: normalizeOfferPriceCurrencyCode(command.priceCurrencyCode),
            quantityRequested: ensureOfferQuantity(command.quantityRequested),
          },
        },
      ];
    case "UpdateOfferPrice": {
      assert(!state.buyerOfferPolicyId || managed, "Managed Offer price changes require fresh policy authority.");
      assert(state.offerId !== null, "Offer must be submitted first.");
      assert(state.status === "submitted" || state.status === "paused", "Only open or paused Offers can change price.");
      assert(state.buyerAccountId === command.buyerAccountId, "Only the Offer's buyer can change its price.");
      const priceAmount = normalizeMoneyAmount(command.priceAmount);
      const priceCurrencyCode = normalizeOfferPriceCurrencyCode(command.priceCurrencyCode);
      if (state.priceAmount === priceAmount && state.priceCurrencyCode === priceCurrencyCode) {
        return [];
      }
      return [
        {
          type: "marketplace.offer.price-updated",
          data: {
            offerId: state.offerId,
            buyerAccountId: state.buyerAccountId,
            priceAmount,
            priceCurrencyCode,
          },
        },
      ];
    }
    case "AcceptOffer":
      assert(!state.buyerOfferPolicyId || managed, "Managed Offer acceptance enforcement is unavailable.");
      assert(state.offerId !== null, "Offer must be submitted first.");
      assert(state.status === "submitted", "Only submitted offers can be accepted.");
      assert(state.buyerAccountId !== command.sellerAccountId, "Accounts cannot accept their own offers.");
      assert(
        state.priceAmount !== null && state.priceCurrencyCode !== null,
        "Offer price is incomplete. The buyer must supply an amount and currency before acceptance.",
      );

      return [
        {
          type: "marketplace.offer.accepted",
          data: {
            offerId: state.offerId,
            buyerAccountId: state.buyerAccountId!,
            sellerAccountId: command.sellerAccountId,
            listingId: normalizeRequiredText(command.listingId, "Offer acceptance must reference a listing."),
            inventoryItemId: normalizeRequiredText(
              command.inventoryItemId,
              "Offer acceptance must reference inventory.",
            ),
            listingVersion: ensurePositiveInteger(
              command.listingVersion,
              "Offer acceptance must record a positive listing version.",
            ),
            catalogItemId: state.catalogItemId!,
            productId: state.productId!,
            itemTitle: state.itemTitle!,
            itemSubtitle: state.itemSubtitle,
            selectedOptions: [...state.selectedOptions],
            productSummary: state.productSummary,
            shippingDestinationSnapshot: state.shippingDestinationSnapshot!,
            priceAmount: state.priceAmount!,
            priceCurrencyCode: state.priceCurrencyCode,
            quantityRequested: state.quantityRequested,
            acceptedAt: normalizeRequiredText(command.acceptedAt, "Offer acceptance must record a timestamp."),
            marketplaceSalesFeePercentageBps: normalizePercentageBps(
              command.marketplaceSalesFeePercentageBps,
              "Marketplace sales fee percentage",
            ),
            marketplaceSalesFeeFixedAmount: normalizeNonNegativeMoneyAmount(
              command.marketplaceSalesFeeFixedAmount,
              "Marketplace sales fee fixed amount",
            ),
            marketplaceSalesFeeCapAmount:
              command.marketplaceSalesFeeCapAmount === null
                ? null
                : normalizeNonNegativeMoneyAmount(
                    command.marketplaceSalesFeeCapAmount,
                    "Marketplace sales fee cap amount",
                  ),
            marketplaceSalesFeeUnitAmount: normalizeNonNegativeMoneyAmount(
              command.marketplaceSalesFeeUnitAmount,
              "Marketplace sales fee unit amount",
            ),
            sellerNetUnitAmount: normalizeNonNegativeMoneyAmount(command.sellerNetUnitAmount, "Seller net unit amount"),
            shippingAllowancePercentageBps: normalizePercentageBps(
              command.shippingAllowancePercentageBps ?? 500,
              "Shipping allowance percentage",
            ),
            termsScheduleId: normalizeOptionalText(command.termsScheduleId),
            termsAgreementId: normalizeOptionalText(command.termsAgreementId),
            termsResolvedAt: normalizeRequiredText(
              command.termsResolvedAt,
              "Offer acceptance terms must record a timestamp.",
            ),
            feeQuoteFingerprint: normalizeRequiredText(
              command.feeQuoteFingerprint,
              "Offer acceptance must record a fee quote fingerprint.",
            ),
            listingEvidencePolicyId: normalizeOptionalText(command.listingEvidencePolicyId),
            listingEvidencePolicyVersion: command.listingEvidencePolicyVersion,
            listingEvidencePolicyHash: normalizeRequiredText(
              command.listingEvidencePolicyHash,
              "Offer acceptance must record the Listing Evidence Policy hash.",
            ),
            listingEvidenceSnapshot: command.listingEvidenceSnapshot,
            acceptanceBatchId: normalizeOptionalText(command.acceptanceBatchId),
            acceptanceBatchSize:
              command.acceptanceBatchId == null
                ? null
                : ensurePositiveInteger(
                    command.acceptanceBatchSize ?? 1,
                    "Offer acceptance batch size must be a positive whole number.",
                  ),
          },
        },
      ];
    case "PauseOffer":
    case "ResumeOffer":
    case "WithdrawOffer": {
      assert(state.offerId !== null, "Offer must be submitted first.");
      assert(state.buyerAccountId === command.buyerAccountId, "Only the Offer's buyer can change its lifecycle.");
      const { action, eventType } = offerLifecycleCommands[command.type];
      const transition = offerLifecycleTransition(state.status, action);
      assert(transition !== "rejected", `A ${state.status} Offer cannot change its lifecycle.`);
      if (transition === "unchanged") return [];
      return [
        {
          type: eventType,
          data: {
            offerId: state.offerId,
            buyerAccountId: command.buyerAccountId,
            at: normalizeRequiredText(command.at, "Offer lifecycle changes must record a timestamp."),
          },
        },
      ];
    }
    default:
      throw new Error(`Unhandled marketplace offer command: ${(command as { type: string }).type}`);
  }
}

export const evolveMarketplaceOffer: AggregateEvolver<MarketplaceOfferState, MarketplaceOfferEvent> = (
  state,
  event,
) => {
  if (event.type === "marketplace.offer.managed-evaluated") return state;
  if (event.type === "marketplace.offer.submitted") {
    return {
      offerId: event.data.offerId,
      buyerAccountId: event.data.buyerAccountId,
      buyerOfferPolicyId: null,
      catalogItemId: event.data.catalogItemId,
      productId: event.data.productId,
      itemTitle: event.data.itemTitle,
      itemSubtitle: event.data.itemSubtitle,
      selectedOptions: event.data.selectedOptions,
      productSummary: event.data.productSummary,
      shippingDestinationSnapshot: event.data.shippingDestinationSnapshot,
      priceAmount: event.data.priceAmount,
      priceCurrencyCode: event.data.priceCurrencyCode ?? null,
      quantityRequested: event.data.quantityRequested,
      status: "submitted",
      acceptedSellerAccountId: null,
      acceptedListingId: null,
      acceptedInventoryItemId: null,
      acceptedListingVersion: null,
      listingEvidencePolicyId: null,
      listingEvidencePolicyVersion: null,
      listingEvidencePolicyHash: null,
      listingEvidenceSnapshot: null,
      acceptedAt: null,
      marketplaceSalesFeePercentageBps: null,
      marketplaceSalesFeeFixedAmount: null,
      marketplaceSalesFeeCapAmount: null,
      marketplaceSalesFeeUnitAmount: null,
      sellerNetUnitAmount: null,
      shippingAllowancePercentageBps: null,
      termsScheduleId: null,
      termsAgreementId: null,
      termsResolvedAt: null,
      feeQuoteFingerprint: null,
      acceptanceBatchId: null,
      acceptanceBatchSize: null,
    };
  }

  if (event.type === "marketplace.offer.buyer-policy-bound") {
    return { ...state, buyerOfferPolicyId: event.data.policyId };
  }

  if (event.type === "marketplace.offer.price-updated") {
    return {
      ...state,
      priceAmount: event.data.priceAmount,
      priceCurrencyCode: event.data.priceCurrencyCode,
    };
  }

  if (event.type === "marketplace.offer.paused") return { ...state, status: "paused" };
  if (event.type === "marketplace.offer.resumed") return { ...state, status: "submitted" };
  if (event.type === "marketplace.offer.withdrawn") return { ...state, status: "withdrawn" };

  if (event.type === "marketplace.offer.accepted") {
    return {
      ...state,
      status: "accepted",
      acceptedSellerAccountId: event.data.sellerAccountId,
      acceptedListingId: event.data.listingId,
      acceptedInventoryItemId: event.data.inventoryItemId,
      acceptedListingVersion: event.data.listingVersion,
      listingEvidencePolicyId: event.data.listingEvidencePolicyId,
      listingEvidencePolicyVersion: event.data.listingEvidencePolicyVersion,
      listingEvidencePolicyHash: event.data.listingEvidencePolicyHash,
      listingEvidenceSnapshot: event.data.listingEvidenceSnapshot,
      acceptedAt: event.data.acceptedAt,
      marketplaceSalesFeePercentageBps: event.data.marketplaceSalesFeePercentageBps ?? null,
      marketplaceSalesFeeFixedAmount: event.data.marketplaceSalesFeeFixedAmount ?? null,
      marketplaceSalesFeeCapAmount: event.data.marketplaceSalesFeeCapAmount ?? null,
      marketplaceSalesFeeUnitAmount: event.data.marketplaceSalesFeeUnitAmount,
      sellerNetUnitAmount: event.data.sellerNetUnitAmount,
      shippingAllowancePercentageBps: event.data.shippingAllowancePercentageBps,
      termsScheduleId: event.data.termsScheduleId,
      termsAgreementId: event.data.termsAgreementId,
      termsResolvedAt: event.data.termsResolvedAt,
      feeQuoteFingerprint: event.data.feeQuoteFingerprint,
      acceptanceBatchId: event.data.acceptanceBatchId,
      acceptanceBatchSize: event.data.acceptanceBatchSize,
    };
  }

  throw new Error(`Unhandled marketplace offer event: ${JSON.stringify(event)}`);
};

import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import type { AccountId, OfferId } from "@chase-sets/primitives/typed-ids";
import { centsToMoneyAmount, moneyToCents, tryMoneyToCents } from "@chase-sets/primitives/money";
import { normalizeOfferPriceCurrencyCode } from "./domain";
import { MarketplaceOfferDomainError } from "./offer-error";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new MarketplaceOfferDomainError(message);
  }
}

function normalizeRequiredText(value: string, message: string) {
  const normalized = value.trim();
  assert(normalized.length > 0, message);
  return normalized;
}

function normalizeMoneyAmount(value: string): string {
  const normalized = value.trim();
  const cents = tryMoneyToCents(normalized);
  assert(cents !== null, "Offer price amount must be a valid decimal within the supported money range.");
  return centsToMoneyAmount(cents);
}

export type MarketplaceOfferSellerControlState = Readonly<{
  sellerAccountId: AccountId | null;
  buyerAccountId: AccountId | null;
  listingId: string | null;
  productId: string | null;
  mutedAt: string | null;
  declinedOfferIds: readonly OfferId[];
  declinedOfferCount: number;
  lowballDeclineCount: number;
  lastLowballDeclinedAmount: string | null;
  lastLowballDeclinedCurrencyCode: string | null;
  lowballCooldownUntil: string | null;
}>;

export const initialMarketplaceOfferSellerControlState: MarketplaceOfferSellerControlState = {
  sellerAccountId: null,
  buyerAccountId: null,
  listingId: null,
  productId: null,
  mutedAt: null,
  declinedOfferIds: [],
  declinedOfferCount: 0,
  lowballDeclineCount: 0,
  lastLowballDeclinedAmount: null,
  lastLowballDeclinedCurrencyCode: null,
  lowballCooldownUntil: null,
};

export type DeclineOfferMatchCommand = Readonly<{
  type: "DeclineOfferMatch";
  sellerAccountId: AccountId;
  buyerAccountId: AccountId;
  listingId: string;
  productId: string;
  offerId: OfferId;
  offerPriceAmount: string;
  offerPriceCurrencyCode: string;
  listingPriceAmount: string;
  listingPriceCurrencyCode: string;
  declinedAt: string;
}>;

export type MarketplaceOfferSellerControlCommand = DeclineOfferMatchCommand;

export type OfferMatchDeclinedEvent = DomainEvent<
  "marketplace.offer.match-declined",
  Readonly<{
    sellerAccountId: AccountId;
    buyerAccountId: AccountId;
    listingId: string;
    productId: string;
    offerId: OfferId;
    offerPriceAmount: string;
    offerPriceCurrencyCode: string;
    listingPriceAmount: string;
    listingPriceCurrencyCode: string;
    declinedAt: string;
    lowballDeclineCount: number;
    lowballCooldownUntil: string | null;
  }>
>;

export type OfferBuyerMutedEvent = DomainEvent<
  "marketplace.offer.buyer-muted",
  Readonly<{
    sellerAccountId: AccountId;
    buyerAccountId: AccountId;
    listingId: string;
    productId: string;
    offerId: OfferId | null;
    mutedAt: string;
  }>
>;

export type OfferBuyerUnmutedEvent = DomainEvent<
  "marketplace.offer.buyer-unmuted",
  Readonly<{
    sellerAccountId: AccountId;
    buyerAccountId: AccountId;
    listingId: string;
    productId: string;
    unmutedAt: string;
  }>
>;

export type MarketplaceOfferSellerControlEvent =
  | OfferMatchDeclinedEvent
  | OfferBuyerMutedEvent
  | OfferBuyerUnmutedEvent;

export const decideMarketplaceOfferSellerControl: AggregateDecider<
  MarketplaceOfferSellerControlState,
  MarketplaceOfferSellerControlCommand,
  MarketplaceOfferSellerControlEvent
> = (state, command) => {
  switch (command.type) {
    case "DeclineOfferMatch": {
      assert(!state.declinedOfferIds.includes(command.offerId), "Offer match has already been declined.");
      const offerPriceAmount = normalizeMoneyAmount(command.offerPriceAmount);
      const listingPriceAmount = normalizeMoneyAmount(command.listingPriceAmount);
      const offerPriceCurrencyCode = normalizeOfferPriceCurrencyCode(command.offerPriceCurrencyCode);
      const listingPriceCurrencyCode = normalizeOfferPriceCurrencyCode(command.listingPriceCurrencyCode);
      assert(
        offerPriceCurrencyCode === listingPriceCurrencyCode,
        "Offer and Listing prices must use the same currency before an Offer Match is declined.",
      );
      const isLowball = moneyToCents(offerPriceAmount) < moneyToCents(listingPriceAmount);
      const nextLowballDeclineCount = isLowball ? state.lowballDeclineCount + 1 : state.lowballDeclineCount;
      return [
        {
          type: "marketplace.offer.match-declined",
          data: {
            sellerAccountId: command.sellerAccountId,
            buyerAccountId: command.buyerAccountId,
            listingId: normalizeRequiredText(command.listingId, "Offer decline must reference a listing."),
            productId: normalizeRequiredText(command.productId, "Offer decline must reference a product."),
            offerId: command.offerId,
            offerPriceAmount,
            offerPriceCurrencyCode,
            listingPriceAmount,
            listingPriceCurrencyCode,
            declinedAt: normalizeRequiredText(command.declinedAt, "Offer decline must record a timestamp."),
            lowballDeclineCount: nextLowballDeclineCount,
            lowballCooldownUntil: null,
          },
        },
      ];
    }
    default:
      throw new Error(`Unhandled marketplace offer seller control command: ${(command as { type: string }).type}`);
  }
};

export const evolveMarketplaceOfferSellerControl: AggregateEvolver<
  MarketplaceOfferSellerControlState,
  MarketplaceOfferSellerControlEvent
> = (state, event) => {
  if (event.type === "marketplace.offer.match-declined") {
    return {
      ...state,
      sellerAccountId: event.data.sellerAccountId,
      buyerAccountId: event.data.buyerAccountId,
      listingId: event.data.listingId,
      productId: event.data.productId,
      declinedOfferIds: [...state.declinedOfferIds, event.data.offerId],
      declinedOfferCount: state.declinedOfferCount + 1,
      lowballDeclineCount: event.data.lowballDeclineCount,
      lastLowballDeclinedAmount: event.data.lowballCooldownUntil
        ? event.data.offerPriceAmount
        : state.lastLowballDeclinedAmount,
      lastLowballDeclinedCurrencyCode: event.data.lowballCooldownUntil
        ? event.data.offerPriceCurrencyCode
        : state.lastLowballDeclinedCurrencyCode,
      lowballCooldownUntil: event.data.lowballCooldownUntil ?? state.lowballCooldownUntil,
    };
  }

  if (event.type === "marketplace.offer.buyer-muted") {
    return {
      ...state,
      sellerAccountId: event.data.sellerAccountId,
      buyerAccountId: event.data.buyerAccountId,
      listingId: event.data.listingId,
      productId: event.data.productId,
      mutedAt: event.data.mutedAt,
    };
  }

  if (event.type === "marketplace.offer.buyer-unmuted") {
    return {
      ...state,
      sellerAccountId: event.data.sellerAccountId,
      buyerAccountId: event.data.buyerAccountId,
      listingId: event.data.listingId,
      productId: event.data.productId,
      mutedAt: null,
    };
  }

  throw new Error(`Unhandled marketplace offer seller control event: ${(event as { type: string }).type}`);
};

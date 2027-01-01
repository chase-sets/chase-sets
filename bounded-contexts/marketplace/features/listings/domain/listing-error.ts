import { t } from "@chase-sets/localization";

export type MarketplaceListingDomainErrorCode =
  | "listing-not-found"
  | "inventory-item-not-found"
  | "shipping-measure-missing"
  | "certification-number-required"
  | "certification-number-invalid"
  | "already-listed"
  | "out-of-stock"
  | "quantity-exceeds-stock"
  | "quantity-sold"
  | "listed-elsewhere"
  | "command-rejected";

/** The place an Inventory item is kept has no complete address to ship from. */
export class ListingShipFromAddressError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ListingShipFromAddressError";
  }
}

/** A stored photo rule cannot be judged before the item's Catalog facts arrive. Nothing was stored; the same request can be sent again. */
export class ListingItemDetailsLoadingError extends Error {
  public constructor() {
    super(t("marketplace.features.listings.api.route.error.itemDetailsLoading"));
    this.name = "ListingItemDetailsLoadingError";
  }
}

export class MarketplaceListingDomainError extends Error {
  public constructor(
    public readonly code: MarketplaceListingDomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MarketplaceListingDomainError";
  }
}

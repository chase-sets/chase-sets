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
  | "command-rejected";

/** The place an Inventory item is kept has no complete address to ship from. */
export class ListingShipFromAddressError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ListingShipFromAddressError";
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

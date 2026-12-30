/** A reason an Offer request cannot go ahead, in words its sender may read. Any other error is a fault on our side. */
export class MarketplaceOfferDomainError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MarketplaceOfferDomainError";
  }
}

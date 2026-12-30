/** A reason an Offer request cannot go ahead, in words its sender may read. Any other error is a fault on our side. */
export class MarketplaceOfferDomainError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MarketplaceOfferDomainError";
  }
}

/** An id names a stored stream or row, so it holds only the characters an id can have. */
export function assertOfferRequestIds(ids: Readonly<Record<string, string | undefined>>): void {
  for (const [label, id] of Object.entries(ids)) {
    if (id !== undefined && !/^[A-Za-z0-9_:.,=|%-]{1,1024}$/.test(id))
      throw new MarketplaceOfferDomainError(`That ${label} isn't valid. Check it and try again.`);
  }
}

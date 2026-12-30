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

/** Ordering stores the name as the batch's source and the acceptance records both, so neither may be refused later. */
export function assertAcceptanceBatch(id: string | null | undefined, size: number | null | undefined): void {
  const validId = id == null || (id.length > 0 && id.length <= 512 && id === id.trim() && !/\p{Cc}/u.test(id));
  const validSize = size == null || (Number.isInteger(size) && size >= 1 && size <= 100);
  if (!validId || !validSize)
    throw new MarketplaceOfferDomainError(
      "That batch isn't valid. Give it a name of up to 512 characters, with no spaces around it, and a size from 1 to 100.",
    );
}

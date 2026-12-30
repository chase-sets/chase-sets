import { marketplaceRecoveryTargetSchema } from "../../mutation-recovery/domain/contracts";

export type MarketplaceListingRequestErrorCode =
  | "unknown-field"
  | "price-currency-invalid"
  | "availability-reason-invalid"
  | "away-window-reason-required"
  | "away-window-instant-required"
  | "order-capacity-invalid"
  | "photo-multipart-required"
  | "photo-replacement-required"
  | "id-invalid"
  | "query-invalid"
  | "inventory-snapshot-invalid";

export class MarketplaceListingRequestError extends Error {
  public constructor(
    public readonly code: MarketplaceListingRequestErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MarketplaceListingRequestError";
  }
}

/** The id of what a command changes. Its attempt is kept under this id, so an id of another form never works. */
export function attemptTargetId<Id extends string>(id: Id): Id {
  if (!marketplaceRecoveryTargetSchema.shape.id.safeParse(id).success)
    throw new MarketplaceListingRequestError("id-invalid", "This ID is invalid. Check it and try again.");
  return id;
}

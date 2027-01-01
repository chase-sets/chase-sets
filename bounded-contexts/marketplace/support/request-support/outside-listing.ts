import type { OutsideListingAuthority } from "../runtime-support";

/** Nothing says whether the item may still sell elsewhere, so nothing was changed. The same request can be sent again. */
export class OutsideListingUnavailableError extends Error {
  public constructor() {
    super("Whether the item is listed elsewhere is unavailable.");
    this.name = "OutsideListingUnavailableError";
  }
}

/** Whether the item came from a seller's listing elsewhere that may still sell it, or sold it unnoticed here. */
export async function isListedElsewhere(
  deps: Readonly<{ outsideListingAuthority?: OutsideListingAuthority }>,
  accountId: string,
  inventoryItemId: string,
): Promise<boolean> {
  if (!deps.outsideListingAuthority) return false;
  try {
    return !(await deps.outsideListingAuthority.mayGoOnSale({ accountId, inventoryItemId }));
  } catch {
    throw new OutsideListingUnavailableError();
  }
}

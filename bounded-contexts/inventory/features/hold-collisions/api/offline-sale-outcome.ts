import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { InventoryStockChangePending } from "../../inventory-items/api/stock-reservations";

/**
 * The sale may already be recorded, or another submission may still record it. It is not an
 * `InventoryDomainError`: those are answered as a refusal, after which a seller's form sends the
 * next attempt under a new key, and that attempt would record a second sale.
 */
export class InventoryOfflineSaleUnconfirmedError extends Error {
  /** The key belongs to a submission with other details, so sending these again cannot succeed. */
  public readonly sentWithOtherDetails: boolean;

  public constructor(message: string, options: Readonly<{ cause?: unknown; sentWithOtherDetails?: boolean }> = {}) {
    super(message, { cause: options.cause });
    this.name = "InventoryOfflineSaleUnconfirmedError";
    this.sentWithOtherDetails = options.sentWithOtherDetails ?? false;
  }
}

export function offlineSaleUnconfirmed(error: unknown): InventoryOfflineSaleUnconfirmedError {
  if (error instanceof InventoryOfflineSaleUnconfirmedError) return error;
  return new InventoryOfflineSaleUnconfirmedError(
    error instanceof Error ? error.message : "Inventory offline sale outcome is unknown.",
    { cause: error },
  );
}

/**
 * Runs an offline sale in its transaction and separates a sale that was certainly not recorded from
 * one that may have been. A refusal the sale itself raises rolls the transaction back before COMMIT
 * is sent, so it stays as it is, and so does a pending stock change, which rolls the sale back first.
 * Everything else is unconfirmed: a lost answer from opening or committing the transaction can hide a
 * commit, and a database failure during the sale says nothing the seller could correct.
 */
export async function runOfflineSale<T>(
  transaction: (work: () => Promise<T>) => Promise<T>,
  sale: () => Promise<T>,
): Promise<T> {
  let raisedBySale: unknown;
  try {
    return await transaction(async () => {
      try {
        return await sale();
      } catch (error) {
        raisedBySale = error;
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof InventoryStockChangePending || (error === raisedBySale && isRefusal(error))) throw error;
    throw offlineSaleUnconfirmed(error);
  }
}

/** A step that got no answer in time carries the code of a version conflict, but refuses nothing. */
function isRefusal(error: unknown): boolean {
  if (error instanceof InventoryDomainError) return true;
  if (error instanceof ConfigurationEpochError) return false;
  return typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict";
}

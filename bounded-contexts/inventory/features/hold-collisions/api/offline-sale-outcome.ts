import { ConfigurationEpochError } from "@chase-sets/event-core/configuration-epoch";
import {
  getEventCommitMetadata,
  recordCommittedEvents,
  runWithEventCommitMetadata,
} from "@chase-sets/event-core/consistency";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { InventoryStockChangePending } from "../../inventory-items/api/stock-reservations";

/**
 * A submission may record its sale only this long after it arrived. Its steps are bounded one by one,
 * so without this limit nothing says when a seller who saw no answer may safely enter the sale anew.
 */
export const OFFLINE_SALE_RECORDING_LIMIT_MS = 60_000;

/**
 * Why a sale is unconfirmed: `unknown`, it may be recorded; `other-details`, its key belongs to a
 * submission with other details, so sending these again cannot succeed; `stock-changing`, this
 * submission was rolled back, but another one with its key may still record the sale.
 */
export type UnconfirmedOfflineSaleReason = "unknown" | "other-details" | "stock-changing";

/**
 * The sale may already be recorded, or another submission may still record it. It is not an
 * `InventoryDomainError`: those are answered as a refusal, after which a seller's form sends the
 * next attempt under a new key, and that attempt would record a second sale.
 */
export class InventoryOfflineSaleUnconfirmedError extends Error {
  public readonly reason: UnconfirmedOfflineSaleReason;

  public constructor(
    message: string,
    options: Readonly<{ cause?: unknown; reason?: UnconfirmedOfflineSaleReason }> = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "InventoryOfflineSaleUnconfirmedError";
    this.reason = options.reason ?? "unknown";
  }
}

export function offlineSaleUnconfirmed(
  error: unknown,
  reason: UnconfirmedOfflineSaleReason = "unknown",
): InventoryOfflineSaleUnconfirmedError {
  if (error instanceof InventoryOfflineSaleUnconfirmedError) return error;
  return new InventoryOfflineSaleUnconfirmedError(
    error instanceof Error ? error.message : "Inventory offline sale outcome is unknown.",
    { cause: error, reason },
  );
}

/**
 * Runs an offline sale in its transaction and separates a refusal from an outcome the seller must not
 * retry under a new key. A refusal the sale itself raises rolls the transaction back before COMMIT is
 * sent and would meet every copy of the submission alike, so it stays as it is. Stock that is still
 * changing also rolls this submission back, but passes: a copy of it that is still on its way can
 * record the sale. Everything else is unknown: a lost answer from opening or committing the
 * transaction can hide a commit, and a database failure says nothing the seller could correct.
 *
 * The request learns of the sale's events only once the transaction has returned, so a sale that was
 * rolled back leaves none behind.
 */
export async function runOfflineSale<T>(
  transaction: <Result>(work: () => Promise<Result>) => Promise<Result>,
  sale: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  let raisedBySale: unknown;
  try {
    const { result, events } = await transaction(() =>
      runWithEventCommitMetadata(async () => {
        try {
          const result = await sale();
          // The last step before COMMIT.
          if (performance.now() - startedAt > OFFLINE_SALE_RECORDING_LIMIT_MS)
            throw new InventoryOfflineSaleUnconfirmedError("Inventory offline sale took too long to record.");
          return { result, events: getEventCommitMetadata().committedEvents };
        } catch (error) {
          raisedBySale = error;
          throw error;
        }
      }),
    );
    recordCommittedEvents(events);
    return result;
  } catch (error) {
    if (isStockChanging(error)) throw offlineSaleUnconfirmed(error, "stock-changing");
    if (error === raisedBySale && error instanceof InventoryDomainError) throw error;
    throw offlineSaleUnconfirmed(error);
  }
}

/** A step that got no answer in time carries the code of a version conflict, but its outcome is unknown. */
function isStockChanging(error: unknown): boolean {
  if (error instanceof InventoryStockChangePending) return true;
  if (error instanceof ConfigurationEpochError) return false;
  return typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict";
}

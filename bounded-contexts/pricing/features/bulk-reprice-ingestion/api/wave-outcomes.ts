import type { BulkRepriceListingOutcome, BulkRepriceMarketplaceListingGateway } from "./runtime";
import type { BulkRepriceInputRow } from "../domain/csv";
import type { BulkRepriceRowUpsert } from "../read-model/queries";
import { normalizeMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";

export async function applyBulkRepriceWaveUpdates(
  gateway: BulkRepriceMarketplaceListingGateway,
  batch: Parameters<BulkRepriceMarketplaceListingGateway["applyBulkListingPriceUpdates"]>[0],
): Promise<ReadonlyMap<string, BulkRepriceListingOutcome>> {
  const first = await gateway.applyBulkListingPriceUpdates(batch);
  const outcomes = new Map(first.items.map((item) => [item.listingId, item]));
  const unknownUpdates = batch.updates.filter((update) => outcomes.get(update.listingId)?.outcome === "unknown");
  if (unknownUpdates.length > 0) {
    // A rejected re-drive may also have committed; retain the explicit unknown decisions.
    const retried = await gateway
      .applyBulkListingPriceUpdates({ ...batch, updates: unknownUpdates })
      .catch(() => ({ items: [] }));
    const retriedByListingId = new Map(retried.items.map((item) => [item.listingId, item]));
    for (const update of unknownUpdates) {
      const outcome = retriedByListingId.get(update.listingId);
      if (outcome) outcomes.set(update.listingId, outcome);
    }
  }
  return outcomes;
}

/** The known result of one update, or null while nobody can say whether the price changed. */
export function bulkRepriceRowDecision(
  item: BulkRepriceListingOutcome | undefined,
): Pick<BulkRepriceRowUpsert, "outcome" | "errorMessage"> | null {
  if (!item || item.outcome === "unknown") return null;
  if (item.outcome === "applied" || item.outcome === "no_op") {
    return { outcome: item.outcome === "applied" ? "applied" : "unchanged", errorMessage: null };
  }
  return { outcome: "failed", errorMessage: item.message ?? "Marketplace did not apply this price update." };
}

export const BULK_REPRICE_UNCONFIRMED_ROW =
  "We couldn't confirm this price. Check the listing before you upload it again.";

/** What a wave knew about a row when it sent its price. */
export type BulkRepriceSentRow = Pick<BulkRepriceRowUpsert, "resolvedListingId" | "previousPriceAmount">;

export function storableMoneyOrNull(value: string | null): string | null {
  return value !== null && tryMoneyToCents(value) !== null ? normalizeMoneyAmount(value) : null;
}

/**
 * The result of a row that has none when its job ends: failed when the file's row was not valid or its price was
 * certainly never sent, otherwise unconfirmed.
 */
export function unresolvedBulkRepriceRow(
  row: BulkRepriceInputRow,
  known: Readonly<{ sent?: BulkRepriceSentRow; notSentMessage: string | null }>,
): BulkRepriceRowUpsert {
  const failure = row.validationErrors.length > 0 ? row.validationErrors.join(" ") : known.notSentMessage;
  return {
    rowNumber: row.rowNumber,
    sellerSku: row.sellerSku,
    listingId: row.listingId,
    requestedPriceAmount: storableMoneyOrNull(row.newPriceAmount),
    resolvedListingId: known.sent?.resolvedListingId ?? null,
    previousPriceAmount: known.sent?.previousPriceAmount ?? null,
    outcome: failure === null ? "unconfirmed" : "failed",
    errorMessage: failure ?? BULK_REPRICE_UNCONFIRMED_ROW,
  };
}

import {
  attributeTurnaround,
  type TurnaroundLot,
  type TurnaroundReport,
  type TurnaroundSale,
  type TurnaroundSaleFee,
} from "./attribution";
import type { TurnaroundListingStateFact, TurnaroundReceiptEntryFact, TurnaroundSaleFact } from "./facts";
import { firstPublicationAtOrAfter } from "./publication";

/** Persisted facts for one seller, each carrying the owning account so isolation is checked twice. */
export type TurnaroundFacts = Readonly<{
  sales: readonly TurnaroundSaleFact[];
  receiptEntries: readonly (TurnaroundReceiptEntryFact & Readonly<{ accountId: string }>)[];
  listingStates: readonly (TurnaroundListingStateFact & Readonly<{ itemId: string; accountId: string }>)[];
}>;

export type TurnaroundSummary = Readonly<{
  accountId: string;
  currencies: readonly TurnaroundReport[];
  /** Sale lines the channel reported without a price; they cannot be counted in any currency. */
  salesWithoutPrice: number;
  /**
   * Receipt lots that cannot absorb proceeds in any currency: no actual paid cost (unknown or
   * estimated status, or no total), no currency, or no purchase date.
   */
  lotsNotAttributable: number;
}>;

/** Only actual paid cents with a currency and a purchase date can fund attribution. */
function attributable(lot: TurnaroundLot): boolean {
  return (
    lot.costStatus === "actual" &&
    lot.costCents !== null &&
    lot.currencyCode !== null &&
    lot.occurredAt !== null &&
    Number.isFinite(Date.parse(lot.occurredAt))
  );
}

function later(left: TurnaroundReceiptEntryFact, right: TurnaroundReceiptEntryFact): number {
  return Date.parse(left.recordedAt) - Date.parse(right.recordedAt) || left.entryId.localeCompare(right.entryId);
}

/**
 * The current cost entry of each receipt: follow corrections from the stock event's own entry.
 * Corrections are never edited or deleted, so the history rebuilds to the same answer.
 */
export function currentReceiptEntries<T extends TurnaroundReceiptEntryFact>(
  entries: readonly T[],
): readonly Readonly<{ original: T; current: T }>[] {
  const corrections = new Map<string, T[]>();
  for (const entry of entries) {
    if (entry.correctsEntryId === null) continue;
    const list = corrections.get(entry.correctsEntryId) ?? [];
    list.push(entry);
    corrections.set(entry.correctsEntryId, list);
  }
  const originals = entries
    .filter((entry) => entry.correctsEntryId === null && entry.entryId === entry.receiptId)
    .sort((left, right) => left.entryId.localeCompare(right.entryId));
  return originals.map((original) => {
    let current = original;
    const seen = new Set<string>([current.entryId]);
    for (;;) {
      const next = (corrections.get(current.entryId) ?? [])
        .filter((entry) => entry.receiptId === original.receiptId && !seen.has(entry.entryId))
        .sort(later)
        .at(-1);
      if (!next) break;
      seen.add(next.entryId);
      current = next;
    }
    return { original, current };
  });
}

export function composeTurnaround(accountId: string, facts: TurnaroundFacts): TurnaroundSummary {
  const ownSales = facts.sales.filter((sale) => sale.accountId === accountId);
  const ownEntries = facts.receiptEntries.filter((entry) => entry.accountId === accountId);
  const statesByItem = new Map<string, TurnaroundListingStateFact[]>();
  for (const state of facts.listingStates) {
    if (state.accountId !== accountId) continue;
    const list = statesByItem.get(state.itemId) ?? [];
    list.push(state);
    statesByItem.set(state.itemId, list);
  }

  const sales: TurnaroundSale[] = [];
  let salesWithoutPrice = 0;
  for (const sale of ownSales) {
    if (sale.currencyCode === null || sale.grossCents === null) {
      salesWithoutPrice += 1;
      continue;
    }
    // A channel fee is reported for the whole line; when Inventory refused some units it cannot
    // be split honestly, so those proceeds stay gross and the fee counts as unknown.
    const fee: TurnaroundSaleFee =
      sale.feeCents === null ? "not-reported" : sale.refusedQuantity === 0 ? "netted" : "not-allocated";
    const feeCents = fee === "netted" ? BigInt(sale.feeCents!) : 0n;
    sales.push({
      saleId: sale.eventId,
      sellerAccountId: accountId,
      currencyCode: sale.currencyCode,
      proceedsCents: (BigInt(sale.grossCents) - feeCents).toString(),
      fee,
      refusedUnits: sale.refusedQuantity,
      occurredAt: sale.soldAt,
    });
  }

  const lots: TurnaroundLot[] = currentReceiptEntries(ownEntries).map(({ original, current }) => ({
    lotId: original.receiptId,
    sellerAccountId: accountId,
    currencyCode: current.currencyCode,
    costCents: current.totalCents,
    costStatus: current.costStatus,
    occurredAt: original.occurredAt,
    occurrenceSource: original.occurrenceSource,
    // The lot's clock is when the stock was acquired, never when it was recorded.
    publicationAt:
      original.occurredAt === null
        ? null
        : firstPublicationAtOrAfter(statesByItem.get(original.itemId) ?? [], original.occurredAt),
  }));

  const currencies = [
    ...new Set([
      ...sales.map((sale) => sale.currencyCode),
      ...lots.flatMap((lot) => (lot.currencyCode === null ? [] : [lot.currencyCode])),
    ]),
  ].sort();
  return {
    accountId,
    currencies: currencies.map((currency) => attributeTurnaround(accountId, currency, sales, lots)),
    salesWithoutPrice,
    lotsNotAttributable: lots.filter((lot) => !attributable(lot)).length,
  };
}

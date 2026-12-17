import { attributeTurnaround, type TurnaroundLot, type TurnaroundReport, type TurnaroundSale } from "./attribution";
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
  /** Receipt lots with no known cost or currency; they cannot absorb proceeds in any currency. */
  lotsWithoutCost: number;
}>;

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
    const fee = sale.feeCents === null ? 0n : BigInt(sale.feeCents);
    sales.push({
      saleId: sale.eventId,
      sellerAccountId: accountId,
      currencyCode: sale.currencyCode,
      proceedsCents: (BigInt(sale.grossCents) - fee).toString(),
      feeKnown: sale.feeCents !== null,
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
    publicationAt: firstPublicationAtOrAfter(statesByItem.get(original.itemId) ?? [], original.recordedAt),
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
    lotsWithoutCost: lots.filter((lot) => lot.currencyCode === null).length,
  };
}

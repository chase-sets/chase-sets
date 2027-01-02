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
 *
 * A corrected card's own receipt is one of them, and later corrections name that receipt. `itemIds` are
 * all items the purchase has been.
 */
export function currentReceiptEntries<T extends TurnaroundReceiptEntryFact>(
  entries: readonly T[],
): readonly Readonly<{ original: T; current: T; itemIds: ReadonlySet<string> }>[] {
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
    const reached = new Map<string, T>([[original.entryId, original]]);
    const following = (entry: T) =>
      (corrections.get(entry.entryId) ?? []).filter(
        (next) => reached.has(next.receiptId) && !reached.has(next.entryId),
      );
    // Visits entries added on the way, too.
    for (const entry of reached.values()) for (const next of following(entry)) reached.set(next.entryId, next);

    const settled = (first: T): T => {
      // The item's own corrections, and the cards that left it for another item.
      const own = [first];
      const left: T[] = [];
      let current = first;
      for (const entry of own)
        for (const next of corrections.get(entry.entryId) ?? [])
          if (reached.has(next.entryId)) (next.itemId === first.itemId ? own : left).push(next);
      for (;;) {
        const next = own
          .filter((entry) => entry.correctsEntryId === current.entryId)
          .sort(later)
          .at(-1);
        if (!next) break;
        current = next;
      }
      return left.length ? withCorrected(current, left.sort(later), left.map(settled)) : current;
    };
    return {
      original,
      current: settled(original),
      itemIds: new Set([...reached.values()].map((entry) => entry.itemId)),
    };
  });
}

/**
 * The cost of a receipt whose cards were corrected: what each costs now as its new item, and what the
 * others keep of the receipt. With no others, a later change to the earlier item's cost says nothing
 * about the card. Unknown unless every part is a paid amount in one currency.
 */
function withCorrected<T extends TurnaroundReceiptEntryFact>(receipt: T, left: readonly T[], now: readonly T[]): T {
  const last = now.at(-1)!;
  const others = receipt.quantity - left.reduce((sum, card) => sum + card.quantity, 0);
  const quantity = now.reduce((sum, card) => sum + card.quantity, Math.max(0, others));
  const parts = others > 0 ? [...now, receipt, ...left] : now;
  const isPaid = (part: T) =>
    part.costStatus === "actual" && part.totalCents !== null && part.currencyCode === last.currencyCode;
  if (!parts.every(isPaid)) return { ...last, quantity, costStatus: "unknown", totalCents: null };
  const sum = (of: readonly T[]) => of.reduce((cents, part) => cents + BigInt(part.totalCents!), 0n);
  const kept = others > 0 ? sum([receipt]) - sum(left) : 0n;
  return { ...last, quantity, totalCents: (sum(now) + (kept > 0n ? kept : 0n)).toString() };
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

  const lots: TurnaroundLot[] = currentReceiptEntries(ownEntries).map(({ original, current, itemIds }) => ({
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
        : firstPublicationAtOrAfter(
            [...itemIds].flatMap((itemId) => statesByItem.get(itemId) ?? []),
            original.occurredAt,
          ),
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

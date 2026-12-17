import { moneyToCents } from "@chase-sets/primitives/money";

export type TurnaroundSale = Readonly<{
  sellerAccountId: string;
  currencyCode: string;
  proceedsAmount: string;
  occurredAt: string | null;
}>;

export type TurnaroundReceipt = Readonly<{
  sellerAccountId: string;
  currencyCode: string | null;
  totalCents: string | null;
  quantity: number;
  occurredAt: string;
  publicationAt: string | null;
}>;

export type TurnaroundReport = Readonly<{
  sellerAccountId: string;
  currencyCode: string;
  waitingCents: string;
  inLotsUnpublishedCents: string;
  publishedCents: string;
  saleCoverage: number;
  receiptCoverage: number;
  publicationCoverage: number;
  saleToReceiptMedianDays: number | null;
  receiptToPublicationMedianDays: number | null;
  saleToPublicationMedianDays: number | null;
}>;

type Lot = { amount: bigint; occurredAt: string; publicationAt: string | null; saleOccurredAt: string | null };
type Proceeds = { remaining: bigint; occurredAt: string | null };

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

function days(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const value = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Deterministic seller/currency FIFO allocation. Corrections are represented by a new sale fact. */
export function attributeTurnaround(
  sellerAccountId: string,
  currencyCode: string,
  sales: readonly TurnaroundSale[],
  receipts: readonly TurnaroundReceipt[],
): TurnaroundReport {
  const scopedSales = sales
    .filter((sale) => sale.sellerAccountId === sellerAccountId && sale.currencyCode === currencyCode)
    .sort((left, right) => (left.occurredAt ?? "").localeCompare(right.occurredAt ?? ""));
  const scopedReceipts = receipts
    .filter((receipt) => receipt.sellerAccountId === sellerAccountId && receipt.currencyCode === currencyCode)
    .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
  const proceedsQueue: Proceeds[] = scopedSales.map((sale) => ({
    remaining: BigInt(moneyToCents(sale.proceedsAmount)),
    occurredAt: sale.occurredAt,
  }));
  let proceeds = proceedsQueue.reduce((sum, sale) => sum + sale.remaining, 0n);
  const lots: Lot[] = [];
  for (const receipt of scopedReceipts) {
    if (receipt.totalCents === null || receipt.quantity <= 0) continue;
    const amount = BigInt(receipt.totalCents);
    let remaining = amount;
    let allocated = 0n;
    let saleOccurredAt: string | null = null;
    for (const sale of proceedsQueue) {
      if (remaining === 0n || sale.remaining === 0n) continue;
      const used = sale.remaining < remaining ? sale.remaining : remaining;
      sale.remaining -= used;
      remaining -= used;
      allocated += used;
      saleOccurredAt ??= sale.occurredAt;
    }
    proceeds -= allocated;
    lots.push({
      amount: allocated,
      occurredAt: receipt.occurredAt,
      publicationAt: receipt.publicationAt,
      saleOccurredAt,
    });
  }
  let waiting = proceeds > 0n ? proceeds : 0n;
  let inLotsUnpublished = 0n;
  let published = 0n;
  const saleToReceipt: number[] = [];
  const receiptToPublication: number[] = [];
  const saleToPublication: number[] = [];
  for (const lot of lots) {
    const amount = lot.amount > 0n ? lot.amount : 0n;
    if (lot.publicationAt) published += amount;
    else inLotsUnpublished += amount;
    const saleToLot = days(lot.saleOccurredAt, lot.occurredAt);
    const lotToPublication = days(lot.occurredAt, lot.publicationAt);
    const endToEnd = days(lot.saleOccurredAt, lot.publicationAt);
    if (saleToLot !== null) saleToReceipt.push(saleToLot);
    if (lotToPublication !== null) receiptToPublication.push(lotToPublication);
    if (endToEnd !== null) saleToPublication.push(endToEnd);
  }
  return {
    sellerAccountId,
    currencyCode,
    waitingCents: waiting.toString(),
    inLotsUnpublishedCents: inLotsUnpublished.toString(),
    publishedCents: published.toString(),
    saleCoverage: scopedSales.length
      ? scopedSales.filter((sale) => sale.occurredAt !== null).length / scopedSales.length
      : 0,
    receiptCoverage: scopedReceipts.length
      ? scopedReceipts.filter((receipt) => receipt.totalCents !== null).length / scopedReceipts.length
      : 0,
    publicationCoverage: scopedReceipts.length
      ? scopedReceipts.filter((receipt) => receipt.publicationAt !== null).length / scopedReceipts.length
      : 0,
    saleToReceiptMedianDays: median(saleToReceipt),
    receiptToPublicationMedianDays: median(receiptToPublication),
    saleToPublicationMedianDays: median(saleToPublication),
  };
}

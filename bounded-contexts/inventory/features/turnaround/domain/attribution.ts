/** One sale line's proceeds in integer cents. `proceedsCents` is null when the channel sent no price. */
export type TurnaroundSale = Readonly<{
  saleId: string;
  sellerAccountId: string;
  currencyCode: string;
  proceedsCents: string | null;
  /**
   * `netted`: the channel fee was subtracted. `not-reported`: the channel sent no fee.
   * `not-allocated`: one fee came for the whole line but Inventory refused some of its units, so
   * the fee could not be split. Proceeds are before fees unless netted.
   */
  fee: TurnaroundSaleFee;
  /** Sold units Inventory refused as oversold; they never left stock and carry no proceeds. */
  refusedUnits: number;
  occurredAt: string | null;
}>;

export type TurnaroundSaleFee = "netted" | "not-reported" | "not-allocated";

/** One receipt lot at its current (latest corrected) cost. Only actual paid cents can be funded. */
export type TurnaroundLot = Readonly<{
  lotId: string;
  sellerAccountId: string;
  currencyCode: string | null;
  costCents: string | null;
  costStatus: "actual" | "estimated" | "unknown";
  occurredAt: string | null;
  occurrenceSource: "seller-supplied" | "import-supplied" | null;
  publicationAt: string | null;
}>;

export type TurnaroundHop = Readonly<{
  /** Cents-weighted median in days, or null when no attributed cents cover this hop. */
  medianDays: number | null;
  /** Attributed allocations (or funded lots) that cover this hop. */
  observations: number;
}>;

export type TurnaroundReport = Readonly<{
  sellerAccountId: string;
  currencyCode: string;
  /** Timed proceeds no later lot has consumed yet. */
  waitingCents: string;
  /** Proceeds that funded a lot that has not reached an active listing. */
  inLotsUnpublishedCents: string;
  /** Proceeds that funded a lot that reached an active listing. */
  publishedCents: string;
  /** Proceeds from sales without a sale time; they cannot be ordered against purchases. */
  untimedCents: string;
  /** Fee counts cover priced sales only: `feesKnown + feesNotReported + feesNotAllocated = withAmount`. */
  sales: Readonly<{
    total: number;
    withAmount: number;
    timed: number;
    feesKnown: number;
    feesNotReported: number;
    feesNotAllocated: number;
    refusedUnits: number;
  }>;
  lots: Readonly<{ total: number; usable: number; sellerSupplied: number; importSupplied: number }>;
  publication: Readonly<{ fundedLots: number; publishedLots: number }>;
  hops: Readonly<{
    saleToReceipt: TurnaroundHop;
    receiptToPublication: TurnaroundHop;
    saleToPublication: TurnaroundHop;
  }>;
}>;

type Weighted = { days: number; cents: bigint };

const DAY_MS = 86_400_000;

function days(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const value = (Date.parse(to) - Date.parse(from)) / DAY_MS;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** The smallest duration at which at least half of the cents have arrived. */
function weightedMedian(values: readonly Weighted[]): TurnaroundHop {
  const usable = values.filter((value) => value.cents > 0n);
  if (usable.length === 0) return { medianDays: null, observations: 0 };
  const sorted = [...usable].sort((left, right) => left.days - right.days);
  const total = sorted.reduce((sum, value) => sum + value.cents, 0n);
  let running = 0n;
  for (const value of sorted) {
    running += value.cents;
    if (running * 2n >= total) return { medianDays: value.days, observations: usable.length };
  }
  return { medianDays: sorted[sorted.length - 1]!.days, observations: usable.length };
}

function byTimeThenId(leftAt: string, leftId: string, rightAt: string, rightId: string): number {
  return Date.parse(leftAt) - Date.parse(rightAt) || leftId.localeCompare(rightId);
}

/**
 * Deterministic seller- and currency-scoped FIFO allocation of sale proceeds to later receipt
 * lots. A lot can only be funded by proceeds from sales that happened at or before its
 * acquisition, so money never travels back in time. The same facts in any order give the same
 * report; a cost correction reaches here as the lot's current cost.
 */
export function attributeTurnaround(
  sellerAccountId: string,
  currencyCode: string,
  sales: readonly TurnaroundSale[],
  lots: readonly TurnaroundLot[],
): TurnaroundReport {
  const scopedSales = sales.filter(
    (sale) => sale.sellerAccountId === sellerAccountId && sale.currencyCode === currencyCode,
  );
  const scopedLots = lots.filter((lot) => lot.sellerAccountId === sellerAccountId && lot.currencyCode === currencyCode);
  const withAmount = scopedSales.filter((sale) => sale.proceedsCents !== null);
  const timedSales = withAmount
    .filter((sale) => sale.occurredAt !== null && Number.isFinite(Date.parse(sale.occurredAt)))
    .sort((left, right) => byTimeThenId(left.occurredAt!, left.saleId, right.occurredAt!, right.saleId));
  const timedIds = new Set(timedSales.map((sale) => sale.saleId));
  const untimed = withAmount
    .filter((sale) => !timedIds.has(sale.saleId))
    .reduce((sum, sale) => sum + clampCents(sale.proceedsCents!), 0n);
  const queue = timedSales.map((sale) => ({ sale, remaining: clampCents(sale.proceedsCents!) }));
  const usableLots = scopedLots
    .filter(
      (lot) =>
        lot.costStatus === "actual" &&
        lot.costCents !== null &&
        lot.occurredAt !== null &&
        Number.isFinite(Date.parse(lot.occurredAt)),
    )
    .sort((left, right) => byTimeThenId(left.occurredAt!, left.lotId, right.occurredAt!, right.lotId));

  let inLotsUnpublished = 0n;
  let published = 0n;
  let fundedLots = 0;
  let publishedLots = 0;
  const saleToReceipt: Weighted[] = [];
  const receiptToPublication: Weighted[] = [];
  const saleToPublication: Weighted[] = [];
  for (const lot of usableLots) {
    let needed = clampCents(lot.costCents!);
    let funded = 0n;
    const lotAt = Date.parse(lot.occurredAt!);
    for (const entry of queue) {
      if (needed === 0n) break;
      if (Date.parse(entry.sale.occurredAt!) > lotAt) break;
      if (entry.remaining === 0n) continue;
      const used = entry.remaining < needed ? entry.remaining : needed;
      entry.remaining -= used;
      needed -= used;
      funded += used;
      const toReceipt = days(entry.sale.occurredAt, lot.occurredAt);
      if (toReceipt !== null) saleToReceipt.push({ days: toReceipt, cents: used });
      const endToEnd = days(entry.sale.occurredAt, lot.publicationAt);
      if (endToEnd !== null) saleToPublication.push({ days: endToEnd, cents: used });
    }
    if (funded === 0n) continue;
    fundedLots += 1;
    if (lot.publicationAt) {
      publishedLots += 1;
      published += funded;
      const toPublication = days(lot.occurredAt, lot.publicationAt);
      if (toPublication !== null) receiptToPublication.push({ days: toPublication, cents: funded });
    } else {
      inLotsUnpublished += funded;
    }
  }
  const waiting = queue.reduce((sum, entry) => sum + entry.remaining, 0n);

  return {
    sellerAccountId,
    currencyCode,
    waitingCents: waiting.toString(),
    inLotsUnpublishedCents: inLotsUnpublished.toString(),
    publishedCents: published.toString(),
    untimedCents: untimed.toString(),
    sales: {
      total: scopedSales.length,
      withAmount: withAmount.length,
      timed: timedSales.length,
      feesKnown: withAmount.filter((sale) => sale.fee === "netted").length,
      feesNotReported: withAmount.filter((sale) => sale.fee === "not-reported").length,
      feesNotAllocated: withAmount.filter((sale) => sale.fee === "not-allocated").length,
      refusedUnits: scopedSales.reduce((sum, sale) => sum + sale.refusedUnits, 0),
    },
    lots: {
      total: scopedLots.length,
      usable: usableLots.length,
      sellerSupplied: scopedLots.filter((lot) => lot.occurrenceSource === "seller-supplied").length,
      importSupplied: scopedLots.filter((lot) => lot.occurrenceSource === "import-supplied").length,
    },
    publication: { fundedLots, publishedLots },
    hops: {
      saleToReceipt: weightedMedian(saleToReceipt),
      receiptToPublication: weightedMedian(receiptToPublication),
      saleToPublication: weightedMedian(saleToPublication),
    },
  };
}

function clampCents(value: string): bigint {
  const cents = BigInt(value);
  return cents > 0n ? cents : 0n;
}

import type { ChannelOrderAttentionReason } from "../../connection-attention/domain/order-contribution";
import { canonicalJson } from "../../listing-composition/domain/canonical-json";
import { liveExportBounds } from "../../outbound-sync/domain/live-export-codec";
import {
  assertTcgplayerOrderRecord,
  historyAbsorptionPullId,
  type TcgplayerOrderObservation,
  type TcgplayerSaleAbsorption,
  type TcgplayerSaleLine,
} from "./contracts";
import type { HistoricalOrder } from "./history";

// The connector stamps a Live export's capture when its download ends, up to the fetch bound after
// TCGplayer began producing it, on the seller's browser clock. Five minutes of clock skew matches
// the receipt skew allowed when recorded sales are accounted between two snapshots.
export const snapshotIntervalLeadMs = liveExportBounds.fetchTimeoutMs + 5 * 60_000;

/** "off": no cutoff is set. "history": sold before the cutoff and before the snapshot interval. */
export type SaleAbsorptionClass = "sale" | "snapshot-interval" | "history" | "off";

/** The cutoff is the later of the applied Live export's capture and the moment sales were enabled. */
export function saleAbsorptionCutoff(
  enabledAt: Date,
  snapshotCapturedAt: Date | null,
): Readonly<{ absorbFrom: string; intervalFrom: string | null }> {
  const absorbFrom =
    snapshotCapturedAt && snapshotCapturedAt.getTime() > enabledAt.getTime() ? snapshotCapturedAt : enabledAt;
  return {
    absorbFrom: absorbFrom.toISOString(),
    intervalFrom: snapshotCapturedAt
      ? new Date(snapshotCapturedAt.getTime() - snapshotIntervalLeadMs).toISOString()
      : null,
  };
}

export function classifySaleAbsorption(
  absorption: TcgplayerSaleAbsorption | null,
  soldAt: string,
): SaleAbsorptionClass {
  if (!absorption || absorption.absorbFrom === null) return "off";
  const sold = Date.parse(soldAt);
  if (sold >= Date.parse(absorption.absorbFrom)) return "sale";
  if (absorption.intervalFrom !== null && sold >= Date.parse(absorption.intervalFrom)) return "snapshot-interval";
  return "history";
}

/**
 * What one order line does when its order is interpreted.
 * "identity-gap": the line has no usable product and SKU. "recorded": its sale exists with these
 * facts. "changed": its sale exists with other facts and is never rewritten. "record": resolve the
 * SKU and record the sale. "leave": record nothing for it.
 */
export type SaleLineStep = "identity-gap" | "recorded" | "changed" | "record" | "leave";
export function saleLineStep(
  input: Readonly<{
    ambiguous: boolean;
    cancelled: boolean;
    /** Null when no sale is recorded for the line; otherwise whether the recorded facts equal this read. */
    recordedFactsMatch: boolean | null;
    /** Null for an admitted pull record; an order-history read carries what its cutoff allows. */
    absorbed: SaleAbsorptionClass | null;
  }>,
): SaleLineStep {
  const admitsSale = input.absorbed === null || input.absorbed === "sale";
  // An order-history line that cannot record a sale anyway has no identity to repair.
  if (input.ambiguous) return input.absorbed !== null && (input.cancelled || !admitsSale) ? "leave" : "identity-gap";
  if (input.recordedFactsMatch !== null) return input.recordedFactsMatch ? "recorded" : "changed";
  // A cancelled order consumed no stock, so a line without a recorded sale never records one.
  return input.cancelled || !admitsSale ? "leave" : "record";
}

export type OrderLevelOutcome = Readonly<{ state: "sale" | "gap"; reason: ChannelOrderAttentionReason | null }>;
/**
 * The outcomes an order carries beside its lines.
 * Cancellation needs the seller only when a sale was recorded, because inventory is never reversed
 * here; an admitted record without lines cannot show that nothing was sold, so it still asks. An
 * order-history read also refuses a recorded line the order no longer shows, raises attention for
 * lines left inside the snapshot interval, and waits without attention while sales are off.
 */
export function orderLevelOutcomes(
  input: Readonly<{
    cancelled: boolean;
    lineCount: number;
    /** Lines holding a recorded sale, in this read or an earlier read of the order. */
    recordedLines: number;
    /** Lines of an order that is not cancelled which the cutoff left without a sale. */
    leftLines: number;
    /** A line an earlier read recorded is absent from this read. */
    recordedLineMissing: boolean;
    absorbed: SaleAbsorptionClass | null;
  }>,
): readonly OrderLevelOutcome[] {
  const outcomes: OrderLevelOutcome[] = [];
  if (input.cancelled && (input.recordedLines > 0 || (input.absorbed === null && input.lineCount === 0)))
    outcomes.push({ state: "sale", reason: "tcgplayer-order-cancelled" });
  if (input.absorbed === null) return outcomes;
  if (!input.cancelled && input.recordedLineMissing)
    outcomes.push({ state: "gap", reason: "tcgplayer-order-recording-refused" });
  if (input.leftLines > 0 && input.absorbed === "snapshot-interval")
    outcomes.push({ state: "sale", reason: "tcgplayer-order-in-snapshot-interval" });
  if (input.leftLines > 0 && input.absorbed === "off") outcomes.push({ state: "gap", reason: null });
  return outcomes;
}

/**
 * TCGplayer gives no immutable line id, so rows repeating one product, SKU and unit price are one
 * sale line of their summed quantity under the order, product and SKU sale key. Rows of one SKU at
 * different unit prices stay apart: one key cannot carry two prices, so they remain an identity gap.
 */
export function mergeRepeatedSaleLines(lines: readonly TcgplayerSaleLine[]): readonly TcgplayerSaleLine[] {
  const merged: TcgplayerSaleLine[] = [];
  const positions = new Map<string, number>();
  for (const line of lines) {
    const copy = {
      productId: line.productId,
      skuId: line.skuId,
      quantity: line.quantity,
      unitPriceAmount: line.unitPriceAmount,
    };
    const key =
      line.productId === null || line.skuId === null
        ? null
        : JSON.stringify([line.productId, line.skuId, line.unitPriceAmount]);
    const position = key === null ? undefined : positions.get(key);
    const quantity = position === undefined ? null : merged[position]!.quantity + line.quantity;
    if (position === undefined || quantity === null || quantity > 1_000_000) {
      if (key !== null && position === undefined) positions.set(key, merged.length);
      merged.push(copy);
      continue;
    }
    merged[position] = { ...merged[position]!, quantity };
  }
  return merged;
}

/** The sale observation an order-history detail stands for. It carries no pull of its own. */
export function composeAbsorbedOrder(
  order: Pick<HistoricalOrder, "orderNumber" | "soldAt" | "status" | "lines">,
): TcgplayerOrderObservation {
  const record: TcgplayerOrderObservation = {
    version: 1,
    kind: "order",
    pullId: historyAbsorptionPullId,
    orderNumber: order.orderNumber,
    soldAt: order.soldAt,
    cancelled: order.status === "cancelled",
    lines: mergeRepeatedSaleLines(order.lines),
  };
  assertTcgplayerOrderRecord(record);
  return record;
}

/**
 * The facts a re-read is compared by: the sale instant, cancellation and merged lines in a fixed
 * order. Lifecycle status, fees and refunds are history, not sale facts, and never differ here.
 */
export function absorbedSaleFacts(order: Pick<TcgplayerOrderObservation, "soldAt" | "cancelled" | "lines">): string {
  return canonicalJson({
    soldAt: new Date(order.soldAt).toISOString(),
    cancelled: order.cancelled,
    lines: mergeRepeatedSaleLines(order.lines)
      .map((line) => canonicalJson(line))
      .sort(),
  });
}

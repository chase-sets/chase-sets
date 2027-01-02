import type { AcquisitionOccurrence, InventoryReceiptFact } from "@chase-sets/event-core/public-event-payloads";
import { centsToSignedMoneyAmount } from "@chase-sets/primitives/money";
import type { ReceiptCost } from "./receipt-cost";

/** Why a card's grade, company or certification number can't be changed here. */
export const slabCorrectionRefusals = [
  /** It is not one graded card. */
  "not-graded",
  "none-in-stock",
  "several",
  "held",
  /** It was corrected to something else before. */
  "already-corrected",
  /** The new details are the ones it has. */
  "unchanged",
  /** The chosen company and grade are no product of this card. */
  "card",
  /** Another card in stock has this certification number. */
  "certificate",
  // What Channels says.
  "unconfirmed",
  "order",
  "ebay-managed",
  "channel",
  "ebay-disconnected",
  "ebay-ended",
  "ebay-unread",
  "ebay-unclear",
  "ebay-live",
] as const;
export type SlabCorrectionRefusal = (typeof slabCorrectionRefusals)[number];

type StockEvent = Readonly<{ eventId: string; eventType: string; payload: Readonly<Record<string, unknown>> }>;

/** How the one card left came in. Stock leaves oldest first, so it is the one that came in last. */
export const lastReceived = (events: readonly StockEvent[]) =>
  events
    .filter(
      ({ eventType, payload }) =>
        eventType === "inventory.item.created" ||
        (eventType === "inventory.item.adjusted" && Number(payload.quantityDelta) > 0),
    )
    .at(-1);

/** What that card cost and when it was bought. */
export function carriedReceipt(
  events: readonly StockEvent[],
  costs: ReadonlyMap<string, InventoryReceiptFact>,
): Readonly<{
  receiptCost: ReceiptCost;
  acquisitionCostAmount: string | null;
  acquisitionCostCurrencyCode: string | null;
  acquisitionOccurrence: AcquisitionOccurrence;
}> {
  const received = lastReceived(events);
  const payload = received?.payload ?? {};
  const acquisitionOccurrence = (payload.acquisitionOccurrence as AcquisitionOccurrence | undefined) ?? {
    kind: "unknown",
  };
  const receipt = received && (costs.get(received.eventId) ?? (payload.receipt as InventoryReceiptFact | undefined));
  const paid = (amount: string, currencyCode: string) => ({
    receiptCost: { kind: "actual", currencyCode, unitAmount: amount } as const,
    acquisitionCostAmount: amount,
    acquisitionCostCurrencyCode: currencyCode,
    acquisitionOccurrence,
  });
  const other = (receiptCost: ReceiptCost) => ({
    receiptCost,
    acquisitionCostAmount: null,
    acquisitionCostCurrencyCode: null,
    acquisitionOccurrence,
  });
  if (!receipt) {
    // An item from before receipts has its cost beside the quantity.
    const { acquisitionCostAmount: amount, acquisitionCostCurrencyCode: currency } = payload;
    return typeof amount === "string" && typeof currency === "string"
      ? paid(amount, currency)
      : other({ kind: "unknown" });
  }
  const unitCents = receipt.allocation.at(-1)?.unitCents;
  if (receipt.status === "unknown" || unitCents === undefined || receipt.currencyCode === null)
    return other({ kind: "unknown" });
  if (receipt.estimate) {
    const { preset, marketUnitAmount, rateBps, deductionCents } = receipt.estimate;
    return other({ kind: preset, marketUnitAmount, rateBps, deductionCents });
  }
  const amount = centsToSignedMoneyAmount(BigInt(unitCents));
  return receipt.status === "actual" && !amount.startsWith("-")
    ? paid(amount, receipt.currencyCode)
    : other({ kind: receipt.status, currencyCode: receipt.currencyCode, totalAmount: amount });
}

import type { OutboundOperationRecord } from "./contracts";

/** Whether a row of Live inventory is exactly what the change asked for, with nothing still waiting on it. */
export function showsChange(
  operation: Pick<OutboundOperationRecord, "payload">,
  row: Readonly<{ quantity: number; pendingDelta: number; priceAmountMinor: number | null; currency: string }>,
): boolean {
  if (row.pendingDelta !== 0) return false;
  if (operation.payload.kind === "delist") return row.quantity === 0;
  const { price, quantity } = operation.payload.draft;
  return row.quantity === quantity && row.currency === price.currency && row.priceAmountMinor === price.amountMinor;
}

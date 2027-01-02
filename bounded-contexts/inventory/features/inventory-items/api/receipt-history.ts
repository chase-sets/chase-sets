import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { InventoryReceiptFact } from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { assert } from "../../../support/runtime-support/common";
import { normalizeInventoryAdjustmentNote } from "../../../support/runtime-support/inventory-adjustment-idempotency";
import { receiptFact, type ReceiptCost, type ReceiptEntry } from "../domain/receipt-cost";

export const correctionStream = (itemId: string) => `inventory.receipt-cost-${itemId}`;

export async function readReceiptHistory(store: EventStore, itemId: string, accountId: string) {
  // Read corrections first: every referenced stock event must already exist.
  const corrections = await readCompleteStream(store, { streamId: correctionStream(itemId) });
  const stock = await readCompleteStream(store, { streamId: `inventory.item-${itemId}` });
  const created = stock[0];
  const invalid = "Inventory receipt history is unavailable.";
  assert(
    created?.eventType === "inventory.item.created" &&
      created.payload.itemId === itemId &&
      created.payload.accountId === accountId,
    invalid,
  );
  const entries: ReceiptEntry[] = [];
  const current = new Map<string, ReceiptEntry>();
  /** Receipts of cards that became another item. Such a card is always the one that came in last. */
  const correctedReceiptIds = new Set<string>();
  let lastReceivedId = created.eventId;
  for (const event of stock) {
    if (event.eventType !== "inventory.item.created" && event.eventType !== "inventory.item.adjusted") continue;
    if (event.payload.correctedToItemId !== undefined) correctedReceiptIds.add(lastReceivedId);
    if (Number(event.payload.quantityDelta) > 0) lastReceivedId = event.eventId;
    const receipt = event.payload.receipt as InventoryReceiptFact | undefined;
    if (receipt === undefined) continue;
    const quantity =
      event.eventType === "inventory.item.created" ? event.payload.totalQuantity : event.payload.quantityDelta;
    assert(
      event.tenantId === created.tenantId && event.payload.itemId === itemId && receipt.quantity === quantity,
      invalid,
    );
    const entry = {
      receiptId: event.eventId,
      entryId: event.eventId,
      correctsEntryId: null,
      recordedAt: event.recordedAt,
      receipt,
    };
    current.set(entry.entryId, entry);
    entries.push(entry);
  }
  for (const event of corrections) {
    const { receiptId, correctsEntryId, receipt } = event.payload as Pick<
      ReceiptEntry,
      "receiptId" | "correctsEntryId" | "receipt"
    >;
    const prior = correctsEntryId && current.get(correctsEntryId);
    assert(
      event.eventType === "inventory.receipt.cost-corrected" &&
        event.tenantId === created.tenantId &&
        event.forAccountId === accountId &&
        event.payload.itemId === itemId &&
        prior &&
        prior.receiptId === receiptId &&
        receipt.quantity === prior.receipt.quantity,
      invalid,
    );
    const entry = { receiptId, entryId: event.eventId, correctsEntryId, recordedAt: event.recordedAt, receipt };
    current.delete(prior.entryId);
    current.set(entry.entryId, entry);
    entries.push(entry);
  }
  return {
    entries,
    current,
    correctedReceiptIds,
    tenantId: created.tenantId,
    stockVersion: stock.length,
    correctionVersion: corrections.length,
  };
}

/** An amendment replaces a cost, never an item quantity. Its expected version
 * fences competing corrections without advancing stock or invalidating holds. */
export async function correctReceiptCost(
  store: EventStore,
  input: Readonly<{
    itemId: string;
    accountId: string;
    correctsEntryId: string;
    receiptCost: ReceiptCost;
    reason: string;
    note?: string | null;
  }>,
  context: EventStoreContext,
) {
  const { itemId, accountId, correctsEntryId } = input;
  const history = await readReceiptHistory(store, itemId, accountId);
  const prior = history.current.get(correctsEntryId);
  assert(
    history.tenantId === context.tenantId && context.audit.forAccountId === accountId && prior,
    "Correction requires the current cost entry for this receipt.",
  );
  assert(
    !history.correctedReceiptIds.has(prior.receiptId) || prior.receipt.quantity > 1,
    "This card's details were corrected. Change its cost on the item it is now.",
  );
  const events = await store.appendToStream({
    streamId: correctionStream(itemId),
    expectedVersion: history.correctionVersion,
    context,
    events: [
      {
        eventType: "inventory.receipt.cost-corrected",
        payload: {
          itemId,
          receiptId: prior.receiptId,
          correctsEntryId,
          reason: input.reason.trim(),
          ...(input.note !== undefined ? { note: normalizeInventoryAdjustmentNote(input.note) } : {}),
          receipt: receiptFact(prior.receipt.quantity, input.receiptCost),
        },
      },
    ],
  });
  recordCommittedEvents(events);
  return { itemId, version: history.stockVersion, receiptEntryId: events[0]!.eventId };
}

import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { AppendToStreamInput } from "@chase-sets/event-core/storage";
import type { PgQueryable, PostgresEventStore } from "@chase-sets/event-core-postgres";
import { ImportRowStockRefused } from "../../import-batches/domain/stock-refusals";
import {
  evolveInventoryItem,
  initialInventoryItemState,
  type InventoryItemEvent,
  type InventoryItemState,
} from "../domain/domain";
import { holdCertificateInTransaction, namesOneCard } from "../read-model/certified-slabs";

/**
 * Another item the account has in stock carries this certification number. An import that would raise such an item
 * refuses that row alone, as it does for any stock its row no longer fits.
 */
export class CertificateInUseError extends ImportRowStockRefused {
  constructor(gradingCompany: string, certificationNumber: string) {
    super(`${gradingCompany} certification number ${certificationNumber} is already in your inventory.`);
  }
}

const ITEM_STREAM = "inventory.item-";
type ItemEvents = readonly Readonly<{ eventType: string; payload: unknown }>[];
const applied = (state: InventoryItemState, events: ItemEvents) =>
  events.reduce(
    (item, { eventType, payload }) =>
      evolveInventoryItem(item, { type: eventType, data: payload } as InventoryItemEvent),
    state,
  );

/**
 * One card carries each company's certification number, so an account has it in stock on one item. An item that comes
 * into stock, new or raised from nothing, takes its certificate in the transaction that stores it, or is refused.
 *
 * Nothing gives a certificate back: a holder whose own events add up to no stock no longer has it. So a sale frees it
 * too when the code that stored the sale knows nothing of these records.
 */
export async function claimCertificatesInTransaction(
  db: PgQueryable,
  store: Pick<PostgresEventStore, "readStreamInTransaction">,
  inputs: readonly AppendToStreamInput[],
) {
  const readItem = async (itemId: string) =>
    applied(
      initialInventoryItemState,
      await readCompleteStream(
        { readStream: (input) => store.readStreamInTransaction(db, input) },
        { streamId: ITEM_STREAM + itemId },
      ),
    );

  for (const { streamId, events } of inputs) {
    const comesIn = events.some(
      ({ eventType, payload }) =>
        eventType === "inventory.item.created" ||
        (eventType === "inventory.item.adjusted" && Number(payload.quantityDelta) > 0),
    );
    if (!comesIn || !streamId.startsWith(ITEM_STREAM)) continue;
    const itemId = streamId.slice(ITEM_STREAM.length);
    const before = await readItem(itemId);
    if (before.totalQuantity > 0) continue;
    const { accountId, gradedCard, totalQuantity } = applied(before, events);
    if (!accountId || !gradedCard?.certificationNumber || totalQuantity <= 0) continue;
    const { gradingCompany, certificationNumber } = gradedCard;
    if (!namesOneCard(certificationNumber)) continue;
    const others = await holdCertificateInTransaction(db, { accountId, gradingCompany, certificationNumber, itemId });
    for (const other of others)
      if ((await readItem(other)).totalQuantity > 0)
        throw new CertificateInUseError(gradingCompany, certificationNumber);
  }
}

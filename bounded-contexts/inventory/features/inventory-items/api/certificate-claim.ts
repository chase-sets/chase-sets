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
import {
  groupByCertificate,
  holdCertificateInTransaction,
  namesOneCard,
  type CertifiedSlab,
} from "../read-model/certified-slabs";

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

  const added = new Map<string, ItemEvents>();
  for (const { streamId, events } of inputs)
    if (streamId.startsWith(ITEM_STREAM)) {
      const itemId = streamId.slice(ITEM_STREAM.length);
      added.set(itemId, [...(added.get(itemId) ?? []), ...events]);
    }
  const mayComeIn = [...added.values()]
    .flat()
    .some(
      ({ eventType, payload }) =>
        eventType === "inventory.item.created" ||
        (eventType === "inventory.item.adjusted" &&
          Number((payload as Readonly<{ quantityDelta?: unknown }>).quantityDelta) > 0),
    );
  if (!mayComeIn) return;

  // What each item has once the whole append is stored: these events can't be read back yet.
  const quantities = new Map<string, number>();
  const slabs: (CertifiedSlab & Readonly<{ accountId: string; itemId: string; comesIn: boolean }>)[] = [];
  for (const [itemId, events] of added) {
    const before = await readItem(itemId);
    const { accountId, gradedCard, totalQuantity } = applied(before, events);
    quantities.set(itemId, totalQuantity);
    if (!accountId || !gradedCard?.certificationNumber || totalQuantity <= 0) continue;
    const { gradingCompany, certificationNumber } = gradedCard;
    if (namesOneCard(certificationNumber))
      slabs.push({ accountId, itemId, gradingCompany, certificationNumber, comesIn: before.totalQuantity <= 0 });
  }
  if (!slabs.some(({ comesIn }) => comesIn)) return;

  // Every append locks its certificates in one order, after its owner streams, so no two wait for each other.
  for (const sameCard of await groupByCertificate(db, slabs)) {
    const slab = sameCard.find(({ comesIn }) => comesIn);
    if (!slab) continue;
    const inUse = new CertificateInUseError(slab.gradingCompany, slab.certificationNumber);
    if (sameCard.length > 1) throw inUse;
    for (const other of await holdCertificateInTransaction(db, slab))
      if ((quantities.get(other) ?? (await readItem(other)).totalQuantity) > 0) throw inUse;
  }
}

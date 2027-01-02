import type { ChaseSetsEventPayloads, InventoryReceiptFact } from "@chase-sets/event-core/public-event-payloads";
import type { TypedTransportEvent } from "@chase-sets/event-core/transport";
import { moneyToCents } from "@chase-sets/primitives/money";

/**
 * Immutable turnaround facts. Each one is keyed by the event that produced it, so replaying a
 * stream writes the same rows and a correction is always a new row, never an edit.
 */
export type TurnaroundItemFact = Readonly<{ itemId: string; accountId: string }>;

/**
 * One external channel sale line. Gross is unit price times the units Inventory actually applied,
 * the stock that left and needs replacing. Units it refused as oversold never left stock, so they
 * are kept only as a count.
 */
export type TurnaroundSaleFact = Readonly<{
  eventId: string;
  accountId: string;
  itemId: string;
  currencyCode: string | null;
  grossCents: string | null;
  appliedQuantity: number;
  refusedQuantity: number;
  feeCents: string | null;
  soldAt: string | null;
  recordedAt: string;
}>;

/**
 * One cost entry for a receipt lot. The stock event's own entry carries the acquisition time;
 * a cost correction is a later entry that names the entry it replaces and carries no time. So is the
 * receipt a graded card takes along when its details are corrected and it becomes another item.
 */
export type TurnaroundReceiptEntryFact = Readonly<{
  entryId: string;
  receiptId: string;
  correctsEntryId: string | null;
  itemId: string;
  quantity: number;
  costStatus: InventoryReceiptFact["status"];
  currencyCode: string | null;
  totalCents: string | null;
  occurredAt: string | null;
  occurrenceSource: "seller-supplied" | "import-supplied" | null;
  recordedAt: string;
}>;

export type TurnaroundListingFact = Readonly<{ listingId: string; itemId: string; accountId: string }>;

/** A Marketplace listing becoming orderable (`active`) or not (`inactive`). */
export type TurnaroundListingStateFact = Readonly<{
  eventId: string;
  listingId: string;
  streamVersion: number;
  state: "active" | "inactive";
  at: string;
}>;

/** Inventory's own receipt cost correction (`inventory.receipt.cost-corrected`). */
export type InventoryReceiptCostCorrectedPayload = Readonly<{
  itemId: string;
  receiptId: string;
  correctsEntryId: string;
  reason: string;
  note?: string | null;
  receipt: InventoryReceiptFact;
}>;

export type TurnaroundInventoryPayloads = Pick<
  ChaseSetsEventPayloads,
  "inventory.item.created" | "inventory.item.adjusted" | "inventory.external-channel-sale.recorded"
> &
  Readonly<{ "inventory.receipt.cost-corrected": InventoryReceiptCostCorrectedPayload }>;

export type TurnaroundMarketplacePayloads = Pick<
  ChaseSetsEventPayloads,
  | "marketplace.listing.created"
  | "marketplace.listing.published"
  | "marketplace.listing.paused"
  | "marketplace.listing.auto-unlisted"
  | "marketplace.listing.operator-unlisted"
  | "marketplace.listing.withdrawn"
>;

type InventoryEvent<K extends keyof TurnaroundInventoryPayloads> = TypedTransportEvent<
  TurnaroundInventoryPayloads[K],
  K
>;
type MarketplaceEvent<K extends keyof TurnaroundMarketplacePayloads> = TypedTransportEvent<
  TurnaroundMarketplacePayloads[K],
  K
>;
type ListingTransition = Exclude<keyof TurnaroundMarketplacePayloads, "marketplace.listing.created">;

const LISTING_STREAM_PREFIX = "marketplace.listing-";

function cents(amount: string | undefined): bigint | null {
  return amount === undefined ? null : moneyToCents(amount);
}

export function turnaroundItemFact(event: InventoryEvent<"inventory.item.created">): TurnaroundItemFact {
  return { itemId: event.data.itemId, accountId: event.data.accountId };
}

export function turnaroundSaleFact(
  event: InventoryEvent<"inventory.external-channel-sale.recorded">,
): TurnaroundSaleFact {
  const { data } = event;
  const unit = cents(data.unitPriceAmount);
  const fee = cents(data.channelFeeAmount);
  return {
    eventId: event.id,
    accountId: data.accountId,
    itemId: data.inventoryItemId,
    currencyCode: data.currencyCode ?? null,
    grossCents: unit === null ? null : (unit * BigInt(data.result.appliedQuantity)).toString(),
    appliedQuantity: data.result.appliedQuantity,
    refusedQuantity: data.result.refusedQuantity,
    feeCents: fee === null ? null : fee.toString(),
    soldAt: data.soldAt ?? null,
    recordedAt: event.timing.recordedAt,
  };
}

/** A stock receipt: item creation or a positive adjustment that carries a receipt. */
export function turnaroundReceiptEntryFact(
  event: InventoryEvent<"inventory.item.created"> | InventoryEvent<"inventory.item.adjusted">,
): TurnaroundReceiptEntryFact | null {
  const { receipt, acquisitionOccurrence } = event.data;
  // A corrected card was bought once, and the item it was before has that purchase. Its own receipt continues it.
  const corrected = "correctedFromItemId" in event.data && event.data.correctedFromItemId !== undefined;
  const from = "correctedFromReceipt" in event.data ? event.data.correctedFromReceipt : undefined;
  if (corrected && from === undefined) return null;
  if (receipt === undefined || receipt.quantity <= 0) return null;
  const occurred = !corrected && acquisitionOccurrence?.kind === "occurred" ? acquisitionOccurrence : null;
  return {
    entryId: event.id,
    receiptId: corrected ? from!.receiptId : event.id,
    correctsEntryId: corrected ? from!.entryId : null,
    itemId: event.data.itemId,
    quantity: receipt.quantity,
    costStatus: receipt.status,
    currencyCode: receipt.currencyCode,
    totalCents: receipt.totalCents,
    occurredAt: occurred?.occurredAt ?? null,
    occurrenceSource: occurred?.source ?? null,
    recordedAt: event.timing.recordedAt,
  };
}

/** A cost correction: a new entry naming the entry it replaces. It never changes acquisition time. */
export function turnaroundCorrectionFact(
  event: InventoryEvent<"inventory.receipt.cost-corrected">,
): TurnaroundReceiptEntryFact {
  const { data } = event;
  return {
    entryId: event.id,
    receiptId: data.receiptId,
    correctsEntryId: data.correctsEntryId,
    itemId: data.itemId,
    quantity: data.receipt.quantity,
    costStatus: data.receipt.status,
    currencyCode: data.receipt.currencyCode,
    totalCents: data.receipt.totalCents,
    occurredAt: null,
    occurrenceSource: null,
    recordedAt: event.timing.recordedAt,
  };
}

export function turnaroundListingFact(event: MarketplaceEvent<"marketplace.listing.created">): TurnaroundListingFact {
  return { listingId: event.data.listingId, itemId: event.data.inventoryItemId, accountId: event.data.accountId };
}

function isPublication(
  event: MarketplaceEvent<ListingTransition>,
): event is MarketplaceEvent<"marketplace.listing.published"> {
  return event.type === "marketplace.listing.published";
}

/**
 * Historical publication events may be empty, so the listing comes from the stream. Publication
 * time is Marketplace's recorded `publishedAt`; every other transition uses the event's time.
 */
export function turnaroundListingStateFact(
  event: MarketplaceEvent<ListingTransition>,
): TurnaroundListingStateFact | null {
  const published = isPublication(event);
  const payload = published ? event.data : null;
  const listingId =
    payload?.listingId ??
    (event.streamId.startsWith(LISTING_STREAM_PREFIX) ? event.streamId.slice(LISTING_STREAM_PREFIX.length) : null);
  if (!listingId) return null;
  return {
    eventId: event.id,
    listingId,
    streamVersion: event.streamVersion,
    state: published ? "active" : "inactive",
    at: payload?.publishedAt ?? event.timing.occurredAt,
  };
}

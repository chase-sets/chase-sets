import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  turnaroundCorrectionFact,
  turnaroundItemFact,
  turnaroundListingFact,
  turnaroundListingStateFact,
  turnaroundReceiptEntryFact,
  turnaroundSaleFact,
  type TurnaroundInventoryPayloads,
  type TurnaroundListingStateFact,
  type TurnaroundMarketplacePayloads,
  type TurnaroundReceiptEntryFact,
} from "../domain/facts";

export const INVENTORY_TURNAROUND_PROJECTION = "inventory-turnaround-projection";
export const INVENTORY_TURNAROUND_PUBLICATION_PROJECTION = "inventory-turnaround-publication-projection";

// Every write inserts a fact keyed by its event and leaves an existing row alone, so replay is a no-op.

async function insertReceiptEntry(db: PgQueryable, entry: TurnaroundReceiptEntryFact | null): Promise<void> {
  if (!entry) return;
  await db.query(
    `INSERT INTO inventory_turnaround_receipt_entries (
       entry_id, receipt_id, corrects_entry_id, item_id, quantity, cost_status, currency_code,
       total_cents, occurred_at, occurrence_source, recorded_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, $9, $10, $11)
     ON CONFLICT (entry_id) DO NOTHING`,
    [
      entry.entryId,
      entry.receiptId,
      entry.correctsEntryId,
      entry.itemId,
      entry.quantity,
      entry.costStatus,
      entry.currencyCode,
      entry.totalCents,
      entry.occurredAt,
      entry.occurrenceSource,
      entry.recordedAt,
    ],
  );
}

async function insertListingState(db: PgQueryable, state: TurnaroundListingStateFact | null): Promise<void> {
  if (!state) return;
  await db.query(
    `INSERT INTO inventory_turnaround_listing_states (event_id, listing_id, stream_version, state, at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (event_id) DO NOTHING`,
    [state.eventId, state.listingId, state.streamVersion, state.state, state.at],
  );
}

/** Inventory's own sale, receipt and cost-correction facts. */
export function buildInventoryTurnaroundProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return defineProjectorHandlers<TurnaroundInventoryPayloads>({
    "inventory.item.created": async (event) => {
      const item = turnaroundItemFact(event);
      await db.query(
        `INSERT INTO inventory_turnaround_items (item_id, account_id) VALUES ($1, $2)
         ON CONFLICT (item_id) DO NOTHING`,
        [item.itemId, item.accountId],
      );
      await insertReceiptEntry(db, turnaroundReceiptEntryFact(event));
    },
    "inventory.item.adjusted": async (event) => {
      await insertReceiptEntry(db, turnaroundReceiptEntryFact(event));
    },
    "inventory.receipt.cost-corrected": async (event) => {
      await insertReceiptEntry(db, turnaroundCorrectionFact(event));
    },
    "inventory.external-channel-sale.recorded": async (event) => {
      const sale = turnaroundSaleFact(event);
      await db.query(
        `INSERT INTO inventory_turnaround_sales (
           event_id, account_id, item_id, currency_code, gross_cents, applied_quantity, refused_quantity,
           fee_cents, sold_at, recorded_at
         ) VALUES ($1, $2, $3, $4, $5::numeric, $6, $7, $8::numeric, $9, $10)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          sale.eventId,
          sale.accountId,
          sale.itemId,
          sale.currencyCode,
          sale.grossCents,
          sale.appliedQuantity,
          sale.refusedQuantity,
          sale.feeCents,
          sale.soldAt,
          sale.recordedAt,
        ],
      );
    },
  });
}

/** Marketplace's public listing lifecycle, consumed through its published events only. */
export function buildInventoryTurnaroundPublicationHandlers(db: PgQueryable): ProjectorHandlerMap {
  const transition = async (event: Parameters<typeof turnaroundListingStateFact>[0]) =>
    insertListingState(db, turnaroundListingStateFact(event));
  return defineProjectorHandlers<TurnaroundMarketplacePayloads>({
    "marketplace.listing.created": async (event) => {
      const listing = turnaroundListingFact(event);
      await db.query(
        `INSERT INTO inventory_turnaround_listings (listing_id, item_id, account_id) VALUES ($1, $2, $3)
         ON CONFLICT (listing_id) DO NOTHING`,
        [listing.listingId, listing.itemId, listing.accountId],
      );
    },
    "marketplace.listing.published": transition,
    "marketplace.listing.paused": transition,
    "marketplace.listing.auto-unlisted": transition,
    "marketplace.listing.operator-unlisted": transition,
    "marketplace.listing.withdrawn": transition,
  });
}

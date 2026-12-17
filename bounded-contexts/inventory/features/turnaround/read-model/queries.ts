import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { TurnaroundFacts } from "../domain/compose";
import type { TurnaroundReceiptEntryFact } from "../domain/facts";

type Instant = Date | string;

function iso(value: Instant): string;
function iso(value: Instant | null): string | null;
function iso(value: Instant | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

type SaleRow = {
  event_id: string;
  account_id: string;
  item_id: string;
  currency_code: string | null;
  gross_cents: string | null;
  applied_quantity: number;
  refused_quantity: number;
  fee_cents: string | null;
  sold_at: Instant | null;
  recorded_at: Instant;
};

type ReceiptRow = {
  entry_id: string;
  receipt_id: string;
  corrects_entry_id: string | null;
  item_id: string;
  account_id: string;
  quantity: number;
  cost_status: TurnaroundReceiptEntryFact["costStatus"];
  currency_code: string | null;
  total_cents: string | null;
  occurred_at: Instant | null;
  occurrence_source: TurnaroundReceiptEntryFact["occurrenceSource"];
  recorded_at: Instant;
};

type ListingStateRow = {
  event_id: string;
  listing_id: string;
  stream_version: string | number;
  state: "active" | "inactive";
  at: Instant;
  item_id: string;
  account_id: string;
};

/** One seller's facts. Receipts and listings are scoped through the seller's own items. */
export async function loadTurnaroundFacts(db: PgQueryable, accountId: string): Promise<TurnaroundFacts> {
  const sales = await db.query<SaleRow>(
    `SELECT event_id, account_id, item_id, currency_code, gross_cents::text AS gross_cents,
            applied_quantity, refused_quantity, fee_cents::text AS fee_cents, sold_at, recorded_at
       FROM inventory_turnaround_sales
      WHERE account_id = $1
      ORDER BY event_id`,
    [accountId],
  );
  const receipts = await db.query<ReceiptRow>(
    `SELECT entry.entry_id, entry.receipt_id, entry.corrects_entry_id, entry.item_id, item.account_id,
            entry.quantity, entry.cost_status, entry.currency_code, entry.total_cents::text AS total_cents,
            entry.occurred_at, entry.occurrence_source, entry.recorded_at
       FROM inventory_turnaround_receipt_entries entry
       JOIN inventory_turnaround_items item ON item.item_id = entry.item_id
      WHERE item.account_id = $1
      ORDER BY entry.entry_id`,
    [accountId],
  );
  const states = await db.query<ListingStateRow>(
    `SELECT state.event_id, state.listing_id, state.stream_version, state.state, state.at,
            listing.item_id, listing.account_id
       FROM inventory_turnaround_listing_states state
       JOIN inventory_turnaround_listings listing ON listing.listing_id = state.listing_id
       JOIN inventory_turnaround_items item
         ON item.item_id = listing.item_id AND item.account_id = listing.account_id
      WHERE listing.account_id = $1
      ORDER BY state.listing_id, state.stream_version`,
    [accountId],
  );
  return {
    sales: sales.rows.map((row) => ({
      eventId: row.event_id,
      accountId: row.account_id,
      itemId: row.item_id,
      currencyCode: row.currency_code,
      grossCents: row.gross_cents,
      appliedQuantity: Number(row.applied_quantity),
      refusedQuantity: Number(row.refused_quantity),
      feeCents: row.fee_cents,
      soldAt: iso(row.sold_at),
      recordedAt: iso(row.recorded_at),
    })),
    receiptEntries: receipts.rows.map((row) => ({
      entryId: row.entry_id,
      receiptId: row.receipt_id,
      correctsEntryId: row.corrects_entry_id,
      itemId: row.item_id,
      accountId: row.account_id,
      quantity: Number(row.quantity),
      costStatus: row.cost_status,
      currencyCode: row.currency_code,
      totalCents: row.total_cents,
      occurredAt: iso(row.occurred_at),
      occurrenceSource: row.occurrence_source,
      recordedAt: iso(row.recorded_at),
    })),
    listingStates: states.rows.map((row) => ({
      eventId: row.event_id,
      listingId: row.listing_id,
      streamVersion: Number(row.stream_version),
      state: row.state,
      at: iso(row.at),
      itemId: row.item_id,
      accountId: row.account_id,
    })),
  };
}

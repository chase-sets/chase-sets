import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import { identicalShipTo, type CorrectedShipTo, type ShipToField } from "../domain/ship-to";

/**
 * A seller's correction of where one channel order ships. The marketplace's address is never
 * changed or copied: the correction is kept beside it, with a hash of the address it corrects. It
 * holds a buyer's name and address, so it is private to Fulfillment, never put in an event, and
 * kept no longer than the marketplace's own read of the address it stands beside:
 * `original_received_at` is when Chase Sets received that read, and both are deleted 90 days after
 * it. When the marketplace order is read again with the same address, that newer read is kept
 * longer, and `original_received_at` moves to when it was received. A correction the seller took
 * back keeps its row, without an address, so its revision never starts again while a purchase could
 * still be comparing it.
 */
const correctionTableSql = `CREATE TABLE IF NOT EXISTS fulfillment_channel_ship_to_corrections (
  record_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  seller_account_id text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  basis text NOT NULL,
  ship_to jsonb NULL,
  attempt text NOT NULL,
  corrected_by_user_id text NOT NULL,
  corrected_at timestamptz NOT NULL,
  original_received_at timestamptz NOT NULL
)`;

export const channelShipToCorrectionSchemaSql = `
${correctionTableSql};
CREATE INDEX IF NOT EXISTS fulfillment_channel_ship_to_corrections_age_idx
  ON fulfillment_channel_ship_to_corrections (original_received_at, record_id);
`;

export const channelShipToCorrectionSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261224_fulfillment_channel_ship_to_corrections",
    description: "Keep a seller's corrected ship-to address for a channel order beside the marketplace's.",
    statements: [
      correctionTableSql,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS fulfillment_channel_ship_to_corrections_age_idx
         ON fulfillment_channel_ship_to_corrections (original_received_at, record_id)`,
    ],
  },
];

/** How long the marketplace's address is kept after Chase Sets received it, and so its correction: 90 days. */
export const shipToCorrectionRetentionSeconds = 90 * 24 * 60 * 60;

/**
 * When a correction is deleted: 90 days after Chase Sets received the latest read of the
 * marketplace address it stands beside, which is when that read is deleted too, and as soon as its
 * seller's account is closed.
 */
export const shipToCorrectionExpirySql = `candidate.original_received_at < CURRENT_TIMESTAMP - make_interval(secs => ${shipToCorrectionRetentionSeconds})
      OR EXISTS (
        SELECT 1 FROM fulfillment_account_pages account
        WHERE account.account_id = candidate.seller_account_id AND account.status = 'closed'
      )`;

export type ShipToCorrection = Readonly<{
  recordId: string;
  /** Moves on with every change, so a purchase can tell the address it planned with still stands. */
  revision: number;
  /** A hash of the marketplace address this corrects, as `shipToBasis` gives it. */
  basis: string;
  /** Null once the seller went back to the marketplace's address. */
  shipTo: CorrectedShipTo | null;
  attempt: string;
  correctedByUserId: string;
  correctedAt: string;
  /** When Chase Sets received the marketplace read this is kept as long as. */
  originalReceivedAt: string;
}>;

export type ShipToCorrectionChange = Readonly<{
  /** The seller making the change, in the request it is recorded under. */
  context: EventStoreContext;
  tenantId: string;
  sellerAccountId: string;
  recordId: string;
  /** The order's label target in this provider mode: no change is saved while a purchase holds it. */
  targetKey: string;
  /** Names this change. Sending it again changes nothing more. */
  attempt: string;
  /** The revision the seller saw: 0 when the order had no correction. */
  expectedRevision: number;
  basis: string;
  /** Null takes the correction back. */
  shipTo: CorrectedShipTo | null;
  /** Which parts of the address changed, by name, for the record of the change. */
  changed: readonly ShipToField[];
  /** When Chase Sets received the marketplace address this sits beside: its 90 days run from then. */
  originalReceivedAt: string;
  now: string;
}>;

export type ShipToCorrectionOutcome = Readonly<{
  /**
   * `busy` when a label for the order is bought, being bought or not yet known. `stale` when the
   * correction changed since the seller saw it, or when this attempt was already saved with another
   * address.
   */
  outcome: "saved" | "busy" | "stale";
  correction: ShipToCorrection | null;
}>;

/** The seller's corrections, and the one lock a correction and a purchase of the same order share. */
export type ShipToCorrections = Readonly<{
  read: (
    input: Readonly<{ sellerAccountId: string; recordIds: readonly string[] }>,
  ) => Promise<ReadonlyMap<string, ShipToCorrection>>;
  change: (input: ShipToCorrectionChange) => Promise<ShipToCorrectionOutcome>;
  /**
   * Which of these orders had a correction that has since been deleted: the record of their last
   * change says an address was given, and no row holds one. The record never holds an address, so
   * this is known for as long as the order is. Such an order ships nowhere until its seller chooses
   * again: the address they last chose is gone, and no other is used in its place.
   */
  lapsed: (input: Readonly<{ sellerAccountId: string; recordIds: readonly string[] }>) => Promise<ReadonlySet<string>>;
  /**
   * Whether each of these orders' corrections is still the one given, as `shipToCorrectionStamp`
   * names it, read under each order's lock. A purchase asks once it holds every order's label
   * target: a change either saw that hold and was refused, or was saved before this read and is
   * seen by it.
   */
  unchanged: (input: Readonly<{ sellerAccountId: string; stamps: ReadonlyMap<string, string> }>) => Promise<boolean>;
  /**
   * Keeps one correction as long as a newer read of the marketplace address it stands beside:
   * `originalReceivedAt` is when that read was received. Only the correction `stamp` names, only
   * while it holds an address, and never to an earlier time. It changes nothing a purchase compares.
   */
  renew: (
    input: Readonly<{ sellerAccountId: string; recordId: string; stamp: string; originalReceivedAt: string }>,
  ) => Promise<void>;
}>;

/**
 * One value for a correction as it stands: empty for none. Every change has its own attempt, so no
 * two corrections of an order share a stamp, even after an old one was deleted.
 */
export function shipToCorrectionStamp(correction: Pick<ShipToCorrection, "revision" | "attempt"> | undefined) {
  return correction ? `${correction.revision}:${correction.attempt}` : "";
}

export const shipToCorrectionStream = (recordId: string) => `fulfillment.channel-ship-to-correction-${recordId}`;
export const shipToCorrectedType = "fulfillment.channel-ship-to-correction.corrected";
export const shipToCorrectionRemovedType = "fulfillment.channel-ship-to-correction.removed";

/**
 * The lasting record of a change: who made it and when are the event's own, and it names the parts
 * of the address that changed. It never holds a name or an address, nor the hash of one.
 */
export function shipToCorrectionEvent(
  input: Pick<ShipToCorrectionChange, "context" | "recordId" | "attempt" | "shipTo" | "changed">,
  revision: number,
): Parameters<EventStore["appendToStream"]>[0] {
  return {
    streamId: shipToCorrectionStream(input.recordId),
    expectedVersion: "any",
    wakeSourceContextName: "fulfillment",
    context: input.context,
    events: [
      {
        eventType: input.shipTo ? shipToCorrectedType : shipToCorrectionRemovedType,
        payload: {
          channelFulfillmentRecordId: input.recordId,
          revision,
          attempt: input.attempt,
          ...(input.shipTo ? { changed: [...input.changed] } : {}),
        },
      },
    ],
  };
}

type Row = Readonly<{
  record_id: string;
  revision: number;
  basis: string;
  ship_to: CorrectedShipTo | null;
  attempt: string;
  corrected_by_user_id: string;
  corrected_at: Date | string;
  original_received_at: Date | string;
}>;

const columns =
  "record_id, revision, basis, ship_to, attempt, corrected_by_user_id, corrected_at, original_received_at";

function correction(row: Row): ShipToCorrection {
  return {
    recordId: row.record_id,
    revision: row.revision,
    basis: row.basis,
    shipTo: row.ship_to,
    attempt: row.attempt,
    correctedByUserId: row.corrected_by_user_id,
    correctedAt: new Date(row.corrected_at).toISOString(),
    originalReceivedAt: new Date(row.original_received_at).toISOString(),
  };
}

/** One order's lock, held to the end of the transaction that takes it. */
const lockSql = "SELECT pg_advisory_xact_lock(hashtextextended('fulfillment-channel-ship-to:' || $1, 0))";

export async function readShipToCorrections(
  db: PgQueryable,
  input: Readonly<{ sellerAccountId: string; recordIds: readonly string[] }>,
): Promise<ReadonlyMap<string, ShipToCorrection>> {
  if (!input.recordIds.length) return new Map();
  const { rows } = await db.query<Row>(
    `SELECT ${columns} FROM fulfillment_channel_ship_to_corrections
     WHERE seller_account_id = $1 AND record_id = ANY($2::text[])`,
    [input.sellerAccountId, input.recordIds],
  );
  return new Map(rows.map((row) => [row.record_id, correction(row)]));
}

/**
 * Saves one change under the order's lock, in one transaction with the record of it. It is refused
 * while any purchase holds the order's label target, so an address never changes under a label
 * that is bought, being bought or not yet known.
 */
export async function changeShipToCorrection(
  pool: PgTransactionalPool,
  store: Pick<PostgresEventStore, "appendToStreamInTransaction">,
  input: ShipToCorrectionChange,
): Promise<ShipToCorrectionOutcome> {
  return withPgTransaction(pool, async (db) => {
    await db.query(lockSql, [input.recordId]);
    const found = await db.query<Row & { seller_account_id: string }>(
      `SELECT ${columns}, seller_account_id FROM fulfillment_channel_ship_to_corrections
       WHERE record_id = $1 FOR UPDATE`,
      [input.recordId],
    );
    const row = found.rows[0];
    // A record belongs to one seller. Another seller's row is never read, changed or replaced.
    if (row && row.seller_account_id !== input.sellerAccountId) return { outcome: "stale", correction: null };
    const existing = row ? correction(row) : null;
    // The same change sent again changes nothing more. The same attempt with another address is
    // not the same change, and is never answered as saved.
    if (existing?.attempt === input.attempt)
      return { outcome: identicalShipTo(existing.shipTo, input.shipTo) ? "saved" : "stale", correction: existing };
    if ((existing?.revision ?? 0) !== input.expectedRevision) return { outcome: "stale", correction: existing };
    const held = await db.query(
      `SELECT 1 FROM fulfillment_postage_label_operations
       WHERE subject_kind = 'channel-fulfillment-record' AND subject_id = $1
         AND operation_kind = 'purchase-usps-label' AND (target_key = $2 OR starts_with(target_key, $2 || ':another:'))
         AND status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')
       LIMIT 1`,
      [input.recordId, input.targetKey],
    );
    if (held.rows.length) return { outcome: "busy", correction: existing };
    const revision = input.expectedRevision + 1;
    const saved = await db.query<Row>(
      `INSERT INTO fulfillment_channel_ship_to_corrections
         (record_id, tenant_id, seller_account_id, revision, basis, ship_to, attempt, corrected_by_user_id,
          corrected_at, original_received_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
       ON CONFLICT (record_id) DO UPDATE SET
         revision = EXCLUDED.revision, basis = EXCLUDED.basis, ship_to = EXCLUDED.ship_to,
         attempt = EXCLUDED.attempt, corrected_by_user_id = EXCLUDED.corrected_by_user_id,
         corrected_at = EXCLUDED.corrected_at, original_received_at = EXCLUDED.original_received_at
       RETURNING ${columns}`,
      [
        input.recordId,
        input.tenantId,
        input.sellerAccountId,
        revision,
        input.basis,
        input.shipTo ? JSON.stringify(input.shipTo) : null,
        input.attempt,
        input.context.audit.performedByUserId,
        input.now,
        input.originalReceivedAt,
      ],
    );
    await store.appendToStreamInTransaction(db, shipToCorrectionEvent(input, revision));
    return { outcome: "saved", correction: correction(saved.rows[0]!) };
  });
}

/**
 * The orders whose last recorded change gave an address that no row holds any more. One statement
 * reads the record and the rows together, so a correction saved meanwhile is never taken for one
 * that was deleted.
 */
export async function readLapsedShipToCorrections(
  db: PgQueryable,
  input: Readonly<{ sellerAccountId: string; recordIds: readonly string[] }>,
): Promise<ReadonlySet<string>> {
  if (!input.recordIds.length) return new Set();
  const { rows } = await db.query<{ record_id: string }>(
    `SELECT asked.record_id
     FROM unnest($1::text[], $2::text[]) AS asked(record_id, stream_id)
     JOIN event_store_streams stream ON stream.stream_id = asked.stream_id
     JOIN event_store_events last
       ON last.stream_id = stream.stream_id AND last.stream_version = stream.current_version
     WHERE last.event_type = $3 AND last.for_account_id = $4
       AND NOT EXISTS (
         SELECT 1 FROM fulfillment_channel_ship_to_corrections kept WHERE kept.record_id = asked.record_id
       )`,
    [input.recordIds, input.recordIds.map(shipToCorrectionStream), shipToCorrectedType, input.sellerAccountId],
  );
  return new Set(rows.map((row) => row.record_id));
}

/** Reads these orders' corrections under their locks, taken in one order so two readers never wait on each other. */
export async function shipToCorrectionsUnchanged(
  pool: PgTransactionalPool,
  input: Readonly<{ sellerAccountId: string; stamps: ReadonlyMap<string, string> }>,
) {
  const recordIds = [...input.stamps.keys()].sort();
  if (!recordIds.length) return true;
  return withPgTransaction(pool, async (db) => {
    for (const recordId of recordIds) await db.query(lockSql, [recordId]);
    const { rows } = await db.query<{ record_id: string; revision: number; attempt: string }>(
      `SELECT record_id, revision, attempt FROM fulfillment_channel_ship_to_corrections
       WHERE record_id = ANY($1::text[])`,
      [recordIds],
    );
    const now = new Map(rows.map((row) => [row.record_id, shipToCorrectionStamp(row)]));
    return recordIds.every((recordId) => (now.get(recordId) ?? "") === input.stamps.get(recordId));
  });
}

/**
 * Moves one correction's time to that of a newer read of the address it stands beside. The row is
 * named by its revision and attempt, so a correction that changed meanwhile is left alone.
 */
export async function renewShipToCorrection(
  db: PgQueryable,
  input: Readonly<{ sellerAccountId: string; recordId: string; stamp: string; originalReceivedAt: string }>,
) {
  await db.query(
    `UPDATE fulfillment_channel_ship_to_corrections
     SET original_received_at = $4
     WHERE record_id = $1 AND seller_account_id = $2 AND revision::text || ':' || attempt = $3
       AND ship_to IS NOT NULL AND original_received_at < $4`,
    [input.recordId, input.sellerAccountId, input.stamp, input.originalReceivedAt],
  );
}

export function postgresShipToCorrections(
  pool: PgTransactionalPool,
  store: Pick<PostgresEventStore, "appendToStreamInTransaction">,
): ShipToCorrections {
  return {
    read: (input) => readShipToCorrections(pool, input),
    change: (input) => changeShipToCorrection(pool, store, input),
    lapsed: (input) => readLapsedShipToCorrections(pool, input),
    unchanged: (input) => shipToCorrectionsUnchanged(pool, input),
    renew: (input) => renewShipToCorrection(pool, input),
  };
}

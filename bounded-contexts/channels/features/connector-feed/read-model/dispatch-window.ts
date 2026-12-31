import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ProviderWindow } from "../domain/transport";

// Called under the connection's live pairing lock. Losing either reply leaves
// the durable fence intact; neither a restart nor a new pairing resets it.
export async function changeDispatchWindow(
  db: PgQueryable,
  connectionId: string,
  pairingId: string,
  window: ProviderWindow,
  at: Date,
): Promise<boolean> {
  const parameters = [connectionId, pairingId, window.reservationId, window.nonce, at, window.cooldownMs ?? 10_000];
  if (window.phase === "complete") {
    const changed = await db.query(
      `UPDATE channel_connector_dispatch_windows
       SET completed = true, not_before = $5::timestamptz + GREATEST(cooldown_ms, $6::integer) * interval '1 millisecond'
       WHERE connection_id = $1 AND pairing_id = $2 AND reservation_id = $3 AND nonce = $4
         AND NOT completed AND not_before > $5
       RETURNING nonce`,
      parameters,
    );
    return changed.rows.length === 1;
  }
  const admitted = await db.query(
    `WITH eligible AS (
       SELECT claimed_until FROM channel_outbound_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5
       UNION ALL
       SELECT claimed_until FROM channel_order_pull_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5
       UNION ALL
       SELECT claimed_until FROM channel_live_export_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5
       UNION ALL
       SELECT claimed_until FROM channel_tracking_writeback_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5
     )
     INSERT INTO channel_connector_dispatch_windows
       (connection_id, pairing_id, reservation_id, nonce, cooldown_ms, not_before, completed)
     SELECT $1, $2, $3, $4, $6::integer,
       MIN(claimed_until) + GREATEST(60000, $6::integer) * interval '1 millisecond', false
     FROM eligible HAVING COUNT(*) > 0
     ON CONFLICT (connection_id) DO UPDATE SET
       pairing_id = EXCLUDED.pairing_id, reservation_id = EXCLUDED.reservation_id,
       nonce = EXCLUDED.nonce, cooldown_ms = EXCLUDED.cooldown_ms,
       not_before = EXCLUDED.not_before, completed = false
     WHERE channel_connector_dispatch_windows.not_before <= $5
       AND channel_connector_dispatch_windows.nonce <> EXCLUDED.nonce
     RETURNING nonce`,
    parameters,
  );
  return admitted.rows.length === 1;
}

/**
 * Completes one read's hold on the connection's window (order history or card details) and reopens
 * it after exactly `cooldownMs`. Unlike a write, a read needs no minimum here: the connector's own
 * request budget already spaces every request to each TCGplayer host.
 */
export async function completeReadWindow(
  db: PgQueryable,
  connectionId: string,
  pairingId: string,
  read: Readonly<{ reservationId: string; nonce: string; cooldownMs: number }>,
  at: Date,
): Promise<boolean> {
  const changed = await db.query(
    `UPDATE channel_connector_dispatch_windows
     SET completed = true, not_before = $5::timestamptz + $6::integer * interval '1 millisecond'
     WHERE connection_id = $1 AND pairing_id = $2 AND reservation_id = $3 AND nonce = $4
       AND NOT completed AND not_before > $5
     RETURNING nonce`,
    [connectionId, pairingId, read.reservationId, read.nonce, at, read.cooldownMs],
  );
  return changed.rows.length === 1;
}

/**
 * Whether a browser unpaired since may still be writing to TCGplayer. Its window outlasts its last lease, and nobody
 * else can write before then.
 */
export async function earlierPairingHoldsWindow(
  db: PgQueryable,
  connectionId: string,
  pairingId: string,
  at: Date,
): Promise<boolean> {
  const held = await db.query(
    `SELECT 1 FROM channel_connector_dispatch_windows
     WHERE connection_id=$1 AND pairing_id<>$2 AND NOT completed AND not_before>$3`,
    [connectionId, pairingId, at],
  );
  return held.rows.length > 0;
}

/** Whether order history held the connection's window last, so card details should go first now. */
export async function historyReadLast(db: PgQueryable, connectionId: string): Promise<boolean> {
  const held = await db.query(
    "SELECT 1 FROM channel_connector_dispatch_windows WHERE connection_id=$1 AND starts_with(reservation_id,'history:')",
    [connectionId],
  );
  return held.rows.length > 0;
}

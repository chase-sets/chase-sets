import type { PgQueryable } from "@chase-sets/event-core-postgres";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// A TCGplayer connection answers for exactly one TCGplayer seller. Order history and
// seller market evidence both report the signed-in seller as a connection-salted
// SHA-256 digest, and both bind it here. The first report sets the binding.

export type TcgplayerSellerBindingOutcome = "bound" | "matched" | "mismatch";
export type TcgplayerSellerBinding = Readonly<{ seller: string; mismatchAt: Date | null }>;

export const tcgplayerSellerBindingSchema = `CREATE TABLE IF NOT EXISTS channel_tcgplayer_seller_bindings (
    connection_id text PRIMARY KEY, account_id text NOT NULL,
    seller_digest text NOT NULL CHECK (seller_digest ~ '^[0-9a-f]{64}$'),
    bound_at timestamptz NOT NULL, mismatch_at timestamptz
  )`;
// Active connections whose history import already confirmed a seller keep that seller.
// A disconnected connection is never bound again, and an account closure already
// cleared its scans' copy. The binding is then the only copy: the scan column is emptied.
export const tcgplayerSellerBindingBackfill = [
  `INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at)
  SELECT s.connection_id,s.account_id,s.seller,s.last_attempt FROM channel_order_history_scans s
  WHERE s.seller ~ '^[0-9a-f]{64}$'
    AND EXISTS (SELECT 1 FROM channels_connection_facts c
      WHERE c.connection_id=s.connection_id AND c.account_id=s.account_id AND c.status='active')
  ON CONFLICT (connection_id) DO NOTHING`,
  "UPDATE channel_order_history_scans SET seller=NULL WHERE seller IS NOT NULL",
] as const;

/**
 * Binds or checks the seller in one statement. The upsert holds the binding row lock,
 * so two first reports from different sellers cannot both win. A mismatch is recorded
 * for the seller's status view and cleared once the bound seller reports again.
 */
export async function bindTcgplayerSeller(
  db: PgQueryable,
  scope: Readonly<{ connectionId: string; accountId: string }>,
  seller: string,
  now: Date,
): Promise<TcgplayerSellerBindingOutcome> {
  const [row] = (
    await db.query<{ seller_digest: string; inserted: boolean }>(
      `INSERT INTO channel_tcgplayer_seller_bindings AS b (connection_id,account_id,seller_digest,bound_at)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (connection_id) DO UPDATE
         SET mismatch_at = CASE WHEN b.seller_digest = EXCLUDED.seller_digest THEN NULL ELSE EXCLUDED.bound_at END
       RETURNING b.seller_digest, (xmax = 0) AS inserted`,
      [scope.connectionId, scope.accountId, seller, now],
    )
  ).rows;
  if (!row) throw new Error("tcgplayer-seller-binding-missing");
  if (row.seller_digest !== seller) return "mismatch";
  return row.inserted ? "bound" : "matched";
}

export async function readTcgplayerSellerBinding(
  db: PgQueryable,
  connectionId: string,
): Promise<TcgplayerSellerBinding | null> {
  const [row] = (
    await db.query<{ seller_digest: string; mismatch_at: Date | null }>(
      "SELECT seller_digest,mismatch_at FROM channel_tcgplayer_seller_bindings WHERE connection_id=$1",
      [connectionId],
    )
  ).rows;
  return row ? { seller: row.seller_digest, mismatchAt: row.mismatch_at } : null;
}

/**
 * Forgets the seller on disconnect or account closure, including any copy an earlier
 * release left on the history scan. Returns whether one was bound.
 */
export async function deleteTcgplayerSellerBindings(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId?: string }>,
): Promise<boolean> {
  const params = [scope.accountId, scope.connectionId ?? null];
  await db.query(
    `UPDATE channel_order_history_scans SET seller=NULL
     WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2) AND seller IS NOT NULL`,
    params,
  );
  const deleted = await db.query(
    "DELETE FROM channel_tcgplayer_seller_bindings WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2)",
    params,
  );
  return (deleted.rowCount ?? 0) > 0;
}

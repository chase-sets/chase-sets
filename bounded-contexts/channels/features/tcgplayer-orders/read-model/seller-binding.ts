import type { PgQueryable } from "@chase-sets/event-core-postgres";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// A TCGplayer connection answers for exactly one TCGplayer seller. Order history and
// seller market evidence both report the signed-in seller as a connection-salted
// SHA-256 digest, and both bind it here. The first report sets the binding.

export type TcgplayerSellerBindingOutcome = "bound" | "matched" | "mismatch";
export type TcgplayerSellerAccountState = "open" | "closed";
export type TcgplayerSellerBinding = Readonly<{ seller: string; mismatchAt: Date | null }>;

export const tcgplayerSellerBindingSchema = `CREATE TABLE IF NOT EXISTS channel_tcgplayer_seller_bindings (
    connection_id text PRIMARY KEY, account_id text NOT NULL,
    seller_digest text NOT NULL CHECK (seller_digest ~ '^[0-9a-f]{64}$'),
    bound_at timestamptz NOT NULL, mismatch_at timestamptz
  )`;
/**
 * One row per account that has reported or been issued TCGplayer seller evidence. Its row lock
 * serializes request issuance, seller binding, history settlement, disconnect and closure for
 * the account, and closure marks it closed for good. Every path takes it first, before any
 * request, scan or binding row, so the lock order is the same everywhere. An open row holds
 * only the account ID; a closed one adds the closure time.
 */
export const tcgplayerSellerAccountSchema = `CREATE TABLE IF NOT EXISTS channel_tcgplayer_seller_binding_accounts (
    account_id text PRIMARY KEY, closed_at timestamptz
  )`;
// Connections a seller can still resume keep the seller their history import confirmed, so a
// paused connection bound to one seller cannot resume as another. The connection status comes
// from channel_connections, the row the history claim checks. A missing row is not evidence of
// disconnection (the projection can lag or be rebuilt), so only an explicitly disconnected
// connection is left unbound and loses the scan's copy here. Pods from the previous release
// still read and write that copy on resumable connections during the rollout; this release
// never reads it. Disconnect and closure clear it, and a follow-up migration repeats this
// backfill and clears the rest once the previous release has drained. Both statements are
// idempotent.
export const tcgplayerSellerBindingBackfill = [
  `INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at)
  SELECT s.connection_id,s.account_id,s.seller,s.last_attempt FROM channel_order_history_scans s
  WHERE s.seller ~ '^[0-9a-f]{64}$'
    AND NOT EXISTS (SELECT 1 FROM channel_connections c
      WHERE c.connection_id=s.connection_id AND c.status='disconnected')
    AND NOT EXISTS (SELECT 1 FROM channel_tcgplayer_seller_binding_accounts a
      WHERE a.account_id=s.account_id AND a.closed_at IS NOT NULL)
  ON CONFLICT (connection_id) DO NOTHING`,
  `UPDATE channel_order_history_scans s SET seller=NULL
  WHERE s.seller IS NOT NULL
    AND EXISTS (SELECT 1 FROM channel_connections c
      WHERE c.connection_id=s.connection_id AND c.status='disconnected')`,
] as const;

/**
 * Takes the account's seller lock in the caller's transaction and reports whether the account
 * is closed. Callers take it before any other evidence, scan or binding row, and on the same
 * connection as their transaction: never through a second checkout from the pool.
 */
export async function lockTcgplayerSellerAccount(
  db: PgQueryable,
  accountId: string,
): Promise<TcgplayerSellerAccountState> {
  await db.query(
    "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING",
    [accountId],
  );
  const [row] = (
    await db.query<{ closed: boolean }>(
      "SELECT (closed_at IS NOT NULL) AS closed FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 FOR UPDATE",
      [accountId],
    )
  ).rows;
  if (!row) throw new Error("tcgplayer-seller-account-missing");
  return row.closed ? "closed" : "open";
}

/** Whether the account closed, without its lock: for refusing early. A write that must not slip past takes the lock. */
export async function tcgplayerSellerAccountClosed(db: PgQueryable, accountId: string): Promise<boolean> {
  const { rows } = await db.query(
    "SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 AND closed_at IS NOT NULL",
    [accountId],
  );
  return rows.length > 0;
}

/** Marks the account closed under its seller lock. Closure is terminal; a second closure keeps the first time. */
export async function closeTcgplayerSellerAccount(db: PgQueryable, accountId: string, now: Date): Promise<void> {
  await lockTcgplayerSellerAccount(db, accountId);
  await db.query(
    "UPDATE channel_tcgplayer_seller_binding_accounts SET closed_at=COALESCE(closed_at,$2) WHERE account_id=$1",
    [accountId, now],
  );
}

/**
 * Binds or checks the seller in one statement. Callers hold the account's seller lock
 * (`lockTcgplayerSellerAccount`) and have refused a closed account. The upsert holds the
 * binding row lock, so two first reports from different sellers cannot both win. A mismatch is recorded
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

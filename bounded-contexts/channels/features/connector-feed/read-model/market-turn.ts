import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { marketTurnMs } from "../domain/seller-market-evidence-pace";

/**
 * Whether prices go before an import of orders or card details in this claim, because the connection
 * was asked for none for `marketTurnMs`. The requests themselves keep the turn, so a restart or a new
 * pairing starts nothing over. Whether a card is due is left to `claimSellerMarketEvidence`.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12497
 */
export async function marketTurnDue(db: PgQueryable, connectionId: string, now: Date): Promise<boolean> {
  const { rows } = await db.query<{ price_turn: boolean }>(
    `SELECT NOT EXISTS (
       SELECT 1 FROM channel_seller_market_evidence_requests WHERE connection_id=$1 AND issued_at>$2
     ) AS price_turn`,
    [connectionId, new Date(now.getTime() - marketTurnMs)],
  );
  return rows[0]?.price_turn === true;
}

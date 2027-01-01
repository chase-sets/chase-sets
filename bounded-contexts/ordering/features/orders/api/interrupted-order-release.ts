import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { OrderSourceType } from "../domain/common";
import {
  compensatePendingOrderSourceClaim,
  finishOrderSourceCompensation,
  getOrderSourceClaim,
  type OrderSourceClaim,
} from "./order-source-claims";

export type InterruptedOrderReleaseResult = Readonly<{
  checked: number;
  released: number;
  /** Creations that still run or that saved an order. Nothing of theirs is released. */
  kept: number;
  failed: number;
}>;

/**
 * A retry releases a claim after a minute because its buyer waits for it. Nobody waits here, and a server that does not
 * renew its claim at each seller must have time for all of them.
 */
const abandonedAfterSeconds = 30 * 60;

type Source = Readonly<{ source_type: OrderSourceType; source_reference_id: string }>;

/**
 * Releases what stopped order creations reserved when their buyers never tried again: the sellers' order slots, the
 * buyers' purchase limits and the listings' quantities. It does what a retry does, except that it creates no orders.
 */
export function createInterruptedOrderRelease(
  db: PgTransactionalPool,
  hasOrder: (claim: OrderSourceClaim, client: PgQueryable) => Promise<boolean>,
  signalSeller: (sellerAccountId: string, context: EventStoreContext, client: PgQueryable) => Promise<void>,
) {
  let after: Source | null = null;
  return async (
    params: Readonly<{ limit?: number }>,
    context: EventStoreContext,
  ): Promise<InterruptedOrderReleaseResult> => {
    const limit = params.limit ?? 100;
    const { rows } = await db.query<Source>(
      `SELECT source_type, source_reference_id
       FROM ordering_order_source_claims
       WHERE status IN ('pending', 'compensating')
         AND updated_at <= clock_timestamp() - make_interval(secs => $1)
         AND ($2::text IS NULL OR (source_type, source_reference_id) > ($2::text, $3::text))
       ORDER BY source_type, source_reference_id
       LIMIT $4`,
      [abandonedAfterSeconds, after?.source_type ?? null, after?.source_reference_id ?? null, limit],
    );
    // A claim that has to stay is found again, so each pass goes on after the last one and then starts over.
    after = rows.length === limit ? rows.at(-1)! : null;

    let released = 0;
    let kept = 0;
    let failed = 0;
    for (const source of rows) {
      const read = () => getOrderSourceClaim(db, source.source_type, source.source_reference_id);
      try {
        const claim = await read();
        // A retry got to it first.
        if (!claim || claim.status === "created") continue;
        const orderExists = (client: PgQueryable) => hasOrder(claim, client);
        const signal = (sellerAccountId: string, client: PgQueryable) => signalSeller(sellerAccountId, context, client);
        if (claim.status === "compensating") await finishOrderSourceCompensation(db, claim, orderExists, signal);
        else await compensatePendingOrderSourceClaim(db, claim, orderExists, signal, abandonedAfterSeconds);
        if (await read()) kept += 1;
        else released += 1;
      } catch {
        failed += 1;
      }
    }
    return { checked: rows.length, released, kept, failed };
  };
}

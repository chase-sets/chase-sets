import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** `underWay`: one is not known to have arrived. `failed`: one failed and its money is still to be put back. */
export type UnfinishedPayouts = Readonly<{ underWay: boolean; failed: boolean }>;

/**
 * Which of these payouts, whose money the wallet no longer has, are not over. A payout without a page was
 * asked for a moment ago, so it counts as under way.
 */
export async function readUnfinishedPayouts(db: PgQueryable, payoutIds: readonly string[]): Promise<UnfinishedPayouts> {
  if (payoutIds.length === 0) return { underWay: false, failed: false };
  const result = await db.query<{ under_way: boolean; failed: boolean }>(
    `SELECT
       COALESCE(bool_or(page.status IS NULL OR page.status NOT IN ('completed', 'failed')), false) AS under_way,
       COALESCE(bool_or(page.status = 'failed'), false) AS failed
     FROM unnest($1::text[]) AS asked(payout_id)
     LEFT JOIN settlement_payout_pages page ON page.payout_id = asked.payout_id`,
    [payoutIds],
  );
  return { underWay: result.rows[0]?.under_way === true, failed: result.rows[0]?.failed === true };
}

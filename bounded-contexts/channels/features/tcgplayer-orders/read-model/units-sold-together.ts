// Issue: https://github.com/chase-sets/chase-sets/issues/15574
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** The newest orders of the window that are read, so that a read of a long history stays bounded. */
const MOST_ORDERS = 5_000;

/**
 * What else was in the orders a seller's units sold in, from the TCGplayer orders they sent us: each unit's price, the
 * price of everything else in its order, and how many units sold that way. Only units priced within one of the ranges
 * are returned. An order that was cancelled or refunded, even in part, or that has a line sold for nothing, says
 * nothing here. Nor does one worth more than can be counted exactly. eBay orders are kept elsewhere and are never read.
 */
export async function readTcgplayerUnitsSoldTogether(
  db: PgQueryable,
  input: Readonly<{
    accountId: string;
    since: string;
    asOf: string;
    unitCents: readonly Readonly<{ minimum: number; maximum: number }>[];
  }>,
): Promise<readonly Readonly<{ unitCents: number; remainingCents: number; units: number }>[]> {
  if (input.unitCents.length === 0) return [];
  const { rows } = await db.query<{ unit_cents: string; remaining_cents: string; units: string }>(
    `WITH recent AS MATERIALIZED (
       SELECT order_number, facts FROM channel_order_history
       WHERE account_id = $1 AND sold_at BETWEEN $2::timestamptz AND $3::timestamptz
       ORDER BY sold_at DESC, order_number LIMIT $6
     ), lines AS (
       SELECT recent.order_number, ((line->>'unitPriceAmount')::numeric * 100)::bigint AS unit_cents,
         (line->>'quantity')::bigint AS quantity
       FROM recent CROSS JOIN LATERAL jsonb_array_elements(recent.facts->'lines') AS line
       WHERE recent.facts->>'status' <> 'cancelled' AND COALESCE((recent.facts->>'refund')::bigint, 0) = 0
     ), orders AS (
       SELECT order_number, sum(unit_cents * quantity) AS total
       FROM lines GROUP BY order_number HAVING min(unit_cents) > 0 AND sum(unit_cents * quantity) <= $7
     )
     SELECT lines.unit_cents::text AS unit_cents, (orders.total - lines.unit_cents)::text AS remaining_cents,
       sum(lines.quantity)::text AS units
     FROM orders JOIN lines USING (order_number)
     WHERE EXISTS (SELECT 1 FROM unnest($4::bigint[], $5::bigint[]) AS wanted(minimum, maximum)
       WHERE lines.unit_cents BETWEEN wanted.minimum AND wanted.maximum)
     GROUP BY lines.unit_cents, orders.total
     ORDER BY lines.unit_cents, orders.total`,
    [
      input.accountId,
      input.since,
      input.asOf,
      input.unitCents.map(({ minimum }) => minimum),
      input.unitCents.map(({ maximum }) => maximum),
      MOST_ORDERS,
      String(Number.MAX_SAFE_INTEGER),
    ],
  );
  return rows.map((row) => ({
    unitCents: Number(row.unit_cents),
    remainingCents: Number(row.remaining_cents),
    units: Number(row.units),
  }));
}

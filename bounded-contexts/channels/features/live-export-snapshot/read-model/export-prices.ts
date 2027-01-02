import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { centsToMoneyAmount, roundRational } from "@chase-sets/primitives/money";

/** TCGplayer's market price of one SKU, in US dollars, as the seller's newest Live export gave it. */
export type LiveExportSkuPrices = Readonly<{
  skuId: string;
  marketAmount: string | null;
  exportedAt: string;
}>;

/**
 * What the newest Live export of the seller's own TCGplayer connection says TCGplayer's prices are. Only that seller
 * may see or price from them. A SKU the newest export does not list is left out rather than read from an older one.
 * Exports taken after `asOf` don't count, so that a preview reads the same export on every page.
 */
export async function readLiveExportPrices(
  db: PgQueryable,
  input: Readonly<{ accountId: string; skuIds: readonly string[]; asOf: string }>,
): Promise<readonly LiveExportSkuPrices[]> {
  if (input.skuIds.length === 0) return [];
  const { rows } = await db.query<{
    external_key: string;
    captured_at: Date;
    market_price: string | null;
  }>(
    `SELECT stored.external_key, newest.captured_at,
       stored.reference_columns->>'TCG Market Price' AS market_price
     FROM channel_connections AS connection
     CROSS JOIN LATERAL (
       SELECT snapshot.snapshot_id, snapshot.captured_at FROM channel_inventory_snapshots AS snapshot
       WHERE snapshot.connection_id = connection.connection_id AND snapshot.surface = 'live'
         AND snapshot.captured_at <= $3::timestamptz
       ORDER BY snapshot.snapshot_generation DESC LIMIT 1
     ) AS newest
     JOIN channel_inventory_snapshot_rows AS stored ON stored.snapshot_id = newest.snapshot_id
       AND stored.external_key = ANY($2::text[])
     WHERE connection.account_id = $1 AND connection.provider_key = 'tcgplayer'
       AND connection.status <> 'disconnected'
     ORDER BY newest.captured_at, newest.snapshot_id, stored.external_key`,
    [input.accountId, input.skuIds.flatMap((skuId) => [skuId, `product:${skuId}`]), input.asOf],
  );
  // With two connections the newer export comes last and stays.
  return [
    ...new Map(
      rows.map((row) => {
        const skuId = row.external_key.replace(/^product:/, "");
        return [
          skuId,
          {
            skuId,
            marketAmount: dollars(row.market_price),
            exportedAt: row.captured_at.toISOString(),
          },
        ] as const;
      }),
    ).values(),
  ];
}

/** The same read, bound to Channels' database by the host that gives it to Pricing. */
export const createLiveExportPriceReader = (db: PgQueryable) => (input: Parameters<typeof readLiveExportPrices>[1]) =>
  readLiveExportPrices(db, input);

/** An export writes up to four decimals. The nearest cent is meant; blank, zero or anything else is no price. */
function dollars(text: string | null): string | null {
  const match = /^(\d{1,8})(?:\.(\d{1,4}))?$/.exec(text?.trim() ?? "");
  if (!match) return null;
  const cents = roundRational(BigInt(match[1]! + (match[2] ?? "").padEnd(4, "0")), 100n, "nearest");
  return cents > 0n ? centsToMoneyAmount(cents) : null;
}

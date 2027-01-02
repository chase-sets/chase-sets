import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { unconfirmedListingsSql } from "../../outbound-sync/read-model/unconfirmed-listings";
import {
  fixableCompositionReasons,
  fixableHolds,
  heldOnPurpose,
  listingToFixReasons,
  type ListingToFixReason,
} from "../domain/reasons";

export type ListingToFix = Readonly<{
  /** Null when the listing is stuck everywhere, not on one channel. */
  connectionId: string | null;
  providerKey: string | null;
  listingId: string;
  title: string | null;
  subtitle: string | null;
  detail: string | null;
  reason: ListingToFixReason;
  since: string;
}>;

export type ListingToFixCount = Readonly<{
  connectionId: string | null;
  providerKey: string | null;
  reason: ListingToFixReason;
  count: number;
}>;

/** What stops a whole connection, said once however many listings wait for it. */
export type ConnectionToFix = Readonly<{
  connectionId: string;
  providerKey: string;
  problem: "sync-not-started" | "sign-in" | "reconnect";
  /** Listings for sale here that wait for it. */
  listings: number;
}>;

export type ListingsToFix = Readonly<{
  connections: readonly ConnectionToFix[];
  /** In stock with a draft listing that was never put on sale. */
  drafts: number;
  /** Every reason there is, whatever the page is filtered by. */
  counts: readonly ListingToFixCount[];
  items: readonly ListingToFix[];
  nextCursor: string | null;
}>;

export type ListingsToFixPlace = Readonly<{
  accountId: string;
  connectionId?: string;
  reason?: ListingToFixReason;
  after?: ListingToFixCursor;
}>;
export type ListingToFixCursor = readonly [rank: number, listingId: string, connectionId: string];

const pageLimit = 50;

/** For sale here, or off sale only because orders on a channel can't be read, which keeps the channels going. */
const wanted = `(fact.listing_status='active' OR (fact.listing_status='paused' AND fact.pause_reason='channel-inbound-dark'))`;

/**
 * Whether the listing `fact` is meant to be sold on a connection, or on any for null: its seller is there, it has stock
 * for that channel, and the channel's settings let it through. Composition stops at a missing product reference before
 * it looks at any of this, so its reasons alone don't tell.
 */
function meantFor(connectionId: string | null): string {
  const onConnection = `AND (allocation.item_id IS NULL OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(allocation.partitions) AS part
          WHERE part->>'channelConnectionId'=${connectionId} AND (part->>'units')::numeric>0))
        AND NOT EXISTS (
          SELECT 1 FROM channels_connection_publication_settings AS settings
          WHERE settings.connection_id=${connectionId} AND (
            settings.excluded_listing_ids ? fact.listing_id
            OR settings.publish_quantity_cap=0
            OR (allocation.item_id IS NULL AND free.units<=settings.low_stock_withhold_units)
            OR settings.category_allowlist='[]'::jsonb
            OR (jsonb_typeof(settings.category_allowlist)='array' AND EXISTS (
              SELECT 1 FROM channels_catalog_item_category_facts AS category
              WHERE category.catalog_item_id=fact.catalog_item_id AND category.assigned
                AND NOT settings.category_allowlist ? category.category_id))))`;
  return `EXISTS (
      SELECT 1 FROM channels_inventory_item_facts AS item
      CROSS JOIN LATERAL (
        SELECT item.total_quantity-COALESCE(SUM(hold.quantity),0) AS units
        FROM channels_inventory_hold_facts AS hold WHERE hold.item_id=item.item_id AND hold.status='active'
      ) AS free
      LEFT JOIN channels_inventory_allocation_facts AS allocation
        ON allocation.item_id=item.item_id AND allocation.account_id=fact.account_id AND allocation.mode='partitioned'
      WHERE item.item_id=fact.inventory_item_id AND free.units>0
        ${connectionId ? onConnection : ""}
    ) AND NOT EXISTS (
      SELECT 1 FROM channels_seller_availability_facts AS away
      WHERE away.account_id=fact.account_id AND away.status<>'available')`;
}

/** The change last wanted takes the listing off the channel. */
const takesDown = "link.last_desired_intent='delist'";

const connections = `connection AS (
    SELECT connection_id,provider_key FROM channels_connection_facts
    WHERE account_id=$1 AND status IN ('active','paused')
  )`;

// Every source is read where it is kept, so a row is gone as soon as its cause is.
const toFix = `${connections}, ${unconfirmedListingsSql}, found AS (
    SELECT link.connection_id,connection.provider_key,link.listing_id,coded.reason,link.updated_at AS since
    FROM connection
    JOIN channels_channel_listing_links AS link ON link.connection_id=connection.connection_id
    JOIN channels_listing_publication_facts AS fact ON fact.listing_id=link.listing_id AND fact.account_id=$1
    CROSS JOIN LATERAL (
      -- A listing that was already on the channel is taken down for the same reasons, and then has no block of its own.
      SELECT CASE WHEN link.publish_state='blocked' THEN link.blocking_reason_codes
        WHEN link.publish_state IN ('pending','delisted') AND ${takesDown}
          THEN link.last_desired_payload->'delist'->'delistReasons' END AS codes
    ) AS held
    CROSS JOIN LATERAL (
      SELECT known.reason FROM unnest($4::text[],$5::text[]) AS known(code,reason)
      WHERE held.codes ? known.code ORDER BY array_position($3::text[],known.reason) LIMIT 1
    ) AS coded
    WHERE ${wanted} AND NOT (link.publish_state='blocked' AND held.codes ?| $6::text[])
      AND (link.external_listing_id IS NOT NULL OR connection.provider_key<>'ebay')
      AND ${meantFor("link.connection_id")}
    UNION ALL
    SELECT link.connection_id,connection.provider_key,link.listing_id,
      CASE WHEN ${takesDown} THEN 'not-removed'
        WHEN link.failure_reason='outcome-unknown' THEN 'result-unknown' ELSE 'change-failed' END,link.updated_at
    FROM connection
    JOIN channels_channel_listing_links AS link ON link.connection_id=connection.connection_id
    JOIN channels_listing_publication_facts AS fact ON fact.listing_id=link.listing_id AND fact.account_id=$1
    WHERE link.publish_state='failed'
      AND NOT (link.failure_reason='outcome-unknown' AND connection.provider_key='tcgplayer')
      AND (${takesDown} OR link.failure_reason='outcome-unknown' OR (${wanted} AND ${meantFor("link.connection_id")}))
    UNION ALL
    SELECT unconfirmed.connection_id,connection.provider_key,unconfirmed.listing_id,
      CASE WHEN ${takesDown} THEN 'not-removed' ELSE 'result-unknown' END,unconfirmed.blocked_at
    FROM connection JOIN unconfirmed ON unconfirmed.connection_id=connection.connection_id
    LEFT JOIN channels_channel_listing_links AS link
      ON link.connection_id=unconfirmed.connection_id AND link.listing_id=unconfirmed.listing_id
    UNION ALL
    SELECT operation.connection_id,connection.provider_key,operation.listing_id,held.reason,operation.enqueued_at
    FROM connection
    JOIN channel_outbound_operations AS operation ON operation.connection_id=connection.connection_id
      AND operation.status='pending'
    JOIN unnest($7::text[],$8::text[]) AS held(code,reason) ON held.code=operation.last_rejection_code
    JOIN channels_listing_publication_facts AS fact ON fact.listing_id=operation.listing_id AND fact.account_id=$1
    -- Taking a listing down matters whatever its state here, and one that is already gone needs nothing.
    WHERE CASE WHEN operation.operation_kind='delist' THEN held.code IN ('staged-pending','staged-duplicate')
      ELSE ${wanted} AND ${meantFor("operation.connection_id")} END
    UNION ALL
    SELECT NULL,NULL,fact.listing_id,'no-market-price',fact.updated_at
    FROM channels_listing_publication_facts AS fact
    WHERE fact.account_id=$1 AND fact.listing_status='paused' AND fact.pause_reason='policy-input-missing'
      AND ${meantFor(null)}
  ), worst AS (
    SELECT DISTINCT ON (listing_id,connection_id) connection_id,provider_key,listing_id,reason,since,
      array_position($3::text[],reason) AS rank
    FROM found ORDER BY listing_id,connection_id,rank,since
  )`;

/** The listings of one seller that are stuck on a channel for something the seller can fix. */
export async function readListingsToFix(db: PgQueryable, place: ListingsToFixPlace): Promise<ListingsToFix> {
  const shared = [
    place.accountId,
    null,
    listingToFixReasons,
    fixableCompositionReasons.map(([code]) => code),
    fixableCompositionReasons.map(([, reason]) => reason),
    heldOnPurpose,
    fixableHolds.map(([code]) => code),
    fixableHolds.map(([, reason]) => reason),
  ];
  const [stopped, drafts, counts, page] = await Promise.all([
    readStoppedConnections(db, place.accountId),
    db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM channels_listing_publication_facts AS fact
       JOIN channels_inventory_item_facts AS item ON item.item_id=fact.inventory_item_id AND item.account_id=fact.account_id
       WHERE fact.account_id=$1 AND fact.listing_status='draft' AND item.total_quantity>0`,
      [place.accountId],
    ),
    db.query<{ connection_id: string | null; provider_key: string | null; reason: ListingToFixReason; count: number }>(
      `WITH ${toFix}
       SELECT connection_id,provider_key,reason,count(*)::int AS count FROM worst
       GROUP BY connection_id,provider_key,reason,rank ORDER BY rank,provider_key,connection_id`,
      shared,
    ),
    db.query<{
      connection_id: string | null;
      provider_key: string | null;
      listing_id: string;
      item_title: string | null;
      item_subtitle: string | null;
      product_summary: string | null;
      reason: ListingToFixReason;
      since: Date | string;
      rank: number;
    }>(
      `WITH ${toFix}
       SELECT worst.*,fact.item_title,fact.item_subtitle,fact.product_summary FROM worst
       LEFT JOIN channels_listing_publication_facts AS fact ON fact.listing_id=worst.listing_id
       WHERE ($9::text IS NULL OR worst.connection_id=$9) AND ($10::text IS NULL OR worst.reason=$10)
         AND ($11::int IS NULL OR (worst.rank,worst.listing_id,COALESCE(worst.connection_id,''))>($11,$12,$13))
       ORDER BY worst.rank,worst.listing_id,COALESCE(worst.connection_id,'') LIMIT $14`,
      [
        ...shared,
        place.connectionId ?? null,
        place.reason ?? null,
        place.after?.[0] ?? null,
        place.after?.[1] ?? null,
        place.after?.[2] ?? null,
        pageLimit + 1,
      ],
    ),
  ]);
  const shown = page.rows.slice(0, pageLimit);
  const last = page.rows.length > pageLimit ? shown.at(-1) : undefined;
  return {
    connections: stopped,
    drafts: drafts.rows[0]?.count ?? 0,
    counts: counts.rows.map((row) => ({
      connectionId: row.connection_id,
      providerKey: row.provider_key,
      reason: row.reason,
      count: row.count,
    })),
    items: shown.map((row) => ({
      connectionId: row.connection_id,
      providerKey: row.provider_key,
      listingId: row.listing_id,
      title: row.item_title,
      subtitle: row.item_subtitle,
      detail: row.product_summary,
      reason: row.reason,
      since: new Date(row.since).toISOString(),
    })),
    nextCursor: last ? writeListingToFixCursor([last.rank, last.listing_id, last.connection_id ?? ""]) : null,
  };
}

async function readStoppedConnections(db: PgQueryable, accountId: string): Promise<readonly ConnectionToFix[]> {
  const { rows } = await db.query<{
    connection_id: string;
    provider_key: string;
    problem: ConnectionToFix["problem"];
    listings: number;
  }>(
    `WITH ${connections}
     SELECT connection.connection_id,connection.provider_key,'sync-not-started' AS problem,
       (SELECT count(*)::int FROM channels_channel_listing_links AS link
        JOIN channels_listing_publication_facts AS fact ON fact.listing_id=link.listing_id
        WHERE link.connection_id=connection.connection_id AND link.publish_state='blocked'
          AND link.blocking_reason_codes ? 'publication-settings-missing' AND ${wanted}
          AND ${meantFor("link.connection_id")}) AS listings
     FROM connection
     WHERE NOT EXISTS (SELECT 1 FROM channels_connection_publication_settings AS settings
       WHERE settings.connection_id=connection.connection_id)
     UNION ALL
     SELECT connection.connection_id,connection.provider_key,
       CASE operation.last_rejection_code WHEN 'staged-signIn' THEN 'sign-in' ELSE 'reconnect' END,
       count(DISTINCT operation.listing_id)::int
     FROM connection JOIN channel_outbound_operations AS operation ON operation.connection_id=connection.connection_id
     WHERE operation.status='pending' AND operation.last_rejection_code IN ('staged-signIn','staged-session')
     GROUP BY connection.connection_id,connection.provider_key,operation.last_rejection_code
     ORDER BY provider_key,connection_id,problem`,
    [accountId],
  );
  return rows.map((row) => ({
    connectionId: row.connection_id,
    providerKey: row.provider_key,
    problem: row.problem,
    listings: row.listings,
  }));
}

function writeListingToFixCursor(cursor: ListingToFixCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/** Null for anything this read didn't write. */
export function readListingToFixCursor(text: string): ListingToFixCursor | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 3) return null;
    const [rank, listingId, connectionId] = value as unknown[];
    const known = Number.isInteger(rank) && Number(rank) >= 1 && Number(rank) <= listingToFixReasons.length;
    if (!known || !isPlainId(listingId) || !isPlainId(connectionId)) return null;
    return [Number(rank), listingId, connectionId];
  } catch {
    return null;
  }
}

function isPlainId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && !value.includes("\u0000");
}

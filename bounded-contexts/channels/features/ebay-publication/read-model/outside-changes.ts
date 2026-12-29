import type { BcRetentionExemption, BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { parseGlobalPosition } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import type { EnqueueOutboundOperation, OutboundOperationPayload } from "../../outbound-sync/domain/contracts";
import { ebayListingLooks, type EbayListingValues, type EbayListingVerdict } from "../domain/outside-changes";
import { weighEbaySales } from "../domain/stock";

/**
 * When each managed eBay listing is looked at next, and what the last look found. The row goes with the sale link, so
 * disconnecting eBay or closing the account clears it.
 */
export const ebayListingLookMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261228_channels_ebay_listing_looks",
    description: "Compare managed eBay listings with Chase Sets and keep what someone changed on eBay.",
    statements: [
      // `answer` belongs to exactly this finding. `end_seen_at` is the seller's answer to a listing that ended.
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_looks (
  connection_id text NOT NULL, external_listing_id text NOT NULL, variation text NOT NULL,
  due_at timestamptz NOT NULL DEFAULT now(), compared_at timestamptz,
  finding text CHECK (finding ~ '^[a-f0-9]{64}$'), found_at timestamptz, confirmed boolean NOT NULL DEFAULT false,
  answer text CHECK (answer IN ('keep','restore')), wanted_hash text, observed jsonb, wanted jsonb, end_seen_at timestamptz,
  PRIMARY KEY (connection_id, external_listing_id, variation),
  FOREIGN KEY (connection_id, external_listing_id, variation) REFERENCES channels_ebay_sale_links ON DELETE CASCADE,
  CHECK ((finding IS NULL)=(found_at IS NULL)), CHECK (finding IS NOT NULL OR (NOT confirmed AND answer IS NULL)),
  CHECK ((observed IS NULL)=(wanted IS NULL) AND (observed IS NULL)=(wanted_hash IS NULL)), CHECK (finding IS NOT NULL OR observed IS NULL)
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_looks_due_idx ON channels_ebay_listing_looks(due_at)`,
    ],
  },
];

export const ebayListingLookRetentionExemptions: readonly BcRetentionExemption[] = [
  {
    tableName: "channels_ebay_listing_looks",
    owner: "channels",
    reason: "One row per managed eBay listing says what the last look at it found. It is deleted with the sale link.",
  },
];

export type EbayListingKey = Readonly<{ connectionId: string; externalListingId: string; variation: string }>;
const parameters = (key: EbayListingKey) => [key.connectionId, key.externalListingId, key.variation];
const keySql = "connection_id=$1 AND external_listing_id=$2 AND variation=$3";
const seconds = (ms: number) => ms / 1000;

/** The listing link of a sale link. Both name the same eBay listing while Chase Sets manages it. */
const managedLinkSql = `JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL`;
const beingSentSql = `EXISTS (SELECT 1 FROM channel_outbound_operations operation
  WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
    AND operation.status IN ('pending','in-flight'))`;
const sameListingSql = `look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation`;

/** Starts looking at listings that became managed since the last pass. */
export async function followManagedEbayListings(db: PgQueryable) {
  await db.query(
    `INSERT INTO channels_ebay_listing_looks(connection_id,external_listing_id,variation)
     SELECT sale.connection_id,sale.external_listing_id,sale.variation FROM channels_ebay_sale_links sale
     WHERE sale.ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_looks look WHERE ${sameListingSql})
     ON CONFLICT DO NOTHING`,
  );
}

/** The listings of one seller to look at now. A pass that dies leaves them for their next regular look. */
export async function claimEbayListingLooks(db: PgQueryable, environment: ChannelEnvironment) {
  const { rows } = await db.query<EbayListingKey & { accountId: string }>(
    `WITH due AS (
       SELECT look.connection_id,look.external_listing_id,look.variation,look.due_at,sale.account_id
       FROM channels_ebay_listing_looks look JOIN channels_ebay_sale_links sale ON ${sameListingSql}
       ${managedLinkSql} AND link.publish_state IN ('published','failed','delisted')
       JOIN channel_connections connection ON connection.connection_id=sale.connection_id
         AND connection.provider_key='ebay' AND connection.environment=$1 AND connection.status='active'
       WHERE look.due_at<=now()),
     picked AS (SELECT * FROM due WHERE connection_id=(SELECT connection_id FROM due ORDER BY due_at,connection_id LIMIT 1)
       ORDER BY due_at,external_listing_id,variation LIMIT $2)
     UPDATE channels_ebay_listing_looks look SET due_at=now()+make_interval(secs=>$3) FROM picked
     WHERE look.connection_id=picked.connection_id AND look.external_listing_id=picked.external_listing_id
       AND look.variation=picked.variation AND look.due_at<=now()
     RETURNING look.connection_id AS "connectionId",look.external_listing_id AS "externalListingId",look.variation,
       picked.account_id AS "accountId"`,
    [environment, ebayListingLooks.perPass, seconds(ebayListingLooks.everyMs)],
  );
  return rows;
}

export async function lookAgainIn(db: PgQueryable, key: EbayListingKey, ms: number) {
  await db.query(`UPDATE channels_ebay_listing_looks SET due_at=now()+make_interval(secs=>$4) WHERE ${keySql}`, [
    ...parameters(key),
    seconds(ms),
  ]);
}

/** Leaves one seller's listings alone for a while. */
export async function pauseEbayListingLooks(db: PgQueryable, connectionId: string, ms: number) {
  await db.query(
    `UPDATE channels_ebay_listing_looks SET due_at=greatest(due_at,now()+make_interval(secs=>$2)) WHERE connection_id=$1`,
    [connectionId, seconds(ms)],
  );
}

export type EbayListingLook = EbayListingKey &
  Readonly<{
    accountId: string;
    listingId: string;
    inventoryItemId: string;
    channelListingId: string;
    externalOfferId: string;
    /** A change is on its way to eBay, so what eBay shows now says nothing. */
    busy: boolean;
    sent: boolean;
    /** What Chase Sets last wanted on eBay, ready to be sent again. */
    desired: EnqueueOutboundOperation | null;
  }>;

type LookRow = Omit<EbayListingLook, "desired"> & {
  payload: (Record<string, unknown> & { intent: string }) | null;
  eventId: string | null;
  streamId: string | null;
  streamVersion: string | null;
  globalPosition: string | null;
  occurredAt: Date | null;
};

export async function readEbayListingLook(db: PgQueryable, key: EbayListingKey): Promise<EbayListingLook | null> {
  const { rows } = await db.query<LookRow>(
    `SELECT sale.connection_id AS "connectionId",sale.external_listing_id AS "externalListingId",sale.variation,
       sale.account_id AS "accountId",sale.listing_id AS "listingId",sale.inventory_item_id AS "inventoryItemId",
       link.channel_listing_id AS "channelListingId",link.external_offer_id AS "externalOfferId",
       ${beingSentSql} AS busy,link.publish_state IN ('published','delisted') AS sent,
       CASE WHEN link.last_desired_state_hash IS NOT NULL THEN link.last_desired_payload END AS payload,
       event.event_id AS "eventId",event.stream_id AS "streamId",event.stream_version::text AS "streamVersion",
       event.global_position::text AS "globalPosition",event.occurred_at AS "occurredAt"
     FROM channels_ebay_sale_links sale ${managedLinkSql}
     LEFT JOIN event_store_events event ON event.stream_id='channels.channel-listing-'||link.channel_listing_id
       AND event.stream_version=link.last_desired_state_sequence
       AND event.event_type='channels.channel-listing.desired-state-changed'
     WHERE sale.connection_id=$1 AND sale.external_listing_id=$2 AND sale.variation=$3`,
    parameters(key),
  );
  const row = rows[0];
  if (!row) return null;
  const { payload, eventId, streamId, streamVersion, globalPosition, occurredAt, ...look } = row;
  const desired: EnqueueOutboundOperation | null =
    payload && eventId && streamId && globalPosition && occurredAt
      ? {
          connectionId: look.connectionId,
          channelListingId: look.channelListingId,
          listingId: look.listingId,
          operationKind: payload.intent as EnqueueOutboundOperation["operationKind"],
          listingRevision: Number(payload.listingRevision),
          desiredStateSequence: Number(payload.desiredStateSequence),
          desiredStateHash: String(payload.desiredStateHash),
          // The event's own contents; queuing it checks them again.
          payload: (payload.intent === "delist"
            ? { kind: "delist", delist: payload.delist }
            : { kind: "draft", draft: payload.draft }) as OutboundOperationPayload,
          envelope: {
            sourceEventId: eventId,
            sourceStreamId: streamId,
            sourceStreamVersion: Number(streamVersion),
            sourceGlobalPosition: parseGlobalPosition(globalPosition),
            sourceOccurredAt: occurredAt.toISOString(),
          },
        }
      : null;
  return { ...look, desired };
}

/** The weighing of `recordEbaySoldCount`, without changing what it keeps. */
export async function readEbaySales(db: PgQueryable, key: EbayListingKey, sold: number | null) {
  const { rows } = await db.query<{
    base: number;
    unexplained: number | null;
    since: Date | null;
    counted: number;
    open: number;
    earlier: number;
    now: Date;
  }>(
    `SELECT sale.sold_base AS base,sale.unexplained,sale.unexplained_since AS since,line.*,now() AS now
     FROM channels_ebay_sale_links sale CROSS JOIN LATERAL (
       SELECT coalesce(sum(quantity) FILTER (WHERE later AND dealt_with AND variation IS NOT NULL),0)::int AS counted,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE later AND NOT dealt_with),0)::int AS open,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE NOT later AND NOT dealt_with),0)::int AS earlier
       FROM (SELECT quantity,variation,sold_at>=coalesce(sale.sold_from,sale.sales_from) AS later,
           checked_at IS NOT NULL OR state='recorded' AS dealt_with
         FROM channels_ebay_order_lines WHERE connection_id=$1 AND external_listing_id=$2
           AND (variation=$3 OR variation IS NULL) AND NOT cancelled) found) line
     WHERE sale.connection_id=$1 AND sale.external_listing_id=$2 AND sale.variation=$3 AND sale.ended_at IS NULL`,
    parameters(key),
  );
  const row = rows[0];
  if (!row) return null;
  const { unread, known } = weighEbaySales(
    {
      base: row.base,
      counted: row.counted,
      open: row.open,
      unexplained: row.unexplained && row.since ? { quantity: row.unexplained, since: row.since } : null,
    },
    sold,
    row.now,
  );
  return { unread: unread + row.earlier, known };
}

const nothingFound = `finding=NULL,found_at=NULL,confirmed=false,answer=NULL,wanted_hash=NULL,observed=NULL,wanted=NULL`;

/**
 * Keeps what a look found. True once two looks in a row found the same, which is when anyone is told: a change on its
 * way in either direction looks like someone else's until it arrives.
 */
export async function keepEbayListingLook(
  db: PgQueryable,
  key: EbayListingKey,
  verdict: EbayListingVerdict,
  wantedHash: string | null,
): Promise<boolean> {
  if (verdict.kind === "unclear") return false;
  if (verdict.kind === "same") {
    await db.query(
      `UPDATE channels_ebay_listing_looks SET compared_at=now(),${nothingFound} WHERE ${keySql}`,
      parameters(key),
    );
    return false;
  }
  const values = verdict.kind === "different" ? [wantedHash, verdict.observed, verdict.wanted] : [null, null, null];
  // Sent again and still different: a new finding.
  const again = "(finding IS NOT DISTINCT FROM $4 AND answer IS DISTINCT FROM 'restore')";
  const { rows } = await db.query<{ confirmed: boolean }>(
    `UPDATE channels_ebay_listing_looks SET compared_at=now(),finding=$4,wanted_hash=$5,observed=$6::jsonb,wanted=$7::jsonb,
       found_at=CASE WHEN ${again} THEN found_at ELSE now() END,confirmed=${again},
       answer=CASE WHEN ${again} THEN answer END,
       due_at=CASE WHEN ${again} THEN due_at ELSE now()+make_interval(secs=>$8) END
     WHERE ${keySql} RETURNING confirmed`,
    [
      ...parameters(key),
      verdict.fingerprint,
      ...values.map((value) => (value && typeof value === "object" ? JSON.stringify(value) : value)),
      seconds(ebayListingLooks.againMs),
    ],
  );
  return rows[0]?.confirmed ?? false;
}

export async function forgetEbayListingFinding(db: PgQueryable, key: EbayListingKey) {
  await db.query(`UPDATE channels_ebay_listing_looks SET ${nothingFound} WHERE ${keySql}`, parameters(key));
}

const sellerConnectionSql = `JOIN channel_connections connection ON connection.connection_id=sale.connection_id
  AND connection.account_id=sale.account_id AND connection.provider_key='ebay' AND connection.status<>'disconnected'`;

/** Differences that wait for the seller. One whose listing changed here since waits for the next look instead. */
const openDifferencesSql = `FROM channels_ebay_sale_links sale ${sellerConnectionSql} ${managedLinkSql}
  JOIN channels_ebay_listing_looks look ON ${sameListingSql} AND look.confirmed AND look.answer IS NULL
    AND look.wanted_hash=link.last_desired_state_hash AND NOT ${beingSentSql}`;

/** Listings that ended on eBay while the seller still sells them here. Listing one again answers it too. */
const openEndsSql = `FROM channels_ebay_sale_links sale ${sellerConnectionSql}
  JOIN channels_listing_publication_facts listing ON listing.listing_id=sale.listing_id
    AND listing.account_id=sale.account_id AND listing.listing_status='active'
  LEFT JOIN channels_ebay_listing_looks look ON ${sameListingSql}`;
const openEndSql = `sale.ended_at>now()-interval '${seconds(ebayListingLooks.endedShownMs)} seconds'
  AND (look.end_seen_at IS NULL OR look.end_seen_at<sale.ended_at)
  AND NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links newer WHERE newer.connection_id=sale.connection_id
    AND newer.listing_id=sale.listing_id AND (newer.ended_at IS NULL OR newer.ended_at>sale.ended_at))`;

/** Everything on one account's eBay connections that waits for the seller. `account` is a SQL parameter. */
export const openEbayListingChangesSql = (account: string) =>
  `SELECT sale.connection_id,look.found_at AS opened_at ${openDifferencesSql} WHERE sale.account_id=${account}
   UNION ALL SELECT sale.connection_id,sale.ended_at ${openEndsSql} WHERE sale.account_id=${account} AND ${openEndSql}`;

type Connection = Readonly<{ accountId: string; connectionId: string }>;

/** The seller's eBay connection and how current its looks are. Null for another channel's connection. */
export async function readEbayComparison(db: PgQueryable, target: Connection) {
  const { rows } = await db.query<{ comparedAt: Date | null; incomplete: boolean }>(
    `SELECT max(look.compared_at) AS "comparedAt",coalesce(bool_or(link.publish_state IN ('published','delisted')
         AND (look.compared_at IS NULL OR look.compared_at<now()-make_interval(secs=>$3))),false) AS incomplete
     FROM channel_connections connection
     LEFT JOIN (channels_ebay_sale_links sale ${managedLinkSql}
       LEFT JOIN channels_ebay_listing_looks look ON ${sameListingSql}) ON sale.connection_id=connection.connection_id
     WHERE connection.account_id=$1 AND connection.connection_id=$2 AND connection.provider_key='ebay'
       AND connection.status<>'disconnected' GROUP BY connection.connection_id`,
    [target.accountId, target.connectionId, seconds(ebayListingLooks.staleMs)],
  );
  return rows[0] ?? null;
}

type Named = Readonly<{ channelListingId: string; title: string | null; detail: string | null; total: number }>;
const detailSql = `nullif(concat_ws(' · ',nullif(listing.item_subtitle,''),nullif(listing.product_summary,'')),'') AS detail`;

export async function readEbayDifferences(db: PgQueryable, target: Connection, limit: number) {
  const { rows } = await db.query<
    Named & {
      listingId: string;
      finding: string;
      wantedHash: string;
      observed: EbayListingValues;
      wanted: EbayListingValues;
    }
  >(
    `SELECT link.channel_listing_id AS "channelListingId",sale.listing_id AS "listingId",look.finding,
       look.wanted_hash AS "wantedHash",look.observed,look.wanted,listing.item_title AS title,${detailSql},
       count(*) OVER ()::int AS total
     ${openDifferencesSql}
     LEFT JOIN channels_listing_publication_facts listing ON listing.listing_id=sale.listing_id
       AND listing.account_id=sale.account_id
     WHERE sale.account_id=$1 AND sale.connection_id=$2
     ORDER BY (look.observed->>'quantity')::bigint<=(look.wanted->>'quantity')::bigint,
       listing.item_title NULLS LAST,link.channel_listing_id LIMIT $3`,
    [target.accountId, target.connectionId, limit],
  );
  return rows;
}

export async function readEndedEbayListings(
  db: PgQueryable,
  target: Connection,
  limit: number,
  listingIds: readonly string[] | null = null,
) {
  const { rows } = await db.query<
    Omit<Named, "channelListingId"> & EbayListingKey & Readonly<{ listingId: string; endedAt: Date }>
  >(
    `SELECT sale.connection_id AS "connectionId",sale.external_listing_id AS "externalListingId",sale.variation,
       sale.listing_id AS "listingId",sale.ended_at AS "endedAt",listing.item_title AS title,${detailSql},
       count(*) OVER ()::int AS total
     ${openEndsSql}
     WHERE sale.account_id=$1 AND sale.connection_id=$2 AND ${openEndSql}
       AND ($4::text[] IS NULL OR sale.listing_id=ANY($4))
     ORDER BY sale.ended_at DESC,sale.listing_id LIMIT $3`,
    [target.accountId, target.connectionId, limit, listingIds],
  );
  return rows;
}

/** The seller has seen that this listing ended. */
export async function acknowledgeEbayListingEnd(db: PgQueryable, key: EbayListingKey) {
  await db.query(
    `INSERT INTO channels_ebay_listing_looks(connection_id,external_listing_id,variation,end_seen_at)
     VALUES($1,$2,$3,now()) ON CONFLICT(connection_id,external_listing_id,variation) DO UPDATE SET end_seen_at=now()`,
    parameters(key),
  );
}

/** Whether the finding the seller answered is still the one Chase Sets has, and what they said to it before. */
export async function findEbayDifference(
  db: PgQueryable,
  target: Connection,
  difference: Readonly<{ channelListingId: string; finding: string; wantedHash: string }>,
) {
  const { rows } = await db.query<EbayListingKey & { answer: "keep" | "restore" | null; foundAt: string }>(
    `SELECT sale.connection_id AS "connectionId",sale.external_listing_id AS "externalListingId",sale.variation,
       look.answer,look.found_at::text AS "foundAt"
     FROM channels_ebay_sale_links sale ${sellerConnectionSql} ${managedLinkSql}
     JOIN channels_ebay_listing_looks look ON ${sameListingSql} AND look.confirmed
       AND look.wanted_hash=link.last_desired_state_hash
     WHERE sale.account_id=$1 AND sale.connection_id=$2 AND link.channel_listing_id=$3 AND look.finding=$4
       AND look.wanted_hash=$5`,
    [target.accountId, target.connectionId, difference.channelListingId, difference.finding, difference.wantedHash],
  );
  return rows[0] ?? null;
}

/** False when a look found something else in the meantime. */
export async function answerEbayDifference(
  db: PgQueryable,
  key: EbayListingKey,
  finding: string,
  answer: "keep" | "restore",
) {
  const { rowCount } = await db.query(
    `UPDATE channels_ebay_listing_looks SET answer=$5,
       due_at=CASE WHEN $5='restore' THEN now()+make_interval(secs=>$6) ELSE due_at END
     WHERE ${keySql} AND finding=$4 AND confirmed`,
    [...parameters(key), finding, answer, seconds(ebayListingLooks.againMs)],
  );
  return rowCount === 1;
}

import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ListingDifference, ListingDifferences } from "../domain/contracts";
import { LISTING_DIFFERENCE_LIMIT, listingDifferenceKey, type ComparedValues } from "../domain/differences";
import { SNAPSHOT_AGE_MEMBER_ID } from "../domain/snapshot-age";

/**
 * Whether an open channel edit (`member` of `run`) no longer waits on the seller: they answered it after the run
 * that found it, or a newer change to that listing is already on its way to the channel.
 */
const answeredEditSql = `(member->>'kind'='foreign-edit' AND (
    EXISTS (SELECT 1 FROM channel_drift_decisions AS decision
      WHERE decision.connection_id=run.connection_id AND decision.channel_listing_id=substr(member->>'identity',9)
        AND decision.revision>(member->>'decisionRevision')::bigint)
    OR EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='pending')
    OR EXISTS (SELECT 1 FROM channel_outbound_operations AS operation
      WHERE operation.connection_id=run.connection_id AND operation.channel_listing_id=substr(member->>'identity',9)
        AND operation.status='in-flight')))`;

/** Listings that need a look: open channel edits and structural differences, never the snapshot's own age. */
export const openDifferenceMemberSql = `member->>'settlement'='open' AND member->>'kind' IN ('foreign-edit','structural')
          AND member->>'identity'<>'${SNAPSHOT_AGE_MEMBER_ID}' AND NOT ${answeredEditSql}`;

export async function readListingDifferences(
  db: PgQueryable,
  input: Readonly<{ accountId: string; connectionId: string }>,
): Promise<ListingDifferences | null> {
  const source = await db.query<{ provider_key: string; compared_at: Date | string | null; other_count: number }>(
    `SELECT connection.provider_key,run.updated_at AS compared_at,
       (SELECT count(*)::int FROM jsonb_array_elements(run.drift_generation->'members') AS member
        WHERE ${openDifferenceMemberSql} AND member->>'kind'='structural') AS other_count
     FROM channel_connections AS connection
     LEFT JOIN channel_reconciliation_state AS run
       ON run.connection_id=connection.connection_id AND run.account_id=connection.account_id AND run.generation>0
     WHERE connection.account_id=$1 AND connection.connection_id=$2 AND connection.status<>'disconnected'`,
    [input.accountId, input.connectionId],
  );
  const connection = source.rows[0];
  if (!connection) return null;
  const listings = await db.query<{
    channel_listing_id: string;
    decision_revision: string;
    observed_fingerprint: string;
    expected_material_fingerprint: string;
    compared_values: ComparedValues;
    item_title: string | null;
    item_subtitle: string | null;
    product_summary: string | null;
    total: number;
  }>(
    `SELECT item.channel_listing_id,member->>'decisionRevision' AS decision_revision,item.observed_fingerprint,
       item.expected_material_fingerprint,item.compared_values,listing.item_title,listing.item_subtitle,
       listing.product_summary,count(*) OVER ()::int AS total
     FROM channel_reconciliation_state AS run
     CROSS JOIN LATERAL jsonb_array_elements(run.drift_generation->'members') AS member
     JOIN channel_reconciliation_items AS item ON item.connection_id=run.connection_id
       AND item.channel_listing_id=substr(member->>'identity',9) AND item.classification='foreign-edit'
       AND item.observed_fingerprint=member->>'observedFingerprint'
       AND item.expected_material_fingerprint=member->>'expectedFingerprint'
     JOIN channels_channel_listing_links AS link ON link.channel_listing_id=item.channel_listing_id
       AND link.connection_id=item.connection_id AND link.last_desired_state_hash=item.expected_material_fingerprint
     LEFT JOIN channels_listing_publication_facts AS listing
       ON listing.listing_id=item.listing_id AND listing.account_id=run.account_id
     WHERE run.account_id=$1 AND run.connection_id=$2 AND item.compared_values IS NOT NULL
       AND ${openDifferenceMemberSql} AND member->>'kind'='foreign-edit' AND member->>'identity' LIKE 'listing:%'
     ORDER BY (item.compared_values#>>'{observed,quantity}')::bigint<(item.compared_values#>>'{expected,quantity}')::bigint,
       listing.item_title NULLS LAST,item.channel_listing_id
     LIMIT $3`,
    [input.accountId, input.connectionId, LISTING_DIFFERENCE_LIMIT],
  );
  return {
    providerKey: connection.provider_key,
    comparedAt: connection.compared_at === null ? null : new Date(connection.compared_at).toISOString(),
    total: listings.rows[0]?.total ?? 0,
    otherCount: connection.other_count,
    rows: listings.rows.map(
      (row): ListingDifference => ({
        key: listingDifferenceKey({
          channelListingId: row.channel_listing_id,
          decisionRevision: Number(row.decision_revision),
          observedFingerprint: row.observed_fingerprint,
          expectedMaterialFingerprint: row.expected_material_fingerprint,
        }),
        title: row.item_title,
        detail: [row.item_subtitle, row.product_summary].filter(Boolean).join(" · ") || null,
        currency: row.compared_values.observed.currency,
        onChannel: side(row.compared_values.observed),
        inChaseSets: side(row.compared_values.expected),
        maybeSold: row.compared_values.observed.quantity < row.compared_values.expected.quantity,
      }),
    ),
  };
}

function side(value: ComparedValues["observed"]): ListingDifference["onChannel"] {
  return { price: (value.amountMinor / 100).toFixed(2), quantity: value.quantity };
}

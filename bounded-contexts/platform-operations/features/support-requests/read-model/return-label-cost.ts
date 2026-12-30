import { createCheckpointKey, projectionGroupRowsIncompleteSql } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const returnLabelSourceProjection = "support-return-label-source-projection";
export const returnLabelSourceCheckpointKey = createCheckpointKey({
  projectionName: returnLabelSourceProjection,
  sourceContextName: "fulfillment",
  subscriptionVersion: 1,
});

/**
 * The postage of a case's return label that comes off the buyer's refund, in cents: zero when the buyer does not pay
 * for the label or none was bought. A voided label still counts, because these rows do not say whether the carrier
 * gave the postage back. "unknown" while the rows can miss a label: before their first replay, during a rebuild,
 * after a crash emptied them, or while a return that can be this case's is stopped at an event. One statement, so
 * the rows and their state are read together.
 */
export async function getBuyerReturnLabelCents(db: PgQueryable, supportRequestId: string): Promise<number | "unknown"> {
  const result = await db.query<{ label_cents: number; label_unknown: boolean }>(
    `SELECT
       CASE WHEN label.cost_payer = 'buyer' THEN COALESCE(label.postage_amount_cents, 0) ELSE 0 END AS label_cents,
       ${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })}
       OR EXISTS (
         SELECT 1
         FROM event_projection_blocked_streams AS stopped
         WHERE stopped.projection_key = ANY($4::text[])
           AND stopped.state IN ('blocked', 'retrying')
           AND (label.return_shipment_id IS NULL
             OR stopped.stream_id = 'fulfillment.return-shipment-' || label.return_shipment_id)
       ) AS label_unknown
     FROM (SELECT 1) AS one
     LEFT JOIN support_return_label_sources AS label ON label.support_request_id = $1`,
    [supportRequestId, "platform-operations", returnLabelSourceProjection, [returnLabelSourceCheckpointKey]],
  );
  const row = result.rows[0];
  if (!row) throw new Error("The return label cost read returned no row.");
  return row.label_unknown ? "unknown" : row.label_cents;
}

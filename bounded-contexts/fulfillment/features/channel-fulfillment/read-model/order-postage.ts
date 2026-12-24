import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { channelFulfillmentRecordId } from "../domain/record";

type LabelRow = { lead: string; orders: string[] | null; cents: number };

/** An order's part of a label's price. The cents that do not divide go to the package's first orders. */
export function postageShare(cents: number, orders: number, position: number): number {
  return Math.floor(cents / orders) + (position < cents % orders ? 1 : 0);
}

/**
 * What each order paid for the postage bought here, in US cents and in the order asked. One label for
 * several orders is split evenly. Null when no real label stands for the order: none was bought here,
 * it was a test, or it was voided.
 */
export async function readOrderPostage(
  db: PgQueryable,
  input: Readonly<{
    tenantId: string;
    accountId: string;
    orders: readonly Readonly<{ connectionId: string; providerKey: string; externalOrderReference: string }>[];
  }>,
): Promise<readonly (number | null)[]> {
  if (!input.orders.length) return [];
  const ids = input.orders.map((order) => channelFulfillmentRecordId({ ...order, accountId: input.accountId }));
  // The statuses are the ones a purchase or a combined order's hold can stand in, and match the index.
  const { rows } = await db.query<LabelRow>(
    `SELECT label.subject_id AS lead, label.request_json->'orders' AS orders,
            COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents')::int AS cents
       FROM (SELECT DISTINCT COALESCE(request_json->>'combinedInto', subject_id) AS lead
               FROM fulfillment_postage_label_operations
              WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
                AND operation_kind='purchase-usps-label' AND subject_id=ANY($3::text[])
                AND status IN ('reserved','effect-applied')) AS held
       JOIN fulfillment_postage_label_operations label
         ON label.tenant_id=$1 AND label.seller_account_id=$2 AND label.subject_kind='channel-fulfillment-record'
        AND label.operation_kind='purchase-usps-label' AND label.subject_id=held.lead
      WHERE label.status='effect-applied' AND label.provider_mode='production'
        AND label.request_json->>'combinedInto' IS NULL
        AND COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents') IS NOT NULL`,
    [input.tenantId, input.accountId, [...new Set(ids)]],
  );
  const paid = new Map(
    rows.flatMap(({ lead, orders, cents }) => {
      // A label bought before packages could hold several orders names only its own.
      const members = orders?.length ? orders : [lead];
      return members.map((id, position) => [id, postageShare(cents, members.length, position)] as const);
    }),
  );
  return ids.map((id) => paid.get(id) ?? null);
}

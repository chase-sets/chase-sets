import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  channelLabelVoidDigest,
  findPostageOperationsByDigests,
} from "../../shipments/read-model/postage-operation-authority";
import { channelFulfillmentRecordId } from "../domain/record";

/** Cents paid, "none" when no label from here stands for the order, or null while that is not settled. */
export type OrderPostage = number | "none" | null;

type LabelRow = {
  lead: string;
  orders: string[] | null;
  /** Null for a label or hold that stands without a price that counts yet. */
  cents: number | null;
  /** The purchase, when its label was given up. */
  voided: string | null;
  /** The purchase, when it is a return label: whether it was given up is only told by its void. */
  returned?: string | null;
};

/** An order's part of a label's price. The cents that do not divide go to the package's first orders. */
export function postageShare(cents: number, orders: number, position: number): number {
  return Math.floor(cents / orders) + (position < cents % orders ? 1 : 0);
}

/**
 * What each order paid for the postage bought here, in US cents and in the order asked. One label for
 * several orders is split evenly. A label the seller gave up counts too, once the carrier refused to
 * refund it. "none" when no label was bought here or its postage came back. Null when a label is being
 * bought or may have been, was only a test, or was given up and its postage may still come back.
 *
 * A return label bought here is part of what the order cost, so it is added to the postage it was
 * sent with. It says nothing on its own of an order whose own postage was not bought here.
 */
export async function readOrderPostage(
  db: PgQueryable,
  input: Readonly<{
    tenantId: string;
    accountId: string;
    orders: readonly Readonly<{ connectionId: string; providerKey: string; externalOrderReference: string }>[];
  }>,
): Promise<readonly OrderPostage[]> {
  if (!input.orders.length) return [];
  const ids = input.orders.map((order) => channelFulfillmentRecordId({ ...order, accountId: input.accountId }));
  // Labels are found by a purchase that is done or a combined order's hold. The last part finds every
  // purchase still open: one whose outcome is unknown may have bought a label.
  const { rows } = await db.query<LabelRow>(
    `SELECT label.subject_id AS lead, label.request_json->'orders' AS orders, NULL::text AS voided, NULL::text AS returned,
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
        AND COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents') IS NOT NULL
      UNION ALL
     SELECT label.subject_id, label.request_json->'orders', label.operation_id, NULL::text,
            COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents')::int
       FROM (SELECT DISTINCT COALESCE(request_json->>'combinedInto', subject_id) AS lead
               FROM fulfillment_postage_label_operations
              WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
                AND operation_kind='purchase-usps-label' AND subject_id=ANY($3::text[])
                AND status='failed-safe' AND closed_reason='label-voided') AS held
       JOIN fulfillment_postage_label_operations label
         ON label.tenant_id=$1 AND label.seller_account_id=$2 AND label.subject_kind='channel-fulfillment-record'
        AND label.operation_kind='purchase-usps-label' AND label.subject_id=held.lead
      WHERE label.status='failed-safe' AND label.closed_reason='label-voided' AND label.provider_mode='production'
        AND label.request_json->>'combinedInto' IS NULL
        AND COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents') IS NOT NULL
      UNION ALL
     SELECT subject_id, NULL::jsonb, NULL::text, NULL::text, NULL::int
       FROM fulfillment_postage_label_operations
      WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
        AND operation_kind='purchase-usps-label' AND subject_id=ANY($3::text[])
        AND status IN ('reserved','invoking','ambiguous','provider-succeeded','effect-applied')
      UNION ALL
     SELECT subject_id, NULL::jsonb, NULL::text, operation_id,
            CASE WHEN status='effect-applied'
              THEN COALESCE(provider_result_json->>'postageAmountCents', request_json->>'amountCents')::int END
       FROM fulfillment_postage_label_operations
      WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
        AND operation_kind='purchase-return-label' AND provider_mode='production' AND subject_id=ANY($3::text[])
        AND status IN ('reserved','invoking','ambiguous','provider-succeeded','effect-applied')`,
    [input.tenantId, input.accountId, [...new Set(ids)]],
  );
  // A void the carrier refused stays closed as failed; every other one returned the money or may still.
  const voids = await findPostageOperationsByDigests(db, {
    tenantId: input.tenantId,
    sellerAccountId: input.accountId,
    subjectKind: "channel-fulfillment-record",
    keyDigests: rows.flatMap(({ voided, returned }) => {
      const purchase = voided || returned;
      return purchase ? [channelLabelVoidDigest(purchase)] : [];
    }),
  });
  const voidStatus = new Map(voids.map(({ key_digest, status }) => [key_digest, status]));
  const paid = new Map<string, number>();
  const unsettled = new Set<string>();
  const returns = new Map<string, number>();
  const returnsUnsettled = new Set<string>();
  for (const { lead, orders, cents, voided, returned } of rows) {
    if (returned) {
      const refund = voidStatus.get(channelLabelVoidDigest(returned));
      // Given back and refunded: it cost nothing. Not asked for, or refused: it stays paid.
      if (refund === "effect-applied") continue;
      if (cents === null || (refund && refund !== "failed-safe")) returnsUnsettled.add(lead);
      else returns.set(lead, (returns.get(lead) ?? 0) + cents);
      continue;
    }
    // A label bought before packages could hold several orders names only its own.
    const members = orders?.length ? orders : [lead];
    const refund = voided && voidStatus.get(channelLabelVoidDigest(voided));
    if (refund === "effect-applied") continue;
    if (cents === null || (voided && refund !== "failed-safe")) {
      for (const id of members) unsettled.add(id);
      continue;
    }
    members.forEach((id, position) =>
      paid.set(id, (paid.get(id) ?? 0) + postageShare(cents, members.length, position)),
    );
  }
  return ids.map((id) => {
    const sent = paid.get(id) ?? (unsettled.has(id) ? null : "none");
    if (typeof sent !== "number") return sent;
    return returnsUnsettled.has(id) ? null : sent + (returns.get(id) ?? 0);
  });
}

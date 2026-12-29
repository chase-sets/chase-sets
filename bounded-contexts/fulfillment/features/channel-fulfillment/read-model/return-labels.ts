import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  channelLabelVoidDigest,
  operationColumns,
  reservePostageOperation,
  type ChannelLabelVoidRequest,
  type PostageOperationAuthority,
} from "../../shipments/read-model/postage-operation-authority";

/** An order's return label purchases in one provider mode that are open or bought, oldest first. */
export async function listReturnLabelPurchases(
  db: PgQueryable,
  input: Readonly<{ tenantId: string; sellerAccountId: string; recordId: string; providerMode: string }>,
) {
  const { rows } = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns} FROM fulfillment_postage_label_operations
      WHERE tenant_id = $1 AND seller_account_id = $2 AND subject_kind = 'channel-fulfillment-record'
        AND subject_id = $3 AND operation_kind = 'purchase-return-label' AND provider_mode = $4
        AND status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')
      ORDER BY created_at, operation_id`,
    [input.tenantId, input.sellerAccountId, input.recordId, input.providerMode],
  );
  return rows;
}

/**
 * Return label purchases no request finished, longest untouched first. They wait as long as an
 * order's own label purchases do (`listUnfinishedChannelLabelPurchases`), and one that was confirmed
 * and never started is listed after 15 minutes, to be closed.
 */
export async function listUnfinishedReturnLabelPurchases(
  db: PgQueryable,
  input: Readonly<{ providerName: string; providerMode: string; limit: number }>,
) {
  const { rows } = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns} FROM fulfillment_postage_label_operations
      WHERE subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-return-label'
        AND provider_name = $1 AND provider_mode = $2
        AND ((status IN ('provider-succeeded', 'ambiguous') AND updated_at < now() - interval '5 minutes'
              AND (created_at > now() - interval '1 day' OR updated_at < now() - interval '6 hours'))
          OR (status = 'invoking' AND claim_expires_at < now() - interval '5 minutes')
          OR (status = 'reserved' AND updated_at < now() - interval '5 minutes'
              AND (closed_reason IS NOT NULL
                OR (created_at < now() - interval '15 minutes'
                  AND (claim_token IS NULL OR claim_expires_at <= now())))))
      ORDER BY updated_at, operation_id LIMIT $3`,
    [input.providerName, input.providerMode, input.limit],
  );
  return rows;
}

/**
 * Starts voiding a bought return label, or returns the void it already has. Null when it is not
 * bought. It is asked for in the same words as an order's own label, so whatever follows those voids
 * follows this one. The purchase itself stays as it is: the void says how the label stands.
 */
export async function startReturnLabelVoid(
  db: PgQueryable,
  input: Readonly<{ tenantId: string; request: ChannelLabelVoidRequest; now: string }>,
) {
  const { rows } = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns} FROM fulfillment_postage_label_operations
      WHERE operation_id = $1 AND tenant_id = $2 AND subject_kind = 'channel-fulfillment-record'
        AND operation_kind = 'purchase-return-label' AND status = 'effect-applied'
      FOR UPDATE`,
    [input.request.purchaseOperationId, input.tenantId],
  );
  const purchase = rows[0];
  if (!purchase) return null;
  const keyDigest = channelLabelVoidDigest(purchase.operation_id);
  const { operation } = await reservePostageOperation(db, {
    tenantId: purchase.tenant_id,
    sellerAccountId: purchase.seller_account_id,
    subjectKind: purchase.subject_kind,
    subjectId: purchase.subject_id,
    keyDigest,
    requestHash: keyDigest,
    targetKey: `void:${purchase.operation_id}`,
    operationKind: "void-label",
    providerName: purchase.provider_name,
    providerMode: purchase.provider_mode,
    request: input.request,
    now: input.now,
  });
  return operation;
}

/**
 * The seller's shipped orders with this number on their marketplace, newest first. The same number
 * can be on more than one marketplace. Whether the caller may see each is asked of its record.
 */
export async function findShippedChannelOrders(
  db: PgQueryable,
  input: Readonly<{ sellerAccountId: string; externalOrderReference: string }>,
) {
  const { rows } = await db.query<{ record_id: string }>(
    `SELECT member->>'recordId' AS record_id, max(page.dispatched_at) AS shipped_at
       FROM fulfillment_channel_package_pages AS page
       CROSS JOIN LATERAL jsonb_array_elements(page.members) AS member
      WHERE page.seller_account_id = $1 AND page.dispatched_at IS NOT NULL
        AND page.members @> jsonb_build_array(jsonb_build_object('externalOrderReference', $2::text))
        AND member->>'externalOrderReference' = $2
      GROUP BY 1 ORDER BY shipped_at DESC, record_id LIMIT 10`,
    [input.sellerAccountId, input.externalOrderReference],
  );
  return rows.map((row) => row.record_id);
}

import { createHash, randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PostageOperationSubjectKind } from "@chase-sets/postage-labels";
import { FulfillmentMutationConflictError } from "../domain/mutation-attempt";

export type PostageOperationStatus =
  | "reserved"
  | "invoking"
  | "ambiguous"
  | "provider-succeeded"
  | "effect-applied"
  | "failed-safe";

export type PostageOperationAuthority = Readonly<{
  operation_key: string;
  operation_id: string;
  /** A `purchase-return-label` brings a channel order back. No read of the labels an order ships with finds it. */
  operation_kind: "purchase-usps-label" | "purchase-return-label" | "void-label" | "orphan-label-void";
  subject_kind: PostageOperationSubjectKind;
  subject_id: string;
  tenant_id: string;
  seller_account_id: string;
  key_digest: string;
  request_hash: string;
  target_key: string;
  provider_name: string;
  provider_mode: string;
  provider_idempotency_key: string | null;
  provider_result_json: unknown | null;
  request_json: unknown;
  status: PostageOperationStatus;
  lifecycle_generation: number;
  claim_token: string | null;
  claim_expires_at: string | null;
  closed_reason: string | null;
  provider_invoked: boolean;
  provider_shipment_id: string | null;
  provider_label_id: string | null;
  tracking_identifier: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}>;

export type ClaimedPostageOperation = PostageOperationAuthority &
  Readonly<{ claim_token: string; claim_expires_at: string; lifecycle_generation: number }>;

export type PostageOperationLocator = Readonly<{
  operationId: string;
  tenantId: string;
  subjectKind: PostageOperationSubjectKind;
  subjectId: string;
  updatedAt: string;
}>;

function opaqueProviderKey(keyDigest: string) {
  return `cs_ful_${createHash("sha256").update(`postage-provider/v1\n${keyDigest}`).digest("base64url")}`;
}

export const operationColumns = `operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
  key_digest, request_hash, target_key, provider_name, provider_mode, provider_idempotency_key, provider_result_json,
  request_json, status, lifecycle_generation, claim_token, claim_expires_at, closed_reason,
  provider_invoked, provider_shipment_id, provider_label_id, tracking_identifier,
  created_at, updated_at, completed_at`;

function resolvedSubjectAuthoritySql(operationAlias: string) {
  return `((${operationAlias}.subject_kind = 'shipment' AND EXISTS (
    SELECT 1 FROM fulfillment_shipment_tenant_resolutions AS authority
    WHERE authority.shipment_id = ${operationAlias}.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = ${operationAlias}.tenant_id
      AND authority.seller_account_id = ${operationAlias}.seller_account_id
  )) OR (${operationAlias}.subject_kind = 'channel-fulfillment-record' AND EXISTS (
    SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
    WHERE authority.channel_fulfillment_record_id = ${operationAlias}.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = ${operationAlias}.tenant_id
      AND authority.seller_account_id = ${operationAlias}.seller_account_id
  )))`;
}

const resolvedInputSubjectAuthoritySql = `(($4 = 'shipment' AND EXISTS (
  SELECT 1 FROM fulfillment_shipment_tenant_resolutions AS authority
  WHERE authority.shipment_id = $5
    AND authority.status = 'resolved'
    AND authority.tenant_id = $6
    AND authority.seller_account_id = $7
)) OR ($4 = 'channel-fulfillment-record' AND EXISTS (
  SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
  WHERE authority.channel_fulfillment_record_id = $5
    AND authority.status = 'resolved'
    AND authority.tenant_id = $6
    AND authority.seller_account_id = $7
)))`;

export async function findPostageOperationByDigest(
  db: PgQueryable,
  input: Readonly<{
    tenantId: string;
    sellerAccountId: string;
    subjectKind: PostageOperationSubjectKind;
    subjectId: string;
    keyDigest: string;
  }>,
) {
  const result = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns}
     FROM fulfillment_postage_label_operations AS operation
     WHERE operation.tenant_id = $1
       AND operation.seller_account_id = $2
       AND operation.key_digest = $3
       AND operation.subject_kind = $4
       AND operation.subject_id = $5
       AND ${resolvedSubjectAuthoritySql("operation")}`,
    [input.tenantId, input.sellerAccountId, input.keyDigest, input.subjectKind, input.subjectId],
  );
  return result.rows[0] ?? null;
}

/** Every operation with one of these command keys, for reading a batch's packages at once. */
export async function findPostageOperationsByDigests(
  db: PgQueryable,
  input: Readonly<{
    tenantId: string;
    sellerAccountId: string;
    subjectKind: PostageOperationSubjectKind;
    keyDigests: readonly string[];
  }>,
) {
  if (!input.keyDigests.length) return [];
  const result = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns}
     FROM fulfillment_postage_label_operations AS operation
     WHERE operation.tenant_id = $1
       AND operation.seller_account_id = $2
       AND operation.subject_kind = $3
       AND operation.key_digest = ANY($4::text[])
       AND ${resolvedSubjectAuthoritySql("operation")}`,
    [input.tenantId, input.sellerAccountId, input.subjectKind, input.keyDigests],
  );
  return result.rows;
}

/**
 * A seller's purchases that still hold a subject's label target: bought, being bought, or not yet
 * known. Each subject's authority names its tenant, so no tenant is needed to ask.
 */
export async function findActivePostagePurchases(
  db: PgQueryable,
  input: Readonly<{
    sellerAccountId: string;
    subjectKind: PostageOperationSubjectKind;
    subjectIds: readonly string[];
  }>,
) {
  if (!input.subjectIds.length) return [];
  const result = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns}
     FROM fulfillment_postage_label_operations AS operation
     WHERE operation.seller_account_id = $1
       AND operation.subject_kind = $2
       AND operation.subject_id = ANY($3::text[])
       AND operation.operation_kind = 'purchase-usps-label'
       AND operation.status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')
       AND ${resolvedSubjectAuthoritySql("operation")}`,
    [input.sellerAccountId, input.subjectKind, input.subjectIds],
  );
  return result.rows;
}

/** Operations the reconciliation has to finish, and those whose outcome it can find out without repeating them. */
export async function listStalePostageOperationLocators(
  db: PgQueryable,
  input: Readonly<{
    staleBefore: string;
    afterUpdatedAt?: string | null;
    afterOperationId?: string | null;
    limit?: number;
  }>,
): Promise<readonly PostageOperationLocator[]> {
  const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
  const result = await db.query<{
    operation_id: string;
    tenant_id: string;
    subject_kind: PostageOperationSubjectKind;
    subject_id: string;
    updated_at: string;
  }>(
    `SELECT operation.operation_id,
            operation.tenant_id,
            operation.subject_kind,
            operation.subject_id,
            operation.updated_at
     FROM fulfillment_postage_label_operations AS operation
     WHERE (operation.status IN ('reserved', 'invoking', 'provider-succeeded')
         OR (operation.status = 'ambiguous'
             AND operation.operation_kind IN ('purchase-usps-label', 'void-label', 'orphan-label-void')))
       AND operation.subject_kind = 'shipment'
       AND ${resolvedSubjectAuthoritySql("operation")}
       AND operation.updated_at <= $1::timestamptz
       AND (
         $2::timestamptz IS NULL
         OR (operation.updated_at, operation.operation_id) > ($2::timestamptz, COALESCE($3, ''))
       )
     ORDER BY operation.updated_at ASC, operation.operation_id ASC
     LIMIT $4`,
    [input.staleBefore, input.afterUpdatedAt ?? null, input.afterOperationId ?? null, limit],
  );
  return result.rows.map((row) => ({
    operationId: row.operation_id,
    tenantId: row.tenant_id,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    updatedAt: row.updated_at,
  }));
}

export async function findPostageOperationByLocator(
  db: PgQueryable,
  locator: Pick<PostageOperationLocator, "operationId" | "tenantId" | "subjectKind" | "subjectId">,
) {
  const result = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns}
     FROM fulfillment_postage_label_operations AS operation
     WHERE operation.operation_id = $1
       AND operation.tenant_id = $2
       AND operation.subject_kind = $3
       AND operation.subject_id = $4
       AND ${resolvedSubjectAuthoritySql("operation")}`,
    [locator.operationId, locator.tenantId, locator.subjectKind, locator.subjectId],
  );
  return result.rows[0] ?? null;
}

export async function quarantineShipmentTenantBinding(
  db: PgQueryable,
  input: Readonly<{ shipmentId: string; tenantId: string; reasonCode: string }>,
) {
  await db.query(
    `UPDATE fulfillment_shipment_tenant_resolutions
     SET status = 'quarantined', tenant_id = NULL, seller_account_id = NULL,
         reason_code = $3, resolved_at = now()
     WHERE shipment_id = $1 AND tenant_id = $2 AND status = 'resolved'`,
    [input.shipmentId, input.tenantId, input.reasonCode],
  );
}

export async function reservePostageOperation(
  db: PgQueryable,
  input: Readonly<{
    tenantId: string;
    sellerAccountId: string;
    subjectKind: PostageOperationSubjectKind;
    subjectId: string;
    keyDigest: string;
    requestHash: string;
    targetKey: string;
    operationKind: PostageOperationAuthority["operation_kind"];
    providerName: string;
    providerMode: string;
    request: unknown;
    now?: string;
  }>,
): Promise<Readonly<{ operation: PostageOperationAuthority; created: boolean; targetConflict: boolean }>> {
  const now = input.now ?? new Date().toISOString();
  const operationKey = `postage-operation/v1:${input.tenantId}:${input.sellerAccountId}:${input.keyDigest}`;
  const operationId = `pop_${randomUUID()}`;
  const inserted = await db.query<PostageOperationAuthority>(
    `INSERT INTO fulfillment_postage_label_operations (
       operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
       key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
       provider_idempotency_key, request_json, status, lifecycle_generation,
       provider_invoked, created_at, updated_at
     ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14::jsonb,'reserved',0,false,$15,$15
       WHERE ${resolvedInputSubjectAuthoritySql}
     ON CONFLICT DO NOTHING
     RETURNING ${operationColumns}`,
    [
      operationKey,
      operationId,
      input.operationKind,
      input.subjectKind,
      input.subjectId,
      input.tenantId,
      input.sellerAccountId,
      input.keyDigest,
      input.requestHash,
      input.targetKey,
      input.providerName,
      input.providerMode,
      opaqueProviderKey(input.keyDigest),
      JSON.stringify(input.request),
      now,
    ],
  );
  if (inserted.rows[0]) return { operation: inserted.rows[0], created: true, targetConflict: false };

  const existing = await findPostageOperationByDigest(db, input);
  if (existing) {
    if (
      existing.subject_kind !== input.subjectKind ||
      existing.subject_id !== input.subjectId ||
      existing.operation_kind !== input.operationKind ||
      existing.target_key !== input.targetKey ||
      existing.request_hash !== input.requestHash
    ) {
      throw new FulfillmentMutationConflictError(
        "Idempotency key was already used for a different Fulfillment subject command.",
      );
    }
    return { operation: existing, created: false, targetConflict: existing.closed_reason === "active-target-conflict" };
  }

  const loser = await db.query<PostageOperationAuthority>(
    `INSERT INTO fulfillment_postage_label_operations (
       operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
       key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
       provider_idempotency_key, request_json, status, lifecycle_generation, closed_reason,
       provider_invoked, created_at, updated_at, completed_at
     ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'',NULL,$13::jsonb,'failed-safe',0,
       'active-target-conflict',false,$14,$14,$14
       WHERE ${resolvedInputSubjectAuthoritySql}
     ON CONFLICT DO NOTHING
     RETURNING ${operationColumns}`,
    [
      operationKey,
      operationId,
      input.operationKind,
      input.subjectKind,
      input.subjectId,
      input.tenantId,
      input.sellerAccountId,
      input.keyDigest,
      input.requestHash,
      input.targetKey,
      input.providerName,
      input.providerMode,
      JSON.stringify(input.request),
      now,
    ],
  );
  const conflict = loser.rows[0] ?? (await findPostageOperationByDigest(db, input));
  if (!conflict) throw new Error("Postage subject tenant authority is unavailable.");
  return { operation: conflict, created: true, targetConflict: true };
}

export async function claimReservedPostageOperation(
  db: PgQueryable,
  operation: PostageOperationAuthority,
  leaseMs = 60_000,
): Promise<ClaimedPostageOperation | null> {
  const token = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  const result = await db.query<ClaimedPostageOperation>(
    `UPDATE fulfillment_postage_label_operations
     SET claim_token = $4,
         lifecycle_generation = lifecycle_generation + 1,
         claim_expires_at = $5,
         updated_at = $6
     WHERE operation_id = $1 AND tenant_id = $2 AND lifecycle_generation = $3
       AND status = 'reserved'
       AND (claim_token IS NULL OR claim_expires_at <= $6)
     RETURNING ${operationColumns}`,
    [operation.operation_id, operation.tenant_id, operation.lifecycle_generation, token, expiresAt, now.toISOString()],
  );
  return result.rows[0] ?? null;
}

export async function claimPostageOperationForFinalization(
  db: PgQueryable,
  operation: PostageOperationAuthority,
  leaseMs = 60_000,
): Promise<ClaimedPostageOperation | null> {
  const token = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  const result = await db.query<ClaimedPostageOperation>(
    `UPDATE fulfillment_postage_label_operations
     SET claim_token = $4,
         lifecycle_generation = lifecycle_generation + 1,
         claim_expires_at = $5,
         updated_at = $6
     WHERE operation_id = $1 AND tenant_id = $2 AND lifecycle_generation = $3
       AND status = 'provider-succeeded'
       AND (claim_token IS NULL OR claim_expires_at <= $6)
     RETURNING ${operationColumns}`,
    [operation.operation_id, operation.tenant_id, operation.lifecycle_generation, token, expiresAt, now.toISOString()],
  );
  return result.rows[0] ?? null;
}

/**
 * Takes a bought operation over from whoever holds it, to finish it for the seller who asks again.
 * Only one of them can then decide whether the label is attached or given back.
 */
export async function takeOverBoughtPostageOperation(
  db: PgQueryable,
  operation: PostageOperationAuthority,
): Promise<ClaimedPostageOperation | null> {
  const result = await db.query<ClaimedPostageOperation>(
    `UPDATE fulfillment_postage_label_operations
     SET claim_token = $4, lifecycle_generation = lifecycle_generation + 1,
         claim_expires_at = $5, updated_at = $6
     WHERE operation_id = $1 AND tenant_id = $2 AND lifecycle_generation = $3
       AND status = 'provider-succeeded'
     RETURNING ${operationColumns}`,
    [
      operation.operation_id,
      operation.tenant_id,
      operation.lifecycle_generation,
      randomUUID(),
      new Date(Date.now() + 60_000).toISOString(),
      new Date().toISOString(),
    ],
  );
  return result.rows[0] ?? null;
}

/** Claims an operation whose outcome is unknown, to check with the provider whether it bought. */
export async function claimAmbiguousPostageOperation(
  db: PgQueryable,
  operation: PostageOperationAuthority,
  leaseMs = 60_000,
): Promise<ClaimedPostageOperation | null> {
  const token = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  const result = await db.query<ClaimedPostageOperation>(
    `UPDATE fulfillment_postage_label_operations
     SET claim_token = $4,
         lifecycle_generation = lifecycle_generation + 1,
         claim_expires_at = $5,
         updated_at = $6
     WHERE operation_id = $1 AND tenant_id = $2 AND lifecycle_generation = $3
       AND status = 'ambiguous'
       AND (claim_token IS NULL OR claim_expires_at <= $6)
     RETURNING ${operationColumns}`,
    [operation.operation_id, operation.tenant_id, operation.lifecycle_generation, token, expiresAt, now.toISOString()],
  );
  return result.rows[0] ?? null;
}

/** Gives up a claim without changing the operation, so the next check can claim it at once. */
export async function releasePostageOperationClaim(db: PgQueryable, claim: ClaimedPostageOperation) {
  await db.query(
    `UPDATE fulfillment_postage_label_operations
     SET claim_token = NULL, claim_expires_at = NULL, updated_at = now()
     WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3 AND lifecycle_generation = $4`,
    [claim.operation_id, claim.tenant_id, claim.claim_token, claim.lifecycle_generation],
  );
}

export async function transitionPostageOperation(
  db: PgQueryable,
  input: Readonly<{
    claim: ClaimedPostageOperation;
    from: PostageOperationStatus;
    to: PostageOperationStatus;
    providerInvoked?: boolean;
    providerShipmentId?: string | null;
    providerLabelId?: string | null;
    trackingIdentifier?: string | null;
    providerResult?: unknown;
    closedReason?: string | null;
    completedAt?: string | null;
    now?: string;
  }>,
) {
  const now = input.now ?? new Date().toISOString();
  const result = await db.query<PostageOperationAuthority>(
    `UPDATE fulfillment_postage_label_operations
     SET status = $6,
         provider_invoked = COALESCE($7, provider_invoked),
         provider_shipment_id = COALESCE($8, provider_shipment_id),
         provider_label_id = COALESCE($9, provider_label_id),
         tracking_identifier = COALESCE($10, tracking_identifier),
         provider_result_json = COALESCE($11::jsonb, provider_result_json),
         closed_reason = COALESCE($12, closed_reason),
         completed_at = COALESCE($13, completed_at),
         updated_at = $5
     WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3
       AND lifecycle_generation = $4 AND claim_expires_at > $5 AND status = $14
     RETURNING ${operationColumns}`,
    [
      input.claim.operation_id,
      input.claim.tenant_id,
      input.claim.claim_token,
      input.claim.lifecycle_generation,
      now,
      input.to,
      input.providerInvoked ?? null,
      input.providerShipmentId ?? null,
      input.providerLabelId ?? null,
      input.trackingIdentifier ?? null,
      input.providerResult === undefined ? null : JSON.stringify(input.providerResult),
      input.closedReason ?? null,
      input.completedAt ?? null,
      input.from,
    ],
  );
  return result.rows[0] ?? null;
}

/**
 * Closes an operation whose request failed before it asked the carrier. While the row is reserved nobody has asked,
 * whoever holds its claim, and that holder can't go on once it is closed. An invoking row is closed only under the
 * claim of the request that knows it never asked. Null when neither fits: then someone else may be asking.
 */
export async function closeUnaskedPostageOperation(
  db: PgQueryable,
  input: Readonly<{
    operation: PostageOperationAuthority;
    claim: ClaimedPostageOperation | null;
    closedReason: string;
    completedAt: string;
  }>,
) {
  const result = await db.query<PostageOperationAuthority>(
    `UPDATE fulfillment_postage_label_operations
     SET status = 'failed-safe', provider_invoked = false, closed_reason = $3, completed_at = $4, updated_at = $4
     WHERE operation_id = $1 AND tenant_id = $2
       AND (status = 'reserved' OR (status = 'invoking' AND claim_token = $5 AND lifecycle_generation = $6))
     RETURNING ${operationColumns}`,
    [
      input.operation.operation_id,
      input.operation.tenant_id,
      input.closedReason,
      input.completedAt,
      input.claim?.claim_token ?? null,
      input.claim?.lifecycle_generation ?? null,
    ],
  );
  return result.rows[0] ?? null;
}

export async function recordPostageVoidOperationTerminal(
  db: PgQueryable,
  input: Readonly<{
    operationId: string;
    tenantId: string;
    subjectKind: PostageOperationSubjectKind;
    subjectId: string;
    expectedStatus: PostageOperationStatus;
    expectedLifecycleGeneration: number;
    expectedUpdatedAt: string;
    refundStatus: "refunded" | "rejected";
    refundReference: string | null;
    resolvedAt: string;
  }>,
) {
  const result = await db.query<PostageOperationAuthority>(
    `UPDATE fulfillment_postage_label_operations
     SET status = CASE WHEN $8 = 'refunded' THEN 'effect-applied' ELSE 'failed-safe' END,
         provider_result_json = jsonb_build_object(
           'refundStatus', $8::text,
           'refundReference', $9::text,
           'voidedAt', $10::text
         ),
         closed_reason = CASE WHEN $8 = 'rejected' THEN 'provider-refund-rejected' ELSE NULL END,
         completed_at = $10::timestamptz,
         updated_at = GREATEST(updated_at, $10::timestamptz)
     WHERE operation_id = $1
       AND tenant_id = $2
       AND subject_kind = $3
       AND subject_id = $4
       AND operation_kind IN ('void-label', 'orphan-label-void')
       AND status = $5
       AND lifecycle_generation = $6
       AND updated_at = $7::timestamptz
     RETURNING ${operationColumns}`,
    [
      input.operationId,
      input.tenantId,
      input.subjectKind,
      input.subjectId,
      input.expectedStatus,
      input.expectedLifecycleGeneration,
      input.expectedUpdatedAt,
      input.refundStatus,
      input.refundReference,
      input.resolvedAt,
    ],
  );
  return result.rows[0] ?? null;
}

/** What the void of a label its shipment never used asks the carrier to take back. */
export type UnusedLabelVoidRequest = Readonly<{
  purchaseOperationId: string;
  providerShipmentId: string;
  providerLabelId: string;
  trackingIdentifier: string | null;
}>;

/**
 * Closes a purchase whose shipment does not take its label and, in the same statement, opens the one
 * void that label can have. Null when the claim lapsed first and nothing changed. It is not a
 * `void-label`, which reports to the shipment: the shipment never had this label. The purchase is
 * `provider-succeeded` unless `from` says where else its label was found.
 */
export async function voidUnusedPurchasedLabel(
  db: PgQueryable,
  input: Readonly<{
    claim: ClaimedPostageOperation;
    request: UnusedLabelVoidRequest;
    from?: "provider-succeeded" | "invoking" | "ambiguous";
    closedReason?: string;
    now?: string;
  }>,
) {
  const { claim, request } = input;
  const now = input.now ?? new Date().toISOString();
  const keyDigest = createHash("sha256")
    .update(`unused-label-void/v1\n${claim.provider_name}\n${claim.provider_mode}\n${request.providerShipmentId}`)
    .digest("hex");
  const result = await db.query<PostageOperationAuthority>(
    `WITH closed AS (
       UPDATE fulfillment_postage_label_operations
       SET status = 'failed-safe', closed_reason = $16, completed_at = $5, updated_at = $5
       WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3
         AND lifecycle_generation = $4 AND claim_expires_at > $5
         AND operation_kind = 'purchase-usps-label' AND status = $15
       RETURNING subject_kind, subject_id, tenant_id, seller_account_id, provider_name, provider_mode
     )
     INSERT INTO fulfillment_postage_label_operations (
       operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
       key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
       provider_idempotency_key, provider_shipment_id, provider_label_id, tracking_identifier,
       request_json, status, lifecycle_generation, provider_invoked, created_at, updated_at
     ) SELECT $6, $7, 'orphan-label-void', subject_kind, subject_id, tenant_id, seller_account_id,
       $8, $8, $9, provider_name, provider_mode, $10, $10, $11, $12, $13, $14::jsonb, 'reserved', 0, false, $5, $5
       FROM closed
     ON CONFLICT DO NOTHING
     RETURNING ${operationColumns}`,
    [
      claim.operation_id,
      claim.tenant_id,
      claim.claim_token,
      claim.lifecycle_generation,
      now,
      `postage-operation/v1:${claim.tenant_id}:${claim.seller_account_id}:${keyDigest}`,
      `pop_${randomUUID()}`,
      keyDigest,
      `void:${request.providerShipmentId}`,
      opaqueProviderKey(keyDigest),
      request.providerShipmentId,
      request.providerLabelId,
      request.trackingIdentifier,
      JSON.stringify(request),
      input.from ?? "provider-succeeded",
      input.closedReason ?? "label-voided",
    ],
  );
  return result.rows[0] ?? null;
}

/** What a channel label's void asks the carrier to refund, and for whom, so it can be settled later. */
export type ChannelLabelVoidRequest = Readonly<{
  batch: string;
  purchaseOperationId: string;
  providerShipmentId: string;
  /** Every order the package holds, the first naming its purchase. */
  recordIds: readonly string[];
  orderReferences: readonly string[];
  /** The seller's request that asked for it: money it returns is recorded in its tenant, under its actor. */
  requestedBy: Readonly<{ tenantId: string; userId: string }>;
  /** The seller agreed to give the label up even if its postage is not refunded. */
  withoutRefund?: boolean;
}>;

/** Whether a label the carrier will not take back is given up anyway. Nothing was paid for a test label. */
export function givesUpRefusedLabel(providerMode: string, request: Pick<ChannelLabelVoidRequest, "withoutRefund">) {
  return providerMode !== "production" || request.withoutRefund === true;
}

const channelLabelVoidTarget = (purchaseOperationId: string) => `void:${purchaseOperationId}`;

/** The command key of the one void a bought channel label can have. */
export function channelLabelVoidDigest(purchaseOperationId: string) {
  return createHash("sha256").update(`channel-postage-void/v1\n${purchaseOperationId}`).digest("hex");
}

/** Closes a given-up label's purchase and the holds of the orders it was combined with, so each can have a new label. */
async function closeGivenUpLabel(
  db: PgQueryable,
  input: Readonly<{
    voided: Pick<PostageOperationAuthority, "tenant_id" | "seller_account_id" | "subject_id">;
    request: ChannelLabelVoidRequest;
    now: string;
  }>,
) {
  const { voided, request, now } = input;
  await db.query(
    `UPDATE fulfillment_postage_label_operations
     SET status = 'failed-safe', closed_reason = 'label-voided',
         claim_token = NULL, claim_expires_at = NULL, lifecycle_generation = lifecycle_generation + 1,
         completed_at = COALESCE(completed_at, $6::timestamptz), updated_at = $6::timestamptz
     WHERE tenant_id = $1 AND seller_account_id = $2
       AND subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-usps-label'
       AND ((operation_id = $3 AND status = 'effect-applied')
         OR (subject_id = ANY($4::text[]) AND status IN ('reserved', 'effect-applied')
           AND request_json->>'batch' = $5 AND request_json->>'combinedInto' = $7))`,
    [
      voided.tenant_id,
      voided.seller_account_id,
      request.purchaseOperationId,
      request.recordIds.slice(1),
      request.batch,
      now,
      voided.subject_id,
    ],
  );
}

/**
 * Whether a bought channel label's package was marked shipped. An order's first label ships as the
 * package the order names; another label for it names its own package.
 */
async function channelLabelShipped(
  db: PgQueryable,
  purchase: Pick<PostageOperationAuthority, "request_json" | "subject_id">,
) {
  const packageId = (purchase.request_json as { packageId?: unknown } | null)?.packageId;
  const shipped = await db.query(
    `SELECT 1 FROM event_store_events
      WHERE stream_id = $1 AND event_type = 'fulfillment.channel-package.dispatched' LIMIT 1`,
    [`fulfillment.channel-package-${typeof packageId === "string" ? packageId : purchase.subject_id}`],
  );
  return shipped.rows.length > 0;
}

/** Opens the one void a channel label can have, or finds it: whoever asks again asks for the same one. */
async function reserveChannelLabelVoid(
  db: PgQueryable,
  purchase: PostageOperationAuthority,
  input: Readonly<{ request: ChannelLabelVoidRequest; now: string }>,
) {
  const keyDigest = channelLabelVoidDigest(purchase.operation_id);
  const { operation } = await reservePostageOperation(db, {
    tenantId: purchase.tenant_id,
    sellerAccountId: purchase.seller_account_id,
    subjectKind: purchase.subject_kind,
    subjectId: purchase.subject_id,
    keyDigest,
    requestHash: keyDigest,
    targetKey: channelLabelVoidTarget(purchase.operation_id),
    operationKind: "void-label",
    providerName: purchase.provider_name,
    providerMode: purchase.provider_mode,
    request: input.request,
    now: input.now,
  });
  return operation;
}

/**
 * Starts voiding a bought channel label, or returns the void it already has. Null when the label is
 * not bought or its package was marked shipped. Runs in a transaction: the purchase's row lock makes
 * this and `lockShippableChannelLabel` take turns, so a label is never both voided and shipped.
 *
 * The carrier answers once. When it already refused, the label is given up here if this request
 * agrees to that, without asking the carrier again.
 */
export async function startChannelLabelVoid(
  db: PgQueryable,
  input: Readonly<{ tenantId: string; request: ChannelLabelVoidRequest; now: string }>,
) {
  const { rows } = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns} FROM fulfillment_postage_label_operations
      WHERE operation_id = $1 AND tenant_id = $2 AND subject_kind = 'channel-fulfillment-record'
        AND operation_kind = 'purchase-usps-label' AND status = 'effect-applied'
      FOR UPDATE`,
    [input.request.purchaseOperationId, input.tenantId],
  );
  const purchase = rows[0];
  if (!purchase) return null;
  // Read only after the lock is held, so a shipment that committed first is seen.
  if (await channelLabelShipped(db, purchase)) return null;
  // Read before it is opened. Recording the carrier's answer changes the void first and then the
  // purchase, so an insert that met the void here would wait for it while it waits for this lock.
  const operation =
    (await findPostageOperationByDigest(db, {
      tenantId: purchase.tenant_id,
      sellerAccountId: purchase.seller_account_id,
      subjectKind: purchase.subject_kind,
      subjectId: purchase.subject_id,
      keyDigest: channelLabelVoidDigest(purchase.operation_id),
    })) ?? (await reserveChannelLabelVoid(db, purchase, input));
  if (operation.status === "failed-safe" && givesUpRefusedLabel(operation.provider_mode, input.request))
    await closeGivenUpLabel(db, { voided: operation, request: input.request, now: input.now });
  return operation;
}

/**
 * Gives back a channel label that its purchase bought and cannot use, before anyone is charged for
 * it. The purchase records why it closes, which leaves every later request only its closing to
 * finish, and the label gets the one void it can have. Both change or neither does, so run this in a
 * transaction: then no stop leaves a label bought with nobody to ask for its refund. The purchase
 * keeps its claim, for this request to return the hold with. Null when the claim lapsed first and
 * nothing changed.
 */
export async function giveBackUnchargedChannelLabel(
  db: PgQueryable,
  input: Readonly<{
    claim: ClaimedPostageOperation;
    from: "invoking" | "ambiguous";
    providerLabelId: string;
    closedReason: string;
    request: ChannelLabelVoidRequest;
    now: string;
  }>,
): Promise<PostageOperationAuthority | null> {
  const purchase = await transitionPostageOperation(db, {
    claim: input.claim,
    from: input.from,
    to: "reserved",
    providerInvoked: true,
    providerLabelId: input.providerLabelId,
    closedReason: input.closedReason,
    now: input.now,
  });
  return purchase && reserveChannelLabelVoid(db, purchase, input);
}

/**
 * Whether a package's label can still ship: bought, not voided or being voided, and not replaced.
 * A label is replaced from the moment a purchase that names it is recorded until that purchase
 * closes without buying or its label is given up: while nobody knows whether the replacement was
 * bought, the label it replaces does not ship either. Runs in the transaction that marks the
 * package shipped, and holds the label until it ends.
 */
export async function lockShippableChannelLabel(
  db: PgQueryable,
  input: Readonly<{ tenantId: string; sellerAccountId: string; keyDigest: string }>,
) {
  const { rows } = await db.query<{ operation_id: string; subject_id: string }>(
    `SELECT operation_id, subject_id FROM fulfillment_postage_label_operations
      WHERE tenant_id = $1 AND seller_account_id = $2 AND key_digest = $3
        AND subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-usps-label'
        AND status = 'effect-applied'
      FOR UPDATE`,
    [input.tenantId, input.sellerAccountId, input.keyDigest],
  );
  if (!rows[0]) return false;
  // Read only after the lock is held, so a void or a replacement that committed first is seen.
  const voided = await db.query(
    `SELECT 1 FROM fulfillment_postage_label_operations
      WHERE tenant_id = $1 AND seller_account_id = $2 AND key_digest = $3 AND status <> 'failed-safe'`,
    [input.tenantId, input.sellerAccountId, channelLabelVoidDigest(rows[0].operation_id)],
  );
  if (voided.rows.length) return false;
  const replaced = await db.query(
    `SELECT 1 FROM fulfillment_postage_label_operations
      WHERE tenant_id = $1 AND seller_account_id = $2
        AND subject_kind = 'channel-fulfillment-record' AND subject_id = $3
        AND operation_kind = 'purchase-usps-label'
        AND status IN ('reserved', 'invoking', 'ambiguous', 'provider-succeeded', 'effect-applied')
        AND request_json->>'replaces' = $4
      LIMIT 1`,
    [input.tenantId, input.sellerAccountId, rows[0].subject_id, rows[0].operation_id],
  );
  return !replaced.rows.length;
}

/**
 * Whether a bought channel label still stands and its package is not marked shipped. Runs in a
 * transaction: the label's row lock makes this and `lockShippableChannelLabel` take turns. A
 * purchase that replaces the label asks this after it was recorded. Marking the label shipped is
 * refused from that record on, so a shipment either committed before this reads, and is seen, or
 * never happens while the replacement is open or stands.
 */
export async function lockUnshippedChannelLabel(
  db: PgQueryable,
  input: Readonly<{ tenantId: string; sellerAccountId: string; purchaseOperationId: string }>,
) {
  const { rows } = await db.query<Pick<PostageOperationAuthority, "request_json" | "subject_id">>(
    `SELECT request_json, subject_id FROM fulfillment_postage_label_operations
      WHERE operation_id = $1 AND tenant_id = $2 AND seller_account_id = $3
        AND subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-usps-label'
        AND status = 'effect-applied'
      FOR UPDATE`,
    [input.purchaseOperationId, input.tenantId, input.sellerAccountId],
  );
  if (!rows[0]) return false;
  return !(await channelLabelShipped(db, rows[0]));
}

/**
 * Records the carrier's answer about a label the seller gives up and, in the same transaction, closes
 * its purchase and the holds of the orders it was combined with. `refused` is a carrier that will not
 * take the label back or refund it: the void ends there, and the label is given up all the same.
 */
export async function recordChannelLabelVoided(
  db: PgQueryable,
  input: Readonly<{ claim: ClaimedPostageOperation; refused?: boolean; providerResult: unknown; now: string }>,
) {
  const { claim, now } = input;
  const voided = await transitionPostageOperation(db, {
    claim,
    from: "reserved",
    to: input.refused ? "failed-safe" : "provider-succeeded",
    providerInvoked: true,
    providerResult: input.providerResult,
    ...(input.refused ? { closedReason: "provider-refund-rejected", completedAt: now } : {}),
    now,
  });
  if (!voided) return null;
  await closeGivenUpLabel(db, { voided, request: claim.request_json as ChannelLabelVoidRequest, now });
  return voided as ClaimedPostageOperation;
}

/**
 * Channel label voids still to settle, longest untouched first: ones the carrier did not answer,
 * after five minutes, and refunds it has not decided, every six hours.
 */
export async function listOpenChannelLabelVoids(
  db: PgQueryable,
  input: Readonly<{ providerName: string; providerMode: string; limit: number }>,
) {
  const { rows } = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns} FROM fulfillment_postage_label_operations
      WHERE subject_kind = 'channel-fulfillment-record' AND operation_kind = 'void-label'
        AND provider_name = $1 AND provider_mode = $2
        AND ((status = 'reserved' AND updated_at < now() - interval '5 minutes')
          OR (status = 'provider-succeeded' AND updated_at < now() - interval '6 hours'))
      ORDER BY updated_at, operation_id LIMIT $3`,
    [input.providerName, input.providerMode, input.limit],
  );
  return rows;
}

/**
 * Channel label purchases no request finished, longest untouched first: bought but not yet charged,
 * of unknown outcome, or still marked as being bought five minutes after their claim lapsed. Each
 * is looked at every five minutes in its first day and every six hours after it: by then one that
 * is still open waits on the carrier, its seller or an operator, not on being asked again.
 *
 * So are ones that began to close without a charge and stopped: their reason is recorded, but their
 * hold may still stand and their order can get no other label. Closing them waits on nobody, so
 * they are looked at every five minutes however old they are.
 *
 * And so is another label for an order that was confirmed and never started: once its confirmation
 * is 15 minutes old it is never bought, and until it closes the label it replaces cannot ship.
 */
export async function listUnfinishedChannelLabelPurchases(
  db: PgQueryable,
  input: Readonly<{ providerName: string; providerMode: string; limit: number }>,
) {
  const { rows } = await db.query<PostageOperationAuthority>(
    `SELECT ${operationColumns} FROM fulfillment_postage_label_operations
      WHERE subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-usps-label'
        AND provider_name = $1 AND provider_mode = $2
        AND ((status IN ('provider-succeeded', 'ambiguous') AND updated_at < now() - interval '5 minutes'
              AND (created_at > now() - interval '1 day' OR updated_at < now() - interval '6 hours'))
          OR (status = 'invoking' AND claim_expires_at < now() - interval '5 minutes')
          OR (status = 'reserved' AND closed_reason IS NOT NULL AND updated_at < now() - interval '5 minutes')
          OR (status = 'reserved' AND closed_reason IS NULL AND request_json->>'another' IS NOT NULL
              AND created_at < now() - interval '15 minutes' AND updated_at < now() - interval '5 minutes'
              AND (claim_token IS NULL OR claim_expires_at <= now())))
      ORDER BY updated_at, operation_id LIMIT $3`,
    [input.providerName, input.providerMode, input.limit],
  );
  return rows;
}

export async function expireInvokingPostageOperation(db: PgQueryable, operationId: string, tenantId: string) {
  const result = await db.query<PostageOperationAuthority>(
    `UPDATE fulfillment_postage_label_operations
     SET status = 'ambiguous', closed_reason = 'invocation-outcome-unknown',
         claim_token = NULL, claim_expires_at = NULL, updated_at = now()
     WHERE operation_id = $1 AND tenant_id = $2 AND status = 'invoking' AND claim_expires_at <= now()
     RETURNING ${operationColumns}`,
    [operationId, tenantId],
  );
  return result.rows[0] ?? null;
}

export function postageOperationRecoveryStatus(operation: PostageOperationAuthority, now = new Date()) {
  switch (operation.status) {
    case "reserved":
    case "provider-succeeded":
      return "provider-pending";
    case "invoking":
      return operation.claim_token &&
        operation.claim_expires_at &&
        new Date(operation.claim_expires_at).getTime() > now.getTime()
        ? "provider-pending"
        : "ambiguous";
    case "ambiguous":
      return "ambiguous";
    case "effect-applied":
      return "succeeded";
    case "failed-safe":
      return operation.closed_reason === "active-target-conflict" ? "conflict" : "failed-safe";
  }
}

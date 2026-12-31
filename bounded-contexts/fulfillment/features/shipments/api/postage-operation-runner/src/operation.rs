//! The rows of a shipment's postage operations, as a job and the API move them alike
//! (`postage-operation-authority.ts`).

/// `claimReservedPostageOperation` and `claimPostageOperationForFinalization`, for as
/// many seconds as the last parameter says.
pub const CLAIM: &str = "UPDATE fulfillment_postage_label_operations
     SET claim_token = gen_random_uuid()::text,
         lifecycle_generation = lifecycle_generation + 1,
         claim_expires_at = $5::text::timestamptz + $6::integer * interval '1 second',
         updated_at = $5::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND lifecycle_generation = $3
       AND status = $4
       AND (claim_token IS NULL OR claim_expires_at <= $5::text::timestamptz)
     RETURNING claim_token";

/// `expireInvokingPostageOperation`, with the time of whoever runs it, as every other statement has
/// it.
pub const EXPIRE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = 'ambiguous', closed_reason = 'invocation-outcome-unknown',
         claim_token = NULL, claim_expires_at = NULL, updated_at = $3::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND status = 'invoking' AND claim_expires_at <= now()";

/// `transitionPostageOperation`
pub const MOVE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = $6,
         provider_invoked = COALESCE($7, provider_invoked),
         provider_shipment_id = COALESCE($8, provider_shipment_id),
         provider_label_id = COALESCE($9, provider_label_id),
         tracking_identifier = COALESCE($10, tracking_identifier),
         provider_result_json = COALESCE($11::text::jsonb, provider_result_json),
         closed_reason = COALESCE($12, closed_reason),
         completed_at = COALESCE($13::text::timestamptz, completed_at),
         updated_at = $5::text::timestamptz
     WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3
       AND lifecycle_generation = $4 AND claim_expires_at > $5::text::timestamptz AND status = $14";

/// `voidUnusedPurchasedLabel`, which works out the names the incumbent computes beforehand
/// (`opaqueProviderKey` is the last).
pub const VOID_UNUSED: &str = r"WITH closed AS (
       UPDATE fulfillment_postage_label_operations
       SET status = 'failed-safe', closed_reason = $11, completed_at = $5::text::timestamptz, updated_at = $5::text::timestamptz
       WHERE operation_id = $1 AND tenant_id = $2 AND claim_token = $3
         AND lifecycle_generation = $4 AND claim_expires_at > $5::text::timestamptz
         AND operation_kind = 'purchase-usps-label' AND status = $10
       RETURNING subject_kind, subject_id, tenant_id, seller_account_id, provider_name, provider_mode
     ), digested AS (
       SELECT *, encode(sha256(convert_to(E'unused-label-void/v1\n' || provider_name || E'\n' || provider_mode
         || E'\n' || $6::text, 'UTF8')), 'hex') AS digest FROM closed
     ), named AS (
       SELECT *, 'cs_ful_' || translate(rtrim(encode(sha256(convert_to(E'postage-provider/v1\n' || digest, 'UTF8')),
         'base64'), '='), '+/', '-_') AS provider_key FROM digested
     )
     INSERT INTO fulfillment_postage_label_operations (
       operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
       key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
       provider_idempotency_key, provider_shipment_id, provider_label_id, tracking_identifier,
       request_json, status, lifecycle_generation, provider_invoked, created_at, updated_at
     ) SELECT 'postage-operation/v1:' || tenant_id || ':' || seller_account_id || ':' || digest,
       'pop_' || gen_random_uuid()::text, 'orphan-label-void', subject_kind, subject_id, tenant_id, seller_account_id,
       digest, digest, 'void:' || $6::text, provider_name, provider_mode, provider_key, provider_key,
       $6::text, $7::text, $8::text, $9::text::jsonb, 'reserved', 0, false, $5::text::timestamptz, $5::text::timestamptz
       FROM named
     ON CONFLICT DO NOTHING
     RETURNING operation_id";

/// `reserveChannelLabelVoid` for a purchase, which works out the names the incumbent computes
/// beforehand (`channelLabelVoidDigest`, `opaqueProviderKey`).
pub const VOID_LABEL: &str = r"WITH digested AS (
       SELECT *, encode(sha256(convert_to(E'channel-postage-void/v1\n' || operation_id, 'UTF8')), 'hex') AS digest
       FROM fulfillment_postage_label_operations WHERE operation_id = $1 AND tenant_id = $2
     ), named AS (
       SELECT *, 'cs_ful_' || translate(rtrim(encode(sha256(convert_to(E'postage-provider/v1\n' || digest, 'UTF8')),
         'base64'), '='), '+/', '-_') AS provider_key FROM digested
     )
     INSERT INTO fulfillment_postage_label_operations (
       operation_key, operation_id, operation_kind, subject_kind, subject_id, tenant_id, seller_account_id,
       key_digest, request_hash, target_key, provider_name, provider_mode, idempotency_key,
       provider_idempotency_key, request_json, status, lifecycle_generation,
       provider_invoked, created_at, updated_at
     ) SELECT 'postage-operation/v1:' || tenant_id || ':' || seller_account_id || ':' || digest,
       'pop_' || gen_random_uuid()::text, 'void-label', subject_kind, subject_id, tenant_id, seller_account_id,
       digest, digest, 'void:' || operation_id, provider_name, provider_mode, provider_key, provider_key,
       $3::text::jsonb, 'reserved', 0, false, $4::text::timestamptz, $4::text::timestamptz
       FROM named WHERE EXISTS (
         SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
         WHERE authority.channel_fulfillment_record_id = named.subject_id
           AND authority.status = 'resolved'
           AND authority.tenant_id = named.tenant_id
           AND authority.seller_account_id = named.seller_account_id)
     RETURNING operation_id";

/// What `closeGivenUpLabel` closes with the void: the label's purchase and the holds of
/// the orders it was combined with.
pub const CLOSE_PURCHASE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = 'failed-safe', closed_reason = 'label-voided',
         claim_token = NULL, claim_expires_at = NULL, lifecycle_generation = lifecycle_generation + 1,
         completed_at = COALESCE(completed_at, $6::text::timestamptz), updated_at = $6::text::timestamptz
     WHERE tenant_id = $1 AND seller_account_id = $2
       AND subject_kind = 'channel-fulfillment-record' AND operation_kind = 'purchase-usps-label'
       AND ((operation_id = $3 AND status = 'effect-applied')
         OR (subject_id = ANY($4::text[]) AND status IN ('reserved', 'effect-applied')
           AND request_json->>'batch' = $5 AND request_json->>'combinedInto' = $7))";

pub const RESERVED: &str = "reserved";
pub const INVOKING: &str = "invoking";
pub const AMBIGUOUS: &str = "ambiguous";
pub const SUCCEEDED: &str = "provider-succeeded";
pub const APPLIED: &str = "effect-applied";
pub const FAILED: &str = "failed-safe";

/// Why nobody has an operation's answer.
pub const UNKNOWN: &str = "invocation-outcome-unknown";

/// Why a void the carrier refused is closed.
pub const REJECTED: &str = "provider-refund-rejected";

/// Why a reservation is closed before it reaches the carrier.
pub const ACCOUNT_CHANGED: &str = "postage-account-changed";
pub const NOT_TAKEN: &str = "shipment-refuses-postage-operation";
pub const PAYMENT_DISPUTED: &str = "payment-disputed";
/// Something failed on our side before the carrier was asked.
pub const FAILED_BEFORE_CARRIER: &str = "failed-before-carrier";

/// Why the void of an unused label is closed when its shipment has the label after all.
pub const IN_USE: &str = "label-in-use";
/// Why a purchase is closed whose label is given back: the shipment no longer takes one, or
/// the carrier sold it without the insurance asked for.
pub const NOT_NEEDED: &str = "label-voided";
pub const UNINSURED: &str = "label-uninsured";
/// What the shipment is told of the second.
pub const UNINSURED_CODE: &str = "postage_label_uninsured";
pub const UNINSURED_WORDS: &str = "The carrier sold this label without the insurance this shipment needs, so we didn't use it and will ask for a refund. You weren't charged for it. You can buy a new label. If this happens again, contact support.";
/// Why a purchase that bought nothing is closed: it failed before the label was asked for,
/// or the carrier holds no label for it.
pub const BEFORE_BUYING: &str = "refused-before-buying";
pub const NOT_PURCHASED: &str = "provider-not-purchased";
/// What the shipment is told of the second.
pub const NOT_PURCHASED_CODE: &str = "postage_not_purchased";
pub const NOT_PURCHASED_WORDS: &str =
    "The carrier sold no label for this purchase. You can try again.";

/// Where a claimed operation goes, and what is stored with it. None keeps what is there.
#[derive(Clone, Copy)]
pub struct Move<'a> {
    pub to: &'static str,
    pub invoked: Option<bool>,
    /// Its shipment, label and tracking number.
    pub ids: [Option<&'a str>; 3],
    pub result: Option<&'a str>,
    pub why: Option<&'a str>,
    pub completed: Option<&'a str>,
}

impl Move<'_> {
    pub fn to(to: &'static str) -> Self {
        Self {
            to,
            invoked: None,
            ids: [None; 3],
            result: None,
            why: None,
            completed: None,
        }
    }
}

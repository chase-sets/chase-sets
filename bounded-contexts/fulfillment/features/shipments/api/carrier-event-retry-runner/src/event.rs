//! What one stored carrier event does, and the statements that store it: for the pass that tries events
//! again, and for the API that takes them in.
use crate::{REFUNDED, TRACKING, Told};
use chase_sets_fulfillment_postage_operation_runner::shipment::{
    Halt, Shipment,
    carrier::{Recorded, Unrecorded, Void},
};

/// Each claim counts as a try.
pub const CLAIM: &str = "UPDATE fulfillment_postage_provider_events
     SET claim_token = gen_random_uuid()::text, claim_generation = claim_generation + 1,
         claim_expires_at = $3::text::timestamptz + interval '60 seconds', receipt_version = receipt_version + 1
     WHERE provider_event_id = $1 AND payload_hash = $2
       AND handoff_state IN ('reserved', 'outbound-pending', 'return-pending', 'unmatched')
       AND (claim_token IS NULL OR claim_expires_at <= $3::text::timestamptz)
     RETURNING claim_token, event_json, receipt_version";
/// `findSubjectForPostageProviderEvent`
pub const SUBJECT: &str = r#"WITH candidate_subjects AS (
       SELECT
         'shipment'::text AS subject_kind,
         page.shipment_id AS subject_id,
         page.shipment_id,
         authority.tenant_id,
         page.seller_account_id,
         page.status,
         page.label_status,
         page.label_refund_status,
         page.label_voided_at,
         page.tracking_identifier,
         page.postage_provider_shipment_id,
         page.postage_provider_label_id,
         page.postage_provider_label_id AS refund_postage_provider_label_id,
         NULL::text AS matched_void_operation_key,
         NULL::text AS matched_void_operation_kind,
         NULL::text AS matched_void_operation_refund_status,
         NULL::text AS matched_void_operation_id,
         NULL::text AS matched_void_operation_status,
         NULL::integer AS matched_void_operation_lifecycle_generation,
         NULL::text AS matched_void_operation_updated_at,
         CASE WHEN $3::boolean THEN 1 ELSE 0 END AS match_priority,
         page.updated_at
       FROM fulfillment_shipment_pages AS page
       JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = page.shipment_id
        AND authority.status = 'resolved'
        AND authority.tenant_id = page.tenant_id
        AND authority.seller_account_id = page.seller_account_id
       WHERE page.postage_provider_name = $4
         AND page.postage_provider_mode = $5
         AND (
           ($1::text IS NOT NULL AND page.tracking_identifier = $1)
           OR ($2::text IS NOT NULL AND page.postage_provider_shipment_id = $2)
         )
       UNION ALL
       -- The purchase of the label finds its shipment while the page is behind or being rebuilt.
       SELECT
         'shipment'::text AS subject_kind,
         operation.subject_id,
         operation.subject_id AS shipment_id,
         authority.tenant_id,
         authority.seller_account_id,
         NULL::text AS status,
         NULL::text AS label_status,
         NULL::text AS label_refund_status,
         NULL::timestamptz AS label_voided_at,
         operation.tracking_identifier,
         operation.provider_shipment_id AS postage_provider_shipment_id,
         operation.provider_label_id AS postage_provider_label_id,
         operation.provider_label_id AS refund_postage_provider_label_id,
         NULL::text AS matched_void_operation_key,
         NULL::text AS matched_void_operation_kind,
         NULL::text AS matched_void_operation_refund_status,
         NULL::text AS matched_void_operation_id,
         NULL::text AS matched_void_operation_status,
         NULL::integer AS matched_void_operation_lifecycle_generation,
         NULL::text AS matched_void_operation_updated_at,
         2 AS match_priority,
         operation.updated_at
       FROM fulfillment_postage_label_operations AS operation
       JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = operation.subject_id
        AND authority.status = 'resolved'
        AND authority.tenant_id = operation.tenant_id
        AND authority.seller_account_id = operation.seller_account_id
       WHERE operation.subject_kind = 'shipment'
         AND operation.operation_kind = 'purchase-usps-label'
         AND operation.provider_name = $4
         AND operation.provider_mode = $5
         AND (
           ($1::text IS NOT NULL AND operation.tracking_identifier = $1)
           OR ($2::text IS NOT NULL AND operation.provider_shipment_id = $2)
         )
       UNION ALL
       SELECT
         'shipment'::text AS subject_kind,
         operation.subject_id,
         operation.subject_id AS shipment_id,
         authority.tenant_id,
         authority.seller_account_id,
         NULL::text AS status,
         NULL::text AS label_status,
         NULL::text AS label_refund_status,
         NULL::timestamptz AS label_voided_at,
         NULL::text AS tracking_identifier,
         NULL::text AS postage_provider_shipment_id,
         NULL::text AS postage_provider_label_id,
         COALESCE(
           operation.provider_label_id,
           operation.request_json #>> '{providerLabelId}'
         ) AS refund_postage_provider_label_id,
         operation.operation_key AS matched_void_operation_key,
         operation.operation_kind AS matched_void_operation_kind,
         operation.provider_result_json #>> '{refundStatus}' AS matched_void_operation_refund_status,
         operation.operation_id AS matched_void_operation_id,
         operation.status AS matched_void_operation_status,
         operation.lifecycle_generation AS matched_void_operation_lifecycle_generation,
         -- As text to the microsecond: a time read as a date loses the last three digits, and the
         -- void is then not found again when a step that stamps it with now() touched it last.
         to_char(
           operation.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
         ) AS matched_void_operation_updated_at,
         0 AS match_priority,
         operation.updated_at
       FROM fulfillment_postage_label_operations AS operation
       JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = operation.subject_id
        AND operation.subject_kind = 'shipment'
        AND authority.status = 'resolved'
        AND authority.tenant_id = operation.tenant_id
        AND authority.seller_account_id = operation.seller_account_id
       WHERE $3::boolean
         AND operation.operation_kind IN ('void-label', 'orphan-label-void')
         -- The shipment used this label after all, so its refund is the shipment's.
         AND operation.closed_reason IS DISTINCT FROM 'label-in-use'
         AND operation.provider_name = $4
         AND operation.provider_mode = $5
         AND (
           ($1::text IS NOT NULL AND (
             operation.tracking_identifier = $1
             OR operation.request_json #>> '{trackingIdentifier}' = $1
           ))
           OR ($2::text IS NOT NULL AND (
             operation.provider_shipment_id = $2
             OR operation.request_json #>> '{providerShipmentId}' = $2
           ))
          )
       UNION ALL
       SELECT
         operation.subject_kind,
         operation.subject_id,
         NULL::text AS shipment_id,
         authority.tenant_id,
         authority.seller_account_id,
         NULL::text AS status,
         NULL::text AS label_status,
         NULL::text AS label_refund_status,
         NULL::timestamptz AS label_voided_at,
         operation.tracking_identifier,
         operation.provider_shipment_id AS postage_provider_shipment_id,
         NULL::text AS postage_provider_label_id,
         NULL::text AS refund_postage_provider_label_id,
         NULL::text AS matched_void_operation_key,
         NULL::text AS matched_void_operation_kind,
         NULL::text AS matched_void_operation_refund_status,
         NULL::text AS matched_void_operation_id,
         NULL::text AS matched_void_operation_status,
         NULL::integer AS matched_void_operation_lifecycle_generation,
         NULL::text AS matched_void_operation_updated_at,
         0 AS match_priority,
         operation.updated_at
       FROM fulfillment_postage_label_operations AS operation
       JOIN fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
         ON authority.channel_fulfillment_record_id = operation.subject_id
        AND authority.status = 'resolved'
        AND authority.tenant_id = operation.tenant_id
        AND authority.seller_account_id = operation.seller_account_id
       WHERE operation.subject_kind = 'channel-fulfillment-record'
         AND (
           ($1::text IS NOT NULL AND operation.tracking_identifier = $1)
           OR ($2::text IS NOT NULL AND operation.provider_shipment_id = $2)
         )
     )
     SELECT DISTINCT ON (subject_kind, subject_id)
       subject_kind,
       subject_id,
       tenant_id,
       seller_account_id,
       refund_postage_provider_label_id,
       matched_void_operation_kind,
       matched_void_operation_refund_status,
       matched_void_operation_id,
       matched_void_operation_status,
       matched_void_operation_lifecycle_generation,
       matched_void_operation_updated_at
     FROM candidate_subjects
     ORDER BY subject_kind, subject_id, match_priority ASC, updated_at DESC
     LIMIT 2"#;
/// `quarantineShipmentTenantBinding`
pub const QUARANTINE: &str = "UPDATE fulfillment_shipment_tenant_resolutions
     SET status = 'quarantined', tenant_id = NULL, seller_account_id = NULL,
         reason_code = 'postage-webhook-authority-mismatch', resolved_at = now()
     WHERE shipment_id = $1 AND tenant_id = $2 AND status = 'resolved'";
/// `recordPostageVoidOperationTerminal`
pub const SETTLE: &str = "UPDATE fulfillment_postage_label_operations
     SET status = CASE WHEN $7 = 'refunded' THEN 'effect-applied' ELSE 'failed-safe' END,
         provider_result_json = jsonb_build_object(
           'refundStatus', $7::text,
           'refundReference', $8::text,
           'voidedAt', $9::text
         ),
         closed_reason = CASE WHEN $7 = 'rejected' THEN 'provider-refund-rejected' ELSE NULL END,
         completed_at = $9::text::timestamptz,
         updated_at = GREATEST(updated_at, $9::text::timestamptz)
     WHERE operation_id = $1
       AND tenant_id = $2
       AND subject_kind = 'shipment'
       AND subject_id = $3
       AND operation_kind IN ('void-label', 'orphan-label-void')
       AND status = $4
       AND lifecycle_generation = $5
       AND updated_at = $6::text::timestamptz";
/// `recordProcessedPostageProviderEvent`, and the quarantines beside it, which name no
/// subject and leave the one that is there.
pub const RECORD: &str = "UPDATE fulfillment_postage_provider_events
     SET handoff_state = $4,
         processing_result = $5,
         subject_kind = CASE WHEN $4 = 'quarantined' THEN subject_kind ELSE $6::text END,
         subject_id = CASE WHEN $4 = 'quarantined' THEN subject_id ELSE $7::text END,
         receipt_version = receipt_version + 1
     WHERE provider_event_id = $1 AND payload_hash = $2 AND claim_token = $3";

/// `reserveReturnTrackingEvent`, from what the event's own row has of it.
pub const RECEIVE: &str = "INSERT INTO fulfillment_return_shipment_provider_events (
       provider_event_id, provider_name, provider_mode, event_kind, provider_object_reference,
       return_shipment_id, tracking_identifier, status, status_detail, semantic_milestone,
       occurred_at, received_at, processing_result, payload_json, payload_hash, handoff_state
     )
     SELECT provider_event_id, provider_name, provider_mode, event_kind, provider_object_reference,
       NULL, tracking_identifier, status, status_detail, NULL,
       occurred_at, received_at, 'reserved', payload_json, encode(sha256(convert_to($2::text, 'UTF8')), 'hex'), 'reserved'
     FROM fulfillment_postage_provider_events
     WHERE provider_event_id = $1
     ON CONFLICT (provider_event_id) DO NOTHING";
pub const RECEIVED: &str =
    "SELECT payload_hash IS NOT DISTINCT FROM encode(sha256(convert_to($2::text, 'UTF8')), 'hex') AS is_same,
       handoff_state = 'completed' AS is_done,
       claim_token IS NOT NULL AND claim_expires_at > $3::text::timestamptz AS is_held
     FROM fulfillment_return_shipment_provider_events
     WHERE provider_event_id = $1
     FOR UPDATE";
/// `findReturnShipmentForTracking`
pub const RETURN: &str = "SELECT return_shipment_id, remedy_id, policy_version
     FROM fulfillment_return_shipment_operator_pages
     WHERE ($1::text IS NOT NULL AND tracking_identifier = $1)
        OR ($2::text IS NOT NULL AND postage_provider_shipment_id = $2)
     ORDER BY updated_at DESC, return_shipment_id DESC
     LIMIT 1";
/// `recordProcessedReturnTrackingEvent`, with the claim before it.
pub const KEEP: &str = "UPDATE fulfillment_return_shipment_provider_events AS kept
     SET return_shipment_id = $2,
         status = event.status,
         status_detail = event.status_detail,
         semantic_milestone = $3,
         processing_result = $4,
         payload_json = event.payload_json,
         handoff_state = CASE WHEN $4 = 'unmatched' THEN 'unmatched' ELSE 'completed' END,
         claim_generation = kept.claim_generation + 1,
         claim_token = NULL,
         claim_expires_at = NULL
     FROM fulfillment_postage_provider_events AS event
     WHERE kept.provider_event_id = $1 AND event.provider_event_id = $1";

/// What an event's row says of how it ended.
pub struct Ending<'a> {
    pub state: &'static str,
    pub result: String,
    pub subject: Option<(&'a str, &'a str)>,
}

impl<'a> Ending<'a> {
    pub fn quarantined(result: &str) -> Self {
        Self {
            state: "quarantined",
            result: result.into(),
            subject: None,
        }
    }

    pub fn unmatched() -> Self {
        Self {
            state: "unmatched",
            result: "unmatched".into(),
            subject: None,
        }
    }

    pub fn completed(result: impl Into<String>, subject: Option<(&'a str, &'a str)>) -> Self {
        Self {
            state: "completed",
            result: result.into(),
            subject,
        }
    }
}

/// `PostageSubjectForProviderEvent`
pub struct Subject {
    pub kind: String,
    pub id: String,
    pub tenant: String,
    pub seller: String,
    /// The label a matched void gives back.
    pub label: Option<String>,
    pub void: Option<Matched>,
}

/// The void a refund was matched with, as it was read.
pub struct Matched {
    pub kind: String,
    pub refund: Option<String>,
    pub id: String,
    pub status: String,
    pub generation: i32,
    pub updated_at: String,
}

impl Subject {
    /// What the event records on this shipment. None for one that does not have the event's label.
    pub fn recorded(
        &self,
        told: &Told<'_>,
        shipment: Result<Shipment, Halt>,
    ) -> Result<Option<Recorded>, Unrecorded> {
        let shipment = shipment?;
        if !shipment.sold_by(&self.seller) {
            return Err(Unrecorded::Poisoned);
        }
        let (tracking, parcel) = told.names();
        let news = told.news();
        if self.void.is_none() && !shipment.shows(tracking, parcel) {
            return Ok(None);
        }
        let recorded = match told.kind {
            TRACKING => shipment.track(news)?,
            REFUNDED => {
                let void = self.void.as_ref().map(|void| Void {
                    unused: void.kind == "orphan-label-void",
                    label: self.label.as_deref(),
                    refund: void.refund.as_deref(),
                });
                shipment.refund(news, void.as_ref())?
            }
            _ => Recorded {
                events: Vec::new(),
                result: "recorded",
                settles: None,
            },
        };
        Ok(Some(recorded))
    }
}

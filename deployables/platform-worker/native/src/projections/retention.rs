//! The rows each context no longer keeps, deleted by one scheduled job over
//! every context's database: the worker's `retention-sweeps` runner
//! (platform-runtime/retention-sweep.ts). The contexts own these policies. Their
//! modules declare them, and native-retention-sweeps.test.ts holds this table to
//! the declarations.
use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::Schedule,
    sweeps::{CONTROL, Done, Sweep, run_sweeps_fenced},
};
use std::{num::NonZeroU32, time::Duration};

pub struct RetentionSweeps;

impl RetentionSweeps {
    /// Its target is one of the contexts it sweeps; `FURTHER` are the others.
    pub const SCHEDULE: Schedule = Schedule {
        name: "retention-sweeps",
        target: "catalog",
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(10).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
}

/// The contexts it opens beyond its target and the control plane.
pub const FURTHER: &[&str] = &[
    "auth",
    "authenticity",
    "channels",
    "checkout",
    "collections",
    "commercial-terms",
    "customer-feedback",
    "discovery",
    "fulfillment",
    "identity",
    "inventory",
    "marketplace",
    "notifications",
    "ordering",
    "payments",
    "platform-operations",
    "pricing",
    "public-presence",
    "settlement",
];

/// Contexts that keep projection poison and blocked-stream rows.
const EVENT_STORES: &[&str] = &[
    "auth",
    "authenticity",
    "catalog",
    "collections",
    "commercial-terms",
    "customer-feedback",
    "discovery",
    "fulfillment",
    "identity",
    "inventory",
    "marketplace",
    "notifications",
    "ordering",
    "payments",
    "platform-operations",
    "pricing",
    "public-presence",
    "settlement",
];

/// Contexts with a notification outbox.
const OUTBOXES: &[&str] = &[
    "auth",
    "discovery",
    "fulfillment",
    "marketplace",
    "notifications",
    "ordering",
    "payments",
    "platform-operations",
    "public-presence",
    "settlement",
];

const EVENT_STORE: [Sweep; 2] = [
    sweep(
        "resolved-projection-poison-events",
        "event_projection_poison_events",
        "candidate.state IN ('resolved', 'ignored') AND candidate.resolved_at < now() - interval '30 days'",
        "candidate.resolved_at ASC",
        6,
        500,
    ),
    sweep(
        "resolved-projection-blocked-streams",
        "event_projection_blocked_streams",
        "candidate.state = 'resolved' AND candidate.updated_at < now() - interval '30 days'",
        "candidate.updated_at ASC",
        6,
        500,
    ),
];

const OUTBOX: Sweep = sweep(
    "terminal-notification-outbox",
    "notification_outbox",
    "candidate.status IN ('sent', 'failed') AND candidate.updated_at < now() - interval '30 days'",
    "candidate.updated_at ASC, candidate.outbox_id ASC",
    6,
    500,
);

/// Each context's own sweeps, in its order.
const OWN: &[(&str, Sweep)] = &[
    (
        "auth",
        sweep(
            "terminal-invitation-acceptance-attempts",
            "auth_invitation_acceptance_attempts",
            "candidate.terminal_at IS NOT NULL AND candidate.terminal_at < now() - interval '30 days'",
            "candidate.terminal_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-sessions",
            "identity_sessions",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-session-lookup",
            "identity_session_lookup",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-magic-link-tokens",
            "identity_magic_link_tokens",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-phone-code-tokens",
            "identity_phone_code_tokens",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-auth-challenges",
            "identity_auth_challenges",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-session-tokens",
            "identity_session_tokens",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-account-selection-tokens",
            "identity_account_selection_tokens",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-social-login-states",
            "identity_social_login_states",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-guest-checkout-tokens",
            "identity_guest_checkout_tokens",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-guest-checkout-claim-tokens",
            "identity_guest_checkout_claim_tokens",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-ucp-oauth-authorization-codes",
            "identity_ucp_oauth_authorization_codes",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "auth",
        sweep(
            "expired-ucp-oauth-consent-requests",
            "identity_ucp_oauth_consent_requests",
            "candidate.expires_at < now() - interval '7 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "catalog",
        sweep(
            "stale-provider-option-query-cache",
            "catalog_provider_option_query_cache",
            "candidate.stale_until <= now()",
            "candidate.stale_until ASC",
            1,
            500,
        ),
    ),
    (
        "catalog",
        sweep(
            "terminal-item-alias-recompute-work",
            "catalog_item_alias_recompute_work",
            "candidate.status IN ('completed', 'failed') AND candidate.updated_at < now() - interval '30 days'",
            "candidate.updated_at ASC",
            6,
            500,
        ),
    ),
    (
        "catalog",
        sweep(
            "terminal-reference-record-alias-recompute-work",
            "catalog_reference_record_alias_recompute_work",
            "candidate.status IN ('completed', 'failed') AND candidate.updated_at < now() - interval '30 days'",
            "candidate.updated_at ASC",
            6,
            500,
        ),
    ),
    (
        "catalog",
        sweep(
            "terminal-scope-sync-batch-units",
            "catalog_scope_sync_batch_units",
            "candidate.state IN ('completed', 'failed', 'cancelled') AND candidate.updated_at < now() - interval '30 days'",
            "candidate.updated_at ASC",
            6,
            500,
        ),
    ),
    (
        "catalog",
        sweep(
            "terminal-scope-sync-batches",
            "catalog_scope_sync_batches",
            "candidate.status IN ('completed', 'partial', 'failed', 'cancelled') AND candidate.updated_at < now() - interval '30 days'",
            "candidate.updated_at ASC",
            6,
            500,
        ),
    ),
    (
        "channels",
        sweep(
            "connector-inbound-inventory-snapshot",
            "channel_connector_inbound_payloads",
            "candidate.inbound_kind = 'export' AND candidate.received_at < CURRENT_TIMESTAMP - make_interval(secs => 604800)",
            "candidate.received_at ASC, candidate.provider_event_id ASC",
            1,
            2,
        ),
    ),
    (
        "channels",
        sweep(
            "connector-inbound-order-observation",
            "channel_connector_inbound_payloads",
            "candidate.inbound_kind = 'order' AND candidate.received_at < CURRENT_TIMESTAMP - make_interval(secs => 7776000)",
            "candidate.received_at ASC, candidate.provider_event_id ASC",
            1,
            2,
        ),
    ),
    (
        "channels",
        sweep(
            "connector-inbound-fulfillment-observation",
            "channel_connector_inbound_payloads",
            "candidate.inbound_kind = 'channel-order-fulfillment-observation/v1' AND candidate.received_at < CURRENT_TIMESTAMP - make_interval(secs => 7776000)",
            "candidate.received_at ASC, candidate.provider_event_id ASC",
            1,
            2,
        ),
    ),
    (
        "channels",
        sweep(
            "seller-market-evidence-requests",
            "channel_seller_market_evidence_requests",
            "candidate.expires_at < CURRENT_TIMESTAMP - make_interval(secs => 604800)",
            "candidate.expires_at ASC, candidate.request_id ASC",
            1,
            500,
        ),
    ),
    (
        "channels",
        sweep(
            "channel-fulfillment-observations",
            "channel_fulfillment_observations",
            "candidate.received_at < CURRENT_TIMESTAMP - make_interval(secs => 7776000)",
            "candidate.received_at ASC, candidate.provider_event_id ASC",
            1,
            100,
        ),
    ),
    (
        "channels",
        sweep(
            "expired-ebay-oauth-attempts",
            "channels_ebay_oauth_attempts",
            "candidate.expires_at < CURRENT_TIMESTAMP",
            "candidate.expires_at ASC, candidate.state_hash ASC",
            1,
            500,
        ),
    ),
    (
        "channels",
        sweep(
            "expired-ebay-listing-census-reservations",
            "channels_ebay_listing_census_reservations",
            "candidate.reserved_at < CURRENT_TIMESTAMP - interval '2 days'",
            "candidate.reserved_at ASC, candidate.reservation_id ASC",
            1,
            500,
        ),
    ),
    (
        "channels",
        sweep(
            "settled-ebay-order-lines",
            "channels_ebay_order_lines",
            "candidate.sold_at < CURRENT_TIMESTAMP - interval '180 days' AND (candidate.checked_at IS NOT NULL OR (candidate.state='recorded' AND NOT candidate.cancelled AND candidate.detail IS NULL))",
            "candidate.sold_at ASC, candidate.connection_id ASC, candidate.order_id ASC, candidate.line_item_id ASC",
            1,
            500,
        ),
    ),
    (
        "channels",
        sweep(
            "forgotten-ebay-listing-refusals",
            "channels_ebay_new_listings",
            "candidate.due_at IS NULL AND candidate.requested_at < CURRENT_TIMESTAMP - interval '90 days'",
            "candidate.requested_at ASC, candidate.connection_id ASC, candidate.listing_id ASC",
            1,
            500,
        ),
    ),
    (
        "checkout",
        sweep(
            "terminal-session-pages",
            "checkout_session_pages",
            "(candidate.cancelled_at IS NOT NULL OR jsonb_array_length(candidate.order_ids) > 0) AND candidate.updated_at < now() - interval '30 days'",
            "candidate.updated_at ASC",
            24,
            250,
        ),
    ),
    (
        "collections",
        sweep(
            "terminal-anonymous-saved-list-intents",
            "collections_anonymous_saved_list_intents",
            "candidate.status IN ('active', 'claimed', 'expired') AND candidate.expires_at < now() - interval '30 days' AND NOT EXISTS (SELECT 1 FROM collections_saved_list_operations operation WHERE operation.intent_id = candidate.intent_id)",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "collections",
        sweep(
            "terminal-saved-list-operations",
            "collections_saved_list_operations",
            "candidate.status IN ('applied', 'rejected', 'expired') AND candidate.terminal_at < now() - interval '30 days'",
            "candidate.terminal_at ASC",
            24,
            500,
        ),
    ),
    (
        "customer-feedback",
        sweep(
            "expired-export-artifacts",
            "customer_feedback_csat_export_artifacts",
            "candidate.expires_at <= now()",
            "candidate.expires_at ASC",
            1,
            500,
        ),
    ),
    (
        "customer-feedback",
        sweep(
            "expired-privacy-audit",
            "customer_feedback_privacy_audit",
            "candidate.occurred_at < now() - make_interval(days => 2555)",
            "candidate.occurred_at ASC",
            24,
            500,
        ),
    ),
    (
        "customer-feedback",
        sweep(
            "expired-response-privacy-audit",
            "customer_feedback_response_privacy_audit",
            "candidate.occurred_at < now() - make_interval(days => 2555)",
            "candidate.occurred_at ASC",
            24,
            500,
        ),
    ),
    (
        "customer-feedback",
        sweep(
            "expired-export-audit",
            "customer_feedback_csat_export_audits",
            "candidate.started_at < now() - make_interval(days => 2555)",
            "candidate.started_at ASC",
            24,
            500,
        ),
    ),
    (
        "customer-feedback",
        sweep(
            "expired-retention-run-diagnostics",
            "customer_feedback_retention_runs",
            "candidate.completed_at < now() - make_interval(days => 90)",
            "candidate.completed_at ASC",
            24,
            500,
        ),
    ),
    (
        "discovery",
        sweep(
            "expired-anonymous-product-alert-intents",
            "discovery_anonymous_product_alert_intents",
            "candidate.status IN ('claimed', 'expired') AND candidate.expires_at < now() - interval '30 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "discovery",
        sweep(
            "expired-listing-photo-notification-decisions",
            "discovery_listing_photo_notification_decisions",
            "candidate.recorded_at < now() - interval '1 day'",
            "candidate.recorded_at ASC",
            1,
            500,
        ),
    ),
    (
        "fulfillment",
        sweep(
            "postage-provider-events",
            "fulfillment_postage_provider_events",
            "candidate.received_at < now() - interval '90 days'",
            "candidate.received_at ASC",
            6,
            500,
        ),
    ),
    (
        "fulfillment",
        sweep(
            "return-shipment-provider-events",
            "fulfillment_return_shipment_provider_events",
            "candidate.received_at < now() - interval '90 days'",
            "candidate.received_at ASC",
            6,
            500,
        ),
    ),
    (
        "fulfillment",
        sweep(
            "channel-ship-to-corrections",
            "fulfillment_channel_ship_to_corrections",
            "candidate.original_received_at < CURRENT_TIMESTAMP - make_interval(secs => 7776000) OR EXISTS ( SELECT 1 FROM fulfillment_account_pages account WHERE account.account_id = candidate.seller_account_id AND account.status = 'closed' )",
            "candidate.original_received_at ASC, candidate.record_id ASC",
            1,
            500,
        ),
    ),
    (
        "inventory",
        sweep(
            "completed-item-adjustment-idempotency",
            "inventory_item_adjustment_idempotency",
            "candidate.status = 'completed' AND candidate.completed_at < now() - interval '90 days'",
            "candidate.completed_at ASC",
            6,
            500,
        ),
    ),
    (
        "marketplace",
        sweep(
            "expired-anonymous-listing-draft-intents",
            "marketplace_anonymous_listing_draft_intents",
            "candidate.status IN ('claimed', 'expired') AND candidate.expires_at < now() - interval '30 days'",
            "candidate.expires_at ASC",
            24,
            500,
        ),
    ),
    (
        "marketplace",
        sweep(
            "old-unlisted-stock-reviews",
            "marketplace_unlisted_stock_reviews",
            "candidate.status IN ('ready', 'completed') AND candidate.updated_at < now() - interval '30 days'",
            "candidate.updated_at ASC",
            24,
            500,
        ),
    ),
    (
        "marketplace",
        sweep(
            "old-unlisted-stock-review-items",
            "marketplace_unlisted_stock_review_items",
            "NOT EXISTS (SELECT 1 FROM marketplace_unlisted_stock_reviews AS review WHERE review.account_id = candidate.account_id)",
            "candidate.updated_at ASC",
            24,
            5000,
        ),
    ),
    (
        "notifications",
        sweep(
            "mobile-message-provider-events",
            "notification_mobile_message_provider_events",
            "candidate.received_at < now() - interval '90 days'",
            "candidate.received_at ASC",
            6,
            500,
        ),
    ),
    (
        "notifications",
        sweep(
            "email-provider-events",
            "notification_email_provider_events",
            "candidate.received_at < now() - interval '90 days'",
            "candidate.received_at ASC",
            6,
            500,
        ),
    ),
    (
        "ordering",
        sweep(
            "released-listing-purchase-limit-claims",
            "ordering_listing_purchase_limit_claims",
            "candidate.status = 'released' AND candidate.released_at < now() - interval '30 days'",
            "candidate.released_at ASC",
            6,
            500,
        ),
    ),
    (
        "ordering",
        sweep(
            "released-seller-open-order-claims",
            "ordering_seller_open_order_claims",
            "candidate.status = 'released' AND candidate.released_at < now() - interval '30 days'",
            "candidate.released_at ASC",
            6,
            500,
        ),
    ),
    (
        "ordering",
        sweep(
            "expired-offer-order-admissions",
            "ordering_offer_order_admissions",
            "candidate.expires_at < now() - interval '30 days'",
            "candidate.expires_at ASC",
            6,
            500,
        ),
    ),
    (
        "ordering",
        sweep(
            "expired-listing-quantity-claims",
            "ordering_listing_quantity_claims",
            "candidate.expires_at < now() - interval '30 days'",
            "candidate.expires_at ASC",
            6,
            500,
        ),
    ),
    (
        "payments",
        sweep(
            "provider-webhook-events",
            "payments_provider_webhook_events",
            "candidate.received_at < now() - interval '90 days'",
            "candidate.received_at ASC",
            6,
            500,
        ),
    ),
    (
        "payments",
        sweep(
            "provider-idempotency-keys",
            "payments_provider_idempotency_keys",
            "candidate.created_at < now() - interval '90 days'",
            "candidate.created_at ASC",
            6,
            500,
        ),
    ),
    (
        "payments",
        sweep(
            "terminal-payment-creation-reservations",
            "payments_payment_creation_reservations",
            "candidate.status IN ('failed', 'released') AND candidate.release_pending IS NOT TRUE AND candidate.updated_at < now() - interval '90 days'",
            "candidate.updated_at ASC",
            6,
            500,
        ),
    ),
    (
        "pricing",
        sweep(
            "pricing-seller-market-captures",
            "pricing_seller_market_captures",
            "candidate.captured_at < CURRENT_TIMESTAMP - make_interval(secs => 15552000)",
            "candidate.captured_at ASC, candidate.request_id ASC, candidate.provider_product_id ASC",
            1,
            100,
        ),
    ),
    (
        "pricing",
        sweep(
            "pricing-seller-market-subject-withdrawals",
            "pricing_seller_market_subject_withdrawals",
            "candidate.withdrawn_through < CURRENT_TIMESTAMP - make_interval(secs => 15638400)",
            "candidate.withdrawn_through ASC, candidate.subject ASC",
            1,
            500,
        ),
    ),
    (
        "settlement",
        sweep(
            "money-movement-webhook-events",
            "settlement_money_movement_webhook_events",
            "candidate.received_at < now() - interval '90 days'",
            "candidate.received_at ASC",
            6,
            500,
        ),
    ),
    (
        "settlement",
        sweep(
            "provider-idempotency-keys",
            "settlement_provider_idempotency_keys",
            "candidate.created_at < now() - interval '90 days'",
            "candidate.created_at ASC",
            6,
            500,
        ),
    ),
    (
        "settlement",
        sweep(
            "payout-request-idempotency",
            "settlement_payout_request_idempotency",
            "candidate.created_at < now() - interval '90 days'",
            "candidate.created_at ASC",
            6,
            500,
        ),
    ),
    (
        "settlement",
        sweep(
            "wallet-spend-holds",
            "settlement_wallet_spend_holds",
            "candidate.status = 'released' AND candidate.released_at < now() - interval '90 days'",
            "candidate.released_at ASC",
            6,
            500,
        ),
    ),
    (
        "platform-control",
        sweep(
            "expired-worker-heartbeats",
            "platform_worker_heartbeats",
            "candidate.heartbeat_at < now() - interval '7 days'",
            "candidate.heartbeat_at ASC, candidate.worker_id ASC",
            6,
            500,
        ),
    ),
    (
        "platform-control",
        sweep(
            "terminal-projection-operations",
            "platform_projection_operations",
            "candidate.state IN ('succeeded', 'failed', 'cancelled') AND candidate.completed_at < now() - interval '90 days'",
            "candidate.completed_at ASC",
            6,
            500,
        ),
    ),
    (
        "platform-control",
        sweep(
            "terminal-projection-operation-events",
            "platform_projection_operation_events",
            "candidate.created_at < now() - interval '30 days' AND EXISTS ( SELECT 1 FROM platform_projection_operations AS operation WHERE operation.operation_id = candidate.operation_id AND operation.state IN ('succeeded', 'failed', 'cancelled') AND operation.completed_at < now() - interval '30 days' )",
            "candidate.created_at ASC",
            6,
            500,
        ),
    ),
    (
        "platform-control",
        sweep(
            "stale-projection-status-snapshots",
            "platform_projection_status_snapshots",
            "candidate.updated_at < now() - interval '7 days'",
            "candidate.updated_at ASC",
            24,
            500,
        ),
    ),
    (
        "platform-control",
        sweep(
            "unused-realtime-stream-counters",
            "platform_realtime_stream_counters",
            "candidate.counter_key <> 'global' AND candidate.updated_at < now() - interval '1 day' AND NOT EXISTS ( SELECT 1 FROM platform_realtime_stream_leases AS lease WHERE candidate.counter_key = 'connection:' || lease.connection_key )",
            "candidate.updated_at ASC",
            6,
            500,
        ),
    ),
];

const fn sweep(
    name: &'static str,
    table: &'static str,
    predicate: &'static str,
    order: &'static str,
    hours: i32,
    batch: i64,
) -> Sweep {
    Sweep {
        name,
        table,
        predicate,
        order,
        interval_ms: hours * 60 * 60 * 1_000,
        batch,
    }
}

/// Every sweep by context, the control plane's last: a context's own, then its
/// event store's, then its outbox's.
pub fn sweeps() -> Vec<(&'static str, Vec<Sweep>)> {
    let contexts = [RetentionSweeps::SCHEDULE.target]
        .into_iter()
        .chain(FURTHER.iter().copied())
        .chain([CONTROL]);
    contexts
        .map(|context| {
            let own = OWN.iter().filter(|(owner, _)| *owner == context);
            let mut sweeps: Vec<Sweep> = own.map(|(_, sweep)| *sweep).collect();
            if EVENT_STORES.contains(&context) {
                sweeps.extend(EVENT_STORE);
            }
            if OUTBOXES.contains(&context) {
                sweeps.push(OUTBOX);
            }
            (context, sweeps)
        })
        .collect()
}

pub async fn run_retention_sweeps(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = RetentionSweeps::SCHEDULE;
    run_sweeps_fenced(&schedule, &sweeps(), interval_ms, target, control, owner).await
}

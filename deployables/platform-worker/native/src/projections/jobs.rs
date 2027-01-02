//! The scheduled worker jobs the host can run natively, each on a socket of its
//! own. A job is off unless the worker configures its socket together with its
//! interval, which of its contexts' appends notify the wake relay, and the binding of
//! every context it reads and writes.
use crate::{
    catalog_imports, dispatchers, durable_jobs, import_batches, realtime_outbox, retention,
    work_signals,
};
use chase_sets_auth_revocation_recovery_runner::postgres as revocations;
use chase_sets_auth_session_closure_recovery_runner::postgres as session_closures;
use chase_sets_auth_webhook_dispatch_runner::postgres as webhooks;
use chase_sets_catalog_authoring_jobs_runner::postgres as catalog_authoring;
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres as catalog_reviews, promotion::rollout as promotion_stops,
};
use chase_sets_catalog_provider_scope_refresh_runner::postgres as provider_scopes;
use chase_sets_catalog_recompute_jobs_runner::postgres as catalog_recomputes;
use chase_sets_channels_connection_health_runner::postgres as connection_health;
use chase_sets_channels_drift_runner::postgres as channel_drift;
use chase_sets_channels_ebay_card_origins_runner::postgres as ebay_origins;
use chase_sets_channels_ebay_credential_refresh_runner::postgres as ebay_credentials;
use chase_sets_channels_ebay_deletion_consumer_runner::postgres as ebay_deletions;
use chase_sets_channels_ebay_listing_check_runner::postgres as ebay_listings;
use chase_sets_channels_ebay_listing_comparison_runner::postgres as ebay_comparison;
use chase_sets_channels_ebay_listing_label_runner::postgres as ebay_labels;
use chase_sets_channels_ebay_listing_photos_runner::postgres as ebay_photos;
use chase_sets_channels_ebay_listing_stock_runner::postgres as ebay_stock;
use chase_sets_channels_ebay_orders_runner::postgres as ebay_orders;
use chase_sets_channels_ebay_receipt_expiry_runner::postgres as ebay_receipts;
use chase_sets_channels_ebay_setup_check_runner::postgres as ebay_setups;
use chase_sets_channels_live_export_snapshot_runner::postgres as live_exports;
use chase_sets_channels_observation_retry_runner::postgres::due as order_observations;
use chase_sets_channels_outbound_operations_runner::postgres::pass as channel_outbound;
use chase_sets_channels_tcgplayer_order_runner::postgres as tcgplayer_orders;
use chase_sets_customer_feedback_attention_runner::postgres::digest as feedback;
use chase_sets_discovery_embedding_enrichment_runner::postgres as search_embeddings;
use chase_sets_discovery_google_shopping_sync_runner::postgres::{
    self as google_shopping, lanes as google_lanes,
};
use chase_sets_fulfillment_carrier_event_retry_runner::postgres::{
    self as carrier_events, label_voids,
};
use chase_sets_fulfillment_postage_operation_runner::postgres as postage;
use chase_sets_fulfillment_return_label_runner::postgres as return_labels;
use chase_sets_inventory_channel_sku_rematch_runner::postgres as sku_rematch;
use chase_sets_inventory_checkout_hold_expiry_runner::postgres as checkout_holds;
use chase_sets_marketplace_managed_offer_work_runner::postgres as managed_offers;
use chase_sets_marketplace_review_opportunity_publication_runner::postgres as opportunities;
use chase_sets_marketplace_review_sweeps_runner::postgres as reviews;
use chase_sets_marketplace_seller_availability_sweeps_runner::postgres as seller_availability;
use chase_sets_marketplace_unlisted_stock_runner::postgres as unlisted_stock;
use chase_sets_ordering_api::interrupted as interrupted_orders;
use chase_sets_ordering_payment_deadline_runner::postgres as payment_deadlines;
use chase_sets_payments_api::reconciliation as payments;
use chase_sets_payments_refund_effect_runner::postgres as refund_effects;
use chase_sets_payments_wallet_funding_outcome_runner::postgres as wallet_fundings;
use chase_sets_platform_operations_cohort_sweep_runner::postgres as cohorts;
use chase_sets_platform_operations_gmv_runner::postgres as gmv;
use chase_sets_pricing_bulk_reprice_jobs_runner::postgres as bulk_reprices;
use chase_sets_pricing_forecast_ledger_runner::postgres as forecasts;
use chase_sets_pricing_market_estimate_runner::postgres as market_estimates;
use chase_sets_pricing_market_rollups_runner::postgres as market_rollups;
use chase_sets_pricing_recommendation_jobs_runner::postgres as recommendations;
use chase_sets_pricing_repricing_dry_run_jobs_runner::postgres as dry_runs;
use chase_sets_pricing_repricing_evaluation_jobs_runner::postgres as repricing_rounds;
use chase_sets_pricing_repricing_evaluation_runner::postgres as evaluations;
use chase_sets_pricing_repricing_signal_runner::postgres as repricing;
use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{Job, Schedule},
    lane::Lane,
    sweeps::Done,
};
use chase_sets_settlement_liability_runner::postgres as liability;
use chase_sets_settlement_payout_check_runner::postgres as payouts;
use chase_sets_settlement_wallet_sweeps_runner::postgres as wallets;
use chase_sets_support_evidence_cleanup_runner::postgres as evidence;
use chase_sets_support_request_page_runner::postgres::deadlines as support;
use std::{future::Future, pin::Pin};

pub type Pass<'a> = Pin<Box<dyn Future<Output = Result<Done, Error>> + 'a>>;

/// One registered job: its schedule, whose name is the incumbent runner's, the
/// contexts it opens beyond its own, its run verb, `<name>.run`, and its leased
/// pass at an interval in milliseconds against its context and the control plane.
pub struct HostedJob {
    pub schedule: Schedule,
    pub further: &'static [&'static str],
    pub verb: &'static str,
    pub run: for<'a> fn(i32, Endpoint<'a>, Endpoint<'a>, &'a str) -> Pass<'a>,
}

impl HostedJob {
    pub fn name(&self) -> &'static str {
        self.schedule.name
    }

    /// Every context it works on, its schedule's first.
    pub fn contexts(&self) -> impl Iterator<Item = &'static str> {
        [self.schedule.target]
            .into_iter()
            .chain(self.further.iter().copied())
    }
}

macro_rules! further {
    ($runner:ident) => {
        &[]
    };
    ($runner:ident $further:ident) => {
        $runner::$further
    };
}

macro_rules! jobs {
    ($($name:literal => $runner:ident::$run:ident, $job:ident $(, $further:ident)?;)*) => {
        pub const JOBS: &[HostedJob] = &[$(HostedJob {
            schedule: <$runner::$job>::SCHEDULE,
            further: further!($runner $($further)?),
            verb: concat!($name, ".run"),
            run: |interval, target, control, owner| {
                Box::pin(async move {
                    Ok($runner::$run(interval, target, control, owner).await?.into())
                })
            },
        }),*];
    };
}

// The name is the runner's own schedule name, which the registry's test checks. The realtime
// outbox clean-ups have no incumbent in the worker: the platform API has their work on a timer.
jobs! {
    "marketplace.seller-availability-restore-sweep" => seller_availability::run_restores, Restores;
    "marketplace.seller-away-window-start-sweep" => seller_availability::run_away_starts, AwayStarts;
    "marketplace.review-window-sweep" => reviews::run_window, Window;
    "marketplace.review-opportunity-reminder-sweep" => reviews::run_reminders, Reminders;
    "marketplace.review-opportunity-publication" => opportunities::run_publication, Publication;
    "marketplace.review-opportunity-backfill" => opportunities::run_backfill, Backfill;
    "marketplace.managed-offer-work" => managed_offers::run_work, ManagedOfferWork, FURTHER;
    "marketplace.managed-offer-recovery" => managed_offers::run_recovery, ManagedOfferRecovery;
    "marketplace.unlisted-stock-work" => unlisted_stock::run_unlisted_stock, UnlistedStock, FURTHER;
    "settlement.spend-hold-sweep" => wallets::run_spend_holds, SpendHolds;
    "settlement.seller-funds-release" => wallets::run_seller_funds, SellerFunds, FURTHER;
    "settlement.account-linkage-closer" => wallets::run_account_linkage, AccountLinkage;
    "settlement.liability-reconciliation" => liability::run_liability_reconciliation, LiabilityReconciliation;
    "settlement.payout-reconciliation" => payouts::run_payout_reconciliation, PayoutReconciliation, FURTHER;
    "job:settlement.payout-reconciliation-jobs.lane-1" => payouts::run_requested_payouts, RequestedPayouts;
    "ordering.payment-deadline-sweep" => payment_deadlines::run_payment_deadlines, PaymentDeadlines, FURTHER;
    "ordering.payment-dispute-lost" => payment_deadlines::run_lost_disputes, LostDisputes, FURTHER;
    "ordering.refunded-order-cancellation" => payment_deadlines::run_refunded_orders, RefundedOrders, FURTHER;
    "ordering.interrupted-order-release" => interrupted_orders::run_interrupted_orders, InterruptedOrders;
    "payments.refund-decisions" => refund_effects::run_refund_decisions, RefundDecisions;
    "payments.reconciliation" => payments::run_payment_reconciliation, PaymentReconciliation, FURTHER;
    "payments.wallet-funding-reconciliation" => wallet_fundings::run_wallet_funding_reconciliation, WalletFundingReconciliation, FURTHER;
    "pricing.market-rollups-closer" => market_rollups::run_market_rollups, MarketRollups;
    "pricing.repricing-drift-sweep" => repricing::run_drift_sweep, DriftSweep;
    "pricing.repricing-activity-digest" => evaluations::run_activity_digest, ActivityDigest;
    "pricing.forecast-grading" => forecasts::run_forecast_grading, ForecastGrading;
    "pricing.market-estimates-closer" => market_estimates::run_market_estimates, MarketEstimates;
    "pricing.demand-curve-closer" => market_estimates::run_demand_curves, DemandCurves;
    "pricing.evaluated-decision-recovery" => evaluations::run_decision_recovery, DecisionRecovery, FURTHER;
    "job:pricing.recommendation-jobs.lane-1" => recommendations::run_recommendations, Recommendations, FURTHER;
    "job:pricing.repricing-evaluation-jobs.lane-1" => repricing_rounds::run_evaluations, Evaluations, FURTHER;
    "job:pricing.bulk-reprice-jobs.lane-1" => bulk_reprices::run_bulk_reprices, BulkReprices, FURTHER;
    "job:pricing.repricing-dry-run-jobs.lane-1" => dry_runs::run_dry_runs, DryRuns, FURTHER;
    "customer-feedback.attention-digest" => feedback::run_digest, AttentionDigest;
    "platform-operations.support-request-deadline-sweep" => support::run_deadlines, Deadlines;
    "platform-operations.gmv-reconciliation" => gmv::run_gmv_reconciliation, GmvReconciliation, FURTHER;
    "platform-operations.seller-compliance-cohort-sweep" => cohorts::run_cohort_sweep, CohortSweep;
    "support-evidence-operation-cleanup" => evidence::run_support_evidence_cleanup, EvidenceCleanup;
    "fulfillment.return-shipment-deadline-sweep" => return_labels::run_deadline_sweep, DeadlineSweep;
    "fulfillment.return-label-purchase-reconciliation" => return_labels::run_purchase_reconciliation, PurchaseReconciliation;
    "fulfillment.support-return-labels" => return_labels::run_support_labels, SupportLabels;
    "fulfillment.postage-label-void-reconciliation" => label_voids::run_label_voids, LabelVoids, FURTHER;
    "fulfillment.channel-label-purchase-reconciliation" => postage::run_label_purchases, LabelPurchases, CHARGING;
    "fulfillment.postage-operation-reconciliation" => postage::run_postage_operations, PostageOperations;
    "fulfillment.carrier-event-retry" => carrier_events::run_carrier_event_retry, CarrierEventRetry;
    "channels.connector-liveness-sweep" => connection_health::run_connector_liveness, ConnectorLiveness;
    "channels.ebay-account-deletion-receipt-expiry" => ebay_receipts::run_receipt_expiry, ReceiptExpiry;
    "discovery.search-embedding-enrichment" => search_embeddings::run_enrichment, Enrichment;
    "discovery.google-shopping-maintenance" => google_shopping::run_maintenance, Maintenance;
    "discovery.google-shopping-diagnostics" => google_shopping::run_diagnostics, Diagnostics;
    "job:discovery.google-shopping-full-sync-jobs.lane-1" => google_lanes::run_full_sync, FullSync;
    "job:discovery.google-shopping-incremental-sync-jobs.lane-1" => google_lanes::run_incremental_sync, IncrementalSync;
    "job:discovery.google-shopping-diagnostics-jobs.lane-1" => google_lanes::run_diagnostics_refresh, DiagnosticsRefresh;
    "channels-order-fulfillment-observations" => order_observations::run_order_observations, OrderObservations;
    "channels-tcgplayer-orders" => tcgplayer_orders::run_tcgplayer_orders, TcgplayerOrders, FURTHER;
    "channels-live-export-snapshots" => live_exports::run_live_export_snapshots, LiveExportSnapshots, FURTHER;
    "channels-drift-reconciliation" => channel_drift::run_drift_reconciliation, DriftReconciliation;
    "channels.ebay-credential-refresh" => ebay_credentials::run_credential_refresh, CredentialRefresh;
    "channels.ebay-seller-setup-reconciliation" => ebay_setups::run_setup_check, SetupCheck;
    "channels.ebay-account-deletion-consumer" => ebay_deletions::run_deletion_consumer, DeletionConsumer, FURTHER;
    "channels-ebay-orders" => ebay_orders::run_orders, Orders, FURTHER;
    "job:channels.outbound-operations.lane-1" => channel_outbound::run_outbound_operations, OutboundOperations, FURTHER;
    "job:channels.ebay-listing-checks.lane-1" => ebay_listings::run_listing_checks, ListingChecks, FURTHER;
    "job:channels.ebay-listing-labels.lane-1" => ebay_labels::run_listing_labels, ListingLabels, FURTHER;
    "job:channels.ebay-listing-stock.lane-1" => ebay_stock::run_listing_stock, ListingStock;
    "job:channels.ebay-listing-photos.lane-1" => ebay_photos::run_listing_photos, ListingPhotos, FURTHER;
    "channels.ebay-listing-comparison" => ebay_comparison::run_listing_comparison, ListingComparison;
    "channels.ebay-card-origins" => ebay_origins::run_card_origins, CardOrigins, FURTHER;
    "inventory.channel-sku-rematch" => sku_rematch::run_channel_sku_rematch, ChannelSkuRematch;
    "inventory.checkout-hold-expiry" => checkout_holds::run_checkout_hold_expiry, CheckoutHoldExpiry, FURTHER;
    "job:inventory.import-batch-jobs.lane-1" => import_batches::run_import_batches, ImportBatches, FURTHER;
    "catalog.provider-scope-refresh" => provider_scopes::run_scope_refresh, ScopeRefresh;
    "catalog.product-measure-sweep" => catalog_recomputes::run_product_measure_sweep, ProductMeasureSweep;
    "catalog.display-identity-recompute" => catalog_recomputes::run_display_identity_recompute, DisplayIdentityRecompute;
    "job:catalog.authoring-bulk-jobs.lane-1" => catalog_authoring::run_authoring, Authoring, FURTHER;
    "job:catalog.source-observation-bulk-jobs.lane-1" => catalog_reviews::run_bulk_reviews, BulkReviews, FURTHER;
    "job:catalog.source-observation-bulk-jobs.lane-2" => catalog_reviews::run_second_bulk_reviews, SecondBulkReviews, FURTHER;
    "job:catalog.source-observation-integration-jobs.lane-1" => catalog_imports::run_imports, Imports, FURTHER;
    "retention-sweeps" => retention::run_retention_sweeps, RetentionSweeps, FURTHER;
    "durable-jobs.retention" => durable_jobs::run_durable_jobs, DurableJobs, FURTHER;
    "work-signals.cleanup" => work_signals::run_work_signals, WorkSignals;
    "catalog.realtime-outbox-cleanup" => realtime_outbox::run_catalog, Catalog;
    "discovery.realtime-outbox-cleanup" => realtime_outbox::run_discovery, Discovery;
    "marketplace.realtime-outbox-cleanup" => realtime_outbox::run_marketplace, Marketplace;
    "platform-operations.realtime-outbox-cleanup" => realtime_outbox::run_platform_operations, PlatformOperations;
    "pricing.realtime-outbox-cleanup" => realtime_outbox::run_pricing, Pricing;
    "auth.agent-grant-revocation-recovery" => revocations::run_revocation_recovery, RevocationRecovery, FURTHER;
    "auth.agent-webhook-dispatcher" => webhooks::run_webhook_dispatch, WebhookDispatch, FURTHER;
    "auth.session-closure-recovery" => session_closures::run_closure_recovery, ClosureRecovery, FURTHER;
    "auth.notification-dispatcher" => dispatchers::run_auth, Auth, FURTHER;
    "discovery.notification-dispatcher" => dispatchers::run_discovery, Discovery, FURTHER;
    "fulfillment.notification-dispatcher" => dispatchers::run_fulfillment, Fulfillment, FURTHER;
    "marketplace.notification-dispatcher" => dispatchers::run_marketplace, Marketplace, FURTHER;
    "notifications.notification-dispatcher" => dispatchers::run_notifications, Notifications, FEEDBACK;
    "ordering.notification-dispatcher" => dispatchers::run_ordering, Ordering, FURTHER;
    "payments.notification-dispatcher" => dispatchers::run_payments, Payments, FURTHER;
    "platform-operations.notification-dispatcher" => dispatchers::run_platform_operations, PlatformOperations, FURTHER;
    "public-presence.notification-dispatcher" => dispatchers::run_public_presence, PublicPresence, FURTHER;
    "settlement.notification-dispatcher" => dispatchers::run_settlement, Settlement, FURTHER;
}

/// How the jobs end that stand for no TypeScript runner of a worker: the platform API has a timer for
/// them.
pub const ALONE: &str = ".realtime-outbox-cleanup";

/// The one job that addresses people also takes whom from the worker
/// (`RECIPIENTS`), before its first pass.
pub const ADDRESSED: &str = "customer-feedback.attention-digest";
pub use feedback::address_team;

/// The one job that acts on nothing from before a time also takes that time from the
/// worker (`FROM`), before its first pass.
pub const SINCE: &str = "ordering.payment-dispute-lost";
pub use payment_deadlines::{from, is_utc_time};

/// The jobs that ask Stripe. The worker names its account with them (`STRIPE_KEY`
/// and, for another address than Stripe's own, `STRIPE_BASE`), before their first pass.
pub const PAID: &[&str] = &[
    "settlement.liability-reconciliation",
    "settlement.payout-reconciliation",
    "job:settlement.payout-reconciliation-jobs.lane-1",
    "ordering.payment-deadline-sweep",
    "payments.reconciliation",
    "payments.wallet-funding-reconciliation",
];
pub const STRIPE_KEY: &str = "NATIVE_STRIPE_SECRET_KEY";
pub const STRIPE_BASE: &str = "NATIVE_STRIPE_API_BASE_URL";

/// The job that settles wallet fundings, the group that turns them into added funds and
/// the job that applies those the group kept. The worker says with any of them whether
/// Settlement holds added funds (`PREPAID_BALANCE`: `on` or `off`), before its first pass.
pub const FUNDED: &[&str] = &[
    "settlement.payout-reconciliation",
    "payments.wallet-funding-reconciliation",
];
pub const PREPAID_BALANCE: &str = "NATIVE_PREPAID_BALANCE";
pub const FUNDING_GROUP: &str = "funding-source";

/// Says it to both runners, once. Whether this was the first time.
pub fn prepaid_balance(on: bool) -> bool {
    wallet_fundings::prepaid_balance(on)
        && chase_sets_settlement_wallet_funding_source_runner::postgres::prepaid_balance(on)
}

/// The jobs that ask EasyPost. The worker names its account with them (`EASYPOST_KEY`,
/// `EASYPOST_MODE` and, for another address than EasyPost's own, `EASYPOST_BASE`),
/// before their first pass.
pub const POSTAL: &[&str] = &[
    "fulfillment.return-shipment-deadline-sweep",
    "fulfillment.return-label-purchase-reconciliation",
    "fulfillment.support-return-labels",
    "fulfillment.postage-label-void-reconciliation",
    "fulfillment.channel-label-purchase-reconciliation",
    "fulfillment.postage-operation-reconciliation",
];
pub const EASYPOST_KEY: &str = "NATIVE_EASYPOST_API_KEY";
pub const EASYPOST_MODE: &str = "NATIVE_EASYPOST_MODE";
pub const EASYPOST_BASE: &str = "NATIVE_EASYPOST_API_BASE_URL";

/// The job that asks Voyage. The worker names its account with it, and how it asks
/// (`VOYAGE`), before its first pass.
pub const EMBEDDING: &str = "discovery.search-embedding-enrichment";
/// The key, the model and then whole numbers: the texts of a batch, the time one request
/// may take, the requests one batch may take, and the first and longest wait between them.
pub const VOYAGE: [&str; 7] = [
    "NATIVE_VOYAGE_API_KEY",
    "NATIVE_VOYAGE_MODEL",
    "NATIVE_VOYAGE_BATCH_SIZE",
    "NATIVE_VOYAGE_TIMEOUT_MS",
    "NATIVE_VOYAGE_MAX_ATTEMPTS",
    "NATIVE_VOYAGE_RETRY_BACKOFF_BASE_MS",
    "NATIVE_VOYAGE_RETRY_BACKOFF_MAX_MS",
];
/// A stand-in for Voyage on this machine. No worker names one.
pub const VOYAGE_BASE: &str = "NATIVE_VOYAGE_API_BASE_URL";

/// The jobs that queue work for Google, and reach no service themselves. The worker says
/// with either what they queue (`GOOGLE_SHOPPING`), before their first pass.
pub const QUEUING: &[&str] = &[
    "discovery.google-shopping-maintenance",
    "discovery.google-shopping-diagnostics",
];
/// Whether the work is to be sent, `live` or `dry-run`, and then numbers as the worker has
/// them: a sync's listings, the days until Google hears of one again, and a question's rows.
pub const GOOGLE_SHOPPING: [&str; 4] = [
    "NATIVE_GOOGLE_SHOPPING_MODE",
    "NATIVE_GOOGLE_SHOPPING_MAINTENANCE_BATCH_SIZE",
    "NATIVE_GOOGLE_SHOPPING_REFRESH_WINDOW_DAYS",
    "NATIVE_GOOGLE_SHOPPING_DIAGNOSTICS_BATCH_SIZE",
];

/// The lanes that ask Google. The worker says with any of them how far they may go
/// (`MERCHANT_REACH`) and with whose account (`MERCHANT`), before their first pass.
pub const MERCHANDISING: &[&str] = &[
    "job:discovery.google-shopping-full-sync-jobs.lane-1",
    "job:discovery.google-shopping-incremental-sync-jobs.lane-1",
    "job:discovery.google-shopping-diagnostics-jobs.lane-1",
];
/// `off` while the merchant sync is, with no account; `dry-run`, which sends nothing; or
/// `live`.
pub const MERCHANT_REACH: &str = "NATIVE_GOOGLE_MERCHANT_REACH";
pub const MERCHANT: [&str; 6] = [
    "NATIVE_GOOGLE_MERCHANT_ACCOUNT_ID",
    "NATIVE_GOOGLE_MERCHANT_DATA_SOURCE_ID",
    "NATIVE_GOOGLE_MERCHANT_COUNTRY",
    "NATIVE_GOOGLE_MERCHANT_LANGUAGE",
    "NATIVE_GOOGLE_MERCHANT_FEED_LABEL",
    "NATIVE_GOOGLE_MERCHANT_SECRET_NAME",
];
/// The record of who approved a live sync. A dry run may have one too.
pub const MERCHANT_APPROVAL: &str = "NATIVE_GOOGLE_MERCHANT_APPROVAL_REFERENCE";
/// The service account of a live sync, and only of one.
pub const MERCHANT_CREDENTIAL: &str = "NATIVE_GOOGLE_MERCHANT_CREDENTIAL";
/// A stand-in for Google on this machine, for a live sync. No worker names one.
pub const MERCHANT_BASE: &str = "NATIVE_GOOGLE_MERCHANT_API_BASE_URL";

/// The jobs of a worker with sellers' eBay accounts. The worker names with any of them its
/// application at eBay (`EBAY_ENVIRONMENT` and `EBAY`) and the keys that sellers' credentials
/// are sealed with (`EBAY_KEYRING`), before their first pass.
pub const SELLING: &[&str] = &[
    "channels.ebay-credential-refresh",
    "channels.ebay-seller-setup-reconciliation",
    "channels.ebay-account-deletion-consumer",
    "channels-ebay-orders",
    "job:channels.outbound-operations.lane-1",
    "job:channels.ebay-listing-checks.lane-1",
    "job:channels.ebay-listing-labels.lane-1",
    "job:channels.ebay-listing-stock.lane-1",
    "job:channels.ebay-listing-photos.lane-1",
    "channels.ebay-listing-comparison",
    "channels.ebay-card-origins",
];
/// `sandbox` or `production`, or `off` for a worker without an application.
pub const EBAY_ENVIRONMENT: &str = "NATIVE_EBAY_ENVIRONMENT";
pub const EBAY: [&str; 3] = [
    "NATIVE_EBAY_CLIENT_ID",
    "NATIVE_EBAY_CLIENT_SECRET",
    "NATIVE_EBAY_RUNAME",
];
/// As the worker's own setting has it, or nothing for a worker without one.
pub const EBAY_KEYRING: &str = "NATIVE_CHANNELS_CREDENTIAL_KEYRING_JSON";

/// One of them that works with the eBay listings a seller has only as far as sellers may ask
/// for it. The worker also says with it whether they may (`variable`: `on` or `off`), and
/// `enable` keeps that, before its first pass.
pub struct OnRequest {
    pub job: &'static str,
    pub variable: &'static str,
    pub enable: fn(bool) -> bool,
}
pub const ON_REQUEST: [OnRequest; 2] = [
    OnRequest {
        job: "job:channels.ebay-listing-labels.lane-1",
        variable: "NATIVE_EBAY_LISTING_LABELS",
        enable: ebay_labels::enable,
    },
    OnRequest {
        job: "job:channels.ebay-listing-stock.lane-1",
        variable: "NATIVE_EBAY_LISTING_STOCK",
        enable: ebay_stock::enable,
    },
];

/// The one that brings the photos of sellers' eBay listings. The worker says with it whether
/// sellers may ask for that (`BRINGS_PHOTOS`: `on` or `off`) and, only while they may, where
/// the photos of listings are made and kept (`PHOTOS` and, for another address than the
/// region's own at AWS, `PHOTOS_ENDPOINT`), before its first pass.
pub const PHOTOGRAPHING: &str = "job:channels.ebay-listing-photos.lane-1";
pub const BRINGS_PHOTOS: &str = "NATIVE_EBAY_LISTING_PHOTOS";
/// As `PICTURES`.
pub const PHOTOS: [&str; 8] = [
    "NATIVE_LISTING_PICTURE_MAKER",
    "NATIVE_LISTING_PICTURE_LIBRARY",
    "NATIVE_LISTING_PICTURE_PUBLIC_URL",
    "NATIVE_LISTING_PICTURE_BUCKET",
    "NATIVE_LISTING_PICTURE_REGION",
    "NATIVE_LISTING_PICTURE_ACCESS_KEY_ID",
    "NATIVE_LISTING_PICTURE_SECRET_ACCESS_KEY",
    "NATIVE_LISTING_PICTURE_PATH_STYLE",
];
pub const PHOTOS_ENDPOINT: &str = "NATIVE_LISTING_PICTURE_ENDPOINT";
pub use ebay_photos::{
    BucketSettings as PhotoBucket, Studio as PhotoStudio, StudioSettings as PhotoSettings,
    enable as bring_photos,
};

/// The job that asks the providers of Catalog's cards. The worker gives it, before its
/// first pass, what an operator set about asking them, each setting by its own name.
pub const LISTING: &str = "catalog.provider-scope-refresh";
/// Those settings: each that stops a question.
pub fn catalog_providers() -> impl Iterator<Item = &'static str> {
    provider_scopes::STOPS.into_iter()
}

/// The lanes that promote what an operator chose of the providers' records, two at most, and the one
/// that imports them and brings those promoted earlier up to date. The worker gives each, before its
/// first pass, every setting that may stop a promotion by its own name (`promotion_stops`), whether
/// this is production, `on` or `off` (`PROMOTES_IN_PRODUCTION`), how many records may be claimed at a
/// time (`CLAIMS`), and where it makes and keeps the cards' pictures (`PICTURES` and, for another
/// address than the region's own at AWS, `PICTURES_ENDPOINT`).
pub const PROMOTING: &str = "job:catalog.source-observation-bulk-jobs.lane-1";
pub const PROMOTING_TOO: &str = "job:catalog.source-observation-bulk-jobs.lane-2";
/// Each of them has an admission of its own, so that they work beside each other.
pub const PROMOTIONS: [&str; 2] = [PROMOTING, PROMOTING_TOO];
pub const IMPORTING: &str = "job:catalog.source-observation-integration-jobs.lane-1";
pub fn promotes(name: &str) -> bool {
    PROMOTIONS.contains(&name) || name == IMPORTING
}
pub fn promotion_stops() -> impl Iterator<Item = &'static str> {
    promotion_stops::SETTINGS.into_iter()
}
pub const PROMOTES_IN_PRODUCTION: &str = "NATIVE_CATALOG_PRODUCTION";
/// Whole numbers: of all jobs together and of one, by the lanes of every runtime.
pub const CLAIMS: [&str; 2] = ["NATIVE_CATALOG_CLAIMS", "NATIVE_CATALOG_CLAIMS_PER_JOB"];
/// The program that makes a picture's sizes, the libvips it does so with, the address anyone
/// reads the bucket at, and the bucket, whose last setting is `on` or `off`.
pub const PICTURES: [&str; 8] = [
    "NATIVE_CATALOG_PICTURE_MAKER",
    "NATIVE_CATALOG_PICTURE_LIBRARY",
    "NATIVE_CATALOG_PICTURE_PUBLIC_URL",
    "NATIVE_CATALOG_PICTURE_BUCKET",
    "NATIVE_CATALOG_PICTURE_REGION",
    "NATIVE_CATALOG_PICTURE_ACCESS_KEY_ID",
    "NATIVE_CATALOG_PICTURE_SECRET_ACCESS_KEY",
    "NATIVE_CATALOG_PICTURE_PATH_STYLE",
];
pub const PICTURES_ENDPOINT: &str = "NATIVE_CATALOG_PICTURE_ENDPOINT";
/// What the worker gives the lane that imports beside those: each further setting that may stop an
/// import (`catalog_imports::settings`), and the deployment's name, which says whose account the
/// usage of a provider belongs to.
pub const IMPORTS_FOR: &str = "NATIVE_CATALOG_ENVIRONMENT";
/// The key and the team that lane asks Scrydex with, both empty where the worker has no account there.
pub const SCRYDEX: [&str; 2] = ["NATIVE_CATALOG_SCRYDEX_KEY", "NATIVE_CATALOG_SCRYDEX_TEAM"];

/// Whether a job sends notifications. The worker says with one how it sends email
/// (`EMAIL_PROVIDER`: `noop` for not at all, or `amazon-ses` with every one of
/// `SES`), before its first pass.
pub fn sends(name: &str) -> bool {
    name.ends_with(".notification-dispatcher")
}
pub const EMAIL_PROVIDER: &str = "NATIVE_EMAIL_PROVIDER";
pub const SES: [&str; 6] = [
    "NATIVE_SES_REGION",
    "NATIVE_SES_ACCESS_KEY_ID",
    "NATIVE_SES_SECRET_ACCESS_KEY",
    "NATIVE_SES_FROM_EMAIL",
    "NATIVE_SES_CONFIGURATION_SET",
    "NATIVE_SES_SOURCE_ARN",
];

/// The job that deletes evidence files. The worker names with it the binding that allows
/// that, as it was declared and the deployment it was declared for (`EVIDENCE_BINDING`), and
/// the bucket the files are in (`EVIDENCE_BUCKET`, the last of them `on` or `off`, and, for
/// another address than the region's own at AWS, `EVIDENCE_ENDPOINT`), before its first pass.
pub const DELETING: &str = "support-evidence-operation-cleanup";
pub const EVIDENCE_BINDING: [&str; 4] = [
    "NATIVE_EVIDENCE_BINDING_JSON",
    "NATIVE_EVIDENCE_ENVIRONMENT",
    "NATIVE_EVIDENCE_INSTANCE",
    "NATIVE_EVIDENCE_IMPLEMENTATION",
];
pub const EVIDENCE_BUCKET: [&str; 5] = [
    "NATIVE_EVIDENCE_BUCKET",
    "NATIVE_EVIDENCE_REGION",
    "NATIVE_EVIDENCE_ACCESS_KEY_ID",
    "NATIVE_EVIDENCE_SECRET_ACCESS_KEY",
    "NATIVE_EVIDENCE_PATH_STYLE",
];
pub const EVIDENCE_ENDPOINT: &str = "NATIVE_EVIDENCE_ENDPOINT";

/// Recipients as the worker writes them: user ids joined by commas, or nothing
/// for none.
pub fn recipients(text: &str) -> Option<Vec<String>> {
    let ids: Vec<String> = match text {
        "" => Vec::new(),
        ids => ids.split(',').map(str::to_owned).collect(),
    };
    ids.iter().all(|id| !id.is_empty()).then_some(ids)
}

/// The contexts of a job whose appends notify the wake relay, as the worker writes them:
/// their names joined by commas, each once, or `off` for none.
pub fn wakes(job: &HostedJob, text: &str) -> Option<Vec<&'static str>> {
    let mut named = Vec::new();
    if text != "off" {
        for name in text.split(',') {
            let context = job.contexts().find(|context| *context == name)?;
            if named.contains(&context) {
                return None;
            }
            named.push(context);
        }
    }
    Some(named)
}

/// The environment variable that carries one of a job's settings: its socket
/// (`SOCKET`), its interval (`INTERVAL_MS`), which of its contexts' appends notify the
/// wake relay (`WAKES`) or whom it addresses (`RECIPIENTS`). A lane of durable work is
/// named as its incumbent runner is, `job:<workflow>.lane-<n>`.
pub fn variable(name: &str, setting: &str) -> String {
    format!(
        "NATIVE_JOB_{}_{setting}",
        name.to_ascii_uppercase().replace([':', '.', '-'], "_")
    )
}

/// An interval as the worker writes it: a positive whole number of milliseconds.
pub fn interval(text: &str) -> Option<i32> {
    text.parse()
        .ok()
        .filter(|ms: &i32| *ms > 0 && ms.to_string() == text)
}

/// A whole number of anything else, written the same way.
pub fn whole(text: &str) -> Option<u32> {
    interval(text)?.try_into().ok()
}

/// A positive number as the worker writes it, which may have a fraction.
pub fn number(text: &str) -> Option<f64> {
    let number = text.parse().ok();
    number.filter(|n: &f64| n.is_finite() && *n > 0.0)
}

/// Each registered job is well formed and named apart from the others, in its
/// variables too, and names each further context once. None names the control
/// plane, which every job has.
pub fn registry_valid() -> bool {
    JOBS.iter().enumerate().all(|(i, job)| {
        job.schedule.valid()
            && job.contexts().enumerate().all(|(i, context)| {
                context != "control" && !job.contexts().take(i).any(|other| other == context)
            })
            && job.verb.strip_suffix(".run") == Some(job.name())
            && JOBS[..i]
                .iter()
                .all(|other| variable(other.name(), "SOCKET") != variable(job.name(), "SOCKET"))
    })
}

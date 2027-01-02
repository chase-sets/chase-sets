//! The groups the host can serve through the shared projection runner's
//! endpoints (a source, a target and the control plane). Each is off unless the
//! worker configures its socket, `NATIVE_HOST_<NAME>_SOCKET`, together with the
//! bindings of the contexts its replay contract names.
use chase_sets_projection_runner::{
    Replay,
    postgres::{
        Applied, Endpoint, Endpoints, Error, GroupApplied, GroupRecovered, Projection, Recovered,
        Request, Retried, Terminals,
    },
};
use std::{future::Future, pin::Pin};

/// The groups that ask Stripe: each is served only with the worker's account, which comes
/// as it does for a job (`jobs::STRIPE_KEY`).
pub const PAID: &[&str] = &["dispute-submit"];

pub type Boxed<'a, T> = Pin<Box<dyn Future<Output = Result<Option<T>, Error>> + 'a>>;

/// One registered group: the socket name it is served under, its replay
/// contract and the stream prefixes it reads, and its leased entry points. A
/// group that reads the worker's marketplace indexing decision
/// (`CHASE_SETS_MARKETPLACE_INDEXING`) is served only with that decision, which
/// it attests; every entry point takes it, and the others ignore it. A reaction
/// attests that it is one, and is served only with the worker's decision whether
/// its appends notify the wake relay (`wakes_variable`); so is a projection that
/// signals, which appends too but attests nothing more. A group whose runner
/// opens further databases, to settle requests (`Terminals::Context`) or for its
/// handlers (`Projection::READS`), is served only with those contexts' bindings,
/// which it attests after its target's in that order.
pub struct Group {
    pub name: &'static str,
    pub replay: &'static Replay,
    pub streams: &'static [&'static str],
    pub indexing: bool,
    pub reaction: bool,
    pub signals: bool,
    pub terminals: Option<&'static str>,
    pub reads: &'static [&'static str],
    /// Its run, recover, rebuild and retry verbs: `<name>.run` and so on.
    pub verbs: [&'static str; 4],
    pub run: for<'a> fn(Endpoints<'a>, &'a str, bool) -> Boxed<'a, Applied>,
    pub recover: for<'a> fn(Endpoints<'a>, &'a str, bool, Request) -> Boxed<'a, Recovered>,
    pub retry: for<'a> fn(Endpoints<'a>, &'a str, bool, &'a str) -> Boxed<'a, Retried>,
}

impl Group {
    /// The contexts it opens beyond its source, target and control plane.
    pub fn further(&self) -> impl Iterator<Item = &'static str> {
        self.terminals.into_iter().chain(self.reads.iter().copied())
    }

    /// Whether its handlers append events to its target.
    pub const fn appends(&self) -> bool {
        self.reaction || self.signals
    }
}

/// A runner's replay contract: its own, one context's of a runner that serves
/// several contexts' groups (the shared platform-policy projection), or one
/// named contract of a runner that selects its group by value (Identity's
/// consent runner), or the contract a runner reports for the group it selects
/// (the seller metrics runner), so the attested contract is the one it runs.
macro_rules! replay_of {
    ($runner:ident) => {
        &$runner::REPLAY
    };
    ($runner:ident replay $replay:ident) => {
        &$runner::$replay
    };
    ($runner:ident $context:ident) => {
        &<$runner::$context as $runner::Context>::REPLAY
    };
    ($runner:ident selects $select:ident) => {
        $runner::postgres::replay($runner::Group::$select)
    };
}

/// One of two entry-point bodies: the first for a group that does not read the
/// indexing decision, the second (naming the runner's own endpoints type) for
/// one that does. Only the chosen one is expanded.
macro_rules! indexed {
    ([], $plain:tt, $indexed:tt) => {
        $plain
    };
    ([$ty:ident], $plain:tt, $indexed:tt) => {
        $indexed
    };
}

macro_rules! groups {
    ($($name:literal => $runner:ident, $(context: $context:ident,)? $(group: $group:ident, replay: $replay:ident,)? $(selects: $select:ident,)? $(indexing: $ty:ident,)? $(reaction: $reaction:ident,)? $(signals: $signals:ident,)? streams: $streams:expr;)*) => {
        pub const GROUPS: &[Group] = &[$({
            use $runner as runner;
            #[inline(never)]
            fn run<'a>(e: Endpoints<'a>, owner: &'a str, indexing: bool) -> Boxed<'a, Applied> {
                indexed!(
                    [$($ty)?],
                    ({
                        let _ = indexing;
                        Box::pin(runner::postgres::run_fenced$(::<runner::$context>)?($(runner::Group::$group,)? $(runner::Group::$select,)? e, owner))
                    }),
                    (Box::pin(runner::postgres::run_fenced(runner::postgres::$($ty)?::from(e), owner, indexing)))
                )
            }
            #[inline(never)]
            fn recover<'a>(e: Endpoints<'a>, owner: &'a str, indexing: bool, request: Request) -> Boxed<'a, Recovered> {
                indexed!(
                    [$($ty)?],
                    ({
                        let _ = indexing;
                        Box::pin(runner::postgres::recover_fenced$(::<runner::$context>)?($(runner::Group::$group,)? $(runner::Group::$select,)? e, owner, request))
                    }),
                    (Box::pin(runner::postgres::recover_fenced(runner::postgres::$($ty)?::from(e), owner, indexing, request)))
                )
            }
            #[inline(never)]
            fn retry<'a>(e: Endpoints<'a>, owner: &'a str, indexing: bool, stream: &'a str) -> Boxed<'a, Retried> {
                indexed!(
                    [$($ty)?],
                    ({
                        let _ = indexing;
                        Box::pin(runner::postgres::retry_fenced$(::<runner::$context>)?($(runner::Group::$group,)? $(runner::Group::$select,)? e, owner, stream))
                    }),
                    (Box::pin(runner::postgres::retry_fenced(runner::postgres::$($ty)?::from(e), owner, indexing, stream)))
                )
            }
            const INDEXING: &[&str] = &[$(stringify!($ty))?];
            const REACTION: &[bool] = &[$(<runner::postgres::$reaction as Projection>::REACTION)?];
            const SIGNALS: &[bool] = &[$(<runner::postgres::$signals as Projection>::SIGNALS)?];
            const TERMINALS: &[Terminals] = &[
                $(<runner::postgres::$reaction as Projection>::TERMINALS,)?
                $(<runner::postgres::$signals as Projection>::TERMINALS,)?
            ];
            const READS: &[&[&str]] = &[
                $(<runner::postgres::$reaction as Projection>::READS,)?
                $(<runner::postgres::$signals as Projection>::READS,)?
            ];
            Group {
                name: $name,
                replay: replay_of!(runner $($context)? $(replay $replay)? $(selects $select)?),
                streams: $streams,
                indexing: !INDEXING.is_empty(),
                reaction: matches!(REACTION, [true]),
                signals: matches!(SIGNALS, [true]),
                terminals: match TERMINALS {
                    [Terminals::Context(context)] => Some(context),
                    _ => None,
                },
                reads: match READS {
                    [reads] => reads,
                    _ => &[],
                },
                verbs: [
                    concat!($name, ".run"),
                    concat!($name, ".recover"),
                    concat!($name, ".rebuild"),
                    concat!($name, ".retry"),
                ],
                run,
                recover,
                retry,
            }
        }),*];
    };
}

// A name is lowercase letters, digits and single hyphens. `streams` must be the
// runner's own Projection::STREAM_PREFIXES, or `&[]` for a runner whose
// subscription reads every stream of its source (it has no prefixes); the worker
// compares the attested line with its subscription, so a wrong value refuses
// rather than misapplies. A runner that serves several contexts' groups names
// the context of each; one that selects its group by value names the value and
// that group's replay contract. One that reads the indexing decision names
// its own endpoints type, which converts from the shared runner's endpoints. A
// reaction names its projection type, whose `REACTION` the host attests, and a
// projection that signals names the type whose `SIGNALS` says so.
groups! {
    "allocation" => chase_sets_inventory_channel_allocation_runner,
        streams: chase_sets_inventory_channel_allocation_runner::STREAM_PREFIXES;
    "hold" => chase_sets_inventory_hold_runner,
        streams: chase_sets_inventory_hold_runner::STREAM_PREFIXES;
    "hold-collision" => chase_sets_inventory_hold_collision_runner,
        streams: chase_sets_inventory_hold_collision_runner::STREAM_PREFIXES;
    "item" => chase_sets_inventory_item_runner,
        streams: chase_sets_inventory_item_runner::STREAM_PREFIXES;
    "item-ledger" => chase_sets_inventory_item_ledger_runner,
        streams: chase_sets_inventory_item_ledger_runner::STREAM_PREFIXES;
    "recovered-item" => chase_sets_inventory_recovered_item_runner,
        streams: chase_sets_inventory_recovered_item_runner::STREAM_PREFIXES;
    "reservation" => chase_sets_inventory_reservation_runner,
        streams: chase_sets_inventory_reservation_runner::STREAM_PREFIXES;
    "restock-decision" => chase_sets_inventory_restock_decision_runner,
        streams: chase_sets_inventory_restock_decision_runner::STREAM_PREFIXES;
    "storage-location" => chase_sets_inventory_storage_location_runner,
        streams: chase_sets_inventory_storage_location_runner::STREAM_PREFIXES;
    "turnaround" => chase_sets_inventory_turnaround_runner,
        streams: chase_sets_inventory_turnaround_runner::STREAM_PREFIXES;
    "authenticity" => chase_sets_authenticity_case_runner,
        streams: chase_sets_authenticity_case_runner::STREAM_PREFIXES;
    "dismissal" => chase_sets_catalog_attention_dismissal_runner,
        streams: chase_sets_catalog_attention_dismissal_runner::STREAM_PREFIXES;
    "scope-mapping" => chase_sets_catalog_provider_scope_mapping_runner,
        streams: chase_sets_catalog_provider_scope_mapping_runner::STREAM_PREFIXES;
    "catalog-category" => chase_sets_catalog_category_runner,
        streams: chase_sets_catalog_category_runner::STREAM_PREFIXES;
    "catalog-field" => chase_sets_catalog_field_runner,
        streams: chase_sets_catalog_field_runner::STREAM_PREFIXES;
    "catalog-template" => chase_sets_catalog_display_template_runner,
        streams: chase_sets_catalog_display_template_runner::STREAM_PREFIXES;
    "blueprint" => chase_sets_catalog_blueprint_runner,
        streams: chase_sets_catalog_blueprint_runner::STREAM_PREFIXES;
    "component" => chase_sets_catalog_component_runner,
        streams: chase_sets_catalog_component_runner::STREAM_PREFIXES;
    "dimension" => chase_sets_catalog_dimension_runner,
        streams: chase_sets_catalog_dimension_runner::STREAM_PREFIXES;
    "reference-data" => chase_sets_catalog_reference_data_runner,
        streams: chase_sets_catalog_reference_data_runner::STREAM_PREFIXES;
    "scope-registry" => chase_sets_catalog_scope_registry_runner,
        streams: chase_sets_catalog_scope_registry_runner::STREAM_PREFIXES;
    "admin-blueprint" => chase_sets_catalog_admin_blueprint_runner,
        streams: chase_sets_catalog_admin_blueprint_runner::STREAM_PREFIXES;
    "admin-category" => chase_sets_catalog_admin_category_runner,
        streams: chase_sets_catalog_admin_category_runner::STREAM_PREFIXES;
    "admin-component" => chase_sets_catalog_admin_component_runner,
        streams: chase_sets_catalog_admin_component_runner::STREAM_PREFIXES;
    "admin-item" => chase_sets_catalog_admin_item_runner,
        streams: chase_sets_catalog_admin_item_runner::STREAM_PREFIXES;
    "source-observe" => chase_sets_catalog_source_observation_runner,
        streams: chase_sets_catalog_source_observation_runner::STREAM_PREFIXES;
    "alias" => chase_sets_catalog_alias_runner,
        streams: chase_sets_catalog_alias_runner::STREAM_PREFIXES;
    "measures" => chase_sets_catalog_measures_runner,
        streams: chase_sets_catalog_measures_runner::STREAM_PREFIXES;
    "catalog-item" => chase_sets_catalog_item_runner,
        streams: chase_sets_catalog_item_runner::STREAM_PREFIXES;
    "product-contents" => chase_sets_catalog_product_contents_runner,
        streams: chase_sets_catalog_product_contents_runner::STREAM_PREFIXES;
    "cart" => chase_sets_checkout_cart_runner,
        streams: chase_sets_checkout_cart_runner::STREAM_PREFIXES;
    "checkout-session" => chase_sets_checkout_session_runner,
        streams: chase_sets_checkout_session_runner::STREAM_PREFIXES;
    "shared-page" => chase_sets_collections_saved_list_shared_page_runner,
        streams: chase_sets_collections_saved_list_shared_page_runner::STREAM_PREFIXES;
    "api-key" => chase_sets_identity_api_key_runner,
        streams: chase_sets_identity_api_key_runner::STREAM_PREFIXES;
    "invitation" => chase_sets_identity_invitation_runner,
        streams: chase_sets_identity_invitation_runner::STREAM_PREFIXES;
    "user-preferences" => chase_sets_identity_user_preferences_runner,
        streams: chase_sets_identity_user_preferences_runner::STREAM_PREFIXES;
    "shipping-address" => chase_sets_identity_shipping_address_runner,
        streams: chase_sets_identity_shipping_address_runner::STREAM_PREFIXES;
    "founder-claim" => chase_sets_identity_founder_claim_runner,
        streams: chase_sets_identity_founder_claim_runner::STREAM_PREFIXES;
    "postage-policy" => chase_sets_ordering_postage_policy_runner,
        streams: chase_sets_ordering_postage_policy_runner::STREAM_PREFIXES;
    "payment-page" => chase_sets_payments_payment_runner,
        streams: chase_sets_payments_payment_runner::STREAM_PREFIXES;
    "order-email" => chase_sets_ordering_order_email_runner,
        streams: chase_sets_ordering_order_email_runner::STREAM_PREFIXES;
    "support-cancel" => chase_sets_ordering_support_cancellation_runner,
        reaction: SupportCancellation,
        streams: &[];
    "hold-reaction" => chase_sets_marketplace_review_support_runner,
        group: Hold, replay: HOLD_REPLAY,
        reaction: ReviewHolds,
        streams: &[];
    "scoring-reaction" => chase_sets_marketplace_review_support_runner,
        group: Scoring, replay: SCORING_REPLAY,
        reaction: ReviewScoring,
        streams: &[];
    "moderate-review" => chase_sets_marketplace_review_moderation_runner,
        reaction: ReviewModeration,
        streams: &[];
    "moderate-listing" => chase_sets_marketplace_listing_moderation_runner,
        reaction: ListingModeration,
        streams: &[];
    "moderate-profile" => chase_sets_identity_profile_redaction_runner,
        reaction: ProfileRedaction,
        streams: &[];
    "evidence-erasure" => chase_sets_channel_market_evidence_erasure_runner,
        reaction: EvidenceErasure,
        streams: &[];
    "founders-window" => chase_sets_commercial_terms_founders_window_runner,
        reaction: FoundersWindow,
        streams: &[];
    "founder-number" => chase_sets_identity_founder_number_runner,
        reaction: FounderNumber,
        streams: &[];
    "case-opening" => chase_sets_customer_feedback_case_reaction_runner,
        group: Opening, replay: OPENING_REPLAY,
        reaction: CaseOpening,
        streams: &[];
    "case-delivery" => chase_sets_customer_feedback_case_reaction_runner,
        group: Delivery, replay: DELIVERY_REPLAY,
        reaction: DeliveryRecording,
        streams: &[];
    "reserve-outcome" => chase_sets_ordering_order_outcome_runner,
        group: Reservation, replay: RESERVATION_REPLAY,
        reaction: ReservationOutcomes,
        streams: &[];
    "payment-capture" => chase_sets_ordering_order_outcome_runner,
        group: Payment, replay: PAYMENT_REPLAY,
        reaction: PaymentCapture,
        streams: &[];
    "offer-accept" => chase_sets_ordering_offer_acceptance_runner,
        group: Acceptance, replay: REPLAY,
        reaction: OfferAcceptance,
        streams: &[];
    "offer-batch-end" => chase_sets_ordering_offer_acceptance_runner,
        group: Ended, replay: ENDED_REPLAY,
        reaction: EndedBatches,
        streams: &[];
    "offer-work" => chase_sets_marketplace_managed_offer_request_runner,
        reaction: ManagedOfferRequest,
        streams: &[];
    "channel-sold" => chase_sets_marketplace_listing_quantity_runner,
        reaction: ChannelSales,
        streams: &[];
    "collision-case" => chase_sets_support_hold_collision_runner,
        reaction: HoldCollision,
        streams: &[];
    "measure-publish" => chase_sets_catalog_measure_resolution_runner,
        reaction: MeasureResolution,
        streams: &[];
    "order-page" => chase_sets_ordering_order_page_runner,
        group: Orders, replay: ORDER_REPLAY,
        signals: Orders,
        streams: chase_sets_ordering_order_page_runner::ORDER_STREAM_PREFIXES;
    "ship-cancel" => chase_sets_ordering_order_page_runner,
        group: Shipments, replay: SHIPMENT_REPLAY,
        signals: Shipments,
        streams: &[];
    "hold-facts" => chase_sets_settlement_support_hold_facts_runner,
        signals: SupportHoldFacts,
        streams: &[];
    "balance-pause" => chase_sets_marketplace_collections_pause_runner,
        signals: CollectionsPause,
        streams: &[];
    "inventory-supply" => chase_sets_marketplace_inventory_supply_runner,
        signals: InventorySupply,
        streams: &[];
    "payout-hold" => chase_sets_settlement_payout_hold_migration_runner,
        signals: PayoutHoldMigration,
        streams: &[];
    "shipped-outcome" => chase_sets_fulfillment_tracking_outcome_runner,
        signals: TrackingOutcome,
        streams: &[];
    "coverage-reserve" => chase_sets_settlement_coverage_command_runner,
        group: Reserve, replay: RESERVE_REPLAY,
        signals: CoverageReserve,
        streams: &[];
    "coverage-recover" => chase_sets_settlement_coverage_command_runner,
        group: Recover, replay: RECOVER_REPLAY,
        signals: CoverageRecovery,
        streams: &[];
    "returned-stock" => chase_sets_inventory_fulfillment_workflow_runner,
        group: Restock, replay: RESTOCK_REPLAY,
        signals: ReturnedStock,
        streams: &[];
    "recovered-intake" => chase_sets_inventory_fulfillment_workflow_runner,
        group: Intake, replay: INTAKE_REPLAY,
        signals: RecoveredIntake,
        streams: &[];
    "shipment-source" => chase_sets_support_shipment_source_runner,
        signals: ShipmentSources,
        streams: &[];
    "order-reserve" => chase_sets_inventory_order_reservation_runner,
        group: Reservation, replay: REPLAY,
        signals: OrderReservations,
        streams: &[];
    "order-dispatch" => chase_sets_inventory_order_reservation_runner,
        group: Dispatch, replay: DISPATCH_REPLAY,
        signals: OrderDispatches,
        streams: &[];
    "group-admission" => chase_sets_fulfillment_group_admission_runner,
        signals: GroupAdmissions,
        streams: &[];
    "order-source" => chase_sets_fulfillment_order_source_runner,
        signals: OrderSources,
        streams: &[];
    "fraud-hold" => chase_sets_fulfillment_fraud_source_runner,
        signals: FraudSources,
        streams: &[];
    "channel-order" => chase_sets_fulfillment_order_observation_runner,
        signals: OrderObservations,
        streams: &[];
    "label-postage" => chase_sets_settlement_fulfillment_source_runner,
        signals: FulfillmentSources,
        streams: &[];
    "payment-source" => chase_sets_settlement_payment_source_runner,
        signals: PaymentSources,
        streams: &[];
    "funding-source" => chase_sets_settlement_wallet_funding_source_runner,
        signals: FundingSource,
        streams: &[];
    "buyer-instrument" => chase_sets_marketplace_payment_instrument_runner,
        group: Mirror, replay: MIRROR_REPLAY,
        signals: InstrumentMirror,
        streams: &[];
    "instrument-check" => chase_sets_marketplace_payment_instrument_runner,
        group: Check, replay: CHECK_REPLAY,
        reaction: InstrumentCheck,
        streams: &[];
    "account-closure" => chase_sets_channel_account_closure_runner,
        reaction: AccountClosure,
        streams: &[];
    "dispute-submit" => chase_sets_payments_dispute_submission_runner,
        reaction: DisputeSubmission,
        streams: &[];
    "economics" => chase_sets_pricing_economics_override_runner,
        streams: chase_sets_pricing_economics_override_runner::STREAM_PREFIXES;
    "forecast-ledger" => chase_sets_pricing_forecast_ledger_runner,
        streams: chase_sets_pricing_forecast_ledger_runner::STREAM_PREFIXES;
    "market-estimate" => chase_sets_pricing_market_estimate_runner,
        streams: chase_sets_pricing_market_estimate_runner::STREAM_PREFIXES;
    "repricing-halt" => chase_sets_pricing_repricing_halt_runner,
        streams: chase_sets_pricing_repricing_halt_runner::STREAM_PREFIXES;
    "repricing-eval" => chase_sets_pricing_repricing_evaluation_runner,
        streams: chase_sets_pricing_repricing_evaluation_runner::STREAM_PREFIXES;
    "repricing-policy" => chase_sets_pricing_repricing_policy_runner,
        streams: chase_sets_pricing_repricing_policy_runner::STREAM_PREFIXES;
    "recommendation" => chase_sets_pricing_recommendation_runner,
        streams: chase_sets_pricing_recommendation_runner::STREAM_PREFIXES;
    "waitlist" => chase_sets_public_presence_waitlist_runner,
        streams: chase_sets_public_presence_waitlist_runner::STREAM_PREFIXES;
    "payout-readiness" => chase_sets_settlement_payout_readiness_runner,
        streams: chase_sets_settlement_payout_readiness_runner::STREAM_PREFIXES;
    "coverage" => chase_sets_settlement_protection_coverage_runner,
        streams: chase_sets_settlement_protection_coverage_runner::STREAM_PREFIXES;
    "payouts" => chase_sets_settlement_payout_runner,
        streams: chase_sets_settlement_payout_runner::STREAM_PREFIXES;
    "payout-email" => chase_sets_settlement_payout_email_runner,
        streams: chase_sets_settlement_payout_email_runner::STREAM_PREFIXES;
    "wallets" => chase_sets_settlement_wallet_runner,
        streams: chase_sets_settlement_wallet_runner::STREAM_PREFIXES;
    "auth-account" => chase_sets_auth_identity_account_runner,
        streams: &[];
    "auth-capability" => chase_sets_auth_identity_account_capability_runner,
        streams: &[];
    "auth-invitation" => chase_sets_auth_identity_invitation_runner,
        streams: &[];
    "auth-membership" => chase_sets_auth_identity_membership_runner,
        streams: &[];
    "auth-user" => chase_sets_auth_identity_user_runner,
        streams: &[];
    "item-facts" => chase_sets_channel_fulfillment_item_facts_runner,
        streams: &[];
    "channel-shipped" => chase_sets_channel_tracking_writeback_runner,
        streams: &[];
    "channel-catalog" => chase_sets_channel_publication_facts_runner,
        group: Catalog, replay: CATALOG_REPLAY,
        streams: &[];
    "channel-stock" => chase_sets_channel_publication_facts_runner,
        group: Inventory, replay: INVENTORY_REPLAY,
        streams: &[];
    "channel-listing" => chase_sets_channel_publication_facts_runner,
        group: Marketplace, replay: MARKETPLACE_REPLAY,
        streams: &[];
    "channel-state" => chase_sets_channel_publication_facts_runner,
        group: State, replay: STATE_REPLAY,
        streams: &[];
    "channel-connect" => chase_sets_channels_connection_runner,
        streams: chase_sets_channels_connection_runner::STREAM_PREFIXES;
    "sync-run" => chase_sets_channels_sync_run_runner,
        streams: chase_sets_channels_sync_run_runner::STREAM_PREFIXES;
    "checkout-supply" => chase_sets_checkout_inventory_supply_runner,
        streams: &[];
    "checkout-offer" => chase_sets_checkout_offer_standing_runner,
        streams: &[];
    "pay-affordance" => chase_sets_checkout_payment_affordance_runner,
        streams: &[];
    "payment-summary" => chase_sets_checkout_payment_summary_runner,
        streams: &[];
    "list-picker" => chase_sets_collections_saved_list_picker_runner,
        streams: &[];
    "saved-list" => chase_sets_collections_saved_list_runner,
        streams: &[];
    "terms-account" => chase_sets_commercial_terms_account_runner,
        streams: &[];
    "alert-notify" => chase_sets_discovery_product_alert_notification_runner,
        streams: &[];
    "alert-page" => chase_sets_discovery_product_alert_page_runner,
        streams: &[];
    "set-artwork" => chase_sets_discovery_reference_artwork_runner,
        streams: &[];
    "listing-photo" => chase_sets_discovery_listing_photo_runner,
        streams: &[];
    "fulfill-account" => chase_sets_fulfillment_account_runner,
        streams: &[];
    "support-return" => chase_sets_fulfillment_support_return_runner,
        streams: &[];
    "shipment-email" => chase_sets_fulfillment_shipment_email_runner,
        streams: chase_sets_fulfillment_shipment_email_runner::STREAM_PREFIXES;
    "channel-record" => chase_sets_fulfillment_channel_record_runner,
        streams: chase_sets_fulfillment_channel_record_runner::STREAM_PREFIXES;
    "shipment-page" => chase_sets_fulfillment_shipment_page_runner,
        streams: chase_sets_fulfillment_shipment_page_runner::STREAM_PREFIXES;
    "return-shipment" => chase_sets_fulfillment_return_shipment_runner,
        streams: chase_sets_fulfillment_return_shipment_runner::STREAM_PREFIXES;
    "inv-catalog" => chase_sets_inventory_catalog_item_runner,
        streams: &[];
    "cart-catalog" => chase_sets_checkout_catalog_item_runner,
        streams: &[];
    "cart-picture" => chase_sets_checkout_catalog_picture_runner,
        streams: &[];
    "list-catalog" => chase_sets_collections_catalog_product_runner,
        streams: &[];
    "listing-catalog" => chase_sets_marketplace_catalog_item_runner,
        streams: &[];
    "listing-picture" => chase_sets_marketplace_catalog_picture_runner,
        streams: &[];
    "card-variant" => chase_sets_ordering_card_variant_runner,
        streams: &[];
    "policy-channels" => chase_sets_platform_policy_projection_runner,
        context: Channels,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-feedback" => chase_sets_platform_policy_projection_runner,
        context: CustomerFeedback,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-discovery" => chase_sets_platform_policy_projection_runner,
        context: Discovery,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-identity" => chase_sets_platform_policy_projection_runner,
        context: Identity,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-market" => chase_sets_platform_policy_projection_runner,
        context: Marketplace,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-ordering" => chase_sets_platform_policy_projection_runner,
        context: Ordering,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-payments" => chase_sets_platform_policy_projection_runner,
        context: Payments,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-ops" => chase_sets_platform_policy_projection_runner,
        context: PlatformOperations,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-pricing" => chase_sets_platform_policy_projection_runner,
        context: Pricing,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-presence" => chase_sets_platform_policy_projection_runner,
        context: PublicPresence,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-settle" => chase_sets_platform_policy_projection_runner,
        context: Settlement,
        streams: &[chase_sets_platform_policy_projection_runner::STREAM_PREFIX];
    "policy-terms" => chase_sets_commercial_terms_policy_document_runner,
        streams: &chase_sets_commercial_terms_policy_document_runner::STREAM_PREFIXES;
    "turnaround-pub" => chase_sets_inventory_turnaround_publication_runner,
        streams: &[];
    "review-account" => chase_sets_marketplace_review_account_runner,
        streams: &[];
    "review-orders" => chase_sets_marketplace_review_source_runner,
        selects: Orders,
        streams: &[];
    "review-ships" => chase_sets_marketplace_review_source_runner,
        selects: Shipments,
        streams: &[];
    "review-support" => chase_sets_marketplace_review_source_runner,
        selects: Support,
        streams: &[];
    "metrics-orders" => chase_sets_marketplace_seller_metrics_runner,
        selects: Orders,
        streams: &[];
    "metrics-ships" => chase_sets_marketplace_seller_metrics_runner,
        selects: Shipments,
        streams: &[];
    "metrics-support" => chase_sets_marketplace_seller_metrics_runner,
        selects: Support,
        streams: &[];
    "metrics-disputes" => chase_sets_marketplace_seller_metrics_runner,
        selects: Disputes,
        streams: &[];
    "dispute-holds" => chase_sets_payment_dispute_report_runner,
        selects: Fulfillment,
        streams: &[];
    "dispute-orders" => chase_sets_payment_dispute_report_runner,
        selects: Ordering,
        streams: &[];
    "dispute-support" => chase_sets_payment_dispute_report_runner,
        selects: Support,
        streams: &[];
    "notice-disputes" => chase_sets_notification_source_facts_runner,
        streams: &[];
    "offer-payment" => chase_sets_marketplace_offer_payment_authorization_runner,
        streams: chase_sets_marketplace_offer_payment_authorization_runner::STREAM_PREFIXES;
    "offer-policy" => chase_sets_marketplace_offer_policy_runner,
        streams: chase_sets_marketplace_offer_policy_runner::STREAM_PREFIXES;
    "managed-offer" => chase_sets_marketplace_managed_offer_runner,
        streams: chase_sets_marketplace_managed_offer_runner::STREAM_PREFIXES;
    "offer" => chase_sets_marketplace_offer_runner,
        streams: chase_sets_marketplace_offer_runner::STREAM_PREFIXES;
    "review-hold" => chase_sets_marketplace_review_hold_runner,
        streams: chase_sets_marketplace_review_hold_runner::STREAM_PREFIXES;
    "review" => chase_sets_marketplace_review_runner,
        streams: chase_sets_marketplace_review_runner::STREAM_PREFIXES;
    "review-notice" => chase_sets_marketplace_review_notice_runner,
        streams: chase_sets_marketplace_review_notice_runner::STREAM_PREFIXES;
    "ordering-supply" => chase_sets_ordering_inventory_supply_runner,
        streams: &[];
    "ordering-account" => chase_sets_ordering_account_runner,
        streams: &[];
    "dispute-evidence" => chase_sets_payments_dispute_evidence_runner,
        streams: &[];
    "payment-orders" => chase_sets_payments_order_input_runner,
        streams: &[];
    "refunds" => chase_sets_payments_refund_runner,
        streams: chase_sets_payments_refund_runner::STREAM_PREFIXES;
    "wallet-funding" => chase_sets_payments_wallet_funding_runner,
        streams: chase_sets_payments_wallet_funding_runner::STREAM_PREFIXES;
    "payment-email" => chase_sets_payments_payment_email_runner,
        streams: chase_sets_payments_payment_email_runner::STREAM_PREFIXES;
    "refund-email" => chase_sets_payments_refund_email_runner,
        streams: chase_sets_payments_refund_email_runner::STREAM_PREFIXES;
    "account-appeal" => chase_sets_account_appeal_runner,
        streams: &[];
    "terms-attention" => chase_sets_commercial_terms_attention_runner,
        streams: &[];
    "support-orders" => chase_sets_support_order_source_runner,
        streams: &[];
    "return-label" => chase_sets_support_return_label_runner,
        streams: &[];
    "support-email" => chase_sets_support_request_email_runner,
        streams: chase_sets_support_request_email_runner::STREAM_PREFIXES;
    "price-fulfill" => chase_sets_pricing_fulfillment_input_runner,
        streams: &[];
    "price-market" => chase_sets_pricing_market_input_runner,
        streams: &[];
    "price-orders" => chase_sets_pricing_order_input_runner,
        streams: &[];
    "price-inventory" => chase_sets_pricing_inventory_input_runner,
        streams: &[];
    "price-catalog" => chase_sets_pricing_catalog_input_runner,
        streams: &[];
    "discovery-offer" => chase_sets_discovery_offer_standing_runner,
        streams: &[];
    "item-detail" => chase_sets_discovery_item_detail_runner,
        streams: &[];
    "feed-row" => chase_sets_discovery_feed_row_runner,
        indexing: Endpoints,
        streams: &[];
    "identity-account" => chase_sets_identity_account_runner,
        streams: chase_sets_identity_account_runner::STREAM_PREFIXES;
    "consent" => chase_sets_identity_consent_runner,
        group: Consent, replay: CONSENT_REPLAY,
        streams: chase_sets_identity_consent_runner::STREAM_PREFIXES;
    "consent-state" => chase_sets_identity_consent_runner,
        group: CurrentState, replay: CURRENT_REPLAY,
        streams: chase_sets_identity_consent_runner::STREAM_PREFIXES;
    "membership" => chase_sets_identity_membership_runner,
        streams: chase_sets_identity_membership_runner::STREAM_PREFIXES;
    "identity-user" => chase_sets_identity_user_runner,
        streams: chase_sets_identity_user_runner::STREAM_PREFIXES;
    "magic-link-email" => chase_sets_auth_magic_link_email_runner,
        streams: chase_sets_auth_magic_link_email_runner::STREAM_PREFIXES;
    "auth-session" => chase_sets_auth_session_runner,
        streams: chase_sets_auth_session_runner::STREAM_PREFIXES;
    "csat-invitation" => chase_sets_customer_feedback_csat_invitation_runner,
        streams: chase_sets_customer_feedback_csat_invitation_runner::STREAM_PREFIXES;
    "feedback-case" => chase_sets_customer_feedback_case_runner,
        streams: chase_sets_customer_feedback_case_runner::STREAM_PREFIXES;
    "case-attention" => chase_sets_customer_feedback_attention_runner,
        streams: chase_sets_customer_feedback_attention_runner::STREAM_PREFIXES;
    "ops-feedback" => chase_sets_platform_feedback_runner,
        streams: chase_sets_platform_feedback_runner::STREAM_PREFIXES;
    "csat-analytics" => chase_sets_customer_feedback_csat_analytics_runner,
        streams: chase_sets_customer_feedback_csat_analytics_runner::STREAM_PREFIXES;
    "evidence-locator" => chase_sets_support_cleanup_locator_runner,
        streams: chase_sets_support_cleanup_locator_runner::STREAM_PREFIXES;
    "ebay-setup" => chase_sets_channels_ebay_setup_runner,
        streams: chase_sets_channels_ebay_setup_runner::STREAM_PREFIXES;
    "support-page" => chase_sets_support_request_page_runner,
        streams: chase_sets_support_request_page_runner::STREAM_PREFIXES;
}

/// One subscription of a group that reads several sources: its replay contract,
/// manifest order and stream prefixes (`&[]` when it reads every stream of its
/// source). The worker compares each with its own subscription.
pub struct Member {
    pub replay: &'static Replay,
    pub order: u32,
    pub streams: &'static [&'static str],
}

/// The source endpoints of a multi-source group, one per member in manifest
/// order; the target and the control plane are the group's.
pub struct Sources<'a> {
    pub sources: Vec<Endpoint<'a>>,
    pub target: Endpoint<'a>,
    pub control: Endpoint<'a>,
}

/// One registered group whose subscriptions read several sources under the
/// group's one lease: its members in manifest order and its leased entry points.
/// A retry names the member whose stream it retries. A group that reads the
/// worker's marketplace indexing decision (`CHASE_SETS_MARKETPLACE_INDEXING`)
/// is served only with that decision, which it attests; every entry point takes
/// it, and the others ignore it. A reaction, all of whose members are one,
/// attests that it is, and is served only with the worker's wake decision
/// (`wakes_variable`); so is a group a member of which signals, which attests
/// nothing more. A group whose handlers read further databases
/// (`Projection::READS`) is served only with those contexts' bindings, which it
/// attests after its target's in that order. One that is also a member's source
/// is attested once, as that source.
pub struct MultiGroup {
    pub name: &'static str,
    pub members: &'static [Member],
    pub indexing: bool,
    pub reaction: bool,
    pub signals: bool,
    pub reads: &'static [&'static str],
    pub verbs: [&'static str; 4],
    pub run: for<'a> fn(&'a Sources<'a>, &'a str, bool) -> Boxed<'a, GroupApplied>,
    pub recover: for<'a> fn(&'a Sources<'a>, &'a str, bool, Request) -> Boxed<'a, GroupRecovered>,
    pub retry: for<'a> fn(&'a Sources<'a>, &'a str, bool, &'a str, &'a str) -> Boxed<'a, Retried>,
}

impl MultiGroup {
    /// Whether its handlers append events to its target.
    pub const fn appends(&self) -> bool {
        self.reaction || self.signals
    }

    /// The members share the group's target, projection, revision and lease,
    /// each reads its own source under its own checkpoint, in nondecreasing
    /// manifest order. None reads the control plane or writes it.
    pub fn valid(&self) -> bool {
        let Some(first) = self.members.first() else {
            return false;
        };
        self.members.len() >= 2
            && self.members.iter().enumerate().all(|(i, m)| {
                let r = m.replay;
                r.valid()
                    && r.target == first.replay.target
                    && r.projection == first.replay.projection
                    && r.revision == first.replay.revision
                    && r.lease == first.replay.lease
                    && r.source != "control"
                    && r.target != "control"
                    && self.members[..i]
                        .iter()
                        .all(|e| e.replay.source != r.source && e.replay.checkpoint != r.checkpoint)
                    && self.members[..i].last().is_none_or(|e| e.order <= m.order)
            })
    }
}

/// The source endpoints a runner names, in member order: a group of another
/// arity than the registry gives refuses rather than misapplies.
macro_rules! sources {
    ($s:expr, [$($source:ident),+]) => {
        let [$($source),+] = $s.sources.as_slice() else {
            return Box::pin(async { Err(Error::Identity) });
        };
        $(let $source = *$source;)+
    };
}

/// A multi-source runner's leased entry point. A runner that takes the indexing
/// decision names its sources in its own `Sources` struct and takes the
/// decision after the owner. One that takes no decision either names them the
/// same way (`named`), takes each source in member order, or serves several groups
/// (`group`) and takes which one first and its sources together.
macro_rules! group_call {
    ($runner:ident, $f:ident, [$($source:ident),+], $s:ident, $owner:ident, $indexing:ident, [], [] $(, $arg:expr)*) => {{
        let _ = $indexing;
        $runner::postgres::$f($($source,)+ $s.target, $s.control, $owner $(, $arg)*)
    }};
    ($runner:ident, $f:ident, [$($source:ident),+], $s:ident, $owner:ident, $indexing:ident, [group $group:ident], [] $(, $arg:expr)*) => {{
        let _ = $indexing;
        $runner::postgres::$f(
            $runner::postgres::Group::$group,
            [$($source),+],
            $s.target,
            $s.control,
            $owner
            $(, $arg)*
        )
    }};
    ($runner:ident, $f:ident, [$($source:ident),+], $s:ident, $owner:ident, $indexing:ident, [$named:ident], [] $(, $arg:expr)*) => {{
        let _ = $indexing;
        $runner::postgres::$f(
            $runner::postgres::$named { $($source),+ },
            $s.target,
            $s.control,
            $owner
            $(, $arg)*
        )
    }};
    ($runner:ident, $f:ident, [$($source:ident),+], $s:ident, $owner:ident, $indexing:ident, [], [$ty:ident] $(, $arg:expr)*) => {
        $runner::postgres::$f(
            $runner::postgres::$ty { $($source),+ },
            $s.target,
            $s.control,
            $owner,
            $indexing
            $(, $arg)*
        )
    };
}

macro_rules! multi_groups {
    ($($name:literal => $runner:ident, sources: [$($source:ident),+], $(group: $group:ident,)? $(named: $named:ident,)? $(indexing: $ty:ident,)? $(reaction: $reaction:ident,)? $(signals: $signals:ident,)? $(reads: $reads:ident,)? members: [$(($replay:ident, $order:ident, $streams:expr)),+];)*) => {
        pub const MULTI_GROUPS: &[MultiGroup] = &[$({
            use $runner as runner;
            #[inline(never)]
            fn run<'a>(s: &'a Sources<'a>, owner: &'a str, indexing: bool) -> Boxed<'a, GroupApplied> {
                sources!(s, [$($source),+]);
                Box::pin(group_call!(runner, run_group_fenced, [$($source),+], s, owner, indexing, [$(group $group)? $($named)?], [$($ty)?]))
            }
            #[inline(never)]
            fn recover<'a>(s: &'a Sources<'a>, owner: &'a str, indexing: bool, request: Request) -> Boxed<'a, GroupRecovered> {
                sources!(s, [$($source),+]);
                Box::pin(group_call!(runner, recover_group_fenced, [$($source),+], s, owner, indexing, [$(group $group)? $($named)?], [$($ty)?], request))
            }
            #[inline(never)]
            fn retry<'a>(s: &'a Sources<'a>, owner: &'a str, indexing: bool, checkpoint: &'a str, stream: &'a str) -> Boxed<'a, Retried> {
                sources!(s, [$($source),+]);
                Box::pin(group_call!(runner, retry_group_fenced, [$($source),+], s, owner, indexing, [$(group $group)? $($named)?], [$($ty)?], checkpoint, stream))
            }
            const INDEXING: &[&str] = &[$(stringify!($ty))?];
            const REACTION: &[bool] = &[$(<runner::postgres::$reaction as Projection>::REACTION)?];
            const SIGNALS: &[bool] = &[$(<runner::postgres::$signals as Projection>::SIGNALS)?];
            const READS: &[&[&str]] = &[
                $(<runner::postgres::$reaction as Projection>::READS,)?
                $(<runner::postgres::$signals as Projection>::READS,)?
                $(runner::$reads,)?
            ];
            MultiGroup {
                name: $name,
                members: &[$(Member {
                    replay: &runner::$replay,
                    order: runner::$order,
                    streams: $streams,
                }),+],
                indexing: !INDEXING.is_empty(),
                reaction: matches!(REACTION, [true]),
                signals: matches!(SIGNALS, [true]),
                reads: match READS {
                    [reads] => reads,
                    _ => &[],
                },
                verbs: [
                    concat!($name, ".run"),
                    concat!($name, ".recover"),
                    concat!($name, ".rebuild"),
                    concat!($name, ".retry"),
                ],
                run,
                recover,
                retry,
            }
        }),*];
    };
}

// The same naming rule as GROUPS, and no name in both registries. Each member is
// one of the runner's subscriptions, in the order its runner replays them. A
// reaction names one member's type, whose `REACTION` says so for every member (a
// group is one kind) and whose `READS` are the group's, and a group that signals
// names the member's type whose `SIGNALS` says so. A group that appends nothing
// but reads other contexts names its runner's list of them.
multi_groups! {
    "affected-line" => chase_sets_support_affected_line_amount_runner,
        sources: [ordering, payments],
        members: [(ORDERING, ORDERING_ORDER, &[]), (PAYMENTS, PAYMENTS_ORDER, &[])];
    "refund-basis" => chase_sets_support_order_refund_source_runner,
        sources: [ordering, payments],
        members: [(ORDERING, ORDERING_ORDER, &[]), (PAYMENTS, PAYMENTS_ORDER, &[])];
    "seller-accounts" => chase_sets_checkout_seller_accounts_runner,
        sources: [identity, marketplace],
        members: [(IDENTITY, ORDER, &[]), (MARKETPLACE, ORDER, &[])];
    "sell-list" => chase_sets_checkout_sell_list_runner,
        sources: [checkout, marketplace, settlement],
        members: [
            (CHECKOUT, CHECKOUT_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (SETTLEMENT, SETTLEMENT_ORDER, &[])
        ];
    "listing-options" => chase_sets_checkout_listing_options_runner,
        sources: [catalog, marketplace, ordering],
        members: [
            (CATALOG, CATALOG_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (ORDERING, ORDERING_ORDER, &[])
        ];
    "payments-risk" => chase_sets_payments_account_risk_runner,
        sources: [settlement, payments],
        members: [(SETTLEMENT, SETTLEMENT_ORDER, &[]), (PAYMENTS, PAYMENTS_ORDER, &[])];
    "support-hold" => chase_sets_settlement_support_hold_runner,
        sources: [payments, settlement, platform_operations],
        members: [
            (PAYMENTS, PAYMENTS_ORDER, &[]),
            (SETTLEMENT, SETTLEMENT_ORDER, &[]),
            (SUPPORT, SUPPORT_ORDER, &[])
        ];
    "hold-release" => chase_sets_settlement_support_hold_release_runner,
        sources: [payments, settlement, platform_operations],
        members: [
            (PAYMENTS, PAYMENTS_ORDER, &[]),
            (SETTLEMENT, SETTLEMENT_ORDER, &[]),
            (SUPPORT, SUPPORT_ORDER, &[])
        ];
    "market" => chase_sets_discovery_market_projection_runner,
        sources: [identity, catalog, inventory, checkout, marketplace, ordering],
        indexing: Sources,
        members: [
            (IDENTITY, IDENTITY_ORDER, &[]),
            (CATALOG, CATALOG_ORDER, &[]),
            (INVENTORY, INVENTORY_ORDER, &[]),
            (CHECKOUT, CHECKOUT_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (ORDERING, ORDERING_ORDER, &[])
        ];
    "ship-evidence" => chase_sets_pricing_shipping_evidence_runner,
        sources: [ordering, payments, fulfillment],
        members: [
            (ORDERING, ORDERING_ORDER, &[]),
            (PAYMENTS, PAYMENTS_ORDER, &[]),
            (FULFILLMENT, FULFILLMENT_ORDER, &[])
        ];
    "doc-review" => chase_sets_public_doc_review_runner,
        sources: [commercial_terms, platform_operations],
        members: [(POLICIES, POLICIES_ORDER, &[]), (REVIEWS, REVIEWS_ORDER, &[])];
    "list-valuation" => chase_sets_collections_saved_list_valuation_runner,
        sources: [collections, pricing],
        members: [(LISTS, LISTS_ORDER, &[]), (ESTIMATES, ESTIMATES_ORDER, &[])];
    "review-opp" => chase_sets_ordering_review_opportunity_runner,
        sources: [ordering, fulfillment, platform_operations, marketplace],
        members: [
            (ORDERING, ORDERING_ORDER, &[]),
            (FULFILLMENT, FULFILLMENT_ORDER, &[]),
            (SUPPORT, SUPPORT_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[])
        ];
    "money-timeline" => chase_sets_ordering_money_timeline_runner,
        sources: [payments, platform_operations, settlement],
        members: [
            (PAYMENTS, PAYMENTS_ORDER, &[]),
            (SUPPORT, SUPPORT_ORDER, &[]),
            (SETTLEMENT, SETTLEMENT_ORDER, &[])
        ];
    "risk-alert" => chase_sets_risk_alert_runner,
        sources: [identity, marketplace, payments, platform_operations],
        named: Sources,
        members: [
            (ACCOUNTS, ACCOUNTS_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (PAYMENTS, PAYMENTS_ORDER, &[]),
            (ACTIONS, ACTIONS_ORDER, &[])
        ];
    "reported-content" => chase_sets_reported_content_runner,
        sources: [identity, marketplace, platform_operations],
        named: Sources,
        members: [
            (PROFILES, PROFILES_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (OPERATORS, OPERATORS_ORDER, &[])
        ];
    "appeal-interest" => chase_sets_account_appeal_interest_runner,
        sources: [identity, marketplace],
        named: Sources,
        members: [
            (ACCOUNTS, ACCOUNTS_ORDER, &[]),
            (LISTINGS, LISTINGS_ORDER, &[])
        ];
    "compliance-sales" => chase_sets_seller_compliance_sales_runner,
        sources: [ordering, payments],
        named: Sources,
        members: [
            (ORDERS, ORDERS_ORDER, &[]),
            (PAYMENTS, PAYMENTS_ORDER, &[])
        ];
    "waitlist-email" => chase_sets_public_presence_waitlist_email_runner,
        sources: [public_presence, identity],
        members: [
            (SIGNUPS, SIGNUPS_ORDER, chase_sets_public_presence_waitlist_email_runner::SIGNUP_STREAM_PREFIXES),
            (ACCOUNTS, ACCOUNTS_ORDER, chase_sets_public_presence_waitlist_email_runner::ACCOUNT_STREAM_PREFIXES)
        ];
    "account-page" => chase_sets_marketplace_account_page_runner,
        sources: [identity, marketplace],
        members: [
            (IDENTITY, IDENTITY_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, chase_sets_marketplace_account_page_runner::MARKETPLACE_STREAM_PREFIXES)
        ];
    "listing-supply" => chase_sets_ordering_marketplace_supply_runner,
        sources: [marketplace, catalog],
        signals: Listings,
        members: [(MARKETPLACE, MARKETPLACE_ORDER, &[]), (CATALOG, CATALOG_ORDER, &[])];
    "settle-risk" => chase_sets_settlement_account_risk_runner,
        sources: [identity, marketplace, payments, settlement],
        named: Sources,
        members: [
            (IDENTITY, IDENTITY_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (PAYMENTS, PAYMENTS_ORDER, &[]),
            (SETTLEMENT, SETTLEMENT_ORDER, &[])
        ];
    "listing-page" => chase_sets_marketplace_listing_runner,
        sources: [catalog, marketplace],
        members: [
            (CATALOG, CATALOG_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[])
        ];
    "market-trades" => chase_sets_pricing_market_trades_runner,
        sources: [ordering, fulfillment, identity, payments, authenticity, settlement],
        named: Sources,
        members: [
            (ORDERING, ORDERING_ORDER, &[]),
            (FULFILLMENT, FULFILLMENT_ORDER, &[]),
            (IDENTITY, IDENTITY_ORDER, &[]),
            (PAYMENTS, PAYMENTS_ORDER, &[]),
            (AUTHENTICITY, AUTHENTICITY_ORDER, &[]),
            (SETTLEMENT, SETTLEMENT_ORDER, &[])
        ];
    "notice-facts" => chase_sets_notification_source_facts_runner,
        sources: [
            ordering, fulfillment, inventory, settlement, marketplace, customer_feedback,
            platform_operations, pricing
        ],
        named: Sources,
        members: [
            (ORDERING, ORDERING_ORDER, &[]),
            (FULFILLMENT, FULFILLMENT_ORDER, &[]),
            (INVENTORY, INVENTORY_ORDER, &[]),
            (SETTLEMENT, SETTLEMENT_ORDER, &[]),
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (CUSTOMER_FEEDBACK, CUSTOMER_FEEDBACK_ORDER, &[]),
            (PLATFORM_OPERATIONS, PLATFORM_OPERATIONS_ORDER, &[]),
            (PRICING, PRICING_ORDER, &[])
        ];
    "repricing-signal" => chase_sets_pricing_repricing_signal_runner,
        sources: [marketplace, pricing],
        reaction: CompetingAsks,
        members: [(ASKS, ASK_ORDER, &[]), (PRICES, PRICE_ORDER, &[])];
    "observe-retry" => chase_sets_channels_observation_retry_runner,
        sources: [inventory, channels],
        reaction: Sales,
        members: [(SALES, SALE_ORDER, &[]), (LISTINGS, LISTING_ORDER, &[])];
    "listing-stock" => chase_sets_marketplace_listing_stock_runner,
        sources: [inventory, marketplace],
        reaction: Stock,
        members: [(STOCK, ORDER, &[]), (LISTINGS, ORDER, &[])];
    "sold-quantity" => chase_sets_marketplace_listing_quantity_runner,
        sources: [ordering, inventory],
        reaction: Orders,
        members: [(ORDERING, ORDERING_ORDER, &[]), (INVENTORY, INVENTORY_ORDER, &[])];
    "quantity-claims" => chase_sets_ordering_listing_quantity_runner,
        sources: [marketplace, ordering],
        reaction: Listings,
        members: [(MARKETPLACE, MARKETPLACE_ORDER, &[]), (ORDERING, ORDERING_ORDER, &[])];
    "desired-state" => chase_sets_channels_desired_state_runner,
        sources: [marketplace, catalog, inventory, channels],
        named: Sources,
        reaction: Marketplace,
        members: [
            (MARKETPLACE, MARKETPLACE_ORDER, &[]),
            (CATALOG, CATALOG_ORDER, &[]),
            (INVENTORY, INVENTORY_ORDER, &[]),
            (CHANNELS, CHANNELS_ORDER, &[])
        ];
    "order-webhook" => chase_sets_auth_agent_order_webhook_runner,
        sources: [ordering, fulfillment, payments],
        named: Sources,
        reads: READS,
        members: [
            (ORDERING, ORDERING_ORDER, &[]),
            (FULFILLMENT, FULFILLMENT_ORDER, &[]),
            (PAYMENTS, PAYMENTS_ORDER, &[])
        ];
    "seller-evidence" => chase_sets_pricing_seller_market_evidence_runner,
        sources: [channels, identity],
        named: Sources,
        reads: READS,
        members: [
            (CHANNELS, CHANNELS_ORDER, &[]),
            (IDENTITY, IDENTITY_ORDER, &[])
        ];
    "cancel-refund" => chase_sets_payments_refund_effect_runner,
        sources: [ordering, payments],
        group: Cancellation,
        signals: Cancellations,
        members: [
            (CANCELLED_REPLAY, CANCELLED_ORDER, &[]),
            (CAPTURED_REPLAY, CAPTURED_ORDER, &[])
        ];
    "support-refund" => chase_sets_payments_refund_effect_runner,
        sources: [platform_operations, fulfillment],
        group: Support,
        signals: Requests,
        members: [
            (REQUESTS_REPLAY, REQUESTS_ORDER, &[]),
            (LABELS_REPLAY, LABELS_ORDER, &[])
        ];
}

/// The environment variable that carries a group's indexing decision, `on` or
/// `off`, beside its socket.
pub fn indexing_variable(name: &str) -> String {
    format!(
        "NATIVE_HOST_{}_INDEXING",
        name.to_ascii_uppercase().replace('-', "_")
    )
}

/// The environment variable that carries whether a group's appends notify the
/// wake relay, `on` or `off`, beside its socket.
pub fn wakes_variable(name: &str) -> String {
    format!(
        "NATIVE_HOST_{}_WAKES",
        name.to_ascii_uppercase().replace('-', "_")
    )
}

/// The environment variable that carries a group's socket.
pub fn socket_variable(name: &str) -> String {
    format!(
        "NATIVE_HOST_{}_SOCKET",
        name.to_ascii_uppercase().replace('-', "_")
    )
}

/// A registered name: lowercase ASCII letters and digits in hyphen-separated
/// words, so it is one fingerprint and owner token. At most 16 bytes: the
/// longest recovery reply is 109 bytes plus the name, and the worker reads at
/// most 128.
pub fn valid_name(name: &str) -> bool {
    (1..=16).contains(&name.len())
        && name.split('-').all(|w| {
            !w.is_empty()
                && w.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

//! What is counted and logged: `recordSignal` of `wallet-adjustment-runtime.ts`, `recordOperation` of
//! `payout-primitives.ts`, and `createSettlementOperationsRecorder` behind both.

use chase_sets_event_store::now;
use opentelemetry::{KeyValue, global, metrics::Counter};
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Signal {
    Requested,
    /// One person approved it, and another one has to.
    FirstApproved,
    Approved,
    Rejected,
    Posted,
    Reversed,
    /// Another writer was first, and it is tried again.
    Conflict,
    /// It was done before, and is not done again.
    Repeated,
    Overdrawn,
    Halted,
    OverLimit,
    /// An operator looked at how Stripe is connected.
    ProviderChecked,
    /// Stripe was asked how a seller's payout account is, and what it said was stored.
    SetupChecked,
    SetupNotChecked,
    /// A seller was shown Stripe's form for their payout account, or was not.
    SetupShown,
    SetupNotShown,
    /// The same of Stripe's own page.
    PageShown,
    PageNotShown,
    /// The same of the form that changes it.
    ManagementShown,
    ManagementNotShown,
    /// The same of what Stripe still wants to know.
    BannerNotShown,
    /// A payout account was made although not every one at Stripe was looked at.
    AccountsCutShort,
    /// Stripe did not say what the platform has there.
    BalanceUnavailable,
    /// It has less there than a payout takes.
    PlatformShort,
    /// A payout could not be asked for because of how the payout account is.
    PayoutBlocked,
    /// The same because payouts go somewhere else since a short time.
    PayoutTooSoon,
    PayoutRequested,
    /// Stripe has a payout's money in the seller's account.
    TransferSent,
    /// Stripe is paying it out from there.
    PayoutSent,
    /// Stripe reported something that is not kept here, or that was taken in before.
    MoneyWebhookIgnored,
    PayoutCompleted,
    PayoutFailed,
    /// A failed payout's money is back in the wallet.
    PayoutReversed,
    /// A person has to look at a payout.
    PayoutToReview,
    /// Stripe reported how a payout account is, and it was stored.
    SetupReported,
    /// The same of an account nobody here has.
    SetupReportIgnored,
    /// The same of one that is somebody else's at Stripe.
    SetupReportRefused,
    DestinationChanged,
}

impl Signal {
    const fn kind(self) -> &'static str {
        match self {
            Self::Requested => "wallet-adjustment-requested",
            Self::FirstApproved => "wallet-adjustment-first-approval-recorded",
            Self::Approved => "wallet-adjustment-approved",
            Self::Rejected => "wallet-adjustment-rejected",
            Self::Posted => "wallet-adjustment-posted",
            Self::Reversed => "wallet-adjustment-reversed",
            Self::Conflict => "wallet-adjustment-concurrency-conflict",
            Self::Repeated => "wallet-adjustment-idempotent-retry",
            Self::Overdrawn => "wallet-adjustment-negative-balance-effect",
            Self::Halted => "wallet-adjustment-halted",
            Self::OverLimit => "wallet-adjustment-limit-exceeded",
            Self::ProviderChecked => "provider-health-checked",
            Self::SetupChecked => "payout-readiness-refresh-succeeded",
            Self::SetupNotChecked => "payout-readiness-refresh-failed",
            Self::SetupShown | Self::PageShown => "payout-setup-session-created",
            Self::SetupNotShown | Self::PageNotShown => "payout-setup-session-failed",
            Self::ManagementShown => "payout-account-management-session-created",
            Self::ManagementNotShown => "payout-account-management-session-failed",
            Self::BannerNotShown => "payout-notification-banner-session-failed",
            Self::AccountsCutShort => "payout-account-lookup-incomplete",
            Self::BalanceUnavailable => "platform-balance-unavailable",
            Self::PlatformShort => "platform-balance-insufficient",
            Self::PayoutBlocked => "payout-request-blocked-by-setup",
            Self::PayoutTooSoon => "payout-request-blocked-by-destination-friction",
            Self::PayoutRequested => "payout-requested",
            Self::TransferSent => "provider-transfer-submitted",
            Self::PayoutSent => "provider-payout-submitted",
            Self::MoneyWebhookIgnored => "money-movement-webhook-ignored",
            Self::PayoutCompleted => "payout-completed",
            Self::PayoutFailed => "payout-failed",
            Self::PayoutReversed => "payout-reversal-posted",
            Self::PayoutToReview => "payout-review-required",
            Self::SetupReported => "payout-readiness-webhook-recorded",
            Self::SetupReportIgnored => "payout-readiness-webhook-ignored",
            Self::SetupReportRefused => "payout-readiness-webhook-refused",
            Self::DestinationChanged => "payout-destination-changed",
        }
    }

    /// Who did it, where it is something a provider does.
    const fn provider(self) -> Option<&'static str> {
        match self {
            Self::ProviderChecked
            | Self::SetupChecked
            | Self::SetupNotChecked
            | Self::SetupShown
            | Self::SetupNotShown
            | Self::PageShown
            | Self::PageNotShown
            | Self::ManagementShown
            | Self::ManagementNotShown
            | Self::BannerNotShown
            | Self::AccountsCutShort
            | Self::BalanceUnavailable
            | Self::PlatformShort
            | Self::PayoutBlocked
            | Self::PayoutTooSoon
            | Self::PayoutRequested
            | Self::TransferSent
            | Self::PayoutSent
            | Self::MoneyWebhookIgnored
            | Self::PayoutCompleted
            | Self::PayoutFailed
            | Self::PayoutReversed
            | Self::PayoutToReview
            | Self::SetupReported
            | Self::SetupReportIgnored
            | Self::SetupReportRefused
            | Self::DestinationChanged => Some("stripe"),
            _ => None,
        }
    }

    /// Where a seller deals with their payout account.
    const fn surface(self) -> Option<&'static str> {
        match self {
            Self::SetupShown | Self::SetupNotShown => Some("embedded-payout-setup"),
            Self::PageShown | Self::PageNotShown => Some("hosted-onboarding"),
            Self::ManagementShown | Self::ManagementNotShown => Some("embedded-account-management"),
            _ => None,
        }
    }

    /// `category` is one of a few words, never an id and never what somebody wrote.
    pub fn record(self, account: Option<&str>, category: Option<&str>) {
        self.record_with(account, category, None);
    }

    /// `readiness` is how a payout setup is, in one word.
    pub fn record_with(
        self,
        account: Option<&str>,
        category: Option<&str>,
        readiness: Option<&str>,
    ) {
        static OPERATIONS: OnceLock<Counter<u64>> = OnceLock::new();
        let (kind, provider, surface) = (self.kind(), self.provider(), self.surface());
        let operations = OPERATIONS.get_or_init(|| {
            global::meter("@chase-sets/observability")
                .u64_counter("chase_sets_settlement_operations_total")
                .build()
        });
        operations.add(
            1,
            &[
                KeyValue::new("kind", kind),
                KeyValue::new("provider", provider.unwrap_or("unknown")),
                KeyValue::new("setup_surface", surface.unwrap_or("none")),
                KeyValue::new("safe_category", category.unwrap_or("none").to_owned()),
                KeyValue::new(
                    "readiness_status",
                    readiness.unwrap_or("unknown").to_owned(),
                ),
            ],
        );
        tracing::info!(
            r#type = "settlement.operation",
            kind,
            accountId = account,
            providerName = provider,
            setupSurface = surface,
            safeCategory = category,
            readinessStatus = readiness,
            occurredAt = now(),
            "Settlement operation recorded."
        );
    }
}

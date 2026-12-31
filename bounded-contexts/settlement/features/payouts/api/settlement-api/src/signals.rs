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
    /// Stripe did not say what the platform has there.
    BalanceUnavailable,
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
            Self::BalanceUnavailable => "platform-balance-unavailable",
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
            | Self::BalanceUnavailable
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
        let (kind, provider) = (self.kind(), self.provider());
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
                KeyValue::new("setup_surface", "none"),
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
            safeCategory = category,
            readinessStatus = readiness,
            occurredAt = now(),
            "Settlement operation recorded."
        );
    }
}

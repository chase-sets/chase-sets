//! What is counted and logged of a wallet adjustment: `recordSignal` of `wallet-adjustment-runtime.ts`, and
//! `createSettlementOperationsRecorder` behind it.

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
        }
    }

    /// `category` is one of a few words, never an id and never what somebody wrote.
    pub fn record(self, account: Option<&str>, category: Option<&str>) {
        static OPERATIONS: OnceLock<Counter<u64>> = OnceLock::new();
        let kind = self.kind();
        let operations = OPERATIONS.get_or_init(|| {
            global::meter("@chase-sets/observability")
                .u64_counter("chase_sets_settlement_operations_total")
                .build()
        });
        operations.add(
            1,
            &[
                KeyValue::new("kind", kind),
                KeyValue::new("provider", "unknown"),
                KeyValue::new("setup_surface", "none"),
                KeyValue::new("safe_category", category.unwrap_or("none").to_owned()),
                KeyValue::new("readiness_status", "unknown"),
            ],
        );
        tracing::info!(
            r#type = "settlement.operation",
            kind,
            accountId = account,
            safeCategory = category,
            occurredAt = now(),
            "Settlement operation recorded."
        );
    }
}

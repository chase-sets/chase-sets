//! How often each scheduled job runs, in milliseconds. A job without an interval does not run.

use crate::env::Env;

macro_rules! intervals {
    ($($name:ident: $variable:literal, $default:literal;)*) => {
        #[derive(Debug, Clone, Copy, PartialEq)]
        pub struct Intervals {
            $(pub $name: Option<f64>,)*
        }

        impl Intervals {
            pub(crate) fn read(env: &Env<'_>) -> Self {
                Self {
                    // This one has no way to be switched off.
                    search_embeddings: Some(
                        env.positive("DISCOVERY_SEARCH_EMBEDDING_INTERVAL_MS", 1_000.0),
                    ),
                    ..Self {
                        $($name: env.positive_or_off($variable, f64::from($default)),)*
                    }
                }
            }

            /// Each under the name of its variable.
            pub fn named(&self) -> Vec<(&'static str, Option<f64>)> {
                vec![$(($variable, self.$name),)*]
            }
        }
    };
}

intervals! {
    payment_reconciliation: "PAYMENT_RECONCILIATION_INTERVAL_MS", 300_000;
    payment_deadline: "PAYMENT_DEADLINE_SWEEP_INTERVAL_MS", 60_000;
    connector_liveness: "CHANNELS_CONNECTOR_LIVENESS_SWEEP_INTERVAL_MS", 60_000;
    support_deadline: "SUPPORT_REQUEST_DEADLINE_SWEEP_INTERVAL_MS", 300_000;
    support_evidence: "SUPPORT_EVIDENCE_CLEANUP_INTERVAL_MS", 300_000;
    feedback_digest: "CUSTOMER_FEEDBACK_ATTENTION_DIGEST_INTERVAL_MS", 900_000;
    review_window: "REVIEW_WINDOW_SWEEP_INTERVAL_MS", 300_000;
    review_reminder: "REVIEW_OPPORTUNITY_REMINDER_SWEEP_INTERVAL_MS", 3_600_000;
    seller_return: "SELLER_AVAILABILITY_RESTORE_SWEEP_INTERVAL_MS", 60_000;
    seller_away: "SELLER_AWAY_WINDOW_START_SWEEP_INTERVAL_MS", 60_000;
    seller_funds: "SELLER_FUNDS_RELEASE_INTERVAL_MS", 300_000;
    spend_hold: "SPEND_HOLD_SWEEP_INTERVAL_MS", 300_000;
    payout_reconciliation: "PAYOUT_RECONCILIATION_INTERVAL_MS", 300_000;
    liability_reconciliation: "LIABILITY_RECONCILIATION_INTERVAL_MS", 3_600_000;
    market_rollups: "MARKET_ROLLUPS_CLOSER_INTERVAL_MS", 300_000;
    account_linkage: "SETTLEMENT_ACCOUNT_LINKAGE_CLOSER_INTERVAL_MS", 300_000;
    gmv_reconciliation: "GMV_RECONCILIATION_INTERVAL_MS", 86_400_000;
    provider_scopes: "CATALOG_PROVIDER_SCOPE_REFRESH_INTERVAL_MS", 900_000;
    shopping_maintenance: "GOOGLE_SHOPPING_MAINTENANCE_INTERVAL_MS", 86_400_000;
    shopping_diagnostics: "GOOGLE_SHOPPING_DIAGNOSTICS_INTERVAL_MS", 86_400_000;
    search_embeddings: "DISCOVERY_SEARCH_EMBEDDING_INTERVAL_MS", 1_000;
}

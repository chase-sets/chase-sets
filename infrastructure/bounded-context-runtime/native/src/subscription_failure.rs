use crate::{SubscriptionHandlerFailure, SubscriptionHandlerFailureKind};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SubscriptionFailureMarker {
    #[default]
    None,
    Transient,
    TransactionBudgetExceeded,
}

/// Driver/handler evidence for the worker's retry-versus-quarantine decision.
/// Classify the outer error only, as the incumbent does; a nested Postgres code
/// is meaningful only for the explicitly wrapped event-store conflict.
pub struct SubscriptionHandlerFailureEvidence<'a> {
    pub marker: SubscriptionFailureMarker,
    pub code: Option<&'a str>,
    pub diagnostic_message: Option<&'a str>,
    pub conflict_postgres_code: Option<&'a str>,
    /// The adapter must redact public or private values before persisting this
    /// message and stack in the application receipt and quarantine.
    pub safe_message: &'a str,
    pub safe_stack: Option<&'a str>,
}

impl<'a> SubscriptionHandlerFailureEvidence<'a> {
    pub const fn new(safe_message: &'a str) -> Self {
        Self {
            marker: SubscriptionFailureMarker::None,
            code: None,
            diagnostic_message: None,
            conflict_postgres_code: None,
            safe_message,
            safe_stack: None,
        }
    }

    pub fn classify(self) -> SubscriptionHandlerFailure<'a> {
        use SubscriptionHandlerFailureKind::{Permanent, TransactionBudgetExceeded, Transient};
        let kind = match self.marker {
            SubscriptionFailureMarker::TransactionBudgetExceeded => TransactionBudgetExceeded,
            SubscriptionFailureMarker::Transient => Transient,
            SubscriptionFailureMarker::None
                if retryable_code(self.code)
                    || self.diagnostic_message.is_some_and(connection_message)
                    || self.diagnostic_message
                        == Some("Failed to append events to Postgres event store.")
                    || (self.code == Some("concurrency_conflict")
                        && retryable_code(self.conflict_postgres_code)) =>
            {
                Transient
            }
            SubscriptionFailureMarker::None => Permanent,
        };
        SubscriptionHandlerFailure {
            kind,
            message: self.safe_message,
            stack: self.safe_stack,
        }
    }
}

// infrastructure/event-core-postgres/types.ts intentionally enumerates these
// codes rather than admitting entire SQLSTATE classes.
fn retryable_code(code: Option<&str>) -> bool {
    const RETRYABLE: &[&str] = &[
        "40001",
        "40P01",
        "55P03",
        "57014",
        "ECONNRESET",
        "ECONNREFUSED",
        "EPIPE",
        "ETIMEDOUT",
        "ENOTFOUND",
        "08000",
        "08001",
        "08003",
        "08004",
        "08006",
        "08007",
        "08P01",
        "57P01",
        "57P02",
        "57P03",
    ];
    code.is_some_and(|code| {
        RETRYABLE
            .iter()
            .any(|known| code.eq_ignore_ascii_case(known))
    })
}

fn connection_message(message: &str) -> bool {
    let lower = message.to_lowercase();
    [
        "connection terminated",
        "connection ended unexpectedly",
        "client has encountered a connection error",
        "connection is not queryable",
        "terminating connection",
    ]
    .iter()
    .any(|signal| lower.contains(signal))
}

#[cfg(test)]
mod tests {
    use super::*;
    use SubscriptionHandlerFailureKind::{Permanent, TransactionBudgetExceeded, Transient};

    #[test]
    fn retries_the_same_postgres_classes_without_adding_neighbours() {
        for code in [
            "40001",
            "40p01",
            "55P03",
            "57014",
            "econnreset",
            "08006",
            "08p01",
            "57P03",
        ] {
            assert_eq!(
                SubscriptionHandlerFailureEvidence {
                    code: Some(code),
                    ..SubscriptionHandlerFailureEvidence::new("write failed")
                }
                .classify()
                .kind,
                Transient,
                "{code}"
            );
        }
        for code in ["23505", "40P02", "08005", "57000", " 40001"] {
            assert_eq!(
                SubscriptionHandlerFailureEvidence {
                    code: Some(code),
                    ..SubscriptionHandlerFailureEvidence::new("write failed")
                }
                .classify()
                .kind,
                Permanent,
                "{code}"
            );
        }
    }

    #[test]
    fn recognizes_only_the_incumbent_wrappers_and_keeps_diagnostics_out_of_receipts() {
        for diagnostic_message in [
            "CONNECTION TERMINATED: private input",
            "Failed to append events to Postgres event store.",
        ] {
            let decision = SubscriptionHandlerFailureEvidence {
                diagnostic_message: Some(diagnostic_message),
                ..SubscriptionHandlerFailureEvidence::new("write failed")
            }
            .classify();
            assert_eq!(
                (decision.kind, decision.message, decision.stack),
                (Transient, "write failed", None)
            );
        }
        for (code, message, expected) in [
            ("concurrency_conflict", "conflict", Transient),
            ("bad_wrapper", "conflict", Permanent),
            ("CONCURRENCY_CONFLICT", "conflict", Permanent),
            (
                "bad_wrapper",
                "failed to append events to Postgres event store.",
                Permanent,
            ),
        ] {
            let decision = SubscriptionHandlerFailureEvidence {
                code: Some(code),
                diagnostic_message: Some(message),
                conflict_postgres_code: Some("40001"),
                ..SubscriptionHandlerFailureEvidence::new("write failed")
            }
            .classify();
            assert_eq!(decision.kind, expected);
        }
    }

    #[test]
    fn only_an_explicit_budget_marker_selects_budget_escalation() {
        for (marker, expected) in [
            (SubscriptionFailureMarker::None, Transient),
            (SubscriptionFailureMarker::Transient, Transient),
            (
                SubscriptionFailureMarker::TransactionBudgetExceeded,
                TransactionBudgetExceeded,
            ),
        ] {
            assert_eq!(
                SubscriptionHandlerFailureEvidence {
                    marker,
                    code: Some("57014"),
                    ..SubscriptionHandlerFailureEvidence::new("statement cancelled")
                }
                .classify()
                .kind,
                expected
            );
        }
        assert_eq!(
            SubscriptionHandlerFailureEvidence {
                marker: SubscriptionFailureMarker::Transient,
                ..SubscriptionHandlerFailureEvidence::new("retry this handler")
            }
            .classify()
            .kind,
            Transient
        );
    }
}

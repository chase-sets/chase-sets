//! What is counted and logged of each request of eBay's: `telemetry.record` of `route.ts`. Nothing of a notice is in it.

use crate::authority::Asked;
use chase_sets_api_mounts::reports::Counted;
use http::StatusCode;

/// As `ProviderWebhookEndpoint` names it.
const ENDPOINT: &str = "channels-ebay-account-deletion";

#[derive(Debug, Default)]
pub struct Report {
    pub asked: Asked,
    /// Why a signature was not taken: `ProviderSignatureRefusal`.
    pub refusal: Option<&'static str>,
}

/// eBay asked whether the address is ours.
pub fn of_challenge(status: StatusCode) {
    let (outcome, class) = match status.as_u16() {
        200 => ("processed", "none"),
        400 => ("ignored", "schema-mismatch"),
        _ => ("ignored", "none"),
    };
    Report::default().record(status, outcome, class, false);
}

/// How a notice ended, and what kind of failure that was.
fn ended(status: StatusCode) -> (&'static str, &'static str) {
    match status.as_u16() {
        200 => ("processed", "none"),
        409 => ("ignored", "inbox-conflict"),
        412 => ("ignored", "signature-invalid"),
        503 => ("failed", "handler-failure"),
        _ => ("ignored", "schema-mismatch"),
    }
}

impl Report {
    pub fn of_notice(&self, status: StatusCode) {
        let (outcome, class) = ended(status);
        self.record(status, outcome, class, outcome == "failed");
    }

    fn record(&self, status: StatusCode, outcome: &'static str, class: &'static str, again: bool) {
        let status_code = i64::from(status.as_u16());
        Counted {
            endpoint: ENDPOINT,
            class,
            outcome,
            status: status_code,
            is_retryable: again,
        }
        .record();
        macro_rules! log {
            ($level:ident, $words:literal) => {
                tracing::$level!(
                    r#type = "provider.webhook.ingestion",
                    endpoint = ENDPOINT,
                    failure_class = class,
                    outcome,
                    status_code,
                    retryable = again,
                    authority_grant = self.asked.token.name(),
                    authority_lookup = self.asked.key.name(),
                    signature_refusal = self.refusal,
                    $words
                )
            };
        }
        match (outcome, class) {
            ("failed", _) => log!(error, "Provider webhook ingestion failed."),
            (_, "none") => log!(info, "Provider webhook ingestion completed."),
            _ => log!(warn, "Provider webhook ingestion classified."),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_may_work_later_is_a_failure() {
        for (status, told) in [
            (200, ("processed", "none")),
            (400, ("ignored", "schema-mismatch")),
            (408, ("ignored", "schema-mismatch")),
            (409, ("ignored", "inbox-conflict")),
            (412, ("ignored", "signature-invalid")),
            (413, ("ignored", "schema-mismatch")),
            (415, ("ignored", "schema-mismatch")),
            (503, ("failed", "handler-failure")),
        ] {
            assert_eq!(ended(StatusCode::from_u16(status).unwrap()), told);
        }
    }
}

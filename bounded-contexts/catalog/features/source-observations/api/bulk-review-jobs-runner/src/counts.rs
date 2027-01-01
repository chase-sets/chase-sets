//! What the lane adds to the worker's metrics for a unit or a job that ended:
//! `recordBulkReviewWorkUnitTelemetry` and `recordBulkReviewControlPlaneTelemetry`. An alert and a
//! dashboard read them by these names.
use crate::{candidate, job, observation};
use chase_sets_projection_runner::{js, postgres::lane::Outcome};
use serde_json::Value;

pub const JOBS: &str = "chase_sets_catalog_integration_jobs_total";
pub const CONTROL_PLANE: &str = "chase_sets_catalog_control_plane_events_total";

/// How each unit or job of this kind came out. Every promotion of candidates has one name here.
pub fn ended<'a>(kind: &'a str, outcome: &'a str) -> [(&'static str, &'a str); 4] {
    let kind = match kind {
        candidate::PROMOTION => candidate::RETIRED,
        kind => kind,
    };
    [
        ("context", "catalog"),
        ("operation", "bulk-review-work-unit"),
        ("job_kind", kind),
        ("result", outcome),
    ]
}

/// Whether this counts as a promotion too. A unit that was given back does not, nor does a job
/// that ended without one.
pub fn is_promotion(kind: &str, outcome: Outcome) -> bool {
    use Outcome::*;
    kind == observation::PROMOTE && matches!(outcome, Completed | Skipped | Failed)
}

/// Where a promotion was asked for: the provider, and its whole scope.
pub struct Place {
    provider: String,
    scope: String,
}

impl Place {
    /// `promotionScopeTelemetryRef` of a job's payload.
    pub fn of(payload: &Value) -> Self {
        let scope = job::scope(payload.get("scope"));
        let text = |member: &str| scope.get(member).and_then(Value::as_str);
        let parts = [
            "provider",
            "language",
            "productLineId",
            "seriesId",
            "setId",
            "status",
        ];
        let parts: Vec<_> = parts.into_iter().filter_map(text).collect();
        Self {
            provider: plain(text("provider").unwrap_or_default()),
            scope: plain(&parts.join(":")),
        }
    }

    pub fn promoted(&self, is_failed: bool) -> [(&'static str, &str); 16] {
        let either = |failed, done| if is_failed { failed } else { done };
        let event = either(
            "catalog_control_plane.promotion_failed",
            "catalog_control_plane.promotion_completed",
        );
        [
            ("context", "catalog"),
            ("event", event),
            ("provider", &self.provider),
            ("unit", "none"),
            ("scope", &self.scope),
            ("profile", "none"),
            ("job_ref", "present"),
            ("observation_status", either("unknown", "promoted")),
            ("observation_count", "1"),
            ("promotion_result", either("failed", "completed")),
            ("promotion_count", either("0", "1")),
            ("blocker_category", either("promotion-conflict", "unknown")),
            ("detour_target", "none"),
            ("detour_outcome", "not-applicable"),
            ("role_bucket", "unknown"),
            ("read_model_freshness", "none"),
        ]
    }
}

/// `safeTelemetryDimension`.
fn plain(text: &str) -> String {
    let text = js::trim(text);
    let is_plain = |c: char| c.is_ascii_alphanumeric() || "_.:-".contains(c);
    if text.is_empty() || text.len() > 96 || !text.chars().all(is_plain) {
        return "none".into();
    }
    text.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn labels(payload: Value, is_failed: bool) -> Value {
        let place = Place::of(&payload);
        place.promoted(is_failed).into_iter().collect()
    }

    #[test]
    fn a_promotion_names_where_it_was_asked_for() {
        let scope = json!({
            "provider": " tcgdex ", "language": "en", "expansionId": "base1", "setId": "other",
            "status": "observed", "search": "never told",
        });
        let told = labels(json!({ "scope": scope }), false);
        assert_eq!(told["provider"], "tcgdex");
        assert_eq!(told["scope"], "tcgdex:en:base1:observed");
        assert_eq!(told["event"], "catalog_control_plane.promotion_completed");
        assert_eq!(told["promotion_count"], "1");
        let told = labels(json!({ "scope": { "language": "en us" } }), true);
        assert_eq!(told["provider"], "none");
        assert_eq!(told["scope"], "none");
        assert_eq!(told["blocker_category"], "promotion-conflict");
        assert_eq!(told["promotion_count"], "0");
        assert!(!told.to_string().contains("never told"));
        assert_eq!(plain(&"a".repeat(96)), "a".repeat(96));
        assert_eq!(plain(&"a".repeat(97)), "none");
    }

    #[test]
    fn a_promotion_of_candidates_goes_by_the_name_operators_gave_it() {
        let kind = |stored| ended(stored, "failed")[2].1;
        assert_eq!(
            kind("merge-candidate-promote-application-v1"),
            "merge-candidate-promote"
        );
        assert_eq!(kind("merge-candidate-defer"), "merge-candidate-defer");
        assert_eq!(kind("reject"), "reject");
    }

    #[test]
    fn only_a_unit_of_a_promotion_that_ended_is_one() {
        assert!(is_promotion("promote", Outcome::Completed));
        assert!(is_promotion("promote", Outcome::Failed));
        assert!(!is_promotion("promote", Outcome::Released));
        assert!(!is_promotion("promote", Outcome::Reconciled));
        assert!(!is_promotion("promote", Outcome::Abandoned));
        assert!(!is_promotion("reapply", Outcome::Completed));
    }
}

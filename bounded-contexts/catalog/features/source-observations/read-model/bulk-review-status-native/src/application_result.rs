use crate::InvalidJob;
use serde_json::Value;

const DISPLAY_IDENTITY: &str = "promotion-plan-blocked:display-identity-unresolvable";

fn failure_diagnostic(value: &Value) -> bool {
    let Some(code) = value.as_str() else {
        return false;
    };
    if let Some(code) = code.strip_prefix("promotion-plan-blocked:") {
        return matches!(
            code,
            "ambiguous-conflict-resolution"
                | "ambiguous-duplicate-candidates"
                | "ambiguous-target"
                | "asset-provenance-ambiguous"
                | "candidate-has-blocking-conflicts"
                | "candidate-not-ready"
                | "conflicting-external-reference-level"
                | "display-identity-unresolvable"
                | "duplicate-external-catalog-item-reference"
                | "duplicate-external-product-reference"
                | "external-product-reference-duplicate-dimension"
                | "external-product-reference-missing-selected-options"
                | "inactive-target"
                | "incompatible-target"
                | "member-revision-missing"
                | "missing-catalog-item-target"
                | "missing-create-catalog-item-id"
                | "missing-field-value"
                | "missing-reference-record-target"
                | "missing-title"
                | "no-promotable-member"
                | "profile-disagreement"
                | "promotion-facts-missing"
                | "promotion-profile-ambiguous"
                | "promotion-profile-inactive"
                | "promotion-profile-incompatible"
                | "promotion-profile-unavailable"
                | "reference-provenance-ambiguous"
                | "unsupported-promotion-intent"
        );
    }
    if let Some(code) = code.strip_prefix("promotion-application-") {
        return matches!(
            code,
            "bound-elsewhere"
                | "conflicting-history"
                | "invalid-plan-fingerprint"
                | "member-history-conflict"
                | "missing-reference-evidence"
                | "partial-target"
                | "profile-missing"
                | "profile-revoked"
                | "target-history-conflict"
                | "unplanned-target-history"
        );
    }
    matches!(
        code,
        "promotion-reference-target-unresolved" | "unexpected-promotion-error"
    )
}

fn valid_outcome(outcome: &Value) -> bool {
    let status = outcome["status"].as_str();
    let simple = outcome.get("diagnosticCode");
    let classified = outcome.get("failureDiagnosticCode");
    if simple.is_some_and(|value| value.as_str() != Some("asset-processing-failed"))
        || classified.is_some_and(|value| {
            !failure_diagnostic(value) || status != Some("failed") || simple.is_some()
        })
        || (outcome.get("displayIdentity").is_some()
            && classified.and_then(Value::as_str) != Some(DISPLAY_IDENTITY))
        || outcome.get("disposition").is_some_and(|value| {
            value.as_str() != Some("reference-only")
                || status != Some("skipped-not-eligible")
                || simple.is_some()
        })
    {
        return false;
    }
    match status {
        Some("promoted") => {
            outcome["appliedCatalogItemId"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
                && matches!(
                    outcome["appliedMode"].as_str(),
                    Some("create" | "refresh" | "link-existing")
                )
                && outcome["approvalVersion"].as_f64().is_some_and(|n| {
                    n.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&n)
                })
                && outcome["planFingerprint"]
                    .as_str()
                    .is_some_and(|hash| !hash.is_empty())
        }
        Some("failed" | "skipped-not-eligible") => [
            "appliedCatalogItemId",
            "appliedMode",
            "approvalVersion",
            "planFingerprint",
        ]
        .iter()
        .all(|key| outcome.get(*key) == Some(&Value::Null)),
        _ => false,
    }
}

pub(crate) fn validate(result: &Value) -> Result<(), InvalidJob> {
    if result.is_null() {
        return Ok(());
    }
    let outcomes = result["outcomes"]
        .as_array()
        .ok_or(InvalidJob::ApplicationResult)?;
    let (mut promoted, mut failed, mut skipped) = (0u32, 0u32, 0u32);
    for outcome in outcomes {
        if !valid_outcome(outcome) {
            return Err(InvalidJob::ApplicationResult);
        }
        match outcome["status"].as_str() {
            Some("promoted") => promoted += 1,
            Some("failed") => failed += 1,
            _ => skipped += 1,
        }
    }
    for (key, recognized) in [
        ("promoted", promoted),
        ("deferred", 0),
        ("skippedNotEligible", skipped),
        ("failed", failed),
    ] {
        if result[key].as_f64() != Some(f64::from(recognized)) {
            return Err(InvalidJob::ApplicationResult);
        }
    }
    Ok(())
}

//! `contracts/event-core/review-scoring-facts.ts`: the review scoring
//! snapshots the incumbent binds, normalized as it normalizes them.
use serde_json::{Map, Value, json};

pub const POLICY_VERSION: &str = "resolution-aware-v1";
const DISPOSITIONS: [&str; 2] = ["included", "context-only"];
const REASON_CODES: [&str; 10] = [
    "normal-completion",
    "subject-responsible",
    "reviewer-responsible",
    "external-responsibility",
    "non-directional-responsibility",
    "responsibility-undetermined",
    "responsibility-unrecognized",
    "multiple-responsibilities",
    "seller-responsible-cancellation",
    "support-request-open",
];

#[derive(Debug, Clone, PartialEq)]
pub struct Snapshot {
    pub disposition: String,
    pub reason: String,
    pub policy_version: String,
    /// The normalized `sourceFactVersions` array.
    pub source_fact_versions: Value,
    pub operational_signal: Option<String>,
}

/// The normalized fact; None is the incumbent's plain Error (a quarantine).
#[derive(Debug, PartialEq)]
pub struct Fact {
    pub order_id: String,
    pub buyer_to_seller: Snapshot,
    pub seller_to_buyer: Snapshot,
    pub projected_at: String,
}

fn unknown_policy() -> Snapshot {
    Snapshot {
        disposition: "context-only".into(),
        reason: "responsibility-unrecognized".into(),
        policy_version: "unrecognized".into(),
        source_fact_versions: json!([]),
        operational_signal: Some("policy-version-unrecognized".into()),
    }
}

/// `isDecision` over `{ scoringDisposition, reasonCode }`.
fn decision(disposition: Option<&Value>, reason: Option<&Value>) -> Option<(String, String)> {
    let disposition = disposition?.as_str().filter(|d| DISPOSITIONS.contains(d))?;
    let reason = reason?.as_str().filter(|r| REASON_CODES.contains(r))?;
    Some((disposition.to_owned(), reason.to_owned()))
}

/// `Number.isInteger`.
fn integer(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_f64)
        .is_some_and(|f| f.is_finite() && f.fract() == 0.0)
}

/// `sourceFactVersions`: the well-formed entries, each copied to its three
/// fields.
fn source_fact_versions(value: Option<&Value>) -> Value {
    let Some(Value::Array(entries)) = value else {
        return json!([]);
    };
    Value::Array(
        entries
            .iter()
            .filter_map(|entry| {
                let fact = entry.as_object()?;
                let id = fact.get("supportRequestId")?.as_str()?;
                let version = fact.get("sourceStreamVersion");
                let status = fact.get("status")?.as_str()?;
                (integer(version) && matches!(status, "open" | "resolved" | "cancelled")).then(|| {
                    json!({"supportRequestId": id, "sourceStreamVersion": version, "status": status})
                })
            })
            .collect(),
    )
}

fn signal(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "responsibility-missing" | "responsibility-unrecognized"))
        .map(str::to_owned)
}

fn defined(record: &Map<String, Value>, key: &str) -> bool {
    record.contains_key(key)
}

/// `normalizeMarketplaceReviewSubmittedScoring` over a payload object. A JSON
/// null field is defined (it is not `undefined`).
pub fn submitted(record: &Map<String, Value>) -> Snapshot {
    let has_scoring = defined(record, "scoringDisposition")
        || defined(record, "scoringReasonCode")
        || defined(record, "scoringPolicyVersion");
    if has_scoring {
        let policy = record.get("scoringPolicyVersion").and_then(Value::as_str);
        let Some((disposition, reason)) =
            decision(record.get("scoringDisposition"), record.get("scoringReasonCode"))
                .filter(|_| policy == Some(POLICY_VERSION))
        else {
            return unknown_policy();
        };
        return Snapshot {
            disposition,
            reason,
            policy_version: POLICY_VERSION.into(),
            source_fact_versions: source_fact_versions(record.get("scoringSourceFactVersions")),
            operational_signal: signal(record.get("scoringOperationalSignal")),
        };
    }
    if !matches!(record.get("resolutionContext"), None | Some(Value::Null)) {
        return Snapshot {
            disposition: "context-only".into(),
            reason: "responsibility-undetermined".into(),
            policy_version: "legacy-unattributed-resolution-v0".into(),
            source_fact_versions: json!([]),
            operational_signal: Some("responsibility-missing".into()),
        };
    }
    Snapshot {
        disposition: "included".into(),
        reason: "normal-completion".into(),
        policy_version: POLICY_VERSION.into(),
        source_fact_versions: json!([]),
        operational_signal: None,
    }
}

/// `normalizeMarketplaceReviewScoringFact`. An array payload is an object
/// there whose `orderId` is undefined, so it throws too.
pub fn fact(data: &Value) -> Option<Fact> {
    let candidate = data.as_object()?;
    let order_id = candidate.get("orderId")?.as_str()?;
    let projected_at = candidate.get("projectedAt")?.as_str()?;
    let recognized = candidate.get("factSchemaVersion").and_then(Value::as_f64) == Some(1.0)
        && candidate.get("policyVersion").and_then(Value::as_str) == Some(POLICY_VERSION);
    let versions = source_fact_versions(candidate.get("sourceFactVersions"));
    let direction = |value: Option<&Value>| {
        let object = value.and_then(Value::as_object);
        match object.and_then(|o| decision(o.get("scoringDisposition"), o.get("reasonCode"))) {
            Some((disposition, reason)) if recognized => Snapshot {
                disposition,
                reason,
                policy_version: POLICY_VERSION.into(),
                source_fact_versions: versions.clone(),
                operational_signal: signal(candidate.get("operationalSignal")),
            },
            _ => unknown_policy(),
        }
    };
    Some(Fact {
        order_id: order_id.to_owned(),
        buyer_to_seller: direction(candidate.get("buyerToSeller")),
        seller_to_buyer: direction(candidate.get("sellerToBuyer")),
        projected_at: projected_at.to_owned(),
    })
}

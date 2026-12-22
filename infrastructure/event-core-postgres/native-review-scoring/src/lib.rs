//! `contracts/event-core/review-scoring-facts.ts`: the review scoring
//! snapshots the incumbents bind, normalized as that contract normalizes
//! them. Marketplace's review runner, Checkout's seller accounts runner and
//! Discovery's market runner share this port.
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
        let Some((disposition, reason)) = decision(
            record.get("scoringDisposition"),
            record.get("scoringReasonCode"),
        )
        .filter(|_| policy == Some(POLICY_VERSION)) else {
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

#[cfg(test)]
mod tests {
    use super::*;

    const CONTRACT_LENGTH: usize = 6780;
    const CONTRACT_FNV: u64 = 0xffd0_2482_8360_f170;

    /// The contract this port mirrors, pinned whole so a change there fails
    /// here until it is mirrored.
    #[test]
    fn the_contract_is_pinned() {
        let contract = include_str!("../../../../contracts/event-core/review-scoring-facts.ts")
            .replace("\r\n", "\n");
        let fnv = contract
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        assert_eq!((contract.len(), fnv), (CONTRACT_LENGTH, CONTRACT_FNV));
    }

    fn pick(s: &Snapshot) -> Value {
        json!([
            s.disposition,
            s.reason,
            s.policy_version,
            s.source_fact_versions,
            s.operational_signal
        ])
    }

    /// Expected rows are the incumbent contract's output for the same
    /// payloads under Node 24. Numbers keep their source form here; each
    /// runner writes them as JSON.stringify does when it binds them.
    #[test]
    fn normalizes_submitted_reviews_as_the_contract_does() {
        let included = json!(["included", "normal-completion", POLICY_VERSION, [], null]);
        let legacy = json!([
            "context-only",
            "responsibility-undetermined",
            "legacy-unattributed-resolution-v0",
            [],
            "responsibility-missing"
        ]);
        let unknown = pick(&unknown_policy());
        for (payload, expected) in [
            (json!({}), included.clone()),
            (json!({ "resolutionContext": null }), included),
            (json!({ "resolutionContext": {} }), legacy.clone()),
            (json!({ "resolutionContext": false }), legacy),
            (json!({ "scoringDisposition": null }), unknown.clone()),
            (
                json!({
                    "scoringPolicyVersion": POLICY_VERSION, "scoringDisposition": "included",
                    "scoringReasonCode": "support-request-open",
                    "scoringSourceFactVersions": [
                        { "supportRequestId": "s", "sourceStreamVersion": 2.0, "status": "open", "extra": 1 },
                        { "supportRequestId": "t", "sourceStreamVersion": 2.5, "status": "open" },
                        ["s", 1, "open"], null,
                        { "supportRequestId": "u", "sourceStreamVersion": 1e300, "status": "cancelled" }
                    ],
                    "scoringOperationalSignal": "responsibility-missing"
                }),
                json!([
                    "included",
                    "support-request-open",
                    POLICY_VERSION,
                    [
                        { "supportRequestId": "s", "sourceStreamVersion": 2.0, "status": "open" },
                        { "supportRequestId": "u", "sourceStreamVersion": 1e300, "status": "cancelled" }
                    ],
                    "responsibility-missing"
                ]),
            ),
            (
                json!({ "scoringPolicyVersion": POLICY_VERSION, "scoringDisposition": "included", "scoringReasonCode": "nope" }),
                unknown.clone(),
            ),
            (
                json!({
                    "scoringPolicyVersion": "v0", "scoringDisposition": "included",
                    "scoringReasonCode": "normal-completion", "resolutionContext": {}
                }),
                unknown,
            ),
        ] {
            assert_eq!(
                pick(&submitted(payload.as_object().unwrap())),
                expected,
                "{payload}"
            );
        }
    }

    #[test]
    fn normalizes_scoring_facts_as_the_contract_does() {
        let unknown = pick(&unknown_policy());
        let recognized = fact(&json!({
            "orderId": "o", "projectedAt": "t", "factSchemaVersion": 1.0, "policyVersion": POLICY_VERSION,
            "sourceFactVersions": [{ "supportRequestId": "s", "sourceStreamVersion": 3, "status": "resolved" }],
            "buyerToSeller": { "scoringDisposition": "context-only", "reasonCode": "subject-responsible", "x": 1 },
            "sellerToBuyer": ["context-only"],
            "operationalSignal": "responsibility-unrecognized"
        }))
        .unwrap();
        assert_eq!(
            (
                recognized.order_id.as_str(),
                recognized.projected_at.as_str()
            ),
            ("o", "t")
        );
        assert_eq!(
            pick(&recognized.buyer_to_seller),
            json!([
                "context-only",
                "subject-responsible",
                POLICY_VERSION,
                [{ "supportRequestId": "s", "sourceStreamVersion": 3, "status": "resolved" }],
                "responsibility-unrecognized"
            ])
        );
        assert_eq!(pick(&recognized.seller_to_buyer), unknown);
        let unrecognized = fact(&json!({
            "orderId": "o", "projectedAt": "t", "factSchemaVersion": 2, "policyVersion": POLICY_VERSION,
            "buyerToSeller": { "scoringDisposition": "included", "reasonCode": "normal-completion" },
            "sellerToBuyer": null
        }))
        .unwrap();
        assert_eq!(pick(&unrecognized.buyer_to_seller), unknown);
        assert_eq!(pick(&unrecognized.seller_to_buyer), unknown);
        for bad in [
            json!(null),
            json!([]),
            json!({ "orderId": "o" }),
            json!({ "orderId": 1, "projectedAt": "t" }),
        ] {
            assert_eq!(fact(&bad), None, "{bad}");
        }
    }
}

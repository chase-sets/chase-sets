//! What Google made of a product, beside what a row already knows
//! (`normalizeGoogleShoppingDiagnostics`).
use crate::progress::Status;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

/// `knownGoogleShoppingIssueCodes`.
pub(crate) const KNOWN: [&str; 14] = [
    "account_disapproved",
    "adult_oriented_content",
    "image_link_pending_crawl",
    "image_too_small",
    "invalid_gtin",
    "invalid_image",
    "invalid_price",
    "landing_page_not_crawlable",
    "missing_image_link",
    "missing_price",
    "missing_shipping",
    "policy_violation",
    "price_mismatch",
    "product_unavailable",
];

/// When an issue was seen that does not say.
const EPOCH: &str = "1970-01-01T00:00:00.000Z";

#[derive(Debug, PartialEq)]
pub(crate) struct Normalized {
    pub status: Status,
    pub destinations: Value,
    /// Those there are now, then those that ended with this look, then those that had.
    pub issues: Value,
    /// How many of those there are now have a code nobody has met.
    pub unknown: u64,
    /// How many ended with this look.
    pub resolved: u64,
}

/// `diagnostics` is the client's, `previous` what the row holds.
pub(crate) fn normalize(previous: &Value, diagnostics: &Value, observed_at: &str) -> Normalized {
    let mut active: Vec<_> = list(diagnostics.get("issues"))
        .iter()
        .map(|issue| {
            let facts = facts(issue);
            (key(&facts), facts)
        })
        .collect();
    // By what an issue is told apart, when one there is now was first seen, if it never ended.
    let mut first_seen: HashMap<String, Option<Value>> =
        active.iter().map(|(key, _)| (key.clone(), None)).collect();
    let (mut resolved, mut ended) = (Vec::new(), Vec::new());
    for mut issue in list(Some(previous)).iter().filter_map(stored) {
        let open = issue["resolvedAt"].is_null();
        match first_seen.get_mut(&key(&issue)) {
            Some(first) => *first = open.then(|| issue["firstSeenAt"].take()),
            None if open => {
                issue["resolvedAt"] = observed_at.into();
                resolved.push(issue);
            }
            None => ended.push(issue),
        }
    }
    let mut unknown = 0;
    for (key, issue) in &mut active {
        let first = first_seen.get(key).cloned().flatten();
        issue["firstSeenAt"] = first.unwrap_or_else(|| observed_at.into());
        issue["lastSeenAt"] = observed_at.into();
        issue["resolvedAt"] = Value::Null;
        let known = known(issue);
        issue["known"] = known.into();
        unknown += u64::from(!known);
    }
    let active: Vec<_> = active.into_iter().map(|(_, issue)| issue).collect();
    let destinations = diagnostics.get("destinationStatuses");
    let destinations = list(destinations).to_vec();
    Normalized {
        status: status(&destinations, &active),
        destinations: destinations.into(),
        unknown,
        resolved: resolved.len() as u64,
        issues: active.into_iter().chain(resolved).chain(ended).collect(),
    }
}

/// `googleShoppingDiagnosticStatus`.
fn status(destinations: &[Value], active: &[Value]) -> Status {
    let refused = |issue: &Value| {
        let severity = issue["severity"].as_str().unwrap_or_default();
        severity.to_uppercase().contains("DISAPPROVED")
    };
    let pending = |at: &Value| at.to_string().to_lowercase().contains("pending");
    if active.iter().any(refused) {
        Status::Disapproved
    } else if !active.is_empty() {
        Status::ApprovedWithIssues
    } else if destinations.is_empty() {
        Status::Unknown
    } else if destinations.iter().any(pending) {
        Status::Pending
    } else {
        Status::Approved
    }
}

fn list(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `stringOrNull`.
fn text<'a>(of: &'a Value, name: &str) -> Option<&'a str> {
    let text = of.get(name)?.as_str()?;
    (!js::trim(text).is_empty()).then_some(text)
}

/// What both runtimes keep of an issue, whoever tells of it.
fn facts(issue: &Value) -> Value {
    let countries = list(issue.get("applicableCountries"));
    let countries: Vec<_> = countries.iter().filter_map(Value::as_str).collect();
    json!({
        "code": text(issue, "code").map_or("unknown_issue", js::trim),
        "severity": text(issue, "severity").map_or("UNKNOWN", js::trim),
        "resolution": text(issue, "resolution"),
        "attribute": text(issue, "attribute"),
        "reportingContext": text(issue, "reportingContext"),
        "description": text(issue, "description"),
        "detail": text(issue, "detail"),
        "documentation": text(issue, "documentation"),
        "applicableCountries": countries,
    })
}

/// `diagnosticIssueSnapshot`: an issue the row holds, None for anything else.
fn stored(issue: &Value) -> Option<Value> {
    if !issue.is_object() && !issue.is_array() {
        return None;
    }
    let mut facts = facts(issue);
    facts["firstSeenAt"] = text(issue, "firstSeenAt").unwrap_or(EPOCH).into();
    facts["lastSeenAt"] = text(issue, "lastSeenAt").unwrap_or(EPOCH).into();
    facts["resolvedAt"] = text(issue, "resolvedAt").into();
    let known = issue.get("known").and_then(Value::as_bool);
    facts["known"] = known.unwrap_or_else(|| self::known(&facts)).into();
    Some(facts)
}

/// `diagnosticIssueKey` of an issue's facts.
fn key(facts: &Value) -> String {
    let field = |name| facts[name].as_str().unwrap_or_default();
    let countries = list(facts.get("applicableCountries"));
    let mut countries: Vec<_> = countries.iter().filter_map(Value::as_str).collect();
    countries.sort_unstable();
    [
        field("code"),
        field("attribute"),
        field("reportingContext"),
        &countries.join(","),
    ]
    .join("|")
}

/// `isKnownGoogleShoppingIssueCode` of an issue's facts.
fn known(facts: &Value) -> bool {
    let code = facts["code"].as_str().unwrap_or_default().to_lowercase();
    KNOWN.contains(&code.as_str())
}

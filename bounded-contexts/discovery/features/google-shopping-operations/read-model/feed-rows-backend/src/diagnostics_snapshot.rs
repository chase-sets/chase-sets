//! Diagnostics launch evidence over Discovery's submitted-feed projection.
//! The host supplies the admitted read capability and clock, not Merchant access.

use std::{collections::BTreeMap, future::Future};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    ecmascript_whitespace, normalize_limit,
    presentation::{known_issue_code, recognized_diagnostic_status},
    projection_json::json_column,
    response::timestamp,
};

const EPOCH: &str = "1970-01-01T00:00:00.000Z";
const VOLUME_WARNING_ROWS: usize = 5;

#[derive(Deserialize)]
#[serde(untagged)]
enum ProjectionTimestamp {
    Millis(i64),
    Text(String),
}

#[derive(Deserialize)]
pub struct DiagnosticsProjection {
    row_id: String,
    listing_id: String,
    account_id: String,
    catalog_catalog_item_id: String,
    product_id: String,
    merchant_offer_id: String,
    external_seller_id: String,
    diagnostic_status: Option<String>,
    #[serde(deserialize_with = "json_column")]
    diagnostic_destination_statuses: Value,
    #[serde(deserialize_with = "json_column")]
    diagnostic_issues: Value,
    last_diagnostic_at: Option<ProjectionTimestamp>,
}

pub trait DiagnosticsReader {
    type Error;
    fn snapshot(
        &self,
        sql: &'static str,
        args: [u16; 1],
    ) -> impl Future<Output = Result<Vec<DiagnosticsProjection>, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum DiagnosticsError<E> {
    Read(E),
    InvalidTimestamp,
    OverLimit,
}

pub async fn read_diagnostics_snapshot<R: DiagnosticsReader>(
    reader: &R,
    limit: Option<f64>,
    now_ms: i64,
) -> Result<Value, DiagnosticsError<R::Error>> {
    let generated_at = timestamp(now_ms).ok_or(DiagnosticsError::InvalidTimestamp)?;
    let limit = normalize_limit(limit);
    let rows = reader
        .snapshot(include_str!("diagnostics_snapshot.sql"), [limit])
        .await
        .map_err(DiagnosticsError::Read)?;
    if rows.len() > usize::from(limit) {
        return Err(DiagnosticsError::OverLimit);
    }
    snapshot(&rows, generated_at).ok_or(DiagnosticsError::InvalidTimestamp)
}

fn snapshot(rows: &[DiagnosticsProjection], generated_at: String) -> Option<Value> {
    let (mut approved, mut disapproved, mut pending, mut with_issues, mut unknown) =
        (0, 0, 0, 0, 0);
    let mut severity_counts = BTreeMap::new();
    let mut unknown_issue_code_count = 0;
    let mut wire_rows = Vec::with_capacity(rows.len());
    for row in rows {
        let status = recognized_diagnostic_status(row.diagnostic_status.as_deref());
        match status {
            Some("approved") => approved += 1,
            Some("disapproved") => disapproved += 1,
            Some("pending") => pending += 1,
            Some("approved_with_issues") => with_issues += 1,
            _ => unknown += 1,
        }
        let last_diagnostic_at = match &row.last_diagnostic_at {
            None => None,
            Some(ProjectionTimestamp::Millis(ms)) => Some(timestamp(*ms)?),
            Some(ProjectionTimestamp::Text(text)) => Some(text.clone()),
        };
        let mut issues = Vec::new();
        for entry in row
            .diagnostic_issues
            .as_array()
            .into_iter()
            .flatten()
            .filter(|entry| entry.is_object() || entry.is_array())
        {
            let code = normalized_text(entry, "code").unwrap_or("unknown_issue");
            let severity = normalized_text(entry, "severity").unwrap_or("UNKNOWN");
            let resolved_at = nonblank(entry, "resolvedAt");
            let known = entry
                .get("known")
                .and_then(Value::as_bool)
                .unwrap_or_else(|| known_issue_code(Some(code)));
            if resolved_at.is_none() {
                // Match the incumbent plain JS object's treatment of inherited keys.
                if severity != "__proto__" {
                    *severity_counts.entry(severity).or_insert(0usize) += 1;
                }
                unknown_issue_code_count += usize::from(!known);
            }
            let countries: Vec<_> = entry
                .get("applicableCountries")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            issues.push(json!({
                "code": code,
                "severity": severity,
                "resolution": nonblank(entry, "resolution"),
                "attribute": nonblank(entry, "attribute"),
                "reportingContext": nonblank(entry, "reportingContext"),
                "description": nonblank(entry, "description"),
                "detail": nonblank(entry, "detail"),
                "documentation": nonblank(entry, "documentation"),
                "applicableCountries": countries,
                "firstSeenAt": nonblank(entry, "firstSeenAt").unwrap_or(EPOCH),
                "lastSeenAt": nonblank(entry, "lastSeenAt").unwrap_or(EPOCH),
                "resolvedAt": resolved_at,
                "known": known,
            }));
        }
        wire_rows.push(json!({
            "rowId": row.row_id,
            "listingId": row.listing_id,
            "accountId": row.account_id,
            "catalogItemId": row.catalog_catalog_item_id,
            "productId": row.product_id,
            "merchantOfferId": row.merchant_offer_id,
            "externalSellerId": row.external_seller_id,
            "diagnosticStatus": status,
            "destinationStatuses": row.diagnostic_destination_statuses,
            "lastDiagnosticAt": last_diagnostic_at,
            "issues": issues,
        }));
    }

    let mut reasons = Vec::new();
    if disapproved > 0 {
        reasons.push(format!(
            "{disapproved} submitted Google Shopping row(s) are disapproved."
        ));
    }
    if unknown_issue_code_count > 0 {
        reasons.push(format!(
            "{unknown_issue_code_count} active provider issue code(s) are unknown."
        ));
    }
    if with_issues >= VOLUME_WARNING_ROWS {
        reasons.push(format!("{with_issues} row(s) have active Merchant issues."));
    }
    let severity_counts: BTreeMap<_, _> = severity_counts
        .into_iter()
        .map(|(key, count)| (key, wire_severity_count(key, count)))
        .collect();
    Some(json!({
        "generatedAt": generated_at,
        "totals": {
            "rows": wire_rows.len(),
            "approved": approved,
            "disapproved": disapproved,
            "pending": pending,
            "approvedWithIssues": with_issues,
            "unknown": unknown,
        },
        "activeIssueSeverityCounts": severity_counts,
        "unknownIssueCodeCount": unknown_issue_code_count,
        "launchImpact": {
            "p0": disapproved > 0,
            "p1": unknown_issue_code_count > 0 || with_issues >= VOLUME_WARNING_ROWS,
            "reasons": reasons,
        },
        "rows": wire_rows,
    }))
}

fn nonblank<'a>(entry: &'a Value, key: &str) -> Option<&'a str> {
    entry
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.trim_matches(ecmascript_whitespace).is_empty())
}

fn normalized_text<'a>(entry: &'a Value, key: &str) -> Option<&'a str> {
    nonblank(entry, key).map(|value| value.trim_matches(ecmascript_whitespace))
}

fn wire_severity_count(key: &str, count: usize) -> Value {
    match key {
        // Object.prototype methods are already truthy on the first increment.
        "constructor"
        | "hasOwnProperty"
        | "isPrototypeOf"
        | "propertyIsEnumerable"
        | "toString"
        | "toLocaleString"
        | "valueOf"
        | "__defineGetter__"
        | "__defineSetter__"
        | "__lookupGetter__"
        | "__lookupSetter__" => {
            let method = if key == "constructor" { "Object" } else { key };
            json!(format!(
                "function {method}() {{ [native code] }}{}",
                "1".repeat(count)
            ))
        }
        _ => json!(count),
    }
}

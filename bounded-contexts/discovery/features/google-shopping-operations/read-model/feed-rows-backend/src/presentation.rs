//! Feed-row presentation rules over decoded projection facts. The transport
//! supplies JS-compatible timestamp milliseconds and decoded JSON array entries.

use crate::ecmascript_whitespace;

pub struct DiagnosticIssue<'a> {
    pub code: Option<&'a str>,
    pub known: Option<bool>,
    pub resolved_at: Option<&'a str>,
}

pub struct FeedRowFacts<'a> {
    pub eligibility_status: &'a str,
    pub tombstone_status: &'a str,
    pub sync_status: &'a str,
    pub diagnostic_status: Option<&'a str>,
    pub exclusion_reasons: &'a [&'a str],
    pub image_exclusion_reasons: &'a [&'a str],
    pub diagnostic_issues: &'a [DiagnosticIssue<'a>],
    pub payload_hash: Option<&'a str>,
    pub last_submitted_payload_hash: Option<&'a str>,
    pub last_accepted_at_ms: Option<i64>,
    pub last_submitted_at_ms: Option<i64>,
    pub delete_submitted: bool,
    pub last_sync_error_code: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct FeedRowPresentation<'a> {
    pub diagnostic_status: Option<&'a str>,
    pub active_issue_count: usize,
    pub unknown_issue_code_count: usize,
    pub blocking_issue_count: usize,
    pub remediation_owners: Vec<&'static str>,
    pub pending_delete: bool,
    pub stale: bool,
    pub nearing_refresh: bool,
}

pub fn present_feed_row<'a>(
    row: &FeedRowFacts<'a>,
    refresh_cutoff_ms: i64,
) -> FeedRowPresentation<'a> {
    let mut active_issue_count = 0;
    let mut unknown_issue_code_count = 0;
    for issue in row.diagnostic_issues {
        if issue
            .resolved_at
            .is_some_and(|value| !value.trim_matches(ecmascript_whitespace).is_empty())
        {
            continue;
        }
        active_issue_count += 1;
        if !issue.known.unwrap_or_else(|| known_issue_code(issue.code)) {
            unknown_issue_code_count += 1;
        }
    }
    let live_and_eligible = row.tombstone_status == "live" && row.eligibility_status == "eligible";
    let has_submitted_payload = row.last_submitted_payload_hash.is_some();
    let pending_delete = has_submitted_payload && !row.delete_submitted && !live_and_eligible;
    let stale = live_and_eligible
        && has_submitted_payload
        && row.payload_hash != row.last_submitted_payload_hash;
    let nearing_refresh = live_and_eligible
        && has_submitted_payload
        && row
            .last_accepted_at_ms
            .or(row.last_submitted_at_ms)
            .is_some_and(|last| last <= refresh_cutoff_ms);

    let blocking_issue_count = row.exclusion_reasons.len()
        + row.image_exclusion_reasons.len()
        + usize::from(
            row.last_sync_error_code
                .is_some_and(|code| !code.is_empty()),
        )
        + active_issue_count;
    let diagnostic_status = recognized_diagnostic_status(row.diagnostic_status);
    let remediation_owners = owners(row, pending_delete, unknown_issue_code_count);
    FeedRowPresentation {
        diagnostic_status,
        active_issue_count,
        unknown_issue_code_count,
        blocking_issue_count,
        remediation_owners,
        pending_delete,
        stale,
        nearing_refresh,
    }
}

pub(crate) fn recognized_diagnostic_status(status: Option<&str>) -> Option<&str> {
    status.filter(|value| {
        matches!(
            *value,
            "approved" | "approved_with_issues" | "disapproved" | "pending" | "unknown"
        )
    })
}

pub(crate) fn known_issue_code(code: Option<&str>) -> bool {
    let code = code
        .unwrap_or_default()
        .trim_matches(ecmascript_whitespace)
        .to_lowercase();
    matches!(
        code.as_str(),
        "account_disapproved"
            | "adult_oriented_content"
            | "image_link_pending_crawl"
            | "image_too_small"
            | "invalid_gtin"
            | "invalid_image"
            | "invalid_price"
            | "landing_page_not_crawlable"
            | "missing_image_link"
            | "missing_price"
            | "missing_shipping"
            | "policy_violation"
            | "price_mismatch"
            | "product_unavailable"
    )
}

fn owners(
    row: &FeedRowFacts<'_>,
    pending_delete: bool,
    unknown_issues: usize,
) -> Vec<&'static str> {
    let reasons = [row.exclusion_reasons, row.image_exclusion_reasons]
        .concat()
        .join(" ")
        .to_lowercase();
    let has = |terms: &[&str]| terms.iter().any(|term| reasons.contains(term));
    let mut owners = Vec::new();
    if has(&[
        "image",
        "title",
        "description",
        "catalog",
        "condition",
        "product",
        "option",
    ]) {
        owners.push("Catalog");
    }
    if pending_delete
        || has(&[
            "listing",
            "price",
            "availability",
            "quantity",
            "seller-unavailable",
            "tombstone",
        ])
    {
        owners.push("Marketplace");
    }
    if has(&["crawl", "canonical", "url", "policy", "robots", "sitemap"]) {
        owners.push("Public Presence");
    }
    if has(&["shipping", "fulfillment"]) {
        owners.push("Ordering/Fulfillment");
    }
    if has(&["tax"]) {
        owners.push("Tax");
    }
    if has(&["account", "seller", "external_seller_id"]) {
        owners.push("Identity");
    }
    if row.sync_status == "failed" {
        owners.push("Platform Runtime");
    }
    if row.diagnostic_status == Some("disapproved") || unknown_issues > 0 {
        owners.push("Ops / Google Merchant Center");
    }
    if owners.is_empty() {
        owners.push("Discovery");
    }
    owners
}

#[cfg(test)]
mod tests {
    use super::*;

    fn submitted() -> FeedRowFacts<'static> {
        FeedRowFacts {
            eligibility_status: "eligible",
            tombstone_status: "live",
            sync_status: "submitted",
            diagnostic_status: Some("other"),
            exclusion_reasons: &[],
            image_exclusion_reasons: &[],
            diagnostic_issues: &[],
            payload_hash: Some("new"),
            last_submitted_payload_hash: Some("old"),
            last_accepted_at_ms: None,
            last_submitted_at_ms: Some(100),
            delete_submitted: false,
            last_sync_error_code: None,
        }
    }

    #[test]
    fn counts_only_active_diagnostics_and_preserves_remediation_order() {
        let issues = [
            DiagnosticIssue {
                code: Some(" INVALID_PRICE "),
                known: None,
                resolved_at: None,
            },
            DiagnosticIssue {
                code: Some("invalid_image"),
                known: Some(false),
                resolved_at: Some(" "),
            },
            DiagnosticIssue {
                code: Some("later"),
                known: None,
                resolved_at: Some("2026-06-03"),
            },
            DiagnosticIssue {
                code: None,
                known: None,
                resolved_at: None,
            },
        ];
        let row = FeedRowFacts {
            eligibility_status: "excluded",
            exclusion_reasons: &[
                "title-policy",
                "seller-unavailable",
                "tax_quantity",
                "shipping",
            ],
            image_exclusion_reasons: &["image"],
            sync_status: "failed",
            diagnostic_status: Some("disapproved"),
            diagnostic_issues: &issues,
            last_sync_error_code: Some(" "),
            ..submitted()
        };
        assert_eq!(
            present_feed_row(&row, 100),
            FeedRowPresentation {
                diagnostic_status: Some("disapproved"),
                active_issue_count: 3,
                unknown_issue_code_count: 2,
                blocking_issue_count: 9,
                remediation_owners: vec![
                    "Catalog",
                    "Marketplace",
                    "Public Presence",
                    "Ordering/Fulfillment",
                    "Tax",
                    "Identity",
                    "Platform Runtime",
                    "Ops / Google Merchant Center",
                ],
                pending_delete: true,
                stale: false,
                nearing_refresh: false,
            }
        );
    }

    #[test]
    fn preserves_null_status_cutoff_equality_and_accepted_precedence() {
        let row = submitted();
        assert_eq!(
            present_feed_row(&row, 100),
            FeedRowPresentation {
                diagnostic_status: None,
                active_issue_count: 0,
                unknown_issue_code_count: 0,
                blocking_issue_count: 0,
                remediation_owners: vec!["Discovery"],
                pending_delete: false,
                stale: true,
                nearing_refresh: true,
            }
        );
        let row = FeedRowFacts {
            last_accepted_at_ms: Some(101),
            last_sync_error_code: Some(""),
            ..row
        };
        let result = present_feed_row(&row, 100);
        assert!(!result.nearing_refresh);
        assert_eq!(result.blocking_issue_count, 0);
    }

    #[test]
    fn acknowledged_deletion_is_not_pending_and_non_live_is_not_stale() {
        let row = FeedRowFacts {
            tombstone_status: "retired",
            delete_submitted: true,
            ..submitted()
        };
        let result = present_feed_row(&row, 100);
        assert!(!result.pending_delete);
        assert!(!result.stale);
        assert!(!result.nearing_refresh);
    }
}

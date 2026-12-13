//! Discovery's feed inspection query plan. The host resolves access and supplies
//! the refresh cutoff; no database connection or Merchant capability lives here.

pub mod diagnostics_snapshot;
pub mod maintenance_preview;
pub mod presentation;
mod projection_json;
pub mod response;

const DEFAULT_LIMIT: u16 = 100;
const MAX_LIMIT: u16 = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeedFilter {
    All,
    Eligible,
    Excluded,
    Failed,
    Disapproved,
    PendingDelete,
    NearingRefresh,
    Stale,
    PendingDiagnostics,
}

impl FeedFilter {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Eligible => "eligible",
            Self::Excluded => "excluded",
            Self::Failed => "failed",
            Self::Disapproved => "disapproved",
            Self::PendingDelete => "pending-delete",
            Self::NearingRefresh => "nearing-refresh",
            Self::Stale => "stale",
            Self::PendingDiagnostics => "pending-diagnostics",
        }
    }

    pub fn from_wire(value: &str) -> Self {
        match value {
            "eligible" => Self::Eligible,
            "excluded" => Self::Excluded,
            "failed" => Self::Failed,
            "disapproved" => Self::Disapproved,
            "pending-delete" => Self::PendingDelete,
            "nearing-refresh" => Self::NearingRefresh,
            "stale" => Self::Stale,
            "pending-diagnostics" => Self::PendingDiagnostics,
            _ => Self::All,
        }
    }

    fn clause(self) -> &'static str {
        match self {
            Self::All => "",
            Self::Eligible => "eligibility_status = 'eligible'",
            Self::Excluded => "eligibility_status <> 'eligible'",
            Self::Failed => "sync_status = 'failed'",
            Self::Disapproved => "diagnostic_status = 'disapproved'",
            Self::PendingDelete => {
                "last_submitted_payload_hash IS NOT NULL AND delete_submitted_at IS NULL AND (tombstone_status <> 'live' OR eligibility_status <> 'eligible')"
            }
            Self::NearingRefresh => {
                "eligibility_status = 'eligible' AND tombstone_status = 'live' AND last_submitted_payload_hash IS NOT NULL AND COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz"
            }
            Self::Stale => {
                "eligibility_status = 'eligible' AND tombstone_status = 'live' AND last_submitted_payload_hash IS NOT NULL AND payload_hash IS DISTINCT FROM last_submitted_payload_hash"
            }
            Self::PendingDiagnostics => {
                "last_submitted_payload_hash IS NOT NULL AND delete_submitted_at IS NULL AND COALESCE(diagnostic_status, 'unknown') IN ('pending', 'unknown')"
            }
        }
    }

    fn order(self) -> &'static str {
        match self {
            Self::Failed => "last_sync_attempted_at DESC NULLS LAST, updated_at DESC, row_id ASC",
            Self::Disapproved | Self::PendingDiagnostics => {
                "last_diagnostic_at DESC NULLS LAST, updated_at DESC, row_id ASC"
            }
            Self::PendingDelete | Self::Stale | Self::NearingRefresh => {
                "updated_at ASC, row_id ASC"
            }
            _ => "updated_at DESC, row_id ASC",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum PageParam<'a> {
    Cutoff(&'a str),
    LikePattern(String),
    Limit(u16),
}

pub struct FeedRowsPlan<'a> {
    cutoff: &'a str,
    page_sql: String,
    page_params: Vec<PageParam<'a>>,
}

impl<'a> FeedRowsPlan<'a> {
    pub fn summary(&self) -> (&'static str, [&'a str; 1]) {
        (include_str!("summary.sql"), [self.cutoff])
    }

    pub fn page(&self) -> (&str, &[PageParam<'a>]) {
        (&self.page_sql, &self.page_params)
    }
}

/// The route supplies an already decoded search value and a parsed limit.
/// The cutoff comes from the same clock and refresh window as the response.
pub fn feed_rows_plan<'a>(
    filter: FeedFilter,
    search: &str,
    limit: Option<f64>,
    cutoff: &'a str,
) -> FeedRowsPlan<'a> {
    let search = search.trim_matches(ecmascript_whitespace);
    let mut page_params = Vec::with_capacity(3);
    let mut predicate = String::new();
    if filter != FeedFilter::All {
        predicate.push_str("WHERE ");
        predicate.push_str(filter.clause());
    }
    if filter == FeedFilter::NearingRefresh {
        page_params.push(PageParam::Cutoff(cutoff));
    }
    if !search.is_empty() {
        page_params.push(PageParam::LikePattern(like_pattern(search)));
        predicate.push_str(if predicate.is_empty() {
            "WHERE "
        } else {
            " AND "
        });
        let parameter = page_params.len();
        let columns = [
            "row_id",
            "listing_id",
            "account_id",
            "catalog_catalog_item_id",
            "product_id",
            "merchant_offer_id",
            "external_seller_id",
        ];
        predicate.push('(');
        for (index, column) in columns.iter().enumerate() {
            if index != 0 {
                predicate.push_str(" OR ");
            }
            use std::fmt::Write as _;
            write!(predicate, "lower({column}) LIKE ${parameter} ESCAPE '\\'").unwrap();
        }
        predicate.push(')');
    }
    let limit = normalize_limit(limit);
    page_params.push(PageParam::Limit(limit));
    let page_sql = format!(
        include_str!("page.sql"),
        predicate = predicate,
        order = filter.order(),
        limit = page_params.len(),
    );
    FeedRowsPlan {
        cutoff,
        page_sql,
        page_params,
    }
}

fn normalize_limit(limit: Option<f64>) -> u16 {
    limit
        .filter(|value| value.is_finite())
        .map_or(DEFAULT_LIMIT, |value| {
            value.floor().clamp(1.0, f64::from(MAX_LIMIT)) as u16
        })
}

fn ecmascript_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000d}'
            | ' '
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn like_pattern(search: &str) -> String {
    let mut pattern = String::from("%");
    for c in search.to_lowercase().chars() {
        if matches!(c, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    pattern
}

#[cfg(test)]
mod tests {
    use super::*;

    const CUTOFF: &str = "2026-05-09T12:00:00.000Z";

    #[test]
    fn summary_stays_global_and_the_limited_page_joins_titles_after_ordering() {
        let plan = feed_rows_plan(FeedFilter::Failed, "", Some(3.0), CUTOFF);
        let (summary, summary_params) = plan.summary();
        let (page, page_params) = plan.page();
        assert_eq!(summary_params, [CUTOFF]);
        assert!(!summary.contains("LIMIT"));
        assert!(!summary.contains("LIKE"));
        assert_eq!(summary.matches("COUNT(*)").count(), 10);
        assert!(summary.contains("OR sync_status = 'failed' OR diagnostic_status = 'disapproved'"));
        assert_eq!(page_params, [PageParam::Limit(3)]);
        assert!(page.contains("WHERE sync_status = 'failed'"));
        assert_eq!(
            page.matches("last_sync_attempted_at DESC NULLS LAST, updated_at DESC, row_id ASC")
                .count(),
            2
        );
        assert!(page.find("LIMIT $1").unwrap() < page.find("LEFT JOIN").unwrap());
        assert!(page.contains("COALESCE(item.title, listing.item_title) AS title"));
        assert!(page.trim_end().ends_with("ORDER BY page.page_order"));
    }

    #[test]
    fn binds_current_cutoff_literal_search_and_limit_in_statement_order() {
        let search = " \u{feff}NEEDLE_%\\' --  ";
        let plan = feed_rows_plan(FeedFilter::NearingRefresh, search, Some(0.5), CUTOFF);
        let (page, params) = plan.page();
        assert_eq!(
            params,
            [
                PageParam::Cutoff(CUTOFF),
                PageParam::LikePattern(r"%needle\_\%\\' --%".to_owned()),
                PageParam::Limit(1),
            ]
        );
        assert!(page.contains("COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz"));
        assert_eq!(page.matches(r"LIKE $2 ESCAPE '\'").count(), 7);
        assert!(page.contains("LIMIT $3"));
        assert!(!page.contains("needle"));
        assert!(!page.contains("--"));
    }

    #[test]
    fn keeps_each_filter_and_bind_shape_closed() {
        for (wire, filter, clause, order) in [
            ("all", FeedFilter::All, "", "updated_at DESC"),
            (
                "eligible",
                FeedFilter::Eligible,
                "eligibility_status = 'eligible'",
                "updated_at DESC",
            ),
            (
                "excluded",
                FeedFilter::Excluded,
                "eligibility_status <> 'eligible'",
                "updated_at DESC",
            ),
            (
                "failed",
                FeedFilter::Failed,
                "sync_status = 'failed'",
                "last_sync_attempted_at DESC NULLS LAST",
            ),
            (
                "disapproved",
                FeedFilter::Disapproved,
                "diagnostic_status = 'disapproved'",
                "last_diagnostic_at DESC NULLS LAST",
            ),
            (
                "pending-delete",
                FeedFilter::PendingDelete,
                "tombstone_status <> 'live'",
                "updated_at ASC",
            ),
            (
                "nearing-refresh",
                FeedFilter::NearingRefresh,
                "COALESCE(last_accepted_at, last_submitted_at)",
                "updated_at ASC",
            ),
            (
                "stale",
                FeedFilter::Stale,
                "payload_hash IS DISTINCT FROM last_submitted_payload_hash",
                "updated_at ASC",
            ),
            (
                "pending-diagnostics",
                FeedFilter::PendingDiagnostics,
                "COALESCE(diagnostic_status, 'unknown')",
                "last_diagnostic_at DESC NULLS LAST",
            ),
        ] {
            assert_eq!(FeedFilter::from_wire(wire), filter);
            for search in ["", "CARD"] {
                let plan = feed_rows_plan(filter, search, Some(900.0), CUTOFF);
                let (page, params) = plan.page();
                assert!(page.contains(clause));
                assert_eq!(page.matches(&format!("ORDER BY {order}")).count(), 2);
                assert!(page.contains(&format!("LIMIT ${}", params.len())));
                assert_eq!(params.last(), Some(&PageParam::Limit(500)));
                assert_eq!(
                    params.iter().any(|p| matches!(p, PageParam::Cutoff(_))),
                    filter == FeedFilter::NearingRefresh,
                );
                assert_eq!(
                    params
                        .iter()
                        .any(|p| matches!(p, PageParam::LikePattern(_))),
                    !search.is_empty(),
                );
            }
        }
        for value in ["ELIGIBLE", "eligible ", "unknown", "'; DROP TABLE feed; --"] {
            assert_eq!(FeedFilter::from_wire(value), FeedFilter::All);
        }
        for limit in [None, Some(f64::INFINITY), Some(f64::NAN)] {
            let plan = feed_rows_plan(FeedFilter::All, "\u{feff}\u{00a0}", limit, CUTOFF);
            assert_eq!(plan.page().1, [PageParam::Limit(100)]);
        }
    }
}

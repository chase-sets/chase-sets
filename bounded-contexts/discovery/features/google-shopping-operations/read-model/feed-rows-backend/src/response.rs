//! Full response assembly behind the fixed feed-row read plan. This module
//! accepts Discovery projection rows, not credentials or provider responses.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::OffsetDateTime;

use crate::{
    FeedFilter, FeedRowsPlan, ecmascript_whitespace, feed_rows_plan, normalize_limit,
    presentation::{DiagnosticIssue, FeedRowFacts, present_feed_row},
};

const DEFAULT_REFRESH_WINDOW_DAYS: f64 = 25.0;
const MILLIS_PER_DAY: f64 = 86_400_000.0;
const MAX_DATE_MS: i64 = 8_640_000_000_000_000;
/// 0001-01-01. PostgreSQL does not read an earlier year as JS writes it.
const FIRST_CUTOFF_MS: i64 = -62_135_596_800_000;

pub struct FeedRowsRequest<'a> {
    pub filter: FeedFilter,
    pub search: &'a str,
    pub limit: Option<f64>,
    pub refresh_window_days: Option<f64>,
    pub now_ms: i64,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct FeedRowsCounts {
    pub total_rows: u32,
    pub eligible_rows: u32,
    pub excluded_rows: u32,
    pub attention_rows: u32,
    pub failed_rows: u32,
    pub disapproved_rows: u32,
    pub pending_delete_rows: u32,
    pub stale_rows: u32,
    pub nearing_refresh_rows: u32,
    pub pending_diagnostics_rows: u32,
}

pub struct ProjectionIssue {
    pub code: Option<String>,
    pub known: Option<bool>,
    pub resolved_at: Option<String>,
}

/// The reader supplies Postgres timestamps as JS Date milliseconds, or as the
/// text a JS Date has of them. These deserializers own the exclusion and
/// diagnostic JSON compatibility rules.
#[derive(Deserialize)]
pub struct FeedRowsProjection {
    pub row_id: String,
    pub listing_id: String,
    pub title: Option<String>,
    pub account_id: String,
    pub catalog_catalog_item_id: String,
    pub product_id: String,
    pub merchant_offer_id: String,
    pub external_seller_id: String,
    pub canonical_url: String,
    pub target_country: String,
    pub content_language: String,
    pub feed_label: String,
    pub payload_hash: Option<String>,
    pub eligibility_status: String,
    #[serde(deserialize_with = "crate::projection_json::reasons")]
    pub exclusion_reasons: Vec<String>,
    pub image_eligibility_status: String,
    #[serde(deserialize_with = "crate::projection_json::reasons")]
    pub image_exclusion_reasons: Vec<String>,
    pub shipping_policy_url: Option<String>,
    pub return_policy_url: Option<String>,
    pub return_policy_label: Option<String>,
    pub sync_status: String,
    pub last_submitted_payload_hash: Option<String>,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    pub last_submitted_at: Option<i64>,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    pub last_accepted_at: Option<i64>,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    pub last_sync_attempted_at: Option<i64>,
    pub last_sync_error_code: Option<String>,
    pub last_sync_error_message: Option<String>,
    pub last_provider_operation: Option<String>,
    pub diagnostic_status: Option<String>,
    #[serde(deserialize_with = "crate::projection_json::issues")]
    pub diagnostic_issues: Vec<ProjectionIssue>,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    pub last_diagnostic_at: Option<i64>,
    pub tombstone_status: String,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    pub delete_submitted_at: Option<i64>,
    #[serde(deserialize_with = "crate::projection_json::moment")]
    pub updated_at: i64,
}

pub trait FeedRowsReader {
    type Error;

    fn counts(
        &self,
        plan: &FeedRowsPlan<'_>,
    ) -> impl Future<Output = Result<Option<FeedRowsCounts>, Self::Error>>;

    fn page(
        &self,
        plan: &FeedRowsPlan<'_>,
    ) -> impl Future<Output = Result<Vec<FeedRowsProjection>, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum FeedRowsError<E> {
    InvalidTimestamp,
    Read(E),
}

pub async fn read_feed_rows<R: FeedRowsReader>(
    reader: &R,
    request: FeedRowsRequest<'_>,
) -> Result<Value, FeedRowsError<R::Error>> {
    let generated_at = timestamp(request.now_ms).ok_or(FeedRowsError::InvalidTimestamp)?;
    let (refresh_window_days, cutoff_ms, refresh_cutoff) =
        refresh_window(request.now_ms, request.refresh_window_days)
            .ok_or(FeedRowsError::InvalidTimestamp)?;
    let search = request.search.trim_matches(ecmascript_whitespace);
    let plan = feed_rows_plan(request.filter, search, request.limit, &refresh_cutoff);
    let summary = reader
        .counts(&plan)
        .await
        .map_err(FeedRowsError::Read)?
        .unwrap_or_default();
    let rows = reader
        .page(&plan)
        .await
        .map_err(FeedRowsError::Read)?
        .into_iter()
        .map(|row| project(&row, cutoff_ms))
        .collect::<Option<Vec<_>>>()
        .ok_or(FeedRowsError::InvalidTimestamp)?;
    Ok(json!({
        "generatedAt": generated_at,
        "filter": request.filter.as_wire(),
        "search": search,
        "limit": normalize_limit(request.limit),
        "refreshWindowDays": refresh_window_days,
        "refreshCutoff": refresh_cutoff,
        "summary": summary,
        "rows": rows,
    }))
}

fn project(row: &FeedRowsProjection, refresh_cutoff_ms: i64) -> Option<Value> {
    let exclusion_reasons = row
        .exclusion_reasons
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    let image_exclusion_reasons = row
        .image_exclusion_reasons
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    let issues = row
        .diagnostic_issues
        .iter()
        .map(|issue| DiagnosticIssue {
            code: issue.code.as_deref(),
            known: issue.known,
            resolved_at: issue.resolved_at.as_deref(),
        })
        .collect::<Vec<_>>();
    let facts = FeedRowFacts {
        eligibility_status: &row.eligibility_status,
        tombstone_status: &row.tombstone_status,
        sync_status: &row.sync_status,
        diagnostic_status: row.diagnostic_status.as_deref(),
        exclusion_reasons: &exclusion_reasons,
        image_exclusion_reasons: &image_exclusion_reasons,
        diagnostic_issues: &issues,
        payload_hash: row.payload_hash.as_deref(),
        last_submitted_payload_hash: row.last_submitted_payload_hash.as_deref(),
        last_accepted_at_ms: row.last_accepted_at,
        last_submitted_at_ms: row.last_submitted_at,
        delete_submitted: row.delete_submitted_at.is_some(),
        last_sync_error_code: row.last_sync_error_code.as_deref(),
    };
    let state = present_feed_row(&facts, refresh_cutoff_ms);
    Some(json!({
        "rowId": row.row_id,
        "listingId": row.listing_id,
        "title": row.title,
        "accountId": row.account_id,
        "catalogItemId": row.catalog_catalog_item_id,
        "productId": row.product_id,
        "merchantOfferId": row.merchant_offer_id,
        "externalSellerId": row.external_seller_id,
        "canonicalUrl": row.canonical_url,
        "targetCountry": row.target_country,
        "contentLanguage": row.content_language,
        "feedLabel": row.feed_label,
        "eligibilityStatus": row.eligibility_status,
        "exclusionReasons": row.exclusion_reasons,
        "imageEligibilityStatus": row.image_eligibility_status,
        "imageExclusionReasons": row.image_exclusion_reasons,
        "syncStatus": row.sync_status,
        "diagnosticStatus": state.diagnostic_status,
        "activeIssueCount": state.active_issue_count,
        "unknownIssueCodeCount": state.unknown_issue_code_count,
        "blockingIssueCount": state.blocking_issue_count,
        "remediationOwners": state.remediation_owners,
        "pendingDelete": state.pending_delete,
        "stale": state.stale,
        "nearingRefresh": state.nearing_refresh,
        "payloadHash": row.payload_hash,
        "lastSubmittedPayloadHash": row.last_submitted_payload_hash,
        "lastSubmittedAt": optional_timestamp(row.last_submitted_at)?,
        "lastAcceptedAt": optional_timestamp(row.last_accepted_at)?,
        "lastSyncAttemptedAt": optional_timestamp(row.last_sync_attempted_at)?,
        "lastSyncErrorCode": row.last_sync_error_code,
        "lastSyncErrorMessage": row.last_sync_error_message,
        "lastProviderOperation": row.last_provider_operation,
        "deleteSubmittedAt": optional_timestamp(row.delete_submitted_at)?,
        "lastDiagnosticAt": optional_timestamp(row.last_diagnostic_at)?,
        "shippingPolicyUrl": row.shipping_policy_url,
        "returnPolicyUrl": row.return_policy_url,
        "returnPolicyLabel": row.return_policy_label,
        "updatedAt": timestamp(row.updated_at)?,
    }))
}

pub(crate) fn refresh_window(now_ms: i64, days: Option<f64>) -> Option<(u64, i64, String)> {
    if !(-MAX_DATE_MS..=MAX_DATE_MS).contains(&now_ms) {
        return None;
    }
    let days = days
        .map(f64::floor)
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(DEFAULT_REFRESH_WINDOW_DAYS);
    let cutoff = now_ms as f64 - days * MILLIS_PER_DAY;
    if !(FIRST_CUTOFF_MS as f64..=MAX_DATE_MS as f64).contains(&cutoff) {
        return None;
    }
    let cutoff_ms = cutoff as i64;
    Some((days as u64, cutoff_ms, timestamp(cutoff_ms)?))
}

pub(crate) fn optional_timestamp(epoch_ms: Option<i64>) -> Option<Option<String>> {
    match epoch_ms {
        None => Some(None),
        Some(epoch_ms) => timestamp(epoch_ms).map(Some),
    }
}

pub(crate) fn timestamp(epoch_ms: i64) -> Option<String> {
    if !(-MAX_DATE_MS..=MAX_DATE_MS).contains(&epoch_ms) {
        return None;
    }
    let date = OffsetDateTime::from_unix_timestamp_nanos(i128::from(epoch_ms) * 1_000_000).ok()?;
    let year = date.year();
    let iso_year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{year:+07}")
    };
    Some(format!(
        "{iso_year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        u8::from(date.month()),
        date.day(),
        date.hour(),
        date.minute(),
        date.second(),
        date.millisecond(),
    ))
}

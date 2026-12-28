//! Read-only maintenance planning over Discovery's existing feed projection.
//! The host supplies the clock and an authorized reader, not enqueue or provider access.

use std::future::Future;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    normalize_limit,
    response::{optional_timestamp, refresh_window},
};

const RETENTION_DAYS: u16 = 90;

pub struct MaintenanceRequest<'a> {
    pub mode: Option<&'a str>,
    pub limit: Option<f64>,
    pub refresh_window_days: Option<f64>,
    pub now_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Action {
    Cleanup,
    Refresh,
}

#[derive(Deserialize)]
pub struct MaintenanceProjection {
    action: Action,
    row_id: String,
    listing_id: String,
    merchant_offer_id: String,
    eligibility_status: String,
    tombstone_status: String,
    sync_status: String,
    payload_hash: Option<String>,
    last_submitted_payload_hash: Option<String>,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    last_submitted_at: Option<i64>,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    last_accepted_at: Option<i64>,
    #[serde(deserialize_with = "crate::projection_json::optional_moment")]
    delete_submitted_at: Option<i64>,
}

pub trait MaintenanceReader {
    type Error;

    fn cleanup(
        &self,
        sql: &'static str,
        binds: [u16; 1],
    ) -> impl Future<Output = Result<Vec<MaintenanceProjection>, Self::Error>>;

    fn refresh(
        &self,
        sql: &'static str,
        binds: (&str, u16),
    ) -> impl Future<Output = Result<Vec<MaintenanceProjection>, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum MaintenanceError<E> {
    Read(E),
    InvalidTimestamp,
    OverLimit,
    UnexpectedAction,
}

pub async fn read_maintenance_preview<R: MaintenanceReader>(
    reader: &R,
    request: MaintenanceRequest<'_>,
) -> Result<Value, MaintenanceError<R::Error>> {
    let (refresh_window_days, _, cutoff) =
        refresh_window(request.now_ms, request.refresh_window_days)
            .ok_or(MaintenanceError::InvalidTimestamp)?;
    let limit = normalize_limit(request.limit.filter(|limit| *limit > 0.0));
    let mode = if request.mode == Some("live") {
        "live"
    } else {
        "dry-run"
    };
    let cleanup = reader
        .cleanup(include_str!("maintenance_cleanup.sql"), [limit])
        .await
        .map_err(MaintenanceError::Read)?;
    let cleanup = project(cleanup, limit, Action::Cleanup)?;
    let remaining = limit - cleanup.len() as u16;
    let refresh = if remaining == 0 {
        Vec::new()
    } else {
        let rows = reader
            .refresh(
                include_str!("maintenance_refresh.sql"),
                (&cutoff, remaining),
            )
            .await
            .map_err(MaintenanceError::Read)?;
        project(rows, remaining, Action::Refresh)?
    };
    Ok(json!({
        "mode": mode,
        "refreshWindowDays": refresh_window_days,
        "refreshCutoff": cutoff,
        "limit": limit,
        "retentionDays": RETENTION_DAYS,
        "total": cleanup.len() + refresh.len(),
        "cleanup": cleanup,
        "refresh": refresh,
    }))
}

fn project<E>(
    rows: Vec<MaintenanceProjection>,
    limit: u16,
    expected: Action,
) -> Result<Vec<Value>, MaintenanceError<E>> {
    if rows.len() > usize::from(limit) {
        return Err(MaintenanceError::OverLimit);
    }
    rows.into_iter()
        .map(|row| {
            let action = match (&expected, row.action) {
                (Action::Cleanup, Action::Cleanup) => "cleanup",
                (Action::Refresh, Action::Refresh) => "refresh",
                _ => return Err(MaintenanceError::UnexpectedAction),
            };
            let last_submitted_at = optional_timestamp(row.last_submitted_at)
                .ok_or(MaintenanceError::InvalidTimestamp)?;
            let last_accepted_at = optional_timestamp(row.last_accepted_at)
                .ok_or(MaintenanceError::InvalidTimestamp)?;
            let delete_submitted_at = optional_timestamp(row.delete_submitted_at)
                .ok_or(MaintenanceError::InvalidTimestamp)?;
            Ok(json!({
                "action": action,
                "rowId": row.row_id,
                "listingId": row.listing_id,
                "merchantOfferId": row.merchant_offer_id,
                "eligibilityStatus": row.eligibility_status,
                "tombstoneStatus": row.tombstone_status,
                "syncStatus": row.sync_status,
                "payloadHash": row.payload_hash,
                "lastSubmittedPayloadHash": row.last_submitted_payload_hash,
                "lastSubmittedAt": last_submitted_at,
                "lastAcceptedAt": last_accepted_at,
                "deleteSubmittedAt": delete_submitted_at,
            }))
        })
        .collect()
}

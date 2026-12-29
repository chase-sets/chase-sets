//! What operators read of the listings that go to Google, and of the jobs that send them.

use crate::told;
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_discovery_google_shopping_feed_rows::{
    FeedFilter, FeedRowsPlan, PageParam,
    diagnostics_snapshot::{
        DiagnosticsError, DiagnosticsProjection, DiagnosticsReader, read_diagnostics_snapshot,
    },
    maintenance_preview::{
        MaintenanceError, MaintenanceProjection, MaintenanceReader, MaintenanceRequest,
        read_maintenance_preview,
    },
    response::{
        FeedRowsCounts, FeedRowsError, FeedRowsProjection, FeedRowsReader, FeedRowsRequest,
        read_feed_rows,
    },
};
use chase_sets_discovery_shopping_job_status::{
    StatusQuery, StatusReadError, StatusReader, StatusRow, read_status,
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

/// The words of `discovery.googleShoppingOperations.api`.
pub const SIGNED_OUT: &str = "Authentication is required.";
pub const FORBIDDEN: &str = "Google Shopping sync requires Google Shopping access.";
pub const NO_SUCH_JOB: &str = "Google Shopping sync job not found.";

/// What JavaScript says of a time it cannot write.
pub const NO_TIME: &str = "Invalid time value";
const NO_SEARCH: &str = "The search holds a character no row can have.";

pub fn invalid(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// `Number(value)`, where it is more than nothing. The read models drop its fraction.
fn some(query: &Query, name: &str) -> Option<f64> {
    let number = coerce::number_of(query.get(name)?);
    (number.is_finite() && number > 0.0).then_some(number)
}

pub fn now_ms() -> i64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    i64::try_from(since.as_millis()).unwrap_or(i64::MAX)
}

pub struct Reads<'a>(pub &'a Pool);

impl Reads<'_> {
    async fn all<T: DeserializeOwned>(
        &self,
        sql: &str,
        binds: &[Bind<'_>],
    ) -> Result<Vec<T>, Failed> {
        let found = rows::all(self.0, sql, binds).await?;
        rows::read(Value::Array(found.into_iter().map(Value::Object).collect()))
    }
}

impl FeedRowsReader for Reads<'_> {
    type Error = Failed;

    async fn counts(&self, plan: &FeedRowsPlan<'_>) -> Result<Option<FeedRowsCounts>, Failed> {
        let (sql, [cutoff]) = plan.summary();
        let mut found = self.all(sql, &[Bind::Text(cutoff)]).await?;
        Ok(found.pop())
    }

    async fn page(&self, plan: &FeedRowsPlan<'_>) -> Result<Vec<FeedRowsProjection>, Failed> {
        let (sql, params) = plan.page();
        let binds: Vec<Bind<'_>> = params
            .iter()
            .map(|param| match param {
                PageParam::Cutoff(cutoff) => Bind::Text(cutoff),
                PageParam::LikePattern(pattern) => Bind::Text(pattern),
                PageParam::Limit(limit) => Bind::Whole((*limit).into()),
            })
            .collect();
        self.all(sql, &binds).await
    }
}

impl MaintenanceReader for Reads<'_> {
    type Error = Failed;

    async fn cleanup(
        &self,
        sql: &'static str,
        [limit]: [u16; 1],
    ) -> Result<Vec<MaintenanceProjection>, Failed> {
        self.all(sql, &[Bind::Whole(limit.into())]).await
    }

    async fn refresh(
        &self,
        sql: &'static str,
        (cutoff, limit): (&str, u16),
    ) -> Result<Vec<MaintenanceProjection>, Failed> {
        let binds = [Bind::Text(cutoff), Bind::Whole(limit.into())];
        self.all(sql, &binds).await
    }
}

impl DiagnosticsReader for Reads<'_> {
    type Error = Failed;

    async fn snapshot(
        &self,
        sql: &'static str,
        [limit]: [u16; 1],
    ) -> Result<Vec<DiagnosticsProjection>, Failed> {
        self.all(sql, &[Bind::Whole(limit.into())]).await
    }
}

impl StatusReader for Reads<'_> {
    type Error = Failed;

    async fn read(&self, query: StatusQuery<'_>) -> Result<Option<StatusRow>, Failed> {
        let (sql, [job]) = query.sql_and_params();
        let mut found = rows::all(self.0, sql, &[Bind::Text(job)]).await?;
        let Some(mut row) = found.pop() else {
            return Ok(None);
        };
        // Both may be stored as the text of what they are.
        for column in ["progress", "result"] {
            if let Some(Value::String(text)) = row.get(column) {
                let parsed = coerce::parse(text.as_bytes()).ok_or_else(rows::unread)?;
                row.insert(column.to_owned(), parsed);
            }
        }
        rows::read(Value::Object(row)).map(Some)
    }
}

pub async fn feed_rows(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let search = query.get("search").unwrap_or_default();
    // No text in PostgreSQL has one.
    if search.contains('\0') {
        return Ok(invalid(NO_SEARCH));
    }
    let request = FeedRowsRequest {
        filter: FeedFilter::from_wire(query.get("filter").unwrap_or_default()),
        search,
        limit: some(query, "limit"),
        refresh_window_days: some(query, "refreshWindowDays"),
        now_ms: now_ms(),
    };
    match read_feed_rows(&Reads(db), request).await {
        Ok(body) => told(200, body),
        Err(FeedRowsError::InvalidTimestamp) => Ok(invalid(NO_TIME)),
        Err(FeedRowsError::Read(failed)) => Err(failed),
    }
}

pub async fn maintenance_preview(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let request = MaintenanceRequest {
        mode: query.get("mode"),
        limit: some(query, "limit"),
        refresh_window_days: some(query, "refreshWindowDays"),
        now_ms: now_ms(),
    };
    match read_maintenance_preview(&Reads(db), request).await {
        Ok(body) => told(200, body),
        Err(MaintenanceError::InvalidTimestamp) => Ok(invalid(NO_TIME)),
        Err(MaintenanceError::Read(failed)) => Err(failed),
        Err(MaintenanceError::OverLimit | MaintenanceError::UnexpectedAction) => {
            Err(rows::unread())
        }
    }
}

pub async fn diagnostics(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let limit = some(query, "limit");
    match read_diagnostics_snapshot(&Reads(db), limit, now_ms()).await {
        Ok(body) => told(200, body),
        Err(DiagnosticsError::Read(failed)) => Err(failed),
        Err(DiagnosticsError::InvalidTimestamp | DiagnosticsError::OverLimit) => {
            Err(rows::unread())
        }
    }
}

pub async fn job(db: &Pool, id: &str) -> Result<Answer, Failed> {
    match read_status(&Reads(db), id).await {
        Ok(Some(body)) => told(200, body),
        Ok(None) => Ok(Answer::error(
            StatusCode::NOT_FOUND,
            "not_found",
            NO_SUCH_JOB,
        )),
        Err(StatusReadError::Read(failed)) => Err(failed),
        Err(StatusReadError::UnexpectedJob | StatusReadError::UnknownStatus) => Err(rows::unread()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_counts_when_it_is_more_than_nothing() {
        for (query, read) in [
            ("limit=2.9", Some(2.9)),
            ("limit=0x10&limit=3", Some(16.0)),
            ("limit=0.5", Some(0.5)),
            ("limit=", None),
            ("limit=0", None),
            ("limit=-1", None),
            ("limit=Infinity", None),
            ("limit=ten", None),
            ("other=1", None),
        ] {
            assert_eq!(some(&Query::parse(Some(query)), "limit"), read, "{query}");
        }
    }
}

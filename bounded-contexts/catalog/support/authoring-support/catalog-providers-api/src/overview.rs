//! What an operator is shown of the providers together: `loadCatalogIntegrationControlPlaneOverview`.
//! The page is put together by the crate of the readiness document. Here is where each part comes from.

use crate::routes::{Asking, now};
use catalog_control_plane_readiness::{
    activity::{
        Completeness,
        audit_lifecycle::{ProfileReview, ProfileTemplates},
    },
    overview::read::{
        self, ActiveSnapshot, Authenticated, CopyTemplates, JobScope, ReadError, Sources, StoredJob,
    },
};
use catalog_scope_sync_count_quote::{
    CountSpendHistoryQuery, CountSpendHistoryReads, CountSpendHistoryRow, read_count_spend_history,
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_api::requests::{active_imports, profile_reviews, recent_imports};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json, value::RawValue};

/// The page of the daily work leaves out what became of the profiles.
const DAILY: &str = "daily";

pub async fn told(asking: &Asking, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    let query = read::Query {
        audience: query.get("audience"),
        provider_send_window: query.get("provider-send-window"),
    };
    Ok(match document(asking, caller, query).await? {
        Some((status, told)) => Answer::new(status, told),
        None => Answer::relayed(),
    })
}

/// None where something is stored in a shape of its own, which only the TypeScript tells as it is.
pub async fn document(
    asking: &Asking,
    caller: &Caller,
    query: read::Query<'_>,
) -> Result<Option<(StatusCode, Value)>, Failed> {
    let read = Read {
        asking,
        caller,
        is_daily: query.audience == Some(DAILY),
    };
    let scope = scope(caller);
    let actor = Authenticated {
        permissions: &["catalog.view"],
        job_scope: Some(&scope),
    };
    let reply = match read::get(&read, Some(actor), query, words(), at).await {
        Ok(reply) => reply,
        Err(ReadError::Source(failed)) => return Err(failed),
        Err(ReadError::SourceDocument(_) | ReadError::Projection(_)) => return Ok(None),
    };
    // A reason that was cut within a character is no text here.
    let Ok(mut told) = serde_json::from_str(&reply.json) else {
        return Ok(None);
    };
    crate::units::as_node_writes(&mut told);
    let status = StatusCode::from_u16(reply.status).map_err(|_| unread())?;
    Ok(Some((status, told)))
}

fn scope(caller: &Caller) -> JobScope {
    JobScope::from_admitted_context(
        caller.tenant_id.clone(),
        caller.account_id.clone(),
        caller.user_id.clone(),
    )
}

/// `catalog.features.sourceObservations.api.adminControlPlaneOverview`
pub fn words() -> CopyTemplates {
    CopyTemplates {
        job_summary: "{action} job {jobId} is {operatorStatus} ({completed}/{total}).".into(),
        profile_audit: ProfileTemplates {
            created: "{displayName} profile {profileVersion} was created.".into(),
            edited: "{displayName} profile {profileVersion} sections were edited.".into(),
            lifecycle: "{displayName} profile {profileVersion} is {lifecycle}.".into(),
        },
    }
}

/// When a part is put together. Nothing is told of credits at no time at all.
fn at() -> String {
    now().unwrap_or_default()
}

fn raw(value: &Value) -> Result<Box<RawValue>, Failed> {
    serde_json::value::to_raw_value(value).map_err(|_| unread())
}

struct Read<'a> {
    asking: &'a Asking,
    caller: &'a Caller,
    is_daily: bool,
}

impl Read<'_> {
    /// Jobs that were read as the caller's own.
    fn theirs(&self, jobs: &[Value]) -> Result<Vec<StoredJob>, Failed> {
        let job = |job: &Value| {
            Ok(StoredJob {
                owner: Some(scope(self.caller)),
                job: raw(job)?,
            })
        };
        jobs.iter().map(job).collect()
    }
}

impl Sources for Read<'_> {
    type Error = Failed;

    /// Nothing is answered here where requests to a provider need a window.
    async fn provider_send_window(&self) -> Result<Option<Box<RawValue>>, Failed> {
        raw(&json!({ "state": "disabled" })).map(Some)
    }

    async fn readiness(&self) -> Result<Box<RawValue>, Failed> {
        raw(&self.asking.readiness().await?)
    }

    async fn profile_reviews(&self) -> Result<Vec<ProfileReview>, Failed> {
        if self.is_daily {
            return Ok(Vec::new());
        }
        let mut reviews = profile_reviews(&self.asking.catalog).await?;
        rows::read(reviews["items"].take())
    }

    async fn recent_jobs(&self, _: &JobScope) -> Result<Vec<StoredJob>, Failed> {
        let jobs = recent_imports(&self.asking.catalog, self.caller).await?;
        self.theirs(&jobs)
    }

    async fn active_snapshot(&self, _: &JobScope) -> Result<Option<ActiveSnapshot>, Failed> {
        let active = active_imports(&self.asking.catalog, self.caller).await?;
        Ok(Some(ActiveSnapshot {
            jobs: self.theirs(active["items"].as_array().ok_or_else(unread)?)?,
            completeness: if active["completeness"] == "complete" {
                Completeness::Complete
            } else {
                Completeness::Incomplete
            },
        }))
    }

    async fn legacy_active_jobs(&self, _: &JobScope) -> Result<Vec<StoredJob>, Failed> {
        Ok(Vec::new())
    }

    async fn count_spend(&self) -> Result<Option<Vec<Value>>, Failed> {
        let spent = Spent(&self.asking.catalog);
        let spent = read_count_spend_history(&spent, self.asking.account.slot(), None, None, at);
        spent.await.map(Some)
    }
}

/// The requests that credits of the account were spent on.
struct Spent<'a>(&'a Pool);

impl CountSpendHistoryReads for Spent<'_> {
    type Error = Failed;

    async fn spend_history(
        &self,
        query: CountSpendHistoryQuery<'_>,
    ) -> Result<Vec<CountSpendHistoryRow>, Failed> {
        let (slot, before, most) = query.bindings();
        let most = i64::try_from(most).map_err(|_| unread())?;
        let binds = [Bind::Text(slot), Bind::Maybe(before), Bind::Whole(most)];
        let rows = rows::all(self.0, query.sql(), &binds).await?;
        let rows = rows.iter().map(|row| {
            let maybe = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_owned);
            let text = |name: &str| maybe(name).ok_or_else(unread);
            let result = row.get("result").filter(|result| !result.is_null());
            Ok(CountSpendHistoryRow {
                event_id: text("event_id")?,
                quote_id: maybe("quote_id"),
                count_kind: maybe("count_kind"),
                recorded_at_iso: text("recorded_at")?,
                result: result.map(raw).transpose()?,
            })
        });
        rows.collect()
    }
}

//! Fixed reads for the Catalog bulk-job list. Host permissions are checked
//! before planning; the connection must preserve the supplied owner bindings.

mod cursor;

use crate::{
    InvalidJob, Owner, ReadStage, candidate, public_job,
    read::{Read, ReadKind, ReadParam},
    read_json, status_from_row, trim_js,
};
use serde_json::{Value, json};

const PAGE_SIZE: usize = 50;
const APP: &str = "merge-candidate-promote-application-v1";
const PROMOTE: &str = "merge-candidate-promote";
const DEFER: &str = "merge-candidate-defer";
pub(super) const OBS_SQL: &str = concat!(
    "SELECT \n",
    "  job_id,\n  job_kind,\n  status,\n  payload,\n  progress,\n  result,\n",
    "  error_message,\n  event_context,\n  claim_owner_id,\n  claimed_until,\n",
    "  attempt_count,\n  next_eligible_at,\n  created_at,\n  started_at,\n",
    "  completed_at,\n  updated_at\n\n",
    "         FROM catalog_source_observation_bulk_review_jobs\n",
    "         WHERE status IN ('queued', 'running')\n",
    "           AND ($1::text[] IS NULL OR job_kind = ANY($1::text[]))\n",
    "         ORDER BY created_at ASC\n",
    "         LIMIT 50",
);
macro_rules! candidate_list_sql {
    ($direction:literal) => {
        concat!(
            "SELECT job_id, job_kind, status, payload, progress, result, error_message,
              created_at, started_at, completed_at, updated_at
       FROM catalog_source_observation_bulk_review_jobs
       WHERE job_kind = ANY($1::text[])
         AND status = ANY($2::text[])
         AND ($3::text IS NULL OR payload->>'scopeRecordId' = $3::text)
         AND event_context->>'tenantId' = $4::text
         AND event_context->'audit'->>'forAccountId' = $5::text
         AND event_context->'audit'->>'performedByUserId' = $6::text
       ORDER BY created_at ",
            $direction,
            ", job_id ",
            $direction,
            "
       LIMIT $7"
        )
    };
}
pub(super) const ACTIVE_SQL: &str = candidate_list_sql!("ASC");
pub(super) const FAILED_SQL: &str = candidate_list_sql!("DESC");
pub(super) const COMPLETED_SQL: &str = "SELECT job_id,
              job_kind,
              status,
              payload,
              progress,
              result,
              error_message,
              created_at,
              started_at,
              completed_at,
              updated_at,
              to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS completed_at_key
       FROM catalog_source_observation_bulk_review_jobs
       WHERE job_kind = ANY($1::text[])
         AND status = 'completed'
         AND completed_at IS NOT NULL
         AND ($2::text IS NULL OR payload->>'scopeRecordId' = $2::text)
         AND event_context->>'tenantId' = $3::text
         AND event_context->'audit'->>'forAccountId' = $4::text
         AND event_context->'audit'->>'performedByUserId' = $5::text
         AND ($6::timestamptz IS NULL OR (completed_at, job_id) < ($6::timestamptz, $7::text))
       ORDER BY completed_at DESC, job_id DESC
       LIMIT $8";

#[derive(Debug, PartialEq, Eq)]
pub enum InvalidList {
    Filter,
    Cursor,
}

pub struct ListRead<'a> {
    query: Read,
    owner: Owner<'a>,
}

#[derive(Default)]
pub struct ListFilter<'a> {
    pub scope_record_id: Option<&'a str>,
    pub kind: Option<&'a str>,
    pub status: Option<&'a str>,
    pub cursor: Option<&'a str>,
}

pub fn plan<'a>(filter: ListFilter<'_>, owner: Owner<'a>) -> Result<ListRead<'a>, InvalidList> {
    fn trim(value: Option<&str>) -> Option<&str> {
        value.map(trim_js).filter(|text| !text.is_empty())
    }
    let scope = trim(filter.scope_record_id);
    let kind = trim(filter.kind);
    let status = trim(filter.status);
    let after = trim(filter.cursor);
    if [scope, kind, status, after].iter().all(Option::is_none) {
        return Ok(ListRead {
            query: Read::new(
                ReadKind::ActiveObservationList,
                vec![ReadParam::TextArray(&[
                    "promote", "reject", "defer", "reapply",
                ])],
            ),
            owner,
        });
    }
    let kinds: &[&str] = match kind {
        None => &[APP, PROMOTE, DEFER],
        Some(PROMOTE) => &[PROMOTE, APP],
        Some(DEFER) => &[DEFER],
        Some(_) => return Err(InvalidList::Filter),
    };
    let nullable_scope = || ReadParam::NullableText(scope.map(str::to_owned));
    let tenant = || ReadParam::Text(owner.tenant.to_owned());
    let account = || ReadParam::Text(owner.account.to_owned());
    let user = || ReadParam::Text(owner.user.to_owned());
    let query = match status {
        Some("completed") => {
            let after = after.map(cursor::decode).transpose()?;
            let (time, id) = after.map_or((None, None), |[time, id]| (Some(time), Some(id)));
            Read::new(
                ReadKind::CompletedCandidateList,
                vec![
                    ReadParam::TextArray(kinds),
                    nullable_scope(),
                    tenant(),
                    account(),
                    user(),
                    ReadParam::NullableTimestampKey(time),
                    ReadParam::NullableText(id),
                    ReadParam::Int8((PAGE_SIZE + 1) as i64),
                ],
            )
        }
        None if after.is_none() => Read::new(
            ReadKind::ActiveCandidateList,
            vec![
                ReadParam::TextArray(kinds),
                ReadParam::TextArray(&["queued", "running"]),
                nullable_scope(),
                tenant(),
                account(),
                user(),
                ReadParam::Int8(PAGE_SIZE as i64),
            ],
        ),
        _ => return Err(InvalidList::Filter),
    };
    Ok(ListRead { query, owner })
}

impl ListRead<'_> {
    pub fn query(&self) -> &Read {
        &self.query
    }

    /// Accepts rows from this read in PostgreSQL order; timestamps use the wire
    /// representation of the incumbent driver. The candidate SQL scopes owner
    /// before applying the page limit; Observation filters afterward.
    pub fn finish(&self, rows: &[Value]) -> Result<Value, InvalidJob> {
        let mut items = Vec::new();
        for row in rows.iter().take(PAGE_SIZE) {
            if self.query.kind() == ReadKind::ActiveObservationList {
                if let Some(item) = status_from_row(ReadStage::Observation, self.owner, row)? {
                    items.push(item);
                }
            } else {
                items.push(candidate_item(row)?);
            }
        }
        let count = items.len();
        if self.query.kind() == ReadKind::ActiveObservationList {
            Ok(json!({ "items": items, "total": count, "count": count }))
        } else if self.query.kind() == ReadKind::CompletedCandidateList && rows.len() > PAGE_SIZE {
            let last = &rows[PAGE_SIZE - 1];
            let time = last["completed_at_key"]
                .as_str()
                .ok_or(InvalidJob::StoredRecord)?;
            let id = last["job_id"].as_str().ok_or(InvalidJob::StoredRecord)?;
            Ok(json!({ "items": items, "cursor": cursor::encode(time, id), "count": count }))
        } else {
            Ok(json!({ "items": items, "count": count }))
        }
    }
}

pub fn plan_failed<'a>(scope_record_id: Option<&str>, owner: Owner<'a>) -> Option<ListRead<'a>> {
    let scope = scope_record_id
        .map(trim_js)
        .filter(|scope| !scope.is_empty())?;
    Some(ListRead {
        query: Read::new(
            ReadKind::FailedCandidateList,
            vec![
                ReadParam::TextArray(&[APP, PROMOTE, DEFER]),
                ReadParam::TextArray(&["failed"]),
                ReadParam::NullableText(Some(scope.to_owned())),
                ReadParam::Text(owner.tenant.to_owned()),
                ReadParam::Text(owner.account.to_owned()),
                ReadParam::Text(owner.user.to_owned()),
                ReadParam::Int8(PAGE_SIZE as i64),
            ],
        ),
        owner,
    })
}

fn candidate_item(row: &Value) -> Result<Value, InvalidJob> {
    let kind = row["job_kind"]
        .as_str()
        .filter(|kind| matches!(*kind, APP | PROMOTE | DEFER))
        .ok_or(InvalidJob::StoredRecord)?;
    let payload = read_json(&row["payload"])?;
    let progress = read_json(&row["progress"])?;
    let result = read_json(&row["result"])?;
    let shape = candidate(kind, &payload, &result)?;
    Ok(public_job(
        shape,
        row,
        progress.into_owned(),
        result.into_owned(),
    ))
}

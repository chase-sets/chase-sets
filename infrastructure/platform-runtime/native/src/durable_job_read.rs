use std::collections::BTreeSet;
use std::future::Future;

use super::{COLUMNS, InvalidDurableJobIdentifier, is_identifier};

const ACTIVE: &str = "status IN ('queued', 'running')";
const KIND: &str = "($1::text[] IS NULL OR job_kind = ANY($1::text[]))";
const SCOPE: &str = "AND ($2::text IS NULL OR event_context->>'tenantId' = $2::text)
                    AND ($3::text IS NULL OR event_context->'audit'->>'forAccountId' = $3::text)
                    AND ($4::text IS NULL OR event_context->'audit'->>'performedByUserId' = $4::text)";
const DEFAULT_LIMIT: i32 = 50;
const MAX_LIMIT: i32 = 250;

/// These filters restrict an already authorized read. They neither grant
/// authority nor replace context checks at the owning endpoint.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct DurableJobReadScope<'a> {
    pub tenant_id: Option<&'a str>,
    pub for_account_id: Option<&'a str>,
    pub performed_by_user_id: Option<&'a str>,
}

#[derive(Clone, Copy, Default)]
pub struct DurableJobScopedRead<'a> {
    pub job_kinds: &'a [&'a str],
    pub scope: DurableJobReadScope<'a>,
    pub limit: Option<i32>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DurableJobReadBindings<'a> {
    JobId(&'a str),
    Kinds(Option<&'a [&'a str]>),
    Scoped {
        job_kinds: Option<&'a [&'a str]>,
        scope: DurableJobReadScope<'a>,
        limit: i32,
    },
}

pub trait DurableJobReadConnection {
    type Row;
    type Error;

    /// Execute the supplied fixed SELECT on the context-owned query capability.
    /// For scoped reads bind kinds, tenant, account, actor, then limit. An
    /// absent value is SQL NULL. Decode the returned columns to the same job
    /// record as the owning write adapter; preserve database order.
    fn select_jobs(
        &mut self,
        sql: &str,
        bindings: DurableJobReadBindings<'_>,
    ) -> impl Future<Output = Result<Vec<Self::Row>, Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub struct DurableJobActiveSnapshot<Row> {
    pub items: Vec<Row>,
    pub complete: bool,
}

pub struct DurableJobPostgresReader<T> {
    db: T,
    get: String,
    active: String,
    snapshot: String,
    recent: String,
}

/// The by-ID SELECT for an installed durable jobs table. Bind the opaque ID as
/// one text parameter. Owning contexts still enforce job visibility on the row.
pub fn durable_job_by_id_select(jobs: &str) -> Result<String, InvalidDurableJobIdentifier> {
    if !is_identifier(jobs) {
        return Err(InvalidDurableJobIdentifier::JobsTable);
    }
    Ok(format!("SELECT {COLUMNS} FROM {jobs} WHERE job_id = $1"))
}

impl<T: DurableJobReadConnection> DurableJobPostgresReader<T> {
    /// Construct once with the context's registered jobs table, not a name
    /// supplied by a request. This reader cannot open a connection.
    pub fn new(db: T, jobs: &str) -> Result<Self, InvalidDurableJobIdentifier> {
        let get = durable_job_by_id_select(jobs)?;
        let select = format!("SELECT {COLUMNS} FROM {jobs}");
        Ok(Self {
            db,
            get,
            active: format!(
                "{select} WHERE {ACTIVE} AND {KIND}
                 ORDER BY created_at ASC LIMIT {DEFAULT_LIMIT}"
            ),
            snapshot: format!(
                "{select} WHERE {ACTIVE} AND {KIND} {SCOPE}
                 ORDER BY created_at ASC, job_id ASC LIMIT $5"
            ),
            recent: format!(
                "{select} WHERE {KIND} {SCOPE}
                 ORDER BY updated_at DESC, created_at DESC, job_id ASC LIMIT $5"
            ),
        })
    }

    pub async fn get(&mut self, job_id: &str) -> Result<Option<T::Row>, T::Error> {
        let rows = self
            .db
            .select_jobs(&self.get, DurableJobReadBindings::JobId(job_id))
            .await?;
        Ok(rows.into_iter().next())
    }

    /// The incumbent's fixed-size, unscoped list for owning-context callers.
    /// Request-facing scoped reads must use the corresponding scoped method.
    pub async fn list_active(&mut self, job_kinds: &[&str]) -> Result<Vec<T::Row>, T::Error> {
        let kinds = unique_kinds(job_kinds);
        self.db
            .select_jobs(
                &self.active,
                DurableJobReadBindings::Kinds(optional_kinds(&kinds)),
            )
            .await
    }

    pub async fn list_active_snapshot(
        &mut self,
        request: DurableJobScopedRead<'_>,
    ) -> Result<DurableJobActiveSnapshot<T::Row>, T::Error> {
        let limit = bounded_limit(request.limit);
        let mut items = scoped(&mut self.db, &self.snapshot, request, limit + 1).await?;
        let limit = limit as usize;
        let complete = items.len() <= limit;
        items.truncate(limit);
        Ok(DurableJobActiveSnapshot { items, complete })
    }

    pub async fn list_recent(
        &mut self,
        request: DurableJobScopedRead<'_>,
    ) -> Result<Vec<T::Row>, T::Error> {
        scoped(
            &mut self.db,
            &self.recent,
            request,
            bounded_limit(request.limit),
        )
        .await
    }
}

fn bounded_limit(limit: Option<i32>) -> i32 {
    limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
}

fn unique_kinds<'a>(kinds: &[&'a str]) -> Vec<&'a str> {
    let mut seen = BTreeSet::new();
    kinds
        .iter()
        .copied()
        .filter(|kind| seen.insert(*kind))
        .collect()
}

fn optional_kinds<'a>(kinds: &'a [&'a str]) -> Option<&'a [&'a str]> {
    (!kinds.is_empty()).then_some(kinds)
}

async fn scoped<T: DurableJobReadConnection>(
    db: &mut T,
    sql: &str,
    request: DurableJobScopedRead<'_>,
    limit: i32,
) -> Result<Vec<T::Row>, T::Error> {
    let kinds = unique_kinds(request.job_kinds);
    db.select_jobs(
        sql,
        DurableJobReadBindings::Scoped {
            job_kinds: optional_kinds(&kinds),
            scope: request.scope,
            limit,
        },
    )
    .await
}

#[cfg(test)]
#[path = "durable_job_read_tests.rs"]
mod tests;

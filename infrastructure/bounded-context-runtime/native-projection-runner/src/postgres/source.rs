use super::{Error, Session, append::Context};
use crate::{Fact, Replay, pass::Page, signals::Operation};
use chase_sets_event_core_postgres_read_model::{EventPageParam, EventPageStatement};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use tokio_postgres::{Row, types::ToSql};

/// What metrics call it.
pub(super) const READ_STREAM: &str = "read_stream";
/// The incumbent event store's `readStream`: one stream from a version, in order.
pub(crate) const STREAM: &str = "SELECT event_id, stream_id, stream_version, global_position, event_type, payload, metadata, occurred_at, recorded_at, trace_id FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2::bigint ORDER BY stream_version ASC LIMIT $3::bigint";

/// A page takes no further event once its payloads come to this many bytes. An event may
/// have a payload of a few MiB, and a page is read into memory at once.
const PAGE_BYTES: u32 = 16 * 1024 * 1024;

/// The page that `sql` reads, up to and with the event that fills it, and in `found` how
/// many events there were. The rest never leaves the database.
fn within_bytes(sql: &str) -> String {
    format!(
        "SELECT * FROM (SELECT page.*, count(*) OVER () AS found, sum(octet_length(page.payload::text)) OVER (ORDER BY page.global_position ASC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before FROM ({sql}) AS page) AS sized WHERE before IS NULL OR before < {PAGE_BYTES} ORDER BY global_position ASC"
    )
}

/// One stored row as the incumbent's `mapDbEventRow` accepts it: its read
/// throws, failing the whole page or stream read, unless the payload is a JSON
/// object and the metadata an object or null (read as `{}`).
pub(super) fn fact(r: &Row) -> Option<Fact> {
    let at = r.try_get::<_, DateTime<Utc>>("recorded_at").ok()?;
    let occurred = r.try_get::<_, DateTime<Utc>>("occurred_at").ok()?;
    let trace: Option<String> = r.try_get("trace_id").ok()?;
    let payload: Value = r.try_get("payload").ok()?;
    let metadata: Value = r.try_get("metadata").ok()?;
    if !readable(&payload, &metadata) {
        return None;
    }
    Some(Fact {
        id: r.try_get("event_id").ok()?,
        stream: r.try_get("stream_id").ok()?,
        version: r.try_get("stream_version").ok()?,
        position: r.try_get("global_position").ok()?,
        kind: r.try_get("event_type").ok()?,
        payload,
        recorded_at: at.to_rfc3339_opts(SecondsFormat::Millis, true),
        occurred_at: occurred.to_rfc3339_opts(SecondsFormat::Millis, true),
        trace_id: trace.filter(|t| !t.is_empty()),
    })
}

fn readable(payload: &Value, metadata: &Value) -> bool {
    payload.is_object() && (metadata.is_object() || metadata.is_null())
}

/// The incumbent's `hasProjectionAppliedEvent` (subscription-store.ts): the
/// projection's checkpoint and recovery marker cover the event, with no
/// unapplied ledger row for it and its stream not blocked at or before it.
pub(crate) const PROJECTION_APPLIED: &str = "SELECT EXISTS (SELECT 1 FROM event_subscription_checkpoints AS checkpoint JOIN event_projection_recovery_markers AS recovery ON recovery.projection_kind = 'subscription' AND recovery.projection_key = checkpoint.checkpoint_key WHERE checkpoint.checkpoint_key = $1 AND checkpoint.last_global_position >= $4::bigint AND recovery.last_global_position >= checkpoint.last_global_position) AND NOT EXISTS (SELECT 1 FROM event_subscription_applications WHERE projection_key = $1 AND event_id = $2 AND status <> 'applied') AND NOT EXISTS (SELECT 1 FROM event_projection_blocked_streams WHERE projection_key = $1 AND stream_id = $3 AND state IN ('blocked', 'retrying') AND first_blocked_global_position <= $4::bigint) AS applied";

/// The stored audit and tenant of one event (the incumbent's `event.audit` and
/// `event.tenantId`), matched by its id and global position.
pub(crate) const AUDIT: &str = "SELECT performed_by_user_id, for_account_id, tenant_id FROM event_store_events WHERE event_id = $1 AND global_position = $2::bigint";

/// `AUDIT` of each event of a stream up to a version, in version order.
const AUDITS: &str = "SELECT performed_by_user_id, for_account_id, tenant_id FROM event_store_events WHERE stream_id = $1 AND stream_version <= $2::bigint ORDER BY stream_version ASC";

/// `AUDIT` with the trace the incumbent's row mapping reads beside it.
const CONTEXT: &str = "SELECT performed_by_user_id, for_account_id, tenant_id, trace_id, span_id, parent_span_id, trace_state FROM event_store_events WHERE event_id = $1 AND global_position = $2::bigint";

/// Whether a stream holds an event of another tenant than one of its events,
/// at or before that event's version.
const FOREIGN_BEFORE: &str = "SELECT EXISTS (SELECT FROM event_store_events AS earlier JOIN event_store_events AS fact ON fact.stream_id = earlier.stream_id AND earlier.stream_version <= fact.stream_version AND earlier.tenant_id <> fact.tenant_id WHERE fact.event_id = $1 AND fact.stream_id = $2)";

/// The stored audit and tenant of one fact: all three columns are NOT NULL in
/// the event store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Audit {
    /// `event.audit.performedByUserId`
    pub performed_by_user_id: String,
    /// `event.audit.forAccountId`
    pub for_account_id: String,
    /// `event.tenantId`
    pub tenant_id: String,
}

/// One row of `AUDIT` or `AUDITS`.
fn audit(row: &Row) -> Result<Audit, Error> {
    let text = |at: usize| row.try_get(at).map_err(|_| Error::Source);
    Ok(Audit {
        performed_by_user_id: text(0)?,
        for_account_id: text(1)?,
        tenant_id: text(2)?,
    })
}

pub(crate) struct Source(pub(super) Session);
impl Source {
    /// Whether the source projection `key` has applied `fact`. Every failure
    /// is `Error::Source`, which the group retries.
    pub async fn projection_applied(&self, key: &str, fact: &Fact) -> Result<bool, Error> {
        let client = self.0.db.client();
        let statement = client
            .prepare(PROJECTION_APPLIED)
            .await
            .map_err(|_| Error::Source)?;
        let types = statement.params();
        if types.len() != 4
            || types[..3]
                .iter()
                .any(|t| *t != tokio_postgres::types::Type::TEXT)
            || types[3] != tokio_postgres::types::Type::INT8
        {
            return Err(Error::Source);
        }
        client
            .query_one(&statement, &[&key, &fact.id, &fact.stream, &fact.position])
            .await
            .map_err(|_| Error::Source)?
            .try_get::<_, Option<bool>>(0)
            .map(|applied| applied == Some(true))
            .map_err(|_| Error::Source)
    }
    /// The stored audit of `fact`. Every failure, including a missing row,
    /// is `Error::Source`, which the group retries.
    pub async fn audit(&self, fact: &Fact) -> Result<Audit, Error> {
        let client = self.0.db.client();
        let statement = client.prepare(AUDIT).await.map_err(|_| Error::Source)?;
        let types = statement.params();
        if types.len() != 2
            || types[0] != tokio_postgres::types::Type::TEXT
            || types[1] != tokio_postgres::types::Type::INT8
        {
            return Err(Error::Source);
        }
        let row = client
            .query_opt(&statement, &[&fact.id, &fact.position])
            .await
            .map_err(|_| Error::Source)?
            .ok_or(Error::Source)?;
        audit(&row)
    }
    /// The stored audit of each event of `fact`'s stream up to `fact`, in
    /// version order. Every failure is `Error::Source`, which the group retries.
    pub async fn audits(&self, fact: &Fact) -> Result<Vec<Audit>, Error> {
        let rows = self
            .0
            .db
            .client()
            .query(AUDITS, &[&fact.stream, &fact.version])
            .await
            .map_err(|_| Error::Source)?;
        rows.iter().map(audit).collect()
    }
    /// The stored audit, tenant and trace of `fact`. The incumbent reads an
    /// empty trace field as absent. Every failure, including a missing row, is
    /// `Error::Source`, which the group retries.
    pub async fn context(&self, fact: &Fact) -> Result<Context, Error> {
        let row = self
            .0
            .db
            .client()
            .query_opt(CONTEXT, &[&fact.id, &fact.position])
            .await
            .map_err(|_| Error::Source)?
            .ok_or(Error::Source)?;
        let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::Source);
        let trace = |at: usize| {
            row.try_get::<_, Option<String>>(at)
                .map(|value| value.filter(|text| !text.is_empty()))
                .map_err(|_| Error::Source)
        };
        Ok(Context {
            audit: Audit {
                performed_by_user_id: text(0)?,
                for_account_id: text(1)?,
                tenant_id: text(2)?,
            },
            trace_id: trace(3)?,
            span_id: trace(4)?,
            parent_span_id: trace(5)?,
            trace_state: trace(6)?,
        })
    }
    pub async fn head(
        &self,
        sql: &'static str,
        lock: i64,
        table: &str,
    ) -> Result<Option<String>, Error> {
        let row = self
            .0
            .db
            .client()
            .query_one(sql, &[&lock, &table])
            .await
            .map_err(|_| Error::Source)?;
        row.try_get(0).map_err(|_| Error::Source)
    }
    /// One page of the subscribed types after the checkpoint, through the
    /// fenced head. With stream prefixes, each adds the prefix's context name
    /// and its escaped LIKE pattern, in order, as the read model builds them.
    /// It ends early, but never before its first event, at `PAGE_BYTES`.
    pub async fn page(
        &self,
        stmt: EventPageStatement<'_>,
        config: &Replay,
        stream_prefixes: &[&str],
    ) -> Result<Page, Error> {
        use EventPageParam::*;
        let [
            Position(after),
            Position(through),
            TextArray(types),
            prefixes @ ..,
            Limit(limit),
        ] = stmt.params()
        else {
            return Err(Error::Source);
        };
        if types.as_slice() != config.event_types || *limit != 100 {
            return Err(Error::Source);
        }
        let mut params: Vec<&(dyn ToSql + Sync)> = vec![after, through, types];
        let mut pending = prefixes;
        for prefix in stream_prefixes {
            let (context, _) = prefix.split_once('.').ok_or(Error::Source)?;
            match pending {
                [Text(name), LikePrefix(like), rest @ ..]
                    if *name == context && *like == escape_like(prefix) =>
                {
                    params.push(name);
                    params.push(like);
                    pending = rest;
                }
                _ => return Err(Error::Source),
            }
        }
        if !pending.is_empty() {
            return Err(Error::Source);
        }
        params.push(limit);
        let read = Operation::begin("read_all");
        let rows = self
            .0
            .db
            .client()
            .query(&within_bytes(stmt.sql()), &params)
            .await
            .map_err(|_| Error::Source)?;
        let found: i64 = match rows.first() {
            Some(row) => row.try_get("found").map_err(|_| Error::Source)?,
            None => 0,
        };
        let facts: Option<Vec<_>> = rows.iter().map(fact).collect();
        let facts = facts.ok_or(Error::Source)?;
        read.done();
        let cut = usize::try_from(found).is_ok_and(|found| found > facts.len());
        Ok(Page { facts, cut })
    }
    /// Whether an earlier event of the fact's stream has another tenant.
    pub async fn foreign_before(&self, fact: &Fact) -> Result<bool, Error> {
        let row = self
            .0
            .db
            .client()
            .query_one(FOREIGN_BEFORE, &[&fact.id, &fact.stream])
            .await
            .map_err(|_| Error::Source)?;
        row.try_get(0).map_err(|_| Error::Source)
    }
    /// Up to `limit` events of one stream from `from`, in version order.
    pub async fn stream(&self, id: &str, from: i64, limit: i64) -> Result<Vec<Fact>, Error> {
        let read = Operation::begin(READ_STREAM);
        let client = self.0.db.client();
        let rows = client.query(STREAM, &[&id, &from, &limit]).await;
        let rows = rows.map_err(|_| Error::Source)?;
        let facts = rows.iter().map(fact).collect::<Option<_>>();
        let facts = facts.ok_or(Error::Source)?;
        read.done();
        Ok(facts)
    }
}

/// The read model's LIKE escape for a literal prefix.
fn escape_like(prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len());
    for c in prefix.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_only_what_the_incumbent_row_mapping_accepts() {
        assert!(readable(&json!({}), &json!({})));
        assert!(readable(&json!({"a": 1}), &json!(null)));
        for payload in [json!([]), json!("x"), json!(1), json!(null), json!(true)] {
            assert!(!readable(&payload, &json!({})), "{payload}");
        }
        for metadata in [json!([]), json!("x"), json!(1), json!(false)] {
            assert!(!readable(&json!({}), &metadata), "{metadata}");
        }
    }
}

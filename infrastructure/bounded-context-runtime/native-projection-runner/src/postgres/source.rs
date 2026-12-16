use super::{Error, Session};
use crate::{Fact, Replay};
use chase_sets_event_core_postgres_read_model::{EventPageParam, EventPageStatement};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use tokio_postgres::{Row, types::ToSql};

/// The incumbent event store's `readStream`: one stream from a version, in order.
pub(crate) const STREAM: &str = "SELECT event_id, stream_id, stream_version, global_position, event_type, payload, metadata, occurred_at, recorded_at, trace_id FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2::bigint ORDER BY stream_version ASC LIMIT $3::bigint";

/// One stored row as the incumbent's `mapDbEventRow` accepts it: its read
/// throws, failing the whole page or stream read, unless the payload is a JSON
/// object and the metadata an object or null (read as `{}`).
fn fact(r: &Row) -> Option<Fact> {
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

pub(crate) struct Source(pub(super) Session);
impl Source {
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
    pub async fn page(
        &self,
        stmt: EventPageStatement<'_>,
        config: &Replay,
        stream_prefixes: &[&str],
    ) -> Result<Vec<Fact>, Error> {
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
        self.0
            .db
            .client()
            .query(stmt.sql(), &params)
            .await
            .map_err(|_| Error::Source)?
            .iter()
            .map(fact)
            .collect::<Option<_>>()
            .ok_or(Error::Source)
    }
    /// Up to `limit` events of one stream from `from`, in version order.
    pub async fn stream(&self, id: &str, from: i64, limit: i64) -> Result<Vec<Fact>, Error> {
        self.0
            .db
            .client()
            .query(STREAM, &[&id, &from, &limit])
            .await
            .map_err(|_| Error::Source)?
            .iter()
            .map(fact)
            .collect::<Option<_>>()
            .ok_or(Error::Source)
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

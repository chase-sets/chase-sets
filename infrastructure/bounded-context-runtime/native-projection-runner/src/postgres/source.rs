use super::{Error, Session};
use crate::{Fact, Replay};
use chase_sets_event_core_postgres_read_model::{EventPageParam, EventPageStatement};
use chrono::{DateTime, SecondsFormat, Utc};
use tokio_postgres::{Row, types::ToSql};

/// The incumbent event store's `readStream`: one stream from a version, in order.
pub(crate) const STREAM: &str = "SELECT event_id, stream_id, stream_version, global_position, event_type, payload, recorded_at FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2::bigint ORDER BY stream_version ASC LIMIT $3::bigint";

fn fact(r: &Row) -> Result<Fact, tokio_postgres::Error> {
    let at = r.try_get::<_, DateTime<Utc>>("recorded_at")?;
    Ok(Fact {
        id: r.try_get("event_id")?,
        stream: r.try_get("stream_id")?,
        version: r.try_get("stream_version")?,
        position: r.try_get("global_position")?,
        kind: r.try_get("event_type")?,
        payload: r.try_get("payload")?,
        recorded_at: at.to_rfc3339_opts(SecondsFormat::Millis, true),
    })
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
    pub async fn page(
        &self,
        stmt: EventPageStatement<'_>,
        config: &Replay,
    ) -> Result<Vec<Fact>, Error> {
        use EventPageParam::*;
        let [
            Position(after),
            Position(through),
            TextArray(types),
            Limit(limit),
        ] = stmt.params()
        else {
            return Err(Error::Source);
        };
        if types.as_slice() != config.event_types || *limit != 100 {
            return Err(Error::Source);
        }
        let params: [&(dyn ToSql + Sync); 4] = [after, through, types, limit];
        self.0
            .db
            .client()
            .query(stmt.sql(), &params)
            .await
            .map_err(|_| Error::Source)?
            .iter()
            .map(fact)
            .collect::<Result<_, tokio_postgres::Error>>()
            .map_err(|_| Error::Source)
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
            .collect::<Result<_, tokio_postgres::Error>>()
            .map_err(|_| Error::Source)
    }
}

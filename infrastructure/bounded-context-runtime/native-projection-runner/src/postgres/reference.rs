//! Census only: rows a seed or the API writes outside any event stream, which
//! a group's rows reference by foreign key, copied from a deployed context into
//! the disposable target before that group is rebuilt there. A deployed target
//! already holds them, so a group that references them (Catalog's resolved
//! product contents reference its content types and inclusion policies) would
//! otherwise fail every write in a census and quarantine the stream, where the
//! deployed runner applies it.
//!
//! Likewise the event streams a group's handler reads from its own context's
//! event store beside the fact it applies (a Catalog item's admin page is
//! folded from the item's whole stream): the disposable event store starts
//! empty, so without them every such fact would be refused.
use super::{Endpoint, Error, Session, sources_read_only};
use tokio_postgres::types::Json;

/// The most rows one reference table may carry into a census.
pub const REFERENCE_ROW_LIMIT: i64 = 10_000;

/// The stored facts one page of a copied history carries.
const HISTORY_PAGE: usize = 200;

/// One page of the facts of every stream with a prefix, each as its row's JSON
/// text, which keeps numbers and microseconds exactly. The page is chosen by
/// position before any payload is read.
pub(crate) const HISTORY_READ: &str = "SELECT e.global_position, to_jsonb(e)::text FROM event_store_events e WHERE e.global_position = ANY (ARRAY(SELECT h.global_position FROM event_store_events h WHERE h.stream_id LIKE $1 AND h.global_position > $2 ORDER BY h.global_position ASC LIMIT $3)) ORDER BY e.global_position ASC";
/// The streams of a page, which its facts reference.
pub(crate) const HISTORY_STREAMS: &str = "INSERT INTO event_store_streams (stream_id, current_version, updated_at) SELECT fact.stream_id, max(fact.stream_version), max(fact.recorded_at) FROM unnest($1::text[]) AS page(body), jsonb_populate_record(NULL::event_store_events, page.body::jsonb) AS fact GROUP BY fact.stream_id ON CONFLICT (stream_id) DO UPDATE SET current_version = GREATEST(event_store_streams.current_version, EXCLUDED.current_version), updated_at = GREATEST(event_store_streams.updated_at, EXCLUDED.updated_at)";
pub(crate) const HISTORY_WRITE: &str = "INSERT INTO event_store_events SELECT fact.* FROM unnest($1::text[]) AS page(body), jsonb_populate_record(NULL::event_store_events, page.body::jsonb) AS fact";
/// Moves the target's positions past the copied ones, for a group in the same
/// census that appends.
pub(crate) const HISTORY_POSITION: &str = "SELECT setval('event_store_events_global_position_seq', max(global_position)) FROM event_store_events";

/// The stored facts of every stream with a prefix, without reading a payload.
pub(crate) const HISTORY_COUNT: &str =
    "SELECT count(*) FROM event_store_events WHERE stream_id LIKE $1";

/// A stream prefix as the contexts write them, `<context>.<aggregate>-`. It
/// holds no character LIKE reads as a wildcard or an escape.
fn stream_prefix(prefix: &str) -> bool {
    prefix.split_once('.').is_some_and(|(context, aggregate)| {
        [context, aggregate].iter().all(|part| {
            part.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                && part.bytes().all(|b| b == b'-' || b.is_ascii_lowercase())
        }) && aggregate.ends_with('-')
    })
}

/// Whether a copy's source and target are different logins, so an input naming
/// one endpoint twice is refused. The census itself keeps the target on loopback.
fn apart(source: &Endpoint<'_>, target: &Endpoint<'_>) -> bool {
    source.role != target.role && source.url != target.url
}

/// A plain lowercase identifier starting with a letter, the only table name
/// this formats into SQL.
fn plain(table: &str) -> bool {
    !table.is_empty()
        && table.len() <= 63
        && table.as_bytes()[0].is_ascii_lowercase()
        && table
            .bytes()
            .all(|b| b == b'_' || b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// The read, over a validated table name. It reads one row past the limit, so
/// an oversized table is refused without reading all of it.
pub(crate) fn read_sql(table: &str) -> String {
    format!(
        "SELECT count(*), coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) FROM (SELECT * FROM {table} LIMIT {}) t",
        REFERENCE_ROW_LIMIT + 1
    )
}

/// The write: every row as the target's own row type. A row the target
/// already holds is not written, which the caller refuses as a mismatch.
pub(crate) fn write_sql(table: &str) -> String {
    format!(
        "INSERT INTO {table} SELECT * FROM jsonb_populate_recordset(NULL::{table}, $1) ON CONFLICT DO NOTHING"
    )
}

/// Copies `table` from `source` into `target` and returns the rows written,
/// refusing unless every source row was written.
/// Only an offline census may call it: the process must already have made
/// every source session read-only (`read_only_sources`), so the source is only
/// read, and this session is confirmed read-only before the read.
pub async fn copy_reference_rows(
    source: Endpoint<'_>,
    target: Endpoint<'_>,
    table: &str,
) -> Result<u64, Error> {
    if !sources_read_only() {
        return Err(Error::Session);
    }
    if !plain(table) || !apart(&source, &target) {
        return Err(Error::Identity);
    }
    let (count, rows) = {
        let session = Session::open(source).await?;
        session.read_only().await?;
        let row = session
            .db
            .client()
            .query_one(&read_sql(table), &[])
            .await
            .map_err(|_| Error::Source)?;
        let count: i64 = row.try_get(0).map_err(|_| Error::Source)?;
        if count > REFERENCE_ROW_LIMIT {
            return Err(Error::State);
        }
        let rows = row
            .try_get::<_, Json<serde_json::Value>>(1)
            .map_err(|_| Error::Source)?
            .0;
        (count, rows)
    };
    let session = Session::open(target).await?;
    let written = session
        .db
        .client()
        .execute(&write_sql(table), &[&Json(&rows)])
        .await
        .map_err(|_| Error::Database)?;
    if i64::try_from(written) != Ok(count) {
        return Err(Error::State);
    }
    Ok(written)
}

/// Copies every stored fact of the streams with `prefix` from `source` into
/// `target`'s event store, with its position, and returns how many. A fact
/// committed to the source after its page was read is not copied;
/// [`count_stream_history`] shows how many were not.
/// Offline census only, as [`copy_reference_rows`].
pub async fn copy_stream_history(
    source: Endpoint<'_>,
    target: Endpoint<'_>,
    prefix: &str,
) -> Result<u64, Error> {
    if !sources_read_only() {
        return Err(Error::Session);
    }
    if !stream_prefix(prefix) || !apart(&source, &target) {
        return Err(Error::Identity);
    }
    let from = Session::open(source).await?;
    from.read_only().await?;
    let into = Session::open(target).await?;
    let like = format!("{prefix}%");
    let limit = i64::try_from(HISTORY_PAGE).map_err(|_| Error::State)?;
    let (mut after, mut copied) = (0i64, 0u64);
    loop {
        let rows = from
            .db
            .client()
            .query(HISTORY_READ, &[&like, &after, &limit])
            .await
            .map_err(|_| Error::Source)?;
        let Some(last) = rows.last() else {
            break;
        };
        after = last.try_get(0).map_err(|_| Error::Source)?;
        let page: Vec<String> = rows
            .iter()
            .map(|row| row.try_get(1).map_err(|_| Error::Source))
            .collect::<Result<_, _>>()?;
        let client = into.db.client();
        client
            .execute(HISTORY_STREAMS, &[&page])
            .await
            .map_err(|_| Error::Database)?;
        let written = client
            .execute(HISTORY_WRITE, &[&page])
            .await
            .map_err(|_| Error::Database)?;
        if usize::try_from(written) != Ok(page.len()) {
            return Err(Error::State);
        }
        copied += written;
        if page.len() < HISTORY_PAGE {
            break;
        }
    }
    into.db
        .client()
        .query_one(HISTORY_POSITION, &[])
        .await
        .map_err(|_| Error::Database)?;
    Ok(copied)
}

/// The stored facts of the streams with `prefix` in `source` now. More than
/// were copied means a rebuild may have read a fact whose stream the copy did
/// not hold up to it.
/// Offline census only, as [`copy_reference_rows`].
pub async fn count_stream_history(source: Endpoint<'_>, prefix: &str) -> Result<u64, Error> {
    if !sources_read_only() {
        return Err(Error::Session);
    }
    if !stream_prefix(prefix) {
        return Err(Error::Identity);
    }
    let session = Session::open(source).await?;
    session.read_only().await?;
    let count: i64 = session
        .db
        .client()
        .query_one(HISTORY_COUNT, &[&format!("{prefix}%")])
        .await
        .and_then(|row| row.try_get(0))
        .map_err(|_| Error::Source)?;
    u64::try_from(count).map_err(|_| Error::Source)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_plain_table_name_is_formatted() {
        for table in ["catalog_product_content_types", "t", "a1_b"] {
            assert!(plain(table), "{table}");
        }
        let long = "a".repeat(64);
        for table in [
            "",
            "1a",
            "_a",
            "Types",
            "a-b",
            "a.b",
            "a b",
            "a;drop",
            long.as_str(),
        ] {
            assert!(!plain(table), "{table}");
        }
        assert_eq!(
            write_sql("t"),
            "INSERT INTO t SELECT * FROM jsonb_populate_recordset(NULL::t, $1) ON CONFLICT DO NOTHING"
        );
        assert!(read_sql("t").ends_with("FROM (SELECT * FROM t LIMIT 10001) t"));
    }

    #[test]
    fn only_a_stream_prefix_without_wildcards_is_matched() {
        for prefix in ["catalog.item-", "catalog.reference-record-"] {
            assert!(stream_prefix(prefix), "{prefix}");
        }
        for prefix in [
            "",
            "catalog",
            "catalog.",
            "catalog.item",
            "catalog.-",
            ".item-",
            "catalog.it%-",
            "catalog.it_m-",
            "catalog.it\\m-",
            "catalog.a.b-",
            "Catalog.item-",
        ] {
            assert!(!stream_prefix(prefix), "{prefix}");
        }
    }

    #[test]
    fn a_copy_never_writes_what_it_reads() {
        let at = |url, role| Endpoint {
            url,
            database: "x",
            role,
            schema: "public",
            database_comment: None,
        };
        assert!(apart(&at("a", "source"), &at("b", "target")));
        assert!(!apart(&at("a", "source"), &at("b", "source")));
        assert!(!apart(&at("a", "source"), &at("a", "target")));
    }

    #[tokio::test]
    async fn refuses_unless_every_source_session_is_read_only() {
        let endpoint = Endpoint {
            url: "postgresql://x@127.0.0.1:1/x",
            database: "x",
            role: "x",
            schema: "public",
            database_comment: None,
        };
        // No census set the process read-only, so nothing is opened.
        assert_eq!(
            copy_reference_rows(endpoint, endpoint, "t").await,
            Err(Error::Session)
        );
        assert_eq!(
            copy_stream_history(endpoint, endpoint, "a.b-").await,
            Err(Error::Session)
        );
        assert_eq!(
            count_stream_history(endpoint, "a.b-").await,
            Err(Error::Session)
        );
    }
}

//! Census only: rows a seed or the API writes outside any event stream, which
//! a group's rows reference by foreign key, copied from a deployed context into
//! the disposable target before that group is rebuilt there. A deployed target
//! already holds them, so a group that references them (Catalog's resolved
//! product contents reference its content types and inclusion policies) would
//! otherwise fail every write in a census and quarantine the stream, where the
//! deployed runner applies it.
use super::{Endpoint, Error, Session, sources_read_only};
use tokio_postgres::types::Json;

/// The most rows one reference table may carry into a census.
pub const REFERENCE_ROW_LIMIT: i64 = 10_000;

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
    if !plain(table) {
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
    }
}

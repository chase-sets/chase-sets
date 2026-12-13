//! Discovery-owned recent Saved List read. The caller supplies an account ID
//! from an authorized actor and honors the host's exact projection dependency.

use serde::Serialize;
use time::OffsetDateTime;

const RECENT_LISTS: &str = include_str!("recent.sql");
const PICKER_LIMIT: i32 = 8;
const PG_EPOCH_UNIX_MS: i128 = 946_684_800_000;
const JS_DATE_LIMIT_MS: i128 = 8_640_000_000_000_000;

#[derive(Debug)]
pub struct RecentListsQuery<'a> {
    owner_account_id: &'a str,
}

impl<'a> RecentListsQuery<'a> {
    pub fn for_actor_account(owner_account_id: &'a str) -> Self {
        Self { owner_account_id }
    }

    pub fn statement(&self) -> &'static str {
        RECENT_LISTS.trim_end_matches('\n')
    }

    pub fn parameters(&self) -> (&'a str, i32) {
        (self.owner_account_id, PICKER_LIMIT)
    }
}

#[derive(Debug)]
pub struct RecentListRow {
    pub list_id: String,
    pub title: String,
    pub line_count: i32,
    pub tracked_unit_count: i32,
    pub list_version: i32,
    /// PostgreSQL binary timestamptz: microseconds since 2000-01-01 UTC.
    pub changed_at_pg_micros: i64,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentSavedList {
    pub list_id: String,
    pub title: String,
    pub line_count: i32,
    pub tracked_unit_count: i32,
    pub version: i32,
    pub changed_at: String,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct RecentSavedLists {
    pub items: Vec<RecentSavedList>,
    pub total: usize,
    pub count: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidChangedAt;

impl std::fmt::Display for InvalidChangedAt {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Saved List changed_at is not a representable UTC timestamp")
    }
}

impl std::error::Error for InvalidChangedAt {}

pub fn decode_recent_lists(rows: Vec<RecentListRow>) -> Result<RecentSavedLists, InvalidChangedAt> {
    let count = rows.len();
    let items = rows
        .into_iter()
        .map(|row| {
            Ok(RecentSavedList {
                list_id: row.list_id,
                title: row.title,
                line_count: row.line_count,
                tracked_unit_count: row.tracked_unit_count,
                version: row.list_version,
                changed_at: changed_at_iso(row.changed_at_pg_micros)?,
            })
        })
        .collect::<Result<_, _>>()?;
    Ok(RecentSavedLists {
        items,
        total: count,
        count,
    })
}

fn changed_at_iso(pg_micros: i64) -> Result<String, InvalidChangedAt> {
    // The incumbent PostgreSQL text parser reads only the first three fractional digits.
    let unix_ms = i128::from(pg_micros).div_euclid(1_000) + PG_EPOCH_UNIX_MS;
    if !(-JS_DATE_LIMIT_MS..=JS_DATE_LIMIT_MS).contains(&unix_ms) {
        return Err(InvalidChangedAt);
    }
    let date = OffsetDateTime::from_unix_timestamp_nanos(unix_ms * 1_000_000)
        .map_err(|_| InvalidChangedAt)?;
    let (month, day) = match (date.year(), date.month() as u8, date.day()) {
        // postgres-date parses year zero as 1900 before restoring the year.
        (0, 2, 29) => (3, 1),
        (_, month, day) => (month, day),
    };
    let year = match date.year() {
        year @ 0..=9999 => format!("{year:04}"),
        year if year < 0 => format!("-{:06}", year.unsigned_abs()),
        year => format!("+{year:06}"),
    };
    Ok(format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        date.hour(),
        date.minute(),
        date.second(),
        date.millisecond()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(list_id: &str, changed_at_pg_micros: i64, count: i32) -> RecentListRow {
        RecentListRow {
            list_id: list_id.into(),
            title: format!("List {list_id}"),
            line_count: count,
            tracked_unit_count: count * 2,
            list_version: 10,
            changed_at_pg_micros,
        }
    }

    #[test]
    fn reads_only_the_bound_owner_and_preserves_sql_order_and_default_limit() {
        let account_id = "acc_'quoted";
        let query = RecentListsQuery::for_actor_account(account_id);
        assert_eq!(query.parameters(), (account_id, 8));
        assert!(!query.statement().contains(account_id));
        let incumbent = include_str!("../../queries.ts");
        let sql = incumbent.split('`').nth(1).unwrap();
        assert_eq!(query.statement(), sql);
    }

    #[test]
    fn preserves_the_order_and_exact_wire_fields_including_empty_counts() {
        let body =
            decode_recent_lists(vec![row("lst_2", 234_567, 0), row("lst_1", 234_567, 3)]).unwrap();
        assert_eq!(
            serde_json::to_value(body).unwrap(),
            json!({
                "items": [
                    {"listId":"lst_2", "title":"List lst_2", "lineCount":0, "trackedUnitCount":0,
                     "version":10, "changedAt":"2000-01-01T00:00:00.234Z"},
                    {"listId":"lst_1", "title":"List lst_1", "lineCount":3, "trackedUnitCount":6,
                     "version":10, "changedAt":"2000-01-01T00:00:00.234Z"}
                ],
                "count": 2, "total": 2
            })
        );
        assert_eq!(
            serde_json::to_value(decode_recent_lists(vec![]).unwrap()).unwrap(),
            json!({"items": [], "total": 0, "count": 0})
        );
    }

    #[test]
    fn maps_timestamp_fraction_and_signed_iso_year_like_the_incumbent() {
        for (pg_micros, expected) in [
            (-1, "1999-12-31T23:59:59.999Z"),
            (-946_684_800_000_001, "1969-12-31T23:59:59.999Z"),
            (-63_113_904_000_000_000, "0000-01-01T00:00:00.000Z"),
            (-63_108_806_400_000_000, "0000-03-01T00:00:00.000Z"),
            (-63_145_440_000_000_000, "-000001-01-01T00:00:00.000Z"),
            (252_455_616_000_000_000, "+010000-01-01T00:00:00.000Z"),
            (8_639_053_315_200_000_999, "+275760-09-13T00:00:00.000Z"),
        ] {
            assert_eq!(changed_at_iso(pg_micros).unwrap(), expected);
        }
    }

    #[test]
    fn refuses_nonfinite_or_unrepresentable_timestamps_without_partial_success() {
        for value in [i64::MIN, i64::MAX, 8_639_053_315_200_001_000] {
            assert_eq!(
                decode_recent_lists(vec![row("lst_good", 0, 1), row("lst_bad", value, 0)]),
                Err(InvalidChangedAt)
            );
        }
    }
}

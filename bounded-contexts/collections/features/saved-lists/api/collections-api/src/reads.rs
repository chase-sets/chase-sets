//! An account's own lists as the projections hold them: the last ones it changed, a page of them, and
//! one with its lines. `picker-queries.ts`, `queries.ts` and `query-route.ts`.

use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{Answer, Failed, Query, coerce};
use chase_sets_event_store::{DbError, Row, Session, Type, column};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const RECENT: &str = concat!(
    "SELECT list_id, title, line_count, tracked_unit_count, list_version, ",
    iso!("changed_at"),
    " FROM collections_saved_list_picker WHERE owner_account_id = $1 AND lifecycle = 'active' ORDER BY changed_at DESC, list_id DESC LIMIT 8"
);

/// What both reads take of a list.
macro_rules! summary {
    () => {
        concat!(
            "summary.list_id, summary.owner_account_id, summary.title, summary.description, summary.visibility, summary.lifecycle, summary.cover_line_id, summary.line_count, summary.tracked_unit_count, ",
            iso!("summary.created_at"),
            ", ",
            iso!("summary.changed_at"),
            ", ",
            iso!("summary.archived_at"),
            ", summary.last_stream_version"
        )
    };
}

/// A line's Product and what the Catalog calls it, from column 13 on.
macro_rules! product {
    ($line:literal) => {
        concat!(
            $line,
            ".line_id, ",
            $line,
            ".catalog_item_id, ",
            $line,
            ".product_id, ",
            $line,
            ".selected_options, catalog.catalog_item_id, catalog.language_code, catalog.title, catalog.subtitle, catalog.status, ",
            iso!("catalog.updated_at"),
            ", COALESCE(option_display.options, '[]'::jsonb)"
        )
    };
}

macro_rules! product_joins {
    ($line:literal) => {
        concat!(
            " LEFT JOIN collections_catalog_items AS catalog ON catalog.catalog_item_id = ",
            $line,
            ".catalog_item_id LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('dimensionId', selected.value->>'dimensionId', 'dimensionName', dimension.name, 'optionId', selected.value->>'optionId', 'optionLabel', catalog_option.label) ORDER BY selected.ordinality) AS options FROM jsonb_array_elements(COALESCE(",
            $line,
            ".selected_options, '[]'::jsonb)) WITH ORDINALITY AS selected(value, ordinality) LEFT JOIN collections_catalog_dimensions AS dimension ON dimension.dimension_id = selected.value->>'dimensionId' LEFT JOIN collections_catalog_dimension_options AS catalog_option ON catalog_option.option_id = selected.value->>'optionId') AS option_display ON true"
        )
    };
}

/// The snapshot keeps lists made since the first page out of the later ones.
const PAGE: &str = concat!(
    "WITH snapshot AS (SELECT COALESCE($2, MAX(created_global_position), 0) AS position FROM collections_saved_list_summaries WHERE owner_account_id = $1) SELECT ",
    summary!(),
    ", ",
    product!("cover"),
    ", snapshot.position, COUNT(*) OVER () FROM collections_saved_list_summaries AS summary CROSS JOIN snapshot LEFT JOIN collections_saved_list_lines AS cover ON cover.list_id = summary.list_id AND cover.line_id = summary.cover_line_id",
    product_joins!("cover"),
    " WHERE summary.owner_account_id = $1 AND summary.created_global_position <= snapshot.position AND ($3 = 'all' OR summary.lifecycle = $3) AND (cardinality($4) = 0 OR summary.visibility = ANY($4)) \
    AND ($5 = '' OR to_tsvector('simple', summary.title || ' ' || COALESCE(summary.description, '')) @@ plainto_tsquery('simple', $5) \
        OR EXISTS (SELECT 1 FROM collections_saved_list_lines AS search_line LEFT JOIN collections_catalog_items AS search_item ON search_item.catalog_item_id = search_line.catalog_item_id \
            WHERE search_line.list_id = summary.list_id AND (search_line.product_id ILIKE $6 ESCAPE '\\' OR search_line.catalog_item_id ILIKE $6 ESCAPE '\\' \
                OR to_tsvector('simple', COALESCE(search_item.title, '') || ' ' || COALESCE(search_item.subtitle, '')) @@ plainto_tsquery('simple', $5) \
                OR EXISTS (SELECT 1 FROM jsonb_array_elements(search_line.selected_options) AS selected(value) LEFT JOIN collections_catalog_dimension_options AS catalog_option ON catalog_option.option_id = selected.value->>'optionId' \
                    WHERE selected.value->>'optionId' ILIKE $6 ESCAPE '\\' OR to_tsvector('simple', COALESCE(catalog_option.label, '') || ' ' || COALESCE(catalog_option.code, '')) @@ plainto_tsquery('simple', $5))))) \
    AND ($7 IS NULL OR (summary.created_at, summary.list_id) < ($7::timestamptz, $8)) \
    ORDER BY summary.created_at DESC, summary.list_id DESC LIMIT $9"
);

/// One more line than a page has, and the cover, whichever page it is on.
const DETAIL: &str = concat!(
    "SELECT ",
    summary!(),
    ", ",
    product!("line"),
    ", line.tracked_quantity, line.private_notes, line.private_tags, line.position, ",
    iso!("line.added_at"),
    ", ",
    iso!("line.changed_at"),
    ", line.is_cover FROM collections_saved_list_summaries AS summary LEFT JOIN LATERAL ((SELECT page_line.*, false AS is_cover FROM collections_saved_list_lines AS page_line WHERE page_line.list_id = summary.list_id AND page_line.position > $3 ORDER BY page_line.position LIMIT $4) \
    UNION ALL SELECT cover_line.*, true AS is_cover FROM collections_saved_list_lines AS cover_line WHERE cover_line.list_id = summary.list_id AND cover_line.line_id = summary.cover_line_id) AS line ON true",
    product_joins!("line"),
    " WHERE summary.list_id = $1 AND summary.owner_account_id = $2 ORDER BY line.is_cover ASC, line.position ASC"
);

const ELSEWHERE: &str =
    "SELECT 1 FROM collections_saved_list_lines WHERE line_id = $1 AND list_id <> $2 LIMIT 1";

/// `isSavedListLineInAnotherList`
pub async fn is_line_elsewhere(db: &mut Session, line: &str, list: &str) -> Result<bool, DbError> {
    let rows = db
        .query(ELSEWHERE, &[(&line, Type::TEXT), (&list, Type::TEXT)])
        .await?;
    Ok(!rows.is_empty())
}

/// `listRecentSavedLists`
pub async fn recent(db: &mut Session, account: &str) -> Result<Vec<Value>, DbError> {
    let rows = db.query(RECENT, &[(&account, Type::TEXT)]).await?;
    let list = |row: &Row| {
        Ok(json!({
            "listId": column::<&str>(row, 0)?,
            "title": column::<&str>(row, 1)?,
            "lineCount": column::<i32>(row, 2)?,
            "trackedUnitCount": column::<i32>(row, 3)?,
            "version": column::<i32>(row, 4)?,
            "changedAt": column::<&str>(row, 5)?,
        }))
    };
    rows.iter().map(list).collect()
}

/// Which lists a page is of. `parseSummaryQuery` and `normalizeSummaryQuery`.
#[derive(Debug, Eq, PartialEq)]
struct Filter {
    search: String,
    lifecycle: &'static str,
    visibilities: Vec<&'static str>,
}

impl Filter {
    /// None for a value no list has.
    fn given(query: &Query) -> Option<Self> {
        let known = |all: &[&'static str], name: &str| all.iter().copied().find(|one| *one == name);
        let mut visibilities = query
            .decoded("visibility")
            .unwrap_or_default()
            .split(',')
            .map(js::trim)
            .filter(|name| !name.is_empty())
            .map(|name| known(&["private", "public", "unlisted"], name))
            .collect::<Option<Vec<_>>>()?;
        visibilities.sort_unstable();
        visibilities.dedup();
        let lifecycle = js::trim(query.decoded("lifecycle").unwrap_or_default());
        let search = js::trim(query.decoded("search").unwrap_or_default());
        Some(Self {
            search: Some(search.to_owned()).filter(|search| !search.contains('\0'))?,
            lifecycle: if lifecycle.is_empty() {
                "active"
            } else {
                known(&["active", "archived", "all"], lifecycle)?
            },
            visibilities,
        })
    }

    /// Ties a cursor to the filter its page was read with.
    fn hash(&self) -> String {
        let told = json!({
            "search": self.search.to_lowercase(),
            "lifecycle": self.lifecycle,
            "visibilities": self.visibilities,
        });
        let mut hash = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(js::stringify(&told)));
        hash.truncate(16);
        hash
    }

    /// The text `escapeLikePattern` finds anywhere in a value.
    fn pattern(&self) -> String {
        let mut pattern = String::from("%");
        for c in self.search.chars() {
            if matches!(c, '\\' | '%' | '_') {
                pattern.push('\\');
            }
            pattern.push(c);
        }
        pattern.push('%');
        pattern
    }
}

/// How many a page has: `otherwise` if nobody says. None for what is not a whole number of at least 1.
fn size(query: &Query, otherwise: usize) -> Option<usize> {
    let Some(limit) = query.decoded("limit") else {
        return Some(otherwise);
    };
    let limit = coerce::number_of(limit);
    (limit.fract() == 0.0 && limit >= 1.0).then(|| limit.min(100.0) as usize)
}

/// Whether a text is a time as `toISOString` writes it.
pub fn is_time(text: &str) -> bool {
    matches!(time::parse(text), Parsed::Ms(ms) if time::iso(ms).as_deref() == Some(text))
}

/// `/^\d{1,19}$/`, and no more than PostgreSQL counts to.
fn position(text: &str) -> Option<i64> {
    let is_plain = text.len() <= 19 && text.bytes().all(|byte| byte.is_ascii_digit());
    is_plain.then(|| text.parse().ok())?
}

/// Where a page ended. Either host reads the other's.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Cursor {
    created_at: String,
    list: String,
    position: i64,
    total: i64,
    filter: String,
}

impl Cursor {
    fn text(&self) -> String {
        let told = json!({
            "v": 1,
            "createdAt": self.created_at,
            "listId": self.list,
            "snapshotPosition": self.position.to_string(),
            "total": self.total,
            "filterHash": self.filter,
        });
        BASE64_URL_SAFE_NO_PAD.encode(js::stringify(&told))
    }

    /// `decodeCursor`, for no more than what `text` writes.
    fn read(text: &str) -> Option<Self> {
        let told: Value =
            serde_json::from_slice(&BASE64_URL_SAFE_NO_PAD.decode(text).ok()?).ok()?;
        let text = |key: &str| Some(told.get(key)?.as_str()?.to_owned());
        let cursor = Self {
            created_at: text("createdAt")?,
            list: text("listId").filter(|list| !list.is_empty() && !list.contains('\0'))?,
            position: position(&text("snapshotPosition")?)?,
            total: told.get("total")?.as_i64()?,
            filter: text("filterHash")?,
        };
        // PostgreSQL has no year 0, and writes one before 1000 otherwise.
        let is_dated = cursor
            .created_at
            .starts_with(|first| matches!(first, '1'..='9'));
        let is_whole = is_dated && is_time(&cursor.created_at) && cursor.total >= 0;
        (is_whole && told["v"].as_i64() == Some(1)).then_some(cursor)
    }
}

/// Where a page of a list's lines ended, and the version the list had. Either host reads the other's.
#[derive(Clone, Debug, Eq, PartialEq)]
struct LineCursor {
    list: String,
    version: i32,
    position: i32,
}

impl LineCursor {
    fn text(&self) -> String {
        let told = json!({
            "v": 1,
            "listId": self.list,
            "version": self.version,
            "position": self.position,
        });
        BASE64_URL_SAFE_NO_PAD.encode(js::stringify(&told))
    }

    /// `decodeLineCursor`, for no more than what `text` writes.
    fn read(text: &str) -> Option<Self> {
        let told: Value =
            serde_json::from_slice(&BASE64_URL_SAFE_NO_PAD.decode(text).ok()?).ok()?;
        let count = |key: &str, least| {
            let count = i32::try_from(told.get(key)?.as_i64()?).ok()?;
            (count >= least).then_some(count)
        };
        let cursor = Self {
            list: told.get("listId")?.as_str()?.to_owned(),
            version: count("version", 1)?,
            position: count("position", 0)?,
        };
        (told["v"].as_i64() == Some(1)).then_some(cursor)
    }
}

/// `GET /saved-lists`: the account's lists, newest first.
pub async fn page(db: &mut Session, account: &str, query: &Query) -> Result<Answer, Failed> {
    let refused = |code| Answer::refused(StatusCode::BAD_REQUEST, code, None);
    let Some((filter, size)) = Filter::given(query).zip(size(query, 25)) else {
        return Ok(refused("invalid_query"));
    };
    let hash = filter.hash();
    let cursor = match query.decoded("cursor").filter(|text| !text.is_empty()) {
        None => None,
        Some(text) => match Cursor::read(text).filter(|cursor| cursor.filter == hash) {
            None => return Ok(refused("invalid_cursor")),
            cursor => cursor,
        },
    };
    let rows = db
        .query(
            PAGE,
            &[
                (&account, Type::TEXT),
                (&cursor.as_ref().map(|cursor| cursor.position), Type::INT8),
                (&filter.lifecycle, Type::TEXT),
                (&filter.visibilities, Type::TEXT_ARRAY),
                (&filter.search, Type::TEXT),
                (&filter.pattern(), Type::TEXT),
                (
                    &cursor.as_ref().map(|cursor| &cursor.created_at),
                    Type::TEXT,
                ),
                (&cursor.as_ref().map(|cursor| &cursor.list), Type::TEXT),
                (&(size as i64 + 1), Type::INT8),
            ],
        )
        .await?;
    let shown = &rows[..rows.len().min(size)];
    let total = match (&cursor, rows.first()) {
        (Some(cursor), _) => cursor.total,
        (None, Some(row)) => column(row, 25)?,
        (None, None) => 0,
    };
    let next = match shown.last() {
        Some(last) if rows.len() > size => Some(
            Cursor {
                created_at: column(last, 9)?,
                list: column(last, 0)?,
                position: column(last, 24)?,
                total,
                filter: hash,
            }
            .text(),
        ),
        _ => None,
    };
    let items = shown
        .iter()
        .map(|row| summary(row, product(row)?))
        .collect::<Result<Vec<_>, DbError>>()?;
    Ok(Answer::ok(json!({
        "contractVersion": 1,
        "kind": "saved-lists",
        "savedLists": { "items": items, "total": total, "nextCursor": next },
    })))
}

/// `GET /saved-lists/:listId`: the list with a page of its lines, in their order.
pub async fn detail(
    db: &mut Session,
    list: &str,
    account: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let refused = |code| Ok(Answer::refused(StatusCode::BAD_REQUEST, code, None));
    let Some(size) = size(query, 100) else {
        return refused("invalid_query");
    };
    let cursor = match query.decoded("cursor").filter(|text| !text.is_empty()) {
        None => None,
        Some(text) => match LineCursor::read(text).filter(|cursor| cursor.list == list) {
            None => return refused("invalid_cursor"),
            cursor => cursor,
        },
    };
    let after = cursor.as_ref().map_or(-1, |cursor| cursor.position);
    let binds = [
        (&list as _, Type::TEXT),
        (&account as _, Type::TEXT),
        (&after as _, Type::INT4),
        (&(size as i64 + 1) as _, Type::INT8),
    ];
    let rows = db.query(DETAIL, &binds).await?;
    let Some(first) = rows.first() else {
        return Ok(Answer::refused(StatusCode::NOT_FOUND, "not_found", None));
    };
    let version = column(first, 12)?;
    // The rest of a list that has changed could repeat a line or leave one out.
    if cursor.is_some_and(|cursor| cursor.version != version) {
        return Ok(Answer::refused(StatusCode::CONFLICT, "list_changed", None));
    }
    let mut lines = Vec::with_capacity(size);
    let mut following = 0;
    let mut last = None;
    let mut cover = Value::Null;
    for row in &rows {
        if column::<Option<bool>>(row, 30)? == Some(true) {
            cover = product(row)?;
            continue;
        }
        following += 1;
        let mut line = product(row)?;
        if line.is_null() || following > size {
            continue;
        }
        let position: i32 = column(row, 27)?;
        line["trackedQuantity"] = json!(column::<i32>(row, 24)?);
        line["privateNotes"] = json!(column::<Option<&str>>(row, 25)?);
        line["privateTags"] = texts(column(row, 26)?);
        line["position"] = json!(position);
        line["addedAt"] = json!(column::<&str>(row, 28)?);
        line["changedAt"] = json!(column::<&str>(row, 29)?);
        lines.push(line);
        last = Some(position);
    }
    let next = last.filter(|_| following > size).map(|position| {
        let list = list.to_owned();
        LineCursor {
            list,
            version,
            position,
        }
        .text()
    });
    let mut list = summary(first, cover)?;
    list["lines"] = lines.into();
    list["nextCursor"] = next.into();
    Ok(Answer::ok(
        json!({ "contractVersion": 1, "savedList": list }),
    ))
}
/// `toSummaryBase`
fn summary(row: &Row, cover: Value) -> Result<Value, DbError> {
    Ok(json!({
        "contractVersion": 1,
        "listId": column::<&str>(row, 0)?,
        "ownerAccountId": column::<&str>(row, 1)?,
        "title": column::<&str>(row, 2)?,
        "description": column::<Option<&str>>(row, 3)?,
        "visibility": column::<&str>(row, 4)?,
        "lifecycle": column::<&str>(row, 5)?,
        "cover": cover,
        "lineCount": column::<i32>(row, 7)?,
        "trackedUnitCount": column::<i64>(row, 8)?,
        "createdAt": column::<&str>(row, 9)?,
        "changedAt": column::<&str>(row, 10)?,
        "archivedAt": column::<Option<&str>>(row, 11)?,
        "version": column::<i32>(row, 12)?,
    }))
}

/// `SavedListReadCover`, which also begins a line. Null for a row without a line.
fn product(row: &Row) -> Result<Value, DbError> {
    let told = |at| -> Result<Option<&str>, DbError> {
        Ok(column::<Option<&str>>(row, at)?.filter(|text| !text.is_empty()))
    };
    let (Some(line), Some(item), Some(id)) = (told(13)?, told(14)?, told(15)?) else {
        return Ok(Value::Null);
    };
    let present = told(17)?;
    let status: Option<&str> = column(row, 21)?;
    let availability = match status {
        _ if present.is_none() => "missing",
        Some(status @ ("missing" | "retired" | "active")) => status,
        _ => "unavailable",
    };
    Ok(json!({
        "lineId": line,
        "product": {
            "catalogItemId": item,
            "productId": id,
            "selectedOptions": options(&column(row, 16)?, false),
        },
        "catalog": {
            "availability": availability,
            "languageCode": column::<Option<&str>>(row, 18)?,
            "title": column::<Option<&str>>(row, 19)?,
            "subtitle": column::<Option<&str>>(row, 20)?,
            "selectedOptions": options(&column(row, 23)?, true),
            "updatedAt": column::<Option<&str>>(row, 22)?,
        },
    }))
}

/// `selectedOptionArray`, or `catalogOptionArray` with the names to show. An entry without both ids is left
/// out.
fn options(stored: &Value, is_named: bool) -> Value {
    let option = |entry: &Value| {
        let text = |key: &str| entry.get(key).and_then(Value::as_str);
        let (dimension, option) = (text("dimensionId")?, text("optionId")?);
        Some(if is_named {
            json!({
                "dimensionId": dimension,
                "dimensionName": text("dimensionName"),
                "optionId": option,
                "optionLabel": text("optionLabel"),
            })
        } else {
            json!({ "dimensionId": dimension, "optionId": option })
        })
    };
    let entries = stored.as_array().into_iter().flatten();
    entries.filter_map(option).collect()
}

/// `stringArray`
fn texts(stored: Value) -> Value {
    match stored {
        Value::Array(entries) => entries.into_iter().filter(Value::is_string).collect(),
        _ => json!([]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn filter(query: &str) -> Option<Filter> {
        Filter::given(&Query::parse(Some(query)))
    }

    #[test]
    fn a_page_is_of_the_lists_its_query_names() {
        assert_eq!(
            filter(""),
            Some(Filter {
                search: String::new(),
                lifecycle: "active",
                visibilities: Vec::new(),
            })
        );
        let given = filter("visibility=unlisted,+private,,private&lifecycle=+all&search=+Foil+");
        assert_eq!(
            given,
            Some(Filter {
                search: "Foil".into(),
                lifecycle: "all",
                visibilities: vec!["private", "unlisted"],
            })
        );
        for refused in ["visibility=secret", "lifecycle=deleted", "search=a%00"] {
            assert_eq!(filter(refused), None, "{refused}");
        }
        let size = |query: &str| size(&Query::parse(Some(query)), 25);
        for (query, lists) in [
            ("", 25),
            ("limit=1", 1),
            ("limit=+2e1", 20),
            ("limit=900", 100),
        ] {
            assert_eq!(size(query), Some(lists), "{query}");
        }
        for refused in ["limit=", "limit=0", "limit=-1", "limit=1.5", "limit=x"] {
            assert_eq!(size(refused), None, "{refused}");
        }
    }

    #[test]
    fn a_search_finds_its_own_text_only() {
        assert_eq!(
            filter("search=50%25_a%5C").unwrap().pattern(),
            r"%50\%\_a\\%"
        );
    }

    /// Both texts are what `normalizeSummaryQuery` and `encodeCursor` make of the same values.
    #[test]
    fn a_cursor_is_the_typescript_ones_and_only_that() {
        let filter = filter("search=Caf%C3%A9&visibility=public,private").unwrap();
        assert_eq!(filter.hash(), "6AF3wT7dL9LGH5Jn");
        let cursor = Cursor {
            created_at: "2026-12-24T10:00:00.000Z".into(),
            list: "svl_1".into(),
            position: 41,
            total: 7,
            filter: filter.hash(),
        };
        let text = cursor.text();
        assert_eq!(
            text,
            "eyJ2IjoxLCJjcmVhdGVkQXQiOiIyMDI2LTEyLTI0VDEwOjAwOjAwLjAwMFoiLCJsaXN0SWQiOiJzdmxfMSIsInNuYXBzaG90UG9zaXRpb24iOiI0MSIsInRvdGFsIjo3LCJmaWx0ZXJIYXNoIjoiNkFGM3dUN2RMOUxHSDVKbiJ9"
        );
        assert_eq!(Cursor::read(&text), Some(cursor));
        let told = BASE64_URL_SAFE_NO_PAD.decode(&text).unwrap();
        let changed = |key: &str, value: Value| {
            let mut told: Value = serde_json::from_slice(&told).unwrap();
            told[key] = value;
            Cursor::read(&BASE64_URL_SAFE_NO_PAD.encode(told.to_string()))
        };
        assert!(changed("total", json!(8)).is_some());
        for (key, value) in [
            ("createdAt", "1000-01-01T00:00:00.000Z"),
            ("createdAt", "9999-12-31T23:59:59.999Z"),
            ("snapshotPosition", "0"),
            ("snapshotPosition", "0000000000000000041"),
            ("snapshotPosition", "9223372036854775807"),
        ] {
            assert!(changed(key, json!(value)).is_some(), "{key} {value}");
        }
        for (key, value) in [
            ("v", json!(2)),
            ("v", json!("1")),
            ("createdAt", json!("2026-12-24")),
            ("createdAt", json!("yesterday")),
            ("createdAt", json!("0000-01-01T00:00:00.000Z")),
            ("createdAt", json!("0999-12-31T23:59:59.999Z")),
            ("createdAt", json!("+010000-01-01T00:00:00.000Z")),
            ("createdAt", json!("-000001-01-01T00:00:00.000Z")),
            ("listId", json!(7)),
            ("listId", json!("")),
            ("listId", json!("svl_\u{0}")),
            ("snapshotPosition", json!(41)),
            ("snapshotPosition", json!("")),
            ("snapshotPosition", json!("-1")),
            ("snapshotPosition", json!("+41")),
            ("snapshotPosition", json!("4 1")),
            ("snapshotPosition", json!("00000000000000000041")),
            ("snapshotPosition", json!("9223372036854775808")),
            ("snapshotPosition", json!("99999999999999999999")),
            ("total", json!(-1)),
            ("total", json!(1.5)),
            ("filterHash", json!(null)),
        ] {
            assert_eq!(changed(key, value.clone()), None, "{key} {value}");
        }
        for refused in ["", "e30", "bnVsbA", "!", &format!("{text}==")] {
            assert_eq!(Cursor::read(refused), None, "{refused}");
        }
    }

    /// The text is what `encodeCursor` makes of the same values.
    #[test]
    fn a_cursor_of_lines_is_the_typescript_one_and_only_that() {
        let cursor = LineCursor {
            list: "svl_1".into(),
            version: 7,
            position: 99,
        };
        let text = cursor.text();
        assert_eq!(
            text,
            "eyJ2IjoxLCJsaXN0SWQiOiJzdmxfMSIsInZlcnNpb24iOjcsInBvc2l0aW9uIjo5OX0"
        );
        assert_eq!(LineCursor::read(&text), Some(cursor));
        let told = BASE64_URL_SAFE_NO_PAD.decode(&text).unwrap();
        let changed = |key: &str, value: Value| {
            let mut told: Value = serde_json::from_slice(&told).unwrap();
            told[key] = value;
            LineCursor::read(&BASE64_URL_SAFE_NO_PAD.encode(told.to_string()))
        };
        for (key, value) in [("version", 1), ("position", 0), ("position", i32::MAX)] {
            assert!(changed(key, json!(value)).is_some(), "{key} {value}");
        }
        for (key, value) in [
            ("v", json!(2)),
            ("v", json!("1")),
            ("listId", json!(7)),
            ("listId", json!(null)),
            ("version", json!(0)),
            ("version", json!(1.5)),
            ("version", json!("7")),
            ("version", json!(2_147_483_648_i64)),
            ("position", json!(-1)),
            ("position", json!(null)),
            ("position", json!(2_147_483_648_i64)),
        ] {
            assert_eq!(changed(key, value.clone()), None, "{key} {value}");
        }
        for refused in ["", "e30", "bnVsbA", "W10", "!", &format!("{text}=")] {
            assert_eq!(LineCursor::read(refused), None, "{refused}");
        }
    }

    #[test]
    fn only_whole_options_and_texts_are_shown() {
        let stored = json!([
            { "dimensionId": "a", "optionId": "1", "dimensionName": "A", "optionLabel": null },
            { "dimensionId": "b" },
            7,
        ]);
        assert_eq!(
            options(&stored, false),
            json!([{ "dimensionId": "a", "optionId": "1" }])
        );
        assert_eq!(
            options(&stored, true),
            json!([{
                "dimensionId": "a",
                "dimensionName": "A",
                "optionId": "1",
                "optionLabel": null,
            }])
        );
        assert_eq!(options(&json!({}), false), json!([]));
        assert_eq!(texts(json!(["a", 1, "b"])), json!(["a", "b"]));
        assert_eq!(texts(json!(null)), json!([]));
    }
}

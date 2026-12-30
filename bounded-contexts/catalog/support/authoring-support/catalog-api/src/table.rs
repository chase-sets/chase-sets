//! The lists operators look through, and the rows behind them. `buildFilteredQuery`,
//! `executeListQuery` and `catalogIsoUtcListSql`.

use chase_sets_api_mounts::{
    Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};

pub type Row = Map<String, Value>;

/// Adds to a filter by what a caller asks, told by name.
type More = fn(&mut Filter, &dyn Fn(&str) -> Option<String>);

/// One kind of record, as its read model keeps it.
#[derive(Debug)]
pub struct Table {
    pub name: &'static str,
    /// Where one record is looked up, when that is another table.
    pub detail: Option<&'static str>,
    pub id: &'static str,
    /// What a caller is told these are.
    pub plural: &'static str,
    /// What takes one out of draft, and what it then is.
    pub begin: (&'static str, &'static str),
    /// Whether one that was never published can be archived. Archived ones stay out of its list until
    /// a caller asks for them.
    pub drafts_end: bool,
    pub order: &'static str,
    /// Columns a search looks in. A table that has none looks by its `more`.
    pub searched: &'static [&'static str],
    /// Columns a list can be held to one value of, and what a caller names them.
    pub equal: &'static [(&'static str, &'static str)],
    /// The same for columns that are true or false.
    pub flags: &'static [&'static str],
    /// What else a list can be held to.
    pub more: More,
}

/// What a list leaves out, with a value for each parameter.
#[derive(Debug, Default, Eq, PartialEq)]
pub struct Filter {
    conditions: Vec<String>,
    values: Vec<String>,
}

impl Filter {
    /// Which parameter `value` is.
    pub fn value(&mut self, value: impl Into<String>) -> usize {
        self.values.push(value.into());
        self.values.len()
    }

    pub fn with(&mut self, value: impl Into<String>, condition: impl FnOnce(usize) -> String) {
        let at = self.value(value);
        self.conditions.push(condition(at));
    }

    pub fn when(&mut self, condition: impl Into<String>) {
        self.conditions.push(condition.into());
    }

    /// Only records whose `column` of JSON has all that `part` has.
    pub fn holding(&mut self, column: &str, part: &Value) {
        self.with(part.to_string(), |at| {
            format!("{column} @> ${at}::text::jsonb")
        });
    }

    pub fn sql(&self) -> String {
        if self.conditions.is_empty() {
            return String::new();
        }
        format!(" WHERE {}", self.conditions.join(" AND "))
    }

    pub fn binds(&self) -> Vec<Bind<'_>> {
        self.values.iter().map(|value| Bind::Text(value)).collect()
    }
}

/// Only records whose list in `column` has something in it, or only those whose list has nothing.
pub fn has(filter: &mut Filter, asked: Option<String>, column: &str) {
    let than = match asked.as_deref() {
        Some("true") => "> 0",
        Some("false") => "= 0",
        _ => return,
    };
    filter.when(format!("jsonb_array_length({column}) {than}"));
}

/// A page's number: what is no number, 0 or endless is as if nobody had named one.
pub fn held(asked: Option<&str>, usual: i64, least: i64, most: i64) -> i64 {
    let number = asked.map_or(f64::NAN, coerce::number_of);
    if number == 0.0 || !number.is_finite() {
        return usual;
    }
    (number as i64).clamp(least, most)
}

/// A whole number above 0, or none. One past what a row can be counted with is the last such number.
pub fn positive(asked: Option<&str>) -> Option<i64> {
    let number = coerce::number_of(asked?);
    (number.is_finite() && number.fract() == 0.0 && number > 0.0).then_some(number as i64)
}

impl Table {
    /// `asked` tells what a caller holds the list to. An empty text is none.
    fn filter(&self, asked: impl Fn(&str) -> Option<String>) -> Filter {
        let asked = |name: &str| asked(name).filter(|value: &String| !value.is_empty());
        let mut filter = Filter::default();
        for (column, name) in self.equal {
            if let Some(value) = asked(name) {
                filter.with(value, |at| format!("{column} = ${at}"));
            }
        }
        for flag in self.flags {
            if let Some(value) = asked(flag).filter(|value| value == "true" || value == "false") {
                filter.with(value, |at| format!("{flag} = ${at}::text::boolean"));
            }
        }
        (self.more)(&mut filter, &asked);
        if let Some(status) = asked("status") {
            filter.with(status, |at| format!("status = ${at}"));
        } else if self.drafts_end {
            filter.when("status <> 'archived'");
        }
        if let Some(search) = asked("search").filter(|_| !self.searched.is_empty()) {
            filter.with(containing(&search), |at| {
                let columns = self.searched.iter();
                let columns = columns.map(|column| format!(r"{column} ILIKE ${at} ESCAPE '\'"));
                format!("({})", columns.collect::<Vec<_>>().join(" OR "))
            });
        }
        filter
    }

    pub async fn page(&self, db: &Pool, query: &Query) -> Result<Value, Failed> {
        self.page_of(db, query, &select(self.name)).await
    }

    /// A page of what `select` reads of the table.
    pub async fn page_of(&self, db: &Pool, query: &Query, select: &str) -> Result<Value, Failed> {
        let filter = self.filter(|name| query.decoded(name).map(str::to_owned));
        let (table, only, mut binds) = (self.name, filter.sql(), filter.binds());
        let count = format!("SELECT COUNT(*) AS count FROM {table}{only}");
        let count = rows::all(db, &count, &binds).await?;
        let total = count.first().and_then(|row| row["count"].as_str());
        let total: i64 = total
            .and_then(|total| total.parse().ok())
            .ok_or_else(rows::unread)?;
        let at = binds.len();
        binds.push(Bind::Whole(held(query.decoded("limit"), 50, 1, 500)));
        binds.push(Bind::Whole(held(query.decoded("offset"), 0, 0, 10_000)));
        let list = format!(
            "{select}{only} ORDER BY {} LIMIT ${} OFFSET ${}",
            self.order,
            at + 1,
            at + 2
        );
        let items = rows::all(db, &list, &binds).await?;
        Ok(json!({ "items": items, "total": total, "count": items.len() }))
    }

    /// The id of every record a list is held to, however many pages it has.
    pub async fn ids(
        &self,
        db: &Pool,
        asked: impl Fn(&str) -> Option<String>,
    ) -> Result<Vec<String>, Failed> {
        let filter = self.filter(asked);
        let sql = format!(
            "SELECT {} AS id FROM {}{} ORDER BY {}",
            self.id,
            self.name,
            filter.sql(),
            self.order
        );
        let rows = rows::all(db, &sql, &filter.binds()).await?;
        let ids = rows.iter().map(|row| row["id"].as_str().map(str::to_owned));
        ids.collect::<Option<_>>().ok_or_else(rows::unread)
    }

    pub async fn row(&self, db: &Pool, id: &str) -> Result<Option<Row>, Failed> {
        let table = self.detail.unwrap_or(self.name);
        let sql = format!("{} WHERE {} = $1", select(table), self.id);
        Ok(rows::all(db, &sql, &[Bind::Text(id)]).await?.pop())
    }

    pub async fn rows(&self, db: &Pool, ids: &[&str]) -> Result<Vec<Row>, Failed> {
        let sql = format!("{} WHERE {} = ANY($1::text[])", select(self.name), self.id);
        rows::all(db, &sql, &[Bind::Texts(ids)]).await
    }
}

/// The text of `updated_at` takes the place of the column's own.
fn select(table: &str) -> String {
    let updated_at = iso_utc("updated_at", "updated_at");
    format!("SELECT *, {updated_at} FROM {table}")
}

/// `catalogIsoUtcTimestamp`
pub fn iso_utc(column: &str, name: &str) -> String {
    format!(r#"to_char({column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS {name}"#)
}

/// A day as the time node-postgres makes of it: the midnight it begins with, in UTC.
pub fn midnight(column: &str, name: &str) -> String {
    format!(r#"to_char({column}, 'YYYY-MM-DD"T00:00:00.000Z"') AS {name}"#)
}

/// The pattern of a text that has `search` somewhere in it.
pub fn containing(search: &str) -> String {
    format!("%{}%", escaped(search))
}

/// `escapeLikePattern`
pub fn escaped(search: &str) -> String {
    let mut out = String::with_capacity(search.len());
    for letter in search.chars() {
        if matches!(letter, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(letter);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        blueprints, categories, components, dimensions, fields, items, references, templates,
    };

    fn filter(table: &Table, query: &str) -> (String, Vec<String>) {
        let query = Query::parse(Some(query));
        let filter = table.filter(|name| query.decoded(name).map(str::to_owned));
        (filter.sql(), filter.values)
    }

    #[test]
    fn a_page_s_number_is_held_within_what_a_list_has() {
        let limit = |asked| held(asked, 50, 1, 500);
        for usual in [None, Some(""), Some("0"), Some("ten"), Some("Infinity")] {
            assert_eq!(limit(usual), 50, "{usual:?}");
        }
        for (asked, limited) in [
            ("7.9", 7),
            ("0.5", 1),
            ("-3", 1),
            ("1e3", 500),
            ("1e300", 500),
        ] {
            assert_eq!(limit(Some(asked)), limited, "{asked}");
        }
        assert_eq!(held(Some("-1"), 0, 0, 10_000), 0);
        assert_eq!(held(Some("20000"), 0, 0, 10_000), 10_000);
    }

    #[test]
    fn a_whole_number_above_zero_is_one_or_there_is_none() {
        for none in ["", "0", "-1", "1.5", "ten", "Infinity"] {
            assert_eq!(positive(Some(none)), None, "{none}");
        }
        assert_eq!(positive(None), None);
        for (asked, number) in [(" 7 ", 7), ("1e3", 1000), ("0x10", 16), ("1e300", i64::MAX)] {
            assert_eq!(positive(Some(asked)), Some(number), "{asked}");
        }
    }

    #[test]
    fn a_list_is_held_to_what_is_asked_and_no_value_is_in_the_statement() {
        let (sql, values) = filter(
            &fields::TABLE,
            "search=a%25_%5C&status=draft&sortable=false&filterable=true&searchable=yes&valueType=x&valueKind=y",
        );
        assert_eq!(
            sql,
            r" WHERE value_type = $1 AND filterable = $2::text::boolean AND sortable = $3::text::boolean AND status = $4 AND (key ILIKE $5 ESCAPE '\' OR name ILIKE $5 ESCAPE '\')"
        );
        assert_eq!(values, ["x", "true", "false", "draft", r"%a\%\_\\%"]);
        let (sql, values) = filter(&dimensions::TABLE, "valueKind=numeric&status=&search=");
        assert_eq!(
            (sql.as_str(), values),
            (" WHERE value_kind = $1", vec!["numeric".to_owned()])
        );
        assert_eq!(
            filter(&dimensions::TABLE, "valueType=x"),
            (String::new(), vec![])
        );
        let (sql, values) = filter(&templates::TABLE, "search=a&targetKind=global");
        assert_eq!(
            sql,
            r" WHERE target_kind = $1 AND (name ILIKE $2 ESCAPE '\' OR key ILIKE $2 ESCAPE '\' OR title_template ILIKE $2 ESCAPE '\' OR subtitle_template ILIKE $2 ESCAPE '\')"
        );
        assert_eq!(values, ["global", "%a%"]);
    }

    #[test]
    fn a_list_is_held_to_records_that_have_rules_or_have_none() {
        let sql = |table, query| filter(table, query).0;
        assert_eq!(
            sql(
                &components::TABLE,
                "hasDimensionRules=false&hasFieldRules=true&hasComponents=true"
            ),
            " WHERE jsonb_array_length(field_rules) > 0 AND jsonb_array_length(dimension_rules) = 0"
        );
        assert_eq!(
            filter(
                &blueprints::TABLE,
                "hasComponents=true&hasFieldRules=yes&status=draft"
            ),
            (
                " WHERE jsonb_array_length(component_ids) > 0 AND status = $1".to_owned(),
                vec!["draft".to_owned()]
            )
        );
        assert_eq!(
            sql(
                &blueprints::TABLE,
                "hasFieldRules=false&hasDimensionRules=true"
            ),
            " WHERE jsonb_array_length(field_rules) = 0 AND jsonb_array_length(dimension_rules) > 0 AND status <> 'archived'"
        );
    }

    #[test]
    fn archived_records_that_may_never_have_been_published_are_listed_when_asked_for() {
        for table in [&blueprints::TABLE, &categories::TABLE, &items::TABLE] {
            let unasked = (" WHERE status <> 'archived'".to_owned(), vec![]);
            assert_eq!(filter(table, "status="), unasked, "{}", table.plural);
            let asked = (" WHERE status = $1".to_owned(), vec!["archived".to_owned()]);
            assert_eq!(filter(table, "status=archived"), asked, "{}", table.plural);
        }
        assert_eq!(filter(&templates::TABLE, "").0, "");
    }

    #[test]
    fn a_list_of_categories_is_held_to_a_parent_or_a_level() {
        let sql = |query| filter(&categories::TABLE, query).0;
        assert_eq!(
            sql("hierarchy=root"),
            " WHERE parent_category_id IS NULL AND status <> 'archived'"
        );
        assert_eq!(
            sql("hierarchy=child"),
            " WHERE parent_category_id IS NOT NULL AND status <> 'archived'"
        );
        assert_eq!(
            sql("hierarchy=all&parentCategoryId="),
            " WHERE status <> 'archived'"
        );
        assert_eq!(
            filter(
                &categories::TABLE,
                "hierarchy=child&parentCategoryId=ctg_1&status=active"
            ),
            (
                " WHERE parent_category_id = $1 AND parent_category_id IS NOT NULL AND status = $2"
                    .to_owned(),
                vec!["ctg_1".to_owned(), "active".to_owned()]
            )
        );
    }

    #[test]
    fn a_list_of_items_is_held_to_what_other_tables_have() {
        let (sql, values) = filter(
            &items::TABLE,
            "search=a%25&status=draft&tag=x%22&source=tcg&blueprintState=missing&blueprintId=bpr_1&language=ja",
        );
        let referred = |only: &str| {
            format!(
                "EXISTS (SELECT 1 FROM catalog_external_product_references WHERE catalog_item_id = item.catalog_item_id{only} UNION SELECT 1 FROM catalog_external_catalog_item_references WHERE catalog_item_id = item.catalog_item_id{only})"
            )
        };
        let (source, searched) = (
            referred(" AND provider_key = $4"),
            referred(
                r" AND (provider_key ILIKE $5 ESCAPE '\' OR external_key ILIKE $5 ESCAPE '\')",
            ),
        );
        assert_eq!(
            sql,
            format!(
                r" WHERE item.blueprint_id = $1 AND item.language_code = $2 AND item.tags @> $3::text::jsonb AND item.blueprint_id IS NULL AND {source} AND (item.catalog_item_id = $6 OR item.title ILIKE $5 ESCAPE '\' OR item.subtitle ILIKE $5 ESCAPE '\' OR item.tags::text ILIKE $5 ESCAPE '\' OR EXISTS (SELECT 1 FROM catalog_admin_catalog_item_detail_pages AS detail WHERE detail.catalog_item_id = item.catalog_item_id AND detail.description ILIKE $5 ESCAPE '\') OR {searched}) AND status = $7"
            )
        );
        assert_eq!(
            values,
            ["bpr_1", "ja", r#"["x\""]"#, "tcg", r"%a\%%", "a%", "draft"]
        );
        let sql = |query: &str| filter(&items::TABLE, query).0;
        assert_eq!(
            sql("blueprintState=assigned"),
            " WHERE item.blueprint_id IS NOT NULL AND status <> 'archived'"
        );
        assert_eq!(
            sql("blueprintState=other&hasImages=yes&tag="),
            " WHERE status <> 'archived'"
        );
        for name in ["hasSourceReferences", "hasImages", "missingRequiredFields"] {
            let holds = sql(&format!("{name}=true"));
            let holds = holds.strip_prefix(" WHERE ").unwrap();
            assert!(holds.starts_with("EXISTS ("), "{name}");
            assert_eq!(sql(&format!("{name}=false")), format!(" WHERE NOT {holds}"));
        }
    }

    #[test]
    fn a_list_of_reference_data_is_held_to_what_its_json_has() {
        let (sql, values) = filter(&references::types::TABLE, "attributeKey=a%22&typeKey=x");
        assert_eq!(sql, " WHERE attribute_keys @> $1::text::jsonb");
        assert_eq!(values, [r#"["a\""]"#]);
        let (sql, values) = filter(
            &references::records::TABLE,
            "attributeValue=1%25&attributeKey=code&relatedReferenceId=ref_1&relationshipType=part-of&typeKey=set&status=active",
        );
        assert_eq!(
            sql,
            r" WHERE type_key = $1 AND relationships @> $2::text::jsonb AND relationships @> $3::text::jsonb AND attributes ? $4 AND attributes->>$4 ILIKE $5 ESCAPE '\' AND status = $6"
        );
        assert_eq!(
            values,
            [
                "set",
                r#"[{"relationshipType":"part-of"}]"#,
                r#"[{"referenceId":"ref_1"}]"#,
                "code",
                r"1\%",
                "active"
            ]
        );
        // A value is looked for only in an attribute that is named.
        let (sql, _) = filter(&references::records::TABLE, "attributeValue=1");
        assert_eq!(sql, "");
    }
}

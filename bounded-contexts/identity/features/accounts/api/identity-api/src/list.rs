//! The lists: `buildFilteredQuery` and `executeListQuery`.

use crate::{Row, counted};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::json;

#[derive(Debug)]
pub struct List {
    pub columns: &'static str,
    pub from: &'static str,
    pub status: &'static str,
    /// Columns a search looks in.
    pub searched: &'static [&'static str],
    pub order: &'static str,
}

impl List {
    /// The page a caller asks for, of the rows that have the `status` they name and that `search` is in.
    pub async fn page(
        &self,
        db: &Pool,
        query: &Query,
        only: Option<(&str, &[&str])>,
        search: Option<&str>,
    ) -> Result<Answer, Failed> {
        let (rows, total) = self.asked(db, query, only, search).await?;
        Ok(told(rows, total))
    }

    async fn asked(
        &self,
        db: &Pool,
        query: &Query,
        only: Option<(&str, &[&str])>,
        search: Option<&str>,
    ) -> Result<(Vec<Row>, i64), Failed> {
        let limit = held(query.decoded("limit"), 50, 1, 500);
        let offset = held(query.decoded("offset"), 0, 0, 10_000);
        let status = asked(query, "status");
        self.rows(db, only, status, search, (limit, offset)).await
    }

    /// The rows of a page, and how many there are on all of them. `only` holds them to what the caller may
    /// see, and binds the first parameters.
    pub async fn rows(
        &self,
        db: &Pool,
        only: Option<(&str, &[&str])>,
        status: Option<&str>,
        search: Option<&str>,
        (limit, offset): (i64, i64),
    ) -> Result<(Vec<Row>, i64), Failed> {
        let mut conditions: Vec<String> = Vec::new();
        let mut values: Vec<String> = Vec::new();
        if let Some((condition, of)) = only {
            conditions.push(condition.into());
            values.extend(of.iter().map(|&value| value.to_owned()));
        }
        if let Some(status) = status {
            values.push(status.into());
            conditions.push(format!("{} = ${}", self.status, values.len()));
        }
        if let Some(search) = search {
            values.push(format!("%{}%", escaped(search)));
            let at = values.len();
            let columns = self.searched.iter();
            let columns = columns.map(|column| format!(r"{column} ILIKE ${at} ESCAPE '\'"));
            conditions.push(format!("({})", columns.collect::<Vec<_>>().join(" OR ")));
        }
        let filter = match conditions.is_empty() {
            true => String::new(),
            false => format!(" WHERE {}", conditions.join(" AND ")),
        };
        let mut binds: Vec<Bind<'_>> = values.iter().map(|value| Bind::Text(value)).collect();
        let from = self.from;
        let count = format!("SELECT COUNT(*) AS count FROM {from}{filter}");
        let total = counted(&rows::all(db, &count, &binds).await?, "count")?;
        let at = binds.len();
        binds.extend([Bind::Whole(limit), Bind::Whole(offset)]);
        let list = format!(
            "SELECT {} FROM {from}{filter} ORDER BY {} LIMIT ${} OFFSET ${}",
            self.columns,
            self.order,
            at + 1,
            at + 2
        );
        Ok((rows::all(db, &list, &binds).await?, total))
    }

    /// A page of what is the caller's `own`: a condition, and the value it takes. An administrator has
    /// everybody's, or by the condition `by` what is of the account they name, and they alone may search.
    pub async fn scoped(
        &self,
        db: &Pool,
        query: &Query,
        is_admin: bool,
        own: (&str, &str),
        by: &str,
    ) -> Result<Answer, Failed> {
        let (rows, total) = self.scoped_rows(db, query, is_admin, own, by).await?;
        Ok(told(rows, total))
    }

    /// The rows of such a page, and how many there are on all of them.
    pub async fn scoped_rows(
        &self,
        db: &Pool,
        query: &Query,
        is_admin: bool,
        (own, whose): (&str, &str),
        by: &str,
    ) -> Result<(Vec<Row>, i64), Failed> {
        if !is_admin {
            return self.asked(db, query, Some((own, &[whose])), None).await;
        }
        let named = query.decoded("accountId").map(js::trim);
        let named = named.filter(|account| !account.is_empty()).map(|it| [it]);
        let only = named.as_ref().map(|account| (by, account.as_slice()));
        self.asked(db, query, only, asked(query, "search")).await
    }

    /// The statement that reads one row by the column that names it.
    pub fn one(&self, key: &str) -> String {
        self.with(&format!("{key} = $1"))
    }

    /// The statement that reads the rows a condition holds for.
    pub fn with(&self, condition: &str) -> String {
        format!(
            "SELECT {} FROM {} WHERE {condition}",
            self.columns, self.from
        )
    }
}

/// What a caller asks for by a name. An empty text is nothing.
pub fn asked<'a>(query: &'a Query, name: &str) -> Option<&'a str> {
    query.decoded(name).filter(|value| !value.is_empty())
}

/// A page as every list tells it.
pub fn told(items: Vec<Row>, total: i64) -> Answer {
    let count = items.len();
    Answer::ok(json!({ "items": items, "total": total, "count": count }))
}

/// A page's number: what is no number, 0 or endless is as if nobody had named one.
fn held(asked: Option<&str>, usual: i64, least: i64, most: i64) -> i64 {
    let number = asked.map_or(f64::NAN, coerce::number_of);
    if number == 0.0 || !number.is_finite() {
        return usual;
    }
    (number as i64).clamp(least, most)
}

/// `escapeLikePattern`
fn escaped(search: &str) -> String {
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

    #[test]
    fn a_page_is_held_within_its_bounds() {
        for (asked, limit, offset) in [
            (None, 50, 0),
            (Some(""), 50, 0),
            (Some("0"), 50, 0),
            (Some("ten"), 50, 0),
            (Some("Infinity"), 50, 0),
            (Some("0.5"), 1, 0),
            (Some("-3"), 1, 0),
            (Some("2.9"), 2, 2),
            (Some(" 1e3 "), 500, 1_000),
            (Some("1e30"), 500, 10_000),
        ] {
            assert_eq!(held(asked, 50, 1, 500), limit, "{asked:?}");
            assert_eq!(held(asked, 0, 0, 10_000), offset, "{asked:?}");
        }
    }

    #[test]
    fn a_search_is_text_and_no_pattern() {
        assert_eq!(escaped(r"50%_\é"), r"50\%\_\\é");
    }
}

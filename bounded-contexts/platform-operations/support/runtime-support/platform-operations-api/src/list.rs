//! A list as these routes tell it: a page of what the filters let through, and how much that is.

use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub type Row = Map<String, Value>;

/// What one table has to tell.
pub struct List {
    pub table: &'static str,
    pub columns: &'static str,
    /// What a row of it must be to be told at all, or `TRUE`.
    pub rows: &'static str,
    pub order: &'static str,
    /// The parameters that ask for one value of a column, and the column of each.
    pub filters: &'static [(&'static str, &'static str)],
}

impl List {
    /// The page a query asks for. `rows` is what a row must be this time.
    pub async fn page(&self, db: &Pool, query: &Query, rows: &str) -> Result<Answer, Failed> {
        let page = match Page::held(query, 50.0, 250.0) {
            Ok(page) => page,
            Err(refusal) => return Ok(refusal),
        };
        let (only, mut binds) = self.asked(query, rows);
        let Self {
            table,
            columns,
            order,
            ..
        } = self;
        let count = format!("SELECT count(*) AS count FROM {table} WHERE {only}");
        let total = counted(rows::all(db, &count, &binds).await?.first(), "count")?;
        let place = binds.len();
        binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
        let (limit, offset) = (place + 1, place + 2);
        let items = format!(
            "SELECT {columns} FROM {table} WHERE {only} ORDER BY {order} LIMIT ${limit} OFFSET ${offset}"
        );
        let items = rows::all(db, &items, &binds).await?;
        let count = items.len();
        Ok(Answer::ok(
            json!({ "items": items, "total": total, "count": count }),
        ))
    }

    /// Which rows a query asks for, and what they are compared with.
    fn asked<'a>(&self, query: &'a Query, rows: &str) -> (String, Vec<Bind<'a>>) {
        let (mut only, mut binds) = (rows.to_owned(), Vec::new());
        for (name, column) in self.filters {
            let wanted = query.get(name).unwrap_or_default();
            if !wanted.is_empty() && wanted != "all" {
                binds.push(Bind::Text(wanted));
                only += &format!(" AND {column} = ${}", binds.len());
            }
        }
        (only, binds)
    }

    /// These columns of the first rows a query asks for.
    pub async fn first(
        &self,
        db: &Pool,
        columns: &str,
        query: &Query,
        most: i64,
    ) -> Result<Vec<Row>, Failed> {
        let Self {
            table, rows, order, ..
        } = self;
        let (only, mut binds) = self.asked(query, rows);
        binds.push(Bind::Whole(most));
        let limit = binds.len();
        let sql =
            format!("SELECT {columns} FROM {table} WHERE {only} ORDER BY {order} LIMIT ${limit}");
        rows::all(db, &sql, &binds).await
    }

    /// These columns of the one row whose `keys` are these.
    pub async fn one(
        &self,
        db: &Pool,
        columns: &str,
        keys: &[(&str, &str)],
    ) -> Result<Option<Row>, Failed> {
        let Self { table, rows, .. } = self;
        let mut only = (*rows).to_owned();
        let mut binds = Vec::new();
        for (column, key) in keys {
            binds.push(Bind::Text(key));
            only += &format!(" AND {column} = ${}", binds.len());
        }
        let sql = format!("SELECT {columns} FROM {table} WHERE {only}");
        Ok(rows::all(db, &sql, &binds).await?.into_iter().next())
    }
}

/// How many a statement counted under a name.
pub fn counted(row: Option<&Row>, column: &str) -> Result<i64, Failed> {
    let count = row.and_then(|row| row.get(column)).and_then(Value::as_str);
    let count = count.and_then(|count| count.parse().ok());
    count.ok_or_else(rows::unread)
}

pub fn not_found(message: &str) -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", message)
}

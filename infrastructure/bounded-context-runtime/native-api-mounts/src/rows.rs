//! Rows as node-postgres gives them to the TypeScript, which is how the read models take them.

use crate::Failed;
use chase_sets_event_store::{Param, Pool, Row, ToSql, Type};
use chase_sets_projection_runner::postgres::row::node_row;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

/// 2^63, which is one more than `BIGINT` holds.
pub const PAST_EVERY_ROW: f64 = i64::MAX as f64;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Bind<'a> {
    Text(&'a str),
    /// A text, or none.
    Maybe(Option<&'a str>),
    Texts(&'a [&'a str]),
    Whole(i64),
    Real(f64),
    Flag(bool),
}

impl<'a> Bind<'a> {
    fn param(&'a self) -> Param<'a> {
        match self {
            Self::Text(text) => (text as &(dyn ToSql + Sync), Type::TEXT),
            Self::Maybe(text) => (text, Type::TEXT),
            Self::Texts(texts) => (texts, Type::TEXT_ARRAY),
            Self::Whole(number) => (number, Type::INT8),
            Self::Real(number) => (number, Type::FLOAT8),
            Self::Flag(flag) => (flag, Type::BOOL),
        }
    }

    /// A parameter of a statement that lists them as JSON.
    fn of(value: &'a Value) -> Option<Self> {
        match value {
            Value::String(text) => Some(Self::Text(text)),
            Value::Number(number) => number.as_f64().and_then(whole).map(Self::Whole),
            _ => None,
        }
    }
}

/// A number a page can begin at or end after.
pub fn whole(number: f64) -> Option<i64> {
    (number.fract() == 0.0 && (0.0..PAST_EVERY_ROW).contains(&number)).then_some(number as i64)
}

/// The rows of one statement, on a connection that is given back before they are looked at.
pub async fn all(
    db: &Pool,
    sql: &str,
    binds: &[Bind<'_>],
) -> Result<Vec<Map<String, Value>>, Failed> {
    let params: Vec<Param<'_>> = binds.iter().map(Bind::param).collect();
    named(db.session().await?.query(sql, &params).await?)
}

/// The same for the events of whole histories, which are folded into something smaller.
pub async fn events(
    db: &Pool,
    sql: &str,
    binds: &[Bind<'_>],
) -> Result<Vec<Map<String, Value>>, Failed> {
    let params: Vec<Param<'_>> = binds.iter().map(Bind::param).collect();
    named(db.session().await?.query_history(sql, &params).await?)
}

/// Each row as Node has it. A row from the database goes once it is read.
fn named(rows: Vec<Row>) -> Result<Vec<Map<String, Value>>, Failed> {
    rows.into_iter()
        .map(|row| node_row(&row).map_err(|_| unread()))
        .collect()
}

/// The same for a statement that lists its parameters as JSON.
pub async fn asked(db: &Pool, sql: &str, params: &[Value]) -> Result<Vec<Value>, Failed> {
    let binds: Option<Vec<Bind<'_>>> = params.iter().map(Bind::of).collect();
    let rows = all(db, sql, &binds.ok_or_else(unread)?).await?;
    Ok(rows.into_iter().map(Value::Object).collect())
}

/// Rows, or a row, as a read model has them.
pub fn read<T: DeserializeOwned>(rows: Value) -> Result<T, Failed> {
    serde_json::from_value(rows).map_err(|_| unread())
}

/// The first row there is.
pub fn first<T: DeserializeOwned>(rows: Vec<Map<String, Value>>) -> Result<Option<T>, Failed> {
    let row = rows.into_iter().next();
    row.map(|row| read(Value::Object(row))).transpose()
}

/// What is logged of a row whose columns are not what its read model says. No value is in it.
pub fn unread() -> Failed {
    Failed("a row could not be read".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_page_is_bound_in_whole_numbers_and_the_rest_as_text() {
        let last = 9_223_372_036_854_774_784_i64;
        for (given, bound) in [
            (json!("acc_1"), Some(Bind::Text("acc_1"))),
            (json!(5_000), Some(Bind::Whole(5_000))),
            (json!(5_000.0), Some(Bind::Whole(5_000))),
            (json!(last as f64), Some(Bind::Whole(last))),
            (json!(PAST_EVERY_ROW), None),
            (json!(-1), None),
            (json!(0.5), None),
            (json!(null), None),
        ] {
            assert_eq!(Bind::of(&given), bound, "{given}");
        }
    }
}

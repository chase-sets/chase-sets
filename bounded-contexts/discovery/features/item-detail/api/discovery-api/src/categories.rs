//! The categories a visitor can browse. One without items is not told of.

use crate::{
    rows::{self, Bind},
    told,
};
use chase_sets_api_mounts::{Answer, Failed, Query};
use chase_sets_discovery_category_list::{
    category_list_query, category_list_response,
    detail::{category_detail_query, category_detail_response},
};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};

pub async fn all(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let asked = category_list_query(query.get("status"), query.get("parentCategoryId"));
    let binds: Vec<Bind<'_>> = asked.bindings.iter().map(|text| Bind::Text(text)).collect();
    let found = rows::all(db, asked.statement, &binds).await?;
    let found: Vec<Value> = found.into_iter().map(Value::Object).collect();
    let list = category_list_response(rows::read(Value::Array(found))?);
    told(200, json!(list))
}

pub async fn single(db: &Pool, reference: &str) -> Result<Answer, Failed> {
    let (sql, [reference]) = category_detail_query(reference);
    let found: Vec<Map<String, Value>> = rows::all(db, sql, &[Bind::Text(reference)]).await?;
    let (status, body) = category_detail_response(rows::first(found)?).into_parts();
    told(status, body)
}

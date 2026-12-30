//! What staff read and take away of Customer Feedback, change of its cases, and decide about what a customer
//! wrote, for the platform API's native host.
//! README.md lists the routes, those left to the TypeScript, and the database access they need.

mod analytics;
mod attention;
mod cases;
mod dashboard;
mod exports;
#[cfg(test)]
mod incumbent_tests;
mod privacy;
mod queue;
mod retention;
mod routes;
mod times;

pub use routes::CONTEXT;

use chase_sets_api_mounts::{
    Answer,
    rows::{self, Bind},
};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The context, as events, databases and counters name it.
const NAME: &str = "customer-feedback";

type Row = Map<String, Value>;

/// A `CsatQueryRefusal`, as the API answers one.
fn refused(reason: &str, message: &str) -> Answer {
    let error = json!({ "code": "validation_failed", "reason": reason, "message": message });
    Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
}

/// The parameters of a statement, numbered as they are added.
#[derive(Default)]
struct Binds<'a>(Vec<Bind<'a>>);

impl<'a> Binds<'a> {
    /// The place of the parameter in the statement: `$3`.
    fn add(&mut self, bind: Bind<'a>) -> String {
        self.0.push(bind);
        format!("${}", self.0.len())
    }
}

/// What a statement counted, which it answers as text.
fn counted(row: &Row, column: &str) -> Result<i64, chase_sets_api_mounts::Failed> {
    let count = row.get(column).and_then(Value::as_str);
    let count = count.and_then(|count| count.parse().ok());
    count.ok_or_else(rows::unread)
}

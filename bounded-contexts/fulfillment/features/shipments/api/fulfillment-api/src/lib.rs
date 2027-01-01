//! What an account sends and is sent, how it ships, what comes back to a facility, what a seller does to a
//! parcel, and what an operator sees and changes of a seller, for the platform API's native host.
//! README.md lists the routes, those left to the TypeScript, and the database access they need.

mod actions;
pub mod agent_changes;
pub mod agent_shipments;
pub mod agents;
mod batches;
mod carrier_events;
mod changes;
mod channel_labels;
mod command_center;
mod evidence;
mod evidence_upload;
pub mod for_attention;
pub mod for_checkout;
#[cfg(test)]
mod incumbent_tests;
mod intake;
mod label_check;
mod label_operations;
mod label_orders;
mod label_plan;
mod label_purchase;
mod label_request;
mod label_review;
mod label_sale;
mod label_sheets;
mod label_slips;
mod label_void;
mod label_words;
mod labels;
mod next_step;
mod operator;
mod package;
mod packages;
mod packing;
mod pick_list;
mod pick_queue;
mod pick_session;
mod pick_sources;
mod postage;
mod preferences;
mod recovery;
mod return_labels;
mod return_words;
mod returns;
mod review_words;
mod routes;
mod setup;
mod ship_to;
mod shipments;
mod taking;
mod unshipped;
mod webhook;

pub use routes::{CONTEXT, pictures_left};

use chase_sets_api_mounts::{Failed, rows};
use serde_json::{Map, Value};

/// The context, as events, databases and counters name it.
const NAME: &str = "fulfillment";

type Row = Map<String, Value>;

/// A column that is text in every row.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    row.get(column)
        .and_then(Value::as_str)
        .ok_or_else(rows::unread)
}

/// A column that is a list in every row.
fn list<'a>(row: &'a Row, column: &str) -> Result<&'a [Value], Failed> {
    let list = row.get(column).and_then(Value::as_array);
    list.map(Vec::as_slice).ok_or_else(rows::unread)
}

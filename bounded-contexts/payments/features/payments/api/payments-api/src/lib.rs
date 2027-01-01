//! What an account pays: its payments, the orders it is about to pay and what that costs, its saved
//! payment methods with every change of them, and what it added to its balance, for the platform
//! API's native host. README.md lists the routes and the database access they need.

mod affordances;
pub mod agents;
mod attempts;
mod availability;
mod changes;
mod checkout;
mod chosen;
mod disputes;
mod fees;
mod fold;
pub mod for_checkout;
mod funding;
#[cfg(test)]
mod incumbent_tests;
mod keeping;
mod methods;
mod mode;
mod orders;
mod payments;
#[cfg(feature = "native-postgres")]
pub mod reconciliation;
mod refreshed;
mod removed;
mod resumed;
mod routes;
mod setups;
mod starts;
mod waiting;
mod webhook;

/// What an operator does about refunds that wait, which Settlement's routes offer.
pub mod reviewing {
    pub use crate::funding::{
        books::Halt,
        reviewed::{Outcome, Reviewer, Waiting},
    };
}

pub use mode::is_told_here;
pub use routes::{ASKED_OF_STRIPE, ASKING_STRIPE, CONTEXT, MODE, WEBHOOK};

use chase_sets_api_mounts::{Failed, rows};
use chase_sets_policy_documents::{
    SOURCE,
    governed::{Governed, decoded},
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::fmt::Write;

/// The context, as events, databases and counters name it.
const NAME: &str = "payments";

/// Every policy of Payments whose values can be judged here, as an operator sets it at the policy console.
pub static POLICIES: &[Governed] = &[
    Governed {
        key: "payments.wallet-funding-limits",
        source: SOURCE,
        decode: |value| decoded(availability::Limits, value),
    },
    Governed {
        key: "payments.card-authentication",
        source: SOURCE,
        decode: |value| decoded(starts::Authentication, value),
    },
];

type Row = Map<String, Value>;

/// A column that is never null.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    let text = row.get(column).and_then(Value::as_str);
    text.ok_or_else(rows::unread)
}

/// The SHA-256 of a text, in small hexadecimal digits.
fn digest(text: &str) -> String {
    let digest = Sha256::digest(text);
    digest.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// These fields of an object, each under its new name. What is not there is not answered.
fn renamed(from: &Value, names: &[(&str, &str)]) -> Row {
    let fields = names.iter().filter_map(|(name, field)| {
        let value = from.get(field)?;
        Some(((*name).to_owned(), value.clone()))
    });
    fields.collect()
}

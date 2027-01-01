//! Which orders a checkout has made, for a confirm whose answer was lost: `findCheckoutOrders`. The
//! modules are the parts of a preview and a confirm.

mod asked;
mod claims;
mod confirm;
mod fee;
mod holds;
mod ordered;
mod plan;
mod preview;
mod promise;
mod search;
mod supply;
mod triage;

pub(crate) use claims::{Came, Source, abandoned};
#[cfg(test)]
pub use {
    asked::UNREADABLE,
    confirm::{STALE, TOO_LARGE},
};
pub use {confirm::confirm, preview::Sources};

use crate::changes::Stop;
use asked::Asked;
use chase_sets_api_mounts::{Answer, Query};
use chase_sets_event_store::Pool;
use claims::Made;
use preview::Basis;
use serde_json::{Value, json};

pub const NO_OBJECT: &str = "Send the checkout as a JSON object.";
const NO_SOURCE: &str = "Ordering checkout source must be cart-checkout or buy-now.";
const NO_ORDERS: &str = "Order source claim must contain at least one valid order id.";

pub async fn orders(db: &Pool, query: &Query, account: &str) -> Result<Answer, Stop> {
    let source = query.get("sourceType");
    let source = source.filter(|source| ["cart-checkout", "buy-now"].contains(source));
    let source = source.ok_or_else(|| Stop::refused(NO_SOURCE))?;
    let source = Source {
        kind: source.into(),
        reference: query.get("checkoutSessionId").unwrap_or_default().into(),
        buyer: account.into(),
    };
    let found = claims::orders(&mut db.session().await?, &source).await?;
    Ok(Answer::ok(
        found.map_or_else(|| json!({ "orderIds": [] }), told),
    ))
}

/// What a caller is told of the orders, and of the lines they hold where that is known.
fn told(made: Made) -> Value {
    let mut told = json!({ "orderIds": made.orders });
    if let Some(lines) = made.lines {
        told["orderedLines"] = lines;
    }
    told
}

/// `previewCheckoutFulfillment`
pub async fn preview(from: &Sources, body: &Value, buyer: &str) -> Result<Value, Stop> {
    let asked = Asked::read(body, false)?;
    let basis = Basis::read(from, asked, buyer).await?;
    let (_, preview) = basis.work(Basis::preview).await?;
    Ok(preview)
}

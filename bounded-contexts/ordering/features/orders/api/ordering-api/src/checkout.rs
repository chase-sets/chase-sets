//! Which orders a checkout has made, for a confirm whose answer was lost: `findCheckoutOrderIds`. The
//! modules are the parts of a preview and a confirm.

mod asked;
mod fee;
mod holds;
mod plan;
mod preview;
mod promise;
mod supply;
mod triage;

use crate::{
    cancel::folded,
    changes::{Stop, history},
};
use chase_sets_api_mounts::{Answer, Query, rows::unread};
use chase_sets_event_store::{Param, Pool, Session, Type};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use serde_json::{Value, json};

/// `getOrderSourceClaim`
const CLAIM: &str = "\
SELECT source_type, source_reference_id, buyer_account_id, order_ids, status
FROM ordering_order_source_claims
WHERE source_type = $1
  AND source_reference_id = $2";

const NO_SOURCE: &str = "Ordering checkout source must be cart-checkout or buy-now.";
const NO_ORDERS: &str = "Order source claim must contain at least one valid order id.";

pub async fn orders(db: &Pool, query: &Query, account: &str) -> Result<Answer, Stop> {
    let source = query.get("sourceType");
    let source = source.filter(|source| ["cart-checkout", "buy-now"].contains(source));
    let source = source.ok_or_else(|| Stop::refused(NO_SOURCE))?;
    let checkout = query.get("checkoutSessionId").unwrap_or_default();
    let of: [Param<'_>; 2] = [(&source, Type::TEXT), (&checkout, Type::TEXT)];
    let mut session = db.session().await?;
    let claims = session.query(CLAIM, &of).await?;
    let told = |orders: Value| Ok(Answer::ok(json!({ "orderIds": orders })));
    let Some(claim) = claims.first() else {
        return told(json!([]));
    };
    let claim = Value::Object(node_row(claim).map_err(|_| unread())?);
    let orders = ids(&claim["order_ids"]).ok_or_else(|| Stop::refused(NO_ORDERS))?;
    if claim["buyer_account_id"] != account {
        return told(json!([]));
    }
    let exist = match claim["status"].as_str() {
        Some("created") => true,
        Some("pending") => all_exist(&mut session, &orders, &claim).await?,
        _ => false,
    };
    told(if exist { json!(orders) } else { json!([]) })
}

/// The orders a claim names, unless it names none or something that is no id.
fn ids(orders: &Value) -> Option<Vec<&str>> {
    let ids = orders
        .as_array()?
        .iter()
        .map(|id| id.as_str().filter(|id| !js::trim(id).is_empty()));
    ids.collect::<Option<Vec<_>>>()
        .filter(|ids| !ids.is_empty())
}

/// Whether every order of a claim was made for it.
async fn all_exist(session: &mut Session, orders: &[&str], claim: &Value) -> Result<bool, Stop> {
    let mut exist = true;
    for order in orders {
        let history = history(session, &format!("ordering.order-{order}")).await?;
        let mut latest = history.iter().rev();
        let created = latest.find(|event| event.kind == "ordering.order.created");
        let is_of_it = created.is_some_and(|event| {
            [
                ("sourceType", "source_type"),
                ("sourceReferenceId", "source_reference_id"),
                ("buyerAccountId", "buyer_account_id"),
            ]
            .iter()
            .all(|(field, column)| event.payload[*field] == claim[*column])
        });
        exist &= folded(history)?.known && is_of_it;
    }
    Ok(exist)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claim_names_its_orders() {
        assert_eq!(
            ids(&json!(["ord_1", "ord_2"])),
            Some(vec!["ord_1", "ord_2"])
        );
        for wrong in [json!(null), json!([]), json!(["ord_1", " "]), json!([1])] {
            assert_eq!(ids(&wrong), None, "{wrong}");
        }
    }
}

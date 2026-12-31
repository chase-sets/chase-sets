//! The order a support request is about, as whoever may open one is told of it: `getSupportOrderContext` of
//! `support-requests/api/runtime.ts`.

use crate::list::{Row, not_found};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use chase_sets_support_request_page_runner::value::{is, list, object, same};
use serde_json::{Value, json};

/// `getOrderSource`
pub const ORDER: &str = "SELECT
       order_id,
       buyer_account_id,
       seller_account_id,
       status,
       total_amount::text AS total_amount,
       (
         SELECT MAX(shipment.delivered_at)::text
         FROM support_shipment_sources AS shipment
         WHERE shipment.order_id = source.order_id
       ) AS delivered_at,
       return_context,
       COALESCE(
         (
           SELECT jsonb_agg(
             jsonb_build_object(
               'lineId', line.line_id,
               'amount', line.amount::text,
               'currencyCode', COALESCE(line.currency_code, '')
             ) ORDER BY line.line_id
           )
           FROM support_order_affected_line_amounts AS line
           WHERE line.order_id = source.order_id
         ),
         '[]'::jsonb
       ) AS affected_line_amounts
     FROM support_order_sources AS source
     WHERE source.order_id = $1";

/// `findOpenSupportRequestForOrder`
pub const OPEN: &str = "SELECT support_request_id, display_reference, flow_type, status
     FROM support_request_pages
     WHERE order_id = $1
       AND status NOT IN ('resolved', 'closed', 'cancelled')
     ORDER BY opened_at ASC, support_request_id ASC
     LIMIT 1";

pub const NO_ORDER: &str = "Order is required.";
pub const NOT_AN_ORDER: &str = "Expected an order ID starting with ord_.";
pub const NOT_FOUND: &str = "Order not found for support.";
pub const NOT_THEIRS: &str = "Support request is not available for this account.";

/// `normalizeOrderId`
fn named(given: &str) -> Result<&str, &'static str> {
    let id = js::trim(given);
    if id.is_empty() {
        Err(NO_ORDER)
    } else if id.starts_with("ord_") {
        Ok(id)
    } else {
        Err(NOT_AN_ORDER)
    }
}

/// `participantRoleForOrder`
pub fn role(order: &Row, account: &str) -> Option<&'static str> {
    let sides = [
        ("buyer_account_id", "buyer"),
        ("seller_account_id", "seller"),
    ];
    let mut sides = sides.into_iter();
    let side = sides.find(|(column, _)| is(order.get(*column), account));
    side.map(|(_, role)| role)
}

/// `supportOrderLines`: the lines of the order whose amount is known.
fn lines(order: &Row) -> Result<Vec<Value>, Failed> {
    let of = |column: &str| list(order.get(column)).map_err(|_| rows::unread());
    let amounts = of("affected_line_amounts")?;
    let told = of("return_context")?.iter().filter_map(|line| {
        let mut amounts = amounts.iter();
        let amount = amounts.find(|one| same(one.get("lineId"), line.get("lineId")))?;
        Some(object(&[
            ("lineId", line.get("lineId")),
            ("itemTitle", line.get("itemTitle")),
            ("productSummary", line.get("productSummary")),
            ("quantity", line.get("quantity")),
            ("amount", amount.get("amount")),
            ("currencyCode", amount.get("currencyCode")),
        ]))
    });
    Ok(told.collect())
}

/// `GET /support-requests/orders/{orderId}`
pub async fn order(db: &Pool, id: &str, account: &str) -> Result<Answer, Failed> {
    let id = match named(id) {
        Ok(id) => id,
        Err(message) => return Ok(not_found(message)),
    };
    let order = rows::all(db, ORDER, &[Bind::Text(id)]).await?;
    let Some(order) = order.into_iter().next() else {
        return Ok(not_found(NOT_FOUND));
    };
    let Some(role) = role(&order, account) else {
        return Ok(not_found(NOT_THEIRS));
    };
    let open = rows::all(db, OPEN, &[Bind::Text(id)]).await?;
    let mut told = json!({
        "orderId": order.get("order_id"),
        "openedByRole": role,
        "status": order.get("status"),
        "totalAmount": order.get("total_amount"),
        "lines": lines(&order)?,
    });
    if let Some(open) = open.first() {
        told["existingOpenRequest"] = json!({
            "supportRequestId": open.get("support_request_id"),
            "displayReference": open.get("display_reference"),
            "flowType": open.get("flow_type"),
            "status": open.get("status"),
        });
    }
    Ok(Answer::ok(told))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_order_is_named_as_every_order_is() {
        assert_eq!(named(" ord_1 "), Ok("ord_1"));
        assert_eq!(named(" "), Err(NO_ORDER));
        assert_eq!(named("sup_1"), Err(NOT_AN_ORDER));
    }

    #[test]
    fn only_a_line_with_an_amount_can_be_named() {
        let order = json!({
            "buyer_account_id": "acc_b",
            "seller_account_id": "acc_s",
            "return_context": [
                { "lineId": "oli_1", "itemTitle": "One", "productSummary": null, "quantity": 2, "sku": "x" },
                { "lineId": "oli_2", "itemTitle": "Two", "quantity": 1 },
            ],
            "affected_line_amounts": [{ "lineId": "oli_1", "amount": "4.00", "currencyCode": "" }],
        });
        let order = order.as_object().unwrap();
        assert_eq!(
            json!(lines(order).unwrap()).to_string(),
            r#"[{"lineId":"oli_1","itemTitle":"One","productSummary":null,"quantity":2,"amount":"4.00","currencyCode":""}]"#
        );
        assert_eq!(role(order, "acc_b"), Some("buyer"));
        assert_eq!(role(order, "acc_s"), Some("seller"));
        assert_eq!(role(order, "acc_other"), None);
    }
}

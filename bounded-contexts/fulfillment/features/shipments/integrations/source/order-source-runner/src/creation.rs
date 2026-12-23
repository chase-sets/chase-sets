//! The `fulfillment.shipment.created` payload `CreateShipment` decides for an
//! order that is ready: its addresses, plan and lines as the domain normalizes
//! them.
use crate::{Stop, shipment::iso_text};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

type Fields = Map<String, Value>;

/// The payload for the order's stored row and lines, each line with the id made
/// for it.
pub fn payload(
    shipment: &str,
    order: &Fields,
    lines: &[(String, Fields)],
    at: Option<&Value>,
) -> Result<Value, Stop> {
    let of = |name: &str| order.get(name);
    let option = required(of("shipping_option"))?;
    let destination = address(of("shipping_destination_snapshot"))?;
    let origin = address(of("shipping_origin_snapshot"))?;
    if lines.is_empty() {
        return Err(Stop::Poison);
    }
    let lines = lines
        .iter()
        .map(|(id, stored)| line(id, stored))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({
        "shipmentId": shipment,
        "orderId": of("order_id"),
        "buyerAccountId": of("buyer_account_id"),
        "sellerAccountId": of("seller_account_id"),
        "shippingOption": option,
        "shippingDestinationSnapshot": destination,
        "shippingOriginSnapshot": origin,
        "shippingPlanSnapshot": package_plan(of("shipping_plan_snapshot")),
        "lines": lines,
        "createdAt": iso_text(at)?,
    }))
}

/// A plan with at least one package, or null.
fn package_plan(stored: Option<&Value>) -> Value {
    stored
        .filter(|plan| {
            plan.get("packages")
                .and_then(Value::as_array)
                .is_some_and(|packages| !packages.is_empty())
        })
        .cloned()
        .unwrap_or(Value::Null)
}

fn line(id: &str, stored: &Fields) -> Result<Value, Stop> {
    let of = |name: &str| stored.get(name);
    let quantity = of("quantity").and_then(Value::as_i64);
    let quantity = quantity.filter(|n| *n > 0).ok_or(Stop::Poison)?;
    Ok(json!({
        "lineId": id,
        "orderLineId": required(of("order_line_id"))?,
        "catalogItemId": required(of("catalog_catalog_item_id"))?,
        "productId": required(of("product_id"))?,
        "itemTitle": required(of("item_title"))?,
        "itemSubtitle": optional(of("item_subtitle")),
        "productSummary": optional(of("product_summary")),
        "quantity": quantity,
        "packingConfirmedQuantity": 0,
        "packingConfirmedAt": null,
    }))
}

/// A text once trimmed, or null for a blank one and for any other value.
fn optional(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(js::trim)
        .filter(|text| !text.is_empty())
}

/// The same, where a missing one throws.
fn required(value: Option<&Value>) -> Result<&str, Stop> {
    optional(value).ok_or(Stop::Poison)
}

/// `normalizeAddressSnapshot`. A value that is not an object has no member.
pub fn address(stored: Option<&Value>) -> Result<Value, Stop> {
    let of = |name: &str| stored.and_then(|stored| stored.get(name));
    Ok(json!({
        "name": required(of("name"))?,
        "company": optional(of("company")),
        "line1": required(of("line1"))?,
        "line2": optional(of("line2")),
        "city": required(of("city"))?,
        "state": required(of("state"))?,
        "postalCode": required(of("postalCode"))?,
        // `String.prototype.toUpperCase`, whose full mapping Rust shares.
        "country": required(of("country"))?.to_uppercase(),
        "phone": optional(of("phone")),
        "email": optional(of("email")),
        "verification": verification(of("verification"))?,
    }))
}

fn verification(stored: Option<&Value>) -> Result<Value, Stop> {
    let of = |name: &str| stored.and_then(|stored| stored.get(name));
    let known = |name: &str, allowed: &[&str]| {
        of(name)
            .and_then(Value::as_str)
            .filter(|text| allowed.contains(text))
    };
    let statuses = ["verified", "corrected", "unverified", "undeliverable"];
    let Some(status) = known("status", &statuses) else {
        return Ok(Value::Null);
    };
    let mut out = Map::new();
    let mut put = |name: &str, value: Value| out.insert(name.to_owned(), value);
    put("status", status.into());
    put(
        "source",
        optional(of("source")).unwrap_or("unknown").into(),
    );
    put(
        "checkedAt",
        optional(of("checkedAt"))
            .unwrap_or("1970-01-01T00:00:00.000Z")
            .into(),
    );
    let decisions = [
        "accepted-suggested",
        "kept-original",
        "provider-unavailable",
    ];
    if let Some(decision) = known("buyerDecision", &decisions) {
        put("buyerDecision", decision.into());
    }
    if let Some(suggested) = of("suggestedAddress").filter(|v| v.is_object() || v.is_array()) {
        let mut suggested = address(Some(suggested))?;
        if let Some(fields) = suggested.as_object_mut() {
            fields.remove("verification");
        }
        put("suggestedAddress", suggested);
    }
    let messages: Vec<&str> = of("messages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|message| optional(Some(message)))
        .collect();
    if !messages.is_empty() {
        put("messages", messages.into());
    }
    Ok(Value::Object(out))
}
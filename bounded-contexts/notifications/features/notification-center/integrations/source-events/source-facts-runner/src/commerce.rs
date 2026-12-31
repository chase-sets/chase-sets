//! The commerce facts: `projectSourceEventToNotification` and the mappers of
//! `notification-intents.ts`.
use crate::copy::t;
use crate::message::{Channel, Message, email, object, text, web};
use crate::value::{Js, Stop, data, encode_query, link, member, reference, trimmed, truthy};
use crate::{AVAILABILITY_ENABLED, DELIVERED, DISPATCHED, ORDER_CANCELLED, ORDER_CREATED};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value};

pub const COMMERCE: &str = "commerce";
pub const OPERATIONAL: &str = "operational";
pub const ORDER_CRITICAL: &str = "order-critical";

/// Every template's version but a follow-up's own.
pub(crate) fn version() -> Js {
    Js::count(1)
}

pub fn order_created(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let address = shipping_email(data)?;
    let order = linked(data.get("orderId"), "orderId")?;
    let href = link("/account/purchases/", &order, "orderId")?;
    let buyer = Js::read(data.get("buyerAccountId"), "buyerAccountId")?;
    let total = Js::read(data.get("totalAmount"), "totalAmount")?;
    let order_reference = reference(&order);
    let mut messages = vec![Message {
        message_type: ORDER_CREATED,
        criticality: COMMERCE,
        category: None,
        recipient: buyer.clone(),
        title: format!("Order {} confirmed", order_reference.render()),
        body: format!("Your order total is {}.", total.render()),
        template_id: "order_confirmed",
        template_version: version(),
        template_data: object(&[
            ("orderReference", order_reference.json()),
            ("orderTotal", total.json()),
        ]),
        channels: email_then_web(address, &buyer, &href),
        key: format!("notifications:ordering:order_created:{}", order.render()),
        href: Some(href),
        actor: buyer,
    }];
    let requests = match data.get("reservationRequests") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(requests)) => requests,
        // An empty text holds no request. Another's characters have no seller
        // to trim, and nothing else can be iterated.
        Some(Value::String(text)) if text.is_empty() => &[][..],
        Some(_) => return Err(Stop::Poison("reservationRequests")),
    };
    for stock in by_seller(requests.iter())? {
        messages.push(stock_message(&order, &stock, &COMMITTED)?);
    }
    Ok(messages)
}

pub fn order_cancelled(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let order = data.get("orderId");
    let requests = match data.get("reservationRequests") {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(requests)) => requests,
        // Nothing but a list has a `filter` to call.
        Some(_) => return Err(Stop::Poison("reservationRequests")),
    };
    // `releasedStockRequests`: what held stock, or had it back already.
    let mut released = Vec::new();
    for request in requests {
        let named = |name| member(Some(request), name, "reservationRequests");
        let status = named("status")?.and_then(Value::as_str);
        if truthy(named("holdId")?) || matches!(status, Some("confirmed" | "released")) {
            released.push(request);
        }
    }
    let reason = data.get("reason").and_then(Value::as_str);
    let returned = if reason == Some("payment-deadline") {
        &RETURNED_AT_DEADLINE
    } else {
        &RETURNED
    };
    let mut messages = Vec::new();
    for stock in by_seller(released.into_iter())? {
        messages.push(stock_message(&linked(order, "orderId")?, &stock, returned)?);
    }
    let (Some(buyer), Some(status)) = (
        data.get("buyerAccountId")
            .and_then(Value::as_str)
            .filter(|buyer| !js::trim(buyer).is_empty()),
        data.get("statusBeforeCancellation").and_then(Value::as_str),
    ) else {
        return Ok(messages);
    };
    let order = linked(order, "orderId")?;
    let href = link("/account/purchases/", &order, "orderId")?;
    let buyer = Js::text(buyer);
    let order_reference = reference(&order);
    let headline = t(
        "notifications.intents.orderCancelled.title",
        &[("orderReference", &order_reference)],
    );
    let money_line = t(
        match status {
            "pending-reservation" => "notifications.intents.orderCancelled.body.pendingReservation",
            "pending-payment" | "ready-for-fulfillment" => {
                "notifications.intents.orderCancelled.body.paymentDetails"
            }
            _ => "notifications.intents.orderCancelled.body.unknown",
        },
        &[],
    );
    let mut channels = vec![web(&buyer, Some(&href))];
    let address = data
        .get("buyerEmail")
        .and_then(Value::as_str)
        .map(js::trim)
        .filter(|address| !address.is_empty() && reason != Some("buyer-cancelled"));
    if let Some(address) = address {
        channels.push(email(address, &[]));
    }
    messages.push(Message {
        message_type: ORDER_CANCELLED,
        criticality: COMMERCE,
        category: Some(ORDER_CRITICAL),
        recipient: buyer.clone(),
        template_id: "order_cancelled",
        template_version: version(),
        template_data: object(&[
            ("orderReference", order_reference.json()),
            ("headline", Some(text(&headline))),
            ("moneyLine", Some(text(&money_line))),
            ("purchaseHref", Some(text(&href))),
        ]),
        title: headline,
        body: money_line,
        channels,
        key: format!("notifications:ordering:order_cancelled:{}", order.render()),
        href: Some(href),
        actor: buyer,
    });
    Ok(messages)
}

pub fn delivered(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let address = shipping_email(data)?;
    let shipment = linked(data.get("shipmentId"), "shipmentId")?;
    let href = link("/account/shipments/", &shipment, "shipmentId")?;
    let order = Js::read(data.get("orderId"), "orderId")?;
    let buyer = Js::read(data.get("buyerAccountId"), "buyerAccountId")?;
    let tracking =
        Js::read(data.get("trackingIdentifier"), "trackingIdentifier")?.or(shipment.clone());
    let order_reference = reference(&order);
    let shipment_reference = reference(&shipment);
    Ok(vec![Message {
        message_type: DELIVERED,
        criticality: OPERATIONAL,
        category: None,
        recipient: buyer.clone(),
        title: format!(
            "Shipment {} delivered for order {}",
            shipment_reference.render(),
            order_reference.render()
        ),
        body: format!("Tracking {} is marked delivered.", tracking.render()),
        template_id: "shipment_delivered",
        template_version: version(),
        template_data: object(&[
            ("orderReference", order_reference.json()),
            ("shipmentReference", shipment_reference.json()),
            ("trackingNumber", tracking.json()),
            ("shipmentId", shipment.json()),
        ]),
        channels: email_then_web(address, &buyer, &href),
        key: format!(
            "notifications:fulfillment:shipment_delivered:{}:{}",
            order.render(),
            tracking.render()
        ),
        href: Some(href),
        actor: buyer,
    }])
}

/// `classifyShipmentDispatchedPayload`: a fact without all four routing values
/// notifies nobody.
pub fn dispatched(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let id = |name| {
        data.get(name)
            .and_then(Value::as_str)
            .filter(|id| !js::trim(id).is_empty())
    };
    let tracking = match data.get("trackingIdentifier") {
        Some(Value::String(tracking)) => {
            Some(js::trim(tracking)).filter(|tracking| !tracking.is_empty())
        }
        Some(Value::Null) => None,
        _ => return Ok(Vec::new()),
    };
    let (Some(order), Some(buyer), Some(_)) =
        (id("orderId"), id("buyerAccountId"), id("sellerAccountId"))
    else {
        return Ok(Vec::new());
    };
    let shipment = linked(data.get("shipmentId"), "shipmentId")?;
    let href = link("/account/shipments/", &shipment, "shipmentId")?;
    let buyer = Js::text(buyer);
    let tracking = tracking.map_or(Js::NULL, Js::text);
    Ok(vec![Message {
        message_type: DISPATCHED,
        criticality: COMMERCE,
        category: Some(ORDER_CRITICAL),
        recipient: buyer.clone(),
        title: t("notifications.intents.shipmentDispatched.title", &[]),
        body: if tracking.nullish() {
            t(
                "notifications.intents.shipmentDispatched.body.trackingless",
                &[],
            )
        } else {
            t(
                "notifications.intents.shipmentDispatched.body.tracked",
                &[("trackingIdentifier", &tracking)],
            )
        },
        template_id: "shipment_dispatched",
        template_version: version(),
        template_data: object(&[
            ("shipmentId", shipment.json()),
            ("orderId", Some(text(order))),
            ("trackingIdentifier", tracking.json()),
            ("shipmentHref", Some(text(&href))),
        ]),
        channels: vec![web(&buyer, Some(&href))],
        key: format!("notifications:fulfillment:shipment_dispatched:{}", row.id),
        href: Some(href),
        actor: buyer,
    }])
}

pub fn hold_consumed(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let seller = present(data.get("sellerAccountId")).or_else(|| present(data.get("accountId")));
    let order = present(data.get("orderId")).or_else(|| {
        data.get("sourceRef")
            .and_then(|source| present(source.get("orderId")))
    });
    if !truthy(seller) || !truthy(order) {
        return Ok(Vec::new());
    }
    let order = linked(order, "orderId")?;
    let order_href = link("/account/sales/", &order, "orderId")?;
    let item = linked(data.get("itemId"), "itemId")?.or(Js::NULL);
    let ledger = ledger_href(&item, "hold-consumed")?;
    let seller = Js::read(seller, "sellerAccountId")?;
    let quantity = Js::read(data.get("quantity"), "quantity")?.or(Js::count(1));
    let shipment = Js::read(data.get("shipmentId"), "shipmentId")?.or(Js::NULL);
    let lines = Js::count(1);
    Ok(vec![seller_message(Seller {
        account: &seller,
        message_type: "inventory.sale-recorded",
        criticality: OPERATIONAL,
        title: t(
            "notifications.intents.saleRecorded.title",
            &[("orderReference", &reference(&order))],
        ),
        body: t(
            "notifications.intents.saleRecorded.body",
            &[("quantity", &quantity), ("lineCount", &lines)],
        ),
        template_id: "seller_sale_recorded",
        template_data: object(&[
            ("orderId", order.json()),
            ("shipmentId", shipment.json()),
            ("lineCount", lines.json()),
            ("totalQuantity", quantity.json()),
            ("itemId", item.json()),
            ("itemLedgerHref", ledger.json()),
            ("orderHref", Some(text(&order_href))),
        ]),
        key: format!(
            "notifications:inventory:sale_recorded:{}:{}",
            order.render(),
            seller.render()
        ),
        href: order_href,
    })])
}

pub fn restock_pending(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let seller = present(data.get("sellerAccountId")).or_else(|| present(data.get("accountId")));
    let (order, item) = (data.get("orderId"), data.get("itemId"));
    if !truthy(seller) || !truthy(order) || !truthy(item) {
        return Ok(Vec::new());
    }
    let order = linked(order, "orderId")?;
    let order_href = link("/account/sales/", &order, "orderId")?;
    let item = linked(item, "itemId")?;
    let ledger = ledger_href(&item, "hold-consumed")?;
    let seller = Js::read(seller, "sellerAccountId")?;
    let decision = Js::read(data.get("decisionId"), "decisionId")?.or(Js::NULL);
    let quantity = Js::read(data.get("quantity"), "quantity")?.or(Js::count(1));
    let subject = if decision.nullish() {
        format!("{}:{}", order.render(), item.render())
    } else {
        decision.render()
    };
    Ok(vec![seller_message(Seller {
        account: &seller,
        message_type: "inventory.restock-decision-pending",
        criticality: COMMERCE,
        title: t(
            "notifications.intents.restockDecisionPending.title",
            &[("orderReference", &reference(&order))],
        ),
        body: t(
            "notifications.intents.restockDecisionPending.body",
            &[("quantity", &quantity)],
        ),
        template_id: "seller_restock_decision_pending",
        template_data: object(&[
            ("orderId", order.json()),
            ("decisionId", decision.json()),
            ("quantity", quantity.json()),
            ("itemId", item.json()),
            ("itemLedgerHref", ledger.json()),
            ("orderHref", Some(text(&order_href))),
        ]),
        key: format!(
            "notifications:inventory:restock_decision_pending:{subject}:{}",
            seller.render()
        ),
        href: ledger.render(),
    })])
}

/// Only the auto-resume sweep's restore notifies.
pub fn availability_enabled(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    if data.get("enabledBy").and_then(Value::as_str) != Some("scheduled") {
        return Ok(Vec::new());
    }
    let seller = Js::read(data.get("accountId"), "accountId")?;
    let restored = Js::read(data.get("enabledAt"), "enabledAt")?;
    let href = "/account/listings".to_owned();
    Ok(vec![seller_message(Seller {
        account: &seller,
        message_type: AVAILABILITY_ENABLED,
        criticality: OPERATIONAL,
        title: t(
            "notifications.intents.sellerAvailabilityRestored.title",
            &[],
        ),
        body: t("notifications.intents.sellerAvailabilityRestored.body", &[]),
        template_id: "seller_availability_restored",
        template_data: object(&[
            ("restoredAt", restored.json()),
            ("actionHref", Some(text(&href))),
        ]),
        key: format!(
            "notifications:marketplace:seller_availability_restored:{}:{}",
            seller.render(),
            restored.render()
        ),
        href,
    })])
}

pub fn payout_readiness(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let blocking: Vec<&Value> = match data.get("missingRequirements") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(missing)) => missing.iter().filter(|m| truthy(Some(m))).collect(),
        // Nothing but a list has a `filter` to call.
        Some(_) => return Err(Stop::Poison("missingRequirements")),
    };
    let status = |name| data.get(name).and_then(Value::as_str);
    if status("previousStatus") != Some("ready") || status("status") == Some("ready") {
        return Ok(Vec::new());
    }
    let reason = match trimmed(data.get("disabledReason"), "disabledReason")? {
        Some(reason) => reason.to_owned(),
        None if blocking.is_empty() => return Ok(Vec::new()),
        None => {
            let named = blocking
                .into_iter()
                .map(|m| Ok(Js::read(Some(m), "missingRequirements")?.render()))
                .collect::<Result<Vec<_>, Stop>>()?;
            format!("Required information: {}", named.join(", "))
        }
    };
    let address = trimmed(data.get("contactEmail"), "contactEmail")?;
    let seller = Js::read(data.get("accountId"), "accountId")?;
    let deadline = Js::read(data.get("requirementsDeadline"), "requirementsDeadline")?.or(Js::NULL);
    let href = "/account/payouts/setup".to_owned();
    let title = t("notifications.intents.payoutReadinessRegression.title", &[]);
    let none = Js::text(t(
        "notifications.intents.payoutReadinessRegression.noDeadline",
        &[],
    ));
    let template = "seller_payout_readiness_regression";
    let mut channels = Vec::new();
    if let Some(address) = address {
        let template_data = object(&[
            ("reason", Some(text(&reason))),
            ("deadline", deadline.json()),
        ]);
        channels.push(email(
            address,
            &[
                ("subject", Some(text(&title))),
                ("templateId", Some(text(template))),
                ("templateVersion", version().json()),
                ("templateData", Some(template_data)),
            ],
        ));
    }
    channels.push(web(&seller, Some(&href)));
    Ok(vec![Message {
        message_type: "settlement.payout-readiness.regressed",
        criticality: COMMERCE,
        category: Some(ORDER_CRITICAL),
        recipient: seller.clone(),
        title,
        body: t(
            "notifications.intents.payoutReadinessRegression.body",
            &[
                ("reason", &Js::text(reason.as_str())),
                (
                    "deadline",
                    if deadline.nullish() { &none } else { &deadline },
                ),
            ],
        ),
        template_id: template,
        template_version: version(),
        template_data: object(&[
            ("reason", Some(text(&reason))),
            ("deadline", deadline.json()),
            ("actionHref", Some(text(&href))),
        ]),
        channels,
        key: format!(
            "notifications:settlement:payout_readiness_regression:{}:{}",
            seller.render(),
            row.id
        ),
        href: Some(href),
        actor: seller,
    }])
}

/// What one seller committed to an order, or has back from it.
#[derive(Debug, PartialEq)]
struct Stock {
    seller: Js,
    item: Js,
    lines: usize,
    quantity: f64,
}

/// `stockCommitmentsBySeller`: each seller's lines, in the order the sellers
/// first appear.
fn by_seller<'a>(requests: impl Iterator<Item = &'a Value>) -> Result<Vec<Stock>, Stop> {
    let mut sellers: Vec<Stock> = Vec::new();
    for request in requests {
        let seller = match member(Some(request), "sellerAccountId", "reservationRequests")? {
            Some(Value::String(seller)) => js::trim(seller),
            // Nothing but a string has a `trim` to call.
            _ => return Err(Stop::Poison("sellerAccountId")),
        };
        if seller.is_empty() {
            continue;
        }
        let quantity = match request.get("quantity") {
            // Undefined is not below or equal to zero.
            None => f64::NAN,
            Some(Value::Null) => 0.0,
            Some(Value::Number(n)) => n.as_f64().ok_or(Stop::Unported("quantity"))?,
            Some(_) => return Err(Stop::Unported("quantity")),
        };
        if quantity <= 0.0 {
            continue;
        }
        let item = || Ok(linked(request.get("inventoryItemId"), "inventoryItemId")?.or(Js::NULL));
        let seller = Js::text(seller);
        if let Some(stock) = sellers.iter_mut().find(|stock| stock.seller == seller) {
            if stock.item.nullish() {
                stock.item = item()?;
            }
            stock.lines += 1;
            stock.quantity += quantity;
        } else {
            sellers.push(Stock {
                item: item()?,
                seller,
                lines: 1,
                quantity,
            });
        }
    }
    Ok(sellers)
}

/// What a stock message says of its stock.
struct StockCopy {
    message_type: &'static str,
    template_id: &'static str,
    subject: &'static str,
    ledger_kind: &'static str,
    title: &'static str,
    body: &'static str,
    release_reason: Option<&'static str>,
}

const COMMITTED: StockCopy = StockCopy {
    message_type: "inventory.stock-committed",
    template_id: "seller_stock_committed",
    subject: "stock_committed",
    ledger_kind: "hold-placed",
    title: "notifications.intents.stockCommitted.title",
    body: "notifications.intents.stockCommitted.body",
    release_reason: None,
};
const RETURNED: StockCopy = StockCopy {
    message_type: "inventory.stock-returned",
    template_id: "seller_stock_returned",
    subject: "stock_returned",
    ledger_kind: "hold-released",
    title: "notifications.intents.stockReturned.title",
    body: "notifications.intents.stockReturned.body.orderCancelled",
    release_reason: Some("order-cancelled"),
};
const RETURNED_AT_DEADLINE: StockCopy = StockCopy {
    body: "notifications.intents.stockReturned.body.paymentDeadline",
    release_reason: Some("payment-deadline"),
    ..RETURNED
};

fn stock_message(order: &Js, stock: &Stock, copy: &StockCopy) -> Result<Message, Stop> {
    let order_href = link("/account/sales/", order, "orderId")?;
    let ledger = ledger_href(&stock.item, copy.ledger_kind)?;
    let lines = Js::count(stock.lines);
    let quantity = Js::sum(stock.quantity, "quantity")?;
    Ok(seller_message(Seller {
        account: &stock.seller,
        message_type: copy.message_type,
        criticality: COMMERCE,
        title: t(copy.title, &[("orderReference", &reference(order))]),
        body: t(copy.body, &[("quantity", &quantity), ("lineCount", &lines)]),
        template_id: copy.template_id,
        template_data: object(&[
            ("orderId", order.json()),
            ("lineCount", lines.json()),
            ("totalQuantity", quantity.json()),
            ("releaseReason", copy.release_reason.map(text)),
            ("itemId", stock.item.json()),
            ("itemLedgerHref", ledger.json()),
            ("orderHref", Some(text(&order_href))),
        ]),
        key: format!(
            "notifications:inventory:{}:{}:{}",
            copy.subject,
            order.render(),
            stock.seller.render()
        ),
        href: order_href,
    }))
}

pub(crate) struct Seller<'a> {
    pub account: &'a Js,
    pub message_type: &'static str,
    pub criticality: &'static str,
    pub title: String,
    pub body: String,
    pub href: String,
    pub template_id: &'static str,
    pub template_data: String,
    pub key: String,
}

/// `sellerWebNotification`.
pub(crate) fn seller_message(seller: Seller<'_>) -> Message {
    Message {
        message_type: seller.message_type,
        criticality: seller.criticality,
        category: None,
        recipient: seller.account.clone(),
        title: seller.title,
        body: seller.body,
        template_id: seller.template_id,
        template_version: version(),
        template_data: seller.template_data,
        channels: vec![web(seller.account, Some(&seller.href))],
        key: seller.key,
        href: Some(seller.href),
        actor: seller.account.clone(),
    }
}

/// `itemLedgerHrefFor`, or null for a falsy item.
fn ledger_href(item: &Js, kind: &str) -> Result<Js, Stop> {
    if !item.truthy() {
        return Ok(Js::NULL);
    }
    let page = link("/account/inventory/items/", item, "itemId")?;
    Ok(Js::text(format!(
        "{page}?ledgerKind={}",
        encode_query(kind)
    )))
}

fn email_then_web(address: Option<&str>, account: &Js, href: &str) -> Vec<Channel> {
    let mut channels: Vec<Channel> = address.map(|a| email(a, &[])).into_iter().collect();
    channels.push(web(account, Some(href)));
    channels
}

/// `data.shippingDestinationSnapshot.email?.trim()`.
fn shipping_email(data: &Map<String, Value>) -> Result<Option<&str>, Stop> {
    let snapshot = data.get("shippingDestinationSnapshot");
    let address = member(snapshot, "email", "shippingDestinationSnapshot")?;
    trimmed(address, "email")
}

/// An id a page is linked by. The link builder throws on an array or object,
/// so one quarantines where another value would stall.
pub(crate) fn linked(value: Option<&Value>, name: &'static str) -> Result<Js, Stop> {
    Js::read(value, name).map_err(|_| Stop::Poison(name))
}

/// `value ?? undefined`.
fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

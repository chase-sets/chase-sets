//! The leased Auth group that queues an order update for each agent platform a
//! buyer has linked: an order created or cancelled, its shipment dispatched or
//! delivered, and its refund. Its three subscriptions run under the group's one
//! lease, with the group's recovery, which keeps every row, and the operator's
//! blocked-stream retry of any member. The worker's dispatcher signs and sends
//! what is queued here. No bootstrap, wake, readiness or serving change. See
//! the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "auth-agent-order-webhook-projection";
pub const LEASE: &str = "projection-group:auth.auth-agent-order-webhook-projection";
pub const OWNED_TABLES: &[&str] = &["identity_agent_webhook_deliveries"];

pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const DELIVERED: &str = "fulfillment.shipment.delivered";
pub const REFUNDED: &str = "payments.refund-issued";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        // The manifest gives the three subscriptions one name.
        subscription: "auth.agent-order-webhook-projection",
        projection: PROJECTION,
        source,
        target: "auth",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "agent order webhook mutation rejected",
        interrupted: "agent order webhook transaction interrupted",
    }
}

pub const ORDERING: Replay = replay(
    "ordering",
    "auth-agent-order-webhook-projection:ordering:v1",
    &[ORDER_CREATED, ORDER_CANCELLED],
);
pub const ORDERING_ORDER: u32 = 40;
pub const FULFILLMENT: Replay = replay(
    "fulfillment",
    "auth-agent-order-webhook-projection:fulfillment:v1",
    &[DISPATCHED, DELIVERED],
);
pub const FULFILLMENT_ORDER: u32 = 50;
pub const PAYMENTS: Replay = replay(
    "payments",
    "auth-agent-order-webhook-projection:payments:v1",
    &[REFUNDED],
);
pub const PAYMENTS_ORDER: u32 = 60;

/// The group's subscriptions in the order it runs them.
pub const REPLAYS: [(Replay, u32); 3] = [
    (ORDERING, ORDERING_ORDER),
    (FULFILLMENT, FULFILLMENT_ORDER),
    (PAYMENTS, PAYMENTS_ORDER),
];

/// The contexts a fact's buyer, the order of a dispatch that names its shipment
/// alone, and the buyer's platforms are read from.
pub const READS: &[&str] = &["ordering", "fulfillment", "identity"];

/// `AGENT_ORDER_UPDATE_TYPE` and `AGENT_ORDER_UPDATE_SPEC_VERSION`.
pub const UPDATE_TYPE: &str = "order.updated";
pub const SPEC_VERSION: &str = "ucp.order-update.2026-04-17";
/// `AGENT_WEBHOOK_ORDER_SCOPE`: what a buyer grants a platform to be told.
pub const ORDER_SCOPE: &str = "dev.ucp.shopping.order:read";
/// The most grants one delivery may rest on. The incumbent's fence refuses a
/// longer list, and then queues nothing.
pub const GRANT_LIMIT: usize = 500;

/// Whether any platform could be told anything.
pub const LISTENED: &str = "SELECT EXISTS (SELECT FROM identity_ucp_oauth_clients \
    WHERE webhook_callback_url IS NOT NULL AND webhook_signing_secret IS NOT NULL)";
/// `readShipmentOrderId`: the order the shipment's own first event names.
pub const SHIPMENT_ORDER: &str = "SELECT payload->>'orderId' FROM event_store_events \
    WHERE stream_id = 'fulfillment.shipment-' || $1::text AND stream_version = 1 \
    AND event_type = 'fulfillment.shipment.created' \
    AND jsonb_typeof(payload->'orderId') = 'string' AND payload->>'orderId' <> ''";
/// `readOrderBuyer` of each order: the buyer its own first event names.
pub const BUYERS: &str = "SELECT asked.order_id, created.payload->>'buyerAccountId' \
    FROM unnest($1::text[]) AS asked(order_id) JOIN event_store_events AS created \
    ON created.stream_id = 'ordering.order-' || asked.order_id AND created.stream_version = 1 \
    WHERE created.event_type = 'ordering.order.created' \
    AND jsonb_typeof(created.payload->'buyerAccountId') = 'string' \
    AND created.payload->>'buyerAccountId' <> ''";
/// The active grants that let a platform be told of an account's orders.
pub const GRANTS: &str = "SELECT account_id, client_id, authorization_id \
    FROM identity_linked_platform_authorizations \
    WHERE account_id = ANY($1::text[]) AND status = 'active' AND scopes ? $2::text \
    ORDER BY authorization_id";
/// The platforms among `$1` that can be told, in the order they are queued.
pub const CALLBACKS: &str = "SELECT client_id, webhook_callback_url FROM identity_ucp_oauth_clients \
    WHERE client_id = ANY($1::text[]) AND webhook_callback_url IS NOT NULL \
    AND webhook_signing_secret IS NOT NULL ORDER BY client_id";
/// `enqueueDelivery`, whose attempt limit is `DEFAULT_MAX_ATTEMPTS`.
pub const ENQUEUE: &str = "INSERT INTO identity_agent_webhook_deliveries \
    (delivery_id, idempotency_key, client_id, account_id, callback_url, source_event_id, event_type, \
    order_id, order_status, payload_json, status, attempt_count, max_attempts, next_attempt_at, \
    created_at, updated_at, grant_ids) \
    VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 0, 8, $10::text::timestamptz, \
    $10::text::timestamptz, $10::text::timestamptz, $11::text::jsonb) \
    ON CONFLICT (idempotency_key) DO NOTHING";

/// A fact this port does not queue.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison(&'static str),
    /// A value the incumbent carries on in a way this port does not evaluate.
    /// The group stalls until an operator hands the fact over.
    Unported(&'static str),
}

/// Whom a fact is about, before anybody is asked for what it leaves out.
#[derive(Debug, PartialEq, Eq)]
pub enum About {
    /// Every order it touches. A refund may span several.
    Orders(Vec<String>),
    /// An older dispatch names its shipment alone. Fulfillment knows its order.
    Shipment(String),
}

/// What a fact tells its buyer's platforms.
#[derive(Debug, PartialEq, Eq)]
pub struct Update {
    pub status: &'static str,
    pub about: About,
    /// The buyer the fact names. Ordering is asked for one it does not name.
    pub buyer: Option<String>,
    /// The member the update leaves out where the fact has none.
    id: Option<&'static str>,
    /// The members the update holds as null where the fact has none.
    rest: &'static [&'static str],
}

fn data(row: &Fact) -> Result<&Map<String, Value>, Stop> {
    row.payload.as_object().ok_or(Stop::Data)
}

/// The text a member holds, or none where JavaScript reads it as false.
fn text(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => Ok(None),
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone()).filter(|text| !text.is_empty())),
        Some(_) => Err(Stop::Unported(name)),
    }
}

type Route = Option<(About, Option<String>)>;

/// `data.orderId`, and `data.buyerAccountId ?? null` where the fact carries it.
/// A buyer that is there but blank is nobody.
fn order(data: &Map<String, Value>, names_buyer: bool) -> Result<Route, Stop> {
    let Some(order) = text(data.get("orderId"), "orderId")? else {
        return Ok(None);
    };
    let buyer = match data.get("buyerAccountId") {
        Some(value) if names_buyer && !value.is_null() => {
            let Some(buyer) = text(Some(value), "buyerAccountId")? else {
                return Ok(None);
            };
            Some(buyer)
        }
        _ => None,
    };
    Ok(Some((About::Orders(vec![order]), buyer)))
}

/// `classifyShipmentDispatchedPayload`: the four members that route a dispatch
/// count together or not at all.
fn dispatch(data: &Map<String, Value>) -> Route {
    let routing = [
        "orderId",
        "buyerAccountId",
        "sellerAccountId",
        "trackingIdentifier",
    ]
    .map(|name| data.get(name));
    let named = |value: Option<&Value>| {
        let text = value.and_then(Value::as_str);
        text.filter(|text| !text.is_empty()).map(str::to_owned)
    };
    if routing.iter().all(Option::is_none) {
        // A dispatch that names no shipment either is of no order.
        return named(data.get("shipmentId")).map(|id| (About::Shipment(id), None));
    }
    let [order, buyer, seller, tracking] = routing;
    let (order, buyer, _) = (named(order)?, named(buyer)?, named(seller)?);
    matches!(tracking, Some(Value::String(_) | Value::Null))
        .then_some((About::Orders(vec![order]), Some(buyer)))
}

/// `(data.orderIds ?? []).filter(...)`: the ids that are texts and not empty.
fn refund(data: &Map<String, Value>) -> Result<Route, Stop> {
    let ids = match data.get("orderIds") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Array(ids)) => ids,
        // Nothing but a list has a `filter` to call.
        Some(_) => return Err(Stop::Poison("orderIds")),
    };
    let orders: Vec<String> = ids
        .iter()
        .filter_map(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect();
    Ok((!orders.is_empty()).then_some((About::Orders(orders), None)))
}

/// `mapOrderLifecycleEventToOrderUpdate`. None: the fact tells nobody.
pub fn update(row: &Fact) -> Result<Option<Update>, Stop> {
    let data = data(row)?;
    let (route, status, id, rest): (Route, _, _, &'static [&'static str]) = match row.kind.as_str()
    {
        ORDER_CREATED => (
            order(data, true)?,
            "created",
            None,
            &["totalAmount", "sellerAccountId"],
        ),
        ORDER_CANCELLED => (
            order(data, false)?,
            "cancelled",
            None,
            &["reason", "cancelledAt"],
        ),
        DISPATCHED => (
            dispatch(data),
            "shipped",
            Some("shipmentId"),
            &["dispatchedAt"],
        ),
        DELIVERED => (
            order(data, true)?,
            "delivered",
            Some("shipmentId"),
            &["trackingIdentifier", "deliveredAt"],
        ),
        REFUNDED => (
            refund(data)?,
            "refunded",
            Some("refundId"),
            &["amount", "currencyCode", "issuedAt"],
        ),
        _ => return Ok(None),
    };
    Ok(route.map(|(about, buyer)| Update {
        status,
        about,
        buyer,
        id,
        rest,
    }))
}

fn quoted(text: &str) -> String {
    js::stringify(&Value::from(text))
}

/// One member of the update's `data`. A list or an object would keep
/// JavaScript's member order, which a parsed value does not carry, and no
/// producer records a number or a flag here.
fn member(name: &'static str, value: &Value) -> Result<String, Stop> {
    match value {
        Value::Null | Value::String(_) => Ok(format!("{}:{}", quoted(name), js::stringify(value))),
        _ => Err(Stop::Unported(name)),
    }
}

impl Update {
    /// `JSON.stringify(buildPayload(orderId))`: the body that is signed and sent.
    pub fn body(&self, row: &Fact, order: &str) -> Result<String, Stop> {
        let data = data(row)?;
        let id = self.id.and_then(|name| Some((name, data.get(name)?)));
        let rest = self
            .rest
            .iter()
            .map(|name| (*name, data.get(*name).unwrap_or(&Value::Null)));
        let members: Vec<String> = id
            .into_iter()
            .chain(rest)
            .map(|(name, value)| member(name, value))
            .collect::<Result<_, _>>()?;
        Ok(format!(
            r#"{{"type":{},"specVersion":{},"order":{{"id":{},"status":{}}},"data":{{{}}},"occurredAt":{},"sourceEventId":{}}}"#,
            quoted(UPDATE_TYPE),
            quoted(SPEC_VERSION),
            quoted(order),
            quoted(self.status),
            members.join(","),
            quoted(&row.occurred_at),
            quoted(&row.id),
        ))
    }
}

/// One active grant, as Identity holds it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    pub account: String,
    pub client: String,
    pub id: String,
}

/// The grants a delivery to `client` about `account` rests on, in the order
/// they were read. None: nothing is queued.
pub fn resting_on<'a>(grants: &'a [Grant], account: &str, client: &str) -> Option<Vec<&'a str>> {
    let ids: Vec<&str> = grants
        .iter()
        .filter(|grant| grant.account == account && grant.client == client)
        .map(|grant| grant.id.as_str())
        .collect();
    (1..=GRANT_LIMIT).contains(&ids.len()).then_some(ids)
}

/// One delivery's binds for `ENQUEUE`, all but its time and its grants last.
pub fn delivery(
    row: &Fact,
    update: &Update,
    (order, account): (&str, &str),
    (client, callback): (&str, &str),
    grants: &[&str],
    now: &str,
) -> Result<[String; 11], Stop> {
    Ok([
        format!("{client}:{}:{order}", row.id),
        client.to_owned(),
        account.to_owned(),
        callback.to_owned(),
        row.id.clone(),
        row.kind.clone(),
        order.to_owned(),
        update.status.to_owned(),
        update.body(row, order)?,
        now.to_owned(),
        js::stringify(&Value::from(grants)),
    ])
}

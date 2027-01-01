//! A checkout session as its buyer reads it: `getSession` of `session-read.ts`.
//!
//! Its page can be behind, so while nothing has come of a session it is read from its events. A cart
//! nobody has ordered yet is judged again each time, because it can have changed since.

use crate::{
    Row, cart,
    readiness::{Decisions, collated},
    session_state::{State, Stop, says},
};
use chase_sets_api_mounts::{
    Failed,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, read_stream};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

pub(crate) const PAGE: &str = "\
SELECT
  session_id,
  buyer_account_id,
  source_type,
  optimization_goal,
  fulfillment_preview_revision,
  fulfillment_preview_snapshot,
  cart_readiness_snapshot,
  split_group_handoff,
  shipping_option,
  shipping_address_id,
  shipping_address,
  authenticity_check_opt_in,
  lines,
  order_ids,
  order_write_commit_positions,
  checkout_reservations,
  payment_id,
  submitted_offer_id,
  cancelled_at,
  handoff_expires_at,
  created_at,
  updated_at
FROM checkout_session_pages
WHERE session_id = $1
  AND buyer_account_id = $2";

const STREAM: &str = "checkout.session-";

pub const CART: &str = "cart";
pub const STALE: &str = "readiness_snapshot_stale";
pub const REGROUPED: &str = "split_group_handoff_stale";
pub(crate) const CHANGED: &str = "Cart readiness changed. Review your cart before checkout.";
pub(crate) const UNRESOLVED: &str = "unresolved_fulfillment";
pub(crate) const UNAVAILABLE: &str = "Resolve item availability before checkout starts.";

/// None for a session that is not the buyer's.
pub async fn read(db: &Pool, buyer: &str, session: &str) -> Result<Option<Row>, Stop> {
    let page = all(db, PAGE, &[Bind::Text(session), Bind::Text(buyer)]).await?;
    let page = page.into_iter().next().map(mapped).transpose()?;
    let is_settled = page
        .as_ref()
        .is_some_and(|page| is_committed(page) && !is_cancelled_cart(page));
    let mut state = None;
    if !is_settled {
        state = self::state(db, buyer, session).await?;
    }
    let told = state.as_ref().map(State::row).transpose()?;
    let Some(mut row) = newest(page, told) else {
        return Ok(None);
    };
    let presented = state.as_ref().and_then(State::presented);
    let presented = presented.map(str::to_owned);
    // `withCommittedOrderFacts`
    let is_paid = says(row.get("payment_id"));
    let is_offer = says(row.get("submitted_offer_id"));
    if has_orders(&row) && !is_offer && (!is_paid || is_cart(&row)) {
        if state.is_none() {
            state = self::state(db, buyer, session).await?;
        }
        let state = state.as_ref();
        if let Some(state) = state {
            state.tell_left_out(&mut row)?;
        }
        if !is_paid {
            let quote = state.map(State::quote).unwrap_or_default();
            let acknowledged = state.map(State::acknowledged).unwrap_or_default();
            row.insert("last_recorded_quote".into(), quote);
            row.insert("order_acknowledged_material_changes".into(), acknowledged);
        }
    }
    judged_again(db, buyer, &row, presented).await?;
    Ok(Some(row))
}

/// `getLastRecordedQuote`. It is null where there is none.
pub(crate) async fn last_quote(db: &Pool, buyer: &str, session: &str) -> Result<Value, Stop> {
    let state = state(db, buyer, session).await?;
    Ok(state.as_ref().map(State::quote).unwrap_or_default())
}

/// `loadSessionStateForBuyerOrNull`
async fn state(db: &Pool, buyer: &str, session: &str) -> Result<Option<State>, Stop> {
    let history = {
        let mut db = db.session().await.map_err(Failed::from)?;
        let stream = format!("{STREAM}{session}");
        let history = read_stream(&mut db, &stream, usize::MAX).await;
        history.map_err(Failed::from)?
    };
    let state = State::of(&history)?;
    if !state.is_of(session, buyer) {
        return Ok(None);
    }
    state.retained()?;
    Ok(Some(state))
}

/// `mapSessionRow`
fn mapped(mut row: Row) -> Result<Row, Failed> {
    for (column, words, other) in [
        ("source_type", &["buy-now", "offer-intent"][..], CART),
        ("optimization_goal", &["fewest-shipments"], "lowest-total"),
        ("shipping_option", &["expedited", "priority"], "standard"),
    ] {
        let said = row.get_mut(column).ok_or_else(unread)?;
        if !words.iter().any(|word| said == word) {
            *said = other.into();
        }
    }
    let is_object = |value: &Value| value.is_object() || value.is_array();
    let mut only = |column: &str, is_kept: fn(&Value) -> bool, other: Value| {
        let said = row.get_mut(column).ok_or_else(unread)?;
        if !is_kept(said) {
            *said = other;
        }
        Ok::<_, Failed>(())
    };
    only("fulfillment_preview_snapshot", is_preview, Value::Null)?;
    for column in [
        "shipping_address",
        "authenticity_check_opt_in",
        "cart_readiness_snapshot",
        "split_group_handoff",
    ] {
        only(column, is_object, Value::Null)?;
    }
    for column in [
        "lines",
        "order_ids",
        "order_write_commit_positions",
        "checkout_reservations",
    ] {
        only(column, Value::is_array, json!([]))?;
    }
    if let Some(Value::Array(orders)) = row.get_mut("order_ids") {
        orders.retain(Value::is_string);
    }
    if let Some(Value::Array(positions)) = row.get_mut("order_write_commit_positions") {
        *positions = positions.iter().filter_map(position).collect();
    }
    Ok(row)
}

/// `readCheckoutFulfillmentPreview`
fn is_preview(value: &Value) -> bool {
    let list = |name: &str| value.get(name).is_some_and(Value::is_array);
    let goal = value.get("optimizationGoal").and_then(Value::as_str);
    let totals = value.get("totals");
    let lists = [
        "readyLineKeys",
        "unavailableLineKeys",
        "sellerGroups",
        "unavailableLines",
        "materialChangeReasons",
    ];
    value.get("revision").is_some_and(Value::is_string)
        && matches!(goal, Some("lowest-total" | "fewest-shipments"))
        && lists.into_iter().all(list)
        && totals.is_some_and(|totals| totals.is_object() || totals.is_array())
}

/// `mapCommitPositions`
fn position(position: &Value) -> Option<Value> {
    let text = |name: &str| position.get(name)?.as_str();
    let events = position.get("eventIds")?.as_array()?.iter();
    let events: Vec<&str> = events
        .filter_map(Value::as_str)
        .filter(|id| !id.is_empty())
        .collect();
    let told = json!({
        "sourceContextName": text("sourceContextName")?,
        "maxGlobalPosition": text("maxGlobalPosition")?,
        "eventIds": events,
    });
    (!events.is_empty()).then_some(told)
}

fn listed<'a>(row: &'a Row, column: &str) -> &'a [Value] {
    let list = row.get(column).and_then(Value::as_array);
    list.map(Vec::as_slice).unwrap_or_default()
}

fn has_orders(row: &Row) -> bool {
    !listed(row, "order_ids").is_empty()
}

/// Whether a session has led to orders, a payment or an Offer.
fn is_bought(row: &Row) -> bool {
    says(row.get("payment_id")) || says(row.get("submitted_offer_id")) || has_orders(row)
}

/// `hasCommittedSessionSideEffects`
pub(crate) fn is_committed(row: &Row) -> bool {
    says(row.get("cancelled_at")) || is_bought(row)
}

fn is_cart(row: &Row) -> bool {
    row.get("source_type").is_some_and(|from| from == CART)
}

fn is_cancelled_cart(page: &Row) -> bool {
    is_cart(page) && says(page.get("cancelled_at")) && !is_bought(page)
}

/// The page, unless something has come of the session that it does not say.
fn newest(page: Option<Row>, told: Option<Row>) -> Option<Row> {
    match (page, told) {
        (Some(page), Some(told)) if !is_ahead(&told, &page) => Some(page),
        (page, told) => told.or(page),
    }
}

/// `sessionPageIsBehindCommittedAggregate`. A page has the time of a cancellation as a `Date` there,
/// which is never the text of the event.
fn is_ahead(told: &Row, page: &Row) -> bool {
    let is_news = |column: &str| says(told.get(column)) && told.get(column) != page.get(column);
    if says(told.get("cancelled_at")) || is_news("payment_id") || is_news("submitted_offer_id") {
        return true;
    }
    let (orders, known) = (listed(told, "order_ids"), listed(page, "order_ids"));
    let positions = |row: &Row| listed(row, "order_write_commit_positions").len();
    orders.iter().any(|order| !known.contains(order))
        || (!orders.is_empty() && positions(told) > positions(page))
}

fn stale(code: &'static str) -> Stop {
    Stop::refused(code, CHANGED)
}

/// `assertCurrentCartReadinessForUncommittedSession`: a cart that nobody has ordered is still the one
/// its session began with. That of a cancelled session is judged as well.
async fn judged_again(
    db: &Pool,
    buyer: &str,
    row: &Row,
    presented: Option<String>,
) -> Result<(), Stop> {
    if !is_cart(row) || is_bought(row) {
        return Ok(());
    }
    let judged = row.get("cart_readiness_snapshot");
    let judged = judged.filter(|judged| says(Some(judged)));
    let judged = judged.ok_or_else(|| stale(STALE))?;
    let decisions = Decisions::kept(judged)?;
    let now = cart::again(db, buyer, presented, &decisions).await?;
    let now = now.ok_or_else(|| stale(STALE))?;
    let is_same = |name: &str| judged.get(name) == now.body.get(name);
    if !is_same("snapshotId") || !is_same("sourceRevision") {
        return Err(stale(STALE));
    }
    if now.status != "ready" || now.unresolved > 0 {
        return Err(Stop::refused(UNRESOLVED, UNAVAILABLE));
    }
    let handoff = row.get("split_group_handoff");
    let is_ready = |handoff: &&Value| {
        let status = handoff.get("status");
        status.is_some_and(|status| status == "ready")
    };
    let handoff = handoff.filter(is_ready).ok_or_else(|| stale(REGROUPED))?;
    if packages(handoff.get("groups"))? != packages(now.body.get("fulfillmentGroups"))? {
        return Err(stale(REGROUPED));
    }
    Ok(())
}

/// What `normalizedFulfillmentGroups` compares of a package.
const PACKAGE: [&str; 11] = [
    "groupId",
    "lineIds",
    "listingIds",
    "sellerAccountId",
    "sellerDisplayName",
    "itemCount",
    "packageCount",
    "deliveryPromise",
    "shippingAmount",
    "supportReference",
    "downstreamReferenceStatus",
];

/// `normalizedFulfillmentGroups`, as the text that is compared.
fn packages(groups: Option<&Value>) -> Result<String, Failed> {
    let mut told = Vec::new();
    let groups = groups.and_then(Value::as_array);
    for group in groups.ok_or_else(unread)? {
        let mut one = Map::new();
        for name in PACKAGE {
            let Some(said) = group.get(name) else {
                continue;
            };
            let said = if ["lineIds", "listingIds"].contains(&name) {
                let ids = said.as_array().ok_or_else(unread)?.iter();
                let ids = ids.map(|id| id.as_str().map(str::to_owned));
                let mut ids: Vec<String> = ids.collect::<Option<_>>().ok_or_else(unread)?;
                js::sort(&mut ids);
                ids.into()
            } else {
                said.clone()
            };
            one.insert(name.into(), said);
        }
        let id = group.get("groupId").and_then(Value::as_str);
        told.push((id.ok_or_else(unread)?, Value::Object(one)));
    }
    told.sort_by(|(left, _), (right, _)| collated(left, right));
    let told = told.into_iter().map(|(_, group)| group).collect();
    Ok(js::stringify(&Value::Array(told)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(more: Value) -> Row {
        let mut page = json!({
            "source_type": "cart", "optimization_goal": "lowest-total", "shipping_option": "standard",
            "fulfillment_preview_snapshot": null, "shipping_address": null, "authenticity_check_opt_in": null,
            "cart_readiness_snapshot": null, "split_group_handoff": null, "lines": [], "order_ids": [],
            "order_write_commit_positions": [], "checkout_reservations": [], "payment_id": null,
            "submitted_offer_id": null, "cancelled_at": null,
        });
        let page = page.as_object_mut().unwrap();
        page.extend(more.as_object().unwrap().clone());
        page.clone()
    }

    #[test]
    fn a_page_tells_only_what_it_can_mean() {
        let told = mapped(page(json!({
            "source_type": "gift", "optimization_goal": "cheap", "shipping_option": "drone",
            "fulfillment_preview_snapshot": { "revision": "rev_1" }, "shipping_address": "Bend",
            "lines": {}, "order_ids": ["ord_1", 2, null],
            "order_write_commit_positions": [
                null,
                { "sourceContextName": "ordering", "maxGlobalPosition": "9", "eventIds": ["", 1] },
                { "sourceContextName": "ordering", "maxGlobalPosition": 9, "eventIds": ["evt_1"] },
                { "eventIds": ["evt_1", ""], "maxGlobalPosition": "9", "sourceContextName": "ordering", "x": 1 },
            ],
        })));
        let position = json!({ "sourceContextName": "ordering", "maxGlobalPosition": "9", "eventIds": ["evt_1"] });
        let expected =
            page(json!({ "order_ids": ["ord_1"], "order_write_commit_positions": [position] }));
        assert_eq!(told, Ok(expected));
        let preview = json!({
            "revision": "rev_1", "optimizationGoal": "lowest-total", "readyLineKeys": [], "sellerGroups": [],
            "unavailableLineKeys": [], "unavailableLines": [], "materialChangeReasons": [], "totals": {},
        });
        assert!(is_preview(&preview));
        for name in ["totals", "sellerGroups", "revision", "optimizationGoal"] {
            let mut preview = preview.clone();
            preview[name] = Value::Null;
            assert!(!is_preview(&preview), "{name}");
        }
    }

    #[test]
    fn a_page_that_is_behind_is_not_told() {
        let ordered = |positions: usize| {
            let positions = vec![1; positions];
            json!({ "order_ids": ["ord_1"], "order_write_commit_positions": positions })
        };
        let cancelled = json!({ "cancelled_at": "T" });
        let paid = json!({ "payment_id": "pay_1" });
        let more = json!({ "order_ids": ["ord_2", "ord_1"], "order_write_commit_positions": [1] });
        for (name, told, has, is_ahead) in [
            ("nothing", json!({}), json!({}), false),
            (
                "an option",
                json!({ "shipping_option": "x" }),
                json!({}),
                false,
            ),
            ("a cancellation", cancelled.clone(), cancelled, true),
            ("a payment", paid.clone(), json!({}), true),
            ("the same payment", paid.clone(), paid, false),
            (
                "an Offer",
                json!({ "submitted_offer_id": "off_1" }),
                json!({}),
                true,
            ),
            ("an order", ordered(1), json!({}), true),
            ("one of two orders", ordered(1), more, false),
            ("where an order was stored", ordered(2), ordered(1), true),
            ("the same place", ordered(1), ordered(1), false),
        ] {
            let (told, has) = (page(told), page(has));
            let newest = newest(Some(has.clone()), Some(told.clone()));
            assert_eq!(newest, Some(if is_ahead { told } else { has }), "{name}");
        }
        let only = page(json!({}));
        assert_eq!(newest(Some(only.clone()), None), Some(only.clone()));
        assert_eq!(newest(None, Some(only.clone())), Some(only));
        assert_eq!(newest(None, None), None);
    }

    #[test]
    fn packages_are_the_same_in_any_order() {
        let group =
            |id: &str, lines: [&str; 2]| json!({ "groupId": id, "lineIds": lines, "itemCount": 2 });
        let told = |groups: &Value| packages(Some(groups)).unwrap();
        let one = json!([
            group("cfg_b", ["l_2", "l_1"]),
            group("cfg_a", ["l_3", "l_4"])
        ]);
        let mut other = json!([
            group("cfg_a", ["l_4", "l_3"]),
            group("cfg_b", ["l_1", "l_2"])
        ]);
        other[0]["is_told"] = json!(false);
        assert_eq!(told(&one), told(&other));
        other[0]["sellerDisplayName"] = Value::Null;
        assert_ne!(told(&one), told(&other));
        assert!(packages(Some(&Value::Null)).is_err());
        assert!(packages(None).is_err());
    }
}

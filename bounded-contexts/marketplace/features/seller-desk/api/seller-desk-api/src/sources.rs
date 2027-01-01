//! What each context has for its seller, as an item of the one list: the `seller-attention-source.ts` of
//! each.

use crate::queue::{
    CHANNEL_ORDERS, CHANNELS, IMPORTS, LISTINGS, OFFERS, PAYOUTS, REPRICING, millis,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_fulfillment_api::for_attention::ChannelOrders;
use chase_sets_marketplace_api::collation;
use serde_json::{Map, Value, json};

type Items = Result<Vec<Value>, Failed>;

/// The offers on a product that the seller has on sale, and has not declined.
pub const OPEN_OFFERS: &str = "SELECT DISTINCT ON (offer.offer_id)
           offer.offer_id,
           offer.item_title,
           to_char(offer.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS observed_at
         FROM marketplace_offer_pages AS offer
         INNER JOIN marketplace_listing_pages AS listing
           ON listing.product_id = offer.product_id
          AND listing.account_id = $1
          AND listing.status = 'active'
         INNER JOIN marketplace_account_pages AS buyer
           ON buyer.account_id = offer.buyer_account_id
         WHERE offer.status = 'submitted'
           AND offer.price_currency_code IS NOT NULL
           AND offer.last_stream_version > 0
           AND buyer.status = 'active'
           AND NOT EXISTS (
             SELECT 1
             FROM marketplace_offer_seller_declines AS decline
             WHERE decline.offer_id = offer.offer_id
               AND decline.seller_account_id = $1
           )
         ORDER BY offer.offer_id ASC, offer.created_at ASC";

/// The listings that are not on sale and stay so until their seller does something.
pub const WAITING_LISTINGS: &str = "SELECT listing_id, item_title, status, pause_reason, inventory_capacity_recovery_block,
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS observed_at
         FROM marketplace_listing_pages
         WHERE account_id = $1
           AND status IN ('draft', 'paused')
           AND pause_reason IS DISTINCT FROM 'quantity-sold'
           AND (pause_reason IS DISTINCT FROM 'inventory-capacity' OR inventory_capacity_recovery_block IS NOT NULL)
         ORDER BY updated_at ASC, listing_id ASC";

/// `payoutUnavailableReasonLabel` of a payout that is being looked into.
pub const CONFIRMING: &str = "We're still confirming an earlier payout.";
/// `unexplainedPayoutFailure`, and what is said for it.
pub const UNEXPLAINED: (&str, &str) = ("recent-payout-failure", "Payout failed");

fn text<'a>(row: &'a Map<String, Value>, name: &str) -> Result<&'a str, Failed> {
    row.get(name).and_then(Value::as_str).ok_or_else(unread)
}

fn said<'a>(value: &'a Value, name: &str) -> Result<&'a str, Failed> {
    value[name].as_str().ok_or_else(unread)
}

/// Since when a row waits. A source with an item that does not say so has nothing to give.
fn observed(row: &Map<String, Value>) -> &str {
    let since = row.get("observed_at").and_then(Value::as_str);
    since.unwrap_or_default()
}

pub async fn offers(db: &Pool, account: &str) -> Items {
    let rows = rows::all(db, OPEN_OFFERS, &[Bind::Text(account)]).await?;
    let items = rows.iter().map(|row| {
        let id = text(row, "offer_id")?;
        let title = Some(text(row, "item_title")?).filter(|title| !title.is_empty());
        let params = json!({ "reference": title.unwrap_or(id) });
        let since = observed(row);
        Ok(OFFERS.item(id, "warning", "offer-awaiting-response", params, since))
    });
    items.collect()
}

pub async fn listings(db: &Pool, account: &str) -> Items {
    let rows = rows::all(db, WAITING_LISTINGS, &[Bind::Text(account)]).await?;
    rows.iter().map(listing).collect()
}

fn listing(row: &Map<String, Value>) -> Result<Value, Failed> {
    let maybe = |name: &str| row.get(name).and_then(Value::as_str);
    let id = text(row, "listing_id")?;
    let block = maybe("inventory_capacity_recovery_block").filter(|block| !block.is_empty());
    let action = match block {
        Some(block) if maybe("pause_reason") == Some("inventory-capacity") => {
            format!("inventory-capacity:{block}")
        }
        _ => text(row, "status")?.to_owned(),
    };
    let params = json!({ "reference": maybe("item_title").unwrap_or(id), "action": action });
    let since = observed(row);
    Ok(LISTINGS.item(id, "info", "listing-needs-action", params, since))
}

pub fn imports(rows: &[Map<String, Value>]) -> Items {
    let items = rows.iter().map(|row| {
        let id = text(row, "batch_id")?;
        let count = row.get("unresolved_count").ok_or_else(unread)?;
        let params = json!({ "reference": id, "count": count });
        let since = observed(row);
        Ok(IMPORTS.item(id, "warning", "import-rows-unresolved", params, since))
    });
    items.collect()
}

/// In the order a seller finishes a day. Each is counted for the whole account, as of `now`.
pub fn channel_orders(work: ChannelOrders, now: &str) -> Vec<Value> {
    let counts = [
        ("channel-packages-to-ship", work.to_ship),
        ("channel-orders-ready", work.ready),
        ("channel-orders-blocked", work.blocked),
    ];
    let found = counts.into_iter().filter(|(_, count)| *count > 0);
    let item =
        |(code, count)| CHANNEL_ORDERS.item(code, "warning", code, json!({ "count": count }), now);
    found.map(item).collect()
}

/// The payouts that are held up, the one that has been the longest first.
pub fn payouts(held: &[Value]) -> Items {
    let mut found = Vec::with_capacity(held.len());
    for payout in held {
        let id = said(payout, "payout_id")?;
        let why = match said(payout, "block_reason")? {
            _ if payout["kind"] != "failed" => CONFIRMING,
            why if why == UNEXPLAINED.0 => UNEXPLAINED.1,
            why => why,
        };
        let since = payout["observed_at"].as_str().unwrap_or_default();
        let params = json!({ "reference": said(payout, "reference")?, "reason": why });
        let item = PAYOUTS.item(id, "critical", "payout-blocked", params, since);
        found.push((millis(since).unwrap_or_default(), id, item));
    }
    found.sort_by(|(at, id, _), (other_at, other, _)| {
        at.cmp(other_at)
            .then_with(|| collation::compared(id, other))
    });
    Ok(found.into_iter().map(|(_, _, item)| item).collect())
}

/// `toRepricingAttentionItems`
pub fn repricing(summary: &Value, now: &str) -> Items {
    let item = |id: &str, severity: &str, code: &str, params: Value| {
        REPRICING.item(id, severity, code, params, now)
    };
    let mut items = Vec::new();
    if summary["haltEngaged"] == true {
        items.push(item("halt", "warning", "repricing-halt-engaged", json!({})));
    }
    for (name, id, code) in [
        ("floorBinding", "floor-binding", "repricing-floor-binding"),
        (
            "pausedForMissingInput",
            "paused-for-missing-input",
            "repricing-paused-for-missing-input",
        ),
        (
            "notifyRequested",
            "notify-requested",
            "repricing-notify-requested",
        ),
    ] {
        let count = summary[name].as_i64().ok_or_else(unread)?;
        if count > 0 {
            items.push(item(id, "warning", code, json!({ "count": count })));
        }
    }
    let list = |name: &str| summary[name].as_array().ok_or_else(unread);
    for budget in list("budgetExhaustedToday")? {
        let id = format!("budget-exhausted:{}", said(budget, "policyId")?);
        let params = json!({ "count": budget["count"] });
        items.push(item(&id, "info", "repricing-budget-exhausted", params));
    }
    for frozen in list("frozenProducts")? {
        let product = &frozen["productKey"];
        let card = said(product, "catalogItemId")?;
        let id = format!("frozen:{card}:{}", said(product, "productId")?);
        let params = json!({ "count": frozen["listingCount"] });
        items.push(item(&id, "info", "repricing-frozen", params));
    }
    Ok(items)
}

/// `createChannelActionAttentionSource`: one item for each connection with something to do.
pub fn channels(connections: &[Value]) -> Items {
    let items = connections.iter().map(connection);
    let items: Result<Vec<Option<Value>>, Failed> = items.collect();
    Ok(items?.into_iter().flatten().collect())
}

fn connection(row: &Value) -> Result<Option<Value>, Failed> {
    let mut reasons = Vec::new();
    for reason in row["health"].as_array().ok_or_else(unread)? {
        let since = said(&reason["opening"], "occurredAt")?;
        let is_failing = reason["state"] == "failing";
        reasons.push((
            !is_failing,
            millis(since)?,
            said(reason, "reasonCode")?,
            since,
        ));
    }
    reasons.sort_by(|left, right| {
        let place = (left.0, left.1).cmp(&(right.0, right.1));
        place.then_with(|| collation::compared(left.2, right.2))
    });
    let top = reasons.first();
    let orders = &row["orders"];
    let order = orders["items"].get(0);
    let changed = &row["drift"];
    let changed_at = changed["observedAt"].as_str();
    let is_changed = changed["affectedListingCount"].as_i64() > Some(0)
        && (changed_at.is_some() || reasons.iter().any(|reason| reason.2 == "drift"));
    let by_hand = Some(&row["manual"]).filter(|manual| !manual.is_null());
    let is_open = top.is_some() || order.is_some() || changed_at.is_some();
    if !is_open && by_hand.is_none() {
        return Ok(None);
    }

    let id = said(row, "connectionId")?;
    let by_hand_for = by_hand.map(|manual| said(manual, "reason")).transpose()?;
    let mut params = Map::new();
    let mut tell = |name: &str, value: Value| params.insert(name.into(), value);
    if is_open {
        tell("reasonCount", reasons.len().into());
        if let Some(top) = top {
            tell("topReason", top.2.into());
        }
        if let Some(order) = order {
            tell("orderCount", orders["count"].clone());
            tell("orderOverflow", i32::from(orders["hasMore"] == true).into());
            let reference = order["externalOrderReference"].clone();
            tell("externalOrderReference", reference);
            tell("orderReason", order["reason"].clone());
        }
        if is_changed {
            tell(
                "affectedListingCount",
                changed["affectedListingCount"].clone(),
            );
            tell("hasMore", changed["hasMore"].clone());
        }
        if let Some(reason) = by_hand_for {
            tell("manualReason", reason.into());
        }
    }
    if by_hand.is_some() {
        tell("connectionId", id.into());
    }
    let code = match by_hand_for {
        Some(reason) if !is_open => format!("channel-{reason}"),
        _ => "channel-action-open".into(),
    };

    let severity = match top {
        Some((false, ..)) => "critical",
        _ if is_open || by_hand_for != Some("ready") => "warning",
        _ => "info",
    };
    let mut since: Vec<&str> = reasons.iter().map(|reason| reason.3).collect();
    since.extend(
        by_hand
            .map(|manual| said(manual, "observedAt"))
            .transpose()?,
    );
    since.extend(order.map(|order| said(order, "openedAt")).transpose()?);
    since.extend(changed_at);
    let mut first = None;
    for text in since {
        let at = millis(text)?;
        if first.is_none_or(|(earliest, _)| at < earliest) {
            first = Some((at, text));
        }
    }
    let (_, since) = first.ok_or_else(unread)?;
    Ok(Some(CHANNELS.item(
        id,
        severity,
        &code,
        params.into(),
        since,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIRST: &str = "2026-12-01T00:00:00.000Z";
    const THEN: &str = "2026-12-02T00:00:00.000Z";

    fn row(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    fn reason(code: &str, state: &str, at: &str) -> Value {
        json!({ "reasonCode": code, "state": state, "opening": { "occurredAt": at } })
    }

    fn one(mut with: Value) -> Option<Value> {
        let mut row = json!({
            "connectionId": "con_1",
            "health": [],
            "manual": null,
            "orders": { "items": [], "count": 0, "hasMore": false },
        });
        let more = with.as_object_mut().unwrap();
        row.as_object_mut().unwrap().append(more);
        connection(&row).unwrap()
    }

    #[test]
    fn a_connection_that_waits_for_nothing_is_left_out() {
        assert_eq!(one(json!({})), None);
        let hidden = json!({ "drift": { "affectedListingCount": 3, "hasMore": 0 } });
        assert_eq!(one(hidden), None);
    }

    #[test]
    fn the_worst_reason_of_a_connection_is_the_one_it_is_told_by() {
        let health = [
            reason("listing-sync", "degraded", FIRST),
            reason("drift", "degraded", FIRST),
            reason("authorization", "failing", THEN),
        ];
        let told = one(json!({
            "health": health,
            "drift": { "affectedListingCount": 3, "hasMore": 0 },
        }))
        .unwrap();
        assert_eq!(told["severity"], "critical");
        assert_eq!(told["observedAt"], FIRST);
        assert_eq!(
            told["summary"],
            json!({
                "code": "channel-action-open",
                "params": {
                    "reasonCount": 3,
                    "topReason": "authorization",
                    "affectedListingCount": 3,
                    "hasMore": 0,
                },
            })
        );
        let told = one(json!({ "health": [
            reason("listing-sync", "degraded", FIRST), reason("drift", "degraded", FIRST),
        ] }));
        assert_eq!(told.unwrap()["summary"]["params"]["topReason"], "drift");
    }

    #[test]
    fn a_sync_by_hand_is_told_alone_or_with_what_else_is_open() {
        let manual = |reason: &str| json!({ "reason": reason, "observedAt": THEN });
        for (reason, severity) in [("ready", "info"), ("recovery", "warning")] {
            let told = one(json!({ "manual": manual(reason) })).unwrap();
            assert_eq!(told["severity"], severity);
            assert_eq!(
                told["summary"],
                json!({
                    "code": format!("channel-{reason}"),
                    "params": { "connectionId": "con_1" },
                })
            );
        }
        let order = json!({
            "externalOrderReference": "ORDER-1",
            "reason": "backdated-sale",
            "openedAt": FIRST,
        });
        let told = one(json!({
            "manual": manual("ready"),
            "orders": { "items": [order], "count": 100, "hasMore": true },
        }))
        .unwrap();
        assert_eq!(told["severity"], "warning");
        assert_eq!(told["observedAt"], FIRST);
        assert_eq!(
            told["summary"]["params"],
            json!({
                "reasonCount": 0,
                "orderCount": 100,
                "orderOverflow": 1,
                "externalOrderReference": "ORDER-1",
                "orderReason": "backdated-sale",
                "manualReason": "ready",
                "connectionId": "con_1",
            })
        );
    }

    #[test]
    fn a_change_at_the_channel_is_told_without_a_reason_of_its_own() {
        let drift = json!({ "affectedListingCount": 2, "hasMore": 0, "observedAt": THEN });
        let told = one(json!({ "drift": drift })).unwrap();
        assert_eq!(told["severity"], "warning");
        assert_eq!(told["observedAt"], THEN);
        let params = json!({ "reasonCount": 0, "affectedListingCount": 2, "hasMore": 0 });
        assert_eq!(told["summary"]["params"], params);
    }

    #[test]
    fn a_listing_says_what_keeps_it_off_sale() {
        for (pause, block, action) in [
            (
                Some("inventory-capacity"),
                Some("evidence"),
                "inventory-capacity:evidence",
            ),
            (Some("seller"), Some("evidence"), "paused"),
            (None, None, "paused"),
        ] {
            let told = listing(&row(json!({
                "listing_id": "lst_1",
                "item_title": null,
                "status": "paused",
                "pause_reason": pause,
                "inventory_capacity_recovery_block": block,
                "observed_at": FIRST,
            })))
            .unwrap();
            let params = json!({ "reference": "lst_1", "action": action });
            assert_eq!(told["summary"]["params"], params);
        }
    }

    #[test]
    fn a_payout_is_told_in_its_sellers_words_and_the_oldest_first() {
        let payout = |id: &str, kind: &str, why: &str, at: &str| {
            json!({
                "payout_id": id,
                "reference": format!("ref {id}"),
                "kind": kind,
                "block_reason": why,
                "observed_at": at,
            })
        };
        let told = payouts(&[
            payout("c", "failed", "Your bank refused it.", THEN),
            payout("b", "failed", "recent-payout-failure", FIRST),
            payout(
                "a",
                "stale-requested",
                "payout-reconciliation-required",
                FIRST,
            ),
        ])
        .unwrap();
        let told: Vec<_> = told
            .iter()
            .map(|item| {
                let id = item["id"].as_str().unwrap();
                (id, item["summary"]["params"]["reason"].as_str().unwrap())
            })
            .collect();
        assert_eq!(
            told,
            [
                ("settlement-blocked-payout:a", CONFIRMING),
                ("settlement-blocked-payout:b", "Payout failed"),
                ("settlement-blocked-payout:c", "Your bank refused it."),
            ]
        );
    }

    #[test]
    fn repricing_tells_each_condition_once() {
        let quiet = json!({
            "floorBinding": 0,
            "pausedForMissingInput": 0,
            "notifyRequested": 0,
            "budgetExhaustedToday": [],
            "haltEngaged": false,
            "frozenProducts": [],
        });
        assert_eq!(repricing(&quiet, FIRST), Ok(Vec::new()));
        let told = repricing(
            &json!({
                "floorBinding": 1,
                "pausedForMissingInput": 2,
                "notifyRequested": 3,
                "budgetExhaustedToday": [{ "policyId": "pol_1", "count": 4 }],
                "haltEngaged": true,
                "frozenProducts": [{
                    "productKey": { "catalogItemId": "itm_1", "productId": "prd_1" },
                    "listingCount": 5,
                }],
            }),
            FIRST,
        )
        .unwrap();
        let told: Vec<_> = told
            .iter()
            .map(|item| {
                let id = item["id"].as_str().unwrap().split_once(':').unwrap().1;
                (id, item["summary"]["params"]["count"].as_i64())
            })
            .collect();
        assert_eq!(
            told,
            [
                ("halt", None),
                ("floor-binding", Some(1)),
                ("paused-for-missing-input", Some(2)),
                ("notify-requested", Some(3)),
                ("budget-exhausted:pol_1", Some(4)),
                ("frozen:itm_1:prd_1", Some(5)),
            ]
        );
    }

    #[test]
    fn work_that_is_done_is_not_told() {
        let work = ChannelOrders {
            ready: 2,
            blocked: 0,
            to_ship: 1,
        };
        let told = channel_orders(work, FIRST);
        let codes: Vec<_> = told.iter().map(|item| &item["summary"]["code"]).collect();
        assert_eq!(codes, ["channel-packages-to-ship", "channel-orders-ready"]);
        assert_eq!(told[0]["deepLink"]["href"], "/account/sales/shipments");
    }
}

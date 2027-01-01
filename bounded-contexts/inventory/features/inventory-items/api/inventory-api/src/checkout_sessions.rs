//! Whose stock a buyer's checkout may keep, as the checkout's own events say:
//! `createCheckoutInventoryReservationAuthority` of Checkout and what it takes of
//! `evolveCheckoutSession` and `checkoutHoldLines`.

use chase_sets_api_mounts::{Caller, Failed};
use chase_sets_event_store::{Pool, Recorded, read_to_head};
use serde_json::Value;
use std::collections::BTreeSet;

/// No checkout comes near as many events.
const MOST: usize = 10_000;

/// What is to be kept, as a checkout names it.
#[derive(Clone, Copy, Debug)]
pub struct Line<'a> {
    pub key: &'a str,
    pub item: &'a str,
    pub quantity: f64,
}

#[derive(Debug, PartialEq)]
pub struct Authority {
    pub seller: String,
    /// Neither cancelled nor ordered. What is over keeps nothing more, and still lets go.
    pub is_open: bool,
}

/// What a checkout said so far, read once for all the lines it is asked about.
pub struct Checkout<'a> {
    id: &'a str,
    caller: &'a Caller,
    events: Vec<Recorded>,
}

impl<'a> Checkout<'a> {
    pub async fn read(db: &Pool, caller: &'a Caller, id: &'a str) -> Result<Self, Failed> {
        let mut db = db.session().await?;
        let stream = format!("checkout.session-{id}");
        let events = read_to_head(&mut db, &stream, MOST).await?;
        Ok(Self { id, caller, events })
    }

    /// None where the checkout is not the caller's, or never said that it wants this of one seller.
    pub fn authority(&self, line: Line<'_>) -> Result<Option<Authority>, Failed> {
        decided(&self.events, self.caller, self.id, line)
    }
}

fn decided(
    events: &[Recorded],
    caller: &Caller,
    session: &str,
    line: Line<'_>,
) -> Result<Option<Authority>, Failed> {
    let (mut is_theirs, mut is_ordered, mut is_cancelled) = (false, false, false);
    let mut sellers = BTreeSet::new();
    // What a checkout wanted before still counts: a hold it was placed for has to be let go.
    let mut wants = |lines: Vec<(&str, Line<'_>)>| {
        let is_it = |of: &Line<'_>| {
            of.key == line.key && of.item == line.item && of.quantity == line.quantity
        };
        let lines = lines.into_iter().filter(|(_, of)| is_it(of));
        sellers.extend(lines.map(|(seller, _)| seller.to_owned()));
    };
    for Recorded { event, .. } in events {
        let data = &event.payload;
        match event.kind.as_str() {
            "checkout.session.started" => {
                is_theirs =
                    data["sessionId"] == session && data["buyerAccountId"] == *caller.account_id;
                wants(previewed(&data["fulfillmentPreviewSnapshot"])?);
            }
            "checkout.session.fulfillment-preview-recorded" => {
                wants(previewed(&data["fulfillmentPreviewSnapshot"])?);
            }
            "checkout.session.reservations-recorded" => {
                let kept = list(&data["reservations"])?.iter().map(read);
                wants(kept.collect::<Result<_, _>>()?);
            }
            "checkout.session.orders-created" => is_ordered = !list(&data["orderIds"])?.is_empty(),
            "checkout.session.cancelled" => is_cancelled = true,
            "checkout.session.optimization-goal-selected"
            | "checkout.session.shipping-option-selected"
            | "checkout.session.shipping-address-set"
            | "checkout.session.authenticity-check-opt-in-selected"
            | "checkout.session.cart-cleanup-completed"
            | "checkout.session.payment-started"
            | "checkout.session.offer-submitted" => {}
            _ => return Err(odd()),
        }
    }
    let is_ours = |of: &Recorded| of.tenant_id == caller.tenant_id;
    if !is_theirs || !events.iter().all(is_ours) || sellers.len() != 1 {
        return Ok(None);
    }
    let is_open = !is_ordered && !is_cancelled;
    Ok(sellers
        .pop_first()
        .map(|seller| Authority { seller, is_open }))
}

/// `checkoutHoldLines`: each item of a seller's once, for all its copies, under the key of its first line.
fn previewed(preview: &Value) -> Result<Vec<(&str, Line<'_>)>, Failed> {
    let mut lines: Vec<(&str, Line<'_>)> = Vec::new();
    if preview.is_null() {
        return Ok(lines);
    }
    for group in list(&preview["sellerGroups"])? {
        for line in list(&group["lines"])? {
            let (seller, line) = read(line)?;
            let same =
                |(of, earlier): &&mut (&str, Line<'_>)| *of == seller && earlier.item == line.item;
            match lines.iter_mut().find(same) {
                Some((_, earlier)) => earlier.quantity += line.quantity,
                None => lines.push((seller, line)),
            }
        }
    }
    Ok(lines)
}

fn read(line: &Value) -> Result<(&str, Line<'_>), Failed> {
    let text = |name: &str| line[name].as_str().ok_or_else(odd);
    let of = Line {
        key: text("lineKey")?,
        item: text("inventoryItemId")?,
        quantity: line["quantity"].as_f64().ok_or_else(odd)?,
    };
    Ok((text("sellerAccountId")?, of))
}

fn list(value: &Value) -> Result<&Vec<Value>, Failed> {
    value.as_array().ok_or_else(odd)
}

fn odd() -> Failed {
    Failed("a stored event is not one of a checkout".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;
    use serde_json::json;

    const TWO: Line<'static> = Line {
        key: "line_1",
        item: "inv_1",
        quantity: 2.0,
    };

    fn caller() -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_buyer".into(),
            permissions: vec![],
        }
    }

    fn event(kind: &str, payload: Value) -> Recorded {
        let event = Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: format!("checkout.session.{kind}"),
            payload,
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_buyer".into(),
        };
        Recorded {
            event,
            tenant_id: "tnt_1".into(),
            occurred_at: String::new(),
            recorded_at: String::new(),
        }
    }

    fn of(seller: &str, key: &str, item: &str, quantity: i64) -> Value {
        json!({ "sellerAccountId": seller, "lineKey": key, "inventoryItemId": item, "quantity": quantity })
    }

    fn preview(lines: &[Value]) -> Value {
        json!({ "sellerGroups": [{ "lines": [] }, { "lines": lines }] })
    }

    fn started(lines: &[Value]) -> Recorded {
        let preview = preview(lines);
        event(
            "started",
            json!({ "sessionId": "chk_1", "buyerAccountId": "acc_buyer", "fulfillmentPreviewSnapshot": preview }),
        )
    }

    fn asked(events: &[Recorded]) -> Option<(String, bool)> {
        let decided = decided(events, &caller(), "chk_1", TWO).unwrap();
        decided.map(|found| (found.seller, found.is_open))
    }

    fn may(is_open: bool) -> Option<(String, bool)> {
        Some(("acc_1".into(), is_open))
    }

    #[test]
    fn a_checkout_keeps_an_item_once_for_all_its_lines() {
        let split = [
            of("acc_1", "line_1", "inv_1", 1),
            of("acc_1", "line_2", "inv_1", 1),
        ];
        assert_eq!(asked(&[started(&split)]), may(true));
        let whole = of("acc_1", "line_1", "inv_1", 2);
        assert_eq!(asked(&[started(std::slice::from_ref(&whole))]), may(true));
        for other in [
            of("acc_1", "line_2", "inv_1", 2),
            of("acc_1", "line_1", "inv_2", 2),
            of("acc_1", "line_1", "inv_1", 3),
        ] {
            assert_eq!(asked(&[started(&[other])]), None);
        }
        let twice = [whole, of("acc_2", "line_1", "inv_1", 2)];
        assert_eq!(asked(&[started(&twice)]), None);
    }

    #[test]
    fn what_a_checkout_wanted_before_still_counts() {
        let bare = started(&[]);
        let line = of("acc_1", "line_1", "inv_1", 2);
        let recorded = event(
            "fulfillment-preview-recorded",
            json!({ "fulfillmentPreviewSnapshot": preview(std::slice::from_ref(&line)) }),
        );
        let cleared = event(
            "fulfillment-preview-recorded",
            json!({ "fulfillmentPreviewSnapshot": null }),
        );
        let moved = event("shipping-address-set", json!({}));
        assert_eq!(asked(&[bare.clone(), recorded, cleared, moved]), may(true));
        let kept = event("reservations-recorded", json!({ "reservations": [line] }));
        let none = event("reservations-recorded", json!({ "reservations": [] }));
        assert_eq!(asked(&[bare.clone(), kept, none]), may(true));
        assert_eq!(asked(&[bare]), None);
    }

    #[test]
    fn a_checkout_that_is_over_keeps_nothing_more() {
        let begun = started(&[of("acc_1", "line_1", "inv_1", 2)]);
        for (over, is_open) in [
            (event("cancelled", json!({ "cancelledAt": "now" })), false),
            (
                event("orders-created", json!({ "orderIds": ["ord_1"] })),
                false,
            ),
            (event("orders-created", json!({ "orderIds": [] })), true),
            (event("payment-started", json!({})), true),
        ] {
            assert_eq!(asked(&[begun.clone(), over]), may(is_open));
        }
    }

    #[test]
    fn only_its_buyer_has_a_checkout() {
        let begun = started(&[of("acc_1", "line_1", "inv_1", 2)]);
        let but = |change: fn(&mut Recorded)| {
            let mut other = begun.clone();
            change(&mut other);
            asked(&[other])
        };
        assert_eq!(but(|_| ()), may(true));
        assert_eq!(but(|of| of.tenant_id = "tnt_2".into()), None);
        assert_eq!(
            but(|of| of.event.payload["buyerAccountId"] = "acc_1".into()),
            None
        );
        assert_eq!(
            but(|of| of.event.payload["sessionId"] = "chk_2".into()),
            None
        );
        assert_eq!(asked(&[]), None);
        let odd = decided(&[event("other", json!({}))], &caller(), "chk_1", TWO);
        assert!(odd.is_err());
        let torn = event("reservations-recorded", json!({ "reservations": [{}] }));
        assert!(decided(&[torn], &caller(), "chk_1", TWO).is_err());
    }
}

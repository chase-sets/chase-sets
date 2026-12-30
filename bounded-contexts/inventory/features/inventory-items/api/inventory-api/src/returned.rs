//! What a seller makes of stock that came back: `POST /restock-decisions/{id}/decision` of
//! `restock-decisions/api/route.ts`, with `recordDecision` of its `runtime.ts` and `history.ts`.
//!
//! A decision is made once, on histories that hold together. What goes back in stock and the decision
//! that says so are one transaction.

use crate::{
    adjustments,
    mutations::{self, Making, Step, Stop, Work, closed, event, text as bind},
    reductions::RESTOCKED as REASON,
    stock,
};
use chase_sets_api_mounts::{Answer, Call, Failed};
use chase_sets_event_store::{Pool, now};
use chase_sets_inventory_order_reservation_runner::stock::{Stored, instant, quantity, whole};
use chase_sets_projection_runner::{js, time::days_in_month};
use serde_json::{Map, Value, json};

const FIELDS: [&str; 3] = ["expectedVersion", "outcome", "damageNote"];
const RESTOCKED: &str = "restocked";
const WRITTEN_OFF: &str = "written-off";
pub const OUTCOMES: [&str; 2] = [RESTOCKED, WRITTEN_OFF];
const SOURCES: [&str; 2] = ["order-cancelled-after-dispatch", "shipment-returned"];

const PENDING: &str = "inventory.restock-decision.pending";
const RECORDED: &str = "inventory.restock-decision.recorded";

pub const NOT_FOUND: &str = "Restock decision not found.";
pub const DECIDED: &str = "Restock decision conflicts with its recorded result.";
pub const CHANGED: &str = "Restock decision version conflicts with the current decision.";
pub const UNREADABLE: &str = "Restock decision history is unavailable; reconciliation is required.";

const ADJUSTED: &str =
    "SELECT FROM inventory_item_adjustment_idempotency WHERE idempotency_key = $1";

/// What `inventoryMutationBoundary` asks of a decision.
fn is_accepted(body: &Map<String, Value>) -> bool {
    let version = body.get("expectedVersion").and_then(whole);
    let outcome = body.get("outcome").and_then(Value::as_str);
    let note = body.get("damageNote").unwrap_or(&Value::Null);
    version.is_some_and(|version| version > 0)
        && outcome.is_some_and(|outcome| OUTCOMES.contains(&outcome))
        && (note.is_null() || note.is_string())
}

/// What a seller decided.
struct Deciding<'a> {
    account: &'a str,
    /// As the address has it.
    id: &'a str,
    version: i64,
    outcome: &'a str,
    note: Option<&'a str>,
}

impl<'a> Deciding<'a> {
    fn read(body: &'a Value, account: &'a str, id: &'a str) -> Result<Self, Failed> {
        let unread = || Failed("a decision that was let in is none".into());
        let note = body.get("damageNote").and_then(Value::as_str);
        Ok(Self {
            account,
            id,
            version: whole(&body["expectedVersion"]).ok_or_else(unread)?,
            outcome: body["outcome"].as_str().ok_or_else(unread)?,
            note: note.map(js::trim).filter(|note| !note.is_empty()),
        })
    }

    /// `normalizeInventoryMutationIntent`
    fn intent(&self) -> Value {
        json!({
            "accountId": js::trim(self.account),
            "decisionId": js::trim(self.id),
            "expectedVersion": self.version,
            "outcome": self.outcome,
            "damageNote": self.note,
        })
    }
}

/// `POST /restock-decisions/{id}/decision`
pub async fn decide(dbs: [&Pool; 2], call: Call, id: &str) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let named = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, named, &FIELDS, is_accepted).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let deciding = Deciding::read(&body, &caller.account_id, id)?;
    let mut making = Making::new(dbs, &caller, call.trace, Some(&attempt), &call.commits, 0);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = record(&mut work, &deciding).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok(result) => Ok(Answer::ok(json!({
            "id": result["decisionId"], "version": result["version"], "status": "recorded",
        }))),
        Err(stop) => stop.answer(),
    }
}

/// `recordDecision`
async fn record(work: &mut Work<'_>, of: &Deciding<'_>) -> Result<Value, Stop> {
    let step = Step {
        path: "",
        family: "restock-record",
        target: of.id,
        intent: of.intent(),
    };
    if let Some(result) = work.accept(&step).await? {
        return Ok(result);
    }
    let stream = format!("inventory.restock-decision-{}", of.id);
    let events = history(work, &stream).await?;
    if !is_theirs(&events, of.account) {
        return Err(Stop::refused(NOT_FOUND));
    }
    let returned = Returned::read(&events, of.account, of.id);
    let returned = returned.ok_or(Stop::refused(UNREADABLE))?;
    if returned.is_decided {
        return Err(Stop::refused(DECIDED));
    }
    if returned.version != of.version {
        return Err(Stop::refused(CHANGED));
    }
    let item = history(work, &stock::stream(&returned.item)).await?;
    if !returned.is_still_out(&item, of.account) || has_a_key(work, of.id).await? {
        return Err(Stop::refused(UNREADABLE));
    }

    let payload = returned.recorded(of, now());
    if of.outcome == RESTOCKED {
        let Returned {
            item,
            quantity,
            source,
            ..
        } = &returned;
        adjustments::restock(work, of.account, item, *quantity, source, REASON).await?;
    }
    let version = work
        .append(stream, returned.version, event(RECORDED, payload))
        .await?;
    let result = json!({ "decisionId": of.id, "version": version });
    work.complete(&step, &result).await?;
    Ok(result)
}

/// One text stands for whatever is wrong with a history.
async fn history(work: &mut Work<'_>, stream: &str) -> Result<Vec<Stored>, Stop> {
    let events = stock::history(work, stream).await;
    events.map_err(|stop| match stop {
        Stop::Refused(_) => Stop::refused(UNREADABLE),
        stop => stop,
    })
}

/// Whether what came back is told to be this seller's, before anything else of it is looked at.
fn is_theirs(events: &[Stored], account: &str) -> bool {
    let mut first = events.iter().filter(|event| event.version == 1);
    first.any(|event| event.ours && event.payload["accountId"] == account)
}

/// Stock put back under a key of its own, which nothing does any more.
async fn has_a_key(work: &mut Work<'_>, id: &str) -> Result<bool, Stop> {
    let key = format!("restock-decision:{id}:restocked");
    let rows = work.session().query(ADJUSTED, &[bind(&key)]).await?;
    Ok(!rows.is_empty())
}

/// Something that came back, as its whole history tells it.
#[derive(Debug, PartialEq)]
struct Returned {
    order: String,
    item: String,
    quantity: i64,
    source: Value,
    is_decided: bool,
    version: i64,
}

/// `requireHistory`
fn sure(is_so: bool) -> Option<()> {
    is_so.then_some(())
}

/// A text that says something.
fn said(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !js::trim(text).is_empty())
}

/// A text, or none on purpose.
fn is_told(fields: &Map<String, Value>, name: &str) -> bool {
    let value = fields.get(name);
    value.is_some_and(|value| value.is_null() || value.is_string())
}

/// A day that exists, and a time of it.
fn is_instant(value: &Value) -> bool {
    let is_real = |text: &str| -> Option<bool> {
        let number = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
        let days = days_in_month(number(0, 4)?, number(5, 7)?);
        Some(number(8, 10)? <= days && number(11, 13)? < 24)
    };
    instant(value).is_ok() && value.as_str().and_then(is_real) == Some(true)
}

/// The order and the reservation request something came back from, and nothing else.
fn origin(value: &Value) -> Option<[&str; 2]> {
    let source = closed(value, &["orderId", "reservationRequestId"])?;
    Some([
        said(source.get("orderId")?)?,
        said(source.get("reservationRequestId")?)?,
    ])
}

/// `readOwnerHistory`: a whole stream. None of nothing.
fn is_whole(events: &[Stored]) -> bool {
    let count = i64::try_from(events.len()).ok();
    let mut numbered = events.iter().zip(1..);
    numbered.all(|(event, version)| event.version == version && event.head == count)
}

impl Returned {
    /// `loadRestockDecisionHistory`. None where it does not hold together.
    fn read(events: &[Stored], account: &str, id: &str) -> Option<Self> {
        let (pending, later) = events.split_first()?;
        sure(is_whole(events) && events.iter().all(|event| event.ours))?;
        // Whoever told it that something came back may have done so for another account.
        sure(pending.kind == PENDING && pending.account.starts_with("acc_"))?;
        sure(later.iter().all(|event| event.account == account))?;
        let data = closed(
            &pending.payload,
            &[
                "decisionId",
                "accountId",
                "orderId",
                "itemId",
                "quantity",
                "source",
                "sourceRef",
                "shipmentId",
                "returnReason",
                "pendingAt",
            ],
        )?;
        sure(data.get("decisionId")? == id && data.get("accountId")? == account)?;
        sure(account.starts_with("acc_"))?;
        sure(SOURCES.contains(&data.get("source")?.as_str()?))?;
        let [order, request] = origin(data.get("sourceRef")?)?;
        sure(data.get("orderId")? == order)?;
        sure(is_told(data, "shipmentId") && is_told(data, "returnReason"))?;
        sure(is_instant(data.get("pendingAt")?))?;
        let returned = Self {
            order: order.to_owned(),
            item: said(data.get("itemId")?)?.to_owned(),
            quantity: quantity(data.get("quantity")?).ok()?,
            source: json!({ "orderId": order, "reservationRequestId": request }),
            is_decided: !later.is_empty(),
            version: i64::try_from(events.len()).ok()?,
        };
        match later {
            [] => Some(returned),
            [decision] => returned
                .is_of(decision, account, id)
                .is_some()
                .then_some(returned),
            _ => None,
        }
    }

    /// Whether a decision that was made is one of this.
    fn is_of(&self, decision: &Stored, account: &str, id: &str) -> Option<()> {
        sure(decision.kind == RECORDED)?;
        let data = closed(
            &decision.payload,
            &[
                "decisionId",
                "accountId",
                "orderId",
                "itemId",
                "quantity",
                "outcome",
                "reason",
                "sourceRef",
                "damageNote",
                "decidedAt",
            ],
        )?;
        sure(data.get("decisionId")? == id && data.get("accountId")? == account)?;
        sure(data.get("orderId")? == &self.order && data.get("itemId")? == &self.item)?;
        sure(quantity(data.get("quantity")?).ok()? == self.quantity)?;
        let outcome = data.get("outcome")?.as_str()?;
        sure(OUTCOMES.contains(&outcome) && data.get("reason")? == why(outcome))?;
        sure(data.get("sourceRef")? == &self.source && is_told(data, "damageNote"))?;
        sure(is_instant(data.get("decidedAt")?))
    }

    /// `assertNoRetainedRestockStock`: nothing of this order was put back in the item's stock yet, as
    /// a whole history of the item tells.
    fn is_still_out(&self, item: &[Stored], account: &str) -> bool {
        let is_put_back = |event: &Stored| {
            let data = &event.payload;
            event.kind == adjustments::ADJUSTED
                && (data["reason"] == REASON || data["reasonCode"] == REASON)
        };
        is_whole(item)
            && item.iter().all(|event| event.account == account)
            && matches!(stock::item_of(item, &self.item, account), Ok(Some(_)))
            && item.iter().filter(|event| is_put_back(event)).all(|event| {
                // A seller could once give this reason, and then no order is told. A decision tells one.
                event.payload.get("sourceRef").is_some_and(|source| {
                    source.is_null() || origin(source).is_some_and(|[order, _]| order != self.order)
                })
            })
    }

    /// `RecordRestockDecision`
    fn recorded(&self, of: &Deciding<'_>, at: String) -> Value {
        json!({
            "decisionId": of.id,
            "accountId": of.account,
            "orderId": self.order,
            "itemId": self.item,
            "quantity": self.quantity,
            "outcome": of.outcome,
            "reason": why(of.outcome),
            "sourceRef": self.source,
            "damageNote": of.note,
            "decidedAt": at,
        })
    }
}

fn why(outcome: &str) -> &'static str {
    if outcome == RESTOCKED {
        REASON
    } else {
        WRITTEN_OFF
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-01T10:00:00.000Z";

    fn stored(stream: &[(&str, Value)]) -> Vec<Stored> {
        let head = i64::try_from(stream.len()).ok();
        let events = stream.iter().zip(1..);
        let stored = events.map(|((kind, payload), version)| Stored {
            stream: "inventory.x".into(),
            version,
            head,
            kind: (*kind).into(),
            payload: payload.clone(),
            recorded: 0,
            ours: true,
            tenant: "tnt_1".into(),
            account: "acc_1".into(),
        });
        stored.collect()
    }

    fn source() -> Value {
        json!({ "orderId": "ord_1", "reservationRequestId": "irr_1" })
    }

    fn pending() -> Value {
        json!({
            "decisionId": "rstk_1", "accountId": "acc_1", "orderId": "ord_1", "itemId": "inv_1", "quantity": 2,
            "source": "shipment-returned", "sourceRef": source(), "shipmentId": "shp_1", "returnReason": null,
            "pendingAt": AT,
        })
    }

    fn body(outcome: &str) -> Value {
        json!({ "expectedVersion": 1, "outcome": outcome, "damageNote": " Bent " })
    }

    fn read(events: &[Stored]) -> Option<Returned> {
        Returned::read(events, "acc_1", "rstk_1")
    }

    #[test]
    fn a_decision_says_which_way_and_of_which_version() {
        let let_in = |change: fn(&mut Value)| {
            let mut body = body(WRITTEN_OFF);
            change(&mut body);
            is_accepted(body.as_object().unwrap())
        };
        for accepted in [
            |_: &mut Value| (),
            |body: &mut Value| body["damageNote"] = Value::Null,
            |body: &mut Value| body["expectedVersion"] = json!(1.0),
            |body: &mut Value| _ = body.as_object_mut().unwrap().remove("damageNote"),
        ] {
            assert!(let_in(accepted));
        }
        for refused in [
            |body: &mut Value| body["damageNote"] = json!(1),
            |body: &mut Value| body["outcome"] = json!("kept"),
            |body: &mut Value| body["outcome"] = Value::Null,
            |body: &mut Value| body["expectedVersion"] = json!("1"),
            |body: &mut Value| body["expectedVersion"] = json!(0),
            |body: &mut Value| body["expectedVersion"] = json!(1.5),
            |body: &mut Value| _ = body.as_object_mut().unwrap().remove("expectedVersion"),
        ] {
            assert!(!let_in(refused));
        }
    }

    #[test]
    fn a_decision_is_read_back_as_it_was_made() {
        let waiting = stored(&[(PENDING, pending())]);
        let returned = read(&waiting).unwrap();
        assert!(!returned.is_decided);
        for (outcome, reason) in [(RESTOCKED, "return-restocked"), (WRITTEN_OFF, WRITTEN_OFF)] {
            let body = body(outcome);
            let deciding = Deciding::read(&body, "acc_1", "rstk_1").unwrap();
            assert_eq!(deciding.intent()["damageNote"], "Bent");
            let recorded = returned.recorded(&deciding, AT.into());
            assert_eq!(recorded["reason"], reason);
            let decided = stored(&[(PENDING, pending()), (RECORDED, recorded.clone())]);
            let read_back = read(&decided).unwrap();
            assert!(read_back.is_decided);
            assert_eq!(read_back.version, 2);
            for (name, value) in [
                ("quantity", json!(3)),
                ("reason", json!("x")),
                ("outcome", json!("x")),
                ("more", json!(1)),
                ("damageNote", json!(1)),
                ("decidedAt", json!("2026-02-30T10:00:00Z")),
                ("sourceRef", Value::Null),
            ] {
                let mut odd = recorded.clone();
                odd[name] = value;
                let odd = stored(&[(PENDING, pending()), (RECORDED, odd)]);
                assert_eq!(read(&odd), None, "{name}");
            }
        }
    }

    #[test]
    fn what_came_back_is_told_by_a_history_that_holds_together() {
        for (name, value) in [
            ("decisionId", json!("rstk_2")),
            ("accountId", json!("acc_2")),
            ("orderId", json!("ord_2")),
            ("itemId", json!(" ")),
            ("quantity", json!(0)),
            ("quantity", json!("2")),
            ("source", json!("found")),
            ("sourceRef", json!({ "orderId": "ord_1" })),
            ("shipmentId", json!(5)),
            ("pendingAt", json!("2026-12-01")),
            ("pendingAt", json!("2026-12-01T24:00:00Z")),
            ("more", json!(1)),
        ] {
            let mut odd = pending();
            odd[name] = value;
            assert_eq!(read(&stored(&[(PENDING, odd)])), None, "{name}");
        }
        let changes: [fn(&mut Stored); 5] = [
            |event| event.ours = false,
            |event| event.account = "usr_1".into(),
            |event| event.version = 2,
            |event| event.head = Some(2),
            |event| event.kind = RECORDED.into(),
        ];
        for change in changes {
            let mut events = stored(&[(PENDING, pending())]);
            change(&mut events[0]);
            assert_eq!(read(&events), None);
        }
        let mut told_by_another = stored(&[(PENDING, pending())]);
        told_by_another[0].account = "acc_platform".into();
        assert!(read(&told_by_another).is_some());
        assert_eq!(read(&[]), None);
    }

    #[test]
    fn stock_goes_back_once_for_an_order() {
        let returned = read(&stored(&[(PENDING, pending())])).unwrap();
        let created = json!({ "itemId": "inv_1", "accountId": "acc_1", "totalQuantity": 3 });
        let adjusted = |reason: &str, source: Value| json!({ "itemId": "inv_1", "quantityDelta": 1, "reason": reason, "sourceRef": source });
        let is_out = |later: &[Value]| {
            let mut events = vec![("inventory.item.created", created.clone())];
            events.extend(later.iter().map(|it| (adjustments::ADJUSTED, it.clone())));
            returned.is_still_out(&stored(&events), "acc_1")
        };
        let other = json!({ "orderId": "ord_2", "reservationRequestId": "irr_1" });
        assert!(is_out(&[]));
        assert!(is_out(&[
            adjusted("Found", source()),
            adjusted(REASON, other)
        ]));
        assert!(!is_out(&[adjusted(REASON, source())]));
        assert!(is_out(&[adjusted(REASON, Value::Null)]));
        assert!(!is_out(&[
            adjusted(REASON, Value::Null),
            adjusted(REASON, source())
        ]));
        assert!(!is_out(&[adjusted(REASON, json!({ "orderId": "ord_2" }))]));
        let untold = json!({ "itemId": "inv_1", "quantityDelta": 1, "reason": REASON });
        assert!(!is_out(&[untold]));
        assert!(!returned.is_still_out(&[], "acc_1"));
    }
}

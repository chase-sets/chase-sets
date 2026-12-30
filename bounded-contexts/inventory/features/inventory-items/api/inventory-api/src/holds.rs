//! What a seller sets aside by hand, and lets go again: `POST /items/{id}/holds` of
//! `inventory-items/api/route.ts` and `POST /holds/{id}/release` of `holds/api/route.ts`.

use crate::{
    adjustments::NOT_WHOLE,
    mutations::{self, Adding, Making, Step, Stop, Work, event},
    reductions::{CLAIMED, HOLD_RELEASED, NOT_VALID},
    refused, stock,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{Pool, create_id, now};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

const FIELDS: [&str; 3] = ["quantity", "reason", "notes"];
const PLACED: &str = "inventory.hold.placed";
const PREFIX: &str = "hld_";
pub const NO_HOLD_ID: &str = "holdId must start with hld_.";
/// Why a seller lets a hold go.
const BY_HAND: &str = "manual";
/// Why a checkout does.
pub const CANCELLED: &str = "checkout-cancelled";

/// The kinds of change the receipts of a hold are of.
pub const CREATE: &str = "hold-create";
pub const RELEASE: &str = "hold-release";

pub const TOO_MANY: &str = "Holds cannot exceed the available quantity for an inventory item.";
pub const NO_REASON: &str = "Give a reason for the hold.";
pub const NOT_FOUND: &str = "Inventory hold not found.";
pub const NOT_ACTIVE: &str = "Only active holds can be released.";
pub const NOT_BY_HAND: &str = "Only manual inventory holds can be released by sellers.";
pub const NOT_A_CHECKOUTS: &str =
    "Only checkout inventory holds can be released by a cancelled checkout.";
/// What a seller reads instead of [`NOT_BY_HAND`].
pub const NOT_THEIRS: &str = "You can only release holds that were added by hand. Holds for orders and checkouts end on their own.";

/// What a seller sets aside.
#[derive(Debug, PartialEq)]
struct Placing {
    account: String,
    /// As the address has it.
    item: String,
    quantity: i64,
    reason: String,
    notes: Option<String>,
}

impl Placing {
    fn read(body: &Value, account: &str, item: &str) -> Result<Self, Stop> {
        let no_text = || Failed("a field that has no text".into());
        let zero = json!(0);
        let quantity = body.get("quantity").filter(|given| !given.is_null());
        let quantity = coerce::number(quantity.unwrap_or(&zero)).ok_or_else(no_text)?;
        let reason = coerce::text(body.get("reason")).ok_or_else(no_text)?;
        let notes = body.get("notes").and_then(Value::as_str).map(js::trim);
        let quantity = whole(&json!(quantity)).ok_or(Stop::refused(NOT_WHOLE))?;
        if quantity < 1 {
            return Err(Stop::refused(NOT_VALID));
        }
        Ok(Self {
            account: account.to_owned(),
            item: item.to_owned(),
            quantity,
            reason: js::trim(&reason).to_owned(),
            notes: notes.filter(|notes| !notes.is_empty()).map(str::to_owned),
        })
    }

    /// `normalizeInventoryMutationIntent`
    fn intent(&self) -> Value {
        json!({
            "holdId": null,
            "accountId": js::trim(&self.account),
            "itemId": js::trim(&self.item),
            "quantity": self.quantity,
            "reason": self.reason,
            "notes": self.notes,
            "purpose": "manual",
            "sourceRef": null,
            "expiresAt": null,
        })
    }
}

/// `POST /items/{id}/holds`
pub async fn place(dbs: [&Pool; 2], call: Call, item: &str) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let named = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, named, &FIELDS, |_| true).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let placing = match Placing::read(&body, &caller.account_id, item) {
        Ok(placing) => placing,
        Err(stop) => return stop.answer(),
    };
    let mut making = Making::new(dbs, &caller, call.trace, Some(&attempt), &call.commits, 2);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = set_aside(&mut work, &placing).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok(result) => Ok(Answer::new(
            StatusCode::CREATED,
            json!({ "id": result["holdId"], "version": result["version"], "status": "placed" }),
        )),
        Err(stop) => stop.answer(),
    }
}

async fn set_aside(work: &mut Work<'_>, of: &Placing) -> Result<Value, Stop> {
    let step = Step {
        path: "",
        family: CREATE,
        target: &of.item,
        intent: of.intent(),
    };
    if let Some(result) = work.accept(&step).await? {
        return Ok(result);
    }
    let keeping = Keeping {
        hold: &create_id("hld"),
        account: &of.account,
        item: &of.item,
        quantity: of.quantity,
        reason: &of.reason,
        notes: of.notes.as_deref(),
        purpose: "manual",
        source: Value::Null,
        expires: None,
        is_closed: false,
    };
    let result = keep(work, &keeping).await?;
    work.complete(&step, &result).await?;
    Ok(result)
}

/// What is to be kept of an item, for whom and until when.
pub struct Keeping<'a> {
    pub hold: &'a str,
    pub account: &'a str,
    pub item: &'a str,
    pub quantity: i64,
    pub reason: &'a str,
    pub notes: Option<&'a str>,
    pub purpose: &'static str,
    pub source: Value,
    pub expires: Option<&'a str>,
    /// The item is closed to those who decide on it already.
    pub is_closed: bool,
}

/// `planCreateHold` of a hold there is not. The item says that something was set aside, so that whoever
/// else takes of it at the same time finds it changed.
pub async fn keep(work: &mut Work<'_>, of: &Keeping<'_>) -> Result<Value, Stop> {
    let &Keeping {
        hold,
        account,
        item,
        quantity,
        ..
    } = of;
    let stock = stock::item(work, account, item).await?;
    let (version, total) = (stock.item.version, stock.item.total);
    let holds = stock::holds(work, account, item, total).await?;
    let kept: i64 = holds.active.iter().map(|held| held.quantity).sum();
    if total - kept < quantity {
        return Err(Stop::refused(TOO_MANY));
    }
    if of.reason.is_empty() {
        return Err(Stop::refused(NO_REASON));
    }
    let claim = json!({
        "itemId": item,
        "authorityRef": hold,
        "operation": "hold-placement",
        "quantity": quantity,
    });
    let placed = json!({
        "holdId": hold,
        "accountId": account,
        "itemId": item,
        "quantity": quantity,
        "reason": of.reason,
        "notes": of.notes,
        "purpose": of.purpose,
        "sourceRef": of.source,
        "expiresAt": of.expires,
    });
    if !of.is_closed {
        stock::close(work, account, item).await?;
    }
    let adding = [
        Adding {
            stream: stock::stream(item),
            version,
            events: vec![event(CLAIMED, claim)],
        },
        Adding {
            stream: stock::hold_stream(hold),
            version: 0,
            events: vec![event(PLACED, placed)],
        },
    ];
    work.append_all(&adding).await?;
    Ok(json!({ "holdId": hold, "version": 1 }))
}

/// `parseTypedIdBoundary` of the hold.
fn named(id: &str) -> Result<&str, Answer> {
    let id = js::trim(id);
    if id.starts_with(PREFIX) {
        return Ok(id);
    }
    Err(refused(NO_HOLD_ID))
}

/// `POST /holds/{id}/release`
pub async fn release(dbs: [&Pool; 2], call: Call, id: &str) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let attempt = call.header(mutations::NAMED);
    let (attempt, _) = match mutations::asked(call.body, attempt, &[], |_| true).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let hold = match named(id) {
        Ok(hold) => hold,
        Err(refused) => return Ok(refused),
    };
    let mut making = Making::new(dbs, &caller, call.trace, Some(&attempt), &call.commits, 0);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = let_go(&mut work, &caller.account_id, hold, "", BY_HAND).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok(result) => Ok(Answer::ok(
            json!({ "id": result["holdId"], "version": result["version"] }),
        )),
        Err(Stop::Refused(why)) if why == NOT_BY_HAND => Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "inventory_hold_not_seller_releasable",
            NOT_THEIRS,
        )),
        Err(stop) => stop.answer(),
    }
}

/// `releaseHold` of a hold's own history, whatever its page says. A seller lets go what was set aside
/// by hand, and a checkout what it keeps.
pub async fn let_go(
    work: &mut Work<'_>,
    account: &str,
    id: &str,
    path: &str,
    why: &str,
) -> Result<Value, Stop> {
    let step = Step {
        path,
        family: RELEASE,
        target: id,
        intent: json!({
            "accountId": js::trim(account),
            "holdId": id,
            "releaseReason": why,
        }),
    };
    if let Some(result) = work.accept(&step).await? {
        return Ok(result);
    }
    let history = stock::hold(work, id).await?;
    let hold = history
        .placed_for(account)
        .ok_or(Stop::refused(NOT_FOUND))?;
    if why == BY_HAND && !hold.is_by_hand {
        return Err(Stop::refused(NOT_BY_HAND));
    }
    if !history.is_active(hold.item, account)? {
        return Err(Stop::refused(NOT_ACTIVE));
    }
    if why == CANCELLED && history.until().is_none() {
        return Err(Stop::refused(NOT_A_CHECKOUTS));
    }
    stock::close(work, account, hold.item).await?;
    let released = json!({ "holdId": id, "releasedAt": now(), "releaseReason": why });
    let version = work
        .append(
            stock::hold_stream(id),
            history.version(),
            event(HOLD_RELEASED, released),
        )
        .await?;
    let result = json!({ "holdId": id, "version": version });
    work.complete(&step, &result).await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hold_is_of_a_whole_number_of_cards() {
        let read = |body: Value| Placing::read(&body, "acc_1", "inv_1");
        for (quantity, whole) in [
            (json!(2), 2),
            (json!("3"), 3),
            (json!([4]), 4),
            (json!(true), 1),
        ] {
            assert_eq!(
                read(json!({ "quantity": quantity })).unwrap().quantity,
                whole
            );
        }
        for (quantity, why) in [
            (json!(1.5), NOT_WHOLE),
            (json!("many"), NOT_WHOLE),
            (json!(1e300), NOT_WHOLE),
            (json!({}), NOT_WHOLE),
            (json!(0), NOT_VALID),
            (json!(-1), NOT_VALID),
            (Value::Null, NOT_VALID),
        ] {
            assert_eq!(
                read(json!({ "quantity": quantity })),
                Err(Stop::refused(why))
            );
        }
        assert_eq!(read(json!({})), Err(Stop::refused(NOT_VALID)));
        let odd = read(json!({ "quantity": 1, "reason": { "toString": 1 } }));
        assert!(matches!(odd, Err(Stop::Failed(_))));
    }

    #[test]
    fn a_hold_says_why_without_the_spaces_around_it() {
        let placing = |notes: Value| {
            let body = json!({ "quantity": 1, "reason": " For a show ", "notes": notes });
            Placing::read(&body, "acc_1", "inv_1").unwrap()
        };
        assert_eq!(placing(json!(" Table 4 ")).reason, "For a show");
        assert_eq!(
            placing(json!(" Table 4 ")).notes.as_deref(),
            Some("Table 4")
        );
        for none in [json!(" "), json!(4), Value::Null] {
            assert_eq!(placing(none).notes, None);
        }
        let intent = placing(Value::Null).intent();
        assert_eq!(intent["reason"], "For a show");
        assert_eq!(intent["purpose"], "manual");
    }

    #[test]
    fn a_hold_is_named_as_one() {
        assert_eq!(named(" hld_1\u{a0}"), Ok("hld_1"));
        for id in ["", "inv_1", "HLD_1", "hld"] {
            let refused = named(id).unwrap_err();
            assert_eq!(refused.status, StatusCode::BAD_REQUEST);
            assert_eq!(refused.body["error"]["message"], NO_HOLD_ID);
        }
    }
}

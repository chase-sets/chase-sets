//! More or less of what is in stock, and a lot whose cost was wrong: `POST /items/{id}/adjustments` of
//! `inventory-items/api/route.ts`, `adjustItem` of its `runtime.ts` and `reduceItem` of
//! `hold-collisions/api/runtime.ts`.

use crate::{
    acquired::{self, Acquired},
    certificates,
    collisions::{self, Mode, Plan},
    distinct,
    mutations::{self, Adding, Making, Step, Stop, Work, event},
    receipt_cost::Cost,
    receipts, refused, stock,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{Pool, Stored, create_id, now, read_stream};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Map, Value, json};

const FIELDS: [&str; 9] = [
    "quantityDelta",
    "reason",
    "reasonCode",
    "note",
    "collisionMode",
    "confirmSellerCannotFulfill",
    "receiptCost",
    "correctsEntryId",
    "acquisitionOccurredAt",
];
/// `inventoryCallerSelectableAdjustmentReasons`
pub const REASONS: [&str; 6] = [
    OFFLINE,
    "damaged",
    "lost",
    "found",
    CORRECTION,
    "intake",
];
const OFFLINE: &str = "sold-offline";
const CORRECTION: &str = "correction";
/// `inventoryHonorOfflineRoles`
pub const DECIDERS: [&str; 3] = ["manager", "owner", "platform-admin"];
/// `inventory_items.total_quantity` holds no more.
const MOST: i64 = i32::MAX as i64;

pub const ADJUSTED: &str = "inventory.item.adjusted";
const CLAIMED: &str = "inventory.item.stock-authority-claimed";
const HOLD_RELEASED: &str = "inventory.hold.released";
const RELEASED: &str = "inventory.reservation.released";
const COLLISION: &str = "hold-collision";

pub const FAILED: &str = "Request failed.";
pub const NO_REASON: &str = "Choose why the quantity changed.";
pub const NO_NOTE: &str = "The note must be text.";
pub const NO_MODE: &str = "Choose whether to keep the orders or keep this sale.";
pub const NOT_LESS: &str = "You can only do this when you're taking stock away.";
pub const NOT_SOLD: &str = "Choose Sold outside Chase Sets to keep this sale.";
pub const NOT_THEIRS: &str = "Only an owner or manager can keep a sale that cancels orders.";
pub const UNCONFIRMED: &str = "Confirm that the affected orders will be cancelled and refunded, and that this can lower your reputation.";

/// What a restock decision calls the change it makes.
pub const RESTOCKED: &str = "return-restocked";
pub const NOT_FOR_A_RETURN: &str =
    "Copies from a return go back into stock from the return. Choose another reason.";
pub const NOT_WHOLE: &str = "Inventory mutation quantity must be a safe integer.";
pub const NOT_VALID: &str = "Inventory mutation quantity is invalid.";
pub const NO_CORRECTION: &str =
    "A receipt correction requires a cost, a reason and no quantity change.";
pub const NOT_CURRENT: &str = "Correction requires the current cost entry for this receipt.";
pub const NO_LOT: &str = "Invalid receipt quantity.";
pub const ONLY_RECEIPTS: &str = "Only receipts can carry a cost.";
pub const NO_CHANGE: &str = "Quantity adjustments must change inventory.";
pub const TOO_FEW: &str = "Inventory quantity cannot fall below zero.";
pub const NOT_CONFIRMED: &str = "Only confirmed inventory reservations can be released.";

/// What is to become of the stock.
#[derive(Debug)]
enum What {
    /// The cost of a lot is another one. The stock stays as it is.
    Correction { entry: String, cost: Cost },
    More {
        quantity: i64,
        cost: Option<Cost>,
        acquired: Acquired,
    },
    Less {
        quantity: i64,
        mode: Mode,
        role: Option<String>,
    },
}

#[derive(Debug)]
struct Change {
    account: String,
    /// As the address has it.
    item: String,
    reason: String,
    code: Option<String>,
    /// None where nothing is said, and then the event says nothing either.
    note: Option<Option<String>>,
    what: What,
}

/// `inventoryMutationBoundary` asks no more than this of a body.
fn is_accepted(body: &Map<String, Value>) -> bool {
    let cost = body.get("receiptCost");
    cost.is_none_or(|cost| Cost::read(cost).is_some())
}

/// Why a body is not read any further: an answer of the route's, or what it throws.
enum Unread {
    Told(Box<Answer>),
    Stopped(Stop),
}

impl From<Stop> for Unread {
    fn from(stop: Stop) -> Self {
        Self::Stopped(stop)
    }
}

impl From<Failed> for Unread {
    fn from(failed: Failed) -> Self {
        Self::Stopped(failed.into())
    }
}

fn told(answer: Answer) -> Unread {
    Unread::Told(Box::new(answer))
}

impl Change {
    /// In the order the route looks at it, which decides what a body with several faults is told.
    fn read(body: &Value, account: &str, item: &str, role: Option<&str>) -> Result<Self, Unread> {
        let given = |name: &str| body.get(name).filter(|given| !given.is_null());
        let refuse = |message| Err(told(refused(message)));
        let no_text = || Failed("a field that has no text".into());

        let zero = json!(0);
        let delta = coerce::number(given("quantityDelta").unwrap_or(&zero)).ok_or_else(no_text)?;
        let code = given("reasonCode");
        let cost = body.get("receiptCost").and_then(Cost::read);
        let corrects = body.get("correctsEntryId");
        let entry = corrects.and_then(Value::as_str).map(js::trim);
        let entry = entry.filter(|entry| !entry.is_empty());
        let is_correction = delta == 0.0
            && entry.is_some()
            && cost.is_some()
            && code.is_some_and(|code| code == CORRECTION);
        if delta <= 0.0 && body.get("acquisitionOccurredAt").is_some()
            || delta < 0.0 && cost.is_some()
            || corrects.is_some() && !is_correction
        {
            return refuse(FAILED);
        }
        let mut code = match code {
            None => None,
            Some(code) => match code.as_str().filter(|code| REASONS.contains(code)) {
                Some(code) => Some(code),
                None => return refuse(NO_REASON),
            },
        };
        let note = match body.get("note") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(note)) => {
                let note = js::trim(note);
                Some((!note.is_empty()).then(|| note.to_owned()))
            }
            Some(_) => return refuse(NO_NOTE),
        };
        let mode = match given("collisionMode").map(Value::as_str) {
            None | Some(Some("protect-orders")) => Mode::ProtectOrders,
            Some(Some("honor-offline")) => Mode::HonorOffline,
            Some(_) => return refuse(NO_MODE),
        };
        if mode == Mode::HonorOffline {
            if delta >= 0.0 {
                return refuse(NOT_LESS);
            }
            if code.is_some_and(|code| code != OFFLINE) {
                return refuse(NOT_SOLD);
            }
            code = Some(OFFLINE);
            if !role.is_some_and(|role| DECIDERS.contains(&role)) {
                let code = "authorization_forbidden";
                let refusal = Answer::error(StatusCode::FORBIDDEN, code, NOT_THEIRS);
                return Err(told(refusal));
            }
            if body.get("confirmSellerCannotFulfill") != Some(&Value::Bool(true)) {
                let code = "honor_offline_confirmation_required";
                let refusal = Answer::error(StatusCode::BAD_REQUEST, code, UNCONFIRMED);
                return Err(told(refusal));
            }
        }
        let reason = coerce::text(body.get("reason")).ok_or_else(no_text)?;
        // Only what may add stock says when it was bought.
        let written = acquired::written(body.get("acquisitionOccurredAt"))?;
        let quantity = whole(&json!(delta)).ok_or(Stop::refused(NOT_WHOLE))?;
        let what = match (entry, cost) {
            (Some(entry), Some(cost)) => What::Correction {
                entry: entry.to_owned(),
                cost,
            },
            (_, cost) if quantity >= 0 => What::More {
                quantity,
                cost,
                acquired: Acquired::read(written)?,
            },
            _ => What::Less {
                quantity: -quantity,
                mode,
                role: role.map(str::to_owned),
            },
        };
        Ok(Self {
            account: account.to_owned(),
            item: item.to_owned(),
            reason: js::trim(&reason).to_owned(),
            code: code.map(str::to_owned),
            note,
            what,
        })
    }

    /// `normalizeInventoryMutationIntent`
    fn intent(&self) -> Value {
        let mut intent = json!({
            "operation": "adjustment",
            "accountId": js::trim(&self.account),
            "itemId": js::trim(&self.item),
            "quantityDelta": 0,
            "sourceRef": null,
        });
        self.say(&mut intent);
        match &self.what {
            What::Correction { entry, cost } => {
                intent["correctsEntryId"] = entry.as_str().into();
                intent["receiptCost"] = cost.intent();
            }
            What::More {
                quantity,
                cost,
                acquired,
            } => {
                intent["quantityDelta"] = (*quantity).into();
                if let Some(cost) = cost {
                    intent["receiptCost"] = cost.intent();
                }
                if *quantity > 0 {
                    intent["acquisitionOccurrence"] = acquired.intent();
                }
            }
            What::Less {
                quantity,
                mode,
                role,
            } => {
                intent["operation"] = "reduction".into();
                intent["quantityDelta"] = (-quantity).into();
                intent["mode"] = mode.name().into();
                intent["actorRole"] = role.as_deref().into();
            }
        }
        intent
    }

    /// Why it changed, as an intent and an event both say it.
    fn say(&self, to: &mut Value) {
        to["reason"] = self.reason.as_str().into();
        if let Some(code) = &self.code {
            to["reasonCode"] = code.as_str().into();
        }
        if let Some(note) = &self.note {
            to["note"] = note.as_deref().into();
        }
    }

    /// The event of an item there is now more or less of.
    fn adjusted(&self, delta: i64) -> Value {
        let mut payload = json!({
            "itemId": self.item,
            "quantityDelta": delta,
            "sourceRef": null,
        });
        self.say(&mut payload);
        payload
    }

    /// `ensureStockChangeReason`, for a change that no return asks for.
    fn needs_reason(&self) -> Result<(), Stop> {
        match self.reason.as_str() {
            "" => Err(Stop::refused(NO_REASON)),
            RESTOCKED => Err(Stop::refused(NOT_FOR_A_RETURN)),
            _ => Ok(()),
        }
    }
}

/// `POST /items/{id}/adjustments`
pub async fn adjust(
    dbs: [&Pool; 2],
    call: Call,
    item: &str,
    role: Option<&str>,
) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let named = call.header(mutations::NAMED);
    let (attempt, body) = match mutations::asked(call.body, named, &FIELDS, is_accepted).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let change = match Change::read(&body, &caller.account_id, item, role) {
        Ok(change) => change,
        Err(Unread::Told(answer)) => return Ok(*answer),
        Err(Unread::Stopped(stop)) => return stop.answer(),
    };
    let repeats = match change.what {
        What::Less { .. } => 2,
        _ => 0,
    };
    let mut making = Making::new(dbs, &caller, call.trace, &attempt, &call.commits, repeats);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = make(&mut work, &change).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    match done.await {
        Ok(result) => Ok(Answer::new(StatusCode::OK, answered(&result))),
        Err(stop) => stop.answer(),
    }
}

async fn make(work: &mut Work<'_>, change: &Change) -> Result<Value, Stop> {
    let step = Step {
        path: "",
        family: "item-adjust",
        target: &change.item,
        intent: change.intent(),
    };
    if let Some(result) = work.accept(&step).await? {
        return Ok(result);
    }
    let result = match &change.what {
        What::Correction { entry, cost } => correct(work, change, entry, cost).await?,
        What::More {
            quantity,
            cost,
            acquired,
        } => add(work, change, *quantity, cost.as_ref(), acquired).await?,
        What::Less {
            quantity,
            mode,
            role,
        } => take(work, change, *quantity, *mode, role.as_deref()).await?,
    };
    work.complete(&step, &result).await?;
    Ok(result)
}

/// `correctReceiptCost`. The expected version keeps two corrections apart, and no stock changes.
async fn correct(
    work: &mut Work<'_>,
    change: &Change,
    entry: &str,
    cost: &Cost,
) -> Result<Value, Stop> {
    if change.reason.is_empty() {
        return Err(Stop::refused(NO_CORRECTION));
    }
    let item = &change.item;
    let prior = receipts::prior(work, &change.account, item, entry).await?;
    let prior = prior.ok_or(Stop::refused(NOT_CURRENT))?;
    let quantity = prior.quantity.as_ref().and_then(whole);
    let quantity = quantity.filter(|quantity| *quantity > 0);
    let quantity = quantity.ok_or(Stop::refused(NO_LOT))?;
    let mut payload = json!({
        "itemId": item,
        "receiptId": prior.receipt_id,
        "correctsEntryId": entry,
        "reason": change.reason,
        "receipt": cost.fact(quantity),
    });
    if let Some(note) = &change.note {
        payload["note"] = note.as_deref().into();
    }
    let adding = Adding {
        stream: receipts::correction_stream(item),
        version: prior.corrections,
        events: vec![event(receipts::CORRECTED, payload)],
    };
    let stored = work.append_all(&[adding]).await?;
    let stored = stored.first().and_then(|stored| stored.first());
    let stored = stored.ok_or_else(|| Failed("an event that was stored is not told".into()))?;
    Ok(json!({ "itemId": item, "version": prior.stock, "receiptEntryId": stored.id }))
}

/// `adjustItem`, for what does not take stock away.
async fn add(
    work: &mut Work<'_>,
    change: &Change,
    quantity: i64,
    cost: Option<&Cost>,
    acquired: &Acquired,
) -> Result<Value, Stop> {
    if quantity == 0 && cost.is_some() {
        return Err(Stop::refused(ONLY_RECEIPTS));
    }
    let (account, id) = (&change.account, &change.item);
    let stock = stock::item(work, account, id).await?;
    let (version, total) = (stock.item.version, stock.item.total);
    // Only a history that can be read is added to.
    stock::holds(work, account, id, total).await?;
    if quantity == 0 {
        return Err(Stop::refused(NO_CHANGE));
    }
    if total.checked_add(quantity).is_none_or(|total| total > MOST) {
        return Err(Stop::refused(NOT_VALID));
    }
    let time::Parsed::Ms(ms) = time::parse(&now()) else {
        return Err(Failed("a clock that tells no time".into()).into());
    };
    let mut payload = change.adjusted(quantity);
    payload["acquisitionOccurrence"] = acquired.fact(ms)?;
    payload["receipt"] = cost.unwrap_or(&Cost::Unknown).fact(quantity);
    change.needs_reason()?;
    stock::close(work, account, id).await?;
    if total <= 0 {
        certificates::claim(work, account, id, &stock.card).await?;
    }
    let version = work
        .append(stock::stream(id), version, event(ADJUSTED, payload))
        .await?;
    Ok(json!({ "itemId": id, "version": version }))
}

/// `reduceItem`: what orders have is kept for them, unless the seller sold it to somebody else.
async fn take(
    work: &mut Work<'_>,
    change: &Change,
    quantity: i64,
    mode: Mode,
    role: Option<&str>,
) -> Result<Value, Stop> {
    // Asked before the item is: what orders have may leave nothing to take, and then the collision
    // alone is recorded.
    if quantity > MOST {
        return Err(Stop::refused(NOT_VALID));
    }
    change.needs_reason()?;
    let (account, id) = (&change.account, &change.item);
    let stock = stock::item(work, account, id).await?;
    let (version, total) = (stock.item.version, stock.item.total);
    if quantity > total {
        return Err(Stop::refused(TOO_FEW));
    }
    let holds = stock::holds(work, account, id, total).await?;
    let plan = Plan::new(total, quantity, mode, role, &holds.active)?;
    let applied = plan.as_ref().map_or(quantity, |plan| plan.applied);
    // One that takes nothing away still keeps a hold from being placed on what it found.
    let of_item = if applied == 0 {
        let claim = json!({
            "itemId": id,
            "authorityRef": format!("collision:{id}"),
            "operation": "stock-reduction",
            "quantity": quantity,
        });
        event(CLAIMED, claim)
    } else {
        event(ADJUSTED, change.adjusted(-applied))
    };
    let mut adding = vec![Adding {
        stream: stock::stream(id),
        version,
        events: vec![of_item],
    }];
    let released = plan.as_ref().map(Plan::released).unwrap_or_default();
    for (hold, [_, request]) in released {
        let stream = format!("inventory.reservation-{request}");
        let history = read_stream(work.session(), &stream, usize::MAX).await?;
        let time = now();
        let of_order = reservation_released(&history, &time)?;
        let of_hold = json!({ "holdId": hold.id, "releasedAt": time, "releaseReason": COLLISION });
        adding.push(Adding {
            stream: format!("inventory.hold-{}", hold.id),
            version: holds.version(&hold.id),
            events: vec![event(HOLD_RELEASED, of_hold)],
        });
        adding.push(Adding {
            stream,
            version: history.len() as i64,
            events: vec![event(RELEASED, of_order)],
        });
    }
    if let Some(plan) = &plan {
        let location = stock.item.location.as_deref();
        let location = location.ok_or_else(|| Failed("an item that is nowhere".into()))?;
        let collision = create_id("ihc");
        let of = json!({
            "collisionId": collision,
            "accountId": js::trim(account),
            "itemId": js::trim(id),
            "storageLocationId": js::trim(location),
            "reason": change.reason,
        });
        let recorded = plan.recorded(of, total, &now());
        adding.push(Adding {
            stream: format!("inventory.hold-collision-{collision}"),
            version: 0,
            events: vec![event(collisions::RECORDED, recorded)],
        });
    }
    stock::close(work, account, id).await?;
    work.append_all(&adding).await?;
    for (at, (hold, _)) in released.iter().enumerate() {
        let step = Step {
            path: &format!("/collision-release-{at}"),
            family: "hold-release",
            target: &hold.id,
            intent: json!({
                "accountId": js::trim(account),
                "holdId": js::trim(&hold.id),
                "releaseReason": COLLISION,
            }),
        };
        if work.accept(&step).await?.is_none() {
            let result = json!({ "holdId": hold.id, "version": holds.version(&hold.id) + 1 });
            work.complete(&step, &result).await?;
        }
    }
    Ok(json!({
        "itemId": id,
        "version": version + 1,
        "requestedQuantity": quantity,
        "appliedQuantity": applied,
        "refusedQuantity": plan.as_ref().map_or(0, |plan| plan.refused),
        "collision": plan.as_ref().map(Plan::told),
    }))
}

/// `ReleaseInventoryReservation`, of a reservation that stands.
fn reservation_released(history: &[Stored], now: &str) -> Result<Value, Stop> {
    let mut confirmed = None;
    for event in history {
        match event.kind.as_str() {
            "inventory.reservation.confirmed" => confirmed = Some(&event.payload),
            "inventory.reservation.rejected" | RELEASED => confirmed = None,
            _ => return Err(Failed("a stored event is not one of a reservation".into()).into()),
        }
    }
    let of = confirmed.ok_or(Stop::refused(NOT_CONFIRMED))?;
    Ok(json!({
        "reservationRequestId": of["reservationRequestId"],
        "orderId": of["orderId"],
        "holdId": of["holdId"],
        "sellerAccountId": of["sellerAccountId"],
        "releasedAt": now,
        "releaseReason": COLLISION,
    }))
}

/// What the route makes of a result, whether it was made now or is told again.
fn answered(result: &Value) -> Value {
    let collision = result.get("collision").filter(|plan| !plan.is_null());
    let entry = result.get("receiptEntryId");
    let status = match (collision, entry) {
        (Some(_), _) => "hold-collision-recorded",
        (None, Some(_)) => "receipt-cost-corrected",
        (None, None) => "adjusted",
    };
    let mut answer = json!({
        "id": result["itemId"],
        "version": result["version"],
        "status": status,
    });
    if let Some(entry) = entry {
        answer["receiptEntryId"] = entry.clone();
    }
    if let Some(collision) = collision {
        answer["collision"] = collision.clone();
        answer["message"] = message(collision).into();
    }
    answer
}

fn message(collision: &Value) -> String {
    let orders = collision["affectedOrders"].as_array();
    let orders = orders.map(Vec::as_slice).unwrap_or_default();
    if collision["mode"] == Mode::HonorOffline.name() {
        let count = orders.len();
        return format!("{count} orders can't be filled now. They'll be cancelled and refunded.");
    }
    let kept = &collision["refusedQuantity"];
    let mut message = format!("{kept} are set aside for orders, so they weren't removed.");
    if !orders.is_empty() {
        let orders = orders.iter().filter_map(|order| order["orderId"].as_str());
        let orders = distinct(orders).join(", ");
        message += &format!(" Orders that need this stock: {orders}.");
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(body: &Value, role: Option<&str>) -> Result<Change, (u16, String)> {
        Change::read(body, "acc_1", "inv_1", role).map_err(|unread| {
            let answer = match unread {
                Unread::Told(answer) => *answer,
                Unread::Stopped(stop) => match stop.answer() {
                    Ok(answer) => answer,
                    Err(_) => return (500, String::new()),
                },
            };
            let message = answer.body["error"]["message"].as_str().unwrap().to_owned();
            (answer.status.as_u16(), message)
        })
    }

    fn and(mut body: Value, more: &Value) -> Value {
        let fields = body.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        body
    }

    fn with(more: &Value) -> Value {
        and(json!({ "quantityDelta": 1, "reason": " Found it " }), more)
    }

    #[test]
    fn a_body_is_refused_for_its_first_fault() {
        let unknown = json!({ "kind": "unknown" });
        for (more, said) in [
            (
                json!({ "quantityDelta": 0, "acquisitionOccurredAt": null }),
                FAILED,
            ),
            (
                json!({ "quantityDelta": -1, "acquisitionOccurredAt": "" }),
                FAILED,
            ),
            (
                json!({ "quantityDelta": "-1", "receiptCost": unknown }),
                FAILED,
            ),
            (json!({ "correctsEntryId": "evt_1" }), FAILED),
            (
                json!({ "correctsEntryId": null, "reasonCode": "gone" }),
                FAILED,
            ),
            (
                json!({ "reasonCode": "sold-external-channel", "note": 1 }),
                NO_REASON,
            ),
            (json!({ "reasonCode": 1 }), NO_REASON),
            (json!({ "reasonCode": RESTOCKED }), NO_REASON),
            (json!({ "note": false, "collisionMode": "any" }), NO_NOTE),
            (json!({ "collisionMode": "any" }), NO_MODE),
            (json!({ "collisionMode": 1 }), NO_MODE),
            (json!({ "collisionMode": "honor-offline" }), NOT_LESS),
            (
                json!({ "collisionMode": "honor-offline", "quantityDelta": null }),
                NOT_LESS,
            ),
            (json!({ "acquisitionOccurredAt": 1 }), acquired::NO_TEXT),
            (
                json!({ "quantityDelta": 0.5, "acquisitionOccurredAt": "soon" }),
                NOT_WHOLE,
            ),
            (json!({ "quantityDelta": "many" }), NOT_WHOLE),
            (json!({ "quantityDelta": -1.5 }), NOT_WHOLE),
            (
                json!({ "quantityDelta": 9_007_199_254_740_992_i64 }),
                NOT_WHOLE,
            ),
            (
                json!({ "acquisitionOccurredAt": "soon" }),
                acquired::NO_INSTANT,
            ),
        ] {
            let told = read(&with(&more), Some("owner")).unwrap_err();
            assert_eq!(told, (400, said.to_owned()), "{more}");
        }
        for name in ["reason", "quantityDelta"] {
            let odd = with(&json!({ name: { "toString": 1 } }));
            assert_eq!(read(&odd, None).unwrap_err().0, 500);
        }
    }

    #[test]
    fn a_correction_says_what_it_corrects_and_changes_no_stock() {
        let whole = with(&json!({
            "quantityDelta": 0, "correctsEntryId": " evt_1 ", "receiptCost": { "kind": "unknown" },
            "reasonCode": "correction",
        }));
        let change = read(&whole, None).unwrap();
        assert!(matches!(&change.what, What::Correction { entry, .. } if entry == "evt_1"));
        assert_eq!(
            change.intent(),
            json!({
                "operation": "adjustment", "accountId": "acc_1", "itemId": "inv_1", "quantityDelta": 0,
                "sourceRef": null, "reason": "Found it", "reasonCode": "correction",
                "correctsEntryId": "evt_1", "receiptCost": { "kind": "unknown" },
            })
        );
        let refusal = (400, FAILED.to_owned());
        for (name, value) in [
            ("quantityDelta", json!(1)),
            ("quantityDelta", json!("many")),
            ("correctsEntryId", json!(" ")),
            ("correctsEntryId", json!(1)),
            ("reasonCode", json!("found")),
            ("reasonCode", json!(null)),
        ] {
            let body = and(whole.clone(), &json!({ name: value }));
            assert_eq!(read(&body, None).unwrap_err(), refusal, "{name}");
        }
        let mut body = whole;
        body.as_object_mut().unwrap().remove("receiptCost");
        assert_eq!(read(&body, None).unwrap_err(), refusal);
    }

    #[test]
    fn only_who_may_decide_it_lets_a_sale_win_over_orders() {
        let body = |more: Value| {
            let sale = json!({ "quantityDelta": -2, "collisionMode": "honor-offline" });
            and(with(&sale), &more)
        };
        let sure = json!({ "confirmSellerCannotFulfill": true });
        for role in DECIDERS {
            let change = read(&body(sure.clone()), Some(role)).unwrap();
            assert_eq!(change.code.as_deref(), Some("sold-offline"));
            let intent = change.intent();
            assert_eq!(intent["operation"], "reduction");
            assert_eq!(intent["quantityDelta"], -2);
            assert_eq!(intent["mode"], "honor-offline");
            assert_eq!(intent["actorRole"], role);
        }
        for role in [None, Some("member"), Some("Owner")] {
            let refusal = (403, NOT_THEIRS.to_owned());
            assert_eq!(read(&body(json!({})), role).unwrap_err(), refusal);
        }
        for more in [json!({}), json!({ "confirmSellerCannotFulfill": "true" })] {
            let refusal = (400, UNCONFIRMED.to_owned());
            assert_eq!(read(&body(more), Some("owner")).unwrap_err(), refusal);
        }
        let other = body(json!({ "reasonCode": "lost" }));
        assert_eq!(read(&other, None).unwrap_err(), (400, NOT_SOLD.to_owned()));
    }

    #[test]
    fn an_intent_says_only_what_was_said() {
        let change = read(&with(&json!({ "note": " ", "reasonCode": null })), None).unwrap();
        assert_eq!(
            change.intent(),
            json!({
                "operation": "adjustment", "accountId": "acc_1", "itemId": "inv_1", "quantityDelta": 1,
                "sourceRef": null, "reason": "Found it", "note": null,
                "acquisitionOccurrence": { "kind": "unknown" },
            })
        );
        let change = read(&json!({ "quantityDelta": "-3" }), None).unwrap();
        assert_eq!(
            change.intent(),
            json!({
                "operation": "reduction", "accountId": "acc_1", "itemId": "inv_1", "quantityDelta": -3,
                "sourceRef": null, "reason": "", "mode": "protect-orders", "actorRole": null,
            })
        );
        assert_eq!(change.needs_reason(), Err(Stop::refused(NO_REASON)));
        let change = read(&with(&json!({ "reason": " return-restocked " })), None).unwrap();
        assert_eq!(change.needs_reason(), Err(Stop::refused(NOT_FOR_A_RETURN)));
        let change = read(&with(&json!({ "reason": "Return-restocked" })), None).unwrap();
        assert_eq!(change.needs_reason(), Ok(()));
        // Neither more nor less: it is refused once the item is known.
        let change = read(&json!({}), None).unwrap();
        assert!(matches!(change.what, What::More { quantity: 0, .. }));
        assert!(change.intent().get("acquisitionOccurrence").is_none());
    }

    #[test]
    fn a_reservation_is_released_while_it_stands() {
        let event = |kind: &str| Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload: json!({
                "reservationRequestId": "irr_1", "orderId": "ord_1", "holdId": "hld_1", "sellerAccountId": "acc_1",
                "quantity": 1,
            }),
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let confirmed = || event("inventory.reservation.confirmed");
        assert_eq!(
            reservation_released(&[confirmed()], "now"),
            Ok(json!({
                "reservationRequestId": "irr_1", "orderId": "ord_1", "holdId": "hld_1", "sellerAccountId": "acc_1",
                "releasedAt": "now", "releaseReason": "hold-collision",
            }))
        );
        for history in [
            vec![],
            vec![confirmed(), event(RELEASED)],
            vec![event("inventory.reservation.rejected")],
        ] {
            let refusal = Err(Stop::refused(NOT_CONFIRMED));
            assert_eq!(reservation_released(&history, "now"), refusal);
        }
        let odd = reservation_released(&[event("other")], "now");
        assert!(matches!(odd, Err(Stop::Failed(_))));
    }

    #[test]
    fn an_answer_says_what_became_of_the_orders() {
        let result = json!({ "itemId": "inv_1", "version": 3 });
        for (more, told) in [
            (
                json!({ "collision": null }),
                r#"{"id":"inv_1","version":3,"status":"adjusted"}"#,
            ),
            (
                json!({ "receiptEntryId": "evt_1" }),
                r#"{"id":"inv_1","version":3,"status":"receipt-cost-corrected","receiptEntryId":"evt_1"}"#,
            ),
        ] {
            assert_eq!(answered(&and(result.clone(), &more)).to_string(), told);
        }
        let orders =
            |ids: &[&str]| -> Value { ids.iter().map(|id| json!({ "orderId": id })).collect() };
        for (mode, refused, orders, said) in [
            (
                "protect-orders",
                1200,
                orders(&[]),
                "1200 are set aside for orders, so they weren't removed.",
            ),
            (
                "protect-orders",
                2,
                orders(&["ord_2", "ord_1", "ord_2"]),
                "2 are set aside for orders, so they weren't removed. Orders that need this stock: ord_2, ord_1.",
            ),
            (
                "honor-offline",
                0,
                orders(&["ord_1"]),
                "1 orders can't be filled now. They'll be cancelled and refunded.",
            ),
        ] {
            let collision =
                json!({ "mode": mode, "refusedQuantity": refused, "affectedOrders": orders });
            let answer = answered(&json!({ "collision": collision }));
            assert_eq!(answer["status"], "hold-collision-recorded");
            assert_eq!(answer["message"], said);
        }
    }
}

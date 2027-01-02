//! More or less of what is in stock, and a lot whose cost was wrong: `POST /items/{id}/adjustments` of
//! `inventory-items/api/route.ts` and `adjustItem` of its `runtime.ts`.

use crate::{
    acquired::{self, Acquired},
    certificates,
    collisions::Mode,
    distinct,
    mutations::{self, Adding, Attempt, Making, Step, Stop, Work, event},
    receipt_cost::Cost,
    receipts,
    reductions::{
        self, COLLISION, MOST, NO_REASON, NOT_VALID, OFFLINE, Reduced, Reduction, needs_reason,
        reduce,
    },
    refused,
    stock::{self, Stock},
};
use chase_sets_api_mounts::{Answer, Call, Caller, Commits, Failed, coerce};
use chase_sets_event_store::{Pool, Trace};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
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
pub const REASONS: [&str; 6] = [OFFLINE, "damaged", "lost", "found", CORRECTION, "intake"];
const CORRECTION: &str = "correction";

pub const ADJUSTED: &str = "inventory.item.adjusted";

pub const FAILED: &str = "Request failed.";
pub const NO_NOTE: &str = "The note must be text.";
pub const NO_MODE: &str = "Choose whether to keep the orders or keep this sale.";
pub const NOT_LESS: &str = "You can only do this when you're taking stock away.";
pub const NOT_SOLD: &str = "Choose Sold outside Chase Sets to keep this sale.";

pub const NOT_WHOLE: &str = "Inventory mutation quantity must be a safe integer.";
pub const NO_CORRECTION: &str =
    "A receipt correction requires a cost, a reason and no quantity change.";
pub const NOT_CURRENT: &str = "Correction requires the current cost entry for this receipt.";
pub const CARD_CORRECTED: &str =
    "This card's details were corrected. Change its cost on the item it is now.";
pub const NO_LOT: &str = "Invalid receipt quantity.";
pub const ONLY_RECEIPTS: &str = "Only receipts can carry a cost.";
pub const NO_CHANGE: &str = "Quantity adjustments must change inventory.";

/// What is to become of the stock.
#[derive(Debug)]
pub enum What {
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

impl What {
    /// How much more there is to be.
    pub fn delta(&self) -> i64 {
        match self {
            Self::Correction { .. } => 0,
            Self::More { quantity, .. } => *quantity,
            Self::Less { quantity, .. } => -quantity,
        }
    }
}

#[derive(Debug)]
pub struct Change {
    pub account: String,
    /// As the address has it.
    pub item: String,
    pub reason: String,
    pub code: Option<String>,
    /// None where nothing is said, and then the event says nothing either.
    pub note: Option<Option<String>>,
    /// The order whose stock came back, if any.
    pub source: Value,
    pub what: What,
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
            reductions::let_win(role, body).map_err(told)?;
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
            source: Value::Null,
            what,
        })
    }

    /// `normalizeInventoryMutationIntent`
    fn intent(&self) -> Value {
        let mut intent = json!({
            "operation": "adjustment",
            "accountId": js::trim(&self.account),
            "itemId": js::trim(&self.item),
            "quantityDelta": self.what.delta(),
            "sourceRef": self.source,
        });
        if let Some(source) = intent["sourceRef"].as_object_mut() {
            for named in source.values_mut() {
                *named = named.as_str().map(js::trim).into();
            }
        }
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
                if let Some(cost) = cost {
                    intent["receiptCost"] = cost.intent();
                }
                if *quantity > 0 {
                    intent["acquisitionOccurrence"] = acquired.intent();
                }
            }
            What::Less { mode, role, .. } => {
                intent["operation"] = "reduction".into();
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
            "sourceRef": self.source,
        });
        self.say(&mut payload);
        payload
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
    match made(dbs, &caller, call.trace, &call.commits, &attempt, &change).await {
        Ok(result) => Ok(Answer::new(StatusCode::OK, answered(&result))),
        Err(stop) => stop.answer(),
    }
}

/// Makes a change under its name, and answers what it came to then or before.
pub async fn made(
    dbs: [&Pool; 2],
    caller: &Caller,
    trace: Option<Trace>,
    commits: &Commits,
    attempt: &Attempt,
    change: &Change,
) -> Result<Value, Stop> {
    let repeats = match change.what {
        What::Less { .. } => 2,
        _ => 0,
    };
    let mut making = Making::new(dbs, caller, trace, Some(attempt), commits, repeats);
    loop {
        let mut work = making.begin().await?;
        let done = make(&mut work, change, "").await;
        if let Some(done) = making.finish(work, done).await? {
            return Ok(done);
        }
    }
}

/// Puts what came back from an order in stock again, as a part of the change that says so.
pub async fn restock(
    work: &mut Work<'_>,
    account: &str,
    item: &str,
    quantity: i64,
    source: &Value,
    reason: &str,
) -> Result<(), Stop> {
    let change = Change {
        account: account.to_owned(),
        item: item.to_owned(),
        reason: reason.to_owned(),
        code: Some(reason.to_owned()),
        note: None,
        source: source.clone(),
        what: What::More {
            quantity,
            cost: None,
            acquired: Acquired::read(None)?,
        },
    };
    make(work, &change, "/restock-stock").await.map(|_| ())
}

/// Adds what a listing asks for and an item has not, as a part of the change that puts it on sale.
pub async fn fill(
    work: &mut Work<'_>,
    account: &str,
    item: &str,
    quantity: i64,
) -> Result<(), Stop> {
    let change = Change {
        account: account.to_owned(),
        item: item.to_owned(),
        reason: "Automatic listing stock".to_owned(),
        code: Some("intake".to_owned()),
        note: None,
        source: Value::Null,
        what: What::More {
            quantity,
            cost: None,
            acquired: Acquired::read(None)?,
        },
    };
    make(work, &change, "/listing-adjustment").await.map(|_| ())
}

/// Adds copies that are counted in with others, as a part of the change that has the receipt.
pub async fn count_in(
    work: &mut Work<'_>,
    account: &str,
    item: &str,
    quantity: i64,
    cost: Option<&Cost>,
) -> Result<(), Stop> {
    let acquired = Acquired::read(None)?;
    let change = Change {
        account: account.to_owned(),
        item: item.to_owned(),
        reason: "Counted in".to_owned(),
        code: Some("intake".to_owned()),
        note: None,
        source: Value::Null,
        what: What::More {
            quantity,
            cost: cost.cloned(),
            acquired: acquired.clone(),
        },
    };
    let added = add(work, &change, quantity, cost, &acquired).await;
    added.map(|_| ())
}

async fn make(work: &mut Work<'_>, change: &Change, path: &str) -> Result<Value, Stop> {
    let step = Step {
        path,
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
    let quantity = prior.quantity.as_ref().and_then(Value::as_f64);
    if prior.is_corrected && quantity.is_none_or(|quantity| quantity <= 1.0) {
        return Err(Stop::refused(CARD_CORRECTED));
    }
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
    let mut payload = change.adjusted(quantity);
    payload["acquisitionOccurrence"] = acquired.fact(acquired::clock()?)?;
    payload["receipt"] = cost.unwrap_or(&Cost::Unknown).fact(quantity);
    // Only what a return puts back says where it is from.
    if change.source.is_null() {
        needs_reason(&change.reason)?;
    }
    stock::close(work, account, id).await?;
    if total <= 0 {
        certificates::claim(work, account, id, &stock.card).await?;
    }
    let version = work
        .append(stock::stream(id), version, event(ADJUSTED, payload))
        .await?;
    Ok(json!({ "itemId": id, "version": version }))
}

/// Less than there was. Each order that gives way has a receipt below that of the change.
async fn take(
    work: &mut Work<'_>,
    change: &Change,
    quantity: i64,
    mode: Mode,
    role: Option<&str>,
) -> Result<Value, Stop> {
    let whose = [&change.account, &change.item].map(String::as_str);
    let reduction = Reduction::new(whose, &change.reason, quantity, mode, role)?;
    let less = |_: &Stock, applied: i64| vec![event(ADJUSTED, change.adjusted(-applied))];
    let Reduced { result, released } = reduce(work, &reduction, less).await?;
    for (at, (hold, version)) in released.iter().enumerate() {
        let step = Step {
            path: &format!("/collision-release-{at}"),
            family: "hold-release",
            target: hold,
            intent: json!({
                "accountId": js::trim(&change.account),
                "holdId": js::trim(hold),
                "releaseReason": COLLISION,
            }),
        };
        if work.accept(&step).await?.is_none() {
            let result = json!({ "holdId": hold, "version": version });
            work.complete(&step, &result).await?;
        }
    }
    Ok(result)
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
            (json!({ "reasonCode": reductions::RESTOCKED }), NO_REASON),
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
        for role in reductions::DECIDERS {
            let change = read(&body(sure.clone()), Some(role)).unwrap();
            assert_eq!(change.code.as_deref(), Some("sold-offline"));
            let intent = change.intent();
            assert_eq!(intent["operation"], "reduction");
            assert_eq!(intent["quantityDelta"], -2);
            assert_eq!(intent["mode"], "honor-offline");
            assert_eq!(intent["actorRole"], role);
        }
        for role in [None, Some("member"), Some("Owner")] {
            let refusal = (403, reductions::NOT_THEIRS.to_owned());
            assert_eq!(read(&body(json!({})), role).unwrap_err(), refusal);
        }
        for more in [json!({}), json!({ "confirmSellerCannotFulfill": "true" })] {
            let refusal = (400, reductions::UNCONFIRMED.to_owned());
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
        // Neither more nor less: it is refused once the item is known.
        let change = read(&json!({}), None).unwrap();
        assert!(matches!(change.what, What::More { quantity: 0, .. }));
        assert!(change.intent().get("acquisitionOccurrence").is_none());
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

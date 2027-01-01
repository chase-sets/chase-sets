//! A sale outside Chase Sets: `POST /items/{id}/offline-sales` of `inventory-items/api/route.ts` and
//! `offline-sale-outcome.ts`.
//!
//! The seller's form names each sale by a key, and takes a new one once it is told that a sale was
//! refused. So whatever may still be recorded under a key, or was, is never told as refused: a sale
//! would be recorded twice.

use crate::{
    adjustments::ADJUSTED,
    collisions::Mode,
    digest,
    mutations::{Making, Stop, Work, event, text},
    reductions::{self, OFFLINE, Reduction, reduce},
    refused,
    stock::Stock,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce, money, rows};
use chase_sets_event_store::{Pool, Type, create_id, now};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{
    borrow::Cow,
    time::{Duration, Instant},
};

const FIELDS: [&str; 7] = [
    "quantity",
    "salePriceAmount",
    "channel",
    "note",
    "collisionMode",
    "confirmSellerCannotFulfill",
    "idempotencyKey",
];
/// `inventoryOfflineSaleChannels`
pub const CHANNELS: [&str; 3] = ["in-store", "card-show", "other"];
/// `COMMAND_KEY_MAX_LENGTH`
const LONGEST: usize = 200;
/// `OFFLINE_SALE_RECORDING_LIMIT_MS`. What a seller is told about a sale nobody can confirm rests on it.
const LIMIT: Duration = Duration::from_secs(60);
/// `Number.MAX_SAFE_INTEGER`
const SAFE: f64 = 9_007_199_254_740_991.0;

/// What `ConfigurationEpochError` begins with.
const EPOCH: &str = "Configuration epoch: ";
const RECORDED: &str = "inventory.item.offline-sale-recorded";
const REASON: &str = "Offline sale";

pub const NO_JSON: &str = "The request body must be JSON.";
pub const NO_OBJECT: &str = "Offline sale request must be an object.";
pub const NOT_WHOLE: &str = "Offline sales require a positive whole-number quantity.";
pub const NO_PRICE: &str = "Offline sale price must be a canonical per-unit amount.";
pub const NO_CHANNEL: &str = "Offline sales require an in-store, card-show, or other channel.";
pub const NO_NOTE: &str = "Offline sale note must be text.";
pub const NO_MODE: &str = "Offline sale collision mode is invalid.";
pub const NOT_SURE: &str = "Offline sale confirmation must be a boolean.";
pub const NO_KEY: &str = "The idempotency key is required.";
pub const LONG_KEY: &str = "The idempotency key must be 200 characters or fewer.";
pub const ODD_KEY: &str = "The idempotency key contains characters that cannot be used.";

pub const UNKNOWN: &str = "We couldn't confirm this sale, and it may already be recorded. Press Record sale again without changing anything. It won't be recorded twice. If you keep seeing this, wait 10 minutes after your last try, then look for the sale in the item's Stock history. If it isn't there, open the item again and enter the sale.";
pub const CHANGING: &str = "The item's stock was still changing, so this try didn't go through. Press Record sale again without changing anything. The sale won't be recorded twice. If you keep seeing this, contact support. Before you enter the sale again, wait 10 minutes after your last try and look for it in the item's Stock history.";
pub const OTHER_DETAILS: &str = "You already sent this form with different details, and that sale may be recorded. Wait 10 minutes after your last try, then look for it in the item's Stock history. If it isn't there, or this is another sale, open the item again and enter it.";

/// Waits for another sale by the same key, which is still being recorded.
pub const CLAIM: &str = "INSERT INTO inventory_item_adjustment_idempotency \
    (idempotency_key, account_id, item_id, command_fingerprint, claim_generation, status, created_at) \
    VALUES ($1, $2, $3, $4, $5, 'in_progress', now()) ON CONFLICT (idempotency_key) DO NOTHING";
/// A statement of its own, which sees what the other sale committed meanwhile.
pub const CLAIMED: &str = "SELECT command_fingerprint, status, result_item_id, result_version, result_collision \
    FROM inventory_item_adjustment_idempotency WHERE idempotency_key = $1";
pub const COMPLETE: &str = "UPDATE inventory_item_adjustment_idempotency \
    SET status = 'completed', result_item_id = $4, result_version = $5, result_collision = $6::text::jsonb, \
        completed_at = now() \
    WHERE idempotency_key = $1 AND status = 'in_progress' AND command_fingerprint = $2 AND claim_generation = $3";

/// What a seller sold.
#[derive(Debug, PartialEq)]
struct Sale {
    quantity: i64,
    /// Of one, in dollars and cents.
    price: Option<String>,
    channel: String,
    /// None where nothing is said, and then the event says nothing either.
    note: Option<Option<String>>,
    mode: Mode,
    key: String,
}

/// The first field nobody knows, in the order JavaScript has the fields of an object.
fn unknown(body: &Map<String, Value>) -> Option<&str> {
    let index = |name: &&str| {
        let number = name.parse::<u32>().ok();
        number.filter(|number| *number < u32::MAX && number.to_string() == **name)
    };
    let names = body.keys().map(String::as_str);
    let unknown = names.filter(|name| !FIELDS.contains(name));
    unknown.min_by_key(|name| index(name).map_or(u64::MAX, u64::from))
}

/// `readCommandKey`
fn key(given: Option<&Value>) -> Result<&str, &'static str> {
    let key = js::trim(given.and_then(Value::as_str).unwrap_or_default());
    if key.is_empty() {
        Err(NO_KEY)
    } else if js::length(key) > LONGEST {
        Err(LONG_KEY)
    } else if key.contains(char::is_control) {
        Err(ODD_KEY)
    } else {
        Ok(key)
    }
}

/// `isCanonicalMoneyAmount`
fn is_price(text: &str) -> bool {
    let cents = money::cents(text).filter(|cents| *cents >= 0);
    cents.is_some_and(|cents| money::amount(cents) == text)
}

impl Sale {
    /// `parseOfflineSaleRequest`, which tells a body with several faults of the first.
    fn read(body: &Value) -> Result<Self, Cow<'static, str>> {
        let fields = body.as_object().ok_or(NO_OBJECT)?;
        if let Some(name) = unknown(fields) {
            return Err(format!("Offline sale request contains unsupported field: {name}.").into());
        }
        let given = |name: &str| fields.get(name).filter(|given| !given.is_null());
        let quantity = given("quantity").and_then(Value::as_f64);
        let quantity = quantity.filter(|quantity| *quantity > 0.0 && quantity.fract() == 0.0);
        // There is never as much, so that what is too much for a whole number here is refused as well.
        let quantity = quantity.ok_or(NOT_WHOLE)?.min(SAFE) as i64;
        let price = match given("salePriceAmount") {
            None => None,
            Some(price) => Some(
                price
                    .as_str()
                    .filter(|price| is_price(price))
                    .ok_or(NO_PRICE)?,
            ),
        };
        let channel = given("channel").and_then(Value::as_str);
        let channel = channel.filter(|channel| CHANNELS.contains(channel));
        let channel = channel.ok_or(NO_CHANNEL)?;
        let note = match fields.get("note") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(note) => {
                let note = js::trim(note.as_str().ok_or(NO_NOTE)?);
                Some((!note.is_empty()).then(|| note.to_owned()))
            }
        };
        let mode = match given("collisionMode").map(Value::as_str) {
            None | Some(Some("protect-orders")) => Mode::ProtectOrders,
            Some(Some("honor-offline")) => Mode::HonorOffline,
            Some(_) => return Err(NO_MODE.into()),
        };
        let key = key(fields.get("idempotencyKey"))?;
        let sure = fields.get("confirmSellerCannotFulfill");
        if sure.is_some_and(|sure| !sure.is_boolean()) {
            return Err(NOT_SURE.into());
        }
        Ok(Self {
            quantity,
            price: price.map(str::to_owned),
            channel: channel.to_owned(),
            note,
            mode,
            key: key.to_owned(),
        })
    }

    /// `inventoryAdjustmentCommandFingerprint`, of the same bytes, whose order counts.
    fn fingerprint(&self, account: &str, item: &str) -> String {
        digest(&js::stringify(&json!({
            "accountId": account,
            "itemId": item,
            "quantityDelta": -self.quantity,
            "reason": REASON,
            "sourceRef": null,
            "reasonCode": OFFLINE,
            "note": self.note.as_ref().and_then(Option::as_deref),
            "salePriceAmount": self.price,
            "channel": self.channel,
            "collisionMode": self.mode.name(),
        })))
    }

    /// `RecordOfflineSale`
    fn events(&self, item: &str, stock: &Stock, quantity: i64) -> [Value; 2] {
        let mut adjusted = json!({
            "itemId": item,
            "quantityDelta": -quantity,
            "reason": REASON,
            "reasonCode": OFFLINE,
            "sourceRef": null,
            "requestIdempotencyKey": self.key,
        });
        if let Some(note) = &self.note {
            adjusted["note"] = note.as_deref().into();
        }
        let mut recorded = json!({
            "itemId": item,
            "quantity": quantity,
            "salePriceAmount": self.price,
            "channel": self.channel,
            "storageLocationId": stock.item.location,
            "recordedAt": now(),
        });
        if let Some(cost) = &stock.cost {
            recorded["acquisitionCostAmount"] = cost.clone();
        }
        [adjusted, recorded]
    }
}

/// `POST /items/{id}/offline-sales`
pub async fn record(
    dbs: [&Pool; 2],
    call: Call,
    item: &str,
    role: Option<&str>,
) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let body = match call.body.read().await {
        Ok(body) => body,
        Err(unread) => return Ok(unread),
    };
    let Some(body) = coerce::parse(&body) else {
        return Ok(refused(NO_JSON));
    };
    let sale = match Sale::read(&body) {
        Ok(sale) => sale,
        Err(why) => return Ok(refused(&why)),
    };
    if sale.mode == Mode::HonorOffline
        && let Err(refusal) = reductions::let_win(role, &body)
    {
        return Ok(refusal);
    }
    let whose = [caller.account_id.as_str(), item];
    let reduction = match Reduction::new(whose, REASON, sale.quantity, sale.mode, role) {
        Ok(reduction) => reduction,
        Err(stop) => return Ok(answered(Err(stop))),
    };
    let since = Instant::now();
    let mut making = Making::new(dbs, &caller, call.trace, None, &call.commits, 2);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = sell(&mut work, &sale, &reduction, since).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    Ok(answered(done.await))
}

/// None where the key was used for another sale.
async fn sell(
    work: &mut Work<'_>,
    sale: &Sale,
    of: &Reduction<'_>,
    since: Instant,
) -> Result<Option<Value>, Stop> {
    let fingerprint = sale.fingerprint(of.account, of.item);
    let generation = create_id("iaj");
    let binds = [
        text(&sale.key),
        text(&of.account),
        text(&of.item),
        text(&fingerprint),
        text(&generation),
    ];
    if work.session().execute(CLAIM, &binds).await? == 0 {
        let rows = work.session().query(CLAIMED, &[text(&sale.key)]).await?;
        let row = rows
            .first()
            .ok_or_else(|| unconfirmed("another sale has the key"))?;
        let row = node_row(row).map_err(|_| rows::unread())?;
        if row["command_fingerprint"] != fingerprint.as_str() {
            return Ok(None);
        }
        return told(&row, sale.quantity).map(Some);
    }
    let gone = |stock: &Stock, quantity: i64| {
        let [adjusted, recorded] = sale.events(of.item, stock, quantity);
        vec![event(ADJUSTED, adjusted), event(RECORDED, recorded)]
    };
    let result = reduce(work, of, gone).await?.result;
    let version = result["version"].as_i64();
    let collision = js::stringify(&result["collision"]);
    let binds = [
        text(&sale.key),
        text(&fingerprint),
        text(&generation),
        text(&of.item),
        (&version as _, Type::INT8),
        text(&collision),
    ];
    if work.session().execute(COMPLETE, &binds).await? != 1 {
        return Err(unconfirmed("a sale lost its key").into());
    }
    // The last step before the commit.
    if since.elapsed() > LIMIT {
        return Err(unconfirmed("a sale took too long to record").into());
    }
    Ok(Some(result))
}

fn unconfirmed(why: &'static str) -> Failed {
    Failed(why.into())
}

/// `completedOfflineSaleResult`: what a sale came to that was recorded before.
fn told(row: &Map<String, Value>, requested: i64) -> Result<Value, Stop> {
    let item = row["result_item_id"]
        .as_str()
        .filter(|item| !item.is_empty());
    let version = row["result_version"].as_str();
    let version = version.and_then(|version| version.parse::<i64>().ok());
    let (Some(item), Some(version), true) = (item, version, row["status"] == "completed") else {
        return Err(unconfirmed("a sale with the same key was not finished").into());
    };
    let mut result = json!({
        "itemId": item,
        "version": version,
        "requestedQuantity": requested,
        "appliedQuantity": requested,
        "refusedQuantity": 0,
        "collision": null,
    });
    let stored = &row["result_collision"];
    if !stored.is_null() {
        let plan = plan(stored).ok_or_else(|| unconfirmed("a stored collision is none"))?;
        for of in ["appliedQuantity", "refusedQuantity"] {
            result[of] = plan[of].clone();
        }
        result["collision"] = plan;
    }
    Ok(result)
}

/// `parseInventoryHoldCollisionPlan`
fn plan(stored: &Value) -> Option<Value> {
    let stored = stored.as_object()?;
    let role = stored.get("authorizedByRole").cloned();
    let mut plan = json!({
        "mode": stored.get("mode")?,
        "authorizedByRole": role.unwrap_or_default(),
    });
    let mode = plan["mode"].as_str()?;
    [Mode::ProtectOrders.name(), Mode::HonorOffline.name()]
        .contains(&mode)
        .then_some(())?;
    for name in [
        "requestedQuantity",
        "appliedQuantity",
        "refusedQuantity",
        "heldQuantity",
        "availableQuantity",
        "releasedHoldQuantity",
    ] {
        plan[name] = stored.get(name)?.as_i64()?.into();
    }
    let orders = stored.get("affectedOrders")?;
    plan["affectedOrders"] = orders.is_array().then(|| orders.clone())?;
    Some(plan)
}

/// `runOfflineSale` and what the route makes of it. Only what the sale itself refuses is told as
/// refused: it would refuse every copy of it alike. Stock that is still changing keeps this one from
/// being recorded, and may let a copy through. Of anything else nobody knows whether it is recorded.
fn answered(done: Result<Option<Value>, Stop>) -> Answer {
    let (why, message) = match done {
        Ok(Some(result)) => return Answer::ok(result),
        Err(Stop::Refused(message)) => return refused(&message),
        Err(Stop::Told(answer)) => return *answer,
        Ok(None) => ("the key was used for another sale".into(), OTHER_DETAILS),
        Err(Stop::Reserved(_)) => ("a decision on the stock is still open".into(), CHANGING),
        // A step that got no answer in time is told in the same words by the TypeScript.
        Err(Stop::Unconfirmed(why)) => (why, UNKNOWN),
        Err(Stop::Overtaken(why)) if why.starts_with(EPOCH) => (why, UNKNOWN),
        Err(Stop::Overtaken(why)) => (why, CHANGING),
        Err(Stop::Failed(Failed(why))) => (why.into(), UNKNOWN),
    };
    tracing::error!(%why, "Offline sale not confirmed.");
    // Never one of the 400s: after those a form takes a new key.
    let status = StatusCode::SERVICE_UNAVAILABLE;
    Answer::error(status, "offline_sale_unconfirmed", message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        mutations::{OVERTAKEN, TIMED_OUT},
        stock::Item,
    };

    fn sale(more: &Value) -> Result<Sale, String> {
        let mut body = json!({ "quantity": 2, "channel": "in-store", "idempotencyKey": " key " });
        let fields = body.as_object_mut().unwrap();
        fields.extend(more.as_object().unwrap().clone());
        Sale::read(&body).map_err(Cow::into_owned)
    }

    #[test]
    fn a_sale_is_refused_for_its_first_fault() {
        for body in [json!([]), json!(null), json!("sale"), json!(1)] {
            assert_eq!(Sale::read(&body), Err(NO_OBJECT.into()), "{body}");
        }
        let unknown =
            |name: &str| format!("Offline sale request contains unsupported field: {name}.");
        for (more, said) in [
            (json!({ "b": 1, "a": 1, "quantity": 0 }), unknown("b")),
            (json!({ "b": 1, "10": 1, "9": 1, "01": 1 }), unknown("9")),
            (
                json!({ "quantity": 0, "salePriceAmount": 1 }),
                NOT_WHOLE.into(),
            ),
            (json!({ "quantity": -1 }), NOT_WHOLE.into()),
            (json!({ "quantity": 1.5 }), NOT_WHOLE.into()),
            (json!({ "quantity": "1" }), NOT_WHOLE.into()),
            (json!({ "quantity": null }), NOT_WHOLE.into()),
            (
                json!({ "salePriceAmount": 1, "channel": "tcgplayer" }),
                NO_PRICE.into(),
            ),
            (json!({ "salePriceAmount": "1" }), NO_PRICE.into()),
            (json!({ "salePriceAmount": "1.5" }), NO_PRICE.into()),
            (json!({ "salePriceAmount": "01.50" }), NO_PRICE.into()),
            (json!({ "salePriceAmount": "-1.50" }), NO_PRICE.into()),
            (json!({ "salePriceAmount": " 1.50" }), NO_PRICE.into()),
            (
                json!({ "salePriceAmount": "99999999999999999.00" }),
                NO_PRICE.into(),
            ),
            (
                json!({ "channel": "tcgplayer", "note": 1 }),
                NO_CHANNEL.into(),
            ),
            (json!({ "channel": null }), NO_CHANNEL.into()),
            (json!({ "note": 1, "collisionMode": 1 }), NO_NOTE.into()),
            (
                json!({ "collisionMode": "any", "idempotencyKey": 1 }),
                NO_MODE.into(),
            ),
            (json!({ "idempotencyKey": 1 }), NO_KEY.into()),
            (json!({ "idempotencyKey": " \u{feff}" }), NO_KEY.into()),
            (
                json!({ "idempotencyKey": "\u{1f0cf}".repeat(101) }),
                LONG_KEY.into(),
            ),
            (
                json!({ "idempotencyKey": "a\u{85}b", "confirmSellerCannotFulfill": 1 }),
                ODD_KEY.into(),
            ),
            (
                json!({ "confirmSellerCannotFulfill": null }),
                NOT_SURE.into(),
            ),
        ] {
            assert_eq!(sale(&more), Err(said), "{more}");
        }
    }

    #[test]
    fn a_sale_says_only_what_was_said() {
        let plain = sale(&json!({ "salePriceAmount": null, "collisionMode": null })).unwrap();
        let expected = Sale {
            quantity: 2,
            price: None,
            channel: "in-store".into(),
            note: None,
            mode: Mode::ProtectOrders,
            key: "key".into(),
        };
        assert_eq!(plain, expected);
        for (note, read) in [
            (json!(null), None),
            (json!(" "), None),
            (json!(" a "), Some("a")),
        ] {
            let noted = sale(&json!({ "note": note })).unwrap();
            assert_eq!(noted.note, Some(read.map(str::to_owned)));
        }
        let longest = "\u{1f0cf}".repeat(100);
        for (more, quantity) in [
            (json!({ "quantity": 1.0 }), 1),
            (json!({ "quantity": 1e300 }), 9_007_199_254_740_991),
        ] {
            assert_eq!(sale(&more).unwrap().quantity, quantity);
        }
        assert_eq!(
            sale(&json!({ "idempotencyKey": longest })).unwrap().key,
            longest
        );
        assert_eq!(
            sale(&json!({ "salePriceAmount": "0.00" })).unwrap().price,
            Some("0.00".to_owned())
        );
    }

    /// The text is the one `inventoryAdjustmentCommandFingerprint` hashes.
    #[test]
    fn a_sale_is_known_by_the_same_bytes() {
        let sale =
            sale(&json!({ "salePriceAmount": "12.50", "collisionMode": "honor-offline" })).unwrap();
        let bytes = r#"{"accountId":"acc_1","itemId":"inv_1","quantityDelta":-2,"reason":"Offline sale","sourceRef":null,"reasonCode":"sold-offline","note":null,"salePriceAmount":"12.50","channel":"in-store","collisionMode":"honor-offline"}"#;
        assert_eq!(sale.fingerprint("acc_1", "inv_1"), digest(bytes));
    }

    #[test]
    fn a_sale_is_two_events() {
        let stock = |cost: Option<Value>| Stock {
            item: Item {
                version: 1,
                total: 3,
                location: Some("loc_1".into()),
            },
            card: Value::Null,
            cost,
        };
        let noted = sale(&json!({ "note": "" })).unwrap();
        let [adjusted, recorded] = noted.events("inv_1", &stock(Some(json!("1.00"))), 1);
        assert_eq!(
            adjusted,
            json!({
                "itemId": "inv_1", "quantityDelta": -1, "reason": "Offline sale", "reasonCode": "sold-offline",
                "note": null, "sourceRef": null, "requestIdempotencyKey": "key",
            })
        );
        assert_eq!(recorded["acquisitionCostAmount"], "1.00");
        assert_eq!(recorded["storageLocationId"], "loc_1");
        assert_eq!(recorded["quantity"], 1);
        let [adjusted, recorded] = sale(&json!({})).unwrap().events("inv_1", &stock(None), 1);
        assert!(adjusted.get("note").is_none());
        assert!(recorded.get("acquisitionCostAmount").is_none());
    }

    #[test]
    fn a_sale_that_was_recorded_is_told_again() {
        let kept = json!({
            "mode": "protect-orders", "heldQuantity": 2, "affectedOrders": [{ "orderId": "ord_1" }],
            "appliedQuantity": 1, "refusedQuantity": 1, "authorizedByRole": null, "availableQuantity": 1,
            "requestedQuantity": 2, "releasedHoldQuantity": 0,
        });
        let row = |column: &str, value: Value| {
            let mut row = json!({
                "status": "completed", "result_item_id": "inv_1", "result_version": "3", "result_collision": null,
            });
            row[column] = value;
            told(row.as_object().unwrap(), 2).map(|told| told.to_string())
        };
        assert_eq!(
            row("status", json!("completed")).unwrap(),
            r#"{"itemId":"inv_1","version":3,"requestedQuantity":2,"appliedQuantity":2,"refusedQuantity":0,"collision":null}"#
        );
        assert_eq!(
            row("result_collision", kept.clone()).unwrap(),
            r#"{"itemId":"inv_1","version":3,"requestedQuantity":2,"appliedQuantity":1,"refusedQuantity":1,"collision":{"mode":"protect-orders","authorizedByRole":null,"requestedQuantity":2,"appliedQuantity":1,"refusedQuantity":1,"heldQuantity":2,"availableQuantity":1,"releasedHoldQuantity":0,"affectedOrders":[{"orderId":"ord_1"}]}}"#
        );
        let but = |name: &str, value: Value| {
            let mut kept = kept.clone();
            kept[name] = value;
            kept
        };
        for (column, value) in [
            ("status", json!("in_progress")),
            ("result_item_id", json!(null)),
            ("result_item_id", json!("")),
            ("result_version", json!(null)),
            ("result_collision", json!([])),
            ("result_collision", but("mode", json!("both"))),
            ("result_collision", but("heldQuantity", json!("2"))),
            ("result_collision", but("affectedOrders", json!({}))),
        ] {
            assert!(
                matches!(row(column, value), Err(Stop::Failed(_))),
                "{column}"
            );
        }
    }

    #[test]
    fn only_a_sale_that_is_refused_for_good_is_told_as_refused() {
        let failed = || Failed("the server closed the connection".into());
        for (stop, status, message) in [
            (Stop::refused("No."), 400, "No."),
            (Stop::Reserved(vec![]), 503, CHANGING),
            (Stop::Overtaken(OVERTAKEN.into()), 503, CHANGING),
            (
                Stop::Overtaken(
                    "Owner predicate write pending original terminal settlement.".into(),
                ),
                503,
                CHANGING,
            ),
            (Stop::Overtaken(TIMED_OUT.into()), 503, UNKNOWN),
            (Stop::Unconfirmed(TIMED_OUT.into()), 503, UNKNOWN),
            (
                Stop::Overtaken("Configuration epoch: another".into()),
                503,
                UNKNOWN,
            ),
            (Stop::Failed(failed()), 503, UNKNOWN),
        ] {
            let answer = answered(Err(stop));
            assert_eq!(answer.status.as_u16(), status, "{message}");
            assert_eq!(answer.body["error"]["message"], message);
        }
        assert_eq!(answered(Ok(None)).body["error"]["message"], OTHER_DETAILS);
        assert_eq!(answered(Ok(Some(json!({})))).status, StatusCode::OK);
    }
}

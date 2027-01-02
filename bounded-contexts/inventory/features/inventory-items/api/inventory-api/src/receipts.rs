//! What was paid for each lot of an item, from its own events: `readReceiptHistory` of
//! `receipt-history.ts`.

use crate::{
    Row, is_object,
    mutations::{Stop, Work},
    text,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, read_to_head};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub const UNAVAILABLE: &str = "Inventory receipt history is unavailable.";

const CREATED: &str = "inventory.item.created";
const ADJUSTED: &str = "inventory.item.adjusted";
pub const CORRECTED: &str = "inventory.receipt.cost-corrected";

/// `EVENT_STORE_READ_PAGE_SIZE_MAX`
const PAGE: i64 = 500;

const EVENTS: &str = "SELECT event_id, stream_version, event_type, tenant_id, for_account_id, recorded_at, payload \
    FROM event_store_events WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version LIMIT $3";

struct Event {
    id: String,
    kind: String,
    tenant: String,
    account: String,
    recorded_at: String,
    payload: Row,
}

/// Every entry in the order it was made, or none where the events do not agree with each other.
pub async fn history(db: &Pool, account: &str, item: &str) -> Result<Option<Vec<Value>>, Failed> {
    // The corrections first: each stock event they name is then there to be read.
    let corrections = stream(db, &correction_stream(item)).await?;
    let stock = stream(db, &format!("inventory.item-{item}")).await?;
    entries(&stock, &corrections, account, item)
}

/// The cost of a lot that a correction is to replace.
pub struct Prior {
    pub receipt_id: String,
    pub quantity: Option<Value>,
    /// Whether a card of it became another item when its details were corrected.
    pub is_corrected: bool,
    /// How many events the item has, and how many corrections there are.
    pub stock: i64,
    pub corrections: i64,
}

/// `correctReceiptCost`, up to what it stores. None where the entry is not the one its lot has now, or
/// the item is another tenant's.
pub async fn prior(
    work: &mut Work<'_>,
    account: &str,
    item: &str,
    entry: &str,
) -> Result<Option<Prior>, Stop> {
    let corrections = kept(work, &correction_stream(item)).await?;
    let stock = kept(work, &format!("inventory.item-{item}")).await?;
    let folded = folded(&stock, &corrections, account, item)?;
    let folded = folded.ok_or(Stop::refused(UNAVAILABLE))?;
    let is_theirs = folded.tenant == work.context().tenant_id;
    let current = folded.current.get(entry).filter(|_| is_theirs);
    Ok(current.map(|current| Prior {
        receipt_id: current.receipt_id.to_owned(),
        quantity: current.quantity.cloned(),
        is_corrected: folded.corrected.contains(current.receipt_id),
        stock: stock.len() as i64,
        corrections: corrections.len() as i64,
    }))
}

/// How the card an item has left came in: the last that did, as stock leaves oldest first.
pub struct Last {
    /// The event that says so.
    pub event: Row,
    /// What was paid for it as its entry says now, and the ids of the receipt and of that entry. None where the item
    /// is from before receipts.
    pub receipt: Option<Value>,
    pub entry: Option<[String; 2]>,
    /// How many corrections of its costs there are.
    pub corrections: i64,
}

/// `lastReceived`, and what `readReceiptHistory` says of it.
pub async fn last(work: &mut Work<'_>, account: &str, item: &str) -> Result<Last, Stop> {
    let corrections = kept(work, &correction_stream(item)).await?;
    let stock = kept(work, &format!("inventory.item-{item}")).await?;
    let folded = folded(&stock, &corrections, account, item)?;
    let folded = folded.ok_or(Stop::refused(UNAVAILABLE))?;
    received(&stock, &folded, corrections.len() as i64).ok_or(Stop::refused(UNAVAILABLE))
}

fn received(stock: &[Event], folded: &Folded<'_>, corrections: i64) -> Option<Last> {
    let is_received = |event: &&Event| match event.kind.as_str() {
        CREATED => true,
        ADJUSTED => moved(event).is_some_and(|moved| moved > 0.0),
        _ => false,
    };
    let event = stock.iter().rev().find(is_received)?;
    let mut current = folded.current.iter();
    let now = current.find(|(_, entry)| entry.receipt_id == event.id);
    Some(Last {
        event: event.payload.clone(),
        receipt: now.map(|(_, entry)| entry.receipt.clone()),
        entry: now.map(|(id, _)| [event.id.clone(), (*id).to_owned()]),
        corrections,
    })
}

fn moved(event: &Event) -> Option<f64> {
    event.payload.get("quantityDelta").and_then(Value::as_f64)
}

pub fn correction_stream(item: &str) -> String {
    format!("inventory.receipt-cost-{item}")
}

/// [`stream`], in the transaction of a change.
async fn kept(work: &mut Work<'_>, id: &str) -> Result<Vec<Event>, Stop> {
    let history = read_to_head(work.session(), id, usize::MAX).await?;
    let events = history.into_iter().map(|recorded| {
        let Value::Object(payload) = recorded.event.payload else {
            return Err(rows::unread().into());
        };
        Ok(Event {
            id: recorded.event.id,
            kind: recorded.event.kind,
            tenant: recorded.tenant_id,
            account: recorded.event.for_account_id,
            recorded_at: recorded.recorded_at,
            payload,
        })
    });
    events.collect()
}

/// `readCompleteStream`: a history with a gap is not read in part.
async fn stream(db: &Pool, id: &str) -> Result<Vec<Event>, Failed> {
    let mut events = Vec::new();
    loop {
        let next = events.len() as i64 + 1;
        let binds = [Bind::Text(id), Bind::Whole(next), Bind::Whole(PAGE)];
        let page = rows::all(db, EVENTS, &binds).await?;
        let is_last = (page.len() as i64) < PAGE;
        for (mut row, version) in page.into_iter().zip(next..) {
            let Some(Value::Object(payload)) = row.remove("payload") else {
                return Err(rows::unread());
            };
            if text(&row, "stream_version")? != version.to_string() {
                return Err(Failed("an item's events have a gap".into()));
            }
            let text = |column| text(&row, column).map(str::to_owned);
            events.push(Event {
                id: text("event_id")?,
                kind: text("event_type")?,
                tenant: text("tenant_id")?,
                account: text("for_account_id")?,
                recorded_at: text("recorded_at")?,
                payload,
            });
        }
        if is_last {
            return Ok(events);
        }
    }
}

/// An entry nothing has replaced yet.
struct Current<'a> {
    receipt_id: &'a str,
    receipt: &'a Value,
    quantity: Option<&'a Value>,
}

/// What an item's events and the corrections say, once they agree.
struct Folded<'a> {
    entries: Vec<Value>,
    /// What each lot cost, by the entry that says so now.
    current: HashMap<&'a str, Current<'a>>,
    /// The lots of cards that became another item.
    corrected: HashSet<&'a str>,
    tenant: &'a str,
}

fn entries(
    stock: &[Event],
    corrections: &[Event],
    account: &str,
    item: &str,
) -> Result<Option<Vec<Value>>, Failed> {
    Ok(folded(stock, corrections, account, item)?.map(|folded| folded.entries))
}

fn folded<'a>(
    stock: &'a [Event],
    corrections: &'a [Event],
    account: &str,
    item: &str,
) -> Result<Option<Folded<'a>>, Failed> {
    let is_of_item = |event: &Event| event.payload.get("itemId").is_some_and(|id| id == item);
    let created = stock.first().filter(|event| {
        let owner = event.payload.get("accountId");
        event.kind == CREATED && is_of_item(event) && owner.is_some_and(|owner| owner == account)
    });
    let Some(created) = created else {
        return Ok(None);
    };
    let mut told = Vec::new();
    let mut current: HashMap<&str, Current<'_>> = HashMap::new();
    let mut corrected = HashSet::new();
    let mut last_received = created.id.as_str();
    for event in stock {
        let given = match event.kind.as_str() {
            CREATED => "totalQuantity",
            ADJUSTED => "quantityDelta",
            _ => continue,
        };
        // Such a card is always the one that came in last.
        if event.payload.contains_key("correctedToItemId") {
            corrected.insert(last_received);
        }
        if moved(event).is_some_and(|moved| moved > 0.0) {
            last_received = &event.id;
        }
        // What was stored before there were receipts has none.
        let Some(receipt) = event.payload.get("receipt") else {
            continue;
        };
        if event.tenant != created.tenant || !is_of_item(event) {
            return Ok(None);
        }
        let quantity = quantity(receipt)?;
        if !is_same(quantity, event.payload.get(given)) {
            return Ok(None);
        }
        let receipt_id = event.id.as_str();
        told.push(entry(event, receipt_id, None, receipt));
        current.insert(
            receipt_id,
            Current {
                receipt_id,
                receipt,
                quantity,
            },
        );
    }
    for event in corrections {
        let named = |name: &str| event.payload.get(name).and_then(Value::as_str);
        let is_known = event.kind == CORRECTED
            && event.tenant == created.tenant
            && event.account == account
            && is_of_item(event);
        let replaced = named("correctsEntryId").filter(|_| is_known);
        let prior = replaced.and_then(|entry| current.remove(entry));
        let Some(prior) = prior.filter(|prior| named("receiptId") == Some(prior.receipt_id)) else {
            return Ok(None);
        };
        let receipt = event.payload.get("receipt").unwrap_or(&Value::Null);
        if !is_same(quantity(receipt)?, prior.quantity) {
            return Ok(None);
        }
        told.push(entry(event, prior.receipt_id, replaced, receipt));
        current.insert(&event.id, Current { receipt, ..prior });
    }
    Ok(Some(Folded {
        entries: told,
        current,
        corrected,
        tenant: &created.tenant,
    }))
}

fn quantity(receipt: &Value) -> Result<Option<&Value>, Failed> {
    match receipt {
        Value::Null => Err(rows::unread()),
        receipt => Ok(receipt.get("quantity")),
    }
}

/// `left === right`
fn is_same(left: Option<&Value>, right: Option<&Value>) -> bool {
    let number = |value: Option<&Value>| value.and_then(Value::as_f64);
    match (number(left), number(right)) {
        (None, None) => left == right && !left.is_some_and(is_object),
        (left, right) => left == right,
    }
}

fn entry(event: &Event, receipt_id: &str, corrects: Option<&str>, receipt: &Value) -> Value {
    json!({
        "receiptId": receipt_id,
        "entryId": event.id,
        "correctsEntryId": corrects,
        "recordedAt": event.recorded_at,
        "receipt": receipt,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    type Change = fn(&mut Event);

    fn event(id: &str, kind: &str, payload: Value) -> Event {
        let Value::Object(mut payload) = payload else {
            panic!("a payload is an object")
        };
        payload.entry("itemId").or_insert("inv_1".into());
        Event {
            id: id.into(),
            kind: kind.into(),
            tenant: "tnt_1".into(),
            account: "acc_1".into(),
            recorded_at: "2026-12-01T00:00:00.000Z".into(),
            payload,
        }
    }

    fn stock() -> Vec<Event> {
        let created =
            json!({ "accountId": "acc_1", "totalQuantity": 2, "receipt": { "quantity": 2.0 } });
        vec![
            event("a", CREATED, created),
            event("b", ADJUSTED, json!({ "quantityDelta": -1 })),
            event(
                "c",
                "inventory.item.offline-sale-recorded",
                json!({ "receipt": null }),
            ),
            event(
                "d",
                ADJUSTED,
                json!({ "quantityDelta": 3, "receipt": { "quantity": 3 } }),
            ),
        ]
    }

    fn correction(id: &str, receipt: &str, replaced: &str, quantity: i64) -> Event {
        let receipt = json!({ "receiptId": receipt, "correctsEntryId": replaced, "receipt": { "quantity": quantity } });
        event(id, CORRECTED, receipt)
    }

    fn told(stock: &[Event], corrections: &[Event]) -> Result<Option<Vec<String>>, Failed> {
        let words = |entry: Value| {
            let names = ["receiptId", "entryId", "correctsEntryId"];
            let words = names.map(|name| entry[name].as_str().unwrap_or("-").to_owned());
            words.join(" ")
        };
        let entries = entries(stock, corrections, "acc_1", "inv_1")?;
        Ok(entries.map(|entries| entries.into_iter().map(words).collect()))
    }

    #[test]
    fn a_correction_replaces_the_entry_it_names() {
        assert_eq!(told(&stock(), &[]).unwrap().unwrap(), ["a a -", "d d -"]);
        let corrections = [
            correction("e", "d", "d", 3),
            correction("f", "a", "a", 2),
            correction("g", "d", "e", 3),
        ];
        assert_eq!(
            told(&stock(), &corrections).unwrap().unwrap(),
            ["a a -", "d d -", "d e d", "a f a", "d g e"]
        );
        let without = [event("a", CREATED, json!({ "accountId": "acc_1" }))];
        assert_eq!(told(&without, &[]).unwrap().unwrap(), [""; 0]);
    }

    /// The lot a card came in with is the last one before it became another item.
    #[test]
    fn a_card_that_became_another_item_leaves_the_lot_it_came_in_with() {
        let moved = |id: &str, quantity: i64| {
            let receipt = json!({ "quantityDelta": quantity, "receipt": { "quantity": quantity } });
            event(id, ADJUSTED, receipt)
        };
        let left = |id: &str| {
            let left = json!({ "quantityDelta": -1, "correctedToItemId": "inv_2" });
            event(id, ADJUSTED, left)
        };
        let gone = |id: &str| event(id, ADJUSTED, json!({ "quantityDelta": -1 }));
        let made =
            json!({ "accountId": "acc_1", "totalQuantity": 1, "receipt": { "quantity": 1 } });
        let first = || event("a", CREATED, made.clone());
        let corrected = |stock: Vec<Event>| {
            let folded = folded(&stock, &[], "acc_1", "inv_1").unwrap().unwrap();
            let mut corrected: Vec<String> =
                folded.corrected.iter().map(|id| (*id).into()).collect();
            corrected.sort();
            corrected
        };
        assert_eq!(corrected(vec![first(), gone("b"), moved("c", 1)]), [""; 0]);
        assert_eq!(corrected(vec![first(), left("b")]), ["a"]);
        assert_eq!(corrected(vec![first(), left("b"), moved("c", 1)]), ["a"]);
        let again = vec![first(), left("b"), moved("c", 1), left("d")];
        assert_eq!(corrected(again), ["a", "c"]);
        assert_eq!(corrected(vec![first(), moved("b", 2), left("c")]), ["b"]);
        // One that came in without a receipt is the last one all the same.
        let bare = event("b", ADJUSTED, json!({ "quantityDelta": 1 }));
        assert_eq!(corrected(vec![first(), bare, left("c")]), ["b"]);
    }

    #[test]
    fn stock_that_does_not_agree_tells_nothing() {
        assert_eq!(told(&[], &[]), Ok(None));
        let changed = |at: usize, change: Change| {
            let mut stock = stock();
            change(&mut stock[at]);
            told(&stock, &[])
        };
        let changes: [(usize, Change); 7] = [
            (0, |event| event.kind = ADJUSTED.into()),
            (0, |event| event.payload["accountId"] = "acc_2".into()),
            (0, |event| event.payload["itemId"] = "inv_2".into()),
            (0, |event| event.payload["totalQuantity"] = 3.into()),
            (3, |event| event.payload["itemId"] = "inv_2".into()),
            (3, |event| event.payload["receipt"] = json!({})),
            (3, |event| event.tenant = "tnt_2".into()),
        ];
        for (at, change) in changes {
            assert_eq!(changed(at, change), Ok(None));
        }
        assert!(changed(3, |event| event.payload["receipt"] = Value::Null).is_err());
    }

    #[test]
    fn a_correction_that_does_not_agree_tells_nothing() {
        let twice = [correction("e", "d", "d", 3), correction("f", "d", "d", 3)];
        assert_eq!(told(&stock(), &twice), Ok(None));
        let changed = |change: Change| {
            let mut correction = correction("e", "d", "d", 3);
            change(&mut correction);
            told(&stock(), &[correction])
        };
        let changes: [Change; 7] = [
            |event| event.kind = ADJUSTED.into(),
            |event| event.tenant = "tnt_2".into(),
            |event| event.account = "acc_2".into(),
            |event| event.payload["itemId"] = "inv_2".into(),
            |event| event.payload["receiptId"] = "a".into(),
            |event| event.payload["correctsEntryId"] = "b".into(),
            |event| event.payload["receipt"]["quantity"] = 2.into(),
        ];
        for change in changes {
            assert_eq!(changed(change), Ok(None));
        }
        assert!(changed(|event| event.payload["receipt"] = Value::Null).is_err());
    }
}

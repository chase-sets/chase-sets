//! What a seller confirmed of a Sell List: `readConfirmation` of `runtime.ts`. It is told only while its
//! event is what the list allowed when it was stored.

use crate::{
    Row,
    cart_attempt::hash,
    cart_state::is_countable,
    list_change::STREAM,
    list_lines::{CONFIRMED, List, quantity},
    session_state::says,
};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Pool, Stored, read_stream};
use chase_sets_projection_runner::{js, time::days_in_month};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) const NOT_FOUND: &str = "Sell List confirmation not found.";
pub(crate) const INCOMPLETE: &str = "Sell List confirmation history is incomplete.";

/// What a confirmation always says, and what a newer one says besides.
const SAID: [&str; 8] = [
    "sellerAccountId",
    "confirmationId",
    "confirmedAt",
    "completedLineIds",
    "remainingLineQuantities",
    "readinessEvidence",
    "sellerEvidence",
    "handoffSummary",
];
const HASHES: [&str; 2] = ["requestHash", "resultHash"];
const EVIDENCE: [&str; 3] = ["readinessEvidence", "sellerEvidence", "handoffSummary"];

pub async fn read(db: &Pool, seller: &str, id: &str) -> Result<Option<Row>, Failed> {
    let history = {
        let mut db = db.session().await?;
        read_stream(&mut db, &format!("{STREAM}{seller}"), usize::MAX).await?
    };
    told(&history, seller, id)
}

fn told(history: &[Stored], seller: &str, id: &str) -> Result<Option<Row>, Failed> {
    match found(history, seller, id, None) {
        Found::Nothing => Ok(None),
        Found::Confirmed(event) => Ok(row(seller, id, &event.payload).as_object().cloned()),
        Found::Changed | Found::Incomplete => {
            Err(Failed("a Sell List's confirmation has changed".into()))
        }
        Found::Unread => Err(unread()),
    }
}

pub(crate) fn unread() -> Failed {
    Failed("a Sell List's history cannot be read".into())
}

/// What a list's events say of a confirmation.
#[derive(Debug, PartialEq)]
pub(crate) enum Found<'a> {
    Nothing,
    Confirmed(&'a Stored),
    /// It is of another request, or there are two.
    Changed,
    /// It is not what the list allowed, or not what was stored.
    Incomplete,
    Unread,
}

/// `readConfirmation`. With the hash of a request it is one only if that request made it.
pub(crate) fn found<'a>(
    history: &'a [Stored],
    seller: &str,
    id: &str,
    request: Option<&str>,
) -> Found<'a> {
    if List::of(history).is_none() {
        return Found::Unread;
    }
    let is_it = |event: &&Stored| event.kind == CONFIRMED && event.payload["confirmationId"] == id;
    let mut all = history.iter().enumerate().filter(|(_, event)| is_it(event));
    let Some((at, event)) = all.next() else {
        return Found::Nothing;
    };
    let (Some(before), Some(data)) = (List::of(&history[..at]), event.payload.as_object()) else {
        return Found::Unread;
    };
    if !is_untouched(data) {
        return Found::Incomplete;
    }
    let of = |name: &str| data.get(name).unwrap_or(&Value::Null);
    let is_the_one = all.next().is_none()
        && of("sellerAccountId") == seller
        && ["completedLineIds", "remainingLineQuantities"]
            .iter()
            .all(|name| of(name).is_array())
        && EVIDENCE.iter().all(|name| says(data.get(*name)))
        && request.is_none_or(|request| of("requestHash") == request);
    if !is_the_one {
        return Found::Changed;
    }
    let is_so = before.seller.as_deref() == Some(seller)
        && is_allowed(&before, data).unwrap_or(false)
        && is_ready(of("sellerEvidence")).unwrap_or(false);
    match is_so {
        true => Found::Confirmed(event),
        false => Found::Incomplete,
    }
}

/// `buildConfirmationRow`
pub(crate) fn row(seller: &str, id: &str, data: &Value) -> Value {
    json!({
        "seller_account_id": seller,
        "confirmation_id": id,
        "confirmed_at": data["confirmedAt"],
        "readiness_evidence": data["readinessEvidence"],
        "seller_evidence": data["sellerEvidence"],
        "handoff_summary": data["handoffSummary"],
    })
}
/// Whether a confirmation that names its request still has the hash it was stored with.
fn is_untouched(data: &Row) -> bool {
    if !says(data.get("requestHash")) {
        return true;
    }
    let mut without = data.clone();
    let stored = without.remove("resultHash");
    data["requestHash"].as_str().is_some_and(is_hash)
        && stored.is_some_and(|stored| stored == hash(&Value::Object(without)))
}

const HEX: &[u8] = b"0123456789abcdef";

pub(crate) fn is_hash(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|byte| HEX.contains(&byte))
}

/// Whether `ConfirmSellListCheckout` would have made just this event of the list as it was before. None
/// for what it would have refused.
fn is_allowed(before: &List, data: &Row) -> Option<bool> {
    let is_said = |name: &String| SAID.contains(&name.as_str()) || HASHES.contains(&name.as_str());
    // The hash both are compared by leaves an attempt's id out.
    let mut names = data.keys().filter(|name| *name != "attemptId");
    let is_known = names.all(is_said)
        && HASHES
            .iter()
            .all(|name| data.get(*name).is_none_or(|hash| says(Some(hash))))
        && EVIDENCE.iter().all(|name| says(data.get(*name)));
    let is_text = |name: &str| {
        let text = data.get(name).and_then(Value::as_str);
        text.is_some_and(|text| !text.is_empty() && js::trim(text) == text)
    };
    let summary = data.get("handoffSummary")?;
    let sold = |name: &str| summary.get(name).and_then(Value::as_f64);
    let has_sold = match (sold("acceptedOfferCount"), sold("publishedListingCount")) {
        (Some(offers), Some(listings)) => offers + listings > 0.0,
        _ => false,
    };

    let mut completed = HashSet::new();
    for id in data.get("completedLineIds")?.as_array()? {
        let id = id.as_str()?;
        before.line(id)?;
        if !completed.insert(id) {
            return None;
        }
    }
    let mut left = HashSet::new();
    for entry in data.get("remainingLineQuantities")?.as_array()? {
        let entry = entry.as_object().filter(|entry| entry.len() == 2)?;
        let id = entry.get("lineId")?.as_str()?;
        let some = entry.get("quantity")?.as_f64()?;
        let is_part = is_countable(some) && some <= quantity(before.line(id)?);
        if !is_part || completed.contains(id) || !left.insert(id) {
            return None;
        }
    }
    Some(
        is_known
            && is_text("confirmationId")
            && is_text("confirmedAt")
            && is_time(data.get("confirmedAt")?.as_str()?)
            && (has_sold || !(completed.is_empty() && left.is_empty())),
    )
}

/// `assertSellerEvidenceReady`
fn is_ready(evidence: &Value) -> Option<bool> {
    let from = evidence.get("shipFrom")?;
    let is = |of: &str, name: &str, word: &str| {
        let said = evidence.get(of).and_then(|of| of.get(name));
        said.is_some_and(|said| said == word)
    };
    let known = ["country", "region", "postalCode"];
    Some(
        ["shipFrom", "payout", "label", "provider"]
            .iter()
            .all(|of| is(of, "status", "ready"))
            && is("risk", "status", "clear")
            && is("freshness", "status", "current")
            && is("payout", "readinessStatus", "ready")
            && known.iter().all(|name| says(from.get(*name))),
    )
}

/// `realTimestamp`: a time of the calendar in UTC, to the millisecond at most.
pub(crate) fn is_time(text: &str) -> bool {
    let bytes = text.as_bytes();
    let shape = b"0000-00-00T00:00:00";
    let is_shaped = bytes.len() > shape.len()
        && shape.iter().zip(bytes).all(|(sign, byte)| match sign {
            b'0' => byte.is_ascii_digit(),
            sign => sign == byte,
        });
    let part = is_shaped.then(|| &bytes[shape.len()..]);
    let has_end = part.is_some_and(|part| match part {
        b"Z" => true,
        [b'.', digits @ .., b'Z'] => {
            (1..=3).contains(&digits.len()) && digits.iter().all(u8::is_ascii_digit)
        }
        _ => false,
    });
    if !has_end {
        return false;
    }
    let number = |from: usize, to: usize| text[from..to].parse::<i64>().unwrap_or(-1);
    let (year, month, day) = (number(0, 4), number(5, 7), number(8, 10));
    (1..=12).contains(&month)
        && (1..=days_in_month(year, month)).contains(&day)
        && number(11, 13) < 24
        && number(14, 16) < 60
        && number(17, 19) < 60
}

#[cfg(test)]
mod tests;

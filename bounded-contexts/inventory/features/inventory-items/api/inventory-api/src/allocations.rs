//! Which channels may sell how much of an item: `PUT /items/{itemId}/channel-stock-allocation` of
//! `channel-allocations/api`.
//!
//! A choice has no receipt. Its caller says which revision it replaces, and one that is sent again after
//! a lost answer is told that the revision has moved.

use crate::{
    mutations::{Making, Stop, Work, event},
    offline_sales::NO_JSON,
    refused,
    stock::{self, NOT_FOUND},
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{Pool, Recorded, Session, StoreError, now, read_to_head};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Map, Value, json};
use unicode_normalization::is_nfc;

const SET: &str = "inventory.channel-stock-allocation.set";
const SHARED: &str = "shared-pool";
/// `inventoryChannelAllocationModes`
pub const MODES: [&str; 2] = [SHARED, "partitioned"];
/// `CHANNEL_STOCK_ALLOCATION_MAX_UNITS`
const MOST: i64 = i32::MAX as i64;
/// `Number.MAX_SAFE_INTEGER`
const SAFE: i64 = 9_007_199_254_740_991;
/// How many characters an id may have.
const LONGEST: usize = 128;

const COMMAND: &str = "SetChannelStockAllocation";
const EVENT: &str = "Channel Stock Allocation event";
const CHANNEL: &str = "channelConnectionId";
pub const NO_MODE: &str = "Channel Allocation Mode must be shared-pool or partitioned.";
pub const NO_LIST: &str = "Channel Stock Allocation partitions must be an array.";
pub const NOT_SHARED: &str = "Shared-pool Channel Stock Allocation cannot declare partitions.";
pub const NOT_IN_ORDER: &str =
    "Channel Stock Allocation partitions must be unique and ascending by channelConnectionId.";
pub const NOT_NFC: &str = "channelConnectionId must already be NFC.";
pub const NOT_TRIMMED: &str = "channelConnectionId must be trim-stable.";
pub const FORBIDDEN: &str = "channelConnectionId contains a forbidden scalar.";

fn stream(item: &str) -> String {
    format!("inventory.channel-stock-allocation-{item}")
}

/// Where an item may be sold.
#[derive(Clone, Debug, PartialEq)]
struct Choice {
    mode: String,
    /// The channels, each with how many it may sell, in the order of their ids.
    partitions: Vec<(String, i64)>,
}

impl Choice {
    fn read(mode: &Value, partitions: &Value) -> Result<Self, String> {
        let mode = mode.as_str().filter(|mode| MODES.contains(mode));
        let mode = mode.ok_or(NO_MODE)?;
        let given = partitions.as_array().ok_or(NO_LIST)?;
        let mut partitions = Vec::with_capacity(given.len());
        for (at, partition) in given.iter().enumerate() {
            let label = format!("partitions[{at}]");
            let partition = closed(partition, &[CHANNEL, "units"], &label)?;
            let channel = channel(&partition[CHANNEL])?;
            let units = integer(&partition["units"], MOST, &format!("{label}.units"))?;
            partitions.push((channel.to_owned(), units));
        }
        if mode == SHARED && !partitions.is_empty() {
            return Err(NOT_SHARED.into());
        }
        // The bytes of UTF-8 are in the order of the characters they stand for.
        if !partitions.is_sorted_by(|(one, _), (other, _)| one < other) {
            return Err(NOT_IN_ORDER.into());
        }
        Ok(Self {
            mode: mode.to_owned(),
            partitions,
        })
    }

    fn partitions(&self) -> Value {
        let partitions = self.partitions.iter();
        let partitions =
            partitions.map(|(channel, units)| json!({ CHANNEL: channel, "units": units }));
        partitions.collect()
    }
}

/// `closedRecord`: an object that has these fields, and no others.
fn closed<'a>(
    value: &'a Value,
    keys: &[&str],
    label: &str,
) -> Result<&'a Map<String, Value>, String> {
    let fields = value
        .as_object()
        .ok_or_else(|| format!("{label} must be an object."))?;
    let is_known = |key: &String| keys.contains(&key.as_str());
    if fields.keys().all(is_known) && keys.iter().all(|key| fields.contains_key(*key)) {
        Ok(fields)
    } else {
        Err(format!("{label} must be recursively closed."))
    }
}

/// `opaqueReference`
fn reference<'a>(value: Option<&'a str>, label: &str) -> Result<&'a str, String> {
    value
        .filter(|text| !text.is_empty() && text.chars().count() <= LONGEST)
        .ok_or_else(|| format!("{label} must contain 1 to {LONGEST} Unicode scalars."))
}

/// `channelConnectionReference`
fn channel(value: &Value) -> Result<&str, String> {
    let channel = reference(value.as_str(), CHANNEL)?;
    let is_forbidden = |char: char| {
        let code = u32::from(char);
        char.is_control() || (0xfdd0..=0xfdef).contains(&code) || code & 0xfffe == 0xfffe
    };
    if !is_nfc(channel) {
        Err(NOT_NFC.into())
    } else if js::trim(channel) != channel {
        Err(NOT_TRIMMED.into())
    } else if channel.contains(is_forbidden) {
        Err(FORBIDDEN.into())
    } else {
        Ok(channel)
    }
}

fn integer(value: &Value, most: i64, label: &str) -> Result<i64, String> {
    let number = whole(value).filter(|number| (0..=most).contains(number));
    number.ok_or_else(|| format!("{label} must be an integer from 0 to {most}."))
}

/// What a caller chooses, instead of what stands at a revision.
#[derive(Debug, PartialEq)]
struct Asked {
    choice: Choice,
    expected: i64,
}

impl Asked {
    /// `normalizeSetChannelStockAllocationCommand`. The address and the session say of which item and
    /// for whom, whatever the body says of either.
    fn read(body: &Value, item: &str) -> Result<Self, String> {
        let mut fields = body.clone();
        if let Some(fields) = fields.as_object_mut() {
            fields.remove("accountId");
            fields.remove("inventoryItemId");
        } else {
            fields = json!({ "value": null });
        }
        let fields = closed(
            &fields,
            &["mode", "partitions", "expectedRevision"],
            COMMAND,
        )?;
        reference(Some(item), "inventoryItemId")?;
        let choice = Choice::read(&fields["mode"], &fields["partitions"])?;
        let expected = integer(&fields["expectedRevision"], SAFE, "expectedRevision")?;
        Ok(Self { choice, expected })
    }
}

/// `rehydrate`: which revision of a history is the seller's, or why it is not one of choices and where.
/// What names another account before the seller's own first choice says nothing of the item, and is passed
/// over. Nothing is revision 0.
fn check(history: &[Recorded], account: &str, item: &str) -> Result<i64, (&'static str, usize)> {
    let mut stands = 0;
    for (at, recorded) in history.iter().enumerate() {
        let event = &recorded.event;
        let payload = &event.payload;
        if event.kind != SET {
            return Err(("unknown-event", at));
        }
        if payload["eventVersion"].as_f64() != Some(1.0) {
            return Err(("unsupported-event-version", at));
        }
        let is_theirs = payload["accountId"] == account;
        let is_right = is_choice(payload)
            && (is_theirs || stands == 0)
            && payload["inventoryItemId"] == item
            && payload["accountId"] == event.for_account_id.as_str()
            && payload["setAt"] == recorded.occurred_at.as_str();
        if !is_right {
            let is_tail = at > 0 && at == history.len() - 1;
            let why = if is_tail {
                "invalid-tail"
            } else {
                "inconsistent-history"
            };
            return Err((why, at));
        }
        if is_theirs {
            stands = event.version;
        }
    }
    Ok(stands)
}

/// `assertChannelStockAllocationEventPayload`
fn is_choice(payload: &Value) -> bool {
    let keys = [
        "eventVersion",
        "accountId",
        "inventoryItemId",
        "mode",
        "partitions",
        "setAt",
    ];
    let is_named = |key: &str| reference(payload[key].as_str(), key).is_ok();
    let is_instant = |text: &str| match time::parse(text) {
        time::Parsed::Ms(ms) => time::iso(ms).as_deref() == Some(text),
        _ => false,
    };
    closed(payload, &keys, EVENT).is_ok()
        && is_named("accountId")
        && is_named("inventoryItemId")
        && Choice::read(&payload["mode"], &payload["partitions"]).is_ok()
        && payload["setAt"].as_str().is_some_and(is_instant)
}

/// `PUT /items/{itemId}/channel-stock-allocation`
pub async fn set(dbs: [&Pool; 2], call: Call, item: &str) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let body = match call.body.read().await {
        Ok(body) => body,
        Err(unread) => return Ok(unread),
    };
    let Some(body) = coerce::parse(&body) else {
        return Ok(refused(NO_JSON));
    };
    let asked = match Asked::read(&body, item) {
        Ok(asked) => asked,
        Err(why) => return Ok(refused(&why)),
    };
    // Made once more where another choice was first: then it is told which one stands.
    let mut making = Making::new(dbs, &caller, call.trace, None, &call.commits, 2);
    let done = async {
        loop {
            let mut work = making.begin().await?;
            let done = choose(&mut work, &asked, &caller.account_id, item).await;
            if let Some(done) = making.finish(work, done).await? {
                return Ok::<_, Stop>(done);
            }
        }
    };
    let done = match done.await {
        // Whatever was in the way, its caller is told what stands.
        Err(Stop::Overtaken(_) | Stop::Unconfirmed(_) | Stop::Reserved(_)) => {
            let mut session = dbs[0].session().await?;
            let stands = standing(&mut session, &caller.account_id, item).await?;
            Ok(Err(stands.map_or_else(
                |refusal| refusal,
                |stands| moved(asked.expected, stands.revision),
            )))
        }
        done => done,
    };
    match done {
        Ok(Ok(allocation)) => Ok(Answer::ok(json!({ "allocation": allocation }))),
        Ok(Err(refusal)) => Ok(Answer::new(
            StatusCode::CONFLICT,
            json!({ "error": refusal }),
        )),
        Err(stop) => stop.answer(),
    }
}

/// What was chosen of an item until now.
struct Standing {
    /// Of the seller's last choice.
    revision: i64,
    /// Of the last event of all.
    version: i64,
}

/// `rehydrate`: what stands, or why nobody can tell.
async fn standing(
    session: &mut Session,
    account: &str,
    item: &str,
) -> Result<Result<Standing, Value>, StoreError> {
    let history = match read_to_head(session, &stream(item), usize::MAX).await {
        Err(StoreError::History) => Err(("wrong-order-or-version", 0)),
        history => {
            let history = history?;
            check(&history, account, item).map(|revision| Standing {
                revision,
                version: history.len() as i64,
            })
        }
    };
    Ok(history.map_err(|(why, at)| {
        json!({
            "kind": "refused",
            "code": "channel-stock-allocation-history-invalid",
            "reason": why,
            "eventIndex": at,
        })
    }))
}

/// `revisionConflict`
fn moved(expected: i64, actual: i64) -> Value {
    json!({
        "kind": "refused",
        "code": "channel-stock-allocation-revision-conflict",
        "expectedRevision": expected,
        "actualRevision": actual,
    })
}

/// What stands now, or why it is not this.
async fn choose(
    work: &mut Work<'_>,
    asked: &Asked,
    account: &str,
    item: &str,
) -> Result<Result<Value, Value>, Stop> {
    if !stock::is_theirs(work, account, item).await? {
        return Err(Stop::refused(NOT_FOUND));
    }
    let stands = match standing(work.session(), account, item).await? {
        Ok(stands) => stands,
        Err(refusal) => return Ok(Err(refusal)),
    };
    if stands.revision != asked.expected {
        return Ok(Err(moved(asked.expected, stands.revision)));
    }
    stock::close(work, account, item).await?;
    let (mode, partitions, at) = (&asked.choice.mode, asked.choice.partitions(), now());
    let payload = json!({
        "eventVersion": 1,
        "accountId": account,
        "inventoryItemId": item,
        "mode": mode,
        "partitions": partitions,
        "setAt": at,
    });
    let revision = work
        .append_at(stream(item), stands.version, event(SET, payload), &at)
        .await?;
    Ok(Ok(json!({
        "accountId": account,
        "inventoryItemId": item,
        "mode": mode,
        "partitions": partitions,
        "revision": revision,
        "setAt": at,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;

    fn asked(body: &Value) -> Result<Asked, String> {
        Asked::read(body, "inv_1")
    }

    fn with(partitions: &Value) -> Result<Asked, String> {
        asked(&json!({ "mode": "partitioned", "partitions": partitions, "expectedRevision": 0 }))
    }

    #[test]
    fn a_choice_names_each_channel_once_and_in_order() {
        let of = |channel: &str| json!({ "channelConnectionId": channel, "units": 1 });
        let read = with(&json!([of("a"), of("\u{e9}"), of("\u{1f0a1}")])).unwrap();
        assert_eq!(read.choice.partitions.len(), 3);
        assert_eq!(read.choice.partitions()[0], of("a"));
        let long = "x".repeat(129);
        for (partitions, why) in [
            (json!({}), NO_LIST),
            (json!([1]), "partitions[0] must be an object."),
            (json!([{}]), "partitions[0] must be recursively closed."),
            (json!([of("a"), of("a")]), NOT_IN_ORDER),
            (json!([of("b"), of("a")]), NOT_IN_ORDER),
            (json!([of("e\u{301}")]), NOT_NFC),
            (json!([of("a ")]), NOT_TRIMMED),
            (json!([of("a\u{85}b")]), FORBIDDEN),
            (json!([of("a\u{fdd0}b")]), FORBIDDEN),
            (json!([of("a\u{1ffff}b")]), FORBIDDEN),
            (
                json!([of(&long)]),
                "channelConnectionId must contain 1 to 128 Unicode scalars.",
            ),
            (
                json!([{ "channelConnectionId": "a", "units": 2_147_483_648_i64 }]),
                "partitions[0].units must be an integer from 0 to 2147483647.",
            ),
        ] {
            assert_eq!(with(&partitions), Err(why.to_owned()), "{partitions}");
        }
    }

    #[test]
    fn a_choice_says_what_it_replaces() {
        let whole = json!({ "mode": SHARED, "partitions": [], "expectedRevision": 3.0 });
        assert_eq!(asked(&whole).unwrap().expected, 3);
        let mut more = whole.clone();
        more["accountId"] = json!("acc_2");
        more["inventoryItemId"] = json!(1);
        assert_eq!(asked(&more), asked(&whole));
        let not_closed = "SetChannelStockAllocation must be recursively closed.";
        let number = "expectedRevision must be an integer from 0 to 9007199254740991.";
        for (name, value, why) in [
            ("more", json!(1), not_closed),
            ("mode", json!("both"), NO_MODE),
            (
                "partitions",
                json!([{ "channelConnectionId": "a", "units": 0 }]),
                NOT_SHARED,
            ),
            ("expectedRevision", json!("3"), number),
            ("expectedRevision", json!(-1), number),
        ] {
            let mut body = whole.clone();
            body[name] = value;
            assert_eq!(asked(&body), Err(why.to_owned()), "{name}");
        }
        for body in [
            json!([]),
            json!(null),
            json!({ "mode": SHARED, "partitions": [] }),
        ] {
            assert_eq!(asked(&body), Err(not_closed.to_owned()));
        }
        let unnamed = Asked::read(&whole, "").unwrap_err();
        assert!(unnamed.starts_with("inventoryItemId must contain 1 to 128"));
    }

    #[test]
    fn a_history_is_of_the_seller_s_own_choices() {
        let at = "2026-12-01T00:00:00.000Z";
        let recorded = |change: &dyn Fn(&mut Recorded)| {
            let mut recorded = Recorded {
                event: Stored {
                    id: "evt_1".into(),
                    version: 1,
                    position: 1,
                    kind: SET.into(),
                    payload: json!({
                        "eventVersion": 1, "accountId": "acc_1", "inventoryItemId": "inv_1", "mode": SHARED,
                        "partitions": [], "setAt": at,
                    }),
                    metadata: json!({}),
                    performed_by_user_id: "usr_1".into(),
                    for_account_id: "acc_1".into(),
                },
                tenant_id: "tnt_1".into(),
                occurred_at: at.into(),
                recorded_at: at.into(),
            };
            change(&mut recorded);
            recorded
        };
        let right = || recorded(&|_| {});
        let others = || {
            recorded(&|it| {
                it.event.payload["accountId"] = json!("acc_2");
                it.event.for_account_id = "acc_2".into();
            })
        };
        let at_version = |version: i64, mut recorded: Recorded| {
            recorded.event.version = version;
            recorded
        };
        let is = |history: &[Recorded]| check(history, "acc_1", "inv_1");
        assert_eq!(is(&[]), Ok(0));
        assert_eq!(is(&[right(), at_version(2, right())]), Ok(2));
        // Another's before the seller's first says nothing.
        assert_eq!(is(&[others(), at_version(2, others())]), Ok(0));
        assert_eq!(is(&[others(), at_version(2, right())]), Ok(2));
        assert_eq!(is(&[right(), others()]), Err(("invalid-tail", 1)));
        let between = [right(), others(), right()];
        assert_eq!(is(&between), Err(("inconsistent-history", 1)));
        type Change<'a> = &'a dyn Fn(&mut Recorded);
        let odd: [(Change, &str); 7] = [
            (&|it| it.event.kind = "other".into(), "unknown-event"),
            (
                &|it| it.event.payload["eventVersion"] = json!(2),
                "unsupported-event-version",
            ),
            (
                &|it| it.event.payload["accountId"] = json!("acc_2"),
                "invalid-tail",
            ),
            (&|it| it.event.payload["more"] = json!(1), "invalid-tail"),
            (
                &|it| it.event.payload["setAt"] = json!("2026-12-01"),
                "invalid-tail",
            ),
            (
                &|it| it.event.for_account_id = "acc_2".into(),
                "invalid-tail",
            ),
            (
                &|it| it.occurred_at = "2026-12-01T00:00:00.001Z".into(),
                "invalid-tail",
            ),
        ];
        for (change, why) in odd {
            assert_eq!(is(&[right(), recorded(change)]), Err((why, 1)));
            let first = if why == "invalid-tail" {
                "inconsistent-history"
            } else {
                why
            };
            assert_eq!(is(&[recorded(change)]), Err((first, 0)));
            assert_eq!(is(&[recorded(change), right()]), Err((first, 0)));
        }
    }
}

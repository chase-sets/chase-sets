//! What a seller answers to a difference between a listing and its channel: the changes of
//! `reconciliation/api/route.ts`. `ebay.rs` answers for eBay, whose listings are compared one by one.

mod drift;
pub mod ebay;
pub mod sending;

#[cfg(test)]
pub use drift::statements;

use crate::{
    coded, configuration::Which, differences::PAGE, digest, holds_null, refused, safe, sent,
};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_event_store::{Context, DbError, Pool, StoreError};
use chase_sets_projection_runner::js;
use drift::Asked;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

const INVALID: &str = "invalid-command";
const ABSENT: &str = "not-found";
const UNREAD: &str = "unavailable";
const REUSED: &str = "operation-reused";
const DECIDED: &str = "stale-decision";
const CHANGED: &str = "stale-fingerprints";
const SETTLED: &str = "ineligible";

/// Why a difference was not answered.
#[derive(Debug, PartialEq)]
enum Stop {
    /// `ChannelDriftError`
    Refused(&'static str),
    /// Something newer, or something else, is still to be sent to the channel.
    Waiting,
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        Self::Failed(error.into())
    }
}

impl Stop {
    /// `movedOn`: whether the difference is no longer the one the seller saw.
    fn has_moved_on(&self) -> bool {
        match self {
            Self::Refused(code) => [DECIDED, CHANGED, SETTLED, ABSENT].contains(code),
            Self::Waiting => true,
            Self::Failed(_) => false,
        }
    }
}

/// `routeError`. No answer says what failed.
fn answered(told: Result<Value, Stop>) -> Answer {
    let code = match told {
        Ok(told) => return Answer::ok(told),
        Err(Stop::Refused(code)) => code,
        Err(Stop::Waiting | Stop::Failed(_)) => UNREAD,
    };
    let status = match code {
        ABSENT => StatusCode::NOT_FOUND,
        INVALID => StatusCode::BAD_REQUEST,
        UNREAD => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::CONFLICT,
    };
    coded(status, code)
}

fn invalid() -> Answer {
    answered(Err(Stop::Refused(INVALID)))
}

/// Words the database cannot store.
fn unstorable() -> Answer {
    refused(StatusCode::BAD_REQUEST, "invalid_input")
}

/// What a seller does about a difference.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Choice {
    /// The channel stays as it is.
    Keep,
    /// The channel is sent what Chase Sets wants again.
    Restore,
}

/// The digests of what the channel showed and of what Chase Sets wanted.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Values<'a> {
    observed: &'a str,
    expected: &'a str,
}

/// `/^[a-f0-9]{64}$/`
fn is_digest(text: &str) -> bool {
    let is_hex = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    text.len() == 64 && text.bytes().all(is_hex)
}

/// `POST /connections/{connectionId}/drift/{channelListingId}/accept` and `/repush`
pub async fn one(
    db: &Pool,
    which: Which<'_>,
    listing: &str,
    choice: Choice,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some(asked) = command(which, listing, choice, &body) else {
        return Ok(invalid());
    };
    if holds_null(&body) {
        return Ok(unstorable());
    }
    Ok(answered(drift::decide(db, &asked, context).await))
}

/// What a body says of one listing, with the checks of the route and of `assertDecisionInput`.
fn command<'a>(
    which: Which<'a>,
    listing: &'a str,
    choice: Choice,
    body: &'a Value,
) -> Option<Asked<'a>> {
    let body = body.as_object()?;
    let has = |count: usize, names: &[&str]| {
        body.len() == count && names.iter().all(|name| body.contains_key(*name))
    };
    let said = |name: &str| body.get(name).and_then(Value::as_str);
    let values = match choice {
        Choice::Restore if has(2, &["expectedDecisionRevision", "operationId"]) => None,
        Choice::Keep if has(4, &["expectedDecisionRevision", "operationId"]) => Some(Values {
            observed: said("observedFingerprint").filter(|text| is_digest(text))?,
            expected: said("expectedMaterialFingerprint").filter(|text| is_digest(text))?,
        }),
        _ => return None,
    };
    let operation = said("operationId").filter(|text| (1..=512).contains(&js::length(text)))?;
    let revision = body["expectedDecisionRevision"].as_f64().and_then(safe)?;
    let is_name = |text: &str| (1..=512).contains(&text.chars().count());
    (revision >= 0 && is_name(which.id) && is_name(listing)).then_some(Asked {
        which,
        listing,
        choice,
        operation,
        revision,
        values,
        is_of_many: false,
    })
}

/// `POST /connections/{connectionId}/listing-differences`
pub async fn many(
    db: &Pool,
    which: Which<'_>,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some((choice, keys)) = body.as_object().and_then(said) else {
        return Ok(invalid());
    };
    if holds_null(&body) {
        return Ok(unstorable());
    }
    Ok(answered(settle(db, which, choice, &keys, context).await))
}

fn said(body: &Map<String, Value>) -> Option<(Choice, Vec<&str>)> {
    let choice = match body.get("decision")?.as_str()? {
        "keep" => Choice::Keep,
        "restore" => Choice::Restore,
        _ => return None,
    };
    let keys = body.get("keys")?.as_array()?.iter().map(Value::as_str);
    let keys = keys.collect::<Option<_>>()?;
    (body.len() == 2).then_some((choice, keys))
}

/// `settleListingDifferences`: each answer stands by itself, so one difference that moved on keeps no
/// other from being settled.
async fn settle(
    db: &Pool,
    which: Which<'_>,
    choice: Choice,
    keys: &[&str],
    context: &Context,
) -> Result<Value, Stop> {
    let is_ebay = ebay::is_sellers(db, which).await?;
    let differ: HashSet<&&str> = keys.iter().collect();
    if keys.is_empty() || keys.len() > PAGE as usize || differ.len() != keys.len() {
        return Err(Stop::Refused(INVALID));
    }
    if is_ebay {
        return ebay::settle(db, which, choice, keys).await;
    }
    let named = keys.iter().map(|key| Difference::of(key));
    let named: Vec<Difference<'_>> = named.collect::<Option<_>>().ok_or(Stop::Refused(INVALID))?;
    if !drift::is_open(db, which).await? {
        return Err(Stop::Refused(ABSENT));
    }
    let mut settled = 0;
    for (key, difference) in keys.iter().zip(&named) {
        let operation = operation(choice, which.id, key);
        let asked = Asked {
            which,
            listing: difference.listing,
            choice,
            operation: &operation,
            revision: difference.revision,
            values: Some(difference.values),
            is_of_many: true,
        };
        match drift::decide(db, &asked, context).await {
            Ok(_) => settled += 1,
            Err(stop) if stop.has_moved_on() => {}
            Err(stop) => return Err(stop),
        }
    }
    Ok(json!({ "settled": settled, "changed": keys.len() - settled }))
}

/// The same answer to the same difference is the same operation, so it settles nothing twice.
fn operation(choice: Choice, id: &str, key: &str) -> String {
    let word = match choice {
        Choice::Keep => "keep",
        Choice::Restore => "restore",
    };
    format!("difference-{}", digest(&json!([word, id, key])))
}

/// `ListingDifferenceIdentity`
#[derive(Debug, PartialEq)]
struct Difference<'a> {
    revision: i64,
    values: Values<'a>,
    listing: &'a str,
}

impl<'a> Difference<'a> {
    /// `parseListingDifferenceKey`
    fn of(key: &'a str) -> Option<Self> {
        let mut parts = key.splitn(4, '.');
        let revision = parts.next()?;
        let observed = parts.next().filter(|text| is_digest(text))?;
        let expected = parts.next().filter(|text| is_digest(text))?;
        let listing = parts.next()?;
        let is_whole = (1..=15).contains(&revision.len())
            && revision.bytes().all(|byte| byte.is_ascii_digit())
            && (revision == "0" || !revision.starts_with('0'));
        let is_name =
            (1..=512).contains(&js::length(listing)) && !listing.contains(js::is_whitespace);
        (is_whole && is_name).then_some(Self {
            revision: revision.parse().ok()?,
            values: Values { observed, expected },
            listing,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WHICH: Which<'static> = Which {
        account: "acc_1",
        id: "chn_1",
    };

    fn key(revision: &str, listing: &str) -> String {
        format!("{revision}.{}.{}.{listing}", "a".repeat(64), "0".repeat(64))
    }

    #[test]
    fn a_key_names_a_difference() {
        let (one, dotted) = (key("0", "chl_1"), key("999999999999999", "chl.1"));
        let told = Difference::of(&one).unwrap();
        assert_eq!((told.revision, told.listing), (0, "chl_1"));
        assert_eq!(told.values.observed, "a".repeat(64));
        assert_eq!(told.values.expected, "0".repeat(64));
        let told = Difference::of(&dotted).unwrap();
        assert_eq!(
            (told.revision, told.listing),
            (999_999_999_999_999, "chl.1")
        );
        for refused in [
            key("00", "chl_1"),
            key("01", "chl_1"),
            key("+1", "chl_1"),
            key("", "chl_1"),
            key("1000000000000000", "chl_1"),
            key("0", ""),
            key("0", "chl 1"),
            key("0", "chl_1\n"),
            key("0", "chl\u{feff}1"),
            key("0", &"a".repeat(513)),
            key("0", "chl_1").to_uppercase(),
            "0.a.b.chl_1".into(),
            String::new(),
        ] {
            assert_eq!(Difference::of(&refused), None, "{refused}");
        }
    }

    /// `createHash("sha256").update(JSON.stringify(["keep", "chn_1", "0.a.b.chl_1"])).digest("hex")`
    #[test]
    fn an_answer_has_the_name_the_typescript_gives_it() {
        let keep = operation(Choice::Keep, "chn_1", "0.a.b.chl_1");
        assert_eq!(
            keep,
            "difference-7f76cebe09fad81dca559c63557e2fc82b5eed1055de8aee91c0436206fc55cf"
        );
        assert_ne!(keep, operation(Choice::Restore, "chn_1", "0.a.b.chl_1"));
    }

    #[test]
    fn a_command_says_what_its_choice_asks_for_and_no_more() {
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        let keep = json!({
            "operationId": "op_1",
            "expectedDecisionRevision": 2,
            "observedFingerprint": a,
            "expectedMaterialFingerprint": b,
        });
        let restore = json!({ "operationId": "op_1", "expectedDecisionRevision": 2.0 });
        let of = |choice, body: &Value| command(WHICH, "chl_1", choice, body).is_some();
        assert!(of(Choice::Keep, &keep) && of(Choice::Restore, &restore));
        assert!(!of(Choice::Restore, &keep) && !of(Choice::Keep, &restore));
        let long = "a".repeat(513);
        for (name, value) in [
            ("operationId", json!("")),
            ("operationId", json!(long)),
            ("operationId", json!(1)),
            ("expectedDecisionRevision", json!(-1)),
            ("expectedDecisionRevision", json!(0.5)),
            ("expectedDecisionRevision", json!("2")),
            ("expectedDecisionRevision", json!(null)),
            ("more", json!(1)),
        ] {
            for (choice, body) in [(Choice::Keep, &keep), (Choice::Restore, &restore)] {
                let mut body = body.clone();
                body[name] = value.clone();
                assert!(!of(choice, &body), "{body}");
            }
        }
        let mut upper = keep.clone();
        upper["observedFingerprint"] = json!("A".repeat(64));
        assert!(!of(Choice::Keep, &upper));
        assert!(command(WHICH, &long, Choice::Restore, &restore).is_none());
    }

    #[test]
    fn an_answer_to_many_says_which_and_what() {
        let of = |body: Value| {
            said(body.as_object().unwrap()).map(|(choice, keys)| {
                let keys: Vec<String> = keys.into_iter().map(str::to_owned).collect();
                (choice, keys)
            })
        };
        let told = of(json!({ "decision": "keep", "keys": ["a", "b"] }));
        assert_eq!(told, Some((Choice::Keep, vec!["a".into(), "b".into()])));
        for body in [
            json!({ "decision": "leave", "keys": [] }),
            json!({ "decision": "keep", "keys": "a" }),
            json!({ "decision": "keep", "keys": [1] }),
            json!({ "decision": "keep" }),
            json!({ "decision": "keep", "keys": [], "more": 1 }),
        ] {
            assert_eq!(of(body.clone()), None, "{body}");
        }
    }

    #[test]
    fn a_refusal_has_its_status() {
        for (code, status, has_moved_on) in [
            (ABSENT, 404, true),
            (INVALID, 400, false),
            (UNREAD, 503, false),
            (REUSED, 409, false),
            (DECIDED, 409, true),
            (CHANGED, 409, true),
            (SETTLED, 409, true),
        ] {
            assert_eq!(Stop::Refused(code).has_moved_on(), has_moved_on, "{code}");
            let answer = answered(Err(Stop::Refused(code)));
            assert_eq!(answer.status.as_u16(), status, "{code}");
            assert_eq!(answer.body, json!({ "error": { "code": code } }));
        }
        for stop in [Stop::Waiting, Stop::Failed(Failed("why".into()))] {
            assert_eq!(stop.has_moved_on(), stop == Stop::Waiting);
            let answer = answered(Err(stop));
            assert_eq!(
                (answer.status.as_u16(), &answer.body["error"]["code"]),
                (503, &json!(UNREAD))
            );
        }
    }
}

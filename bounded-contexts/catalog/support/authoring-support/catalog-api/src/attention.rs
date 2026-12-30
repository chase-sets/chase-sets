//! What an operator puts aside in the attention queue, and takes back. `attention-queue/api/route.ts`
//! and `attention-queue/domain/dismissal.ts`.

use crate::{
    NAME, Stop,
    command::{Commands, Event, Record, Seen},
    dates, reviews, sent,
};
use chase_sets_api_mounts::{Answer, Body, coerce};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};

pub const COMMANDS: &str = "/api/catalog/attention-queue/commands";

pub const STREAM: &str = "catalog.attention-dismissal-";
pub const KINDS: [&str; 7] = [
    "unmapped-scope",
    "merge-conflict",
    "provider-health",
    "import-job",
    "alias-candidate",
    "stale-scope-sync",
    "missing-required-field",
];
/// Why a command is refused: its code, and what is told.
pub const UNKNOWN: [&str; 2] = [
    "attention_queue_invalid_intent",
    "Unknown attention-queue command.",
];
pub const NO_ITEM: [&str; 2] = [
    "attention_queue_no_item",
    "An attention-queue command requires an item key.",
];
pub const NO_KIND: [&str; 2] = [
    "attention_queue_invalid_kind",
    "Parking an attention item requires its kind.",
];
pub const NO_REASON: [&str; 2] = [
    "attention_queue_reason_required",
    "Parking an attention item requires a reason.",
];
pub const NO_TIME: [&str; 2] = [
    "attention_queue_defer_time_required",
    "Deferring an attention item requires a re-surface time.",
];

const DISMISSED: &str = "catalog.attention-item.dismissed";
const DEFERRED: &str = "catalog.attention-item.deferred";
const RESTORED: &str = "catalog.attention-item.restored";
const HOUR: f64 = 60.0 * 60.0 * 1000.0;

/// How an item was left. One that nobody put aside has no history, and is active.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(tag = "disposition", rename_all = "lowercase")]
enum Item {
    #[default]
    Active,
    Dismissed {
        reason: Value,
    },
    Deferred {
        until: Value,
    },
}

impl Item {
    fn disposition(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Dismissed { .. } => "dismissed",
            Self::Deferred { .. } => "deferred",
        }
    }
}

impl Record for Item {
    fn after(_: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        Some(match kind {
            DISMISSED => Self::Dismissed {
                reason: payload["reason"].clone(),
            },
            DEFERRED => Self::Deferred {
                until: payload["deferredUntil"].clone(),
            },
            RESTORED => Self::Active,
            _ => return None,
        })
    }
}

#[derive(Debug, PartialEq)]
enum Intent {
    Restore,
    Dismiss {
        kind: String,
        reason: String,
    },
    Defer {
        kind: String,
        reason: String,
        until: String,
    },
}

#[derive(Debug, PartialEq)]
struct Asked {
    item: String,
    intent: Intent,
}

fn refused([code, told]: [&str; 2]) -> Stop {
    Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
}

impl Asked {
    fn read(sent: &Value, now: i64) -> Result<Self, Stop> {
        let named = reviews::said(sent, "intent")?;
        if !["dismiss", "defer", "restore"].contains(&named.as_str()) {
            return Err(refused(UNKNOWN));
        }
        let item = reviews::said(sent, "itemKey")?;
        if item.is_empty() {
            return Err(refused(NO_ITEM));
        }
        let intent = if named == "restore" {
            Intent::Restore
        } else {
            let kind = sent.get("kind").and_then(Value::as_str);
            let kind = kind.filter(|kind| KINDS.contains(kind));
            let kind = kind.ok_or_else(|| refused(NO_KIND))?.to_owned();
            let reason = reviews::said(sent, "reason")?;
            if reason.is_empty() {
                return Err(refused(NO_REASON));
            }
            if named == "dismiss" {
                Intent::Dismiss { kind, reason }
            } else {
                let until = until(sent, now).ok_or_else(|| refused(NO_TIME))?;
                Intent::Defer {
                    kind,
                    reason,
                    until,
                }
            }
        };
        Ok(Self { item, intent })
    }

    /// None for an item that is as it is asked to be.
    fn on(&self, now: &Item, actor: &str) -> Option<Event> {
        let mut payload = json!({ "itemKey": self.item, "actor": actor });
        let (event, more) = match &self.intent {
            Intent::Restore if *now == Item::Active => return None,
            Intent::Restore => (RESTORED, json!({})),
            Intent::Dismiss { kind, reason } => {
                if matches!(now, Item::Dismissed { reason: was } if was == reason) {
                    return None;
                }
                (DISMISSED, json!({ "kind": kind, "reason": reason }))
            }
            Intent::Defer {
                kind,
                reason,
                until,
            } => {
                if matches!(now, Item::Deferred { until: was } if was == until) {
                    return None;
                }
                let more = json!({ "kind": kind, "reason": reason, "deferredUntil": until });
                (DEFERRED, more)
            }
        };
        for (name, value) in more.as_object().into_iter().flatten() {
            payload[name.as_str()] = value.clone();
        }
        Some((event, payload))
    }
}

/// `resolveDeferredUntil`: a time that is named, or so many hours from now.
fn until(sent: &Value, now: i64) -> Option<String> {
    let named = sent.get("deferredUntil").and_then(Value::as_str);
    if let Some(at) = named.map(moment) {
        match at {
            Parsed::Ms(at) => return time::iso(at),
            // Nobody guesses which day somebody meant.
            Parsed::Unknown => return None,
            Parsed::NaN => {}
        }
    }
    let hours = coerce::number(sent.get("deferHours")?)?;
    // Past the last year that is written with four digits there is no time to tell.
    let at = now as f64 + hours * HOUR;
    (hours > 0.0 && at < 1e15).then(|| time::iso(at as i64))?
}

/// A time as ISO 8601 writes it. The seconds may be left out, and so may the zone, which is UTC then,
/// or all but the day. A text without a digit is no time to JavaScript either.
fn moment(text: &str) -> Parsed {
    if !text.contains(|c: char| c.is_ascii_digit()) {
        return Parsed::NaN;
    }
    let whole = ["", "Z", ":00Z", "T00:00:00Z"].map(|rest| format!("{text}{rest}"));
    // A zone behind the minutes.
    let minutes = text.split_at_checked("2027-01-05T10:00".len());
    let with_seconds = minutes.map(|(minutes, zone)| format!("{minutes}:00{zone}"));
    (whole.iter().chain(&with_seconds))
        .map(|text| time::parse(text))
        .find(|read| matches!(read, Parsed::Ms(_)))
        .unwrap_or(Parsed::Unknown)
}

pub async fn command(commands: &Commands<'_>, body: Body) -> Result<Answer, Stop> {
    let sent = sent::any(body).await?.unwrap_or_default();
    let asked = Asked::read(&sent, dates::now())?;
    let actor = &commands.context.performed_by_user_id;
    let stream = format!("{STREAM}{}", asked.item);
    let seen: Seen<Item> = commands.look(&stream).await?;
    let mut now = seen.now.unwrap_or_default();
    let mut version = seen.version;
    if let Some(event) = asked.on(&now, actor) {
        let stored = commands.append(&stream, version, [event]).await?;
        commands.commits.record(NAME, &stored);
        for event in &stored {
            now = Item::after(None, &event.kind, &event.payload).unwrap_or(now);
            version = event.version;
        }
    }
    let mut told = json!({
        "intent": reviews::said(&sent, "intent")?,
        "itemKey": asked.item,
        "disposition": now.disposition(),
    });
    if let Intent::Defer { until, .. } = &asked.intent {
        told["deferredUntil"] = json!(until);
    }
    told["version"] = json!(version);
    Ok(Answer::ok(told))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_798_000_000_000;

    fn asks(sent: Value) -> Result<Asked, String> {
        Asked::read(&sent, NOW).map_err(|stop| match stop {
            Stop::Told(answer) => answer.body["error"]["code"].as_str().unwrap().to_owned(),
            _ => panic!("no refusal"),
        })
    }

    fn defers(member: &str, value: Value) -> Result<String, String> {
        let mut sent =
            json!({ "intent": "defer", "itemKey": "a", "kind": "import-job", "reason": "b" });
        sent[member] = value;
        match asks(sent)?.intent {
            Intent::Defer { until, .. } => Ok(until),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_command_is_refused_for_the_first_thing_it_lacks() {
        let mut sent = json!({});
        for (code, member, value) in [
            (UNKNOWN[0], "intent", json!(" defer ")),
            (NO_ITEM[0], "itemKey", json!(" merge:1 ")),
            (NO_KIND[0], "kind", json!("import-job")),
            (NO_REASON[0], "reason", json!(" later ")),
            (NO_TIME[0], "deferHours", json!("24")),
        ] {
            assert_eq!(asks(sent.clone()), Err(code.to_owned()));
            sent[member] = value;
        }
        let asked = asks(sent.clone()).unwrap();
        assert_eq!(asked.item, "merge:1");
        let until = time::iso(NOW + 24 * 60 * 60 * 1000).unwrap();
        let (kind, reason) = ("import-job".to_owned(), "later".to_owned());
        let wanted = Intent::Defer {
            kind,
            reason,
            until,
        };
        assert_eq!(asked.intent, wanted);
        sent["kind"] = json!([" import-job"]);
        assert_eq!(asks(sent), Err(NO_KIND[0].to_owned()));
        let restores = asks(json!({ "intent": "restore", "itemKey": 7 })).unwrap();
        assert_eq!(restores.item, "7");
    }

    #[test]
    fn a_time_is_named_or_is_so_many_hours_away() {
        for (named, told) in [
            ("2027-01-05T10:00:00.5+02:00", "2027-01-05T08:00:00.500Z"),
            ("2027-01-05T10:00:01", "2027-01-05T10:00:01.000Z"),
            ("2027-01-05T10:00", "2027-01-05T10:00:00.000Z"),
            ("2027-01-05T10:00Z", "2027-01-05T10:00:00.000Z"),
            ("2027-01-05T10:00+02:00", "2027-01-05T08:00:00.000Z"),
            ("2027-01-05", "2027-01-05T00:00:00.000Z"),
        ] {
            assert_eq!(defers("deferredUntil", json!(named)).as_deref(), Ok(told));
        }
        let none = Err(NO_TIME[0].to_owned());
        for named in [
            json!("5 Jan 2027"),
            json!("soon"),
            json!(""),
            json!(1_798_000_000),
        ] {
            assert_eq!(defers("deferredUntil", named), none);
        }
        for hours in [
            json!(0),
            json!(-1),
            json!("a"),
            json!(null),
            json!(1e9),
            json!({}),
        ] {
            assert_eq!(defers("deferHours", hours), none);
        }
        let half = time::iso(NOW + 30 * 60 * 1000).unwrap();
        assert_eq!(defers("deferHours", json!([0.5])), Ok(half));
    }

    #[test]
    fn an_item_is_put_aside_once_and_taken_back_once() {
        let ask = |intent| Asked {
            item: "merge:1".into(),
            intent,
        };
        let dismiss = |reason: &str| {
            ask(Intent::Dismiss {
                kind: "merge-conflict".into(),
                reason: reason.into(),
            })
        };
        let restore = ask(Intent::Restore);
        assert_eq!(restore.on(&Item::Active, "usr_1"), None);

        let (kind, payload) = dismiss("a").on(&Item::Active, "usr_1").unwrap();
        let wanted = json!({ "itemKey": "merge:1", "kind": "merge-conflict", "actor": "usr_1", "reason": "a" });
        assert_eq!((kind, &payload), (DISMISSED, &wanted));
        let gone = Item::after(None, kind, &payload).unwrap();
        assert_eq!(gone.disposition(), "dismissed");
        assert_eq!(dismiss("a").on(&gone, "usr_2"), None);
        assert!(dismiss("b").on(&gone, "usr_1").is_some());

        let defer = ask(Intent::Defer {
            kind: "merge-conflict".into(),
            reason: "b".into(),
            until: "2027-01-05T10:00:00.000Z".into(),
        });
        let (kind, payload) = defer.on(&gone, "usr_1").unwrap();
        assert_eq!(kind, DEFERRED);
        let later = Item::after(Some(gone), kind, &payload).unwrap();
        assert_eq!(later.disposition(), "deferred");
        // The reason of one that is put off to the same time is not looked at.
        assert_eq!(defer.on(&later, "usr_2"), None);

        let (kind, payload) = restore.on(&later, "usr_1").unwrap();
        let wanted = json!({ "itemKey": "merge:1", "actor": "usr_1" });
        assert_eq!((kind, &payload), (RESTORED, &wanted));
        assert_eq!(Item::after(Some(later), kind, &payload), Some(Item::Active));
        assert_eq!(
            Item::after(None, "catalog.attention-item.lost", &payload),
            None
        );
    }
}

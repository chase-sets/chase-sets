//! What became of a command that was sent under an id its caller made up: the lookup of
//! `command-attempts/api`, and what the commands themselves need of it. The same owner, kind, target and id name one stream, which holds one event
//! at most. So an id somebody else used is not told apart from one nobody used.

use crate::{Row, text};
use chase_sets_api_mounts::{Answer, Failed, Query};
use chase_sets_event_store::{NewEvent, Pool, StoreError, Stored, read_stream};
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// The kind of what opens a Checkout Session. Only an account has one.
pub(crate) const ENTRY: &str = "checkout-entry";
pub(crate) const ENTRY_TARGET: &str = "session";
pub(crate) const SELL_LIST: &str = "sell-list-";
/// The kinds of what changes the lines of a cart or a Sell List.
pub(crate) const LINE_KINDS: [&str; 10] = [
    "sell-list-line",
    "sell-list-batch",
    "cart.add-line",
    "cart.add-lines",
    "cart.set-quantity",
    "cart.set-fulfillment",
    "cart.remove-line",
    "cart.update-line",
    "cart.commands",
    "cart.session-cleanup",
];
pub(crate) const COMPLETED: &str = "checkout.command-attempt.completed";
pub(crate) const INVALID: &str = "Request failed.";
/// How the id of an owner without an account begins.
pub(crate) const ANONYMOUS: &str = "anon_";

pub(crate) const COMMANDS: [&str; 5] = ["add", "quantity", "fulfillment", "remove", "checkout"];
pub(crate) const STATUSES: [&str; 6] = [
    "added",
    "merged",
    "quantity-updated",
    "fulfillment-updated",
    "removed",
    "checked-out",
];
const REASONS: [&str; 2] = ["cart-changed", "history-incomplete"];
pub(crate) const MOST_COMMANDS: usize = 250;
/// `CHECKOUT_CART_ATTEMPT_CART_TARGET`: what is about more than one line of a cart names all of it.
pub(crate) const CART_TARGET: &str = "cart";
/// `Number.MAX_SAFE_INTEGER`
const MOST: f64 = 9_007_199_254_740_991.0;

/// What a caller asks about or for, which names one stream.
pub(crate) struct Asked<'a> {
    owner: &'a str,
    kind: &'a str,
    target: &'a str,
    hash: &'a str,
    fingerprint: String,
}

/// `GET …/command-attempts/{attemptId}?kind=&target=&requestHash=`
pub async fn lookup(
    db: &Pool,
    owner: &str,
    attempt: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let Some(asked) = Asked::of(owner, attempt, query) else {
        return Ok(Answer::error(
            StatusCode::BAD_REQUEST,
            "checkout_attempt_lookup_invalid",
            INVALID,
        ));
    };
    let told = asked.known(db).await?;
    let told = told.unwrap_or_else(|| asked.answer("not-observed"));
    let mut answer = Answer::ok(json!({ "attempt": told }));
    let no_store = HeaderValue::from_static("no-store");
    answer.headers.push((header::CACHE_CONTROL, no_store));
    Ok(answer)
}

impl<'a> Asked<'a> {
    fn of(owner: &'a str, attempt: &str, query: &'a Query) -> Option<Self> {
        let kind = query.get("kind")?;
        let target = query.get("target")?;
        let hash = query.get("requestHash")?;
        let is_kind = if kind == ENTRY {
            target == ENTRY_TARGET && !owner.starts_with(ANONYMOUS)
        } else {
            LINE_KINDS.contains(&kind)
        };
        let is_asked = is_kind && is_attempt(attempt) && is_target(target) && is_digest(hash);
        is_asked.then(|| Self::named(owner, kind, target, hash, attempt))
    }

    /// One whose parts are known to be right.
    pub(crate) fn named(
        owner: &'a str,
        kind: &'a str,
        target: &'a str,
        hash: &'a str,
        attempt: &str,
    ) -> Self {
        Self {
            owner,
            kind,
            target,
            hash,
            fingerprint: digest(&["checkout-command-attempt/v1", owner, kind, target, attempt]),
        }
    }

    pub(crate) fn stream(&self) -> String {
        format!("checkout.command-attempt-v1-{}", self.fingerprint)
    }

    /// What is recorded of it, or None for nothing.
    pub(crate) async fn known(&self, db: &Pool) -> Result<Option<Value>, Failed> {
        match read_stream(&mut db.session().await?, &self.stream(), 1).await {
            Ok(events) => Ok(events.first().map(|event| self.outcome(event))),
            Err(StoreError::TooLong) => Ok(Some(self.untold())),
            Err(error) => Err(error.into()),
        }
    }

    /// `checkoutCommandAttemptCompletedEvent`
    pub(crate) fn completed(&self, result: &Value) -> NewEvent {
        NewEvent {
            kind: COMPLETED,
            payload: result.clone(),
            metadata: Value::Null,
        }
    }

    /// `checkoutCommandAttemptActorBinding`
    fn binding(&self) -> Value {
        let is_anonymous = self.owner.starts_with(ANONYMOUS);
        json!({
            "kind": if is_anonymous { "anonymous" } else { "account" },
            "digest": digest(&["checkout-command-attempt-actor/v1", self.owner]),
        })
    }

    pub(crate) fn answer(&self, status: &str) -> Value {
        json!({
            "schemaVersion": 1,
            "kind": self.kind,
            "fingerprint": self.fingerprint,
            "actorBinding": self.binding(),
            "target": self.target,
            "requestHash": self.hash,
            "ownerStatus": status,
        })
    }

    /// Something is stored that no outcome can be read from.
    fn untold(&self) -> Value {
        let mut answer = self.answer("ambiguous");
        answer["reason"] = "history-incomplete".into();
        answer
    }

    fn outcome(&self, event: &Stored) -> Value {
        let Some(recorded) = self.recorded(event) else {
            return self.untold();
        };
        if recorded["requestHash"] != self.hash {
            return self.answer("conflict");
        }
        let mut told = recorded.clone();
        told.insert("commitReceipt".into(), receipt(event));
        told.into()
    }

    /// The result an event holds, when it is one of exactly what is asked about.
    fn recorded<'e>(&self, event: &'e Stored) -> Option<&'e Row> {
        let result = event
            .payload
            .as_object()
            .filter(|result| is_result(result))?;
        let is_asked = event.kind == COMPLETED
            && result["fingerprint"] == *self.fingerprint
            && result["kind"] == self.kind
            && result["target"] == self.target
            && result["actorBinding"] == self.binding();
        is_asked.then_some(result)
    }
}

/// Where a result is stored.
pub(crate) fn receipt(event: &Stored) -> Value {
    json!({ "eventId": event.id, "globalPosition": event.position.to_string() })
}

/// `sha256Hex` of these lines.
pub(crate) fn digest(lines: &[&str]) -> String {
    let digest = Sha256::digest(lines.join("\n"));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn is_attempt(text: &str) -> bool {
    let is_part = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    (22..=128).contains(&text.len()) && text.bytes().all(is_part)
}

pub(crate) fn is_target(text: &str) -> bool {
    (1..=128).contains(&js::length(text))
}

fn is_digest(text: &str) -> bool {
    let is_part = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    text.len() == 64 && text.bytes().all(is_part)
}

/// `CHECKOUT_SESSION_ID`
fn is_session(text: &str) -> bool {
    let is_part = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let id = text.strip_prefix("chk_");
    id.is_some_and(|id| (1..=64).contains(&id.len()) && id.bytes().all(is_part))
}

/// `parseCheckoutCommandAttemptResult` of a stored result. One that is stored is settled, and its
/// receipt is never part of it. Of what opens a session, only one that did is ever stored.
fn is_result(result: &Row) -> bool {
    const REQUIRED: [&str; 7] = [
        "schemaVersion",
        "kind",
        "fingerprint",
        "actorBinding",
        "target",
        "requestHash",
        "ownerStatus",
    ];
    let told = |field| text(result, field).unwrap_or_default();
    let (kind, status) = (told("kind"), told("ownerStatus"));
    let is_entry = kind == ENTRY;
    let vector = result.get("vector");
    let session = result.get("sessionId");
    let outcome = if is_entry { session } else { vector };
    has_only(result, &REQUIRED, &["reason", "vector", "sessionId"])
        && result["schemaVersion"].as_f64() == Some(1.0)
        && (is_entry || LINE_KINDS.contains(&kind))
        && is_digest(told("fingerprint"))
        && is_binding(&result["actorBinding"])
        && is_target(told("target"))
        && is_digest(told("requestHash"))
        && result
            .get("reason")
            .is_none_or(|told| is_one_of(told, &REASONS))
        && vector.is_none_or(|vector| !is_entry && is_vector(vector))
        && session.is_none_or(|id| is_entry && id.as_str().is_some_and(is_session))
        && (status == "failed-safe" && !is_entry || status == "committed" && outcome.is_some())
}

fn is_binding(binding: &Value) -> bool {
    binding.as_object().is_some_and(|binding| {
        has_only(binding, &["kind", "digest"], &[])
            && is_one_of(&binding["kind"], &["account", "anonymous"])
            && binding["digest"].as_str().is_some_and(is_digest)
    })
}

fn is_vector(vector: &Value) -> bool {
    vector.as_array().is_some_and(|lines| {
        (1..=MOST_COMMANDS).contains(&lines.len())
            && lines.iter().enumerate().all(|(at, line)| is_line(line, at))
    })
}

/// `isLineOutcome`
fn is_line(line: &Value, at: usize) -> bool {
    const FIELDS: [&str; 7] = [
        "index", "command", "outcome", "lineId", "status", "version", "message",
    ];
    let Some(line) = line.as_object().filter(|line| has_only(line, &FIELDS, &[])) else {
        return false;
    };
    let is_short = |field: &str, most| {
        let value = &line[field];
        value.is_null() || value.as_str().is_some_and(|text| js::length(text) <= most)
    };
    let version = line["version"].as_f64();
    let status = &line["status"];
    line["index"].as_f64() == Some(at as f64)
        && is_one_of(&line["command"], &COMMANDS)
        && is_one_of(&line["outcome"], &["succeeded", "conflict", "error"])
        && is_short("lineId", 128)
        && (status.is_null() || is_one_of(status, &STATUSES))
        && (line["outcome"] == "succeeded") != status.is_null()
        && version.is_some_and(|told| told.fract() == 0.0 && (0.0..=MOST).contains(&told))
        && is_short("message", 512)
}

fn is_one_of(value: &Value, words: &[&str]) -> bool {
    value.as_str().is_some_and(|word| words.contains(&word))
}

/// `hasOnlyKeys`
fn has_only(fields: &Row, required: &[&str], optional: &[&str]) -> bool {
    let is_known = |field: &str| required.contains(&field) || optional.contains(&field);
    required.iter().all(|field| fields.contains_key(*field))
        && fields.keys().all(|field| is_known(field))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ATTEMPT: &str = "attempt_0123456789-ABCDEF";
    const HASH: &str = "00000000000000000000000000000000000000000000000000000000000000af";

    fn query(kind: &str, target: &str, hash: &str) -> Query {
        let query = format!("kind={kind}&target={target}&requestHash={hash}");
        Query::parse(Some(&query))
    }

    #[test]
    fn a_lookup_names_all_of_what_was_sent_or_is_refused() {
        let is_asked =
            |owner: &str, attempt: &str, query: &Query| Asked::of(owner, attempt, query).is_some();
        let line = query("cart.commands", "cart", HASH);
        assert!(is_asked("acc_1", ATTEMPT, &line));
        assert!(is_asked("anon_1", ATTEMPT, &line));
        for attempt in ["short", "attempt.0123456789-ABCDEF", &"a".repeat(129)] {
            assert!(!is_asked("acc_1", attempt, &line), "{attempt}");
        }
        let long = "a".repeat(129);
        for (kind, target, hash) in [
            ("cart.unknown", "cart", HASH),
            ("sell-list-x", "cart", HASH),
            ("cart.commands", "", HASH),
            ("cart.commands", &long, HASH),
            ("cart.commands", "cart", &HASH.to_uppercase()),
            ("cart.commands", "cart", &HASH[1..]),
            (ENTRY, "cart", HASH),
        ] {
            let query = query(kind, target, hash);
            assert!(!is_asked("acc_1", ATTEMPT, &query), "{kind} {target}");
        }
        let entry = query(ENTRY, ENTRY_TARGET, HASH);
        assert!(is_asked("acc_1", ATTEMPT, &entry));
        assert!(!is_asked("anon_1", ATTEMPT, &entry));
        assert!(!is_asked("acc_1", ATTEMPT, &Query::parse(None)));
    }

    fn event(payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 42,
            kind: COMPLETED.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    fn line(at: usize) -> Value {
        json!({
            "index": at, "command": "add", "outcome": "succeeded", "lineId": "lin_1",
            "status": "added", "version": 3, "message": null,
        })
    }

    /// The outcome read from a result this asker recorded, changed in one way.
    fn told(kind: &str, target: &str, change: impl FnOnce(&mut Value)) -> Value {
        let query = query(kind, target, HASH);
        let asked = Asked::of("acc_1", ATTEMPT, &query).unwrap();
        let mut stored = asked.answer("committed");
        match kind {
            ENTRY => stored["sessionId"] = "chk_1".into(),
            _ => stored["vector"] = json!([line(0), line(1)]),
        }
        change(&mut stored);
        asked.outcome(&event(stored))
    }

    #[test]
    fn a_command_that_was_carried_out_is_told_with_where_it_is_stored() {
        for (kind, target) in [("cart.commands", "cart"), (ENTRY, ENTRY_TARGET)] {
            let told = told(kind, target, |_| {});
            assert_eq!(told["ownerStatus"], "committed", "{kind}");
            let fields = told.as_object().unwrap();
            assert_eq!(fields.keys().next_back().unwrap(), "commitReceipt");
            assert_eq!(
                told["commitReceipt"],
                json!({ "eventId": "evt_1", "globalPosition": "42" })
            );
        }
        let refused = told("sell-list-line", "sll_1", |stored| {
            stored["ownerStatus"] = "failed-safe".into();
            stored["reason"] = "cart-changed".into();
            stored.as_object_mut().unwrap().remove("vector");
        });
        assert_eq!(refused["reason"], "cart-changed");
    }

    #[test]
    fn the_same_id_for_another_request_is_a_conflict() {
        let told = told("cart.commands", "cart", |stored| {
            stored["requestHash"] = HASH.replace('0', "1").into();
        });
        assert_eq!(told["ownerStatus"], "conflict");
        assert_eq!(told["requestHash"], HASH);
        assert!(told.get("vector").is_none());
    }

    #[test]
    fn a_result_that_is_not_exactly_one_is_not_told() {
        let changes: [(&str, Value); 15] = [
            ("/schemaVersion", json!(2)),
            ("/fingerprint", HASH.into()),
            ("/actorBinding/kind", "anonymous".into()),
            ("/actorBinding/digest", HASH.into()),
            ("/actorBinding/name", "a".into()),
            ("/kind", "cart.add-line".into()),
            ("/target", "lin_1".into()),
            ("/ownerStatus", "ambiguous".into()),
            ("/reason", "other".into()),
            ("/sessionId", "chk_1".into()),
            ("/commitReceipt", json!({ "eventId": "evt_1" })),
            ("/vector", json!([])),
            ("/vector", vec![line(0); 251].into()),
            ("/vector/1/index", json!(0)),
            ("/vector/0/note", "a".into()),
        ];
        let lines = [
            ("/vector/0/command", json!("buy")),
            ("/vector/0/outcome", json!("conflict")),
            ("/vector/0/status", json!("sold")),
            ("/vector/0/status", json!(null)),
            ("/vector/0/version", json!(-1)),
            ("/vector/0/version", json!(1.5)),
            ("/vector/0/version", json!(MOST + 1.0)),
            ("/vector/0/lineId", json!("a".repeat(129))),
            ("/vector/0/message", json!("a".repeat(513))),
            ("/vector/0/message", json!(1)),
        ];
        for (at, value) in changes.into_iter().chain(lines) {
            let told = told("cart.commands", "cart", |stored| {
                let (parent, field) = at.rsplit_once('/').unwrap();
                stored.pointer_mut(parent).unwrap()[field] = value;
            });
            assert_eq!(told["reason"], "history-incomplete", "{at}");
            assert_eq!(told["ownerStatus"], "ambiguous", "{at}");
        }
        let without = told("cart.commands", "cart", |stored| {
            stored.as_object_mut().unwrap().remove("vector");
        });
        assert_eq!(without["reason"], "history-incomplete");
    }

    #[test]
    fn an_opened_session_is_named_and_nothing_else() {
        for (field, value) in [
            ("sessionId", json!("chk_")),
            ("sessionId", json!("ses_1")),
            ("sessionId", json!(null)),
            ("ownerStatus", json!("failed-safe")),
            ("vector", json!([line(0)])),
        ] {
            let told = told(ENTRY, ENTRY_TARGET, |stored| stored[field] = value);
            assert_eq!(told["reason"], "history-incomplete", "{field}");
        }
    }
}

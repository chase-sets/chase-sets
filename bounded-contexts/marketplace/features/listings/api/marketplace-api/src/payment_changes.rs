//! How a buyer lets their offers be charged when one is accepted, under a name given to each change: they are
//! shown what they would allow, allow just that, go on after it was held up, and take it back. `route.ts`,
//! `runtime.ts` and `domain.ts` of the offer payment authorization.
//!
//! Every change is stored in the buyer's one stream with a second event, which says for others where it stands
//! then. What a consent is to is guarded by the append: the text in force is still the one that was shown.

use crate::{
    attempts::{Attempt, Done, OFFER_PAYMENT, hashed, is_name},
    changes::{Maker, Stop, event, sent},
    consent,
    offer::MOST_EVENTS,
    offer_changes::{earlier, incomplete},
    policy_changes::{invalid, refusal, stale, told},
    streams::{self, History},
};
use chase_sets_api_mounts::{
    Answer, Body, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Append, Expected, NewEvent, Pool};
use chase_sets_marketplace_offer_payment_authorization_runner::{
    AUTHORIZED, EVENT_TYPES, PREVIEWED, RESUMED, REVOKED, schema::record,
};
use chase_sets_marketplace_offer_policy_runner::schema::{hex64, safe_integer};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

/// What others are told of where an authorization stands.
const CHANGED: &str = "marketplace.offer-payment-authorization.changed";

/// `readBuyerInstruments` of one, where `isEligibleInstrument` takes it.
const INSTRUMENT: &str = "SELECT category FROM marketplace_buyer_payment_instruments \
    WHERE account_id = $1 AND instrument_id = $2 AND category IN ('card', 'bank-account') \
    AND readiness = 'ready' AND checkout_eligible \
    AND (removed_at IS NULL OR (isfinite(removed_at) AND removed_at > now()))";

/// What a buyer does about it. A source is what would pay, as it was sent.
#[derive(Debug, PartialEq)]
enum Step {
    /// Asks to be shown what paying so would allow.
    Preview(Value),
    /// Allows what the preview of this name showed.
    Authorize {
        preview: String,
        is_agreed: bool,
    },
    Resume(Value),
    Revoke,
}

/// `authorizationRequestSchema`
#[derive(Debug, PartialEq)]
struct Asked {
    step: Step,
    name: String,
    operation: String,
    expected: i64,
    /// All of it but the name.
    request: Value,
}

/// `z.string().min(1).max(128)`
fn is_identity(text: &str) -> bool {
    (1..=128).contains(&text.chars().count())
}

/// `paymentSourceSchema`
fn source(value: Option<&Value>) -> Option<Value> {
    let source = value?.as_object().filter(|source| source.len() == 2)?;
    let instrument = match source.get("instrumentId")? {
        Value::Null => None,
        id => Some(id.as_str().filter(|id| is_identity(id))?),
    };
    let is_balance = source.get("useBalance")?.as_bool()?;
    Some(json!({ "useBalance": is_balance, "instrumentId": instrument }))
}

impl Asked {
    /// None for what is no request.
    fn read(body: &Value) -> Option<Self> {
        let sent = body.as_object()?;
        let kind = body["type"].as_str()?;
        let operation = body["operationId"].as_str().filter(|id| is_identity(id))?;
        let expected = safe_integer(sent.get("expectedVersion")).filter(|version| *version >= 0)?;
        let name = body["attemptId"].as_str().filter(|name| is_name(name))?;
        let mut request = json!({
            "type": kind,
            "operationId": operation,
            "expectedVersion": expected,
        });
        let step = match kind {
            "preview" | "resume" => {
                let source = source(sent.get("source"))?;
                request["source"] = source.clone();
                match kind {
                    "preview" => Step::Preview(source),
                    _ => Step::Resume(source),
                }
            }
            "authorize" => {
                let preview = hex64(sent.get("previewId"))?;
                request["previewId"] = preview.into();
                if let Some(consent) = sent.get("consent") {
                    request["consent"] = consent.as_bool()?.into();
                }
                Step::Authorize {
                    preview: preview.to_owned(),
                    is_agreed: request["consent"] == true,
                }
            }
            "revoke" => Step::Revoke,
            _ => return None,
        };
        let is_known = |name: &String| name == "attemptId" || request.get(name).is_some();
        sent.keys().all(is_known).then(|| Self {
            step,
            name: name.to_owned(),
            operation: operation.to_owned(),
            expected,
            request,
        })
    }
}

/// `authorizationStream`
fn stream(account: &str) -> String {
    format!("marketplace.offer-payment-authorization-{account}")
}

/// `resultFrom`: what a buyer is told of where it stands, with what they were shown.
fn result(account: &str, version: i64, snapshot: &Value, preview: Option<&Value>) -> Value {
    let preview = preview.map(|preview| {
        json!({
            "previewId": preview["previewId"],
            "source": preview["source"],
            "consentVersion": preview["consentVersion"],
        })
    });
    json!({
        "authorizationId": stream(account),
        "version": version,
        "state": snapshot["state"],
        "generation": snapshot["generation"],
        "source": snapshot["source"],
        "consentVersion": snapshot["consentVersion"],
        "latestHeldOrderId": snapshot["latestHeldOrderId"],
        "preview": preview,
    })
}

/// `authorizationResultSchema`: a result as it was told before. None for one no command has.
pub fn stored(told: &Value) -> Option<Value> {
    let account = told["authorizationId"].as_str()?;
    let account = account.strip_prefix(&stream(""))?;
    let is_plain = |one: u8| one.is_ascii_alphanumeric() || matches!(one, b'_' | b'-');
    let is_named = !account.is_empty() && account.bytes().all(is_plain);
    let is_short = stream(account).len() <= 180;
    let version = safe_integer(told.get("version")).filter(|version| *version >= 0)?;
    let preview = match told.get("preview")? {
        Value::Null => None,
        preview => Some(preview),
    };
    let whole = result(account, version, told, preview);
    // A record says the same in the same form, and of what was shown one thing more.
    let mut same = json!({ "buyerAccountId": "a", "snapshot": {} });
    for name in [
        "state",
        "generation",
        "source",
        "consentVersion",
        "latestHeldOrderId",
    ] {
        same["snapshot"][name] = told.get(name)?.clone();
    }
    if preview.is_some() {
        same["preview"] = whole["preview"].clone();
        same["preview"]["authorityVersion"] = 0.into();
    }
    let is_record = record(same.as_object()?).is_some();
    (is_named && is_short && is_record && whole == *told).then_some(whole)
}

/// Where it stands by all of its events.
#[derive(Clone, Debug, PartialEq)]
struct Standing {
    version: i64,
    /// `authorizationSnapshotSchema`
    snapshot: Value,
    /// What was shown last, where nothing came after it.
    preview: Option<Value>,
    /// Each operation by its name, with the hash of what was asked for and what was told of it.
    operations: HashMap<String, (String, Value)>,
}

impl Standing {
    fn new() -> Self {
        Self {
            version: 0,
            snapshot: json!({
                "state": "none",
                "generation": 0,
                "source": null,
                "consentVersion": null,
                "latestHeldOrderId": null,
            }),
            preview: None,
            operations: HashMap::new(),
        }
    }

    /// `load`. None for a history no command writes.
    fn read(account: &str, history: &History) -> Option<Self> {
        let mut held = Self::new();
        let mut awaited = None;
        for (fact, origin) in history.facts.iter().zip(&history.origins) {
            if origin.account != account {
                return None;
            }
            let payload = &fact.payload;
            held.version = fact.version;
            if let Some(standing) = awaited.take() {
                let is_same = js::identity(payload) == js::identity(&standing);
                (fact.kind == CHANGED && is_same).then_some(())?;
                continue;
            }
            let known = record(payload.as_object()?)?;
            let preview = payload.get("preview").cloned();
            let is_known = EVENT_TYPES.contains(&fact.kind.as_str())
                && known.buyer_account_id == account
                && preview.is_some() == (fact.kind == PREVIEWED);
            is_known.then_some(())?;
            let version = fact.version + i64::from(preview.is_none());
            let snapshot = &payload["snapshot"];
            if let Some(operation) = payload.get("operation") {
                let id = operation["id"].as_str()?.to_owned();
                let hash = operation["requestHash"].as_str()?.to_owned();
                let told = result(account, version, snapshot, preview.as_ref());
                let is_new = held.operations.insert(id, (hash, told)).is_none();
                is_new.then_some(())?;
            }
            if preview.is_none() {
                held.snapshot = snapshot.clone();
                awaited = Some(standing(account, snapshot, version));
            }
            held.preview = preview;
        }
        awaited.is_none().then_some(held)
    }

    fn state(&self) -> &str {
        self.snapshot["state"].as_str().unwrap_or_default()
    }

    /// `decideAuthorization`, for what a buyer does: the event of it, and how it stands then.
    fn after(&self, step: &Step, source: Value, consent: &str) -> Option<(&'static str, Value)> {
        let mut snapshot = self.snapshot.clone();
        let is_held = ["held", "payment-method-unavailable"].contains(&self.state());
        let known = &self.snapshot["source"];
        let is_same = self.state() == "active"
            && !known.is_null()
            && known["instrumentId"] == source["instrumentId"]
            && known["useBalance"] == source["useBalance"];
        let kind = match step {
            Step::Authorize { .. } if !is_held && !is_same => {
                snapshot["consentVersion"] = consent.into();
                AUTHORIZED
            }
            Step::Resume(_) if is_held => RESUMED,
            Step::Revoke if !["none", "revoked"].contains(&self.state()) => {
                snapshot["state"] = "revoked".into();
                return Some((REVOKED, snapshot));
            }
            _ => return None,
        };
        snapshot["state"] = "active".into();
        snapshot["source"] = source;
        snapshot["generation"] = (snapshot["generation"].as_i64()? + 1).into();
        Some((kind, snapshot))
    }
}

/// `standing`: what others are told once a change is stored.
fn standing(account: &str, snapshot: &Value, version: i64) -> Value {
    json!({
        "buyerAccountId": account,
        "state": snapshot["state"],
        "available": snapshot["state"] == "active",
        "streamVersion": version,
    })
}

fn conflict(code: &str) -> Stop {
    told(StatusCode::CONFLICT, code)
}

/// `POST /account/offer-payment/commands`
pub async fn command(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let Some(asked) = body.as_ref().and_then(Asked::read) else {
        return Ok(invalid());
    };
    match commanded(db, maker, &asked).await {
        Ok(done) => Ok(Answer::ok(done.whole.unwrap_or_default())),
        Err(stop) => refusal(stop),
    }
}

/// `execute`
async fn commanded(db: &Pool, maker: &Maker, asked: &Asked) -> Result<Done, Stop> {
    let buyer = maker.account();
    let attempt = Attempt::named(&OFFER_PAYMENT, buyer, buyer, &asked.name, &asked.request)?;
    if let Some(first) = earlier(db, maker, &attempt).await? {
        return Ok(first);
    }
    let hash = hashed(&asked.request);
    let held = load(db, buyer).await?;
    if let Some(done) = prior(&held, asked, &hash)? {
        return attempt.commit(db, maker, &[], done).await;
    }
    if asked.expected != held.version {
        return Err(stale());
    }
    let operation = json!({ "id": asked.operation, "requestHash": hash });
    let decided = decided(db, buyer, &held, &asked.step, &operation).await?;
    let told = result(
        buyer,
        held.version + decided.events.len() as i64,
        &decided.snapshot,
        decided.preview.as_ref(),
    );
    let own = stream(buyer);
    let text = consent::stream();
    let mut change = vec![(&own, held.version, &decided.events)];
    let none = Vec::new();
    if let Some(version) = decided.guard {
        change.push((&text, version, &none));
    }
    let change = change.into_iter().map(|(stream, version, events)| Append {
        stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events,
    });
    let change: Vec<Append<'_>> = change.collect();
    match attempt.commit(db, maker, &change, done(told)).await {
        Err(Stop::Overtaken) => {
            // The same operation may have been first under another name.
            let held = load(db, buyer).await?;
            let done = prior(&held, asked, &hash)?.ok_or_else(stale)?;
            attempt.commit(db, maker, &[], done).await
        }
        stored => stored,
    }
}

async fn load(db: &Pool, account: &str) -> Result<Standing, Stop> {
    let history = streams::whole(db, &stream(account), Some(MOST_EVENTS)).await;
    let history = history.map_err(|_| incomplete())?;
    Standing::read(account, &history).ok_or_else(incomplete)
}

fn done(told: Value) -> Done {
    Done {
        id: told["authorizationId"].as_str().unwrap_or_default().into(),
        version: told["version"].as_i64().unwrap_or_default(),
        whole: Some(told),
        ..Done::default()
    }
}

/// What the operation came to when it was asked for under another name.
fn prior(held: &Standing, asked: &Asked, hash: &str) -> Result<Option<Done>, Stop> {
    match held.operations.get(&asked.operation) {
        Some((known, _)) if known != hash => Err(conflict("operation_conflict")),
        known => Ok(known.map(|(_, told)| done(told.clone()))),
    }
}

/// What a step comes to.
struct Decided {
    snapshot: Value,
    preview: Option<Value>,
    events: Vec<NewEvent>,
    /// How many events the text in force had, where the step is about it.
    guard: Option<i64>,
}

async fn decided(
    db: &Pool,
    buyer: &str,
    held: &Standing,
    step: &Step,
    operation: &Value,
) -> Result<Decided, Stop> {
    const UNAPPROVED: &str = "offer_payment_consent_not_approved";
    let record = |snapshot: &Value| json!({ "buyerAccountId": buyer, "operation": operation, "snapshot": snapshot });
    let mut guard = None;
    let mut version = None;
    let source = match step {
        Step::Preview(source) => {
            let authority = consent::authority(db).await?;
            let version = consent::published(&authority).ok_or_else(|| conflict(UNAPPROVED))?;
            let source = usable(db, buyer, source).await?;
            let of = json!([
                stream(buyer),
                held.version,
                operation,
                version,
                authority.version
            ]);
            let preview = json!({
                "previewId": hashed(&of),
                "source": source,
                "consentVersion": version,
                "authorityVersion": authority.version,
            });
            let mut record = record(&held.snapshot);
            record["preview"] = preview.clone();
            return Ok(Decided {
                snapshot: held.snapshot.clone(),
                preview: Some(preview),
                events: vec![event(PREVIEWED, record)],
                guard: Some(authority.version),
            });
        }
        Step::Authorize { preview, is_agreed } => {
            let authority = consent::authority(db).await?;
            if !is_agreed {
                return Err(conflict(UNAPPROVED));
            }
            let shown = held.preview.as_ref();
            let is_other = |shown: &Value| {
                shown["consentVersion"].as_str() != authority.active.as_deref()
                    || shown["authorityVersion"] != authority.version
            };
            if shown.is_some_and(is_other) {
                return Err(stale());
            }
            version = Some(consent::published(&authority).ok_or_else(|| conflict(UNAPPROVED))?);
            let shown = shown.filter(|shown| shown["previewId"] == **preview);
            let shown = &shown.ok_or_else(stale)?["source"];
            let source = usable(db, buyer, shown).await?;
            if source["category"] != shown["category"] {
                return Err(stale());
            }
            guard = Some(authority.version);
            source
        }
        Step::Resume(source) => usable(db, buyer, source).await?,
        Step::Revoke => Value::Null,
    };
    let next = held.after(step, source, version.unwrap_or_default());
    let (kind, snapshot) = next.ok_or_else(|| conflict("invalid_transition"))?;
    let standing = standing(buyer, &snapshot, held.version + 2);
    let events = vec![event(kind, record(&snapshot)), event(CHANGED, standing)];
    Ok(Decided {
        snapshot,
        preview: None,
        events,
        guard,
    })
}

/// `validateSource`: what would pay, with the kind of it, where it can now.
async fn usable(db: &Pool, buyer: &str, source: &Value) -> Result<Value, Stop> {
    let mut usable = json!({
        "useBalance": source["useBalance"],
        "instrumentId": source["instrumentId"],
        "category": null,
    });
    match source["instrumentId"].as_str() {
        None if source["useBalance"] == true => Ok(usable),
        None => Err(conflict("invalid_payment_source")),
        Some(instrument) => {
            let binds = [Bind::Text(buyer), Bind::Text(instrument)];
            let found = rows::all(db, INSTRUMENT, &binds).await?.into_iter().next();
            let found = found.ok_or_else(|| conflict("invalid_payment_source"))?;
            usable["category"] = found["category"].clone();
            Ok(usable)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{offer::tests::fact, streams::Origin};

    const BUYER: &str = "acc_1";
    const VERSION: &str = consent::PUBLISHED;

    fn hash(of: char) -> String {
        of.to_string().repeat(64)
    }

    fn card(id: &str) -> Value {
        json!({ "useBalance": false, "instrumentId": id, "category": "card" })
    }

    fn snapshot(state: &str, generation: i64, source: Value) -> Value {
        json!({
            "state": state,
            "generation": generation,
            "source": source,
            "consentVersion": VERSION,
            "latestHeldOrderId": null,
        })
    }

    fn body(kind: &str) -> Value {
        json!({
            "type": kind,
            "operationId": "an operation",
            "expectedVersion": 1,
            "attemptId": "a_name_of_22_characters",
        })
    }

    #[test]
    fn a_request_is_read_whole_or_not_at_all() {
        assert_eq!(Asked::read(&body("revoke")).unwrap().step, Step::Revoke);
        let source = json!({ "useBalance": true, "instrumentId": null });
        for kind in ["preview", "resume"] {
            let mut body = body(kind);
            assert_eq!(Asked::read(&body), None);
            body["source"] = source.clone();
            let asked = Asked::read(&body).unwrap();
            assert_eq!(asked.request["source"], source);
            for wrong in [
                Value::Null,
                json!({ "useBalance": true }),
                json!({ "useBalance": 1, "instrumentId": null }),
                json!({ "useBalance": true, "instrumentId": "" }),
                json!({ "useBalance": true, "instrumentId": null, "category": null }),
            ] {
                body["source"] = wrong;
                assert_eq!(Asked::read(&body), None);
            }
        }
        for (name, value) in [
            ("operationId", json!("")),
            ("operationId", json!("a".repeat(129))),
            ("expectedVersion", json!(-1)),
            ("attemptId", json!("short")),
            ("consent", json!(true)),
            ("source", source),
            ("type", json!("held")),
        ] {
            let mut body = body("revoke");
            body[name] = value;
            assert_eq!(Asked::read(&body), None, "{name}");
        }
        // As many as 128 characters, however long each is.
        let mut long = body("revoke");
        long["operationId"] = "\u{1f409}".repeat(128).into();
        assert!(Asked::read(&long).is_some());
    }

    #[test]
    fn a_consent_is_told_as_it_was_sent() {
        let mut body = body("authorize");
        body["previewId"] = hash('b').into();
        for (consent, is_agreed) in [(None, false), (Some(false), false), (Some(true), true)] {
            if let Some(consent) = consent {
                body["consent"] = consent.into();
            }
            let asked = Asked::read(&body).unwrap();
            let preview = hash('b');
            assert_eq!(asked.step, Step::Authorize { preview, is_agreed });
            assert_eq!(asked.request.get("consent"), body.get("consent"));
        }
        body["consent"] = Value::Null;
        assert_eq!(Asked::read(&body), None);
    }

    fn history(told: &[(&str, Value)]) -> History {
        let origin = |_| Origin {
            account: BUYER.into(),
            user: "usr_1".into(),
            metadata: json!({}),
        };
        let facts = told.iter().zip(1..);
        History {
            facts: facts
                .map(|((kind, payload), version)| fact(kind, version, payload.clone()))
                .collect(),
            origins: told.iter().map(origin).collect(),
        }
    }

    /// What a buyer was shown, and what they allowed then.
    fn allowed() -> Vec<(&'static str, Value)> {
        let snapshot = snapshot("active", 1, card("pm_1"));
        let shown = json!({
            "buyerAccountId": BUYER,
            "operation": { "id": "op_1", "requestHash": hash('a') },
            "snapshot": Standing::new().snapshot,
            "preview": {
                "previewId": hash('b'),
                "source": card("pm_1"),
                "consentVersion": VERSION,
                "authorityVersion": 2,
            },
        });
        let record = json!({
            "buyerAccountId": BUYER,
            "operation": { "id": "op_2", "requestHash": hash('c') },
            "snapshot": snapshot,
        });
        let standing = standing(BUYER, &snapshot, 3);
        vec![
            (PREVIEWED, shown),
            (AUTHORIZED, record),
            (CHANGED, standing),
        ]
    }

    #[test]
    fn a_history_is_read_with_what_was_told_of_each_step() {
        let told = allowed();
        let shown = Standing::read(BUYER, &history(&told[..1])).unwrap();
        assert_eq!((shown.version, shown.state()), (1, "none"));
        assert_eq!(shown.preview.as_ref().unwrap()["authorityVersion"], 2);
        let held = Standing::read(BUYER, &history(&told)).unwrap();
        assert_eq!((held.version, held.state()), (3, "active"));
        assert_eq!(held.preview, None);
        let (_, first) = &held.operations["op_1"];
        assert_eq!(
            (&first["version"], &first["state"]),
            (&json!(1), &json!("none"))
        );
        assert_eq!(first["preview"].get("authorityVersion"), None);
        let (hashed, second) = &held.operations["op_2"];
        assert_eq!((hashed, &second["version"]), (&hash('c'), &json!(3)));
        assert_eq!(second["preview"], Value::Null);
        for (_, told) in held.operations.values() {
            assert_eq!(stored(told).as_ref(), Some(told));
        }
        assert_eq!(Standing::read(BUYER, &history(&[])), Some(Standing::new()));
    }

    #[test]
    fn a_history_no_command_writes_is_not_read() {
        type Change = fn(&mut Vec<(&'static str, Value)>);
        let changes: [Change; 9] = [
            // An event is stored with what others are told of it.
            |told| drop(told.pop()),
            |told| drop(told.remove(1)),
            |told| told[2].1["available"] = false.into(),
            |told| told[1].1["operation"]["id"] = "op_1".into(),
            |told| told[1].1["buyerAccountId"] = "acc_2".into(),
            |told| told[1].0 = PREVIEWED,
            |told| told[0].0 = AUTHORIZED,
            |told| told[1].0 = "marketplace.offer-payment-authorization.kept",
            |told| told[1].1["more"] = 1.into(),
        ];
        for (n, change) in changes.into_iter().enumerate() {
            let mut told = allowed();
            change(&mut told);
            assert_eq!(Standing::read(BUYER, &history(&told)), None, "{n}");
        }
        let mut other = history(&allowed());
        other.origins[2].account = "acc_2".into();
        assert_eq!(Standing::read(BUYER, &other), None);
    }

    #[test]
    fn it_goes_where_a_step_leads_or_nowhere() {
        let at = |state: &str| Standing {
            snapshot: snapshot(state, 4, card("pm_1")),
            ..Standing::new()
        };
        let allow = || Step::Authorize {
            preview: hash('b'),
            is_agreed: true,
        };
        let resume = || Step::Resume(Value::Null);
        let after = |state: &str, step: Step, instrument: &str| {
            at(state).after(&step, card(instrument), VERSION)
        };
        for (state, may) in [
            ("none", [true, false, false]),
            ("active", [true, false, true]),
            ("payment-method-unavailable", [false, true, true]),
            ("held", [false, true, true]),
            ("revoked", [true, false, false]),
        ] {
            for (step, may) in [allow(), resume(), Step::Revoke].into_iter().zip(may) {
                let next = after(state, step, "pm_2");
                assert_eq!(next.is_some(), may, "{state}");
            }
        }
        let (kind, next) = after("active", allow(), "pm_2").unwrap();
        assert_eq!(
            (kind, next),
            (AUTHORIZED, snapshot("active", 5, card("pm_2")))
        );
        // What pays already is not allowed anew.
        assert_eq!(after("active", allow(), "pm_1"), None);
        assert!(after("revoked", allow(), "pm_1").is_some());
        let (kind, next) = after("held", resume(), "pm_1").unwrap();
        assert_eq!((kind, next), (RESUMED, snapshot("active", 5, card("pm_1"))));
        let (kind, next) = after("held", Step::Revoke, "pm_1").unwrap();
        assert_eq!(
            (kind, next),
            (REVOKED, snapshot("revoked", 4, card("pm_1")))
        );
    }

    #[test]
    fn a_result_in_another_form_is_none() {
        let right = result(BUYER, 3, &snapshot("active", 1, card("pm_1")), None);
        assert_eq!(stored(&right).as_ref(), Some(&right));
        for (name, wrong) in [
            ("authorizationId", json!("acc_1")),
            ("authorizationId", json!(stream(""))),
            ("authorizationId", json!(stream(&"a".repeat(200)))),
            ("version", json!(-1)),
            ("state", json!("open")),
            (
                "source",
                json!({ "useBalance": false, "instrumentId": null, "category": null }),
            ),
            ("consentVersion", json!("v1")),
            ("preview", json!({ "previewId": hash('b') })),
            ("more", json!(1)),
        ] {
            let mut told = right.clone();
            told[name] = wrong;
            assert_eq!(stored(&told), None, "{name}");
        }
    }
}

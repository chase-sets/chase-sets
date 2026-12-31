//! `PUT /preferences`: how a user wants pages shown from now on, under a key of theirs. `preferences/api/route.ts`,
//! `preferences/api/runtime.ts` and `preferences/domain/write-attempt.ts`.
//!
//! What they said and the receipt of the attempt are stored together. The same request again is told what came of
//! it from the receipt, once that is proved by the history.

use crate::{
    attempts::digest_of,
    preferences::{self, COOKIE},
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce, origin};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, StoreError, Stored, append_all,
    read_stream, room,
};
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value, json};

const KEYED: &str = "idempotency-key";
const TRIED: &str = "identity.user-preferences.write-attempt-recorded";
/// Under what an event names the attempt it came of.
const BY: &str = "preferenceWriteKeyHash";
pub const INVALID: &str = "User preferences are invalid.";
pub const OVERTAKEN: &str =
    "User preferences changed. Review the current preferences before saving again.";

/// In the order a receipt names them.
pub const FIELDS: [&str; 5] = [
    "colorMode",
    "density",
    "locale",
    "reducedMotion",
    "timeZone",
];

/// Languages and time zones that are written in the one form there is of them. The TypeScript writes any other in
/// the form its Node knows, so a request with one is left to it.
pub const LANGUAGES: [&str; 34] = [
    "da", "de", "de-AT", "de-CH", "de-DE", "en", "en-AU", "en-CA", "en-GB", "en-IE", "en-NZ",
    "en-US", "es", "es-ES", "es-MX", "es-US", "fi", "fr", "fr-CA", "fr-FR", "it", "it-IT", "ja",
    "ja-JP", "ko", "ko-KR", "nl", "nl-NL", "pl", "pl-PL", "pt", "pt-BR", "pt-PT", "sv",
];
pub const ZONES: [&str; 43] = [
    "America/Anchorage",
    "America/Boise",
    "America/Chicago",
    "America/Denver",
    "America/Detroit",
    "America/Edmonton",
    "America/Halifax",
    "America/Los_Angeles",
    "America/Mexico_City",
    "America/New_York",
    "America/Phoenix",
    "America/Puerto_Rico",
    "America/Sao_Paulo",
    "America/Toronto",
    "America/Vancouver",
    "America/Winnipeg",
    "Asia/Hong_Kong",
    "Asia/Manila",
    "Asia/Seoul",
    "Asia/Shanghai",
    "Asia/Singapore",
    "Asia/Taipei",
    "Asia/Tokyo",
    "Australia/Brisbane",
    "Australia/Melbourne",
    "Australia/Perth",
    "Australia/Sydney",
    "Europe/Amsterdam",
    "Europe/Athens",
    "Europe/Berlin",
    "Europe/Brussels",
    "Europe/Dublin",
    "Europe/Lisbon",
    "Europe/London",
    "Europe/Madrid",
    "Europe/Paris",
    "Europe/Prague",
    "Europe/Rome",
    "Europe/Stockholm",
    "Europe/Vienna",
    "Europe/Warsaw",
    "Pacific/Auckland",
    "UTC",
];

/// What a request asks for.
#[derive(Debug, Eq, PartialEq)]
enum Asked {
    /// These, in the order of `FIELDS`.
    Changes(Value),
    /// A language or a time zone this host does not write.
    Elsewhere,
    Nothing,
}

/// `canonicalPreferenceChanges`
fn asked(body: Option<&Value>) -> Asked {
    let Some(given) = body.and_then(Value::as_object).filter(|it| !it.is_empty()) else {
        return Asked::Nothing;
    };
    let mut changes = Map::new();
    let mut is_known = true;
    for name in FIELDS {
        let Some(value) = given.get(name) else {
            continue;
        };
        let Some(text) = value.as_str().filter(|text| js::length(text) <= 128) else {
            return Asked::Nothing;
        };
        match (name, preferences::choices(name)) {
            (_, Some(choices)) if !choices.contains(&text) => return Asked::Nothing,
            ("locale", _) => is_known &= LANGUAGES.contains(&text),
            ("timeZone", _) => is_known &= ZONES.contains(&text),
            _ => {}
        }
        changes.insert(name.into(), text.into());
    }
    match changes.len() == given.len() {
        false => Asked::Nothing,
        true if is_known => Asked::Changes(changes.into()),
        true => Asked::Elsewhere,
    }
}

/// What a request with this key asks for, as its receipt says: `preferenceWriteIdentity`.
struct Write<'a> {
    user: &'a str,
    /// The digest of the key, which is stored nowhere itself.
    key: String,
    changes: Value,
}

/// How a user wanted pages shown, from the beginning on.
struct History {
    events: Vec<Stored>,
    /// One more than there are events.
    states: Vec<Value>,
}

impl History {
    async fn read(session: &mut Session, user: &str) -> Result<Self, Failed> {
        let events = read_stream(session, &stream(user), usize::MAX).await?;
        let states = preferences::states(user, &events)?;
        Ok(Self { events, states })
    }

    fn last(&self) -> &Value {
        &self.states[self.events.len()]
    }

    fn version(&self) -> i64 {
        self.events.len() as i64
    }

    /// Of how many events an attempt says that they are its own.
    fn made_by(&self, key: &str) -> usize {
        let made = self.events.iter().filter(|event| is_by(event, key));
        made.count()
    }
}

fn is_by(event: &Stored, key: &str) -> bool {
    event.metadata[BY] == key
}

fn stream(user: &str) -> String {
    format!("identity.user-preferences-{user}")
}

/// What these changes make of what there is.
fn after(before: &Value, changes: &Value) -> Value {
    let mut state = before.clone();
    for (name, value) in changes.as_object().into_iter().flatten() {
        state[name] = value.clone();
    }
    state
}

/// Of a request, for its receipt.
fn fingerprint(changes: &Value) -> String {
    let told = json!({
        "schemaVersion": 1,
        "action": "set-user-preferences",
        "changes": changes,
    });
    format!("sha256:{}", digest_of(js::stringify(&told).as_bytes()))
}

fn unproved() -> Failed {
    Failed("what came of a change of preferences cannot be proved".into())
}

impl Write<'_> {
    fn receipts(&self) -> String {
        let (user, key) = (self.user, &self.key);
        format!("identity.user-preferences-write-attempt-{user}-{key}")
    }

    fn receipt(&self, changes: &Value, is_new: bool, version: i64, state: &Value) -> Value {
        json!({
            "schemaVersion": 1,
            "userId": self.user,
            "keyHash": self.key,
            "requestFingerprint": fingerprint(changes),
            "changes": changes,
            "outcome": outcome(is_new),
            "preferenceVersion": version,
            "preferences": state,
        })
    }

    /// `resolveReplay`: the receipt of an attempt that was made before, once the history says the same.
    fn proved(&self, history: &History, stored: &[Stored]) -> Result<Option<Value>, Failed> {
        let made = history.made_by(&self.key);
        match stored {
            [] if made == 0 => Ok(None),
            [one] if one.kind == TRIED => {
                let receipt = self.read(history, &one.payload, made);
                receipt.map(Some).ok_or_else(unproved)
            }
            _ => Err(unproved()),
        }
    }

    fn read(&self, history: &History, payload: &Value, made: usize) -> Option<Value> {
        let is_new = payload["outcome"] == outcome(true);
        let version = payload["preferenceVersion"].as_i64()?;
        let at = usize::try_from(version).ok()?;
        let state = history.states.get(at)?;
        let given = payload["changes"].as_object()?;
        let known = FIELDS.into_iter().filter_map(|name| {
            let value = given.get(name)?;
            preferences::is_one(name, value.as_str()?).then(|| (name.to_owned(), value.clone()))
        });
        let changes: Value = known.collect::<Map<_, _>>().into();
        let before = history.states.get(at.checked_sub(usize::from(is_new))?)?;
        let last = at.checked_sub(1).map(|last| &history.events[last]);
        let is_proved = !given.is_empty()
            && made == usize::from(is_new)
            && last.is_some_and(|last| is_by(last, &self.key)) == is_new
            && after(before, &changes) == *state
            && (before != state) == is_new;
        let receipt = self.receipt(&changes, is_new, version, state);
        (is_proved && receipt == *payload).then_some(receipt)
    }

    fn told(&self, history: &History, receipt: Value, is_replayed: bool) -> Answer {
        Answer::ok(json!({
            "id": self.user,
            "version": history.version(),
            "status": receipt["outcome"],
            "receipt": receipt,
            "replayed": is_replayed,
            "preferences": history.last(),
        }))
    }

    /// `writeUserPreferences`
    async fn make(&self, db: &Pool, context: &Context) -> Result<Answer, Failed> {
        let mut session = db.session().await?;
        for _ in 0..2 {
            let mut stored = read_stream(&mut session, &self.receipts(), 1).await?;
            let history = History::read(&mut session, self.user).await?;
            if stored.is_empty() && history.made_by(&self.key) > 0 {
                // Made between the two.
                stored = read_stream(&mut session, &self.receipts(), 1).await?;
            }
            if let Some(receipt) = self.proved(&history, &stored)? {
                let is_same = receipt["requestFingerprint"] == fingerprint(&self.changes);
                return Ok(if is_same {
                    self.told(&history, receipt, true)
                } else {
                    overtaken(&history)
                });
            }
            let state = after(history.last(), &self.changes);
            let is_new = state != *history.last();
            let version = history.version() + i64::from(is_new);
            let receipt = self.receipt(&self.changes, is_new, version, &state);
            let said = is_new.then(|| NewEvent {
                kind: preferences::UPDATED,
                payload: state,
                metadata: json!({ BY: self.key }),
            });
            let tried = NewEvent {
                kind: TRIED,
                payload: receipt.clone(),
                metadata: Value::Null,
            };
            let writes = [
                Append {
                    stream: &stream(self.user),
                    expected: Expected::Version(history.version()),
                    context,
                    events: said.as_slice(),
                },
                Append {
                    stream: &self.receipts(),
                    expected: Expected::Version(0),
                    context,
                    events: &[tried],
                },
            ];
            match append_all(&mut session, &writes).await {
                Ok(_) => {
                    let history = History::read(&mut session, self.user).await?;
                    return Ok(self.told(&history, receipt, false));
                }
                Err(StoreError::Conflict) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(overtaken(&History::read(&mut session, self.user).await?))
    }
}

fn outcome(is_new: bool) -> &'static str {
    if is_new { "updated" } else { "unchanged" }
}

/// Something else was said meanwhile, or with the same key.
fn overtaken(history: &History) -> Answer {
    let code = "preference_write_conflict";
    let mut answer = Answer::error(StatusCode::CONFLICT, code, OVERTAKEN);
    answer.body["preferences"] = history.last().clone();
    answer
}

/// `validatePreferenceKey`
fn is_key(key: &str) -> bool {
    (1..=128).contains(&key.len()) && key.bytes().all(|byte| byte.is_ascii_graphic())
}

/// `PUT /preferences`
pub async fn change(
    db: &Pool,
    call: Call,
    context: &Context,
    trusts_forwarded: bool,
) -> Result<Answer, Failed> {
    // One that is left to the TypeScript goes there whole.
    room::changes_only_databases();
    let invalid = || Answer::error(StatusCode::BAD_REQUEST, "validation_failed", INVALID);
    let Some(key) = call.header(KEYED).filter(|key| is_key(key)) else {
        return Ok(invalid());
    };
    let origin = origin::of(|name| call.header(name), trusts_forwarded);
    // What no host is called is not reached in plaintext either.
    let is_safe = origin.is_none_or(|origin| origin.starts_with("https://"));
    let user = call.signed_in()?.user_id.clone();
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let changes = match asked(body.as_ref()) {
        Asked::Changes(changes) => changes,
        Asked::Elsewhere => return Ok(Answer::relayed()),
        Asked::Nothing => return Ok(invalid()),
    };
    let write = Write {
        user: &user,
        key: digest_of(key.as_bytes()),
        changes,
    };
    let mut answer = write.make(db, context).await?;
    if answer.status == StatusCode::OK {
        let mode = answer.body["preferences"]["colorMode"].as_str();
        let cookie = cookie(mode.unwrap_or_default(), is_safe);
        let cookie = HeaderValue::try_from(cookie).map_err(|_| unproved())?;
        answer.headers.push((header::SET_COOKIE, cookie));
    }
    Ok(answer)
}

/// `serializeUserPreferencesColorModeCookie`: for 400 days.
fn cookie(mode: &str, is_safe: bool) -> String {
    let safe = if is_safe { "; Secure" } else { "" };
    format!("{COOKIE}={mode}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000{safe}")
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: &str = "usr_1";

    fn told(body: &Value) -> Asked {
        asked(Some(body))
    }

    #[test]
    fn a_request_names_some_of_five_things_and_nothing_else() {
        let whole = json!({
            "timeZone": "America/Chicago",
            "reducedMotion": "never",
            "locale": "en-US",
            "density": "compact",
            "colorMode": "dark",
        });
        let Asked::Changes(changes) = told(&whole) else {
            panic!("a whole request");
        };
        assert_eq!(
            changes.to_string(),
            r#"{"colorMode":"dark","density":"compact","locale":"en-US","reducedMotion":"never","timeZone":"America/Chicago"}"#
        );
        for (name, value) in [
            ("colorMode", json!("Dark")),
            ("density", json!("")),
            ("reducedMotion", json!(true)),
            ("locale", Value::Null),
            ("timeZone", json!("x".repeat(129))),
            ("userId", json!("usr_1")),
        ] {
            // One this host does not write as well changes nothing about that.
            let body = json!({ "locale": "tlh", name: value });
            assert_eq!(told(&body), Asked::Nothing, "{name}");
        }
        for body in [json!({}), json!([]), json!("dark"), Value::Null] {
            assert_eq!(told(&body), Asked::Nothing);
        }
        assert_eq!(asked(None), Asked::Nothing);
    }

    #[test]
    fn what_has_more_than_one_form_is_left_to_the_typescript() {
        for body in [
            json!({ "locale": "EN" }),
            json!({ "locale": " en" }),
            json!({ "locale": "iw" }),
            json!({ "locale": "" }),
            json!({ "colorMode": "dark", "timeZone": "Asia/Kolkata" }),
            json!({ "timeZone": "utc" }),
        ] {
            assert_eq!(told(&body), Asked::Elsewhere, "{body}");
        }
        assert!(LANGUAGES.is_sorted() && ZONES.is_sorted());
        assert!(LANGUAGES.contains(&"en") && ZONES.contains(&"UTC"));
    }

    fn write(changes: Value) -> Write<'static> {
        Write {
            user: USER,
            key: "a1".repeat(32),
            changes,
        }
    }

    fn stored(kind: &str, payload: Value, by: Option<&str>) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: by.map_or(json!({}), |by| json!({ BY: by })),
            performed_by_user_id: USER.into(),
            for_account_id: "acc_1".into(),
        }
    }

    fn history(events: Vec<Stored>) -> History {
        let states = preferences::states(USER, &events).unwrap();
        History { events, states }
    }

    /// The history after somebody chose the dark, and the receipt of that.
    fn dark() -> (Write<'static>, History, Stored) {
        let changes = json!({ "colorMode": "dark" });
        let write = write(changes.clone());
        let state = after(&preferences::usual(USER), &changes);
        let made = stored(preferences::UPDATED, state.clone(), Some(&write.key));
        let receipt = write.receipt(&changes, true, 1, &state);
        (write, history(vec![made]), stored(TRIED, receipt, None))
    }

    /// The digests are what `preferenceWriteIdentity` makes of the same.
    #[test]
    fn a_request_is_known_by_what_it_asks_for() {
        assert_eq!(
            fingerprint(&json!({ "colorMode": "dark" })),
            "sha256:f0b4b435283e8e0105fb4b4f74f18cf51968baaf1404fc2a4e3610f024282f6c"
        );
        let key = "a1".repeat(32);
        assert_eq!(
            write(json!({})).receipts(),
            format!("identity.user-preferences-write-attempt-usr_1-{key}")
        );
    }

    #[test]
    fn a_receipt_is_told_once_the_history_says_the_same() {
        let (write, history, receipt) = dark();
        let proved = write.proved(&history, std::slice::from_ref(&receipt));
        assert_eq!(proved, Ok(Some(receipt.payload.clone())));
        assert_eq!(
            receipt.payload.to_string(),
            format!(
                r#"{{"schemaVersion":1,"userId":"usr_1","keyHash":"{}","requestFingerprint":"{}","changes":{{"colorMode":"dark"}},"outcome":"updated","preferenceVersion":1,"preferences":{{"userId":"usr_1","colorMode":"dark","density":"comfortable","reducedMotion":"user","locale":"en","timeZone":"UTC"}}}}"#,
                write.key,
                fingerprint(&write.changes)
            )
        );
        // An event of an attempt without its receipt.
        assert!(write.proved(&history, &[]).is_err());
        for (name, value) in [
            ("schemaVersion", json!(2)),
            ("userId", json!("usr_2")),
            ("keyHash", json!("b2".repeat(32))),
            ("requestFingerprint", json!(fingerprint(&json!({})))),
            ("changes", json!({ "colorMode": "light" })),
            ("changes", json!({ "colorMode": "dark", "more": "x" })),
            ("outcome", json!("unchanged")),
            ("preferenceVersion", json!(0)),
            ("preferenceVersion", json!(2)),
            ("preferences", preferences::usual(USER)),
            ("more", Value::Null),
        ] {
            let mut other = receipt.clone();
            other.payload[name] = value;
            assert!(write.proved(&history, &[other]).is_err(), "{name}");
        }
        let other = stored(preferences::UPDATED, receipt.payload.clone(), None);
        assert!(write.proved(&history, &[other]).is_err());
        let mut twice = history;
        twice.events.push(twice.events[0].clone());
        twice.states.push(twice.states[1].clone());
        assert!(write.proved(&twice, &[receipt]).is_err());
    }

    #[test]
    fn what_was_so_already_has_a_receipt_and_no_event() {
        let write = write(json!({ "locale": "en" }));
        let nothing = history(Vec::new());
        assert_eq!(write.proved(&nothing, &[]), Ok(None));
        let usual = preferences::usual(USER);
        assert_eq!(after(&usual, &write.changes), usual);
        let receipt = write.receipt(&write.changes, false, 0, &usual);
        let receipt = stored(TRIED, receipt, None);
        let proved = write.proved(&nothing, std::slice::from_ref(&receipt));
        assert_eq!(proved, Ok(Some(receipt.payload.clone())));
        let (_, later, _) = dark();
        assert!(write.proved(&later, &[receipt]).is_err());
    }

    #[test]
    fn a_key_is_printed_without_a_space() {
        for key in ["!", "~", &"k".repeat(128)] {
            assert!(is_key(key));
        }
        for key in ["", "a b", "\u{e9}", "a, a", &"k".repeat(129)] {
            assert!(!is_key(key));
        }
    }

    #[test]
    fn a_page_is_dark_before_it_is_asked_for() {
        let told = "chase_sets_color_mode=dark; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000";
        assert_eq!(cookie("dark", false), told);
        assert_eq!(cookie("dark", true), format!("{told}; Secure"));
    }
}

//! One signup as its events tell it, whose address it is, and how a change is made of it:
//! `evolveWaitlistSignup` of `waitlist/domain/domain.ts` and `waitlist/domain/signup-address.ts`, behind the
//! command handler of `waitlist/api/runtime.ts`.

use crate::{NAME, referral::Link};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{Answer, Caller, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Session, StoreError, Stored, append, now, read_stream,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// More events than one signup will ever have.
const MOST: usize = 100_000;

pub const PROVIDED: &str = "public-presence.waitlist-signup.cohort-quality-provided";
pub const ADMITTED: &str = "public-presence.waitlist-signup.admitted";
pub const RESERVED: &str = "public-presence.waitlist-address.reserved";

pub const BEHIND: &str = "Expected stream version does not match current version.";

/// Why a change was not made.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(&'static str),
    /// Somebody else changed the signup since it was read.
    Behind,
    Failed(Failed),
}

impl Stop {
    /// What the caller is told, with a refusal in the words of its route.
    pub fn told(self, refused: impl FnOnce(&str) -> Answer) -> Result<Answer, Failed> {
        match self {
            Self::Refused(message) => Ok(refused(message)),
            Self::Behind => Ok(Answer::error(StatusCode::CONFLICT, "conflict", BEHIND)),
            Self::Failed(failed) => Err(failed),
        }
    }
}

impl<E: Into<Failed>> From<E> for Stop {
    fn from(error: E) -> Self {
        Self::Failed(error.into())
    }
}

/// What a seller has, as they say themselves: `WaitlistCohortQuality`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sells {
    pub games: Vec<String>,
    pub has_shop: bool,
    pub shop: Option<String>,
    pub size: Option<String>,
}

impl Sells {
    pub fn told(&self) -> Value {
        json!({
            "games": self.games,
            "hasStoreLink": self.has_shop,
            "storeUrl": self.shop,
            "inventorySize": self.size,
        })
    }

    fn stored(value: &Value) -> Option<Self> {
        let games = value["games"].as_array()?.iter();
        let games = games.map(|game| game.as_str().map(str::to_owned));
        Some(Self {
            games: games.collect::<Option<_>>()?,
            has_shop: value["hasStoreLink"].as_bool()?,
            shop: maybe(&value["storeUrl"])?,
            size: maybe(&value["inventorySize"])?,
        })
    }
}

/// A text or none. None of either is a value that is no text.
fn maybe(value: &Value) -> Option<Option<String>> {
    match value {
        Value::Null => Some(None),
        Value::String(text) => Some(Some(text.clone())),
        _ => None,
    }
}

/// What the changes made here read of a signup.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Signup {
    /// None until somebody signed up.
    pub id: Option<String>,
    pub email: String,
    pub role: String,
    pub sells: Sells,
    /// What joining said besides, which only turning the news off tells again: the interests, when the
    /// mail and the news were agreed to, and where somebody came from.
    pub interests: Value,
    pub agreed: Value,
    pub wants_news: Value,
    pub source: Value,
    /// The wave that let them in, and the invitation it sent.
    pub admission: Option<(i64, String)>,
    /// The code by which they bring others, and the links that were made with it.
    pub code: Option<String>,
    pub links: Vec<Link>,
}

/// Of a stored event nothing here writes. No value is in it.
pub fn unknown() -> Failed {
    Failed("a stored event is not one of a waitlist signup".into())
}

impl Signup {
    pub fn of<'a>(events: impl IntoIterator<Item = (&'a str, &'a Value)>) -> Result<Self, Failed> {
        let mut signup = Self::default();
        for (kind, event) in events {
            signup.take(kind, event).ok_or_else(unknown)?;
        }
        Ok(signup)
    }

    fn take(&mut self, kind: &str, event: &Value) -> Option<()> {
        let text = |name: &str| event[name].as_str().map(str::to_owned);
        match kind.strip_prefix("public-presence.")? {
            "waitlist-signup.recorded" => {
                *self = Self {
                    id: Some(text("signupId")?),
                    ..Self::default()
                };
                self.say(event)?;
            }
            "waitlist-signup.updated" => self.say(event)?,
            "waitlist-signup.cohort-quality-provided" => {
                self.sells = Sells::stored(&event["cohortQuality"])?;
            }
            "waitlist-signup.admitted" => {
                self.admission = Some((event["waveNumber"].as_i64()?, text("invitationId")?));
            }
            "waitlist-referral-code.issued" => self.code = Some(text("publicReferralCode")?),
            "waitlist-referral-link.provisioned" => self.links.push(Link::stored(event)?),
            _ => return None,
        }
        Some(())
    }

    /// Takes who signed up, and what they sell if they say so.
    fn say(&mut self, event: &Value) -> Option<()> {
        self.email = event["email"].as_str()?.to_owned();
        self.role = event["role"].as_str()?.to_owned();
        self.interests = event["interests"].clone();
        self.agreed = event["emailConsentAcceptedAt"].clone();
        self.wants_news = event["marketingConsentAcceptedAt"].clone();
        self.source = event["source"].clone();
        if !event["cohortQuality"].is_null() {
            self.sells = Sells::stored(&event["cohortQuality"])?;
        }
        Some(())
    }
}

/// Who changes a signup, when, and where it is told what was stored.
pub struct Maker {
    context: Context,
    commits: Commits,
    pub at: String,
}

impl Maker {
    /// Somebody who is signed in, or a visitor: `publicEventStoreContext`. Neither names the trace, as in the
    /// TypeScript.
    pub fn new(caller: Option<&Caller>, commits: Commits) -> Self {
        let who = |of: fn(&Caller) -> &String, visitor: &str| {
            caller.map_or_else(|| visitor.to_owned(), |caller| of(caller).clone())
        };
        let context = Context {
            tenant_id: who(|caller| &caller.tenant_id, "tnt_public_presence"),
            performed_by_user_id: who(|caller| &caller.user_id, "usr_public_presence"),
            for_account_id: who(|caller| &caller.account_id, "acc_public_presence"),
            trace: None,
        };
        Self {
            context,
            commits,
            at: now(),
        }
    }

    pub fn user(&self) -> &str {
        &self.context.performed_by_user_id
    }

    pub fn context(&self) -> &Context {
        &self.context
    }

    pub fn record(&self, stored: &[Stored]) {
        self.commits.record(NAME, stored);
    }
}

/// A signup as it was read, which a change is stored behind.
pub struct Known {
    pub signup: Signup,
    pub stream: String,
    pub version: i64,
}

pub async fn read(session: &mut Session, id: &str) -> Result<Known, Failed> {
    let stream = format!("public-presence.waitlist-signup-{id}");
    let history = read_stream(session, &stream, MOST).await?;
    let events = history.iter().map(|event| (&*event.kind, &event.payload));
    Ok(Known {
        signup: Signup::of(events)?,
        stream,
        version: history.len() as i64,
    })
}

impl Known {
    /// Stores what a change made of the signup, if anything, and tells the version it then has.
    pub async fn store(
        &self,
        session: &mut Session,
        maker: &Maker,
        event: Option<NewEvent>,
    ) -> Result<i64, Stop> {
        let Some(event) = event else {
            return Ok(self.version);
        };
        let appending = Append {
            stream: &self.stream,
            expected: Expected::Version(self.version),
            context: &maker.context,
            events: &[event],
        };
        let stored = append(session, appending).await;
        let stored = stored.map_err(|error| match error {
            StoreError::Conflict => Stop::Behind,
            error => error.into(),
        })?;
        maker.record(&stored);
        Ok(stored.last().map_or(self.version, |event| event.version))
    }
}

/// Which signup an address has, and the digest of the key that the browser which signed up was given:
/// `WaitlistAddressReservation`.
#[derive(Debug, PartialEq)]
pub struct Reserved {
    pub signup: String,
    key: String,
}

impl Reserved {
    pub fn of(kind: &str, event: &Value) -> Option<Self> {
        let text = |name: &str| event[name].as_str().map(str::to_owned);
        (kind == RESERVED).then_some(())?;
        Some(Self {
            signup: text("signupId")?,
            key: text("answersKeyDigest")?,
        })
    }

    /// `holdsAnswersKey`. It compares digests, so how long it takes says nothing of the key.
    pub fn is_held(&self, signup: &str, key: &str) -> bool {
        self.signup == signup && self.key == digest(key)
    }
}

/// None for an address nobody signed up with since these are kept.
pub async fn reserved(session: &mut Session, email: &str) -> Result<Option<Reserved>, Failed> {
    let history = read_stream(session, &stream_of(email), MOST).await?;
    let first = history.first();
    let first = first.map(|event| Reserved::of(&event.kind, &event.payload).ok_or_else(unknown));
    first.transpose()
}

/// `waitlistAddressStreamId`
pub fn stream_of(email: &str) -> String {
    let email = js::trim(email).to_lowercase();
    format!("public-presence.waitlist-address-{}", digest(&email))
}

/// `sha256Hex`
pub fn digest(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Bytes as `base64url` writes them.
pub fn written(bytes: impl AsRef<[u8]>) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(bytes)
}

pub fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn sells() -> Value {
        json!({
            "games": ["pokemon"],
            "hasStoreLink": true,
            "storeUrl": "https://shop.example.test",
            "inventorySize": "under_100",
        })
    }

    pub fn recorded(role: &str) -> Value {
        json!({
            "signupId": "wls_1",
            "email": "one@example.test",
            "role": role,
            "cohortQuality": sells(),
        })
    }

    /// A signup after some events, each named by the last parts of its kind.
    fn after(events: &[(&str, Value)]) -> Result<Signup, Failed> {
        let named = |(kind, event): &(&str, Value)| {
            let kind = format!("public-presence.waitlist-{kind}");
            (kind, event.clone())
        };
        let events: Vec<(String, Value)> = events.iter().map(named).collect();
        Signup::of(events.iter().map(|(kind, event)| (&**kind, event)))
    }

    #[test]
    fn a_signup_is_what_its_events_say() {
        let first = || ("signup.recorded", recorded("sell"));
        let signup = after(&[first()]).unwrap();
        let wanted = Signup {
            id: Some("wls_1".into()),
            email: "one@example.test".into(),
            role: "sell".into(),
            sells: Sells::stored(&sells()).unwrap(),
            ..Signup::default()
        };
        assert_eq!(signup, wanted);
        assert_eq!(signup.sells.told(), sells());
        assert_eq!(after(&[]), Ok(Signup::default()));

        let admitted = json!({ "waveNumber": 2, "invitationId": "wvi_2_1" });
        let changed = json!({ "email": "two@example.test", "role": "both" });
        let link = json!({
            "provisioningId": "wlp_1",
            "tupleSha256": "a",
            "referralLinkSha256": "b",
            "issuedAt": "",
        });
        let signup = after(&[
            first(),
            (
                "referral-code.issued",
                json!({ "publicReferralCode": "wlr_1" }),
            ),
            ("referral-link.provisioned", link.clone()),
            ("signup.admitted", admitted),
            ("signup.updated", changed),
        ])
        .unwrap();
        let wanted = Signup {
            email: "two@example.test".into(),
            role: "both".into(),
            admission: Some((2, "wvi_2_1".into())),
            code: Some("wlr_1".into()),
            links: vec![Link::stored(&link).unwrap()],
            ..wanted
        };
        assert_eq!(signup, wanted);

        let nothing = json!({ "games": [], "hasStoreLink": false });
        let provided = json!({ "cohortQuality": nothing });
        let signup = after(&[first(), ("signup.cohort-quality-provided", provided)]);
        assert_eq!(signup.unwrap().sells, Sells::default());
        // An early signup says nothing of what it sells.
        let early = json!({ "signupId": "wls_1", "email": "a@b.test", "role": "buy" });
        let signup = after(&[first(), ("signup.recorded", early)]).unwrap();
        assert_eq!(signup.sells, Sells::default());
    }

    #[test]
    fn a_history_nobody_writes_is_no_signup() {
        for (kind, event) in [
            ("signup.parked", json!({})),
            ("signup.recorded", json!({})),
            ("signup.updated", json!({ "email": 1, "role": "buy" })),
            ("signup.cohort-quality-provided", json!({})),
            ("signup.admitted", json!({ "waveNumber": "1" })),
            ("referral-code.issued", json!({})),
            (
                "referral-link.provisioned",
                json!({ "provisioningId": "wlp_1" }),
            ),
        ] {
            assert_eq!(after(&[(kind, event)]), Err(unknown()), "{kind}");
        }
        let elsewhere = json!({});
        assert_eq!(
            Signup::of([("identity.user.created", &elsewhere)]),
            Err(unknown())
        );
    }

    /// The digests are Node 24's.
    #[test]
    fn a_signup_is_known_by_the_key_it_was_answered_with() {
        assert_eq!(
            stream_of(" One@EXAMPLE.test\n"),
            "public-presence.waitlist-address-\
                18168b370f3593cf585f5a938912a4aa302808b779aa87f159954a2405726e13",
        );
        let key = "3a0aac44832e55528a834fec737786c999e7b8dea8bd601bb59f195237d58b2e";
        let event = json!({ "signupId": "wls_1", "answersKeyDigest": key, "reservedAt": "" });
        let reserved = Reserved::of(RESERVED, &event).unwrap();
        for (signup, key, is_held) in [
            ("wls_1", "the key", true),
            ("wls_2", "the key", false),
            ("wls_1", "The key", false),
            ("wls_1", "", false),
            ("wls_1", key, false),
        ] {
            assert_eq!(reserved.is_held(signup, key), is_held, "{signup} {key}");
        }
        assert_eq!(Reserved::of("public-presence.other", &event), None);
        assert_eq!(Reserved::of(RESERVED, &json!({ "signupId": "a" })), None);
    }

    #[test]
    fn a_visitor_changes_a_signup_as_the_context_itself() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        for (caller, who) in [
            (
                None,
                [
                    "tnt_public_presence",
                    "usr_public_presence",
                    "acc_public_presence",
                ],
            ),
            (Some(&caller), ["tnt_1", "usr_1", "acc_1"]),
        ] {
            let context = Maker::new(caller, Commits::default()).context;
            let told = [
                context.tenant_id,
                context.performed_by_user_id,
                context.for_account_id,
            ];
            assert_eq!(told, who);
        }
    }
}

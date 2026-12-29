//! One signup as its events tell it, and how a change is made of it: `evolveWaitlistSignup` of
//! `waitlist/domain/domain.ts`, behind the command handler of `waitlist/api/runtime.ts`.

use crate::NAME;
use chase_sets_api_mounts::{Caller, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Session, StoreError, append, now, read_stream,
};
use serde_json::{Value, json};

/// More events than one signup will ever have.
const MOST: usize = 100_000;

pub const PROVIDED: &str = "public-presence.waitlist-signup.cohort-quality-provided";
pub const ADMITTED: &str = "public-presence.waitlist-signup.admitted";

/// Somebody else changed the signup since it was read.
pub const BEHIND: &str = "Expected stream version does not match current version.";

/// Why a change was not made.
#[derive(Clone, Debug, PartialEq)]
pub enum Stop {
    /// It cannot be, and this is what the caller is told.
    Refused(&'static str),
    Failed(Failed),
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
    /// The wave that let them in, and the invitation it sent.
    pub admission: Option<(i64, String)>,
}

/// Of a stored event nothing here writes. No value is in it.
fn unknown() -> Failed {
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
            "waitlist-referral-code.issued" | "waitlist-referral-link.provisioned" => {}
            _ => return None,
        }
        Some(())
    }

    /// Takes who signed up, and what they sell if they say so.
    fn say(&mut self, event: &Value) -> Option<()> {
        self.email = event["email"].as_str()?.to_owned();
        self.role = event["role"].as_str()?.to_owned();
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
}

/// Stores what `decide` makes of a signup, if anything, and tells the version it then has.
pub async fn change(
    session: &mut Session,
    id: &str,
    maker: &Maker,
    decide: impl FnOnce(&Signup) -> Result<Option<NewEvent>, Stop>,
) -> Result<i64, Stop> {
    let stream = format!("public-presence.waitlist-signup-{id}");
    let history = read_stream(session, &stream, MOST).await?;
    let events = history.iter().map(|event| (&*event.kind, &event.payload));
    let version = history.len() as i64;
    let Some(event) = decide(&Signup::of(events)?)? else {
        return Ok(version);
    };
    let appending = Append {
        stream: &stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &[event],
    };
    let stored = append(session, appending).await;
    let stored = stored.map_err(|error| match error {
        StoreError::Conflict => Stop::Refused(BEHIND),
        error => error.into(),
    })?;
    maker.commits.record(NAME, &stored);
    Ok(stored.last().map_or(version, |event| event.version))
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
            admission: None,
        };
        assert_eq!(signup, wanted);
        assert_eq!(signup.sells.told(), sells());
        assert_eq!(after(&[]), Ok(Signup::default()));

        let admitted = json!({ "waveNumber": 2, "invitationId": "wvi_2_1" });
        let changed = json!({ "email": "two@example.test", "role": "both" });
        let signup = after(&[
            first(),
            ("referral-code.issued", json!({})),
            ("referral-link.provisioned", json!({})),
            ("signup.admitted", admitted),
            ("signup.updated", changed),
        ])
        .unwrap();
        let wanted = Signup {
            email: "two@example.test".into(),
            role: "both".into(),
            admission: Some((2, "wvi_2_1".into())),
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
        ] {
            assert_eq!(after(&[(kind, event)]), Err(unknown()), "{kind}");
        }
        let elsewhere = json!({});
        assert_eq!(
            Signup::of([("identity.user.created", &elsewhere)]),
            Err(unknown())
        );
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

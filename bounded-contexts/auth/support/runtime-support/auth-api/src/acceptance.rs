//! One attempt of somebody to accept an invitation, as it is asked for and as it is stored:
//! `features/invitation-acceptance/domain/attempt.ts`, `api/attempt-store.ts` and `parseJourneyInput` of
//! `api/journey.ts`.
//!
//! The attempt is a stream of its own. Its first event says whom it lets in, as what and with which ids. Each step is
//! stored after it is done, so whoever goes on with the attempt, on this host or the other, goes on where it stopped.

use crate::secrets;
use chase_sets_event_store::{NewEvent, Stored, now};
use chase_sets_identity_api::for_auth::Attempt;
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};

const STARTED: &str = "auth.invitation-acceptance.started";
const CHECKPOINT: &str = "auth.invitation-acceptance.checkpoint";
const INTENT: &str = "invitation-acceptance";
const ROLES: [&str; 4] = ["owner", "manager", "fulfillment", "viewer"];

/// `ATTEMPT_STAGES`, in the order in which each is stored.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stage {
    RegistrationStarted,
    Registered,
    CeremonyStarted,
    CeremonyStored,
    AcceptanceStarted,
    Accepted,
    EmailStarted,
    EmailVerified,
    CredentialStarted,
    CredentialAttached,
    StoreStarted,
    CredentialStored,
    SessionStarted,
    Completed,
}

pub const STAGES: [(Stage, &str); 14] = [
    (Stage::RegistrationStarted, "registration-started"),
    (Stage::Registered, "registered"),
    (Stage::CeremonyStarted, "ceremony-started"),
    (Stage::CeremonyStored, "ceremony-stored"),
    (Stage::AcceptanceStarted, "acceptance-started"),
    (Stage::Accepted, "accepted"),
    (Stage::EmailStarted, "email-started"),
    (Stage::EmailVerified, "email-verified"),
    (Stage::CredentialStarted, "credential-started"),
    (Stage::CredentialAttached, "credential-attached"),
    (Stage::StoreStarted, "store-started"),
    (Stage::CredentialStored, "credential-stored"),
    (Stage::SessionStarted, "session-started"),
    (Stage::Completed, "completed"),
];

/// `InvitationAttemptError`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unfit {
    /// The request does not say what one says, or cannot be accepted.
    Invalid,
    /// It says something else than the attempt it goes on with.
    Conflict,
    /// Nobody can say now what came of it.
    Ambiguous,
}

/// `InvitationAttemptError["code"]`
impl Unfit {
    pub fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invitation_attempt_invalid",
            Self::Conflict => "invitation_attempt_conflict",
            Self::Ambiguous => "invitation_attempt_ambiguous",
        }
    }
}

/// `credentialKind`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Password,
    Passkey,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::Passkey => "passkey",
        }
    }
}

/// What somebody sends to accept, or to be told what came of it. It holds what lets them in, so it cannot be printed.
pub struct Input {
    pub attempt: String,
    pub invitation: String,
    pub token: String,
    pub password: Option<String>,
    pub challenge_id: Option<String>,
    pub challenge: Option<String>,
    pub response: Option<Value>,
    pub external_id: Option<String>,
    /// What they call the passkey.
    pub called: Option<String>,
    /// What whoever is new agreed to, whatever it is: only Identity says whether it counts.
    pub agreed: Option<Value>,
}

impl Input {
    /// `parseJourneyInput`. `key` is the request's `Idempotency-Key`.
    pub fn read(body: &Value, key: Option<&str>) -> Result<Self, Unfit> {
        const KNOWN: [&str; 10] = [
            "attemptId",
            "invitationId",
            "token",
            "password",
            "challengeId",
            "challenge",
            "webauthnResponse",
            "externalCredentialId",
            "label",
            "registrationConsent",
        ];
        let attempt = attempt_of(body, key).ok_or(Unfit::Invalid)?.to_owned();
        let said = body.as_object().ok_or(Unfit::Invalid)?;
        let is_known = said.keys().all(|name| KNOWN.contains(&name.as_str()));
        let text = |name: &str, most: usize| match said.get(name) {
            None => Ok(None),
            Some(Value::String(text)) if text.encode_utf16().count() <= most => {
                Ok(Some(text.clone()))
            }
            Some(_) => Err(Unfit::Invalid),
        };
        let some = |name: &str| text(name, 4096);
        let invitation = some("invitationId")?.filter(|id| is_id(id, "ivt"));
        let token = some("token")?.filter(|token| !token.is_empty());
        let (Some(invitation), Some(token), true) = (invitation, token, is_known) else {
            return Err(Unfit::Invalid);
        };
        // It could never be stored, so the attempt would never end.
        let called = some("label")?;
        if called.as_ref().is_some_and(|label| label.contains('\0')) {
            return Err(Unfit::Invalid);
        }
        Ok(Self {
            attempt,
            invitation,
            token,
            password: some("password")?,
            challenge_id: some("challengeId")?,
            challenge: some("challenge")?,
            response: text("webauthnResponse", 16_384)?.map(Value::String),
            external_id: some("externalCredentialId")?,
            called,
            agreed: said.get("registrationConsent").cloned(),
        })
    }

    pub fn kind(&self) -> Kind {
        match self.challenge_id.as_deref() {
            None | Some("") => Kind::Password,
            Some(_) => Kind::Passkey,
        }
    }

    /// One that says something, as `if (input.password)` has it.
    pub fn password(&self) -> Option<&str> {
        self.password.as_deref().filter(|it| !it.is_empty())
    }
}

/// `hasInvitationAttempt`
pub fn has_attempt(body: &Value, key: Option<&str>) -> bool {
    key.is_some_and(|key| !key.is_empty())
        || body
            .as_object()
            .is_some_and(|said| said.contains_key("attemptId"))
}

/// `readInvitationAttemptId`: the body and the header name the same one.
pub fn attempt_of<'a>(body: &'a Value, key: Option<&str>) -> Option<&'a str> {
    let id = body.as_object()?.get("attemptId")?.as_str()?;
    (is_uuid(id) && key == Some(id)).then_some(id)
}

/// Of the fourth version, in letters of either size.
fn is_uuid(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(n, byte)| match n {
            8 | 13 | 18 | 23 => *byte == b'-',
            14 => *byte == b'4',
            19 => b"89abAB".contains(byte),
            _ => byte.is_ascii_hexdigit(),
        })
}

fn is_id(text: &str, prefix: &str) -> bool {
    let rest = text
        .strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('_'));
    rest.is_some_and(|rest| is_word(rest, 80))
}

fn is_word(text: &str, most: usize) -> bool {
    let is_one = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    (1..=most).contains(&text.len()) && text.bytes().all(is_one)
}

/// `AttemptBinding`: whom an attempt lets in, as what and with which ids. It is decided once.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Binding {
    pub attempt: String,
    pub invitation: String,
    pub account: String,
    pub role: String,
    pub invited: String,
    pub user: String,
    pub membership: String,
    pub credential: String,
    pub session: String,
    pub kind: Kind,
    pub challenge_id: Option<String>,
    pub external_id: Option<String>,
}

impl Binding {
    fn told(&self) -> Value {
        json!({
            "version": 1,
            "intent": INTENT,
            "attemptId": self.attempt,
            "invitationId": self.invitation,
            "accountId": self.account,
            "roleKey": self.role,
            "emailFingerprint": self.invited,
            "userId": self.user,
            "membershipId": self.membership,
            "credentialId": self.credential,
            "sessionId": self.session,
            "credentialKind": self.kind.name(),
            "ceremony": { "id": self.challenge_id, "externalCredentialId": self.external_id },
        })
    }

    /// `parseAttemptBinding`
    fn read(told: &Value) -> Option<Self> {
        let text = |name: &str| told[name].as_str().map(str::to_owned);
        let ceremony = told["ceremony"].as_object()?;
        let maybe = |name: &str| match ceremony.get(name)? {
            Value::Null => Some(None),
            Value::String(text) => Some(Some(text.clone())),
            _ => None,
        };
        let read = Self {
            attempt: text("attemptId")?,
            invitation: text("invitationId")?,
            account: text("accountId")?,
            role: text("roleKey")?,
            invited: text("emailFingerprint")?,
            user: text("userId")?,
            membership: text("membershipId")?,
            credential: text("credentialId")?,
            session: text("sessionId")?,
            kind: match told["credentialKind"].as_str()? {
                "password" => Kind::Password,
                "passkey" => Kind::Passkey,
                _ => return None,
            },
            challenge_id: maybe("id")?,
            external_id: maybe("externalCredentialId")?,
        };
        // It says all of it and nothing else.
        (read.is_fit() && read.told() == *told).then_some(read)
    }

    fn is_fit(&self) -> bool {
        let ids = [
            (&self.invitation, "ivt"),
            (&self.account, "acc"),
            (&self.user, "usr"),
            (&self.membership, "mbr"),
            (&self.credential, "crd"),
            (&self.session, "ses"),
        ];
        let is_digest = self.invited.len() == 64
            && self
                .invited
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        let challenge = self.challenge_id.as_deref();
        let external = self.external_id.as_deref();
        is_uuid(&self.attempt)
            && is_digest
            && ROLES.contains(&self.role.as_str())
            && ids.into_iter().all(|(id, prefix)| is_id(id, prefix))
            && match self.kind {
                Kind::Password => challenge.is_none() && external.is_none(),
                Kind::Passkey => {
                    challenge.is_some_and(|id| is_id(id, "cmd"))
                        && external.is_none_or(|id| is_word(id, 1024))
                }
            }
    }

    /// `bindingDigest`
    fn digest(&self) -> String {
        let all = json!([
            1,
            INTENT,
            self.attempt,
            self.invitation,
            self.account,
            self.role,
            self.invited,
            self.user,
            self.membership,
            self.credential,
            self.session,
            self.kind.name(),
            self.challenge_id,
            self.external_id,
        ]);
        secrets::hashed(&js::stringify(&all))
    }
}

/// `AttemptState`
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct State {
    pub binding: Binding,
    digest: String,
    /// How many steps are done.
    done: usize,
    /// When it began to register somebody new, in milliseconds.
    pub registering_since: Option<i64>,
}

pub fn stream(attempt: &str) -> String {
    format!("auth.invitation-acceptance-{attempt}")
}

fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

impl State {
    /// The first event of a new one. What a page made up may not be fit for one.
    pub fn begin(binding: Binding) -> Result<(Self, NewEvent), Unfit> {
        if !binding.is_fit() {
            return Err(Unfit::Invalid);
        }
        let started = event(STARTED, binding.told());
        let state = Self {
            digest: binding.digest(),
            binding,
            done: 0,
            registering_since: None,
        };
        Ok((state, started))
    }

    /// `foldAttempt`: None before it began.
    pub fn of(attempt: &str, history: &[Stored]) -> Result<Option<Self>, Unfit> {
        let [first, steps @ ..] = history else {
            return Ok(None);
        };
        let binding = Binding::read(&first.payload).filter(|_| first.kind == STARTED);
        // The TypeScript says of a binding that is none that the request was invalid.
        let binding = binding.ok_or(match first.kind == STARTED {
            true => Unfit::Invalid,
            false => Unfit::Ambiguous,
        })?;
        if binding.attempt != attempt {
            return Err(Unfit::Ambiguous);
        }
        let mut state = Self {
            digest: binding.digest(),
            binding,
            done: 0,
            registering_since: None,
        };
        for step in steps {
            state.take(step)?;
        }
        Ok(Some(state))
    }

    fn take(&mut self, step: &Stored) -> Result<(), Unfit> {
        let said: &Map<String, Value> = step.payload.as_object().ok_or(Unfit::Invalid)?;
        let names = ["bindingDigest", "stage", "at"];
        if said.len() != names.len() || names.iter().any(|name| !said.contains_key(*name)) {
            return Err(Unfit::Invalid);
        }
        let (stage, name) = STAGES.get(self.done).ok_or(Unfit::Ambiguous)?;
        let at = said["at"].as_str().and_then(instant);
        let is_next = step.kind == CHECKPOINT
            && said["bindingDigest"] == self.digest
            && said["stage"] == *name;
        let (Some(at), true) = (at, is_next) else {
            return Err(Unfit::Ambiguous);
        };
        self.go_on(*stage, at);
        Ok(())
    }

    fn go_on(&mut self, stage: Stage, at: i64) {
        self.done += 1;
        if stage == Stage::RegistrationStarted {
            self.registering_since = Some(at);
        }
    }

    pub fn version(&self) -> i64 {
        self.done as i64 + 1
    }

    /// What is to be done now. None once all of it is.
    pub fn next(&self) -> Option<Stage> {
        STAGES.get(self.done).map(|(stage, _)| *stage)
    }

    pub fn has(&self, stage: Stage) -> bool {
        STAGES[..self.done].iter().any(|(done, _)| *done == stage)
    }

    /// The event that says that the next step is done, and the state after it.
    pub fn checkpoint(&self) -> Result<(Self, NewEvent), Unfit> {
        let (stage, name) = STAGES.get(self.done).ok_or(Unfit::Ambiguous)?;
        let at = now();
        let told = json!({ "bindingDigest": self.digest, "stage": name, "at": at });
        let mut state = self.clone();
        state.go_on(*stage, instant(&at).ok_or(Unfit::Ambiguous)?);
        Ok((state, event(CHECKPOINT, told)))
    }

    /// What Identity knows it by.
    pub fn for_identity(&self) -> Attempt<'_> {
        let of = &self.binding;
        Attempt {
            id: &of.attempt,
            invitation: &of.invitation,
            account: &of.account,
            role: &of.role,
            invited: &of.invited,
            user: &of.user,
            membership: &of.membership,
            digest: &self.digest,
        }
    }
}

/// A time as it is written here: to the millisecond, and in UTC.
fn instant(at: &str) -> Option<i64> {
    match time::parse(at) {
        time::Parsed::Ms(ms) if time::iso(ms).as_deref() == Some(at) => Some(ms),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b0E5f0a-1111-4222-8333-000000000001";

    fn binding(kind: Kind) -> Binding {
        let is_passkey = kind == Kind::Passkey;
        Binding {
            attempt: ID.into(),
            invitation: "ivt_1".into(),
            account: "acc_1".into(),
            role: "viewer".into(),
            invited: "ab".repeat(32),
            user: "usr_1".into(),
            membership: "mbr_1".into(),
            credential: "crd_1".into(),
            session: "ses_1".into(),
            kind,
            challenge_id: is_passkey.then(|| "cmd_1".into()),
            external_id: None,
        }
    }

    fn stored(event: NewEvent) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: event.kind.into(),
            payload: event.payload,
            metadata: json!({}),
            performed_by_user_id: "usr_0".into(),
            for_account_id: "acc_0".into(),
        }
    }

    /// The history of one that did so many steps.
    fn history(steps: usize) -> Vec<Stored> {
        let (mut state, started) = State::begin(binding(Kind::Password)).unwrap();
        let mut history = vec![stored(started)];
        for _ in 0..steps {
            let (next, step) = state.checkpoint().unwrap();
            history.push(stored(step));
            state = next;
        }
        history
    }

    #[test]
    fn one_goes_on_where_it_stopped() {
        assert_eq!(State::of(ID, &[]), Ok(None));
        for steps in 0..=STAGES.len() {
            let state = State::of(ID, &history(steps)).unwrap().unwrap();
            assert_eq!(state.next(), STAGES.get(steps).map(|(stage, _)| *stage));
            assert_eq!(state.version(), steps as i64 + 1);
            assert_eq!(state.registering_since.is_some(), steps > 0);
            assert_eq!(state.has(Stage::Accepted), steps >= 6);
            assert_eq!(state.checkpoint().is_ok(), steps < STAGES.len());
        }
    }

    #[test]
    fn a_history_that_is_none_says_nothing() {
        type Change = fn(&mut Vec<Stored>);
        let changes: [(Change, Unfit); 9] = [
            (|it| it[0].kind = CHECKPOINT.into(), Unfit::Ambiguous),
            (|it| it[0].payload["more"] = 1.into(), Unfit::Invalid),
            (|it| it[0].payload["version"] = 2.into(), Unfit::Invalid),
            (|it| it[1].kind = STARTED.into(), Unfit::Ambiguous),
            (|it| it[1].payload["more"] = 1.into(), Unfit::Invalid),
            (
                |it| it[1].payload["bindingDigest"] = "0".into(),
                Unfit::Ambiguous,
            ),
            (
                |it| it[1].payload["at"] = "2026-01-01".into(),
                Unfit::Ambiguous,
            ),
            (|it| it.swap(1, 2), Unfit::Ambiguous),
            (|it| it.push(it[2].clone()), Unfit::Ambiguous),
        ];
        for (n, (change, why)) in changes.into_iter().enumerate() {
            let mut history = history(2);
            change(&mut history);
            assert_eq!(State::of(ID, &history), Err(why), "{n}");
        }
        let other = "0b0e5f0a-1111-4222-8333-000000000002";
        assert_eq!(State::of(other, &history(0)), Err(Unfit::Ambiguous));
        let mut more = history(STAGES.len());
        more.push(more[1].clone());
        assert_eq!(State::of(ID, &more), Err(Unfit::Ambiguous));
    }

    #[test]
    fn a_binding_is_whole_and_of_one_kind() {
        for kind in [Kind::Password, Kind::Passkey] {
            let fit = binding(kind);
            assert_eq!(Binding::read(&fit.told()), Some(fit));
        }
        let unfit = [
            Binding {
                attempt: "1".into(),
                ..binding(Kind::Password)
            },
            Binding {
                role: "platform-admin".into(),
                ..binding(Kind::Password)
            },
            Binding {
                user: "usr_".into(),
                ..binding(Kind::Password)
            },
            Binding {
                invited: "AB".repeat(32),
                ..binding(Kind::Password)
            },
            Binding {
                challenge_id: Some(String::new()),
                ..binding(Kind::Password)
            },
            Binding {
                external_id: Some("a".into()),
                ..binding(Kind::Password)
            },
            Binding {
                challenge_id: None,
                ..binding(Kind::Passkey)
            },
            Binding {
                external_id: Some("a b".into()),
                ..binding(Kind::Passkey)
            },
        ];
        for (n, unfit) in unfit.into_iter().enumerate() {
            assert_eq!(Binding::read(&unfit.told()), None, "{n}");
            assert!(State::begin(unfit).is_err(), "{n}");
        }
    }

    /// `JSON.stringify` of the same, in the order `bindingDigest` has.
    #[test]
    fn a_digest_is_the_one_of_the_typescript() {
        let all = format!(
            r#"[1,"invitation-acceptance","{ID}","ivt_1","acc_1","viewer","{}","usr_1","mbr_1","crd_1","ses_1","password",null,null]"#,
            "ab".repeat(32)
        );
        assert_eq!(binding(Kind::Password).digest(), secrets::hashed(&all));
    }

    #[test]
    fn a_request_says_what_it_needs_and_no_more() {
        let body = json!({ "attemptId": ID, "invitationId": "ivt_1", "token": "invite_1" });
        let read = |change: &dyn Fn(&mut Value)| {
            let mut body = body.clone();
            change(&mut body);
            Input::read(&body, Some(ID))
        };
        assert!(read(&|_| ()).is_ok_and(|it| it.kind() == Kind::Password));
        let passkey = read(&|it| it["challengeId"] = "cmd_1".into());
        assert!(passkey.is_ok_and(|it| it.kind() == Kind::Passkey));
        let empty = read(&|it| {
            it["challengeId"] = "".into();
            it["password"] = "".into();
        });
        assert!(empty.is_ok_and(|it| it.kind() == Kind::Password && it.password().is_none()));
        let long = "\u{e9}".repeat(4096);
        assert!(read(&|it| it["label"] = long.clone().into()).is_ok());
        let refused: [&dyn Fn(&mut Value); 10] = [
            &|it| it["more"] = 1.into(),
            &|it| it["invitationId"] = "inv_1".into(),
            &|it| it["token"] = "".into(),
            &|it| it["token"] = Value::Null,
            &|it| it["password"] = Value::Null,
            &|it| it["label"] = format!("{long}a").into(),
            &|it| it["label"] = "a\0".into(),
            &|it| it["webauthnResponse"] = json!({}),
            &|it| it["webauthnResponse"] = "a".repeat(16_385).into(),
            &|it| *it = json!([]),
        ];
        for (n, change) in refused.into_iter().enumerate() {
            assert!(read(change).is_err(), "{n}");
        }
        assert!(Input::read(&body, None).is_err());
        assert!(Input::read(&body, Some(&ID.to_lowercase())).is_err());
    }

    #[test]
    fn a_request_has_an_attempt_as_soon_as_it_names_one() {
        let named = json!({ "attemptId": null });
        assert!(has_attempt(&named, None) && has_attempt(&json!([]), Some("1")));
        assert!(!has_attempt(&json!({}), None) && !has_attempt(&json!({}), Some("")));
        assert_eq!(attempt_of(&named, Some(ID)), None);
    }
}

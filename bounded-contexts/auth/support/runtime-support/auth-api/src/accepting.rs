//! Accepting an invitation: `POST /invitations/accept` and `POST /invitations/acceptance-status` of
//! `support/api-support/invitation-routes.ts`, and `features/invitation-acceptance/api/journey.ts` behind them.
//!
//! Auth and Identity each store their part, so no transaction holds all of it. Each step is stored as done after it
//! is, and whoever asks again with the same attempt goes on where it stopped. Only one request at a time does so.

use crate::{
    acceptance::{self, Binding, Input, Kind, STAGES, Stage, State, Unfit},
    attempts::{Attempts, Surface, Try},
    changes::{self, Changes, Ended, Evidence},
    first_proof::{self, Stands},
    is_said, member,
    notice::{self, Notice},
    passkey_making, password_change,
    passwords::{self, Stored},
    reached, registering,
    secrets::{self, Compared, Passwords},
    sites::Site,
    starting::{Lifetimes, Proven, is_unavailable},
    strength::{Weakness, weakness},
    switched_off,
    webauthn::{self, Asked},
    webauthn_new,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_event_store::{
    DbError, Pool, Session, StoreError, Type, column, create_id, read_stream,
};
use chase_sets_identity_api::for_auth::{
    AHEAD, Authority, FRESH, ForAuth, Named, Person, Sort, UNAFFIRMED, fingerprint,
};
use chase_sets_owner_writes::{Failure, transaction};
use chase_sets_projection_runner::time::{self, Parsed};
use http::StatusCode;
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio::sync::{Semaphore, SemaphorePermit};

const HOUR: i64 = 60 * 60 * 1000;
/// `invitationAcceptIdentifierRateLimiter` and `invitationAcceptIpRateLimiter`
pub const MOST: [Limit; 2] = [
    Limit {
        max: 5,
        window_ms: HOUR,
        disabled: false,
    },
    Limit {
        max: 10,
        window_ms: HOUR,
        disabled: false,
    },
];
pub const TRIES: [Surface; 2] = [
    Surface {
        name: "auth.invitation.accept.identifier",
        key: "AUTH_INVITATION_ACCEPT_IDENTIFIER",
    },
    Surface {
        name: "auth.invitation.accept.ip",
        key: "AUTH_INVITATION_ACCEPT_IP",
    },
];

pub const INVALID: &str = "Invitation acceptance attempt is invalid.";
pub const REQUIRED: &str = "Invitation acceptance attempt is required.";
pub const TERMS_NEEDED: &str = "Agree to the current terms before accepting this invitation.";
pub const RECOVERY: &str = "Check the status or sign in. Do not submit another acceptance.";

/// What Identity would say of it, had it been asked.
const EXPIRED: &str = "registration_consent_expired";

/// How long a request waits for the one before it.
const PATIENCE: Duration = Duration::from_secs(5);
/// `withInvitationAttemptLock`, by the same key. Here it ends with a transaction that does nothing else, because the
/// connections of this host go through a pooler that hands one on after each transaction.
const LOCK: &str = "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))";
const LOCKED: &str = "auth:invitation-acceptance:";
/// What the native hosts take turns by. Each acceptance holds a connection while it needs another, so two at once
/// could hold all that a pooler has for Auth. The TypeScript API keeps connections of its own for them.
const TURN: &str = "auth:native-invitation-acceptance";
/// How long a host waits before it asks for its turn again.
const PAUSE: Duration = Duration::from_millis(50);
const STILL: &str = "SELECT 1";
/// What retention goes by.
const BEGUN: &str = "INSERT INTO auth_invitation_acceptance_attempts (attempt_id) VALUES ($1) \
    ON CONFLICT DO NOTHING";
const OVER: &str = "INSERT INTO auth_invitation_acceptance_attempts (attempt_id, terminal_at) \
    VALUES ($1, now()) ON CONFLICT (attempt_id) DO UPDATE SET terminal_at = \
        COALESCE(auth_invitation_acceptance_attempts.terminal_at, EXCLUDED.terminal_at)";
const PASSKEY: &str = "SELECT credential_id FROM identity_passkey_credentials \
    WHERE credential_id = $1 AND user_id = $2";

/// Why somebody is not let in, or why nobody knows whether they are.
enum Stop {
    Unfit(Unfit),
    /// The link lets nobody accept anything, or not by this attempt.
    NotInvited,
    /// Whether it was compared with a password of theirs first, which makes it a guess.
    Weak(Weakness, bool),
    /// They cannot sign in now.
    Unavailable,
    /// A first proof ended what this rests on.
    Over,
    /// What Identity says about their name, or about what they agreed to.
    Refused(Answer),
    /// Something failed. The steps before it are done.
    Unknown,
}

impl From<Unfit> for Stop {
    fn from(unfit: Unfit) -> Self {
        Self::Unfit(unfit)
    }
}

impl From<Ended> for Stop {
    fn from(ended: Ended) -> Self {
        match ended {
            Ended::Over => Self::Over,
            _ => Self::Unknown,
        }
    }
}

impl From<Failed> for Stop {
    fn from(_: Failed) -> Self {
        Self::Unknown
    }
}

impl From<Failure> for Stop {
    fn from(_: Failure) -> Self {
        Self::Unknown
    }
}

impl From<DbError> for Stop {
    fn from(_: DbError) -> Self {
        Self::Unknown
    }
}

impl From<StoreError> for Stop {
    fn from(_: StoreError) -> Self {
        Self::Unknown
    }
}

impl Stop {
    fn answer(self) -> Answer {
        let unfit = match self {
            Self::Weak(weakness, _) => return password_change::weak(weakness),
            Self::Unavailable => return passwords::unavailable(),
            Self::Over => return changes::over(),
            Self::Refused(answer) => return answer,
            Self::Unfit(unfit) => unfit,
            Self::NotInvited | Self::Unknown => Unfit::Ambiguous,
        };
        let status = match unfit {
            Unfit::Invalid => StatusCode::BAD_REQUEST,
            Unfit::Conflict => StatusCode::CONFLICT,
            Unfit::Ambiguous => StatusCode::SERVICE_UNAVAILABLE,
        };
        Answer::error(status, unfit.code(), RECOVERY)
    }
}

/// Who else has a part in it, and where the request comes from.
#[derive(Clone, Copy)]
pub struct With<'a> {
    pub reached: reached::With<'a>,
    pub passwords: &'a Passwords,
    /// The site a passkey is made for.
    pub site: Option<&'a Site>,
    /// Where the marketplace's pages are.
    pub pages: Option<&'a str>,
    pub from: &'a str,
}

/// What somebody sends, and the attempt their `Idempotency-Key` names.
#[derive(Clone, Copy)]
pub struct Sent<'a> {
    pub body: &'a Value,
    pub key: Option<&'a str>,
}

pub struct Accepting {
    tries: Attempts,
    /// Each holds one connection while it needs another, so there is only ever one.
    turn: Semaphore,
}

impl Accepting {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            tries: Attempts::new(hosted, MOST, TRIES),
            turn: Semaphore::new(1),
        }
    }

    pub async fn accept(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        with: With<'_>,
        sent: Sent<'_>,
    ) -> Result<Answer, Ended> {
        let Sent { body, key } = sent;
        let has_attempt = acceptance::has_attempt(body, key);
        let unfit = |why| {
            let code = Unfit::Invalid.code();
            Ok(Answer::error(StatusCode::BAD_REQUEST, code, why))
        };
        if has_attempt && acceptance::attempt_of(body, key).is_none() {
            return unfit(INVALID);
        }
        if body.is_null() {
            return Err(Failed("a body that says nothing".into()).into());
        }
        let who = whose(&member(body, "invitationId")?);
        let one = Try {
            who: &who,
            from: with.from,
        };
        if let Some(refused) = self.tries.one_of_place(changes.db, one).await? {
            return Ok(refused);
        }
        // Without one nobody could be told what came of it.
        if !has_attempt {
            return unfit(REQUIRED);
        }
        let stop = match self.go_on(changes, lifetimes, with, sent).await {
            Ok(answer) => return Ok(answer),
            Err(stop) => stop,
        };
        if matches!(stop, Stop::Weak(_, false)) {
            // Only somebody with a good link gets this far, and choosing a better password is no guess at anything.
            let _ = self.tries.take_back(changes.db, one).await;
        }
        Ok(stop.answer())
    }

    async fn go_on(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        with: With<'_>,
        Sent { body, key }: Sent<'_>,
    ) -> Result<Answer, Stop> {
        let input = Input::read(body, key)?;
        let theirs = Commits::default();
        let trace = changes.context.trace.clone();
        let identity = ForAuth::new(with.reached.identity, changes.marketplace, trace, &theirs);
        let mut held = self.hold(changes, &input.invitation).await?;
        let mut journey = Journey {
            changes,
            lifetimes,
            with,
            input: &input,
            link: Link::of(&input),
            identity: &identity,
            theirs: &theirs,
            held: &mut held.session,
            right: None,
        };
        let done = journey.go().await;
        // It holds the lock and nothing else. A connection that cannot say so is closed, which lets go of it too.
        let _ = held.session.rollback().await;
        done
    }

    /// `withInvitationAttemptLock`: nobody else goes on with this invitation meanwhile, on either host.
    async fn hold(&self, changes: &Changes<'_>, invitation: &str) -> Result<Held<'_>, Stop> {
        let until = Instant::now() + PATIENCE;
        let turn = tokio::time::timeout(PATIENCE, self.turn.acquire()).await;
        let Ok(Ok(turn)) = turn else {
            return Err(Stop::Unknown);
        };
        let mut session = loop {
            let mut session = transaction::begin(changes.db).await?;
            if locks(&mut session, TURN).await? {
                break session;
            }
            let _ = session.rollback().await;
            if Instant::now() >= until {
                return Err(Stop::Unknown);
            }
            tokio::time::sleep(PAUSE).await;
        };
        let key = format!("{LOCKED}{}:{invitation}", changes.context.tenant_id);
        if locks(&mut session, &key).await? {
            return Ok(Held {
                session,
                _turn: turn,
            });
        }
        let _ = session.rollback().await;
        Err(Unfit::Ambiguous.into())
    }

    /// What came of an attempt. Whether there is such a one is not told to somebody whose link is not good.
    pub async fn status(
        &self,
        changes: &Changes<'_>,
        identity: &Pool,
        sent: Option<Sent<'_>>,
        from: &str,
    ) -> Answer {
        let nobody_knows = |status| Answer::new(status, json!({ "type": "ambiguous" }));
        let told = async {
            let Sent { body, key } = sent.ok_or(Stop::Unknown)?;
            let input = Input::read(body, key)?;
            let who = whose(&input.invitation);
            let one = Try { who: &who, from };
            if let Some(refused) = self.tries.one_of_place(changes.db, one).await? {
                return Ok(refused);
            }
            let (trace, unsaid) = (changes.context.trace.clone(), Commits::default());
            let identity = ForAuth::new(identity, changes.marketplace, trace, &unsaid);
            let told = lookup(changes.db, &identity, &input, &Link::of(&input)).await?;
            Ok(told.unwrap_or_else(|| nobody_knows(StatusCode::OK)))
        };
        match told.await {
            Ok(answer) => answer,
            Err(Stop::Unfit(_) | Stop::NotInvited) => nobody_knows(StatusCode::OK),
            Err(_) => nobody_knows(StatusCode::SERVICE_UNAVAILABLE),
        }
    }
}

/// Whether the transaction has this lock now. It does not wait for one.
async fn locks(session: &mut Session, key: &str) -> Result<bool, Stop> {
    let locked = session.query(LOCK, &[(&key, Type::TEXT)]).await?;
    let locked = locked.first().map(|row| column::<bool>(row, 0));
    Ok(locked.transpose()?.unwrap_or(false))
}

struct Held<'a> {
    session: Session,
    _turn: SemaphorePermit<'a>,
}

fn whose(invitation: &str) -> String {
    match invitation {
        "" => "invitation:unknown".into(),
        invitation => format!("invitation:{invitation}"),
    }
}

/// The invitation, and what the link to it holds, as Identity keeps it.
struct Link<'a> {
    invitation: &'a str,
    hash: String,
}

impl<'a> Link<'a> {
    fn of(input: &'a Input) -> Self {
        Self {
            invitation: &input.invitation,
            hash: secrets::hashed(&input.token),
        }
    }

    /// `readInvitationAcceptanceAuthority`
    async fn lets(&self, identity: &ForAuth<'_>, by: Option<&State>) -> Result<Authority, Stop> {
        let attempt = by.map(State::for_identity);
        let link = (self.invitation, self.hash.as_str());
        let told = identity.authority(link, attempt.as_ref()).await?;
        told.ok_or(Stop::NotInvited)
    }
}

/// `readAttempt`
async fn found(db: &Pool, attempt: &str) -> Result<Option<State>, Stop> {
    let stream = acceptance::stream(attempt);
    // One more than there can be is read, and is no attempt.
    let most = STAGES.len() + 2;
    let history = read_stream(&mut db.session().await?, &stream, most).await?;
    Ok(State::of(attempt, &history)?)
}

/// `storedCredential`: whether Auth still has what the attempt was to let them in with.
async fn is_kept(db: &Pool, binding: &Binding) -> Result<bool, Stop> {
    Ok(match binding.kind {
        Kind::Password => {
            let stored = Stored::of(db, &binding.user).await?;
            stored.is_some_and(|stored| stored.id == binding.credential)
        }
        Kind::Passkey => {
            let of = [&binding.credential, &binding.user].map(|it| Bind::Text(it));
            !rows::all(db, PASSKEY, &of).await?.is_empty()
        }
    })
}

/// Whether Identity knows that it signs them in.
fn signs_in(person: &Person, binding: &Binding) -> bool {
    person.ways.contains(binding.kind.name())
        && match binding.kind {
            Kind::Password => person.password.as_ref() == Some(&binding.credential),
            Kind::Passkey => person.passkeys.contains(&binding.credential),
        }
}

/// `lookupInvitationAttempt`. None where there is no such attempt for this invitation.
async fn lookup(
    db: &Pool,
    identity: &ForAuth<'_>,
    input: &Input,
    link: &Link<'_>,
) -> Result<Option<Answer>, Stop> {
    let state = found(db, &input.attempt).await?;
    let state = state.filter(|state| state.binding.invitation == input.invitation);
    let Some(state) = state else {
        return Ok(None);
    };
    let lets = link.lets(identity, Some(&state)).await?;
    if state.has(Stage::CredentialAttached) {
        let person = lets.person.as_ref();
        let is_so = person.is_some_and(|person| signs_in(person, &state.binding));
        if !is_so || !is_kept(db, &state.binding).await? {
            return Err(Unfit::Ambiguous.into());
        }
    }
    let kind = match lets.is_accepted {
        true => ACCEPTED,
        false => "confirming",
    };
    Ok(Some(so_far(kind, &input.attempt)))
}

/// It is accepted, and they have to sign in themselves.
const ACCEPTED: &str = "accepted-reauth-required";

fn so_far(kind: &str, attempt: &str) -> Answer {
    Answer::ok(json!({ "type": kind, "attemptId": attempt }))
}

/// One request that goes on with an attempt: `acceptInvitationAttempt`.
struct Journey<'a> {
    changes: &'a Changes<'a>,
    lifetimes: Lifetimes,
    with: With<'a>,
    input: &'a Input,
    link: Link<'a>,
    identity: &'a ForAuth<'a>,
    /// What Identity stored for it.
    theirs: &'a Commits,
    /// What has the lock.
    held: &'a mut Session,
    /// The stored password that the one sent was found to be.
    right: Option<String>,
}

impl Journey<'_> {
    async fn go(&mut self) -> Result<Answer, Stop> {
        let (input, db) = (self.input, self.changes.db);
        let before = found(db, &input.attempt).await?;
        let began = first_proof::clock(self.changes).await?;
        let mut lets = self.link.lets(self.identity, before.as_ref()).await?;
        if let Some(person) = &lets.person {
            let status = self.changes.status(&person.id).await?;
            if is_unavailable(status.as_deref()) {
                return Err(Stop::Unavailable);
            }
            let (known, way) = (self.with.reached.identity, input.kind().name());
            if switched_off::is_off(known, &person.id, way).await? {
                return Err(Stop::Unavailable);
            }
        }
        let mut proof = None;
        let mut state = match before {
            Some(state) => {
                if !goes_on(input, &state.binding) {
                    return Err(Unfit::Conflict.into());
                }
                // Somebody the attempt itself made has nothing to prove, so one that goes on asks again only to
                // finish, and tell of, a first proof that no sign-in has followed.
                if let Some(person) = &lets.person
                    && first_proof::is_unfinished(db, &person.id).await?
                {
                    proof = Some(self.prove(person, &lets.email).await?);
                }
                state
            }
            None => {
                let (state, proven) = self.begin(&lets).await?;
                proof = proven;
                lets = self.link.lets(self.identity, Some(&state)).await?;
                state
            }
        };
        if state.next().is_none() || (lets.is_accepted && lets.is_link_over) {
            return self.told().await;
        }
        self.compare(&state.binding, &lets).await?;

        let user = state.binding.user.clone();
        let evidence = Evidence {
            user: &user,
            since: Some(proof.as_ref().map_or(&began, |proof| &proof.since)),
            settles: proof.as_ref().is_some_and(|proof| proof.has_ended),
            selection: None,
        };
        while let Some(stage) = state.next() {
            match stage {
                // Each says before the step after it that the link still lets them do it.
                Stage::RegistrationStarted
                | Stage::AcceptanceStarted
                | Stage::EmailStarted
                | Stage::CredentialStarted
                | Stage::StoreStarted
                | Stage::SessionStarted => {
                    self.link.lets(self.identity, Some(&state)).await?;
                }
                Stage::CeremonyStarted => {}
                Stage::CeremonyStored => self.keep(&state.binding, &lets, evidence).await?,
                Stage::CredentialStored => {
                    if !is_kept(db, &state.binding).await? {
                        return Err(Unfit::Ambiguous.into());
                    }
                }
                Stage::Registered => lets = self.register(&state).await?,
                Stage::Accepted => self.accept(&state).await?,
                Stage::EmailVerified => self.verify(&state).await?,
                Stage::CredentialAttached => self.attach(&state).await?,
                Stage::Completed => return self.let_in(&state, evidence, proof.as_ref()).await,
            }
            state = self.done(&state).await?;
        }
        Err(Unfit::Ambiguous.into())
    }

    /// Begins an attempt, once whoever has the address has shown that it is theirs. It says whom it lets in and with
    /// which ids, also of somebody who is still to be registered.
    async fn begin(&mut self, lets: &Authority) -> Result<(State, Option<Stands>), Stop> {
        let (input, db) = (self.input, self.changes.db);
        let kind = input.kind();
        if kind == Kind::Password && input.password().is_none() {
            return Err(Unfit::Invalid.into());
        }
        if lets.person.is_none() {
            let asked = self.identity.required().await?.listed();
            let (brought, now) = (input.agreed.as_ref(), registering::now()?);
            if let Some(code) = not_agreed(brought, &asked, now) {
                return Err(Stop::Refused(terms_needed(code)));
            }
        }
        let proof = match &lets.person {
            Some(person) => Some(self.prove(person, &lets.email).await?),
            None => None,
        };
        let person = lets.person.as_ref().map(|person| person.id.clone());
        let user = person.unwrap_or_else(|| create_id("usr"));
        let stored = match kind {
            Kind::Password => Stored::of(db, &user).await?,
            Kind::Passkey => None,
        };
        if kind == Kind::Password
            && stored.is_none()
            && let Some(weak) = input.password().and_then(weakness)
        {
            return Err(Stop::Weak(weak, false));
        }
        let (state, started) = State::begin(Binding {
            attempt: input.attempt.clone(),
            invitation: input.invitation.clone(),
            account: lets.account.clone(),
            role: lets.role.clone(),
            invited: fingerprint(&lets.email),
            user,
            membership: create_id("mbr"),
            credential: stored.map_or_else(|| create_id("crd"), |stored| stored.id),
            session: create_id("ses"),
            kind,
            challenge_id: input.challenge_id.clone(),
            external_id: input.external_id.clone(),
        })?;
        self.still().await?;
        let stream = acceptance::stream(&input.attempt);
        self.changes.quietly(&stream, 0, started).await?;
        rows::all(db, BEGUN, &[Bind::Text(&input.attempt)]).await?;
        Ok((state, proof))
    }

    /// The link proves the address. A password that comes with it answers for one that a first proof set aside.
    async fn prove(&self, person: &Person, email: &str) -> Result<Stands, Stop> {
        let email = Sort::Email.told(email);
        let contact = (Sort::Email, email.as_str());
        let proof = reached::proved(self.changes, self.with.reached, &person.id, contact).await?;
        let proof = proof.ok_or(Stop::Unavailable)?;
        if let Some(password) = self.input.password() {
            let (passwords, user) = (self.with.passwords, person.id.as_str());
            let set_aside = password_change::answer(passwords, self.changes, user, password);
            if let Some(weak) = set_aside.await? {
                return Err(Stop::Weak(weak, true));
            }
        }
        Ok(proof)
    }

    /// Whoever has a password already accepts with that one.
    async fn compare(&mut self, binding: &Binding, lets: &Authority) -> Result<(), Stop> {
        if binding.kind == Kind::Passkey {
            return Ok(());
        }
        let stored = Stored::of(self.changes.db, &binding.user).await?;
        if let Some(stored) = &stored
            && (stored.id != binding.credential || !self.knows(stored).await?)
        {
            return Err(Unfit::Invalid.into());
        }
        let known = lets.person.as_ref();
        let known = known.filter(|it| it.password.as_ref().is_some_and(|id| !id.is_empty()));
        if known.is_some_and(|person| stored.is_none() || !signs_in(person, binding)) {
            return Err(Unfit::Invalid.into());
        }
        Ok(())
    }

    /// Whether the password that was sent is this one. The same is not compared twice.
    async fn knows(&mut self, stored: &Stored) -> Result<bool, Stop> {
        let Some(password) = self.input.password() else {
            return Ok(false);
        };
        if self.right.as_ref() == Some(&stored.hash) {
            return Ok(true);
        }
        let turn = self.with.passwords.turn().await?.ok_or(Stop::Unknown)?;
        let hash = Some(stored.hash.clone());
        let (compared, _) = turn.compare(password.to_owned(), hash).await?;
        let is_right = compared != Compared::Wrong;
        if is_right {
            self.right = Some(stored.hash.clone());
        }
        Ok(is_right)
    }

    /// Keeps what they sign in with from now on, unless an earlier request did.
    async fn keep(
        &mut self,
        binding: &Binding,
        lets: &Authority,
        evidence: Evidence<'_>,
    ) -> Result<(), Stop> {
        let db = self.changes.db;
        if !is_kept(db, binding).await? {
            let hash = match binding.kind {
                Kind::Passkey => None,
                Kind::Password => {
                    let password = self.input.password().ok_or(Unfit::Ambiguous)?;
                    if let Some(weak) = weakness(password) {
                        return Err(Stop::Weak(weak, false));
                    }
                    let turn = self.with.passwords.turn().await?.ok_or(Stop::Unknown)?;
                    Some(turn.hash(password.to_owned()).await?)
                }
            };
            let mut session = transaction::begin(db).await?;
            let done = self.keep_one(&mut session, binding, lets, evidence, hash.as_deref());
            let done = done.await;
            transaction::finish(session, done).await?;
            self.right = hash;
        }
        if binding.kind == Kind::Passkey {
            return Ok(());
        }
        let stored = Stored::of(db, &binding.user).await?;
        let stored = stored.filter(|stored| stored.id == binding.credential);
        let stored = stored.ok_or(Unfit::Invalid)?;
        match self.knows(&stored).await? {
            true => Ok(()),
            false => Err(Unfit::Invalid.into()),
        }
    }

    async fn keep_one(
        &self,
        session: &mut Session,
        binding: &Binding,
        lets: &Authority,
        evidence: Evidence<'_>,
        hash: Option<&str>,
    ) -> Result<(), Stop> {
        evidence.stands(session).await?;
        let (user, id) = (evidence.user, binding.credential.as_str());
        let change = match hash {
            Some(hash) => {
                passwords::store(session, user, (id, hash)).await?;
                Notice::PasswordSet
            }
            None => {
                self.keep_passkey(session, (user, id), &lets.email).await?;
                Notice::PasskeyAdded
            }
        };
        // Somebody who could sign in already is told of the new way. Whoever this attempt made could not, and
        // neither could somebody nobody finished making, whose only address is the one this link was sent to.
        let could = |it: &Person| it.is_verified || !it.ways.is_empty();
        if lets.person.as_ref().is_some_and(could) {
            let pages = self.with.pages.ok_or(Stop::Unknown)?;
            let trace = self.changes.context.trace.as_ref();
            notice::keep(session, user, change, pages, trace).await?;
        }
        Ok(())
    }

    /// The challenge is used up only together with this, so an attempt that stopped before it can still go on.
    async fn keep_passkey(
        &self,
        session: &mut Session,
        (user, id): (&str, &str),
        email: &str,
    ) -> Result<(), Stop> {
        let input = self.input;
        let asked = input.challenge_id.as_deref().unwrap_or_default();
        let challenge = input.challenge.as_deref().unwrap_or_default();
        let asked = passkey_making::use_up(session, asked, challenge).await?;
        if asked != Some(Sort::Email.told(email)) {
            return Err(Unfit::Ambiguous.into());
        }
        let site = self.with.site.ok_or(Unfit::Invalid)?;
        let asked = Asked {
            challenge,
            origin: &site.origin,
            host: &site.host,
        };
        let external = input.external_id.as_deref();
        let new = webauthn_new::verify(input.response.as_ref(), asked, external);
        let new = webauthn::passed("webauthn.create", new).ok_or(Unfit::Invalid)?;
        let called = input.called.as_deref().unwrap_or_default();
        passkey_making::store(session, user, (id, called, &new)).await?;
        Ok(())
    }

    /// Registers whoever has the address, unless they are there: an earlier request may have done it.
    async fn register(&self, state: &State) -> Result<Authority, Stop> {
        let lets = self.link.lets(self.identity, Some(state)).await?;
        if lets.person.is_some() {
            return Ok(lets);
        }
        let since = state.registering_since.ok_or(Unfit::Ambiguous)?;
        let admission = self.with.reached.admission;
        let email = Sort::Email.told(&lets.email);
        let is_founder = admission.is_founder(&email).await?;
        let agreed = self.with.reached.registering;
        let agreed = agreed.brought(self.input.agreed.as_ref())?;
        let named = Named {
            agreed: agreed.map_err(not_registered)?,
            ..Named::only(reached::called(&lets.email))
        };
        let registered = self.identity.register_as(
            (Sort::Email, &lets.email),
            named,
            is_founder.then_some(since),
            Some(&state.binding.user),
        );
        match registered.await? {
            Ok(registered) if registered.user == state.binding.user => {}
            Ok(_) => return Err(Unfit::Conflict.into()),
            Err(refused) => return Err(not_registered(refused)),
        }
        let lets = self.link.lets(self.identity, Some(state)).await?;
        match lets.person {
            Some(_) => Ok(lets),
            None => Err(Unfit::Ambiguous.into()),
        }
    }

    async fn accept(&self, state: &State) -> Result<(), Stop> {
        let lets = || self.link.lets(self.identity, Some(state));
        if lets().await?.is_accepted {
            return Ok(());
        }
        let attempt = state.for_identity();
        if !self.identity.accept(&attempt, &self.link.hash).await? {
            return Err(Stop::NotInvited);
        }
        match lets().await?.is_accepted {
            true => Ok(()),
            false => Err(Unfit::Ambiguous.into()),
        }
    }

    async fn verify(&self, state: &State) -> Result<(), Stop> {
        let is_verified = |it: &Authority| it.person.as_ref().is_some_and(|it| it.is_verified);
        let lets = self.link.lets(self.identity, Some(state)).await?;
        if !is_verified(&lets) {
            let email = Sort::Email.told(&lets.email);
            let contact = (Sort::Email, email.as_str());
            self.identity.verify(&state.binding.user, contact).await?;
        }
        let now = self.link.lets(self.identity, Some(state)).await?;
        match is_verified(&now) {
            true => Ok(()),
            false => Err(Unfit::Ambiguous.into()),
        }
    }

    /// Has Identity know what they sign in with.
    async fn attach(&self, state: &State) -> Result<(), Stop> {
        let (user, id) = (&state.binding.user, &state.binding.credential);
        let lets = self.link.lets(self.identity, Some(state)).await?;
        let person = lets.person.as_ref().ok_or(Unfit::Ambiguous)?;
        match state.binding.kind {
            Kind::Passkey if person.passkeys.contains(id) => {}
            Kind::Passkey => self.identity.attach_passkey(user, id, false).await?,
            Kind::Password => match person.password.as_ref().filter(|own| !own.is_empty()) {
                Some(own) if own != id => return Err(Unfit::Conflict.into()),
                Some(_) => {}
                None => self.identity.attach_password(user, id, false).await?,
            },
        }
        Ok(())
    }

    /// The last step: a sign-in for the account they were invited to, once.
    async fn let_in(
        &mut self,
        state: &State,
        evidence: Evidence<'_>,
        proof: Option<&Stands>,
    ) -> Result<Answer, Stop> {
        let binding = &state.binding;
        let lets = self.link.lets(self.identity, Some(state)).await?;
        if lets.is_accepted && lets.is_link_over {
            return self.told().await;
        }
        let person = lets.person.as_ref();
        let is_so = person.is_some_and(|person| signs_in(person, binding));
        if !lets.is_accepted || !is_so || !is_kept(self.changes.db, binding).await? {
            return Err(Unfit::Ambiguous.into());
        }
        if self.changes.is_begun(&binding.session).await? {
            // What lets its owner in was told once, and is stored as a hash.
            self.complete(state).await?;
            return Ok(so_far(ACCEPTED, &binding.attempt));
        }
        let status = self.changes.status(&binding.user).await?;
        if is_unavailable(status.as_deref()) {
            return Err(Stop::Unavailable);
        }
        let ids = [&*binding.membership, &*binding.account];
        let memberships = [reached::member_of(ids, &binding.role)];
        let proven = Proven {
            evidence,
            method: binding.kind.name(),
            account: Some(&binding.account),
            destination: None,
            memberships: Some(&memberships),
        };
        let id = Some(binding.session.as_str());
        let given = self.changes.sign_in_as(self.lifetimes, proven, id).await?;
        self.complete(state).await?;
        let given = given.told();
        let mut told = match proof {
            Some(proof) => proof.told(given),
            None => given,
        };
        told["attemptId"] = json!(binding.attempt);
        told["invitationId"] = json!(binding.invitation);
        told["membershipId"] = json!(binding.membership);
        self.changes.commits.put_first(self.theirs);
        Ok(Answer::ok(told))
    }

    async fn told(&self) -> Result<Answer, Stop> {
        let told = lookup(self.changes.db, self.identity, self.input, &self.link).await?;
        told.ok_or_else(|| Unfit::Ambiguous.into())
    }

    /// Stores that the next step is done.
    async fn done(&mut self, state: &State) -> Result<State, Stop> {
        self.still().await?;
        let (next, step) = state.checkpoint()?;
        let stream = acceptance::stream(&state.binding.attempt);
        self.changes.quietly(&stream, state.version(), step).await?;
        Ok(next)
    }

    async fn complete(&mut self, state: &State) -> Result<(), Stop> {
        self.done(state).await?;
        let of = [Bind::Text(&state.binding.attempt)];
        rows::all(self.changes.db, OVER, &of).await?;
        Ok(())
    }

    /// Fails where the lock is lost, and keeps the server from ending what holds it for being idle.
    async fn still(&mut self) -> Result<(), Stop> {
        self.held.query(STILL, &[]).await?;
        Ok(())
    }
}

/// Whether the request is of the attempt as it began.
fn goes_on(input: &Input, binding: &Binding) -> bool {
    binding.invitation == input.invitation
        && binding.kind == input.kind()
        && binding.challenge_id == input.challenge_id
        && binding.external_id == input.external_id
}

/// `requireCurrentRegistrationConsent`: why what somebody brought does not count. They did not agree to what has to be
/// agreed to now, or were shown something else, or longer ago than it counts. It only spares them an attempt that
/// could not end. Identity still says whether it counts.
fn not_agreed(brought: Option<&Value>, asked: &[[&str; 3]], now: i64) -> Option<&'static str> {
    let brought = brought.filter(|it| is_said(it));
    let is_affirmed = brought.is_some_and(|it| it["affirmed"] == true);
    if !asked.is_empty() && !is_affirmed {
        return Some(UNAFFIRMED);
    }
    let shown = &brought?["resolution"];
    let is_fresh = match shown["resolvedAt"].as_str().map(time::parse) {
        Some(Parsed::Ms(at)) => (-AHEAD..=FRESH).contains(&(now - at)),
        _ => false,
    };
    let listed = shown["requirements"].as_array();
    let is_asked = listed.is_some_and(|listed| {
        let of = |one: &Value, text: &[&str; 3]| {
            let told = ["policyKey", "version", "href"].map(|name| one[name].as_str());
            told == text.map(Some)
        };
        listed.len() == asked.len() && listed.iter().zip(asked).all(|(one, text)| of(one, text))
    });
    (!is_fresh || !is_asked).then_some(EXPIRED)
}

fn terms_needed(code: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, code, TERMS_NEEDED)
}

fn not_registered(refused: Answer) -> Stop {
    if refused.status != StatusCode::BAD_REQUEST {
        return Stop::Unknown;
    }
    if registering::is_about_consent(&refused) {
        return Stop::Refused(refused);
    }
    reached::refused_by_identity(refused).map_or(Stop::Unknown, Stop::Refused)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b0e5f0a-1111-4222-8333-000000000001";

    fn binding(kind: Kind, credential: &str, challenge: Option<&str>) -> Binding {
        Binding {
            attempt: ID.into(),
            invitation: "ivt_1".into(),
            account: "acc_1".into(),
            role: "viewer".into(),
            invited: String::new(),
            user: "usr_1".into(),
            membership: "mbr_1".into(),
            credential: credential.into(),
            session: "ses_1".into(),
            kind,
            challenge_id: challenge.map(str::to_owned),
            external_id: None,
        }
    }

    #[test]
    fn whoever_is_not_let_in_is_told_to_ask_what_came_of_it() {
        let overtaken = Ended::Conflict("a".into());
        for (stop, status, code) in [
            (Unfit::Invalid.into(), 400, "invitation_attempt_invalid"),
            (Unfit::Conflict.into(), 409, "invitation_attempt_conflict"),
            (Unfit::Ambiguous.into(), 503, "invitation_attempt_ambiguous"),
            (Stop::NotInvited, 503, "invitation_attempt_ambiguous"),
            (Stop::Unknown, 503, "invitation_attempt_ambiguous"),
            (overtaken.into(), 503, "invitation_attempt_ambiguous"),
            (Ended::Over.into(), 401, "sign_in_ended"),
            (Stop::Unavailable, 403, "user_unavailable"),
            (
                Stop::Weak(Weakness::TooShort, true),
                400,
                "password_too_short",
            ),
        ] {
            let answer = stop.answer();
            assert_eq!(answer.status, status, "{code}");
            assert_eq!(answer.body["error"]["code"], code);
            let is_recovery = code.starts_with("invitation_");
            assert_eq!(answer.body["error"]["message"] == RECOVERY, is_recovery);
        }
    }

    #[test]
    fn only_what_identity_says_of_a_name_or_a_consent_is_told() {
        let of = |status, code: &str| not_registered(Answer::error(status, code, "why"));
        for code in ["text_unsafe_link", "registration_consent_superseded"] {
            assert!(matches!(
                of(StatusCode::BAD_REQUEST, code),
                Stop::Refused(_)
            ));
            assert!(matches!(of(StatusCode::CONFLICT, code), Stop::Unknown));
        }
        let other = "registration_operation_contact_required";
        assert!(matches!(of(StatusCode::BAD_REQUEST, other), Stop::Unknown));
    }

    #[test]
    fn what_was_shown_has_to_be_what_is_asked_now() {
        const NOW: i64 = 1_767_323_045_678;
        let at = |ago| time::iso(NOW - ago).unwrap();
        let of = |at: Value, texts: Value| json!({ "resolution": { "requirements": texts, "resolvedAt": at } });
        let shown = |texts: Value| of(json!(at(0)), texts);
        let since = |ago| of(json!(at(ago)), json!([]));
        for (brought, is_old) in [
            (None, false),
            (Some(json!(null)), false),
            (Some(json!("")), false),
            (Some(json!(false)), false),
            (Some(shown(json!([]))), false),
            (Some(shown(json!([{ "policyKey": "terms" }]))), true),
            (Some(shown(json!({}))), true),
            (Some(json!({ "resolution": null })), true),
            (Some(json!({})), true),
            (Some(json!([])), true),
            (Some(json!("agreed")), true),
            (Some(since(FRESH)), false),
            (Some(since(FRESH + 1)), true),
            (Some(since(-AHEAD)), false),
            (Some(since(-AHEAD - 1)), true),
            (Some(of(Value::Null, json!([]))), true),
            (Some(of(json!(""), json!([]))), true),
            (Some(of(json!("soon"), json!([]))), true),
            (Some(of(json!(NOW), json!([]))), true),
        ] {
            let told = not_agreed(brought.as_ref(), &[], NOW);
            assert_eq!(told, is_old.then_some(EXPIRED), "{brought:?}");
        }
        for code in [EXPIRED, UNAFFIRMED] {
            let told = terms_needed(code);
            assert_eq!(told.status, StatusCode::BAD_REQUEST);
            assert!(registering::is_about_consent(&told));
            assert_eq!(told.body["error"]["message"], TERMS_NEEDED);
        }
    }

    #[test]
    fn what_has_to_be_agreed_to_is_agreed_to_as_it_is_asked_for() {
        const NOW: i64 = 1_767_323_045_678;
        const ASKED: [[&str; 3]; 2] = [["terms", "v3", "/terms"], ["privacy", "v2", "/privacy"]];
        let listed = |asked: &[[&str; 3]]| {
            let each = asked.iter();
            let each = each.map(
                |[key, version, href]| json!({ "policyKey": key, "version": version, "href": href }),
            );
            Value::Array(each.collect())
        };
        let brought = |ago: i64, texts: Value, affirmed: Value| {
            let at = time::iso(NOW - ago).unwrap();
            let shown = json!({ "requirements": texts, "resolvedAt": at });
            Some(json!({ "resolution": shown, "affirmed": affirmed }))
        };
        let (yes, all) = (json!(true), listed(&ASKED));
        let turned = listed(&[ASKED[1], ASKED[0]]);
        let other = listed(&[["terms", "v2", "/terms"], ASKED[1]]);
        let elsewhere = listed(&[["terms", "v3", "/elsewhere"], ASKED[1]]);
        for (brought, code) in [
            (brought(0, all.clone(), yes.clone()), None),
            (brought(0, all.clone(), json!(false)), Some(UNAFFIRMED)),
            (brought(0, all.clone(), json!("true")), Some(UNAFFIRMED)),
            (brought(0, all.clone(), Value::Null), Some(UNAFFIRMED)),
            (None, Some(UNAFFIRMED)),
            (Some(Value::Null), Some(UNAFFIRMED)),
            (Some(json!("agreed")), Some(UNAFFIRMED)),
            (brought(FRESH + 1, all.clone(), yes.clone()), Some(EXPIRED)),
            (brought(0, listed(&[]), yes.clone()), Some(EXPIRED)),
            (brought(0, listed(&ASKED[..1]), yes.clone()), Some(EXPIRED)),
            (brought(0, turned, yes.clone()), Some(EXPIRED)),
            (brought(0, other, yes.clone()), Some(EXPIRED)),
            (brought(0, elsewhere, yes.clone()), Some(EXPIRED)),
            (brought(0, Value::Null, yes.clone()), Some(EXPIRED)),
        ] {
            let told = not_agreed(brought.as_ref(), &ASKED, NOW);
            assert_eq!(told, code, "{brought:?}");
        }
    }

    #[test]
    fn an_attempt_is_gone_on_with_as_it_began() {
        let input = |more: &Value| {
            let mut body = json!({ "attemptId": ID, "invitationId": "ivt_1", "token": "a" });
            let more = more.as_object().unwrap().clone();
            body.as_object_mut().unwrap().extend(more);
            Input::read(&body, Some(ID)).ok().unwrap()
        };
        let password = binding(Kind::Password, "crd_1", None);
        let passkey = |challenge| binding(Kind::Passkey, "crd_1", Some(challenge));
        let sent = json!({ "challengeId": "cmd_1" });
        assert!(goes_on(&input(&json!({ "password": "b" })), &password));
        assert!(goes_on(&input(&sent), &passkey("cmd_1")));
        for (other, binding) in [
            (json!({ "invitationId": "ivt_2" }), &password),
            (json!({ "challengeId": "" }), &password),
            (json!({ "externalCredentialId": "a" }), &password),
            (sent, &passkey("cmd_2")),
            (json!({}), &passkey("cmd_1")),
        ] {
            assert!(!goes_on(&input(&other), binding), "{other}");
        }
    }

    #[test]
    fn both_contexts_agree_on_what_signs_them_in() {
        let person = |way: &str| Person {
            id: "usr_1".into(),
            ways: [way.to_owned()].into(),
            password: Some("crd_1".into()),
            passkeys: ["crd_2".to_owned()].into(),
            is_verified: true,
        };
        for (way, kind, id, is_so) in [
            ("password", Kind::Password, "crd_1", true),
            ("passkey", Kind::Passkey, "crd_2", true),
            ("passkey", Kind::Password, "crd_1", false),
            ("password", Kind::Password, "crd_2", false),
            ("passkey", Kind::Passkey, "crd_1", false),
        ] {
            assert_eq!(signs_in(&person(way), &binding(kind, id, None)), is_so);
        }
    }
}

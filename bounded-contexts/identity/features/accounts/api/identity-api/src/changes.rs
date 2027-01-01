//! A change made with a key, so that a caller who lost the answer can ask again, or ask what came of
//! it: `account-management/api/runtime.ts`. README.md says what each of them is answered.
//!
//! The receipt and what it is about are stored in one transaction, so there is never one without the
//! other. Before a stored receipt is answered from, it is proved by the history it is about.

use crate::{
    NAME,
    address_checks::{self, Asked},
    api_key_changes::{self as keys, Secret},
    attempts::{
        Action, Binding, Current, DECISION, IS_USUAL, Key, MOST, Proof, RECEIPT, Receipt, Request,
        Unproved,
    },
    closing, consents,
    fences::{self, Unsure},
    members::{self, Member},
    owners::{self, Asker, Kind, Needed, Owner, Refused},
    shapes, uncached,
};
use chase_sets_api_mounts::{Acting, Answer, Caller, Commits, coerce};
use chase_sets_easypost::{
    EasyPost,
    choice::{Decision, Verdict},
};
use chase_sets_event_store::{
    AppendIdentified, Context, DbError, Expected, Identified, NewEvent, Pool, Recorded, Session,
    StoreError, Stored, Trace, Type, append_identified, create_id, read_stream, read_to_head,
};
use chase_sets_owner_writes::Failure;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

const LIMITS: &str = "SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '5s'";
/// What two changes that depend on the same account hold in turn: `lockEligibilityScopes`.
const SCOPE: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 7168))";
/// What is written after it can be taken back while what is held stays held.
pub const KEEP: &str = "SAVEPOINT identity_owner_work";
pub const TAKE_BACK: &str = "ROLLBACK TO SAVEPOINT identity_owner_work";

/// What came of an attempt.
#[derive(Clone, Debug)]
#[cfg_attr(test, derive(PartialEq))]
pub enum Outcome {
    Committed(Committed),
    /// It changed nothing, and this is how what it was about is now.
    Conflict(&'static str, Current),
    /// Nothing of it is stored.
    NotRecorded,
    /// The request is none that could be made. Nothing was written.
    Invalid,
    /// A field has to say something. Nothing was written.
    Missing(Needed),
    /// The name everybody sees may not be this one. Nothing was written.
    Unsafe(&'static str),
    /// The address is better written another way, which this is. Nothing was written.
    Suggested(Value),
    /// Nothing can be delivered there. Nothing was written.
    Undeliverable,
    Forbidden,
    /// It may have happened. The caller can ask with the same key.
    Unknown,
}

#[derive(Clone, Debug)]
#[cfg_attr(test, derive(PartialEq))]
pub struct Committed {
    /// Whether this request did it, and not an earlier one with the same key.
    is_new: bool,
    hash: String,
    receipt: Value,
    current: Current,
    /// None where the page would not show what was made.
    destination: Option<String>,
    made: Made,
}

/// The secret of a key, if one was made.
#[derive(Clone, Debug)]
#[cfg_attr(test, derive(PartialEq))]
enum Made {
    None,
    Now(Secret),
    /// Nobody can tell it any more.
    Earlier,
}

impl Outcome {
    /// `submitAccountManagement`
    pub fn of_a_change(self) -> Answer {
        let status = match &self {
            Self::Committed(_) => StatusCode::OK,
            Self::Conflict(..) => StatusCode::CONFLICT,
            Self::NotRecorded
            | Self::Invalid
            | Self::Missing(_)
            | Self::Unsafe(_)
            | Self::Suggested(_)
            | Self::Undeliverable => StatusCode::BAD_REQUEST,
            Self::Unknown => StatusCode::SERVICE_UNAVAILABLE,
            Self::Forbidden => {
                let told = json!({ "outcome": "not-recorded", "code": "authorization_forbidden" });
                return Answer::new(StatusCode::FORBIDDEN, told);
            }
        };
        uncached(Answer::new(status, self.json()))
    }

    /// Of what an earlier request did. Whatever it is, it is told.
    pub fn of_a_look(self) -> Answer {
        uncached(Answer::ok(self.json()))
    }

    fn json(self) -> Value {
        match self {
            Self::Committed(told) => told.json(),
            Self::Conflict(code, current) => {
                json!({ "outcome": "conflict", "code": code, "current": current.json() })
            }
            Self::NotRecorded | Self::Forbidden => {
                json!({ "outcome": "not-recorded", "code": "not-recorded" })
            }
            Self::Invalid => json!({ "outcome": "not-recorded", "code": "validation-failed" }),
            Self::Missing(needed) => missing(needed),
            Self::Unsafe(why) => json!({ "error": { "code": why } }),
            Self::Suggested(address) => json!({
                "outcome": "not-recorded",
                "code": "address-standardization-suggested",
                "suggestedAddress": address,
            }),
            Self::Undeliverable => {
                json!({ "outcome": "not-recorded", "code": "shipping-address-undeliverable" })
            }
            Self::Unknown => json!({ "outcome": "indeterminate", "code": "INDETERMINATE" }),
        }
    }
}

/// Why a transaction ended without an outcome.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stop {
    /// Another writer was first, or held on to what this one needs.
    Overtaken,
    Forbidden,
    /// It cannot be done to what is there.
    Conflict(&'static str),
    Missing(Needed),
    Unsafe(&'static str),
    Unknown,
    /// Others still hold grants that rest on what it changes. That they are closing is kept.
    Closing,
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            _ => Self::Unknown,
        }
    }
}

/// Of a statement that is no part of an append or the read of a history.
impl From<DbError> for Stop {
    fn from(_: DbError) -> Self {
        Self::Unknown
    }
}

/// Of what is owed to others before a change. Every error of an epoch is a conflict: `ConfigurationEpochError`.
impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Db(_) => Self::Unknown,
            _ => Self::Overtaken,
        }
    }
}

impl From<owners::Invalid> for Stop {
    fn from(_: owners::Invalid) -> Self {
        Self::Unknown
    }
}

impl From<Unsure> for Stop {
    fn from(_: Unsure) -> Self {
        Self::Unknown
    }
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        match refused {
            Refused::State => Self::Conflict("owner-state-conflict"),
            Refused::Over => Self::Conflict("conflict"),
            Refused::Forbidden => Self::Forbidden,
            Refused::Missing(needed) => Self::Missing(needed),
            Refused::Unsafe(why) => Self::Unsafe(why),
            Refused::Unsure => Self::Unknown,
        }
    }
}

impl From<Unproved> for Stop {
    fn from(unproved: Unproved) -> Self {
        match unproved {
            Unproved::Another => Self::Forbidden,
            Unproved::Damaged => Self::Unknown,
        }
    }
}

/// Whoever asks, with their database and that of who is given grants that rest on it.
pub struct Changes<'a> {
    db: &'a Pool,
    marketplace: &'a Pool,
    /// Who knows whether mail can be delivered to an address. Only a change that says one needs it.
    easypost: Option<&'a EasyPost>,
    caller: &'a Caller,
    role: &'a str,
    is_admin: bool,
    context: Context,
}

/// One attempt of theirs.
#[derive(Clone, Copy)]
struct Attempt<'a> {
    action: Action,
    target: Option<&'a str>,
    /// The stream that holds its receipt.
    stream: &'a str,
    /// What it is about: the target, or what the attempt makes.
    id: &'a str,
}

/// What one transaction is to do.
#[derive(Clone, Copy)]
struct Plan<'a> {
    attempt: Attempt<'a>,
    request: &'a Request,
    /// The stream of what is changed, and how many events it had when it was looked at first.
    owner: &'a str,
    seen: usize,
    /// What is held meanwhile.
    scope: Option<&'a Value>,
    /// The address of a change that says one.
    place: Option<&'a Asked>,
}

impl<'a> Changes<'a> {
    pub fn by(
        db: &'a Pool,
        marketplace: &'a Pool,
        easypost: Option<&'a EasyPost>,
        caller: &'a Caller,
        acting: Option<&'a Acting>,
        trace: Option<Trace>,
    ) -> Self {
        Self {
            db,
            marketplace,
            easypost,
            caller,
            role: acting.map_or("", |acting| &acting.role_key),
            is_admin: acting.is_some_and(Acting::is_platform_admin),
            context: context(caller, trace),
        }
    }

    fn binding(&self) -> Binding<'_> {
        Binding {
            tenant: &self.caller.tenant_id,
            user: &self.caller.user_id,
            account: &self.caller.account_id,
        }
    }

    /// The id of what is changed: `ownerForRequest`. Of people that is the caller, and a request for
    /// somebody else is refused once it is known whether the key was used before.
    fn owner<'b>(&'b self, attempt: Attempt<'b>) -> &'b str {
        match attempt.action.kind() {
            Kind::User => &self.caller.user_id,
            Kind::Invitation | Kind::Consent | Kind::Membership | Kind::ApiKey => attempt.id,
            Kind::Account | Kind::Book => &self.caller.account_id,
        }
    }

    /// `assertMutationPermission`
    fn may(&self, action: Action) -> bool {
        let needed = action.permission();
        needed.is_none_or(|permission| self.caller.may(permission))
    }

    /// `assertOwnerAuthorization`. The request is none where only what it did is looked up.
    fn authorize(
        &self,
        attempt: Attempt<'_>,
        owner: &Owner,
        request: Option<&Request>,
    ) -> Result<(), Stop> {
        let account = self.caller.account_id.as_str();
        let is_theirs = match owner {
            Owner::User(_) => attempt.id == self.caller.user_id,
            Owner::Invitation(_) | Owner::Membership(_) => {
                owner.account().is_none_or(|of| of == account)
            }
            Owner::Account(_) => attempt.id == account,
            Owner::Book(_) => true,
            Owner::Consent(consent) => consent.is_of(self.caller, self.is_admin),
            Owner::ApiKey(key) => key.user().is_none_or(|of| of == self.caller.user_id),
        };
        let is_own = |name: &str, own: &str| {
            let named = request.and_then(|request| request.fields.get(name));
            named.is_none_or(|named| named.as_str() == Some(own))
        };
        let is_for_theirs = is_own("accountId", account) && is_own("userId", &self.caller.user_id);
        (is_theirs && is_for_theirs)
            .then_some(())
            .ok_or(Stop::Forbidden)
    }

    fn told(&self, attempt: Attempt<'_>, history: &[Recorded]) -> Result<Owner, owners::Invalid> {
        let (kind, tenant) = (attempt.action.kind(), &self.caller.tenant_id);
        Owner::told(kind, self.owner(attempt), tenant, history)
    }

    /// `submit`
    pub async fn make(
        &self,
        action: Action,
        target: Option<&str>,
        body: &Value,
        key: &Key,
        commits: &Commits,
    ) -> Outcome {
        let Some(request) = Request::read(action, target, body) else {
            return Outcome::Invalid;
        };
        if !self.may(action) {
            return Outcome::Forbidden;
        }
        let Some(stream) = self.binding().stream(key) else {
            return Outcome::Unknown;
        };
        let id = target.map_or_else(|| action.made(&stream), str::to_owned);
        let attempt = Attempt {
            action,
            target,
            stream: &stream,
            id: &id,
        };
        match self.write(attempt, &request, commits).await {
            Ok(outcome) => outcome,
            Err(Stop::Overtaken | Stop::Closing) => match self.recorded(attempt).await {
                Ok(Some(told)) => told.of_request(&request.hash),
                _ => {
                    self.conflict(attempt, &request, "owner-version-conflict")
                        .await
                }
            },
            Err(Stop::Conflict(code)) => self.conflict(attempt, &request, code).await,
            Err(Stop::Missing(needed)) => Outcome::Missing(needed),
            Err(Stop::Unsafe(why)) => Outcome::Unsafe(why),
            Err(Stop::Forbidden) => Outcome::Forbidden,
            Err(Stop::Unknown) => Outcome::Unknown,
        }
    }

    /// `lookup`
    pub async fn look(&self, action: Action, target: Option<&str>, key: &Key) -> Outcome {
        if !self.may(action) {
            return Outcome::NotRecorded;
        }
        let Some(stream) = self.binding().stream(key) else {
            return Outcome::Unknown;
        };
        let id = target.map_or_else(|| action.made(&stream), str::to_owned);
        let attempt = Attempt {
            action,
            target,
            stream: &stream,
            id: &id,
        };
        match self.recorded(attempt).await {
            Ok(Some(told)) => Outcome::Committed(told),
            Ok(None) | Err(Stop::Forbidden) => Outcome::NotRecorded,
            Err(_) => Outcome::Unknown,
        }
    }

    async fn write(
        &self,
        attempt: Attempt<'_>,
        request: &Request,
        commits: &Commits,
    ) -> Result<Outcome, Stop> {
        let owner = attempt.action.kind().stream(self.owner(attempt));
        // What the change is decided on. Whoever changes it from here on was first.
        let seen = read_stream(&mut self.db.session().await?, &owner, MOST).await;
        let seen = seen.map_err(|_| Stop::Unknown)?;
        let scope = self.scope(attempt.action, &seen)?;
        let place = if attempt.action.says_where() {
            match self.placed(attempt, request, seen.len()).await? {
                Ok(asked) => Some(asked),
                Err(outcome) => return Ok(outcome),
            }
        } else {
            None
        };
        let plan = Plan {
            attempt,
            request,
            owner: &owner,
            seen: seen.len(),
            scope: scope.as_ref(),
            place: place.as_ref(),
        };
        let try_once = || self.try_once(plan);
        let mut tried = try_once().await;
        if matches!(tried, Err(Stop::Closing)) {
            let key = closing::key(attempt.action.kind(), attempt.id);
            let closure = closing::drive(self.db, self.marketplace, &key).await?;
            if !closure.pending.is_empty() {
                return Err(Stop::Closing);
            }
            tried = try_once().await;
        }
        let (outcome, stored) = tried?;
        for stored in &stored {
            commits.record(NAME, stored);
        }
        Ok(outcome)
    }

    /// The address somebody wants kept and what the carrier says of it, or the answer there is already. The
    /// carrier is asked before the transaction, and only for a change that could be made now.
    async fn placed(
        &self,
        attempt: Attempt<'_>,
        request: &Request,
        seen: usize,
    ) -> Result<Result<Asked, Outcome>, Stop> {
        if let Some(told) = self.recorded(attempt).await? {
            return Ok(Err(told.of_request(&request.hash)));
        }
        let current = self.current(attempt, request).await?;
        if current.version != seen as i64 {
            let conflict = Outcome::Conflict("owner-version-conflict", current);
            return Ok(Err(conflict));
        }
        let address = address_checks::address(|name| match (name, request.text(name)) {
            ("country", "") => "US".into(),
            (_, text) => text.into(),
        });
        let address = address_checks::normal(&address).map_err(Stop::Missing)?;
        let decision = Decision::named(request.text(DECISION));
        let easypost = self.easypost.ok_or(Stop::Unknown)?;
        Ok(
            match address_checks::check(easypost, address, decision).await {
                Verdict::Undeliverable => Err(Outcome::Undeliverable),
                Verdict::Choice(suggested) => {
                    let suggested = suggested.json();
                    if !shapes::place(&suggested) {
                        return Err(Stop::Unknown);
                    }
                    Err(Outcome::Suggested(suggested))
                }
                Verdict::Accepted(checked) => Ok(Asked {
                    label: Some(request.text("label").to_owned()),
                    checked,
                    is_usual: request.fields.get(IS_USUAL) == Some(&Value::Bool(true)),
                }),
            },
        )
    }

    /// One transaction, and what it stored. When others have to be asked first it leaves only that.
    async fn try_once(&self, plan: Plan<'_>) -> Result<(Outcome, Vec<Vec<Stored>>), Stop> {
        let mut session = self.db.session().await?;
        begin(&mut session).await?;
        let made = self.decide(&mut session, plan).await;
        if !matches!(made, Err(Stop::Closing)) {
            return finish(&mut session, made).await;
        }
        let begun = self.begin_closing(&mut session, plan.attempt).await;
        finish(&mut session, begun).await?;
        Err(Stop::Closing)
    }

    async fn begin_closing(&self, session: &mut Session, attempt: Attempt<'_>) -> Result<(), Stop> {
        session.batch(TAKE_BACK).await?;
        let key = closing::key(attempt.action.kind(), attempt.id);
        Ok(closing::begin(self.db, session, &key).await?)
    }

    async fn decide(
        &self,
        session: &mut Session,
        plan: Plan<'_>,
    ) -> Result<(Outcome, Vec<Vec<Stored>>), Stop> {
        let Plan {
            attempt,
            request,
            owner,
            seen,
            scope,
            place,
        } = plan;
        if let Some(scope) = scope {
            hold(session, scope).await?;
        }
        session.batch(KEEP).await?;
        let earlier = read_to_head(session, attempt.stream, MOST).await?;
        if !earlier.is_empty() {
            let told = self.proved(session, attempt, &earlier).await?;
            return Ok((told.of_request(&request.hash), Vec::new()));
        }
        let history = read_to_head(session, owner, MOST).await?;
        let mut found = self.told(attempt, &history)?;
        self.authorize(attempt, &found, Some(request))?;
        let prior = history.len() as i64;
        if history.len() != seen {
            let current = found.current(attempt.id, prior);
            let conflict = Outcome::Conflict("owner-version-conflict", current);
            return Ok((conflict, Vec::new()));
        }
        // What depends on the account is done while that stays as it is.
        let account = match &found {
            Owner::Membership(member) => Some(self.member(session, member, request).await?),
            _ if attempt.action == Action::CreateInvitation => {
                let account = self.account(session).await?;
                Some(account.ok_or(Stop::Conflict("conflict"))?)
            }
            _ => None,
        };
        if attempt.action == Action::Withdraw {
            is_current(session, attempt.id, &history).await?;
        }
        let asker = Asker {
            user: &self.caller.user_id,
            account: &self.caller.account_id,
            role: self.role,
            now: now() as i64,
        };
        let (change, secret) = match (&found, place) {
            (Owner::ApiKey(key), _) => key.changed(attempt.id, request, asker)?,
            (Owner::Book(book), Some(place)) => {
                let (account, id, now) = (asker.account, attempt.id, asker.now);
                let change = if attempt.action == Action::CreateAddress {
                    Some(book.added(account, id, place, now)?)
                } else {
                    let updated = book.updated(account, id, place, now)?;
                    (!book.is_so(id, &updated)?).then_some(updated)
                };
                (change.into_iter().collect(), None)
            }
            (found, _) => {
                let change = found.change(attempt.id, request, asker)?;
                (change.into_iter().collect(), None)
            }
        };
        let (mut events, mut changed) = (Vec::new(), Vec::new());
        for event in change {
            let by = &self.caller.user_id;
            found.take(self.owner(attempt), event.kind, &event.payload, by)?;
            let proof = Proof::new(event.kind, &event.payload);
            changed.push(Identified {
                id: proof.id.clone(),
                event,
            });
            events.push(proof);
        }
        let version = prior + changed.len() as i64;
        if version > MOST as i64 {
            return Err(Stop::Unknown);
        }
        let receipt = Receipt {
            hash: request.hash.clone(),
            owner: owner.to_owned(),
            category: attempt.action.kind().name().to_owned(),
            prior,
            events,
            result: found.current(attempt.id, version),
        };
        let told = receipt.json(attempt.action, attempt.target, self.binding());
        let recorded = [Identified {
            id: create_id("evt"),
            event: NewEvent {
                kind: RECEIPT,
                payload: told.clone(),
                metadata: Value::Null,
            },
        }];
        let mut appends = vec![
            AppendIdentified {
                stream: attempt.stream,
                expected: Expected::Version(0),
                context: &self.context,
                events: &recorded,
            },
            AppendIdentified {
                stream: owner,
                expected: Expected::Version(prior),
                context: &self.context,
                events: &changed,
            },
        ];
        if let Some(Held {
            stream, version, ..
        }) = &account
        {
            appends.push(AppendIdentified {
                stream,
                expected: Expected::Version(*version),
                context: &self.context,
                events: &[],
            });
        }
        let mut kinds = changed.iter().map(|change| change.event.kind);
        if kinds.any(|kind| closing::ENDING.contains(&kind)) {
            let key = closing::key(attempt.action.kind(), attempt.id);
            if !closing::close(self.db, session, &key).await? {
                return Err(Stop::Closing);
            }
        }
        let stored = append_identified(session, &appends).await?;
        match &secret {
            Some(secret) => {
                let user = &self.caller.user_id;
                if !keys::keep(session, attempt.id, user, secret, version).await? {
                    return Err(Stop::Unknown);
                }
            }
            None if attempt.action == Action::RevokeApiKey => {
                keys::forget(session, attempt.id).await?;
            }
            None => {}
        }
        let last = stored.get(1).and_then(|events| events.last());
        let last = last.or(history.last().map(|recorded| &recorded.event));
        let outcome = Outcome::Committed(Committed {
            is_new: true,
            hash: receipt.hash,
            receipt: told,
            current: receipt.result,
            destination: destination(attempt.action, last),
            made: secret.map_or(Made::None, Made::Now),
        });
        Ok((outcome, stored))
    }

    /// What is held, so that nobody else changes what depends on it until the transaction ends:
    /// `eligibilityScopeKeys`. For a consent that is whom it is for and to which policy, which has to be known.
    fn scope(&self, action: Action, seen: &[Stored]) -> Result<Option<Value>, Stop> {
        let (tenant, account) = (&self.caller.tenant_id, &self.caller.account_id);
        if action == Action::Withdraw {
            let mut events = seen.iter();
            let recorded = events.find(|event| event.kind == consents::RECORDED);
            let about = recorded.and_then(|event| consents::about(&event.payload));
            return Ok(Some(consent_scope(tenant, about.ok_or(Stop::Unknown)?)));
        }
        if action.kind() == Kind::Membership {
            let mut events = seen.iter();
            let granted = events.find(|event| event.kind == members::GRANTED);
            let account = granted.and_then(|event| members::account_of(&event.payload));
            let account = account.ok_or(Stop::Unknown)?;
            return Ok(Some(account_scope(tenant, account)));
        }
        let scope = || account_scope(tenant, account);
        Ok(action.holds_account().then(scope))
    }

    /// The caller's account, when there is such an account: `assertNewEligibility`.
    async fn account(&self, session: &mut Session) -> Result<Option<Held>, Stop> {
        let account = self.caller.account_id.as_str();
        let stream = format!("identity.account-{account}");
        let history = read_to_head(session, &stream, MOST).await?;
        let status = owners::account(account, &self.caller.tenant_id, &history)?;
        Ok(status.map(|status| Held {
            stream,
            version: history.len() as i64,
            status,
        }))
    }

    /// The account of a member the caller may change, whom it can also do without. The last owner of one that
    /// is not closed stays.
    async fn member(
        &self,
        session: &mut Session,
        member: &Member,
        request: &Request,
    ) -> Result<Held, Stop> {
        let is_theirs = member.account() == Some(self.caller.account_id.as_str());
        if !is_theirs || !member.is_under(self.role) {
            return Err(Stop::Forbidden);
        }
        let account = self.account(session).await?.ok_or(Stop::Unknown)?;
        if member.is_owner_lost_by(request)
            && account.status != "closed"
            && fences::owners_of(session, &self.caller.account_id).await? <= 1
        {
            return Err(Stop::Conflict("last-active-owner"));
        }
        Ok(account)
    }

    /// What is stored of an attempt, or that nothing is.
    async fn recorded(&self, attempt: Attempt<'_>) -> Result<Option<Committed>, Stop> {
        let mut session = self.db.session().await?;
        begin(&mut session).await?;
        let told = self.earlier(&mut session, attempt).await;
        finish(&mut session, told).await
    }

    async fn earlier(
        &self,
        session: &mut Session,
        attempt: Attempt<'_>,
    ) -> Result<Option<Committed>, Stop> {
        let earlier = read_to_head(session, attempt.stream, MOST).await?;
        if earlier.is_empty() {
            return Ok(None);
        }
        self.proved(session, attempt, &earlier).await.map(Some)
    }

    /// `historicalResult`
    async fn proved(
        &self,
        session: &mut Session,
        attempt: Attempt<'_>,
        earlier: &[Recorded],
    ) -> Result<Committed, Stop> {
        let kind = attempt.action.kind();
        let receipt = Receipt::read(earlier, attempt.action, attempt.target, self.binding())?;
        let is_of_owner = receipt.owner == kind.stream(self.owner(attempt))
            && receipt.category == kind.name()
            && receipt.result.id == attempt.id;
        if !is_of_owner {
            return Err(Stop::Unknown);
        }
        let history = read_to_head(session, &receipt.owner, MOST).await?;
        let found = self.told(attempt, &history)?;
        self.authorize(attempt, &found, None)?;
        let (prior, committed) = (receipt.prior as usize, receipt.committed() as usize);
        let until = history.get(..committed).ok_or(Stop::Unknown)?;
        let stored = &until[prior..];
        let is_proved = stored.len() == receipt.events.len()
            && stored
                .iter()
                .zip(&receipt.events)
                .all(|(stored, proof)| proof.is_of(stored))
            && self
                .told(attempt, until)?
                .current(attempt.id, receipt.committed())
                == receipt.result;
        if !is_proved {
            return Err(Stop::Unknown);
        }
        Ok(Committed {
            is_new: false,
            hash: receipt.hash,
            receipt: earlier[0].event.payload.clone(),
            current: found.current(attempt.id, history.len() as i64),
            destination: destination(
                attempt.action,
                history.last().map(|recorded| &recorded.event),
            ),
            made: if attempt.action.makes_a_secret() {
                Made::Earlier
            } else {
                Made::None
            },
        })
    }

    /// `conflictResult`
    async fn conflict(
        &self,
        attempt: Attempt<'_>,
        request: &Request,
        code: &'static str,
    ) -> Outcome {
        self.current(attempt, request)
            .await
            .map_or(Outcome::Unknown, |current| Outcome::Conflict(code, current))
    }

    async fn current(&self, attempt: Attempt<'_>, request: &Request) -> Result<Current, Stop> {
        let mut session = self.db.session().await?;
        begin(&mut session).await?;
        let owner = attempt.action.kind().stream(self.owner(attempt));
        let history = read_to_head(&mut session, &owner, MOST).await;
        let current = history.map_err(Stop::from).and_then(|history| {
            let found = self.told(attempt, &history)?;
            self.authorize(attempt, &found, Some(request))?;
            Ok(found.current(attempt.id, history.len() as i64))
        });
        finish(&mut session, current).await
    }
}

/// An account that has to be at this version still when a change is stored.
struct Held {
    stream: String,
    version: i64,
    status: &'static str,
}

impl Committed {
    fn json(self) -> Value {
        let mut told = json!({
            "outcome": "committed",
            "newlyCommitted": self.is_new,
            "receipt": self.receipt,
            "current": self.current.json(),
        });
        if let Some(destination) = self.destination {
            told["destination"] = destination.into();
        }
        match self.made {
            Made::None => {}
            Made::Now(secret) => told["secret"] = secret.told().into(),
            Made::Earlier => told["secretState"] = "committed-secret-unrecoverable".into(),
        }
        told
    }

    /// To a request, which may be another one than the key was first sent with.
    fn of_request(self, hash: &str) -> Outcome {
        if self.hash == hash {
            Outcome::Committed(self)
        } else {
            Outcome::Conflict("attempt-hash-conflict", self.current)
        }
    }
}

/// Whether a consent is the one that counts now: `assertNewEligibility`.
async fn is_current(session: &mut Session, id: &str, history: &[Recorded]) -> Result<(), Stop> {
    let recorded = history.first().map(|recorded| &recorded.event.payload);
    let about = recorded.and_then(consents::about).ok_or(Stop::Unknown)?;
    let account = recorded.and_then(|recorded| recorded["accountId"].as_str());
    let account = account.ok_or(Stop::Unknown)?;
    let told = fences::current_consent(session, about, account).await?;
    match told.as_slice() {
        [current] if current == id => Ok(()),
        [_] => Err(Stop::Conflict("current-consent")),
        _ => Err(Stop::Unknown),
    }
}

/// Whose events those of a request are.
pub fn context(caller: &Caller, trace: Option<Trace>) -> Context {
    Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace,
    }
}

/// That a field has to say something.
pub fn missing((field, message): Needed) -> Value {
    json!({ "error": {
        "code": "validation_failed",
        "message": message,
        "details": [{ "field": field, "code": "required", "message": message }],
    } })
}

/// What is held while something changes that depends on an account.
pub fn account_scope(tenant: &str, account: &str) -> Value {
    json!([NAME, tenant, "account", account])
}

/// And while a consent is taken back, for whom and to which policy it is.
pub fn consent_scope(tenant: &str, [sort, subject, policy]: [&str; 3]) -> Value {
    json!([NAME, tenant, "consent", sort, subject, policy])
}

pub async fn begin(session: &mut Session) -> Result<(), DbError> {
    session.begin().await?;
    session.batch(LIMITS).await?;
    Ok(())
}

/// Until the transaction ends nobody else who holds the same goes on: `lockEligibilityScopes`.
pub async fn hold(session: &mut Session, scope: &Value) -> Result<(), DbError> {
    hold_text(session, &js::stringify(scope)).await
}

/// The same of something that is named by a text.
pub async fn hold_text(session: &mut Session, scope: &str) -> Result<(), DbError> {
    session.query(SCOPE, &[(&scope, Type::TEXT)]).await?;
    Ok(())
}

/// Commits what went well, and takes back the rest.
pub async fn finish<T>(session: &mut Session, done: Result<T, Stop>) -> Result<T, Stop> {
    match done {
        Ok(done) => {
            session.commit().await?;
            Ok(done)
        }
        Err(stop) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(stop)
        }
    }
}

/// `ownerReadDestination`: where the caller sees it, and what that page has to wait for.
fn destination(action: Action, last: Option<&Stored>) -> Option<String> {
    let is_shown = !action.makes_a_secret();
    is_shown.then(|| destination_at(action.kind(), last, now()))
}

pub fn now() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.map_or(0, |since| since.as_millis() as u64)
}

fn destination_at(kind: Kind, last: Option<&Stored>, now: u64) -> String {
    let page = kind.page();
    let Some(last) = last else {
        return page.to_owned();
    };
    let written = json!({
        "observedAtMs": now,
        "sources": [{
            "sourceContextName": NAME,
            "maxGlobalPosition": last.position.to_string(),
            "eventIds": [last.id],
        }],
    });
    let written = coerce::encode_uri_component(&js::stringify(&written));
    // Encoded once more as a value of the query. Of what is left only the escapes need it.
    format!("{page}?afterWrite={}", written.replace('%', "%25"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn current(version: i64) -> Current {
        Current {
            id: "usr_1".into(),
            version,
            status: "active",
        }
    }

    fn committed() -> Committed {
        Committed {
            is_new: true,
            hash: "a".into(),
            receipt: json!({ "schemaVersion": 1 }),
            current: current(3),
            destination: Some("/account/security".into()),
            made: Made::None,
        }
    }

    #[test]
    fn a_change_is_answered_by_what_came_of_it() {
        let conflict = Outcome::Conflict("owner-version-conflict", current(4));
        for (outcome, status, is_kept_from_caches, text) in [
            (
                Outcome::Committed(committed()),
                200,
                true,
                r#"{"outcome":"committed","newlyCommitted":true,"receipt":{"schemaVersion":1},"current":{"id":"usr_1","version":3,"status":"active"},"destination":"/account/security"}"#,
            ),
            (
                conflict.clone(),
                409,
                true,
                r#"{"outcome":"conflict","code":"owner-version-conflict","current":{"id":"usr_1","version":4,"status":"active"}}"#,
            ),
            (
                Outcome::Invalid,
                400,
                true,
                r#"{"outcome":"not-recorded","code":"validation-failed"}"#,
            ),
            (
                Outcome::Unsafe("text_unsafe_link"),
                400,
                true,
                r#"{"error":{"code":"text_unsafe_link"}}"#,
            ),
            (
                Outcome::Missing(owners::NO_NAME),
                400,
                true,
                r#"{"error":{"code":"validation_failed","message":"Display name is required.","details":[{"field":"displayName","code":"required","message":"Display name is required."}]}}"#,
            ),
            (
                Outcome::Forbidden,
                403,
                false,
                r#"{"outcome":"not-recorded","code":"authorization_forbidden"}"#,
            ),
            (
                Outcome::Unknown,
                503,
                true,
                r#"{"outcome":"indeterminate","code":"INDETERMINATE"}"#,
            ),
        ] {
            let answer = outcome.of_a_change();
            assert_eq!(answer.status, status, "{text}");
            assert_eq!(answer.headers.len(), usize::from(is_kept_from_caches));
            assert_eq!(answer.body.to_string(), text);
        }
        for outcome in [conflict, Outcome::Unknown, Outcome::NotRecorded] {
            let answer = outcome.of_a_look();
            assert_eq!((answer.status, answer.headers.len()), (StatusCode::OK, 1));
        }
    }

    #[test]
    fn a_secret_is_told_once_and_in_no_debug_text() {
        let secret = Secret::new();
        let told = |made: Made| {
            let destination = None;
            let told = Committed {
                destination,
                made,
                ..committed()
            };
            let outcome = Outcome::Committed(told);
            let debug = format!("{outcome:?}");
            (debug, outcome.of_a_change().body.to_string())
        };
        let start = r#"{"outcome":"committed","newlyCommitted":true,"receipt":{"schemaVersion":1},"current":{"id":"usr_1","version":3,"status":"active"}"#;
        let (debug, text) = told(Made::Now(secret.clone()));
        let secret = secret.told();
        assert_eq!(text, format!("{start},\"secret\":\"{secret}\"}}"));
        assert!(!debug.contains(&secret));
        let (_, text) = told(Made::Earlier);
        let earlier = r#","secretState":"committed-secret-unrecoverable"}"#;
        assert_eq!(text, format!("{start}{earlier}"));
    }

    #[test]
    fn a_key_stands_for_the_request_it_was_first_sent_with() {
        let told = committed();
        assert_eq!(
            told.clone().of_request("a"),
            Outcome::Committed(told.clone())
        );
        assert_eq!(
            told.of_request("b"),
            Outcome::Conflict("attempt-hash-conflict", current(3))
        );
    }

    #[test]
    fn only_an_append_or_the_read_of_a_history_can_be_overtaken() {
        let late = || DbError::Refused("55P03".into());
        assert_eq!(Stop::from(StoreError::from(late())), Stop::Overtaken);
        assert_eq!(Stop::from(StoreError::Db(late())), Stop::Unknown);
        assert_eq!(Stop::from(late()), Stop::Unknown);
        assert_eq!(Stop::from(Failure::Db(late())), Stop::Unknown);
        assert_eq!(Stop::from(Failure::NotClosing), Stop::Overtaken);
        assert_eq!(Stop::from(StoreError::History), Stop::Unknown);
    }

    /// The text is what `navigateAfterWrite` makes of the same event at the same time.
    #[test]
    fn a_destination_names_the_last_event_it_has_to_show() {
        let last = Stored {
            id: "evt_1".into(),
            version: 1,
            position: 12,
            kind: owners::RENAMED.into(),
            payload: json!({}),
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let told = |last| destination_at(Kind::User, last, 1_800_000_000_000);
        assert_eq!(told(None), "/account/security");
        assert_eq!(
            told(Some(&last)),
            "/account/security?afterWrite=%257B%2522observedAtMs%2522%253A1800000000000%252C%2522sources%2522%253A%255B%257B%2522sourceContextName%2522%253A%2522identity%2522%252C%2522maxGlobalPosition%2522%253A%252212%2522%252C%2522eventIds%2522%253A%255B%2522evt_1%2522%255D%257D%255D%257D"
        );
    }
}

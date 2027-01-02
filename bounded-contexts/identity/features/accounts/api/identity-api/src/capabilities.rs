//! What an account may do beyond its role, who says so, and who may: `account-capabilities/`.
//!
//! There is one such thing, and those who may give it are named in a setting. Whoever tries leaves an event of
//! that, also when it is refused.

use crate::{attempts::digest_of, changes, owners::event};
use chase_sets_api_mounts::{Acting, Answer, Body, coerce};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, append,
    append_all, create_id, read_recorded, read_stream,
};
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Value, json};

/// `SUPPORT_EVIDENCE_ANY_CASE_CAPABILITY_KEY`
pub const ANY_CASE: &str = "support.evidence.any-case";
// What says who may give it. Without the first three, or with one that is wrong, nobody may.
pub const AUTHORITY: &str = "SUPPORT_EVIDENCE_CAPABILITY_ADMIN_AUTHORITY_JSON";
pub const INSTANCE: &str = "CHASE_SETS_DEPLOYMENT_INSTANCE";
pub const RELEASE: &str = "CHASE_SETS_IMPLEMENTATION_SHA";
pub const DEPLOYMENT: &str = "DEPLOYMENT_ENVIRONMENT";
pub const NODE: &str = "NODE_ENV";

/// Where it is recorded who may, whenever that changes.
const AUTHORITIES: &str = "identity.capability-administration-authority";
const RECORDED: &str = "identity.capability-administration-authority.recorded";
const TRIED: &str = "identity.account-capability.assignment-attempted";
const GRANTED: &str = "identity.account-capability.granted";
const REVOKED: &str = "identity.account-capability.revoked";

const ENVIRONMENTS: [&str; 7] = [
    "dev",
    "local",
    "remote-dev",
    "test",
    "preview",
    "staging",
    "production",
];
const LONGEST_AUTHORITY: usize = 4_096;
const LONGEST_INSTANCE: usize = 170;
const MOST_USERS: usize = 16;
const MOST_EVENTS: usize = 10_000;
const LAST_REVISION: i64 = 2_147_483_647;
/// `Number.MAX_SAFE_INTEGER`
const LAST_VERSION: f64 = 9_007_199_254_740_991.0;
const RECENT: f64 = 15.0;

/// Why nothing was changed, as the caller and the event of the attempt are told.
type Refused = &'static str;

const UNAVAILABLE: Refused = "assignment_unavailable";
const NO_AUTHORITY: Refused = "authority_unavailable";
const OVERTAKEN: Refused = "assignment_concurrency_conflict";

/// How a change ended that was not made, or not as far as anybody knows.
#[derive(Debug, Eq, PartialEq)]
enum Undone {
    /// It may not be made, or nobody could look.
    Refused(Refused),
    /// Another one was first.
    Overtaken,
    /// It was not stored.
    Failed,
    /// It may be stored, and the event of its attempt with it.
    Unknown,
}

impl Undone {
    /// What a COMMIT means that did not succeed.
    fn of_commit(error: DbError) -> Self {
        match error {
            DbError::Refused(_) => StoreError::from(error).into(),
            _ => Self::Unknown,
        }
    }

    /// What the event of the attempt says and what the caller is told. None where no event may say anything.
    fn told(self) -> (Option<Refused>, Refused) {
        match self {
            Self::Refused(why) => (Some(why), why),
            Self::Overtaken => (Some(OVERTAKEN), OVERTAKEN),
            Self::Failed => (Some("assignment_refused"), UNAVAILABLE),
            Self::Unknown => (None, UNAVAILABLE),
        }
    }
}

/// Before its COMMIT is sent, nothing of a change is stored.
impl From<StoreError> for Undone {
    fn from(error: StoreError) -> Self {
        match error {
            // A connection that ends before is told like another change, so that it is asked for again.
            StoreError::Conflict | StoreError::Db(DbError::Lost) => Self::Overtaken,
            _ => Self::Failed,
        }
    }
}

/// Why a host cannot say that the one it was told of is the one that is recorded.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Unsure {
    /// A later one is.
    Stale,
    /// Others are recorded at the same revision.
    Others,
    /// What is recorded is nothing a host writes.
    Unread,
    /// The database did not answer, or others recorded each time that this host tried.
    Unanswered,
}

impl Unsure {
    /// What a caller is told.
    fn code(self) -> Refused {
        match self {
            Self::Stale => "authority_receipt_stale",
            Self::Others | Self::Unread | Self::Unanswered => NO_AUTHORITY,
        }
    }

    /// What the log says of a host that does not start.
    fn why(self) -> &'static str {
        match self {
            Self::Stale => "a later revision is recorded",
            Self::Others => {
                "others are recorded at this revision, so what changed needs a higher one"
            }
            Self::Unread => "what is recorded cannot be read",
            Self::Unanswered => "the database did not answer, or others recorded meanwhile",
        }
    }
}

/// Who may give and take it: `CapabilityAdministrationAuthority`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Authority {
    recorded: Recorded,
    users: Vec<String>,
    /// Which build says so.
    release: String,
}

/// What an authority is known by.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Recorded {
    id: String,
    revision: i64,
    digest: String,
}

impl Authority {
    /// `parseCapabilityAdministrationAuthority`. None where nobody may.
    pub fn of<'a>(set: impl Fn(&str) -> Option<&'a str>) -> Option<Self> {
        let raw = set(AUTHORITY).filter(|raw| raw.len() <= LONGEST_AUTHORITY)?;
        let instance = set(INSTANCE).filter(|text| is_instance(text))?;
        let release = set(RELEASE).filter(|text| is_hex(text, 40))?;
        let here = environment(set(DEPLOYMENT), set(NODE))?;
        let said = coerce::parse(raw.as_bytes())?;
        let text = |name: &str| said.get(name)?.as_str();
        let users = said.get("adminUserIds")?.as_array()?.iter().map(|id| {
            let id = id.as_str().filter(|id| is_id(id, "usr_"))?;
            Some(id.to_owned())
        });
        let mut users: Vec<String> = users.collect::<Option<_>>()?;
        users.sort_unstable();
        let count = users.len();
        users.dedup();
        let id = text("authorityId").filter(|id| is_name(id))?;
        let revision = whole(said.get("revision")?);
        let revision = revision.filter(|it| (1..=LAST_REVISION).contains(it))?;
        let is_meant = said.as_object()?.len() == 6
            && whole(said.get("version")?) == Some(1)
            && text("environment") == Some(here)
            && text("deploymentInstance") == Some(instance)
            && count <= MOST_USERS
            && users.len() == count;
        if !is_meant {
            return None;
        }
        let effective = js::stringify(&json!({
            "version": 1,
            "environment": here,
            "deploymentInstance": instance,
            "authorityId": id,
            "revision": revision,
            "adminUserIds": users,
        }));
        let recorded = Recorded {
            id: id.into(),
            revision,
            digest: format!("sha256:{}", digest_of(effective.as_bytes())),
        };
        Some(Self {
            recorded,
            users,
            release: release.into(),
        })
    }

    fn names(&self, user: &str) -> bool {
        self.users.iter().any(|named| named == user)
    }

    /// Records it before anybody is answered, unless it or a later one is there. A host that was told less than
    /// what is recorded starts all the same, and gives nothing.
    pub async fn record(&self, db: &Pool) -> Result<(), &'static str> {
        let session = db.session().await;
        let mut session = session.map_err(|_| Unsure::Unanswered.why())?;
        match self.stored(&mut session).await {
            Ok(_) | Err(Unsure::Stale) => Ok(()),
            Err(unsure) => Err(unsure.why()),
        }
    }

    /// The version of the authorities' stream at which this one is the last. It is recorded where that one is older.
    async fn stored(&self, session: &mut Session) -> Result<i64, Unsure> {
        let wanted = &self.recorded;
        for _ in 0..3 {
            let events = read_stream(session, AUTHORITIES, MOST_EVENTS).await;
            let events = events.map_err(|error| match error {
                StoreError::History | StoreError::TooLong => Unsure::Unread,
                _ => Unsure::Unanswered,
            })?;
            let version = events.len() as i64;
            let last = last_recorded(&events).ok_or(Unsure::Unread)?;
            if let Some(last) = last.filter(|last| last.revision >= wanted.revision) {
                return match last.revision == wanted.revision {
                    _ if last == *wanted => Ok(version),
                    true => Err(Unsure::Others),
                    false => Err(Unsure::Stale),
                };
            }
            let write = Append {
                stream: AUTHORITIES,
                expected: Expected::Version(version),
                context: &nobody(),
                events: &[self.event()],
            };
            match append(session, write).await {
                Ok(_) => return Ok(version + 1),
                Err(StoreError::Conflict) => {}
                Err(_) => return Err(Unsure::Unanswered),
            }
        }
        Err(Unsure::Unanswered)
    }

    fn event(&self) -> NewEvent {
        let recorded = &self.recorded;
        event(
            RECORDED,
            json!({
                "authorityId": recorded.id,
                "revision": recorded.revision,
                "configDigest": recorded.digest,
                "implementationSha": self.release,
            }),
        )
    }
}

/// The last authority that was recorded, of none if none was. None for a history nobody writes.
fn last_recorded(events: &[Stored]) -> Option<Option<Recorded>> {
    let mut last: Option<Recorded> = None;
    for Stored { kind, payload, .. } in events {
        let text = |name: &str| payload[name].as_str();
        let revision = whole(&payload["revision"]);
        let digest = text("configDigest").filter(|digest| crate::is_fingerprint(digest))?;
        let next = Recorded {
            id: text("authorityId").filter(|id| is_name(id))?.into(),
            revision: revision.filter(|it| (1..=LAST_REVISION).contains(it))?,
            digest: digest.into(),
        };
        let is_later = |last: &Recorded| last.revision < next.revision;
        let is_whole = kind == RECORDED
            && payload.as_object()?.len() == 4
            && text("implementationSha").is_some_and(|text| is_hex(text, 40))
            && last.as_ref().is_none_or(is_later);
        if !is_whole {
            return None;
        }
        last = Some(next);
    }
    Some(last)
}

/// `parseCapabilityAssignmentInput`
#[derive(Clone, Debug, Eq, PartialEq)]
struct Input {
    account: String,
    key: String,
    /// The version whoever asks last saw.
    expected: i64,
}

impl Input {
    fn read(body: &Value) -> Option<Self> {
        let text = |name: &str| body.get(name)?.as_str();
        let account = text("accountId").filter(|id| is_id(id, "acc_"))?;
        let key = text("capabilityKey").filter(|key| is_key(key))?;
        let expected = whole(body.get("expectedVersion")?).filter(|version| *version >= 0)?;
        (body.as_object()?.len() == 3).then(|| Self {
            account: account.into(),
            key: key.into(),
            expected,
        })
    }
}

/// Whether an account has it, once somebody said: `AccountCapabilityAssignmentState`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct Assignment {
    /// The first grant names it, and it keeps that. None until then.
    id: Option<String>,
    is_granted: bool,
    version: i64,
}

impl Assignment {
    /// `evolveAccountCapabilityAssignment`. None for a history nobody writes.
    fn of(tenant: &str, account: &str, events: &[Stored]) -> Option<Self> {
        let mut known = Self::default();
        for Stored { kind, payload, .. } in events {
            let is_granted = match kind.as_str() {
                GRANTED => true,
                REVOKED => false,
                _ => return None,
            };
            let id = payload["assignmentId"].as_str().filter(|id| is_part(id))?;
            let is_next = payload["tenantId"] == tenant
                && payload["accountId"] == account
                && payload["capabilityKey"] == ANY_CASE
                && whole(&payload["version"]) == Some(known.version + 1)
                && known.id.as_deref().is_none_or(|known| known == id)
                && known.is_granted != is_granted;
            if !is_next {
                return None;
            }
            known = Self {
                id: Some(id.into()),
                is_granted,
                version: known.version + 1,
            };
        }
        Some(known)
    }

    /// `decideAccountCapabilityAssignment`: what it is afterwards. The same as before for whoever asks once more.
    /// None where something else was done meanwhile.
    fn changed(&self, is_granted: bool, expected: i64) -> Option<Self> {
        if self.id.is_some() && self.is_granted == is_granted {
            return (expected == self.version - 1).then(|| self.clone());
        }
        let may = (is_granted || self.id.is_some()) && expected == self.version;
        may.then(|| Self {
            id: Some(self.id.clone().unwrap_or_else(|| create_id("acap"))),
            is_granted,
            version: self.version + 1,
        })
    }

    fn status(&self) -> &'static str {
        match (&self.id, self.is_granted) {
            (None, _) => "absent",
            (_, true) => "granted",
            (_, false) => "revoked",
        }
    }

    fn data(&self, tenant: &str, account: &str) -> Value {
        json!({
            "tenantId": tenant,
            "accountId": account,
            "capabilityKey": ANY_CASE,
            "assignmentId": self.id,
            "version": self.version,
        })
    }
}

/// One attempt to give or take it, for the event it leaves.
struct Attempt {
    id: String,
    is_grant: bool,
    input: Option<Input>,
    at: String,
}

impl Attempt {
    fn stream(&self) -> String {
        format!("identity.capability-assignment-attempt-{}", self.id)
    }
}

/// Whoever says what an account may do, or asks.
pub struct Administration<'a> {
    pub db: &'a Pool,
    pub authority: Option<&'a Authority>,
    pub context: &'a Context,
}

impl Administration<'_> {
    /// `POST /account-capabilities/grant` and `/revoke`
    pub async fn change(&self, acting: &Acting, is_grant: bool, body: Body) -> Answer {
        let body = match body.read().await {
            Ok(body) => coerce::parse(&body),
            Err(refused) => return refused,
        };
        let now = changes::now() as i64;
        let attempt = Attempt {
            id: create_id("evt"),
            is_grant,
            input: body.as_ref().and_then(Input::read),
            at: time::iso(now).unwrap_or_default(),
        };
        match self.decide(acting, &attempt, now).await {
            Ok(told) => Answer::ok(told),
            Err(why) => refused(why),
        }
    }

    async fn decide(&self, acting: &Acting, attempt: &Attempt, now: i64) -> Result<Value, Refused> {
        let undone = match self.make(acting, attempt, now).await {
            Ok(told) => return Ok(told),
            Err(undone) => undone,
        };
        let (why, told) = undone.told();
        if let Some(why) = why {
            self.leave(attempt, why).await?;
        }
        Err(told)
    }

    /// Makes the change on a connection of its own, which is back before anything else is stored.
    async fn make(&self, acting: &Acting, attempt: &Attempt, now: i64) -> Result<Value, Undone> {
        let checked = self.checked(acting, attempt, now);
        let (input, authority) = checked.map_err(Undone::Refused)?;
        let session = self.db.session().await;
        let mut session = session.map_err(|_| Undone::Refused(UNAVAILABLE))?;
        let accepted = self.accepted(&mut session, input, authority).await;
        let receipt = accepted.map_err(Undone::Refused)?;
        self.assign(&mut session, attempt, input, receipt).await
    }

    /// What is looked at before the database is.
    fn checked<'a>(
        &'a self,
        acting: &Acting,
        attempt: &'a Attempt,
        now: i64,
    ) -> Result<(&'a Input, &'a Authority), Refused> {
        let input = attempt.input.as_ref().ok_or("invalid_assignment_input")?;
        if !is_person(acting) {
            return Err("human_session_required");
        }
        let user = &self.context.performed_by_user_id;
        let authority = self.authority.filter(|authority| authority.names(user));
        let authority = authority.ok_or("administration_authority_required")?;
        if !acting.signed_in_within(RECENT, now) {
            return Err("recent_authentication_required");
        }
        if input.key != ANY_CASE {
            return Err("invalid_capability_key");
        }
        Ok((input, authority))
    }

    /// The version of the authorities' stream at which the last one is the one this host was told.
    async fn accepted(
        &self,
        session: &mut Session,
        input: &Input,
        authority: &Authority,
    ) -> Result<i64, Refused> {
        let is_here = self.has_account(session, &input.account).await;
        if !is_here.map_err(|_| UNAVAILABLE)? {
            return Err("target_account_outside_tenant");
        }
        authority.stored(session).await.map_err(Unsure::code)
    }
}

impl Administration<'_> {
    /// Whether the account is one of the caller's tenant.
    async fn has_account(&self, session: &mut Session, id: &str) -> Result<bool, StoreError> {
        let stream = format!("identity.account-{id}");
        let events = read_recorded(session, &stream, MOST_EVENTS).await?;
        let tenant = &self.context.tenant_id;
        Ok(!events.is_empty() && events.iter().all(|event| event.tenant_id == *tenant))
    }

    async fn assignment(
        &self,
        session: &mut Session,
        account: &str,
    ) -> Result<Option<Assignment>, StoreError> {
        let events = read_stream(session, &self.stream(account), usize::MAX).await?;
        Ok(Assignment::of(&self.context.tenant_id, account, &events))
    }

    fn stream(&self, account: &str) -> String {
        let tenant = &self.context.tenant_id;
        format!("identity.account-capability-{tenant}-{account}-{ANY_CASE}")
    }

    /// Stores the change and the event of its attempt, while the authority is still the same.
    async fn assign(
        &self,
        session: &mut Session,
        attempt: &Attempt,
        input: &Input,
        receipt: i64,
    ) -> Result<Value, Undone> {
        let (tenant, account) = (&self.context.tenant_id, &input.account);
        if !is_part(tenant) {
            return Err(Undone::Failed);
        }
        let before = self.assignment(session, account).await?;
        let before = before.ok_or(Undone::Failed)?;
        let after = before.changed(attempt.is_grant, input.expected);
        let after = after.ok_or(Undone::Failed)?;
        let is_new = after != before;
        let mut state = after.data(tenant, account);
        let kind = if attempt.is_grant { GRANTED } else { REVOKED };
        let changed = is_new.then(|| event(kind, state.clone()));
        let tried = self.tried(attempt, "accepted", Some(after.version));
        let (nobody, untraced) = (nobody(), self.untraced());
        let writes = [
            Append {
                stream: AUTHORITIES,
                expected: Expected::Version(receipt),
                context: &nobody,
                events: &[],
            },
            Append {
                stream: &attempt.stream(),
                expected: Expected::Version(0),
                context: &untraced,
                events: &[tried],
            },
            Append {
                stream: &self.stream(account),
                expected: Expected::Version(before.version),
                context: self.context,
                events: changed.as_slice(),
            },
        ];
        session.begin().await.map_err(StoreError::from)?;
        if let Err(error) = append_all(session, &writes).await {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            return Err(error.into());
        }
        session.commit().await.map_err(Undone::of_commit)?;
        state["status"] = after.status().into();
        Ok(json!({ "state": state, "version": after.version, "appended": is_new }))
    }

    /// Stores that somebody tried in vain, and why.
    async fn leave(&self, attempt: &Attempt, why: &str) -> Result<(), Refused> {
        let mut session = self.db.session().await.map_err(|_| UNAVAILABLE)?;
        let write = Append {
            stream: &attempt.stream(),
            expected: Expected::Version(0),
            context: &self.untraced(),
            events: &[self.tried(attempt, why, None)],
        };
        let left = append(&mut session, write).await;
        left.map(|_| ()).map_err(|_| UNAVAILABLE)
    }

    fn tried(&self, attempt: &Attempt, reason: &str, version: Option<i64>) -> NewEvent {
        let input = attempt.input.as_ref();
        let authority = self.authority.map(|authority| &authority.recorded);
        let action = if attempt.is_grant { "grant" } else { "revoke" };
        event(
            TRIED,
            json!({
                "attemptId": attempt.id,
                "actorUserId": self.context.performed_by_user_id,
                "actorAccountId": self.context.for_account_id,
                "tenantId": self.context.tenant_id,
                "targetAccountId": input.map(|input| &input.account),
                "capabilityKey": input.map(|input| &input.key),
                "action": action,
                "authorityId": authority.map(|authority| &authority.id),
                "authorityRevision": authority.map(|authority| authority.revision),
                "configDigest": authority.map(|authority| &authority.digest),
                "expectedAssignmentVersion": input.map(|input| input.expected),
                "assignmentVersion": version,
                "reason": reason,
                "attemptedAt": attempt.at,
            }),
        )
    }

    /// Nothing of a request but who asked is in the event of an attempt.
    fn untraced(&self) -> Context {
        Context {
            trace: None,
            ..self.context.clone()
        }
    }

    /// `GET /account-capabilities/:accountId/:capabilityKey`
    pub async fn told(&self, acting: &Acting, account: &str, key: &str) -> Answer {
        let known = self.known(acting, account, key).await;
        crate::uncached(known.map_or_else(refused, Answer::ok))
    }

    async fn known(&self, acting: &Acting, account: &str, key: &str) -> Result<Value, Refused> {
        if !is_person(acting) || !acting.is_platform_admin() {
            return Err("platform_admin_required");
        }
        if !is_id(account, "acc_") || key != ANY_CASE {
            return Err("invalid_assignment_input");
        }
        let mut session = self.db.session().await.map_err(|_| UNAVAILABLE)?;
        let is_here = self.has_account(&mut session, account).await;
        if !is_here.map_err(|_| UNAVAILABLE)? {
            return Err("account_not_found");
        }
        let known = self.assignment(&mut session, account).await;
        let known = known.ok().flatten().ok_or(UNAVAILABLE)?;
        let user = &self.context.performed_by_user_id;
        Ok(json!({
            "accountId": account,
            "capabilityKey": key,
            "status": known.status(),
            "version": known.version,
            "canChange": self.authority.is_some_and(|authority| authority.names(user)),
        }))
    }
}

/// `createIdentityBootstrapContext`
fn nobody() -> Context {
    Context {
        tenant_id: "tnt_identity".into(),
        performed_by_user_id: "usr_identity_system".into(),
        for_account_id: "acc_identity_system".into(),
        trace: None,
    }
}

fn refused(why: Refused) -> Answer {
    let status = match why {
        "invalid_assignment_input" => StatusCode::BAD_REQUEST,
        OVERTAKEN => StatusCode::CONFLICT,
        "account_not_found" => StatusCode::NOT_FOUND,
        why if why.ends_with("unavailable") => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::FORBIDDEN,
    };
    Answer::refused(status, why, None)
}

/// `isHumanSession`: no agent, no guest and no key.
fn is_person(acting: &Acting) -> bool {
    let session = acting.session_id.as_deref();
    session.is_some_and(|id| is_id(id, "ses_"))
        && is_id(&acting.membership_id, "mbr_")
        && acting.grant_id.is_none()
        && acting.role_key != "guest"
}

/// The letters, digits and underscores an id is made of.
fn is_part(text: &str) -> bool {
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    !text.is_empty() && text.bytes().all(is_known)
}

fn is_id(text: &str, prefix: &str) -> bool {
    let rest = text.strip_prefix(prefix);
    rest.is_some_and(|rest| rest.len() <= 128 && is_part(rest))
}

fn is_lower(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit()
}

/// The id of an authority.
fn is_name(text: &str) -> bool {
    (1..=64).contains(&text.len()) && text.bytes().all(|byte| is_lower(byte) || byte == b'-')
}

fn is_key(text: &str) -> bool {
    let is_known = |byte: u8| is_lower(byte) || byte == b'.' || byte == b'-';
    let first = text.bytes().next();
    text.len() <= 128
        && first.is_some_and(|byte| byte.is_ascii_lowercase())
        && text.bytes().all(is_known)
}

fn is_hex(text: &str, length: usize) -> bool {
    let is_digit = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    text.len() == length && text.bytes().all(is_digit)
}

/// `validInstance`: a namespace and the name of a release, written in one way only.
fn is_instance(text: &str) -> bool {
    let is_label = |part: &str| {
        let mut ends = [part.bytes().next(), part.bytes().next_back()].into_iter();
        part.len() <= 63
            && ends.all(|byte| byte.is_some_and(is_lower))
            && part.bytes().all(|byte| is_lower(byte) || byte == b'-')
    };
    if text.len() > LONGEST_INSTANCE {
        return false;
    }
    let Some(told) = coerce::parse(text.as_bytes()) else {
        return false;
    };
    let is_one = told.as_array().is_some_and(|of| {
        of.len() == 3
            && of[0] == "support-deployment-instance/v1"
            && of[1..]
                .iter()
                .all(|part| part.as_str().is_some_and(is_label))
    });
    is_one && js::stringify(&told) == text
}

/// `loadDeploymentEnvironment`. None for one nobody knows, with which the TypeScript does not start.
fn environment(deployment: Option<&str>, node: Option<&str>) -> Option<&'static str> {
    let deployment = deployment.map(js::trim).filter(|name| !name.is_empty());
    let named = match (deployment, node) {
        (Some(named), _) => named.to_lowercase(),
        (None, Some(node @ ("production" | "test"))) => node.to_owned(),
        _ => "dev".to_owned(),
    };
    ENVIRONMENTS.into_iter().find(|known| *known == named)
}

/// `Number.isSafeInteger`
fn whole(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    let is_whole = number.fract() == 0.0 && number.abs() <= LAST_VERSION;
    is_whole.then_some(number as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HERE: &str = r#"["support-deployment-instance/v1","preview-1","release-a"]"#;

    fn declared() -> Value {
        json!({
            "version": 1,
            "environment": "preview",
            "deploymentInstance": HERE,
            "authorityId": "support-photo-access",
            "revision": 2,
            "adminUserIds": ["usr_b", "usr_a"],
        })
    }

    fn read(declared: &str, instance: &str, release: &str) -> Option<Authority> {
        Authority::of(|name| match name {
            AUTHORITY => Some(declared),
            INSTANCE => Some(instance),
            RELEASE => Some(release),
            DEPLOYMENT => Some("preview"),
            _ => None,
        })
    }

    fn release() -> String {
        "a1".repeat(20)
    }

    fn authority() -> Authority {
        read(&declared().to_string(), HERE, &release()).unwrap()
    }

    /// Only what is surely not stored is said to be refused.
    #[test]
    fn a_change_nobody_knows_the_end_of_is_not_recorded_as_refused() {
        let commit = |error: DbError| Undone::of_commit(error).told();
        let refused = |code: &str| DbError::Refused(code.into());
        for unanswered in [DbError::Lost, DbError::Unavailable, DbError::Column] {
            assert_eq!(commit(unanswered), (None, UNAVAILABLE));
        }
        let was_refused = (Some("assignment_refused"), UNAVAILABLE);
        assert_eq!(commit(refused("P0001")), was_refused);
        assert_eq!(commit(refused("40001")), (Some(OVERTAKEN), OVERTAKEN));
        // Nothing is stored by what comes before the COMMIT.
        let before = |error: StoreError| Undone::from(error).told();
        assert_eq!(before(DbError::Column.into()), was_refused);
        assert_eq!(before(StoreError::History), was_refused);
        for first in [StoreError::Conflict, DbError::Lost.into()] {
            assert_eq!(before(first), (Some(OVERTAKEN), OVERTAKEN));
        }
        let why = Undone::Refused(NO_AUTHORITY);
        assert_eq!(why.told(), (Some(NO_AUTHORITY), NO_AUTHORITY));
    }

    /// The digest is what `parseCapabilityAdministrationAuthority` makes of the same.
    #[test]
    fn an_authority_is_read_whole_or_not_at_all() {
        let known = authority();
        assert!(known.names("usr_a") && known.names("usr_b") && !known.names("usr_c"));
        assert_eq!(
            known.recorded.digest,
            "sha256:a6735b1f84df2312dabceff81f343c763c203cc8993c14ee988d598c6aa8fa17"
        );
        // In another order it is the same.
        let mut turned = declared();
        turned["adminUserIds"] = json!(["usr_a", "usr_b"]);
        turned["revision"] = json!(2.0);
        assert_eq!(read(&turned.to_string(), HERE, &release()), Some(known));
        let many: Vec<String> = (0..17).map(|one| format!("usr_{one}")).collect();
        let elsewhere = HERE.replace("release-a", "release-b");
        for (name, value) in [
            ("version", json!(2)),
            ("version", json!("1")),
            ("environment", json!("staging")),
            ("deploymentInstance", json!(elsewhere)),
            ("authorityId", json!("Support")),
            ("authorityId", json!("")),
            ("revision", json!(0)),
            ("revision", json!(1.5)),
            ("revision", json!(2_147_483_648_i64)),
            ("adminUserIds", json!("usr_a")),
            ("adminUserIds", json!(["usr_a", "usr_a"])),
            ("adminUserIds", json!(["acc_a"])),
            ("adminUserIds", json!(["usr_"])),
            ("adminUserIds", json!(many)),
            ("more", json!(1)),
        ] {
            let mut other = declared();
            other[name] = value;
            assert_eq!(read(&other.to_string(), HERE, &release()), None, "{other}");
        }
        let whole = declared().to_string();
        let long = format!("{whole}{}", " ".repeat(4_096));
        for other in ["{", &long] {
            assert_eq!(read(other, HERE, &release()), None);
        }
        assert_eq!(read(&whole, HERE, "main"), None);
        for other in [
            r#"["support-deployment-instance/v1","preview-1"]"#,
            r#"["support-deployment-instance/v1", "preview-1", "release-a"]"#,
            r#"["support-deployment-instance/v2","preview-1","release-a"]"#,
            r#"["support-deployment-instance/v1","preview-1","-a"]"#,
            r#"["support-deployment-instance/v1","preview-1","A"]"#,
        ] {
            assert!(!is_instance(other), "{other}");
        }
        assert_eq!(Authority::of(|_| None), None);
    }

    #[test]
    fn an_environment_is_named_or_follows_from_node() {
        for (deployment, node, known) in [
            (Some(" Staging "), None, Some("staging")),
            (Some("moon"), Some("test"), None),
            (Some(""), Some("test"), Some("test")),
            (None, Some("production"), Some("production")),
            (None, Some("development"), Some("dev")),
            (None, None, Some("dev")),
        ] {
            assert_eq!(environment(deployment, node), known);
        }
    }

    fn stored(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    #[test]
    fn an_authority_is_recorded_with_a_higher_revision_each_time() {
        assert_eq!(last_recorded(&[]), Some(None));
        let first = stored(RECORDED, authority().event().payload);
        let mut next = first.clone();
        next.payload["revision"] = 3.into();
        let last = last_recorded(&[first.clone(), next.clone()]);
        assert_eq!(last.unwrap().unwrap().revision, 3);
        assert_eq!(last_recorded(&[next, first.clone()]), None);
        assert_eq!(last_recorded(&[first.clone(), first.clone()]), None);
        for (name, value) in [
            ("implementationSha", json!("main")),
            ("configDigest", json!("a1")),
            ("more", json!(1)),
        ] {
            let mut other = first.clone();
            other.payload[name] = value;
            assert_eq!(last_recorded(&[other]), None, "{name}");
        }
        assert_eq!(last_recorded(&[stored(GRANTED, first.payload)]), None);
    }

    #[test]
    fn a_change_names_three_things() {
        let whole =
            json!({ "accountId": "acc_1", "capabilityKey": ANY_CASE, "expectedVersion": 0 });
        assert!(Input::read(&whole).is_some());
        for (name, value) in [
            ("accountId", json!("usr_1")),
            ("accountId", json!("acc_a-b")),
            ("accountId", json!(format!("acc_{}", "1".repeat(129)))),
            ("capabilityKey", json!("Support")),
            ("capabilityKey", json!("")),
            ("expectedVersion", json!(-1)),
            ("expectedVersion", json!("0")),
            ("expectedVersion", json!(0.5)),
            ("expectedVersion", json!(9_007_199_254_740_992_i64)),
            ("more", Value::Null),
        ] {
            let mut other = whole.clone();
            other[name] = value;
            assert_eq!(Input::read(&other), None, "{other}");
        }
        assert_eq!(Input::read(&json!([])), None);
    }

    fn assigned(facts: &[(&str, i64)]) -> Option<Assignment> {
        let events = facts.iter().map(|(kind, version)| {
            let known = Assignment {
                id: Some("acap_1".into()),
                is_granted: false,
                version: *version,
            };
            stored(kind, known.data("tnt_1", "acc_1"))
        });
        Assignment::of("tnt_1", "acc_1", &events.collect::<Vec<_>>())
    }

    #[test]
    fn it_is_given_and_taken_in_turn() {
        let none = assigned(&[]).unwrap();
        let given = assigned(&[(GRANTED, 1)]).unwrap();
        let taken = assigned(&[(GRANTED, 1), (REVOKED, 2)]).unwrap();
        let told = [&none, &given, &taken].map(Assignment::status);
        assert_eq!(told, ["absent", "granted", "revoked"]);
        for facts in [
            &[(REVOKED, 1)][..],
            &[(GRANTED, 2)],
            &[(GRANTED, 1), (GRANTED, 2)],
            &[(GRANTED, 1), (REVOKED, 3)],
            &[(TRIED, 1)],
        ] {
            assert_eq!(assigned(facts), None, "{facts:?}");
        }
        let first = none.changed(true, 0).unwrap();
        assert!(first.is_granted && first.version == 1);
        assert!(first.id.unwrap().starts_with("acap_"));
        assert_eq!(given.changed(false, 1), Some(taken.clone()));
        // Whoever asks once more is told the same.
        assert_eq!(given.changed(true, 0), Some(given.clone()));
        assert_eq!(taken.changed(false, 1), Some(taken.clone()));
        let again = taken.changed(true, 2).unwrap();
        assert_eq!((again.id.as_deref(), again.version), (Some("acap_1"), 3));
        for (known, is_granted, expected) in [
            (&none, false, 0),
            (&none, true, 1),
            (&given, true, 1),
            (&given, false, 0),
            (&taken, false, 2),
            (&taken, true, 1),
        ] {
            assert_eq!(known.changed(is_granted, expected), None);
        }
    }

    /// At 2026-12-28T00:10:00Z.
    const NOW: i64 = 1_798_416_600_000;

    /// A call by this user, ten minutes after they signed in, or so much later.
    fn why(user: &str, acting: &Acting, key: Option<&str>, later: i64) -> Option<Refused> {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: std::time::Duration::ZERO,
            wait: std::time::Duration::ZERO,
            idle_transaction: None,
        };
        let input = key.map(|key| Input {
            account: "acc_1".into(),
            key: key.into(),
            expected: 0,
        });
        let attempt = Attempt {
            id: "evt_1".into(),
            is_grant: true,
            input,
            at: String::new(),
        };
        let by = Administration {
            db: &Pool::new("postgresql://nowhere.invalid/none", limits),
            authority: Some(&authority()),
            context: &Context {
                performed_by_user_id: user.into(),
                ..nobody()
            },
        };
        by.checked(acting, &attempt, NOW + later).err()
    }

    #[tokio::test]
    async fn who_asks_is_looked_at_in_order() {
        let person = Acting {
            membership_id: "mbr_1".into(),
            role_key: "platform-admin".into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: Some("2026-12-28T00:00:00.000Z".into()),
            scopes: None,
        };
        let key = Some(ANY_CASE);
        let five = 5 * 60_000;
        for (user, key, later, refused) in [
            ("usr_a", key, 0, None),
            ("usr_a", Some("other"), five, Some("invalid_capability_key")),
            (
                "usr_a",
                Some("other"),
                five + 1,
                Some("recent_authentication_required"),
            ),
            (
                "usr_c",
                key,
                five + 1,
                Some("administration_authority_required"),
            ),
            ("usr_c", None, 0, Some("invalid_assignment_input")),
        ] {
            assert_eq!(why(user, &person, key, later), refused);
        }
        let mut others = [(); 5].map(|()| person.clone());
        others[0].session_id = None;
        others[1].session_id = Some("agt_1".into());
        others[2].membership_id = "agent".into();
        others[3].grant_id = Some("agr_1".into());
        others[4].role_key = "guest".into();
        for other in &others {
            assert_eq!(why("usr_c", other, key, 0), Some("human_session_required"));
        }
    }

    #[test]
    fn a_refusal_has_the_status_of_its_kind() {
        for (why, status) in [
            ("invalid_assignment_input", 400),
            ("human_session_required", 403),
            ("target_account_outside_tenant", 403),
            ("authority_receipt_stale", 403),
            ("account_not_found", 404),
            (OVERTAKEN, 409),
            (NO_AUTHORITY, 503),
            (UNAVAILABLE, 503),
        ] {
            let answer = refused(why);
            assert_eq!(answer.status.as_u16(), status);
            assert_eq!(answer.body, json!({ "error": { "code": why } }));
        }
    }
}

//! Somebody new, once they have proved an address or a number: `createPersonalIdentityForAuth` of `api.ts` and
//! `support/runtime-support/registration-operation.ts`.
//!
//! What was proved names the registration, so it is the same one however often it is asked for. Whoever is first
//! claims the ids of the account, the person and the membership, in one transaction with all three. Whoever asks
//! again is told those, and what is missing of them is made up for.
//!
//! No policy has to be agreed to here: neither that a registration asks for is published for that yet. What says so
//! is pinned in `incumbent_tests.rs`, so this cannot go on unseen once one is. Whoever agreed to one all the same is
//! not registered.

use crate::{
    NAME, Row, changes, closing,
    commands::{Commands, Ended, Told, refused},
    members::{self, Member, OWNER},
    names,
    owners::{Account, Owner, User, event},
    registration_consent::{self, Agreed},
    shapes,
    user_commands::{self, Sort},
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{
    Append, AppendIdentified, DbError, Expected, Identified, NewEvent, Pool, Session, StoreError,
    append_all, append_identified, create_id, now, read_stream,
};
use chase_sets_owner_writes::Failure;
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const CLAIMED: &str = "identity.registration-operation.claimed";
const COMPLETED: &str = "identity.registration.completed";
const FOUNDER: &str = "identity.account.founders-window-opened";
/// How long somebody the waitlist let in is a founder: 60 days, in milliseconds.
const FOUNDING: i64 = 60 * 24 * 60 * 60 * 1000;
/// `REGISTRATION_OPERATION_KEY_NAMESPACE`, also of the streams.
const OPERATION: &str = "identity.registration-operation";
const VERSION: &str = "v1";
/// The first may be overtaken by another that registers the same person. The second follows it.
const TRIES: usize = 2;

pub const NO_CONTACT: &str =
    "A verified email or phone is required to register a personal identity.";
pub const OTHER_CONSENT: &str =
    "This registration operation already recorded a different consent bundle.";
pub const DISAGREES: &str =
    "This registration operation contains a participant that disagrees with its claim.";
pub const TAKEN: &str = "Display name is already taken.";

/// What a name is compared by. An account's row may be older than its last name.
const NAMED: &str = "SELECT account_id FROM identity_accounts \
    WHERE lower(regexp_replace(btrim(display_name), '[[:space:]]+', ' ', 'g')) = $1 LIMIT 1";
/// Only the same registration takes a name it holds once more.
const HOLD: &str = "INSERT INTO identity_account_display_name_reservations \
        (display_name_key, account_id, display_name, operation_key, created_at) \
    VALUES ($1, $2, $3, $4, now()) \
    ON CONFLICT (display_name_key) DO UPDATE \
        SET account_id = EXCLUDED.account_id, display_name = EXCLUDED.display_name \
        WHERE identity_account_display_name_reservations.operation_key = EXCLUDED.operation_key \
    RETURNING display_name_key";
const HELD: &str = "SELECT account_id, operation_key FROM identity_account_display_name_reservations \
    WHERE display_name_key = $1";
/// One from before a name was held for a registration, whose account was never made.
const ADOPT: &str = "UPDATE identity_account_display_name_reservations \
    SET account_id = $2, display_name = $3, operation_key = $4 \
    WHERE display_name_key = $1 AND operation_key IS NULL AND account_id = $5 \
    RETURNING display_name_key";
const LET_GO: &str = "DELETE FROM identity_account_display_name_reservations \
    WHERE display_name_key = $1 AND operation_key = $2 AND account_id = $3";

/// Who was registered, now or before.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Registered {
    pub user: String,
    pub account: String,
    pub membership: String,
    /// Whether they were there already.
    pub was_there: bool,
}

/// Who somebody new says they are, and what they agreed to.
#[derive(Clone, Copy, Debug)]
pub struct Named<'a> {
    /// What everybody sees of them. Without one it is the address or the number.
    pub name: &'a str,
    pub given: &'a str,
    pub family: &'a str,
    pub agreed: Agreed,
}

impl<'a> Named<'a> {
    /// Somebody whom nobody asked for more than this name.
    pub fn only(name: &'a str) -> Self {
        Self {
            name,
            given: "",
            family: "",
            agreed: Agreed::NOTHING,
        }
    }
}

/// What names one registration: `deriveRegistrationOperation`.
struct Operation {
    /// It holds what was proved, so it is in no event, failure or log.
    key: String,
    digest: String,
    sort: Sort,
    value: String,
}

/// Whom a registration makes.
#[derive(Clone, Debug, Eq, PartialEq)]
struct Participants {
    account: String,
    user: String,
    membership: String,
    name: String,
}

/// Whom the registration of an address claimed, if anybody has begun one.
pub async fn claimed_by(db: &Pool, email: &str) -> Result<Option<String>, Ended> {
    let Some(operation) = Operation::of(Sort::Email, email) else {
        return Ok(None);
    };
    let claimed = operation.claimed(db).await?;
    Ok(claimed.map(|who| who.user))
}

/// What is there of them, each with its version. One without events is still to be made.
#[derive(Default)]
struct Found {
    account: (Account, i64),
    user: (User, i64),
    membership: (Member, i64),
}

/// What has to be stored of a registration.
#[derive(Debug, Default, PartialEq)]
struct Plan {
    account: Vec<NewEvent>,
    user: Vec<NewEvent>,
    membership: Vec<NewEvent>,
}

fn conflict(code: &str, why: &str) -> Ended {
    Answer::error(StatusCode::CONFLICT, code, why).into()
}

/// `RegistrationOperationParticipantDisagreementError`
fn disagrees() -> Ended {
    conflict("registration_operation_participant_disagreement", DISAGREES)
}

/// `RegistrationOperationConsentDisagreementError`
fn other_consent() -> Ended {
    let code = "registration_operation_consent_disagreement";
    conflict(code, OTHER_CONSENT)
}

fn taken() -> Ended {
    conflict("display_name_already_taken", TAKEN)
}

pub fn digest(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `normalizeRegistrationDisplayNameKey`: names that look alike are the same.
fn name_key(name: &str) -> String {
    let words = name
        .split(js::is_whitespace)
        .filter(|word| !word.is_empty());
    words.collect::<Vec<_>>().join(" ").to_lowercase()
}

impl Operation {
    fn of(sort: Sort, value: &str) -> Option<Self> {
        let value = sort.told(value);
        if value.is_empty() {
            return None;
        }
        let key = format!("{OPERATION}:{VERSION}:{}:{value}", sort.name());
        Some(Self {
            digest: digest(&key),
            key,
            sort,
            value,
        })
    }

    fn stream(&self) -> String {
        format!("{OPERATION}-{}", self.digest)
    }

    /// `readRegistrationOperationClaim`: whom it claimed, if anybody. A history that is not one whole claim of it
    /// names nobody.
    async fn claimed(&self, db: &Pool) -> Result<Option<Participants>, Ended> {
        let mut session = db.session().await?;
        let history = read_stream(&mut session, &self.stream(), usize::MAX).await?;
        match history.as_slice() {
            [] => Ok(None),
            [claim] if claim.kind == CLAIMED => self.claim(&claim.payload).map(Some),
            _ => Err(disagrees()),
        }
    }

    /// `parseRegistrationOperationClaim` and `registrationOperationConsentBundleAgrees`
    fn claim(&self, told: &Value) -> Result<Participants, Ended> {
        let text = |name: &str| {
            let text = told[name].as_str();
            let text = text.filter(|text| !js::trim(text).is_empty());
            text.map(str::to_owned).ok_or_else(disagrees)
        };
        let id = |name: &str, prefix: &str| {
            let id = text(name)?;
            is_id(&id, prefix).then_some(id).ok_or_else(disagrees)
        };
        let consents = told["consents"].as_array().ok_or_else(disagrees)?;
        let is_of_it = text("operationKeyDigest")? == self.digest
            && text("operationKeyVersion")? == VERSION
            && told["contactType"] == self.sort.name()
            && shapes::instant_ms(&text("claimedAt")?).is_some();
        let name = text("displayName")?;
        if !is_of_it || text("displayNameKey")? != name_key(&name) {
            return Err(disagrees());
        }
        let participants = Participants {
            account: id("accountId", "acc")?,
            user: id("userId", "usr")?,
            membership: id("membershipId", "mbr")?,
            name,
        };
        if !consents.is_empty() {
            return Err(other_consent());
        }
        Ok(participants)
    }

    fn claims(&self, who: &Participants) -> NewEvent {
        let claimed = json!({
            "operationKeyDigest": self.digest,
            "operationKeyVersion": VERSION,
            "contactType": self.sort.name(),
            "accountId": who.account,
            "userId": who.user,
            "membershipId": who.membership,
            "displayName": who.name,
            "displayNameKey": name_key(&who.name),
            "consents": [],
            "claimedAt": now(),
        });
        event(CLAIMED, claimed)
    }
}

/// `bindRegistrationConsentSubject`, for an id that a claim holds.
fn is_id(id: &str, prefix: &str) -> bool {
    let rest = id.strip_prefix(prefix).and_then(|id| id.strip_prefix('_'));
    rest.is_some_and(|rest| {
        let is_one = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
        (1..=80).contains(&rest.len()) && rest.bytes().all(is_one)
    }) && ![
        "usr_guest_checkout",
        "usr_identity_system",
        "acc_identity_system",
    ]
    .contains(&id)
}

impl Found {
    /// `planPersonalIdentityRegistration`, as far as it reads.
    async fn of(db: &Pool, who: &Participants) -> Result<Self, Ended> {
        async fn read<T: Told + Clone>(session: &mut Session, id: &str) -> Result<(T, i64), Ended> {
            let history = read_stream(session, &T::KIND.stream(id), usize::MAX).await?;
            let owner = Owner::of(T::KIND, id, history.iter()).map_err(|_| disagrees())?;
            let told = T::of(&owner).cloned().ok_or_else(disagrees)?;
            Ok((told, history.len() as i64))
        }
        let mut session = db.session().await?;
        Ok(Self {
            account: read(&mut session, &who.account).await?,
            user: read(&mut session, &who.user).await?,
            membership: read(&mut session, &who.membership).await?,
        })
    }

    /// Whether everybody who is there is who the claim says.
    fn agrees(&self, operation: &Operation, who: &Participants) -> bool {
        let (account, user, member) = (&self.account.0, &self.user.0, &self.membership.0);
        let is_account = account.status == Some("active")
            && account.sort == "personal"
            && account.display_name == who.name;
        let is_reached = user.contacts.first().is_some_and(|first| {
            first.sort == operation.sort.name()
                && !js::trim(&first.id).is_empty()
                && operation.sort.told(&first.value) == operation.value
                && (operation.sort == Sort::Email || first.is_verified)
        });
        let is_member = member.status() == "active"
            && member.role() == OWNER
            && member.user() == Some(&who.user)
            && member.account() == Some(&who.account);
        (self.account.1 == 0 || is_account)
            && (self.user.1 == 0 || (is_reached && !user.is_suspended))
            && (self.membership.1 == 0 || is_member)
    }

    /// What is missing, for somebody of these names. `founding` is since when somebody the waitlist let in may be here.
    fn plan(
        &self,
        operation: &Operation,
        (who, names): (&Participants, [&str; 2]),
        founding: Option<i64>,
    ) -> Result<Plan, Ended> {
        let mut plan = Plan::default();
        if self.account.1 == 0 {
            if let Some(why) = names::refusal(&who.name) {
                return Err(Answer::refused(StatusCode::BAD_REQUEST, why, None).into());
            }
            let created = json!({
                "accountId": who.account,
                "name": "",
                "accountType": "personal",
                "displayName": who.name,
            });
            plan.account
                .push(event("identity.account.created", created));
        }
        if let Some(since) = founding.filter(|_| !self.account.0.is_founder) {
            let ends = since.checked_add(FOUNDING).and_then(time::iso);
            let (Some(since), Some(ends)) = (time::iso(since), ends) else {
                return Err(Failed("a time out of its range".into()).into());
            };
            let opened = json!({
                "betaAccessStartedAt": since,
                "foundersWindowEndsAt": ends,
                "recipientEmail": operation.value,
            });
            plan.account.push(event(FOUNDER, opened));
        }
        if self.user.1 == 0 {
            let is_phone = operation.sort == Sort::Phone;
            let first = json!({
                "contactMethodId": match is_phone {
                    true => create_id("ctm"),
                    false => format!("{}-primary-email", who.user),
                },
                "type": operation.sort.name(),
                "value": operation.value,
                "verifiedAt": is_phone.then(now),
            });
            let [given, family] = names.map(js::trim);
            let created = json!({
                "userId": who.user,
                "displayName": who.name,
                "givenName": given,
                "familyName": family,
                "primaryEmail": (!is_phone).then_some(&operation.value),
                "primaryContactMethod": first,
            });
            plan.user.push(event(user_commands::CREATED, created));
        }
        // A code to their phone lets them in from now on, unless somebody switched that off.
        let has_codes = self.user.0.ways.contains(user_commands::BY_CODE)
            || self.user.0.switched_off.has(user_commands::BY_CODE);
        if operation.sort == Sort::Phone && !has_codes {
            let way = json!({ "authMethod": user_commands::BY_CODE });
            plan.user.push(event(user_commands::ENABLED, way));
        }
        if self.membership.1 == 0 {
            let granted = json!({
                "membershipId": who.membership,
                "userId": who.user,
                "accountId": who.account,
                "roleKey": OWNER,
            });
            plan.membership.push(event(members::GRANTED, granted));
        }
        // What no history may hold is not stored, or nothing more could be decided on this one.
        let mut events = plan
            .account
            .iter()
            .chain(&plan.user)
            .chain(&plan.membership);
        if !events.all(|event| shapes::is_event(event.kind, &event.payload)) {
            return Err(refused("The request holds a text that is too long."));
        }
        Ok(plan)
    }
}

/// Registers whoever has this address or number, under this name. They are told before where the name everybody sees
/// may not be this one, or somebody has it. Whoever a wave of the waitlist let in is a founder from `founding` on.
/// `kept` is the id that was given to them before, and nobody else is told by it.
pub async fn register(
    commands: &Commands<'_>,
    (sort, value): (Sort, &str),
    named: Named<'_>,
    founding: Option<i64>,
    kept: Option<&str>,
) -> Result<Registered, Ended> {
    let operation = Operation::of(sort, value).ok_or_else(|| {
        let code = "registration_operation_contact_required";
        Answer::error(StatusCode::BAD_REQUEST, code, NO_CONTACT)
    })?;
    let name = match js::trim(named.name) {
        "" => operation.value.as_str(),
        name => name,
    };
    let db = commands.db;
    let mut tried = 0;
    loop {
        tried += 1;
        let claimed = operation.claimed(db).await?;
        let is_claimed = claimed.is_some();
        // A claim is of what was agreed to as well, and none here is of anything.
        if is_claimed && !named.agreed.is_nothing() {
            return Err(other_consent());
        }
        if claimed
            .as_ref()
            .is_some_and(|who| kept.is_some_and(|kept| who.user != kept))
        {
            return Err(disagrees());
        }
        let who = claimed.unwrap_or_else(|| Participants {
            account: create_id("acc"),
            user: kept.map_or_else(|| create_id("usr"), str::to_owned),
            membership: create_id("mbr"),
            name: name.to_owned(),
        });
        let found = Found::of(db, &who).await?;
        if !found.agrees(&operation, &who) {
            return Err(disagrees());
        }
        let names = [named.given, named.family];
        let plan = found.plan(&operation, (&who, names), founding)?;
        if !named.agreed.is_nothing() {
            return Err(registration_consent::superseded().into());
        }
        hold_name(db, &operation, &who).await?;
        let made = store(commands, (&operation, is_claimed), &who, &found, &plan).await;
        let why = match made {
            Ok(()) => {
                return Ok(Registered {
                    was_there: found.user.1 > 0,
                    user: who.user,
                    account: who.account,
                    membership: who.membership,
                });
            }
            Err(why) => why,
        };
        // Nothing of it is stored, unless only the answer was lost. Then the claim keeps the name.
        let _ = let_go(db, &operation, &who).await;
        match why {
            Lost::Overtaken if tried < TRIES => {}
            Lost::Overtaken => return Err(StoreError::Conflict.into()),
            Lost::Ended(ended) => return Err(ended),
        }
    }
}

/// `reservePersonalAccountDisplayName`: holds the name before the account is made, in a transaction of its own.
async fn hold_name(db: &Pool, operation: &Operation, who: &Participants) -> Result<(), Ended> {
    let key = name_key(&who.name);
    let named = rows::all(db, NAMED, &[Bind::Text(&key)]).await?;
    let is_theirs = |row: &Row| of(row, "account_id") == Some(&who.account);
    if !named.iter().all(is_theirs) {
        return Err(taken());
    }
    let texts = [&key, &who.account, &who.name, &operation.key];
    if !rows::all(db, HOLD, &texts.map(|it| Bind::Text(it)))
        .await?
        .is_empty()
    {
        return Ok(());
    }
    // `reclaimStrandedDisplayNameReservation`
    let held = rows::all(db, HELD, &[Bind::Text(&key)]).await?.pop();
    let stranded = held.filter(|row| of(row, "operation_key").is_none());
    let stranded = stranded.as_ref().and_then(|row| of(row, "account_id"));
    let stranded = stranded.ok_or_else(taken)?;
    let stream = Account::KIND.stream(stranded);
    if !read_stream(&mut db.session().await?, &stream, usize::MAX)
        .await?
        .is_empty()
    {
        return Err(taken());
    }
    let [key, account, name, operation] = texts.map(String::as_str);
    let adopted = [key, account, name, operation, stranded].map(Bind::Text);
    let adopted = rows::all(db, ADOPT, &adopted).await?;
    (!adopted.is_empty()).then_some(()).ok_or_else(taken)
}

fn of<'a>(row: &'a Row, name: &str) -> Option<&'a str> {
    row.get(name).and_then(Value::as_str)
}

/// `releaseUnclaimedDisplayNameReservation`: a name that is held for an account nobody claimed is let go.
async fn let_go(db: &Pool, operation: &Operation, who: &Participants) -> Result<(), Ended> {
    let claimed = operation.claimed(db).await?;
    if claimed.is_some_and(|claimed| claimed.account == who.account) {
        return Ok(());
    }
    let of = [&name_key(&who.name), &operation.key, &who.account];
    rows::all(db, LET_GO, &of.map(|it| Bind::Text(it))).await?;
    Ok(())
}

/// Why nothing was stored.
pub enum Lost {
    /// Another one that registers the same person was first.
    Overtaken,
    Ended(Ended),
}

impl From<StoreError> for Lost {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Ended(error.into()),
        }
    }
}

impl From<DbError> for Lost {
    fn from(error: DbError) -> Self {
        Self::Ended(error.into())
    }
}

impl From<Failure> for Lost {
    fn from(failure: Failure) -> Self {
        Self::Ended(failure.into())
    }
}

/// `appendPersonalIdentityRegistration`: all of it or nothing, and nothing where one of them changed meanwhile.
async fn store(
    commands: &Commands<'_>,
    (operation, is_claimed): (&Operation, bool),
    who: &Participants,
    found: &Found,
    plan: &Plan,
) -> Result<(), Lost> {
    let claims = match is_claimed {
        true => vec![],
        false => vec![operation.claims(who)],
    };
    let streams = [
        operation.stream(),
        Account::KIND.stream(&who.account),
        User::KIND.stream(&who.user),
        Member::KIND.stream(&who.membership),
    ];
    let writes = [
        (&claims, i64::from(is_claimed)),
        (&plan.account, found.account.1),
        (&plan.user, found.user.1),
        (&plan.membership, found.membership.1),
    ];
    let writes = streams.iter().zip(writes);
    let writes: Vec<Append<'_>> = writes
        .map(|(stream, (events, version))| Append {
            stream,
            expected: Expected::Version(version),
            context: &commands.context,
            events,
        })
        .collect();
    let makes = [found.account.1, found.user.1, found.membership.1].contains(&0);
    store_with(commands, &who.account, makes, &writes).await?;
    // `appendRegistrationCompleted`
    let told = json!({ "accountId": who.account, "userId": who.user });
    let stream = format!("{NAME}.registration-{}", who.account);
    let key = format!("{NAME}:registration:{}", who.account);
    tell(commands, &stream, &key, event(COMPLETED, told)).await;
    Ok(())
}

/// Stores all of it or nothing, in one transaction that has this account alone. `makes` says whether somebody is
/// made by it that others may rest a grant on.
pub async fn store_with(
    commands: &Commands<'_>,
    account: &str,
    makes: bool,
    writes: &[Append<'_>],
) -> Result<(), Lost> {
    let mut session = commands.db.session().await?;
    changes::begin(&mut session).await?;
    let stored = async {
        let scope = changes::account_scope(&commands.context.tenant_id, account);
        changes::hold(&mut session, &scope).await?;
        if makes {
            closing::enroll(&mut session).await?;
        }
        append_all(&mut session, writes).await?;
        Ok::<_, Lost>(())
    };
    if let Err(lost) = stored.await {
        // A connection that cannot roll back is closed, which does.
        let _ = session.rollback().await;
        return Err(lost);
    }
    session.commit().await?;
    Ok(())
}

/// `appendLifecycleEvent`: says once that something is done. It is done whatever comes of this.
pub async fn tell(commands: &Commands<'_>, stream: &str, key: &str, event: NewEvent) {
    let events = [Identified {
        id: format!("evt_lifecycle_{}", digest(key)),
        event,
    }];
    let told = AppendIdentified {
        stream,
        expected: Expected::Version(0),
        context: &commands.context,
        events: &events,
    };
    // As in the TypeScript, the answer names none of these commits.
    if let Ok(mut session) = commands.db.session().await {
        let _ = append_identified(&mut session, &[told]).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;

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

    fn of_phone() -> Operation {
        Operation::of(Sort::Phone, "+15550100199").unwrap()
    }

    fn who() -> Participants {
        Participants {
            account: "acc_1".into(),
            user: "usr_1".into(),
            membership: "mbr_1".into(),
            name: "Ada".into(),
        }
    }

    fn told<T: Told + Clone + Default>(id: &str, events: &[(&'static str, Value)]) -> (T, i64) {
        let events: Vec<Stored> = events
            .iter()
            .map(|(kind, payload)| stored(kind, payload.clone()))
            .collect();
        let owner = Owner::of(T::KIND, id, events.iter()).unwrap();
        (T::of(&owner).cloned().unwrap(), events.len() as i64)
    }

    fn plan(
        found: &Found,
        operation: &Operation,
        who: &Participants,
        founding: Option<i64>,
    ) -> Result<Plan, Ended> {
        found.plan(operation, (who, [" Ada ", "Lovelace"]), founding)
    }

    /// Everybody as a plan makes them.
    fn made(operation: &Operation) -> Found {
        let plan = plan(&Found::default(), operation, &who(), None).unwrap();
        let events = |events: &[NewEvent]| {
            let each = events.iter();
            each.map(|event| (event.kind, event.payload.clone()))
                .collect::<Vec<_>>()
        };
        Found {
            account: told("acc_1", &events(&plan.account)),
            user: told("usr_1", &events(&plan.user)),
            membership: told("mbr_1", &events(&plan.membership)),
        }
    }

    #[test]
    fn a_contact_names_its_registration_however_it_is_written() {
        let email = |value| Operation::of(Sort::Email, value).unwrap();
        assert_eq!(
            email(" Ada@Example.test ").key,
            email("ada@example.test").key
        );
        assert_eq!(
            email("ada@example.test").key,
            "identity.registration-operation:v1:email:ada@example.test"
        );
        assert_ne!(
            email("ada@example.test").digest,
            email("bob@example.test").digest
        );
        assert!(Operation::of(Sort::Email, "  ").is_none());
        let stream = of_phone().stream();
        assert!(!stream.contains("555") && stream.starts_with("identity.registration-operation-"));
    }

    #[test]
    fn names_that_look_alike_are_the_same() {
        for name in ["Ada  Cards", " ada cards ", "ADA\u{a0}cards", "ada\tcards"] {
            assert_eq!(name_key(name), "ada cards", "{name:?}");
        }
    }

    #[test]
    fn a_claim_is_read_as_it_was_written() {
        let operation = of_phone();
        let claim = operation.claims(&who());
        assert_eq!(operation.claim(&claim.payload), Ok(who()));
        for (field, value) in [
            ("operationKeyDigest", json!("0")),
            ("operationKeyVersion", json!("v2")),
            ("contactType", json!("email")),
            ("accountId", json!("usr_1")),
            ("userId", json!("usr_guest_checkout")),
            ("membershipId", json!("mbr_")),
            ("displayName", json!(" ")),
            ("displayNameKey", json!("bob")),
            ("claimedAt", json!("soon")),
            ("consents", Value::Null),
        ] {
            let mut other = claim.payload.clone();
            other[field] = value;
            assert_eq!(operation.claim(&other), Err(disagrees()), "{field}");
        }
        let mut agreed = claim.payload.clone();
        agreed["consents"] = json!([{ "policyKey": "terms" }]);
        assert_eq!(operation.claim(&agreed), Err(other_consent()));
    }

    #[test]
    fn somebody_new_is_made_whole_and_once() {
        for operation in [
            of_phone(),
            Operation::of(Sort::Email, "a@example.test").unwrap(),
        ] {
            let first = plan(&Found::default(), &operation, &who(), None).unwrap();
            let kinds = first.user.iter().map(|event| event.kind);
            let wanted: &[&str] = match operation.sort {
                Sort::Phone => &[user_commands::CREATED, user_commands::ENABLED],
                Sort::Email => &[user_commands::CREATED],
            };
            assert_eq!(kinds.collect::<Vec<_>>(), wanted);
            let created = &first.user[0].payload;
            assert_eq!(
                [&created["givenName"], &created["familyName"]],
                ["Ada", "Lovelace"]
            );
            assert_eq!((first.account.len(), first.membership.len()), (1, 1));
            let made = made(&operation);
            assert!(made.agrees(&operation, &who()));
            assert_eq!(plan(&made, &operation, &who(), None), Ok(Plan::default()));
        }
    }

    #[test]
    fn what_is_missing_is_made_up_for() {
        let (operation, all) = (of_phone(), made(&of_phone()));
        let part = Found {
            membership: Default::default(),
            ..all
        };
        assert!(part.agrees(&operation, &who()));
        let plan = plan(&part, &operation, &who(), None).unwrap();
        assert!(plan.account.is_empty() && plan.user.is_empty());
        assert_eq!(plan.membership[0].kind, members::GRANTED);
    }

    #[test]
    fn whoever_the_waitlist_let_in_is_a_founder_once() {
        let operation = Operation::of(Sort::Email, "a@example.test").unwrap();
        let plan_at = |found: &Found, at| plan(found, &operation, &who(), Some(at));
        let plan = |found: &Found| plan_at(found, 1_700_000_000_123);
        let first = plan(&Found::default()).unwrap().account;
        assert_eq!(first.len(), 2);
        let founding = json!({
            "betaAccessStartedAt": "2023-11-14T22:13:20.123Z",
            "foundersWindowEndsAt": "2024-01-13T22:13:20.123Z",
            "recipientEmail": "a@example.test",
        });
        assert_eq!((first[1].kind, &first[1].payload), (FOUNDER, &founding));
        // An account from before is one from now on, and stays it.
        let mut found = made(&operation);
        assert_eq!(plan(&found).unwrap().account.len(), 1);
        found.account.0.is_founder = true;
        assert_eq!(plan(&found), Ok(Plan::default()));
        assert!(plan(&Found::default()).is_ok_and(|plan| plan.membership.len() == 1));
        assert!(plan_at(&Found::default(), i64::MAX).is_err());
    }

    #[test]
    fn somebody_else_is_not_who_a_claim_says() {
        let operation = of_phone();
        let other = Participants {
            name: "Bob".into(),
            ..who()
        };
        assert!(!made(&operation).agrees(&operation, &other));
        let other = Participants {
            user: "usr_2".into(),
            ..who()
        };
        assert!(!made(&operation).agrees(&operation, &other));
        let number = Operation::of(Sort::Phone, "+15550100198").unwrap();
        assert!(!made(&operation).agrees(&number, &who()));
        let mut suspended = made(&operation);
        suspended.user.0.is_suspended = true;
        assert!(!suspended.agrees(&operation, &who()));
    }

    #[test]
    fn a_name_that_is_not_allowed_makes_nobody() {
        let who = Participants {
            name: "http://ada.example".into(),
            ..who()
        };
        let Err(Ended::Told(refused)) = plan(&Found::default(), &of_phone(), &who, None) else {
            panic!("somebody was made");
        };
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
    }
}

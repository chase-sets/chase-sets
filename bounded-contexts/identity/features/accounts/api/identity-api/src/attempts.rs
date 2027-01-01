//! An attempt at a change: the key its caller sent, what they ask for, and the receipt that proves
//! what came of it. `account-management/domain/attempt.ts` and `contract.ts`.
//!
//! An attempt has a stream of its own, which holds its receipt alone. Both hosts write and prove the same
//! ones, so every digest here is made of the same bytes.

use crate::{
    api_key_changes as keys, members,
    owners::{self, Kind},
    shapes::instant_ms,
};
use chase_sets_easypost::choice::Decision;
use chase_sets_event_store::{Recorded, create_id};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub const RECEIPT: &str = "identity.account-management-mutation-attempt.committed";
/// Whether an address is to be the usual one, and which one is wanted of two ways to write it.
pub const IS_USUAL: &str = "makeDefault";
pub const DECISION: &str = "addressVerificationDecision";
/// The longest text a request may hold, and the longest id.
const LONGEST: usize = 1_000;
const LONGEST_ID: usize = 100;
/// More events than any history is read for.
pub const MOST: usize = 10_000;

/// A change somebody can ask after: `MutationAction`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Action {
    UpdateUser,
    CreateInvitation,
    ResendInvitation,
    CancelInvitation,
    UpdateProfile,
    CreateAddress,
    UpdateAddress,
    /// Makes an address the usual one.
    UseAddress,
    ArchiveAddress,
    /// Takes back a consent.
    Withdraw,
    /// Gives a member another role.
    ChangeRole,
    /// Ends a membership.
    Revoke,
    /// Begins one again that was ended.
    Reinstate,
    CreateApiKey,
    RotateApiKey,
    RevokeApiKey,
}

impl Action {
    pub const ALL: [Self; 16] = [
        Self::UpdateUser,
        Self::CreateInvitation,
        Self::ResendInvitation,
        Self::CancelInvitation,
        Self::UpdateProfile,
        Self::CreateAddress,
        Self::UpdateAddress,
        Self::UseAddress,
        Self::ArchiveAddress,
        Self::Withdraw,
        Self::ChangeRole,
        Self::Revoke,
        Self::Reinstate,
        Self::CreateApiKey,
        Self::RotateApiKey,
        Self::RevokeApiKey,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::UpdateUser => "update-user",
            Self::CreateInvitation => "create-invitation",
            Self::ResendInvitation => "resend-invitation",
            Self::CancelInvitation => "cancel-invitation",
            Self::UpdateProfile => "update-profile",
            Self::CreateAddress => "create",
            Self::UpdateAddress => "update",
            Self::UseAddress => "default",
            Self::ArchiveAddress => "archive",
            Self::Withdraw => "withdraw",
            Self::ChangeRole => "change-role",
            Self::Revoke => "revoke",
            Self::Reinstate => "reinstate",
            Self::CreateApiKey => "create-api-key",
            Self::RotateApiKey => "rotate-api-key",
            Self::RevokeApiKey => "revoke-api-key",
        }
    }

    /// `parseActionTarget`: what a caller asks after. None for what they cannot have attempted.
    pub fn asked(name: &str, target: Option<&str>) -> Option<Self> {
        let action = Self::ALL.into_iter().find(|it| it.name() == name)?;
        action.is_at(target).then_some(action)
    }

    /// Whether this can be done to that. What is made is not named by who asks for it.
    fn is_at(self, target: Option<&str>) -> bool {
        match (self.of(), target) {
            (Some((prefix, _)), Some(target)) => is_bounded(target, prefix),
            (of, target) => of.is_none() && target.is_none(),
        }
    }

    /// `assertMutationPermission`. None where it depends on whose it is.
    pub fn permission(self) -> Option<&'static str> {
        match self.kind() {
            Kind::User | Kind::ApiKey => Some("security.manage"),
            Kind::Invitation | Kind::Membership => Some("memberships.manage"),
            Kind::Account | Kind::Book => Some("accounts.manage"),
            Kind::Consent => None,
        }
    }

    /// The prefix of the ids of what is changed, and what a refusal of one calls it. None where it is made.
    pub fn of(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::UpdateUser => Some(("usr", "userId")),
            Self::CreateInvitation | Self::CreateAddress | Self::CreateApiKey => None,
            Self::ResendInvitation | Self::CancelInvitation => Some(("ivt", "invitationId")),
            Self::UpdateProfile => Some(("acc", "accountId")),
            Self::UpdateAddress | Self::UseAddress | Self::ArchiveAddress => {
                Some(("adr", "shippingAddressId"))
            }
            Self::Withdraw => Some(("cns", "consentId")),
            Self::ChangeRole | Self::Revoke | Self::Reinstate => Some(("mbr", "membershipId")),
            Self::RotateApiKey | Self::RevokeApiKey => Some(("key", "apiKeyId")),
        }
    }

    /// `generatedId`: of what an attempt makes, so that the same attempt makes the same.
    pub fn made(self, stream: &str) -> String {
        const LETTERS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
        let prefix = match self {
            Self::CreateApiKey => "key",
            Self::CreateAddress => "adr",
            _ => "ivt",
        };
        let digest = digest(&json!({ "selector": stream, "prefix": prefix }));
        let number = u128::from_str_radix(&digest[..32], 16).unwrap_or_default();
        let letters = (0..26).rev().map(|at| number >> (5 * at) & 31);
        let letters = letters.map(|letter| char::from(LETTERS[letter as usize]));
        format!("{prefix}_{}", letters.collect::<String>())
    }

    /// What kind of owner it changes: `ownerForRequest`.
    pub fn kind(self) -> Kind {
        match self {
            Self::UpdateUser => Kind::User,
            Self::CreateInvitation | Self::ResendInvitation | Self::CancelInvitation => {
                Kind::Invitation
            }
            Self::UpdateProfile => Kind::Account,
            Self::CreateAddress | Self::UpdateAddress | Self::UseAddress | Self::ArchiveAddress => {
                Kind::Book
            }
            Self::Withdraw => Kind::Consent,
            Self::ChangeRole | Self::Revoke | Self::Reinstate => Kind::Membership,
            Self::CreateApiKey | Self::RotateApiKey | Self::RevokeApiKey => Kind::ApiKey,
        }
    }

    /// `actionFields`
    pub fn fields(self) -> &'static [&'static str] {
        match self {
            Self::UpdateUser => &["displayName", "givenName", "familyName"],
            Self::CreateInvitation => {
                &["accountId", "email", "roleKey", "invitationId", "expiresAt"]
            }
            Self::ResendInvitation => &["expiresAt"],
            Self::UpdateProfile => &["name", "displayName"],
            Self::CreateAddress | Self::UpdateAddress => &[
                "label",
                "name",
                "company",
                "line1",
                "line2",
                "city",
                "state",
                "postalCode",
                "country",
                "phone",
                "email",
                "makeDefault",
                "addressVerificationDecision",
            ],
            Self::ChangeRole => &["roleKey"],
            Self::CreateApiKey => &["userId", "name"],
            Self::CancelInvitation
            | Self::UseAddress
            | Self::ArchiveAddress
            | Self::Withdraw
            | Self::Revoke
            | Self::Reinstate
            | Self::RotateApiKey
            | Self::RevokeApiKey => &[],
        }
    }

    /// `actionEventTypes`: all of them are stored, or none where nothing changes.
    pub fn events(self) -> &'static [&'static str] {
        match self {
            Self::UpdateUser => &[owners::RENAMED],
            Self::CreateInvitation => &[owners::INVITED],
            Self::ResendInvitation => &[owners::RESENT],
            Self::CancelInvitation => &[owners::CANCELLED],
            Self::UpdateProfile => &[owners::PROFILED],
            Self::CreateAddress => &[owners::PLACED],
            Self::UpdateAddress => &[owners::REPLACED],
            Self::UseAddress => &[owners::USUAL],
            Self::ArchiveAddress => &[owners::ARCHIVED],
            Self::Withdraw => &[owners::WITHDRAWN],
            Self::ChangeRole => &[members::ROLE_CHANGED],
            Self::Revoke => &[members::REVOKED],
            Self::Reinstate => &[members::REINSTATED],
            Self::CreateApiKey => &[keys::CREATED, keys::PROVED],
            Self::RotateApiKey => &[keys::ROTATED, keys::PROVED],
            Self::RevokeApiKey => &[keys::REVOKED],
        }
    }

    /// Whether nobody may change what depends on the account while it is made: `eligibilityScopeKeys`.
    pub fn holds_account(self) -> bool {
        matches!(self, Self::CreateInvitation | Self::UpdateProfile)
    }

    /// Whether it says where something is sent, which the carrier is asked about first.
    pub fn says_where(self) -> bool {
        matches!(self, Self::CreateAddress | Self::UpdateAddress)
    }

    /// Whether it makes what a program signs in with, which is told once: to the request that made it.
    pub fn makes_a_secret(self) -> bool {
        matches!(self, Self::CreateApiKey | Self::RotateApiKey)
    }

    /// Whether it never leaves things as they are.
    fn always_changes(self) -> bool {
        matches!(
            self,
            Self::CreateInvitation | Self::ResendInvitation | Self::CreateAddress
        ) || self.makes_a_secret()
    }
}

/// Whose attempt it is. The same key is another attempt for another account.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Binding<'a> {
    pub tenant: &'a str,
    pub user: &'a str,
    pub account: &'a str,
}

impl Binding<'_> {
    pub fn json(self) -> Value {
        json!({ "tenantId": self.tenant, "userId": self.user, "accountId": self.account })
    }

    fn is_valid(self) -> bool {
        let tenant = self.tenant.strip_prefix("tnt_");
        tenant.is_some_and(|rest| is_token(rest, 80))
            && is_bounded(self.user, "usr")
            && is_bounded(self.account, "acc")
    }

    /// `attemptStreamId`. None for a caller whose ids are none.
    pub fn stream(self, key: &Key) -> Option<String> {
        let selector = json!({
            "version": 1,
            "tenantId": self.tenant,
            "userId": self.user,
            "accountId": self.account,
            "key": key.0,
        });
        let digest = digest(&selector);
        self.is_valid()
            .then(|| format!("identity.account-management-mutation-attempt-{digest}"))
    }
}

/// An `Idempotency-Key`: a random UUID.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Key(String);

impl Key {
    /// `parseAttemptKey`
    pub fn read(given: &str) -> Option<Self> {
        let given = given.to_ascii_lowercase();
        let is_one = given.len() == 36
            && given.bytes().enumerate().all(|(at, byte)| match at {
                8 | 13 | 18 | 23 => byte == b'-',
                14 => byte == b'4',
                19 => b"89ab".contains(&byte),
                _ => is_hex(byte),
            });
        is_one.then_some(Self(given))
    }

    pub fn text(&self) -> &str {
        &self.0
    }
}

/// `isRequestedExpiry`: a time that a column can hold, so no zone is 16 hours or more away.
/// One in an event may be.
pub fn is_expiry(at: &str) -> bool {
    let zone = at.rfind(['+', '-']).and_then(|sign| at.get(sign + 1..));
    // The last hyphen of a time that ends in `Z` is that of its day.
    let is_near = at.ends_with('Z') || zone.is_some_and(|zone| zone < "16");
    is_near && instant_ms(at).is_some()
}

/// What a caller asks for, as an attempt remembers it.
#[derive(Clone, Debug, PartialEq)]
pub struct Request {
    pub action: Action,
    pub fields: Map<String, Value>,
    pub hash: String,
}

impl Request {
    /// `canonicalRequest`. None for a request that is not valid, of which nothing is recorded.
    pub fn read(action: Action, target: Option<&str>, body: &Value) -> Option<Self> {
        let given = closed(body, action.fields()).filter(|_| action.is_at(target))?;
        let mut fields = Map::new();
        for name in action.fields() {
            let value = match given.get(*name) {
                None => continue,
                Some(Value::Bool(is)) if *name == IS_USUAL => (*is).into(),
                Some(_) if *name == IS_USUAL => return None,
                Some(Value::String(text)) if js::length(text) <= LONGEST => {
                    let text = js::trim(text);
                    match *name {
                        "email" => text.to_lowercase().into(),
                        "state" | "country" => text.to_uppercase().into(),
                        _ => text.into(),
                    }
                }
                Some(Value::Null) => Value::Null,
                Some(_) => return None,
            };
            fields.insert((*name).to_owned(), value);
        }
        let is = |name: &str, is_needed: bool, is_valid: fn(&str) -> bool| match fields.get(name) {
            None => !is_needed,
            Some(value) => value.as_str().is_some_and(is_valid),
        };
        let is_making = action == Action::CreateInvitation;
        let is_until = is_making || action == Action::ResendInvitation;
        let is_valid = is("invitationId", is_making, |id| is_bounded(id, "ivt"))
            && is("expiresAt", is_until, is_expiry)
            && is("accountId", false, |id| is_bounded(id, "acc"))
            && is("userId", false, |id| is_bounded(id, "usr"))
            && is("roleKey", false, owners::is_grantable)
            && (fields.get(DECISION).is_none_or(Value::is_null)
                || is(DECISION, false, |text| Decision::named(text).is_some()));
        // Asking again later is the same request: what is made has its id from the attempt.
        let mut told = fields.clone();
        told.retain(|name, _| !["invitationId", "expiresAt"].contains(&name.as_str()));
        let asked = json!({
            "version": 1,
            "action": action.name(),
            "target": target,
            "fields": told,
        });
        is_valid.then(|| Self {
            action,
            hash: digest(&asked),
            fields,
        })
    }

    /// A field as text, empty when it was left out.
    pub fn text(&self, name: &str) -> &str {
        self.fields
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or_default()
    }
}

/// What a change made of its owner: `SafeOwner`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Current {
    pub id: String,
    pub version: i64,
    pub status: &'static str,
}

impl Current {
    pub fn json(&self) -> Value {
        json!({ "id": self.id, "version": self.version, "status": self.status })
    }
}

/// An event a receipt names.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub id: String,
    pub kind: String,
    pub digest: String,
}

impl Proof {
    /// Of an event that is about to be stored under an id made here.
    pub fn new(kind: &str, payload: &Value) -> Self {
        Self {
            id: create_id("evt"),
            kind: kind.to_owned(),
            digest: digest(payload),
        }
    }

    pub fn is_of(&self, stored: &Recorded) -> bool {
        let event = &stored.event;
        event.id == self.id && event.kind == self.kind && digest(&event.payload) == self.digest
    }
}

/// What an attempt did.
#[derive(Clone, Debug, PartialEq)]
pub struct Receipt {
    pub hash: String,
    /// The owner's stream, and what kind of owner it is.
    pub owner: String,
    pub category: String,
    pub prior: i64,
    pub events: Vec<Proof>,
    /// The owner as the change left it.
    pub result: Current,
}

/// Why a stored attempt cannot be answered from.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unproved {
    /// It is an attempt at something else.
    Another,
    Damaged,
}

impl Receipt {
    pub fn committed(&self) -> i64 {
        self.result.version
    }

    pub fn json(&self, action: Action, target: Option<&str>, binding: Binding<'_>) -> Value {
        let mut result = self.result.json();
        result["changed"] = (!self.events.is_empty()).into();
        let events = self
            .events
            .iter()
            .map(|event| json!({ "id": event.id, "type": event.kind, "digest": event.digest }));
        json!({
            "schemaVersion": 1,
            "binding": binding.json(),
            "action": action.name(),
            "target": target,
            "owner": self.owner,
            "category": self.category,
            "hash": self.hash,
            "priorVersion": self.prior,
            "committedVersion": self.committed(),
            "events": events.collect::<Vec<_>>(),
            "result": result,
        })
    }

    /// `validateReceiptHistory`, of a stream that is not empty.
    pub fn read(
        history: &[Recorded],
        action: Action,
        target: Option<&str>,
        binding: Binding<'_>,
    ) -> Result<Self, Unproved> {
        let [one] = history else {
            return Err(Unproved::Damaged);
        };
        let event = &one.event;
        let is_theirs = event.kind == RECEIPT
            && one.tenant_id == binding.tenant
            && event.performed_by_user_id == binding.user
            && event.for_account_id == binding.account
            && closed(&event.metadata, &[]).is_some();
        let names = [
            "schemaVersion",
            "binding",
            "action",
            "target",
            "owner",
            "category",
            "hash",
            "priorVersion",
            "committedVersion",
            "events",
            "result",
        ];
        let raw = closed(&event.payload, &names).filter(|_| is_theirs);
        let raw = raw.ok_or(Unproved::Damaged)?;
        let bound = raw.get("binding");
        let bound = bound.filter(|it| closed(it, &["tenantId", "userId", "accountId"]).is_some());
        let bound = bound.ok_or(Unproved::Damaged)?;
        let is = |name: &str, value: Value| raw.get(name) == Some(&value);
        if *bound != binding.json()
            || !is("action", action.name().into())
            || !is("target", target.into())
        {
            return Err(Unproved::Another);
        }
        Self::told(raw, action).ok_or(Unproved::Damaged)
    }

    fn told(raw: &Map<String, Value>, action: Action) -> Option<Self> {
        let whole = |value: Option<&Value>| {
            let whole = value.and_then(Value::as_f64)?;
            let is_whole = whole.fract() == 0.0 && (0.0..=MOST as f64).contains(&whole);
            is_whole.then_some(whole as i64)
        };
        let text = |name: &str| raw.get(name).and_then(Value::as_str).map(str::to_owned);
        let (prior, committed) = (
            whole(raw.get("priorVersion"))?,
            whole(raw.get("committedVersion"))?,
        );
        let events = proofs(raw.get("events")?, action)?;
        let result = closed(raw.get("result")?, &["id", "version", "status", "changed"])?;
        let status = result.get("status")?.as_str()?;
        let status = owners::STATUSES.into_iter().find(|it| *it == status)?;
        let id = result.get("id")?.as_str()?;
        let is_proved = whole(raw.get("schemaVersion")) == Some(1)
            && whole(result.get("version")) == Some(committed)
            && result.get("changed")?.as_bool()? != events.is_empty()
            && committed - prior == events.len() as i64
            && js::length(id) <= LONGEST_ID;
        let hash = text("hash").filter(|hash| is_digest(hash))?;
        is_proved.then_some(Self {
            hash,
            owner: text("owner")?,
            category: text("category")?,
            prior,
            events,
            result: Current {
                id: id.to_owned(),
                version: committed,
                status,
            },
        })
    }
}

/// `validateEventProofs`
fn proofs(value: &Value, action: Action) -> Option<Vec<Proof>> {
    let (given, wanted) = (value.as_array()?, action.events());
    let mut proofs: Vec<Proof> = Vec::with_capacity(given.len());
    for (proof, kind) in given.iter().zip(wanted) {
        let proof = closed(proof, &["id", "type", "digest"])?;
        let text = |name: &str| proof.get(name).and_then(Value::as_str);
        let id = text("id").filter(|id| {
            let rest = id.strip_prefix("evt_");
            rest.is_some_and(|rest| is_token(rest, 90))
        })?;
        let is_new = proofs.iter().all(|other| other.id != id);
        let digest = text("digest").filter(|digest| is_digest(digest))?;
        if text("type") != Some(kind) || !is_new {
            return None;
        }
        proofs.push(Proof {
            id: id.to_owned(),
            kind: (*kind).to_owned(),
            digest: digest.to_owned(),
        });
    }
    let is_whole = given.len() == wanted.len() || (given.is_empty() && !action.always_changes());
    is_whole.then_some(proofs)
}

/// `closedObject`: an object that has no other fields.
pub fn closed<'a>(value: &'a Value, names: &[&str]) -> Option<&'a Map<String, Value>> {
    let fields = value.as_object()?;
    let is_known = |name: &String| names.contains(&name.as_str());
    fields.keys().all(is_known).then_some(fields)
}

/// `digest`: of JSON whose keys are in one order. None of the keys here is a number, which JavaScript
/// would put first.
pub fn digest(value: &Value) -> String {
    digest_of(js::identity(value).as_bytes())
}

pub fn digest_of(bytes: &[u8]) -> String {
    let hash = Sha256::digest(bytes);
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn is_bounded(id: &str, prefix: &str) -> bool {
    let rest = id.strip_prefix(prefix);
    js::length(id) <= LONGEST_ID && rest.is_some_and(|rest| rest.starts_with('_'))
}

fn is_token(text: &str, most: usize) -> bool {
    let is_part = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    (1..=most).contains(&text.len()) && text.bytes().all(is_part)
}

fn is_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

pub fn is_digest(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(is_hex)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;

    const KEY: &str = "0f8fad5b-d9cb-4a3b-8c1d-7a9f2f6b1c2d";
    const WHOSE: Binding<'_> = Binding {
        tenant: "tnt_identity",
        user: "usr_1",
        account: "acc_1",
    };

    /// The digests here are what `digest` of attempt.ts makes of the same.
    #[test]
    fn an_attempt_is_where_the_typescript_looks_for_it() {
        let key = Key::read(KEY).unwrap();
        assert_eq!(
            WHOSE.stream(&key).unwrap(),
            "identity.account-management-mutation-attempt-f86271f7b027c442793c5a8a374e9cc2505f42ec6b31130341469cbf79601bb6"
        );
        for other in [
            Binding {
                tenant: "identity",
                ..WHOSE
            },
            Binding {
                user: "acc_1",
                ..WHOSE
            },
            Binding {
                account: "",
                ..WHOSE
            },
        ] {
            assert_eq!(other.stream(&key), None);
        }
    }

    #[test]
    fn a_key_is_a_random_uuid_however_it_is_written() {
        assert_eq!(Key::read(&KEY.to_uppercase()), Key::read(KEY));
        for other in [
            "",
            "0f8fad5b-d9cb-1a3b-8c1d-7a9f2f6b1c2d",
            "0f8fad5b-d9cb-4a3b-cc1d-7a9f2f6b1c2d",
            "0f8fad5bd9cb4a3b8c1d7a9f2f6b1c2d",
            "0f8fad5b-d9cb-4a3b-8c1d-7a9f2f6b1c2g",
            "0f8fad5b-d9cb-4a3b-8c1d-7a9f2f6b1c2\u{e9}",
            " 0f8fad5b-d9cb-4a3b-8c1d-7a9f2f6b1c2d",
        ] {
            assert!(Key::read(other).is_none());
        }
    }

    fn read(body: &Value) -> Option<Request> {
        Request::read(Action::UpdateUser, Some("usr_1"), body)
    }

    #[test]
    fn a_request_is_what_it_asks_for_and_not_how_it_is_written() {
        let body = json!({ "givenName": null, "displayName": " Zo\u{eb} \u{1f0a1} \"Q\"\u{feff}" });
        let request = read(&body).unwrap();
        assert_eq!(request.text("displayName"), "Zo\u{eb} \u{1f0a1} \"Q\"");
        assert_eq!(
            (request.text("givenName"), request.text("familyName")),
            ("", "")
        );
        assert_eq!(
            request.hash,
            "8eaeec86f31857f42e69aa7004b1812fc04cef19dd98342a4334f40467f0f9d1"
        );
        // Nothing and an empty text are not the same request, though they ask for the same.
        let other = json!({ "displayName": "Zo\u{eb} \u{1f0a1} \"Q\"", "givenName": "" });
        assert_ne!(read(&other).unwrap().hash, request.hash);
    }

    #[test]
    fn a_request_that_asks_for_something_else_is_none() {
        assert!(read(&json!({ "displayName": "\u{1f0a1}".repeat(500) })).is_some());
        for body in [
            json!(null),
            json!([]),
            json!("x"),
            json!({ "displayName": 7 }),
            json!({ "displayName": "x", "status": "active" }),
            json!({ "displayName": "\u{1f0a1}".repeat(501) }),
        ] {
            assert!(read(&body).is_none());
        }
        let long = format!("usr_{}", "1".repeat(97));
        for target in ["", "usr", "acc_1", &long] {
            let asked = Request::read(Action::UpdateUser, Some(target), &json!({}));
            assert!(asked.is_none());
        }
        assert_eq!(
            Action::asked("update-user", Some("usr_1")),
            Some(Action::UpdateUser)
        );
        assert_eq!(
            Action::asked("create-invitation", None),
            Some(Action::CreateInvitation)
        );
        for (action, target) in [
            ("update-user", None),
            ("update-user", Some("acc_1")),
            ("create", Some("acc_1")),
            ("update-profile", Some("usr_1")),
            ("update-profile", None),
            ("toString", Some("usr_1")),
            ("create-invitation", Some("ivt_1")),
            ("cancel-invitation", None),
            ("resend-invitation", Some("usr_1")),
            ("change-role", None),
            ("revoke", Some("ivt_1")),
            ("reinstate", Some("usr_1")),
            ("create-api-key", Some("key_1")),
            ("rotate-api-key", None),
            ("revoke-api-key", Some("usr_1")),
        ] {
            assert_eq!(Action::asked(action, target), None);
        }
    }

    fn invited() -> Value {
        json!({
            "accountId": "acc_1",
            "email": " ZO\u{cb}@Example.test",
            "roleKey": "viewer ",
            "invitationId": "ivt_1",
            "expiresAt": "2026-12-28T00:00:00Z",
        })
    }

    #[test]
    fn an_invitation_that_is_asked_for_again_is_the_same() {
        let read = |body: &Value| Request::read(Action::CreateInvitation, None, body);
        let request = read(&invited()).unwrap();
        assert_eq!(request.text("email"), "zo\u{eb}@example.test");
        assert_eq!(
            request.hash,
            "9604a1b830c1f92fab10886fab1efb74d2c49cf981e1f8daeb6459defcdc683d"
        );
        let mut again = invited();
        again["invitationId"] = "ivt_2".into();
        again["expiresAt"] = "2027-12-28T00:00:00Z".into();
        assert_eq!(read(&again).unwrap().hash, request.hash);
        for (field, value) in [
            ("invitationId", json!("usr_1")),
            ("invitationId", Value::Null),
            ("expiresAt", json!("tomorrow")),
            ("accountId", json!("usr_1")),
            ("accountId", Value::Null),
            ("roleKey", json!("platform-admin")),
            ("roleKey", Value::Null),
            ("email", json!(7)),
            ("status", json!("accepted")),
        ] {
            let mut body = invited();
            body[field] = value;
            assert!(read(&body).is_none(), "{field}");
        }
        for (field, is_needed) in [
            ("invitationId", true),
            ("expiresAt", true),
            ("accountId", false),
            ("roleKey", false),
            ("email", false),
        ] {
            let mut body = invited();
            body.as_object_mut().unwrap().remove(field);
            assert_eq!(read(&body).is_none(), is_needed, "{field}");
        }
        let resend = |body: &Value| Request::read(Action::ResendInvitation, Some("ivt_1"), body);
        assert!(resend(&json!({ "expiresAt": " 2026-12-28T00:00:00Z " })).is_some());
        assert_eq!(resend(&json!({})), None);
        for (at, is_one) in [
            ("2026-11-27T12:00:00.123+15:59", true),
            ("2026-11-27T12:00:00-15:59", true),
            ("2026-11-27T12:00:00-00:00", true),
            ("2026-11-27T12:00:00+16:00", false),
            ("2026-11-27T12:00:00-16:00", false),
            ("2026-11-27T12:00:00", false),
            ("2026-11-27T24:00:00Z", false),
            ("2026-02-30T12:00:00Z", false),
            ("2026-11-27", false),
        ] {
            let asked = resend(&json!({ "expiresAt": at }));
            assert_eq!(asked.is_some(), is_one, "{at}");
        }
        assert!(instant_ms("2026-11-27T12:00:00+16:00").is_some());
    }

    #[test]
    fn what_an_attempt_makes_has_its_id_from_the_attempt() {
        let stream = WHOSE.stream(&Key::read(KEY).unwrap()).unwrap();
        let made = |action: Action| action.made(&stream);
        assert_eq!(
            made(Action::CreateInvitation),
            "ivt_1SHGRQBQMY395CTRJ8JS8E8YM1"
        );
        assert_eq!(made(Action::CreateApiKey), "key_0WX9E39ZQW3XK55WHM4EG6FNMT");
    }

    #[test]
    fn a_receipt_of_something_made_names_what_made_it() {
        let action = Action::CreateInvitation;
        let read = |events: Vec<Proof>| {
            let receipt = Receipt {
                owner: "identity.invitation-ivt_1".into(),
                category: "invitation".into(),
                ..receipt(events)
            };
            let told = receipt.json(action, None, WHOSE);
            assert_eq!(told["target"], Value::Null);
            Receipt::read(&[stored(told)], action, None, WHOSE)
        };
        assert!(read(vec![Proof::new(owners::INVITED, &json!({}))]).is_ok());
        assert_eq!(read(vec![]), Err(Unproved::Damaged));
    }

    #[test]
    fn a_key_is_asked_for_by_whom_it_is_for_and_a_name() {
        let read = |body: Value| Request::read(Action::CreateApiKey, None, &body);
        let request = read(json!({ "userId": " usr_1 ", "name": " Mine " })).unwrap();
        assert_eq!(
            (request.text("userId"), request.text("name")),
            ("usr_1", "Mine")
        );
        assert_eq!(
            request.hash,
            "8a4c0768a4dd4c45160ad329c145e0d23226628e82b43423d05c41b0877bf592"
        );
        assert!(read(json!({})).is_some());
        for body in [
            json!({ "userId": "acc_1" }),
            json!({ "userId": null }),
            json!({ "userId": format!("usr_{}", "1".repeat(97)) }),
            json!({ "name": 7 }),
            json!({ "name": "x", "secret": "x" }),
        ] {
            assert!(read(body.clone()).is_none(), "{body}");
        }
        for action in [Action::RotateApiKey, Action::RevokeApiKey] {
            assert!(Request::read(action, Some("key_1"), &json!({})).is_some());
            assert!(Request::read(action, Some("usr_1"), &json!({})).is_none());
            assert!(Request::read(action, Some("key_1"), &json!({ "name": "x" })).is_none());
        }
    }

    #[test]
    fn a_receipt_of_a_secret_names_both_events_in_their_order() {
        let action = Action::RotateApiKey;
        let read = |kinds: &[&str]| {
            let events = kinds.iter().map(|kind| Proof::new(kind, &json!({})));
            let receipt = receipt(events.collect());
            let told = receipt.json(action, Some("key_1"), WHOSE);
            Receipt::read(&[stored(told)], action, Some("key_1"), WHOSE)
        };
        assert!(read(&[keys::ROTATED, keys::PROVED]).is_ok());
        for kinds in [
            &[][..],
            &[keys::ROTATED],
            &[keys::PROVED, keys::ROTATED],
            &[keys::CREATED, keys::PROVED],
            &[keys::ROTATED, keys::PROVED, keys::PROVED],
        ] {
            assert_eq!(read(kinds), Err(Unproved::Damaged));
        }
    }

    fn receipt(events: Vec<Proof>) -> Receipt {
        let version = 3 + events.len() as i64;
        Receipt {
            hash: "a1".repeat(32),
            owner: "identity.user-usr_1".into(),
            category: "user".into(),
            prior: 3,
            events,
            result: Current {
                id: "usr_1".into(),
                version,
                status: "active",
            },
        }
    }

    fn stored(payload: Value) -> Recorded {
        Recorded {
            event: Stored {
                id: "evt_1".into(),
                version: 1,
                position: 9,
                kind: RECEIPT.into(),
                payload,
                metadata: json!({}),
                performed_by_user_id: "usr_1".into(),
                for_account_id: "acc_1".into(),
            },
            tenant_id: "tnt_identity".into(),
            occurred_at: "2026-12-28T00:00:00.000Z".into(),
            recorded_at: "2026-12-28T00:00:00.000Z".into(),
        }
    }

    fn again(history: &[Recorded]) -> Result<Receipt, Unproved> {
        Receipt::read(history, Action::UpdateUser, Some("usr_1"), WHOSE)
    }

    #[test]
    fn a_receipt_reads_as_it_was_written() {
        let proof = Proof::new(owners::RENAMED, &json!({ "displayName": "Zo\u{eb}" }));
        for events in [vec![], vec![proof]] {
            let receipt = receipt(events);
            let told = receipt.json(Action::UpdateUser, Some("usr_1"), WHOSE);
            assert_eq!(again(&[stored(told)]), Ok(receipt));
        }
    }

    #[test]
    fn a_receipt_that_proves_nothing_is_not_believed() {
        let proof = Proof::new(owners::RENAMED, &json!({}));
        let told = receipt(vec![proof]).json(Action::UpdateUser, Some("usr_1"), WHOSE);
        let changed = |path: &str, value: Value| {
            let mut told = told.clone();
            *told.pointer_mut(path).unwrap() = value;
            again(&[stored(told)])
        };
        for (path, value) in [
            ("/binding/accountId", json!("acc_2")),
            ("/action", json!("update-profile")),
            ("/target", json!("usr_2")),
        ] {
            assert_eq!(changed(path, value), Err(Unproved::Another), "{path}");
        }
        for (path, value) in [
            ("/schemaVersion", json!(2)),
            ("/binding", json!({ "tenantId": "tnt_identity", "more": 1 })),
            ("/hash", json!("A1".repeat(32))),
            ("/priorVersion", json!(2)),
            ("/priorVersion", json!(-1)),
            ("/committedVersion", json!(4.5)),
            ("/events", json!([])),
            ("/events/0/id", json!("evt_")),
            ("/events/0/type", json!("identity.user.suspended")),
            ("/events/0/digest", json!("a1")),
            ("/result/version", json!(3)),
            ("/result/status", json!("gone")),
            ("/result/changed", json!(false)),
        ] {
            assert_eq!(changed(path, value), Err(Unproved::Damaged), "{path}");
        }
        let mut more = told.clone();
        more["note"] = "x".into();
        assert_eq!(again(&[stored(more)]), Err(Unproved::Damaged));
        assert_eq!(again(&[]), Err(Unproved::Damaged));
        let twice = [stored(told.clone()), stored(told.clone())];
        assert_eq!(again(&twice), Err(Unproved::Damaged));
        for change in [
            (|it: &mut Recorded| it.tenant_id = "tnt_2".into()) as fn(&mut Recorded),
            |it| it.event.performed_by_user_id = "usr_2".into(),
            |it| it.event.for_account_id = "acc_2".into(),
            |it| it.event.kind = owners::RENAMED.into(),
            |it| it.event.metadata = json!({ "a": 1 }),
        ] {
            let mut other = stored(told.clone());
            change(&mut other);
            assert_eq!(again(&[other]), Err(Unproved::Damaged));
        }
    }
}

//! What a change is made to, as its stream says: `account-management/api/owners.ts`. A history that is
//! not whole and valid proves nothing, so nothing is decided on it.

use crate::{
    api_key_changes::ApiKey,
    attempts::{Action, Current, MOST, Request},
    books::Book,
    consents::Consent,
    members::Member,
    names,
    shapes::{self, ROLES},
    switched_off::{SwitchedOff, is_last_passkey_gone},
};
use chase_sets_event_store::{NewEvent, Recorded, Stored};
use chase_sets_identity_account_state::fold;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::{collections::BTreeSet, fmt};

pub const RENAMED: &str = "identity.user.profile-updated";
pub const INVITED: &str = "identity.invitation.created";
pub const RESENT: &str = "identity.invitation.resent";
pub const CANCELLED: &str = "identity.invitation.cancelled";
pub const PROVABLE: &str = "identity.invitation.acceptance-token-issued";
pub const PROFILED: &str = "identity.account.profile-updated";
pub const PLACED: &str = "identity.shipping-address.added";
pub const REPLACED: &str = "identity.shipping-address.updated";
pub const USUAL: &str = "identity.shipping-address.default-set";
pub const ARCHIVED: &str = "identity.shipping-address.archived";
pub const WITHDRAWN: &str = "identity.consent.withdrawn";

/// A field that has to say something, and what its caller is told.
pub type Needed = (&'static str, &'static str);
/// `UserProfileFieldError`
pub const NO_NAME: Needed = ("displayName", "Display name is required.");
/// `AccountProfileFieldError`
pub const NO_LEGAL_NAME: Needed = ("name", "Legal name is required.");
pub const NO_SHOP_NAME: Needed = ("displayName", "Marketplace name is required.");

/// What an owner of any kind can be, as a receipt says it.
pub const STATUSES: [&str; 11] = [
    "active",
    "revoked",
    "pending",
    "cancelled",
    "accepted",
    "declined",
    "expired",
    "recorded",
    "withdrawn",
    "suspended",
    "closed",
];

/// A history that says something no owner's does.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Invalid;

/// Why the owner is left as it is.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refused {
    /// It is not one this can be done to, or not by who asks.
    State,
    /// It ended, or the time for it is over.
    Over,
    Forbidden,
    Missing(Needed),
    /// The name everybody sees holds what none may.
    Unsafe(&'static str),
    /// It is not told why, nor that nothing was done.
    Unsure,
}

/// `OwnerKind`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    User,
    Invitation,
    Account,
    Book,
    Consent,
    Membership,
    ApiKey,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Invitation => "invitation",
            Self::Account => "account",
            Self::Book => "shipping-address-book",
            Self::Consent => "consent",
            Self::Membership => "membership",
            Self::ApiKey => "api-key",
        }
    }

    pub fn stream(self, id: &str) -> String {
        format!("identity.{}-{id}", self.name())
    }

    /// Where a caller sees what was changed: `ownerReadDestination`.
    pub fn page(self) -> &'static str {
        match self {
            Self::User | Self::ApiKey => "/account/security",
            Self::Invitation | Self::Membership => "/account/team",
            Self::Account => "/account",
            Self::Book => "/account/shipping-addresses",
            Self::Consent => "/account/consents",
        }
    }
}

/// Who asks, for what depends on that.
#[derive(Clone, Copy, Debug)]
pub struct Asker<'a> {
    pub user: &'a str,
    pub account: &'a str,
    pub role: &'a str,
    /// When, in milliseconds.
    pub now: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Owner {
    User(User),
    Invitation(Invitation),
    Account(Account),
    Book(Book),
    Consent(Box<Consent>),
    Membership(Member),
    ApiKey(ApiKey),
}

impl Owner {
    /// `validateOwnerHistory`
    pub fn told(kind: Kind, id: &str, tenant: &str, history: &[Recorded]) -> Result<Self, Invalid> {
        let history = of(tenant, history)?.iter();
        Self::of(kind, id, history.map(|recorded| &recorded.event))
    }

    /// The same of events whose tenant nobody asks after.
    pub fn of<'a>(
        kind: Kind,
        id: &str,
        history: impl Iterator<Item = &'a Stored> + Clone,
    ) -> Result<Self, Invalid> {
        let mut owner = match kind {
            Kind::User => Self::User(User::default()),
            Kind::Invitation => Self::Invitation(Invitation::default()),
            Kind::Account => Self::Account(Account::default()),
            Kind::Book => Self::Book(Book::default()),
            Kind::Consent => Self::Consent(Box::default()),
            Kind::Membership => Self::Membership(Member::default()),
            Kind::ApiKey => Self::ApiKey(ApiKey::default()),
        };
        for event in history.clone() {
            owner.take(id, &event.kind, &event.payload, &event.performed_by_user_id)?;
        }
        if kind == Kind::Account {
            // What was done to enforce a policy has rules of its own.
            let events = history.map(|event| (event.kind.as_str(), &event.payload));
            fold(events).map_err(|_| Invalid)?;
        }
        Ok(owner)
    }

    /// One more event, which has to be one of its kind and to come where it may. `by` is who did it.
    pub fn take(&mut self, id: &str, kind: &str, payload: &Value, by: &str) -> Result<(), Invalid> {
        if !shapes::is_event(kind, payload) {
            return Err(Invalid);
        }
        match self {
            Self::User(user) => user.take(id, kind, payload, by),
            Self::Invitation(invitation) => invitation.take(id, kind, payload),
            Self::Account(account) => account.take(id, kind, payload),
            Self::Book(book) => book.take(id, kind, payload),
            Self::Consent(consent) => consent.take(id, kind, payload),
            Self::Membership(member) => member.take(id, kind, payload),
            Self::ApiKey(key) => key.take(id, kind, payload),
        }
    }

    /// `safeOwner`
    pub fn current(&self, id: &str, version: i64) -> Current {
        let status = match self {
            Self::User(user) if user.is_suspended => "suspended",
            Self::User(_) | Self::Book(_) => "active",
            Self::Invitation(invitation) => invitation.status,
            Self::Account(account) => account.status.unwrap_or("active"),
            Self::Consent(consent) => consent.status(),
            Self::Membership(member) => member.status(),
            Self::ApiKey(key) => key.status(),
        };
        Current {
            id: id.to_owned(),
            version,
            status,
        }
    }

    /// The account an invitation or a membership is of, once it is made. The others are found by whose they are.
    pub fn account(&self) -> Option<&str> {
        match self {
            Self::Invitation(invitation) => invitation.account.as_deref(),
            Self::Membership(member) => member.account(),
            _ => None,
        }
    }

    /// `planOwnerMutation`: what is stored to do what is asked, or nothing where it is done already. A key says
    /// itself what comes of it, because it also makes a secret, and so does an address the carrier was asked about.
    pub fn change(
        &self,
        id: &str,
        request: &Request,
        asker: Asker<'_>,
    ) -> Result<Option<NewEvent>, Refused> {
        match (self, request.action) {
            (Self::User(user), Action::UpdateUser) => user.renamed(request),
            (Self::Invitation(it), Action::CreateInvitation) => it.made(id, request, asker),
            (Self::Invitation(it), Action::ResendInvitation) => it.resent(request, asker.now),
            (Self::Invitation(it), Action::CancelInvitation) => it.cancelled(asker.now),
            (Self::Account(account), Action::UpdateProfile) => account.renamed(request),
            (Self::Book(book), Action::UseAddress) => book.chosen(asker.account, id, asker.now),
            (Self::Book(book), Action::ArchiveAddress) => {
                book.archived(asker.account, id, asker.now)
            }
            (Self::Consent(consent), Action::Withdraw) => consent.withdrawn(asker),
            (Self::Membership(member), _) => member.changed(request, asker),
            _ => Err(Refused::State),
        }
    }
}

/// A history that is not too long and all of one tenant.
fn of<'a>(tenant: &str, history: &'a [Recorded]) -> Result<&'a [Recorded], Invalid> {
    let is_theirs = |recorded: &Recorded| recorded.tenant_id == tenant;
    let is_valid = history.len() <= MOST && history.iter().all(is_theirs);
    is_valid.then_some(history).ok_or(Invalid)
}

/// Whether an event may come here: the one that makes an owner comes first and once, and names it.
fn comes(is_made: bool, kind: &str, named: &Value, id: &str) -> Result<(), Invalid> {
    let is_in_place = if kind == "created" {
        !is_made && named.as_str() == Some(id)
    } else {
        is_made
    };
    is_in_place.then_some(()).ok_or(Invalid)
}

/// What an account is, from a history that is one an account can have. None where there is no such account.
pub fn account(
    id: &str,
    tenant: &str,
    history: &[Recorded],
) -> Result<Option<&'static str>, Invalid> {
    match Owner::told(Kind::Account, id, tenant, history)? {
        Owner::Account(account) => Ok(account.status),
        _ => Err(Invalid),
    }
}

/// An account, by the names it has.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Account {
    /// None until it is made.
    pub status: Option<&'static str>,
    /// Each once and in order.
    pub badges: BTreeSet<String>,
    /// `accountType`
    pub sort: String,
    pub display_name: String,
    /// `foundersWindow`, of which there is one ever.
    pub is_founder: bool,
    name: String,
}

impl Account {
    fn take(&mut self, id: &str, kind: &str, payload: &Value) -> Result<(), Invalid> {
        let kind = kind.strip_prefix("identity.account.").ok_or(Invalid)?;
        comes(self.status.is_some(), kind, &payload["accountId"], id)?;
        self.status = match (kind, self.status) {
            (_, Some("closed")) => return Err(Invalid),
            ("created", _) | ("reactivated", Some("suspended")) => Some("active"),
            ("suspended", Some("active")) => Some("suspended"),
            ("suspended" | "reactivated", _) => return Err(Invalid),
            ("closed", _) => Some("closed"),
            (_, as_it_was) => as_it_was,
        };
        if let Some(badge) = payload["badgeKey"].as_str() {
            if kind == "badge-assigned" {
                self.badges.insert(badge.to_owned());
            } else {
                self.badges.remove(badge);
            }
        }
        self.is_founder |= kind == "founders-window-opened";
        let text = |name: &str| payload[name].as_str().unwrap_or_default().to_owned();
        if kind == "created" {
            self.sort = text("accountType");
        }
        if ["created", "profile-updated"].contains(&kind) {
            self.name = text("name");
            self.display_name = text("displayName");
        }
        Ok(())
    }

    /// `UpdateAccountProfile`. A name nobody gives everybody else to see is the legal one.
    fn renamed(&self, request: &Request) -> Result<Option<NewEvent>, Refused> {
        if self.status.is_none_or(|status| status == "closed") {
            return Err(Refused::State);
        }
        let name = request.text("name");
        let is_given = request.fields.contains_key("displayName");
        let display_name = if is_given {
            request.text("displayName")
        } else {
            name
        };
        let named = self.named(name, display_name)?;
        let is_as_it_was = self.name == name && self.display_name == display_name;
        Ok((!is_as_it_was).then_some(named))
    }

    /// What gives it these names. The one it is shown under may stay as it is.
    pub fn named(&self, name: &str, display_name: &str) -> Result<NewEvent, Refused> {
        for (text, needed) in [(name, NO_LEGAL_NAME), (display_name, NO_SHOP_NAME)] {
            if text.is_empty() {
                return Err(Refused::Missing(needed));
            }
        }
        let is_shown = self.display_name == display_name;
        if let Some(why) = names::refusal(display_name).filter(|_| !is_shown) {
            return Err(Refused::Unsafe(why));
        }
        let names = json!({ "name": name, "displayName": display_name });
        Ok(event(PROFILED, names))
    }
}

/// A person, as far as a change needs them.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct User {
    pub is_made: bool,
    pub is_suspended: bool,
    /// Where they are reached.
    pub contacts: Vec<Contact>,
    /// How they may sign in.
    pub ways: BTreeSet<String>,
    /// Which of them somebody switched off, and who.
    pub switched_off: SwitchedOff,
    /// Auth's id of their password.
    pub password: Option<String>,
    /// Auth's ids of their passkeys, also of those that are gone.
    pub passkeys: BTreeSet<String>,
    /// Whether one of their passkeys is left.
    pub has_passkey: bool,
    /// The logins with other companies: which company, and what it calls them.
    pub logins: BTreeSet<[String; 2]>,
    display_name: String,
    given_name: String,
    family_name: String,
}

/// A way to reach a person.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Contact {
    pub id: String,
    /// `email` or `phone`.
    pub sort: String,
    pub value: String,
    /// Whether they have shown that it is theirs.
    pub is_verified: bool,
}

impl User {
    /// `evolveUser`
    fn take(&mut self, id: &str, kind: &str, payload: &Value, by: &str) -> Result<(), Invalid> {
        self.switched_off.take(kind, payload, by);
        if is_last_passkey_gone(kind, payload, by) {
            self.has_passkey = false;
        }
        let kind = kind.strip_prefix("identity.user.").ok_or(Invalid)?;
        comes(self.is_made, kind, &payload["userId"], id)?;
        let text = |of: &Value, name: &str| of[name].as_str().unwrap_or_default().to_owned();
        match kind {
            "created" | "profile-updated" => {
                self.is_made = true;
                self.display_name = text(payload, "displayName");
                self.given_name = text(payload, "givenName");
                self.family_name = text(payload, "familyName");
                // Events from before there was one say an email alone.
                let first = match payload.get("primaryContactMethod") {
                    Some(first) => Contact {
                        id: text(first, "contactMethodId"),
                        sort: text(first, "type"),
                        value: text(first, "value"),
                        is_verified: !first["verifiedAt"].is_null(),
                    },
                    None => Contact {
                        id: format!("{id}-primary-email"),
                        sort: "email".into(),
                        value: text(payload, "primaryEmail"),
                        is_verified: false,
                    },
                };
                if kind == "created" && !first.value.is_empty() {
                    self.contacts.push(first);
                }
            }
            "contact-method-added" => self.contacts.push(Contact {
                id: text(payload, "contactMethodId"),
                sort: text(payload, "contactMethodType"),
                value: text(payload, "value"),
                is_verified: false,
            }),
            "contact-method-verified" => {
                let id = text(payload, "contactMethodId");
                for contact in self.contacts.iter_mut().filter(|it| it.id == id) {
                    contact.is_verified = true;
                }
            }
            "auth-method-enabled" => {
                self.ways.insert(text(payload, "authMethod"));
            }
            "auth-method-disabled" => {
                self.ways.remove(&text(payload, "authMethod"));
            }
            "password-credential-attached" => self.password = Some(text(payload, "credentialId")),
            "passkey-registered" => {
                self.has_passkey = true;
                self.passkeys.insert(text(payload, "credentialId"));
            }
            "social-login-linked" => {
                let login = ["providerName", "providerSubject"];
                self.logins.insert(login.map(|name| text(payload, name)));
            }
            "suspended" => self.is_suspended = true,
            "reactivated" => self.is_suspended = false,
            _ => {}
        }
        Ok(())
    }

    /// `UpdateUserProfile`
    fn renamed(&self, request: &Request) -> Result<Option<NewEvent>, Refused> {
        if !self.is_made {
            return Err(Refused::State);
        }
        let names = ["displayName", "givenName", "familyName"].map(|name| request.text(name));
        let named = Self::named(names)?;
        let is_as_it_was = names == [&self.display_name, &self.given_name, &self.family_name];
        Ok((!is_as_it_was).then_some(named))
    }

    /// What gives somebody these names: the one they are shown under, their given and their family name.
    pub fn named([display_name, given, family]: [&str; 3]) -> Result<NewEvent, Refused> {
        if display_name.is_empty() {
            return Err(Refused::Missing(NO_NAME));
        }
        let names = json!({
            "displayName": display_name,
            "givenName": given,
            "familyName": family,
        });
        Ok(event(RENAMED, names))
    }
}

/// An invitation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invitation {
    /// None until it is made.
    pub account: Option<String>,
    pub email: String,
    pub role: String,
    pub status: &'static str,
    /// Who accepted it.
    pub taken_by: Option<String>,
    /// When it ends, in milliseconds.
    until: Option<i64>,
    /// None until a link was asked for.
    proof: Option<Proof>,
}

/// What the last link to an invitation holds, as a hash, and until when that proves anything.
#[derive(Clone, Eq, PartialEq)]
struct Proof {
    hash: String,
    until: Option<i64>,
}

impl fmt::Debug for Proof {
    fn fmt(&self, to: &mut fmt::Formatter<'_>) -> fmt::Result {
        to.write_str("Proof")
    }
}

impl Default for Invitation {
    fn default() -> Self {
        Self {
            account: None,
            email: String::new(),
            role: String::new(),
            status: "pending",
            taken_by: None,
            until: None,
            proof: None,
        }
    }
}

impl Invitation {
    /// `evolveInvitation`. Only one that waits can still become something.
    fn take(&mut self, id: &str, kind: &str, payload: &Value) -> Result<(), Invalid> {
        let kind = kind.strip_prefix("identity.invitation.").ok_or(Invalid)?;
        comes(self.account.is_some(), kind, &payload["invitationId"], id)?;
        if self.status != "pending" {
            return Err(Invalid);
        }
        let until = || payload["expiresAt"].as_str().and_then(shapes::instant_ms);
        match kind {
            "created" => {
                self.account = payload["accountId"].as_str().map(str::to_owned);
                self.email = payload["email"].as_str().unwrap_or_default().to_owned();
                self.role = payload["roleKey"].as_str().unwrap_or_default().to_owned();
                self.until = until();
            }
            "resent" => self.until = until(),
            "acceptance-token-issued" => {
                let hash = payload["tokenHash"].as_str().ok_or(Invalid)?.to_owned();
                self.proof = Some(Proof {
                    hash,
                    until: until(),
                });
            }
            "cancelled" => self.status = "cancelled",
            "accepted" => {
                self.status = "accepted";
                self.taken_by = payload["userId"].as_str().map(str::to_owned);
            }
            "declined" => self.status = "declined",
            "expired" => self.status = "expired",
            _ => {}
        }
        Ok(())
    }

    fn is_over(&self, now: i64) -> bool {
        self.until.is_some_and(|until| until <= now)
    }

    /// `requirePendingInvitationForAuth`: one that waits and has not ended.
    pub fn is_open(&self, now: i64) -> bool {
        let is_whole = !self.email.is_empty() && self.until.is_some();
        is_whole && self.waits().is_ok() && !self.is_over(now)
    }

    /// Whether what ends `at` ends no later than this.
    pub fn outlives(&self, at: i64) -> bool {
        self.until.is_none_or(|until| at <= until)
    }

    /// `validateInvitationAcceptanceToken`: whether `hash` is of the last link, while that lasts.
    pub fn is_proven_by(&self, hash: &str, now: i64) -> bool {
        let lasting = self.proof.as_ref().filter(|proof| {
            let until = proof.until;
            until.is_some_and(|until| until > now)
        });
        self.is_open(now) && lasting.is_some_and(|proof| is_same(&proof.hash, hash))
    }

    /// Whether `hash` is of the last link, also once that is over or somebody has accepted by it.
    pub fn was_linked_by(&self, hash: &str) -> bool {
        self.proof
            .as_ref()
            .is_some_and(|proof| is_same(&proof.hash, hash))
    }

    /// Whether the last link proves nothing any more.
    pub fn is_link_over(&self, now: i64) -> bool {
        let until = self.proof.as_ref().and_then(|proof| proof.until);
        until.is_none_or(|until| until <= now)
    }

    /// `requirePendingInvitation`
    fn waits(&self) -> Result<(), Refused> {
        let is_waiting = self.account.is_some() && self.status == "pending";
        is_waiting.then_some(()).ok_or(Refused::State)
    }

    /// `CreateInvitation`, for a role that is not above that of who asks.
    fn made(
        &self,
        id: &str,
        request: &Request,
        asker: Asker<'_>,
    ) -> Result<Option<NewEvent>, Refused> {
        let role = request.text("roleKey");
        let (Some(wanted), Some(own)) = (rank(role), rank(asker.role)) else {
            return Err(Refused::Forbidden);
        };
        if self.account.is_some() || wanted > own {
            return Err(Refused::State);
        }
        let made = json!({
            "invitationId": id,
            "accountId": asker.account,
            "email": request.text("email"),
            "roleKey": role,
            "expiresAt": request.text("expiresAt"),
        });
        Ok(Some(event(INVITED, made)))
    }

    /// `ResendInvitation`
    fn resent(&self, request: &Request, now: i64) -> Result<Option<NewEvent>, Refused> {
        if self.status != "pending" || self.is_over(now) {
            return Err(Refused::Over);
        }
        self.waits()?;
        let until = json!({ "expiresAt": request.text("expiresAt") });
        Ok(Some(event(RESENT, until)))
    }

    /// `CancelInvitation`
    fn cancelled(&self, now: i64) -> Result<Option<NewEvent>, Refused> {
        if self.status == "cancelled" {
            return Ok(None);
        }
        if self.is_over(now) {
            return Err(Refused::Over);
        }
        self.waits()?;
        Ok(Some(event(CANCELLED, json!({}))))
    }
}

/// `equalSha256HexDigests`: it takes as long wherever the two part.
fn is_same(kept: &str, given: &str) -> bool {
    let is_digest =
        |it: &str| it.len() == 64 && it.bytes().all(|it| matches!(it, b'0'..=b'9' | b'a'..=b'f'));
    let odd = kept
        .bytes()
        .zip(given.bytes())
        .fold(0, |odd, (kept, given)| odd | (kept ^ given));
    is_digest(kept) && is_digest(given) && std::hint::black_box(odd) == 0
}

pub fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// `ROLE_ASSIGNMENT_RANK`. None for what is no role.
pub fn rank(role: &str) -> Option<usize> {
    let role = js::trim(role);
    ROLES.iter().position(|known| *known == role)
}

/// `canAssignRole` and `canManageRole`: whether a role is not above that of who asks.
pub fn is_within(role: &str, own: &str) -> bool {
    let ranks = rank(role).zip(rank(own));
    ranks.is_some_and(|(role, own)| role <= own)
}

/// `parseGrantableRoleKey`
pub fn is_grantable(role: &str) -> bool {
    rank(role).is_some_and(|rank| rank + 1 < ROLES.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;

    /// 2026-12-28T00:00:00Z
    const NOW: i64 = 1_798_416_000_000;
    const LATER: &str = "2027-01-28T00:00:00Z";

    fn asker(role: &str) -> Asker<'_> {
        Asker {
            user: "usr_1",
            account: "acc_1",
            role,
            now: NOW,
        }
    }

    fn history(of: &str, events: &[(&str, Value)]) -> Vec<Recorded> {
        let events = events.iter().zip(1..);
        let events = events.map(|((kind, payload), version)| Recorded {
            event: Stored {
                id: format!("evt_{version}"),
                version,
                position: version,
                kind: format!("identity.{of}.{kind}"),
                payload: payload.clone(),
                metadata: json!({}),
                performed_by_user_id: "usr_1".into(),
                for_account_id: "acc_1".into(),
            },
            tenant_id: "tnt_1".into(),
            occurred_at: "2026-12-28T00:00:00.000Z".into(),
            recorded_at: "2026-12-28T00:00:00.000Z".into(),
        });
        events.collect()
    }

    fn created() -> (&'static str, Value) {
        let created = json!({
            "userId": "usr_1",
            "displayName": "Nobody",
            "givenName": "",
            "familyName": "",
            "primaryEmail": null,
        });
        ("created", created)
    }

    fn told(events: &[(&str, Value)]) -> Result<Owner, Invalid> {
        Owner::told(Kind::User, "usr_1", "tnt_1", &history("user", events))
    }

    fn names(display: &str, given: &str) -> Value {
        json!({ "displayName": display, "givenName": given, "familyName": "" })
    }

    fn renamed(user: &Owner, display: &str, given: &str) -> Result<Option<Value>, Refused> {
        let body = names(display, given);
        let request = Request::read(Action::UpdateUser, Some("usr_1"), &body).unwrap();
        let change = user.change("usr_1", &request, asker(""))?;
        assert!(change.iter().all(|event| event.kind == RENAMED));
        Ok(change.map(|event| event.payload))
    }

    #[test]
    fn a_user_is_what_their_events_say() {
        let user = told(&[created(), ("suspended", json!({}))]).unwrap();
        assert_eq!(user.current("usr_1", 2).status, "suspended");
        let user = told(&[
            created(),
            ("profile-updated", names("Somebody", "Some")),
            ("suspended", json!({})),
            ("reactivated", json!({})),
        ]);
        let user = user.unwrap();
        assert_eq!(user.current("usr_1", 4).status, "active");
        assert_eq!(renamed(&user, "Somebody", "Some"), Ok(None));
        let change = renamed(&user, " Somebody ", "");
        assert_eq!(change, Ok(Some(names("Somebody", ""))));
        let nameless = renamed(&user, " ", "Some");
        assert_eq!(nameless, Err(Refused::Missing(NO_NAME)));
    }

    #[test]
    fn nobody_is_there_before_they_are_made() {
        let nobody = told(&[]).unwrap();
        assert_eq!(nobody.current("usr_1", 0).status, "active");
        assert_eq!(renamed(&nobody, "", ""), Err(Refused::State));
    }

    #[test]
    fn a_history_no_user_has_decides_nothing() {
        let of_another = json!({ "userId": "usr_2" });
        let verified = |at: &str| {
            let payload = json!({ "contactMethodId": "ctm_1", "verifiedAt": at });
            ("contact-method-verified", payload)
        };
        for events in [
            vec![("profile-updated", names("Early", ""))],
            vec![created(), created()],
            vec![("created", of_another)],
            vec![created(), ("renamed", json!({}))],
            vec![
                created(),
                ("profile-updated", json!({ "displayName": "x" })),
            ],
            vec![created(), ("suspended", json!({ "why": "x" }))],
            vec![
                created(),
                ("profile-updated", names(&"x".repeat(2_001), "")),
            ],
            vec![created(), verified("yesterday")],
            vec![created(), verified("2026-02-30T00:00:00Z")],
            vec![created(), verified("2026-12-28 00:00:00Z")],
        ] {
            assert_eq!(told(&events), Err(Invalid), "{}", events.last().unwrap().0);
        }
        assert!(told(&[created(), verified("2026-12-28T00:00:00.5+02:00")]).is_ok());
        let events = history("user", &[created()]);
        for (kind, tenant) in [(Kind::User, "tnt_2"), (Kind::Invitation, "tnt_1")] {
            let told = Owner::told(kind, "usr_1", tenant, &events);
            assert_eq!(told, Err(Invalid));
        }
    }

    fn invited(until: &str) -> (&'static str, Value) {
        let made = json!({
            "invitationId": "ivt_1",
            "accountId": "acc_1",
            "email": "a@example.test",
            "roleKey": "viewer",
            "expiresAt": until,
        });
        ("created", made)
    }

    fn invitation(events: &[(&str, Value)]) -> Result<Owner, Invalid> {
        let history = history("invitation", events);
        Owner::told(Kind::Invitation, "ivt_1", "tnt_1", &history)
    }

    type Change = Result<Option<(&'static str, Value)>, Refused>;

    fn asked(events: &[(&str, Value)], action: Action, body: &Value, role: &str) -> Change {
        let target = (action != Action::CreateInvitation).then_some("ivt_1");
        let request = Request::read(action, target, body).unwrap();
        let owner = invitation(events).unwrap();
        let change = owner.change("ivt_1", &request, asker(role))?;
        Ok(change.map(|event| (event.kind, event.payload)))
    }

    #[test]
    fn an_invitation_is_for_a_role_that_is_not_above_who_asks() {
        let body = |role: &str| {
            json!({
                "invitationId": "ivt_x",
                "email": " A@Example.test ",
                "roleKey": role,
                "expiresAt": LATER,
            })
        };
        let make = |role: &str, own: &str| asked(&[], Action::CreateInvitation, &body(role), own);
        let made = make(" viewer", "manager").unwrap().unwrap();
        assert_eq!(made, (INVITED, invited(LATER).1));
        assert!(make("manager", " manager ").is_ok());
        assert!(make("owner", "platform-admin").is_ok());
        assert_eq!(make("owner", "manager"), Err(Refused::State));
        assert_eq!(make("viewer", "clerk"), Err(Refused::Forbidden));
        let mut less = body("viewer");
        less.as_object_mut().unwrap().remove("roleKey");
        let without = asked(&[], Action::CreateInvitation, &less, "owner");
        assert_eq!(without, Err(Refused::Forbidden));
        let viewer = body("viewer");
        let again = asked(
            &[invited(LATER)],
            Action::CreateInvitation,
            &viewer,
            "owner",
        );
        assert_eq!(again, Err(Refused::State));
    }

    #[test]
    fn an_invitation_is_sent_again_or_cancelled_while_it_waits() {
        let until = json!({ "expiresAt": LATER });
        let resend = |events: &[(&str, Value)]| asked(events, Action::ResendInvitation, &until, "");
        let cancel =
            |events: &[(&str, Value)]| asked(events, Action::CancelInvitation, &json!({}), "");
        let waiting = [invited("2026-12-28T00:00:00.001Z")];
        assert_eq!(resend(&waiting), Ok(Some((RESENT, until.clone()))));
        assert_eq!(cancel(&waiting), Ok(Some((CANCELLED, json!({})))));
        let over = invited("2026-12-28T00:00:00Z");
        let ended = |how: &'static str| vec![invited(LATER), (how, json!({}))];
        for (events, sent, stopped) in [
            (vec![], Err(Refused::State), Err(Refused::State)),
            (vec![over.clone()], Err(Refused::Over), Err(Refused::Over)),
            (ended("cancelled"), Err(Refused::Over), Ok(None)),
            (ended("declined"), Err(Refused::Over), Err(Refused::State)),
            (
                vec![over.clone(), ("expired", json!({}))],
                Err(Refused::Over),
                Err(Refused::Over),
            ),
        ] {
            assert_eq!((resend(&events), cancel(&events)), (sent, stopped));
        }
        let issued = json!({ "tokenHash": "x", "expiresAt": LATER });
        let on_again = [
            over,
            ("resent", until.clone()),
            ("acceptance-token-issued", issued),
        ];
        assert!(resend(&on_again).is_ok() && cancel(&on_again).is_ok());
    }

    #[test]
    fn a_link_proves_an_invitation_while_both_last() {
        let [hash, other] = ["a", "b"].map(|digit| digit.repeat(64));
        let at = shapes::instant_ms(LATER).unwrap();
        let of = |events: &[(&str, Value)]| match invitation(events).unwrap() {
            Owner::Invitation(invitation) => invitation,
            _ => unreachable!(),
        };
        let link = |hash: &str, until: &str| {
            let issued = json!({ "tokenHash": hash, "expiresAt": until });
            ("acceptance-token-issued", issued)
        };
        let open = of(&[invited(LATER)]);
        assert!(open.is_open(NOW) && open.is_open(at - 1) && !open.is_open(at));
        assert!(open.outlives(at) && !open.outlives(at + 1));
        assert!(!open.is_proven_by(&hash, NOW));
        assert!(!of(&[]).is_open(NOW));

        let half = "2027-01-01T00:00:00Z";
        let given = of(&[invited(LATER), link(&other, LATER), link(&hash, half)]);
        assert!(given.is_proven_by(&hash, NOW));
        for (hash, now) in [
            (other.as_str(), NOW),
            (&hash.to_uppercase(), NOW),
            (&hash[1..], NOW),
            ("", NOW),
            (&hash, shapes::instant_ms(half).unwrap()),
        ] {
            assert!(!given.is_proven_by(hash, now), "{now}");
        }
        assert!(!format!("{given:?}").contains(&hash));
        let odd = of(&[invited(LATER), link("x", LATER)]);
        assert!(!odd.is_proven_by("x", NOW));
        let ended = [invited(LATER), link(&hash, LATER), ("cancelled", json!({}))];
        assert!(!of(&ended).is_open(NOW) && !of(&ended).is_proven_by(&hash, NOW));
    }

    #[test]
    fn a_history_no_invitation_has_decides_nothing() {
        let accepted = json!({ "userId": "usr_1", "acceptedAt": LATER });
        let owner = invitation(&[invited(LATER), ("accepted", accepted)]).unwrap();
        assert_eq!(owner.current("ivt_1", 2).status, "accepted");
        assert_eq!(owner.account(), Some("acc_1"));
        let nothing = invitation(&[]).unwrap();
        assert_eq!(nothing.current("ivt_1", 0).status, "pending");
        assert_eq!(nothing.account(), None);
        let mut of_another = invited(LATER);
        of_another.1["invitationId"] = "ivt_2".into();
        let cancelled = ("cancelled", json!({}));
        for events in [
            vec![cancelled.clone()],
            vec![of_another],
            vec![invited(LATER), invited(LATER)],
            vec![invited(LATER), cancelled.clone(), cancelled],
            vec![
                invited(LATER),
                ("declined", json!({})),
                ("resent", json!({ "expiresAt": LATER })),
            ],
            vec![invited(LATER), ("renamed", json!({}))],
        ] {
            assert_eq!(
                invitation(&events),
                Err(Invalid),
                "{}",
                events.last().unwrap().0
            );
        }
    }

    fn profiled(events: &[(&str, Value)], body: Value) -> Change {
        let history = history("account", events);
        let account = Owner::told(Kind::Account, "acc_1", "tnt_1", &history).unwrap();
        let request = Request::read(Action::UpdateProfile, Some("acc_1"), &body).unwrap();
        let change = account.change("acc_1", &request, asker(""))?;
        Ok(change.map(|event| (event.kind, event.payload)))
    }

    #[test]
    fn an_account_has_a_legal_name_and_one_it_is_shown_as() {
        let made = json!({
            "accountId": "acc_1",
            "name": "Shop Ltd",
            "accountType": "personal",
            "displayName": "data:shop",
        });
        let open = [("created", made)];
        let names = |name: &str, shown: &str| json!({ "name": name, "displayName": shown });
        let told = profiled(&open, names(" New Ltd ", "New"));
        assert_eq!(told, Ok(Some((PROFILED, names("New Ltd", "New")))));
        let told = profiled(&open, json!({ "name": "New" }));
        assert_eq!(told, Ok(Some((PROFILED, names("New", "New")))));
        // What is shown already is not looked at again.
        assert_eq!(profiled(&open, names("Shop Ltd", "data:shop")), Ok(None));
        let told = profiled(&open, names("New", "data:shop"));
        assert_eq!(told, Ok(Some((PROFILED, names("New", "data:shop")))));
        for (body, refused) in [
            (
                names("New", "data:new"),
                Refused::Unsafe("text_unsafe_link"),
            ),
            (json!({}), Refused::Missing(NO_LEGAL_NAME)),
            (names("", "New"), Refused::Missing(NO_LEGAL_NAME)),
            (names("New", " "), Refused::Missing(NO_SHOP_NAME)),
            (
                json!({ "name": "New", "displayName": null }),
                Refused::Missing(NO_SHOP_NAME),
            ),
        ] {
            assert_eq!(profiled(&open, body), Err(refused));
        }
        let closed = [open[0].clone(), ("closed", json!({}))];
        for events in [&closed[..], &[]] {
            assert_eq!(profiled(events, names("", "")), Err(Refused::State));
        }
    }

    #[test]
    fn an_account_is_there_when_its_history_is_one() {
        let made = |id: &str| {
            let made = json!({
                "accountId": id,
                "name": "Shop",
                "accountType": "personal",
                "displayName": "Shop",
            });
            ("created", made)
        };
        let is = |events: &[(&str, Value)]| account("acc_1", "tnt_1", &history("account", events));
        let then = |kinds: &[&'static str]| {
            let kinds = kinds.iter().map(|kind| (*kind, json!({})));
            [made("acc_1")].into_iter().chain(kinds).collect::<Vec<_>>()
        };
        assert_eq!(is(&[]), Ok(None));
        for (events, status) in [
            (then(&[]), "active"),
            (then(&["suspended"]), "suspended"),
            (
                then(&["suspended", "reactivated", "suspended", "closed"]),
                "closed",
            ),
        ] {
            assert_eq!(is(&events), Ok(Some(status)));
        }
        let mut late = then(&["closed"]);
        late.push(("badge-removed", json!({ "badgeKey": "x" })));
        for events in [
            vec![("suspended", json!({}))],
            vec![made("acc_2")],
            vec![made("acc_1"), made("acc_1")],
            then(&["reactivated"]),
            then(&["suspended", "suspended"]),
            late,
            vec![made("acc_1"), ("suspended", json!({ "enforcement": {} }))],
        ] {
            assert_eq!(is(&events), Err(Invalid), "{}", events.last().unwrap().0);
        }
    }
}

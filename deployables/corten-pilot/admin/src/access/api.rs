//! The Identity API as the access section reads it (`/api/identity`, bounded-contexts/identity's
//! `AccessHome`, `Account`, `User`, `Membership`, `Invitation` and `ApiKey`), as far as the pages
//! use it. Each list answers `{ items, total }` for a `limit` and `offset`.
use corten::prelude::*;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use platform::receipt::Receipt;
use serde_json::{Value, json};

use crate::api::{ApiError, Caller, Method, segment};

pub const CONTEXT: &str = "identity";

/// A page of a list and how many there are in all.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct List<T> {
    pub items: Vec<T>,
    pub total: u64,
    /// What Identity left out of a list of memberships for the viewer: `member_contacts` (other
    /// people's emails, and with `former_members` the people who were removed) and `former_members`
    /// (at least their emails).
    #[serde(default)]
    pub withheld: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Account {
    pub account_id: String,
    pub name: String,
    pub display_name: String,
    pub account_type: String,
    pub status: String,
    #[serde(default)]
    pub badges: Vec<String>,
    #[serde(default)]
    pub founder_number: Option<u32>,
    pub updated_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct User {
    pub user_id: String,
    pub display_name: String,
    #[serde(default)]
    pub given_name: Option<String>,
    #[serde(default)]
    pub family_name: Option<String>,
    #[serde(default)]
    pub primary_email: Option<String>,
    pub status: String,
    #[serde(default)]
    pub auth_methods: Vec<String>,
    #[serde(default)]
    pub contact_methods: Vec<ContactMethod>,
}

impl User {
    /// `userLabel`: the display name, else the email, else the id.
    pub fn label(&self) -> &str {
        Some(self.display_name.as_str())
            .filter(|n| !n.is_empty())
            .or(self.primary_email.as_deref().filter(|e| !e.is_empty()))
            .unwrap_or(&self.user_id)
    }
}

/// A user's email or phone, and whether it is verified (`ContactMethod`; its keys are camelCase).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ContactMethod {
    pub contact_method_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub value: String,
    #[serde(default)]
    pub verified_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Membership {
    pub membership_id: String,
    pub user_id: String,
    #[serde(default)]
    pub user_display_name: Option<String>,
    #[serde(default)]
    pub user_primary_email: Option<String>,
    pub account_id: String,
    #[serde(default)]
    pub account_display_name: Option<String>,
    #[serde(default)]
    pub account_name: Option<String>,
    pub role_key: String,
    pub status: String,
}

impl Membership {
    /// `userLabel`: the display name, else the email, else the id.
    pub fn user_label(&self) -> &str {
        self.user_display_name.as_deref().or(self.user_primary_email.as_deref()).unwrap_or(&self.user_id)
    }

    /// `accountLabel`: the display name, else the legal name, else the id.
    pub fn account_label(&self) -> &str {
        self.account_display_name.as_deref().or(self.account_name.as_deref()).unwrap_or(&self.account_id)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Invitation {
    pub invitation_id: String,
    pub account_id: String,
    #[serde(default)]
    pub account_display_name: Option<String>,
    #[serde(default)]
    pub account_name: Option<String>,
    pub email: String,
    pub role_key: String,
    pub status: String,
    pub expires_at: String,
}

impl Invitation {
    pub fn account_label(&self) -> &str {
        self.account_display_name.as_deref().or(self.account_name.as_deref()).unwrap_or(&self.account_id)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ApiKey {
    pub api_key_id: String,
    pub user_id: String,
    #[serde(default)]
    pub user_display_name: Option<String>,
    #[serde(default)]
    pub user_primary_email: Option<String>,
    pub name: String,
    pub key_prefix: String,
    pub status: String,
}

impl ApiKey {
    pub fn user_label(&self) -> &str {
        self.user_display_name.as_deref().or(self.user_primary_email.as_deref()).unwrap_or(&self.user_id)
    }
}

/// A key whose rotation is due, with its account (`ApiKeyRotationAttention`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct RotationDue {
    #[serde(flatten)]
    pub key: ApiKey,
    pub account_id: String,
    #[serde(default)]
    pub account_display_name: String,
    #[serde(default)]
    pub rotation_due_at: Option<String>,
}

/// What needs an operator (`AccessAttentionQueue`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
pub struct Attention {
    #[serde(default)]
    pub pending_invitations: Vec<Invitation>,
    #[serde(default)]
    pub api_keys_needing_rotation: Vec<RotationDue>,
    #[serde(default)]
    pub suspended_accounts: Vec<Account>,
    #[serde(default)]
    pub memberships_awaiting_review: Vec<Membership>,
}

/// Access's home (`AccessHome`): the accounts found, how many in all, and the attention queue.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Home {
    pub accounts: Vec<Account>,
    pub account_total: u64,
    #[serde(default)]
    pub attention: Attention,
}

/// An Identity event of the account or its access records (`AccountAuditEvent`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct AuditEvent {
    pub event_id: String,
    pub stream_id: String,
    pub event_type: String,
    pub performed_by_user_id: String,
    pub recorded_at: String,
}

/// An account's workspace (`AccountAccessHub`): the account, the first page of its team's users,
/// memberships and invitations and of its API keys (with the records the read was focused on), how
/// many of each there are in all, and its latest Identity history.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Hub {
    pub account: Account,
    #[serde(default)]
    pub users: Vec<User>,
    #[serde(default)]
    pub memberships: Vec<Membership>,
    #[serde(default)]
    pub invitations: Vec<Invitation>,
    #[serde(default)]
    pub api_keys: Vec<ApiKey>,
    #[serde(default)]
    pub audit_events: Vec<AuditEvent>,
    /// How many of each there are in all; an API without them answered every row.
    #[serde(default)]
    pub user_total: Option<u64>,
    #[serde(default)]
    pub membership_total: Option<u64>,
    #[serde(default)]
    pub invitation_total: Option<u64>,
    #[serde(default)]
    pub pending_invitation_total: Option<u64>,
    #[serde(default)]
    pub api_key_total: Option<u64>,
    #[serde(default)]
    pub active_api_key_total: Option<u64>,
    /// The parts Identity left out because the viewer may not see them: `member_contacts`,
    /// `invitations`, `api_keys`, `former_members`.
    #[serde(default)]
    pub withheld: Vec<String>,
}

impl Hub {
    /// Whether Identity left `part` out for this viewer, so an empty list says nothing about the account.
    pub fn withholds(&self, part: &str) -> bool {
        self.withheld.iter().any(|named| named == part)
    }

    /// How many people are on the team: the memberships and the pending invitations.
    pub fn team_count(&self) -> u64 {
        let pending = self.invitations.iter().filter(|i| i.status == "pending").count() as u64;
        self.membership_total.unwrap_or(self.memberships.len() as u64) + self.pending_invitation_total.unwrap_or(pending)
    }

    /// How many of the account's API keys are active.
    pub fn active_key_count(&self) -> u64 {
        let active = self.api_keys.iter().filter(|k| k.status == "active").count() as u64;
        self.active_api_key_total.unwrap_or(active)
    }
}

/// How many there are in all when a list shows only some of them.
pub fn beyond(shown: usize, total: Option<u64>) -> Option<u64> {
    total.filter(|total| *total > shown as u64)
}

/// What a seller still has to ship (Fulfillment's `UnshippedOrders`): counts only.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Unshipped {
    /// Each channel with orders to ship.
    pub channels: Vec<ChannelOrders>,
    /// Shipments of Chase Sets orders that have not left.
    pub shipments: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ChannelOrders {
    pub provider_key: String,
    pub orders: u64,
}

/// The records a workspace read includes even beyond its first page (`AccountAccessHubFocus`):
/// the user, membership, invitation or API key its address was opened for.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Focus {
    pub user: Option<String>,
    pub membership: Option<String>,
    pub invitation: Option<String>,
    pub api_key: Option<String>,
}

impl Focus {
    /// The read's query (`?userId=..&membershipId=..`), empty when it names no record.
    fn query(&self) -> String {
        let named = [
            ("userId", &self.user),
            ("membershipId", &self.membership),
            ("invitationId", &self.invitation),
            ("apiKeyId", &self.api_key),
        ];
        let pairs: Vec<String> = named
            .iter()
            .filter_map(|(key, id)| id.as_deref().filter(|id| !id.is_empty()).map(|id| format!("{key}={}", segment(id))))
            .collect();
        if pairs.is_empty() { String::new() } else { format!("?{}", pairs.join("&")) }
    }
}

/// A key's one-time secret, as a create or a rotate answers it (`ApiKeySecretMutationResult`).
#[derive(Clone, Debug, Serialize, ToJson)]
pub struct Secret {
    pub api_key_id: String,
    pub key_prefix: String,
    pub secret: String,
    /// Whether the key was created (else rotated).
    pub created: bool,
}

/// The create's or rotate's answer, as the API names it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretAnswer {
    id: String,
    key_prefix: String,
    secret: String,
}

/// The lists the section reads, by their path under `/api/identity`.
#[derive(Clone, Copy, Debug)]
pub enum Kind {
    Accounts,
    Users,
    Memberships,
    Invitations,
    ApiKeys,
}

impl Kind {
    pub fn path(self) -> &'static str {
        match self {
            Kind::Accounts => "accounts",
            Kind::Users => "users",
            Kind::Memberships => "memberships",
            Kind::Invitations => "invitations",
            Kind::ApiKeys => "api-keys",
        }
    }
}

/// Access's home, its accounts found by `search` (`GET /api/identity/access-hub`).
pub async fn home(caller: &Caller<'_>, search: Option<&str>) -> Result<Home, ApiError> {
    let query = search.map(|s| format!("?search={}", segment(s))).unwrap_or_default();
    caller.read(&format!("/api/identity/access-hub{query}"), CONTEXT).await
}

/// A page of a list, its query already built (`identityListQuery`).
pub async fn list<T: DeserializeOwned>(caller: &Caller<'_>, kind: Kind, query: &str) -> Result<List<T>, ApiError> {
    caller.read(&format!("/api/identity/{}?{query}", kind.path()), CONTEXT).await
}

/// An account's workspace, with the records `focus` names wherever they fall
/// (`GET /api/identity/access-hub/accounts/{id}?userId&membershipId&invitationId&apiKeyId`).
pub async fn hub(caller: &Caller<'_>, id: &str, focus: &Focus) -> Result<Hub, ApiError> {
    caller.read(&format!("/api/identity/access-hub/accounts/{}{}", segment(id), focus.query()), CONTEXT).await
}

/// What the account still has to ship, for a platform admin about to close it
/// (`GET /api/marketplace/operations/accounts/{id}/unshipped-orders`).
pub async fn unshipped(caller: &Caller<'_>, id: &str) -> Result<Unshipped, ApiError> {
    caller.read(&format!("/api/marketplace/operations/accounts/{}/unshipped-orders", segment(id)), "fulfillment").await
}

/// Whether a seller can confirm a sale from their Sell List: the label choice in the shipping setup
/// they saved, and which choices are on.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Shipping {
    /// `prepaid-label` or `seller-label-later`, or none before the seller saves a setup.
    pub label_preference: Option<String>,
    /// None until shipping is first turned on, for both choices: by itself when an active account's
    /// seller saves a setup, or by an admin.
    pub support: Option<ShippingSupport>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "kebab-case")]
pub struct ShippingSupport {
    pub prepaid_label: String,
    pub seller_label_later: String,
}

impl Shipping {
    /// Whether this label choice is on.
    pub fn is_on(&self, choice: &str) -> bool {
        self.support.as_ref().is_some_and(|support| {
            let state = if choice == "prepaid-label" { &support.prepaid_label } else { &support.seller_label_later };
            state == "enabled"
        })
    }
}

/// An account's shipping, for a platform admin
/// (`GET /api/marketplace/operations/accounts/{id}/seller-shipping-support`). It is read from the
/// record itself, so it needs no receipt after a change.
pub async fn shipping(caller: &Caller<'_>, id: &str) -> Result<Shipping, ApiError> {
    caller.read(&format!("/api/marketplace/operations/accounts/{}/seller-shipping-support", segment(id)), "fulfillment").await
}

/// Turns shipping on, or one label choice on or off, with the reason it is audited with
/// (`POST /api/marketplace/operations/seller-shipping-support`).
pub async fn change_shipping(caller: &Caller<'_>, body: &Value) -> Result<(), ApiError> {
    let req = caller.request(Method::POST, "/api/marketplace/operations/seller-shipping-support", "fulfillment").json(body);
    let (_, _): (Value, _) = caller.write(req).await?;
    Ok(())
}

/// The Account Capability that lets an account's support staff open the photos of every support case.
const EVIDENCE_PHOTOS: &str = "support.evidence.any-case";

/// Whether an account's support staff may open the photos buyers and sellers sent on any support case.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct EvidencePhotos {
    /// `absent`, `granted` or `revoked`.
    pub status: String,
    /// What the next change names, so that it is made only to what was shown.
    pub version: u64,
    /// Whether the deployment's allow-list names the viewer. Identity also asks for a recent sign-in.
    pub can_change: bool,
}

impl EvidencePhotos {
    pub fn is_on(&self) -> bool {
        self.status == "granted"
    }
}

/// An account's access to every case's photos, for a platform admin
/// (`GET /api/identity/account-capabilities/{id}/support.evidence.any-case`). It is read from the
/// record itself, so it needs no receipt after a change.
pub async fn evidence_photos(caller: &Caller<'_>, id: &str) -> Result<EvidencePhotos, ApiError> {
    caller.read(&format!("/api/identity/account-capabilities/{}/{EVIDENCE_PHOTOS}", segment(id)), CONTEXT).await
}

/// Turns that access on (`grant`) or off (`revoke`), which Identity audits
/// (`POST /api/identity/account-capabilities/{action}`).
pub async fn change_evidence_photos(caller: &Caller<'_>, id: &str, action: &str, version: u64) -> Result<(), ApiError> {
    let body = json!({ "accountId": id, "capabilityKey": EVIDENCE_PHOTOS, "expectedVersion": version });
    write(caller, Method::POST, &format!("/account-capabilities/{action}"), Some(&body)).await?;
    Ok(())
}

/// A write under `/api/identity` (`rest`, its segments already escaped): its receipt.
pub async fn write(caller: &Caller<'_>, method: Method, rest: &str, body: Option<&Value>) -> Result<Option<Receipt>, ApiError> {
    let mut req = caller.request(method, &format!("/api/identity{rest}"), CONTEXT);
    if let Some(body) = body {
        req = req.json(body);
    }
    let (_, receipt): (Value, _) = caller.write(req).await?;
    Ok(receipt)
}

/// Ask Auth to email an invitation's acceptance link
/// (`POST /api/auth/invitations/acceptance-link/request`). `caller` carries the receipt of the
/// write that saved the invitation, which Auth waits for, and the browser's address, which Auth
/// limits these by.
pub async fn invitation_link(caller: &Caller<'_>, invitation: &str) -> Result<(), ApiError> {
    let body = json!({ "invitationId": invitation, "landingPath": format!("/invite/{}", segment(invitation)) });
    let req = caller.request(Method::POST, "/api/auth/invitations/acceptance-link/request", "auth").json(&body);
    let (_, _): (Value, _) = caller.write(req).await?;
    Ok(())
}

/// A key's create or rotate: its one-time secret and the receipt. An answer without the secret
/// is the API failing (admin-web's `oneTimeSecretFromMutation`: a 502).
pub async fn with_secret(
    caller: &Caller<'_>,
    rest: &str,
    body: &Value,
    created: bool,
) -> Result<(Secret, Option<Receipt>), ApiError> {
    let req = caller.request(Method::POST, &format!("/api/identity{rest}"), CONTEXT).json(body);
    let (answer, receipt): (SecretAnswer, _) = caller.write(req).await?;
    let secret = Secret { api_key_id: answer.id, key_prefix: answer.key_prefix, secret: answer.secret, created };
    Ok((secret, receipt))
}

/// The account a user acts for, if any (`GET /api/identity/access-hub/users/{id}/account`).
pub async fn user_account(caller: &Caller<'_>, user: &str) -> Result<Option<String>, ApiError> {
    #[derive(Deserialize)]
    struct Link {
        account_id: Option<String>,
    }
    let link: Link = caller.read(&format!("/api/identity/access-hub/users/{}/account", segment(user)), CONTEXT).await?;
    Ok(link.account_id)
}

/// A membership (`GET /api/identity/memberships/{id}`).
pub async fn membership(caller: &Caller<'_>, id: &str) -> Result<Membership, ApiError> {
    caller.read(&format!("/api/identity/memberships/{}", segment(id)), CONTEXT).await
}

/// An invitation (`GET /api/identity/invitations/{id}`).
pub async fn invitation(caller: &Caller<'_>, id: &str) -> Result<Invitation, ApiError> {
    caller.read(&format!("/api/identity/invitations/{}", segment(id)), CONTEXT).await
}

/// An API key (`GET /api/identity/api-keys/{id}`).
pub async fn api_key(caller: &Caller<'_>, id: &str) -> Result<ApiKey, ApiError> {
    caller.read(&format!("/api/identity/api-keys/{}", segment(id)), CONTEXT).await
}

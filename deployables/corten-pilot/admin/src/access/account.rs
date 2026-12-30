//! An account's workspace (admin-web's `/access/accounts/{id}`, `AccountAccessHubPage`): the
//! account's overview (profile, lifecycle, badges), its team (memberships, invitations and each
//! user the viewer may manage), its API access and its Identity history, one tab each, read from
//! the Identity API (`GET /api/identity/access-hub/accounts/{id}`).
//!
//! Each form posts an `intent` to the workspace, as admin-web's do, and is refused (403) unless
//! the viewer has what admin-web shows it for: `accounts.manage` for the profile and lifecycle,
//! the platform admin role for badges and for a user's status and contact methods,
//! `memberships.manage` for memberships and invitations, and `security.manage` for users and API
//! keys (a user's own, unless a platform admin). A write goes back to its tab, read
//! after its receipt. A key's create or rotate answers with the page and its one-time secret (never
//! in an address). A refusal (4xx) is the page with the API's words.
//!
//! An invitation Identity saved or resent is then emailed by Auth. When Auth did not confirm it,
//! the address carries a code (`?unsent=`) and the page says so: with Resend, or when to try again
//! if Auth was asked for too many.
//!
//! Identity answers the first page of each list with how many there are in all, so an account with
//! thousands of members stays quick. The record an address names (`?user=`, `?membership=`,
//! `?invitation=`, `?apiKey=`) is read wherever it falls, and a form's write and refusal come back
//! to the record it acted on.
//!
//! Whoever may close the account is told in the dialog what it still has to ship, which
//! Fulfillment counts. The count only warns: the page is drawn and the account can be closed
//! without it. A platform admin also says why it closes: Identity refuses to close an account whose
//! wallet still has or owes money, unless the reason is an enforcement one.
//!
//! A platform admin also sees and changes whether the account can ship what it sells. Fulfillment
//! keeps that, audits each change with its reason, and never turns it on by itself.
//!
//! On an account of platform staff, a platform admin also sees whether its people may open the
//! photos of every support case. Only a person the deployment's allow-list names can change that,
//! within fifteen minutes of signing in, and Identity audits each attempt.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::receipt::Receipt;
use serde::Serialize;
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};

use super::{
    api::{self, EvidencePhotos, Hub, Secret, Shipping, Unshipped},
    url, views,
};
use crate::{
    api::{ApiError, Method, segment},
    app::{Shared, read_failed, sign_in},
    auth::{AccountsView, MembershipsView, SecurityManage, Staff, Viewer},
    text::Acc,
};

/// The workspace's tabs (`accountAccessHubTabs`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Overview,
    Team,
    ApiAccess,
    Audit,
}

impl Tab {
    pub const ALL: [Tab; 4] = [Tab::Overview, Tab::Team, Tab::ApiAccess, Tab::Audit];

    /// The tab an address names, else the overview.
    pub fn of(value: Option<&str>) -> Tab {
        Tab::ALL.into_iter().find(|tab| Some(tab.key()) == value).unwrap_or(Tab::Overview)
    }

    pub fn key(self) -> &'static str {
        match self {
            Tab::Overview => "overview",
            Tab::Team => "team",
            Tab::ApiAccess => "api-access",
            Tab::Audit => "audit",
        }
    }
}

/// Where an account's workspace opens on a tab; the overview is its plain address.
pub fn hub(account: &str, tab: Tab) -> String {
    let tab = (tab != Tab::Overview).then_some(tab.key());
    at(account, tab, None, None).href()
}

/// The record an address into the workspace was opened for, as admin-web's links name it.
#[derive(Clone, Copy, Debug)]
pub enum Pick<'a> {
    User(&'a str),
    Membership(&'a str),
    Invitation(&'a str),
    ApiKey(&'a str),
}

impl Pick<'_> {
    /// The record a form acts on: its membership, invitation, API key or user, else none.
    fn of(form: &HubForm) -> Option<Pick<'_>> {
        fn named(id: &str) -> Option<&str> {
            (!id.is_empty()).then_some(id)
        }
        named(&form.membership_id)
            .map(Pick::Membership)
            .or_else(|| named(&form.invitation_id).map(Pick::Invitation))
            .or_else(|| named(&form.api_key_id).map(Pick::ApiKey))
            .or_else(|| named(&form.user_id).map(Pick::User))
    }

    /// The read that includes this record even beyond the first page.
    fn focus(self) -> api::Focus {
        let mut focus = api::Focus::default();
        match self {
            Pick::User(id) => focus.user = Some(id.to_owned()),
            Pick::Membership(id) => focus.membership = Some(id.to_owned()),
            Pick::Invitation(id) => focus.invitation = Some(id.to_owned()),
            Pick::ApiKey(id) => focus.api_key = Some(id.to_owned()),
        }
        focus
    }
}

/// Where an account's workspace opens on a tab for one of its records
/// (`?tab=team&membership=..`, as admin-web's lists and redirects link it).
pub fn picked(account: &str, tab: Tab, pick: Pick<'_>) -> String {
    at(account, Some(tab.key()), Some(pick), None).href()
}

/// The workspace's address: its tab, the record it was opened for, and a write's receipt.
pub fn at<'a>(
    account: &'a str,
    tab: Option<&'a str>,
    pick: Option<Pick<'a>>,
    after_write: Option<String>,
) -> url::AccountHub<'a> {
    let mut to = url::AccountHub {
        id: account,
        tab,
        user: None,
        membership: None,
        invitation: None,
        api_key: None,
        unsent: None,
        after_write,
    };
    match pick {
        Some(Pick::User(id)) => to.user = Some(id),
        Some(Pick::Membership(id)) => to.membership = Some(id),
        Some(Pick::Invitation(id)) => to.invitation = Some(id),
        Some(Pick::ApiKey(id)) => to.api_key = Some(id),
        None => {}
    }
    to
}

/// The badge a platform admin assigns and removes here. Identity gives the founding account's
/// itself, and refuses to change `manual-payout-review`: that review is a payout review hold in
/// Settlement now, and the badge only stays on accounts that had it.
pub const ASSIGNABLE_BADGE: &str = "trusted-seller";
/// The roles a membership or an invitation can have (`GRANTABLE_ROLE_KEYS`).
pub const GRANTABLE_ROLES: [&str; 4] = ["owner", "manager", "fulfillment", "viewer"];
/// A contact method's types (`contactMethodTypeSelectItems`).
pub const CONTACT_METHOD_TYPES: [&str; 2] = ["email", "phone"];
/// The sign-in methods staff enable here (`identityAuthenticationMethodSelectItems`).
pub const AUTH_METHODS: [&str; 5] = ["password", "magic-link", "passkey", "sms-code", "social-login"];
/// How long an invitation is open (admin-web's seven days).
const INVITATION_OPEN_FOR: Duration = Duration::days(7);
/// Why an invitation's email was not confirmed, as the address says it (`?unsent=`): Auth refused
/// it for now, having been asked for too many, or anything else.
const UNSENT_LIMITED: &str = "limited";
const UNSENT_UNCONFIRMED: &str = "unconfirmed";
/// How long the page waits for the count of orders to ship.
const UNSHIPPED_WAIT: std::time::Duration = std::time::Duration::from_secs(2);

/// The label choices a seller's shipping setup can have, each turned on and off by itself.
pub const LABEL_CHOICES: [&str; 2] = ["prepaid-label", "seller-label-later"];
/// The change that first turns shipping on, with both label choices.
pub const START_SHIPPING: &str = "initialize";
/// Why an account is closed, as Identity records it. Identity closes an account whose wallet still has
/// or owes money only for the first four.
pub const CLOSE_REASONS: [&str; 6] =
    ["policy-violation", "fulfillment-failure", "payment-risk", "identity-verification", "seller-requested", "operator-other"];
/// The longest reason Fulfillment keeps with a change of an account's shipping.
pub const SHIPPING_REASON_MAX: usize = 500;

/// Whether the viewer may manage `user`'s access (`canManageUser`).
pub fn manages_user(viewer: &Viewer, user: &str) -> bool {
    viewer.can("security.manage") && (viewer.role_key == "platform-admin" || viewer.user_id == user)
}

/// Every form of the workspace: its intent and the fields some intents send.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct HubForm {
    pub intent: String,
    pub name: String,
    pub display_name: String,
    pub badge_key: String,
    pub email: String,
    pub role_key: String,
    pub membership_id: String,
    pub invitation_id: String,
    pub user_id: String,
    pub given_name: String,
    pub family_name: String,
    pub contact_method_type: String,
    pub contact_method_value: String,
    pub contact_method_id: String,
    pub auth_method: String,
    pub api_key_id: String,
    pub api_key_name: String,
    /// One of `CLOSE_REASONS`; none is Identity's `operator-other`.
    pub close_reason: String,
    /// `initialize`, or `enable:` or `revoke:` and a label choice.
    pub shipping_change: String,
    pub reason: String,
    /// Names this change, so sending the same form twice makes it once.
    pub operation_id: String,
    /// `grant` or `revoke`: whether the account's staff may open every support case's photos.
    pub evidence_change: String,
    /// The version of that access the form was drawn for.
    pub evidence_version: String,
}

/// A form's call: where it goes, and the tab it comes back to. `Invite` saves an invitation, whose
/// link is then emailed.
enum Call {
    Write { method: Method, rest: String, body: Option<Value>, tab: Tab },
    Invite { invitation: String, rest: String, body: Value },
    Secret { rest: String, body: Value, created: bool },
    Shipping { body: Value },
    EvidencePhotos { action: &'static str, version: u64 },
}

/// When an invitation sent or resent now stops working, to the millisecond, as Identity takes it.
fn invitation_expiry() -> Option<String> {
    let expires = OffsetDateTime::now_utc() + INVITATION_OPEN_FOR;
    expires.replace_millisecond(expires.millisecond()).ok()?.format(&Rfc3339).ok()
}

/// The form's call, or `None` for an intent the workspace does not have; `Err` when the viewer
/// may not send it.
fn call(viewer: &Viewer, account: &str, form: &HubForm) -> Option<Result<Call, StatusCode>> {
    let acc = segment(account);
    let s = segment;
    let allow = |may: bool, call: Call| Some(if may { Ok(call) } else { Err(StatusCode::FORBIDDEN) });
    let write = |method, rest: String, body: Option<Value>, tab| Call::Write { method, rest, body, tab };
    let accounts = viewer.can("accounts.manage");
    let memberships = viewer.can("memberships.manage");
    let admin = viewer.role_key == "platform-admin";
    let user = manages_user(viewer, &form.user_id);
    let empty = Some(json!({}));
    match form.intent.as_str() {
        "update-profile" => allow(
            accounts,
            write(
                Method::PUT,
                format!("/accounts/{acc}"),
                Some(json!({ "name": form.name, "displayName": form.display_name })),
                Tab::Overview,
            ),
        ),
        "close" if !form.close_reason.is_empty() && !CLOSE_REASONS.contains(&form.close_reason.as_str()) => {
            Some(Err(StatusCode::BAD_REQUEST))
        }
        action @ ("suspend" | "reactivate" | "close") => {
            let body = if action == "close" && !form.close_reason.is_empty() {
                Some(json!({ "reason": form.close_reason, "reference": null }))
            } else {
                empty
            };
            allow(accounts, write(Method::POST, format!("/accounts/{acc}/{action}"), body, Tab::Overview))
        }
        "assign-account-badge" | "remove-account-badge" if form.badge_key != ASSIGNABLE_BADGE => {
            Some(Err(StatusCode::BAD_REQUEST))
        }
        "assign-account-badge" => allow(
            admin,
            write(Method::POST, format!("/accounts/{acc}/badges"), Some(json!({ "badgeKey": form.badge_key })), Tab::Overview),
        ),
        "remove-account-badge" => {
            allow(admin, write(Method::DELETE, format!("/accounts/{acc}/badges/{}", s(&form.badge_key)), None, Tab::Overview))
        }
        "change-shipping" => {
            let (action, choice) = match form.shipping_change.split_once(':') {
                None if form.shipping_change == START_SHIPPING => (START_SHIPPING, None),
                Some((action @ ("enable" | "revoke"), choice)) if LABEL_CHOICES.contains(&choice) => (action, Some(choice)),
                _ => return Some(Err(StatusCode::BAD_REQUEST)),
            };
            let mut body = json!({
                "owner": { "kind": "account", "accountId": account }, "action": action,
                "reason": form.reason.trim(), "operationId": form.operation_id,
            });
            if let Some(choice) = choice {
                body["labelPreference"] = choice.into();
            }
            allow(admin, Call::Shipping { body })
        }
        "change-evidence-photos" => {
            let action = match form.evidence_change.as_str() {
                "grant" => "grant",
                "revoke" => "revoke",
                _ => return Some(Err(StatusCode::BAD_REQUEST)),
            };
            match form.evidence_version.parse() {
                Ok(version) => allow(admin, Call::EvidencePhotos { action, version }),
                Err(_) => Some(Err(StatusCode::BAD_REQUEST)),
            }
        }
        "create-invitation" => {
            let role = if form.role_key.is_empty() { "viewer" } else { &form.role_key };
            let invitation = crate::catalog::form::new_id("ivt");
            let body = json!({
                "invitationId": invitation, "accountId": account, "email": form.email,
                "roleKey": role, "expiresAt": invitation_expiry()?,
            });
            allow(memberships, Call::Invite { invitation, rest: "/invitations".into(), body })
        }
        // The form offers only grantable roles; anything else (an untouched non-grantable current
        // role submits none) is refused before Identity is called.
        "change-membership-role" if !GRANTABLE_ROLES.contains(&form.role_key.as_str()) => Some(Err(StatusCode::BAD_REQUEST)),
        "change-membership-role" => allow(
            memberships,
            write(
                Method::PUT,
                format!("/memberships/{}/role", s(&form.membership_id)),
                Some(json!({ "roleKey": form.role_key })),
                Tab::Team,
            ),
        ),
        "revoke-membership" => {
            allow(memberships, write(Method::POST, format!("/memberships/{}/revoke", s(&form.membership_id)), empty, Tab::Team))
        }
        "reinstate-membership" => allow(
            memberships,
            write(Method::POST, format!("/memberships/{}/reinstate", s(&form.membership_id)), empty, Tab::Team),
        ),
        "resend-invitation" => allow(
            memberships,
            Call::Invite {
                invitation: form.invitation_id.clone(),
                rest: format!("/invitations/{}/resend", s(&form.invitation_id)),
                body: json!({ "expiresAt": invitation_expiry()? }),
            },
        ),
        action @ ("cancel-invitation" | "decline-invitation") => {
            let action = action.trim_end_matches("-invitation");
            allow(memberships, write(Method::POST, format!("/invitations/{}/{action}", s(&form.invitation_id)), empty, Tab::Team))
        }
        "update-user-profile" => allow(
            user,
            write(
                Method::PUT,
                format!("/users/{}", s(&form.user_id)),
                Some(json!({ "displayName": form.display_name, "givenName": form.given_name, "familyName": form.family_name })),
                Tab::Team,
            ),
        ),
        "suspend-user" => allow(admin, write(Method::POST, format!("/users/{}/suspend", s(&form.user_id)), empty, Tab::Team)),
        "reactivate-user" => {
            allow(admin, write(Method::POST, format!("/users/{}/reactivate", s(&form.user_id)), empty, Tab::Team))
        }
        "add-user-contact-method" => {
            let body = json!({
                "contactMethodId": crate::catalog::form::new_id("ctm"),
                "contactMethodType": form.contact_method_type, "value": form.contact_method_value,
            });
            allow(admin, write(Method::POST, format!("/users/{}/contact-methods", s(&form.user_id)), Some(body), Tab::Team))
        }
        "verify-user-contact-method" => allow(
            admin,
            write(
                Method::POST,
                format!("/users/{}/contact-methods/{}/verify", s(&form.user_id), s(&form.contact_method_id)),
                empty,
                Tab::Team,
            ),
        ),
        "enable-user-auth-method" => allow(
            user,
            write(
                Method::POST,
                format!("/users/{}/auth-methods", s(&form.user_id)),
                Some(json!({ "authMethod": form.auth_method })),
                Tab::Team,
            ),
        ),
        "disable-user-auth-method" => allow(
            user,
            write(Method::DELETE, format!("/users/{}/auth-methods/{}", s(&form.user_id), s(&form.auth_method)), None, Tab::Team),
        ),
        // A key's owner is checked by the API; the workspace shows these only for keys the viewer manages.
        "create-api-key" => allow(
            user,
            Call::Secret {
                rest: "/api-keys".into(),
                body: json!({ "userId": form.user_id, "name": form.api_key_name }),
                created: true,
            },
        ),
        "rotate-api-key" => allow(
            viewer.can("security.manage"),
            Call::Secret { rest: format!("/api-keys/{}/rotate", s(&form.api_key_id)), body: json!({}), created: false },
        ),
        "revoke-api-key" => allow(
            viewer.can("security.manage"),
            write(Method::POST, format!("/api-keys/{}/revoke", s(&form.api_key_id)), empty, Tab::ApiAccess),
        ),
        _ => None,
    }
}

/// The workspace as a data client gets it: the hub, the tab, and a key's one-time secret.
#[derive(Serialize, ToJson)]
pub struct HubScreen {
    pub hub: Hub,
    pub tab: &'static str,
    pub secret: Option<Secret>,
    /// Why the last form was refused.
    pub refusal: Option<String>,
    /// Whether the page was read without the write it follows, which is not readable yet.
    pub catching_up: bool,
    /// The invitation just saved whose email was not confirmed.
    pub unsent: Option<UnsentInvitation>,
    /// What the account still has to ship, for a viewer who may close it; none when it could not
    /// be counted.
    pub unshipped: Option<Unshipped>,
    /// Whether the account can ship what it sells, for a platform admin; none when it could not be
    /// read.
    pub shipping: Option<Shipping>,
    /// The reason typed in a shipping change that was refused.
    pub reason: String,
    /// Whether the account's staff may open every support case's photos, for a platform admin; none
    /// when it could not be read.
    pub evidence_photos: Option<EvidencePhotos>,
    /// Whether the last form was refused only because the viewer signed in too long ago.
    pub sign_in_again: bool,
}

/// An invitation that was saved, and may not have been emailed.
#[derive(Serialize, ToJson)]
pub struct UnsentInvitation {
    pub invitation_id: String,
    /// Whether Auth refused it for now, having been asked for too many.
    pub limited: bool,
}

pub(crate) async fn page(
    req: Req,
    Caller(staff): Caller<Staff<AccountsView>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::AccountHub<'_>>,
) -> HtmlResult {
    let receipt = Receipt::from_param(route.after_write.as_deref());
    let named = |id: Option<&str>| id.filter(|id| !id.is_empty()).map(str::to_owned);
    let focus = api::Focus {
        user: named(route.user.as_deref()),
        membership: named(route.membership.as_deref()),
        invitation: named(route.invitation.as_deref()),
        api_key: named(route.api_key.as_deref()),
    };
    let unsent = match route.unsent.as_deref() {
        Some(UNSENT_LIMITED) => Some(true),
        Some(UNSENT_UNCONFIRMED) => Some(false),
        _ => None,
    };
    let shown = Shown { tab: Tab::of(route.tab.as_deref()), receipt, focus, unsent, ..Shown::default() };
    draw(&req, &staff.viewer, &config, &headers, &route.id, shown).await
}

/// What the page shows besides the hub: its tab, the write it is read after, the records it is
/// read for, and what a form left.
#[derive(Default)]
struct Shown {
    tab: Tab,
    receipt: Option<Receipt>,
    focus: api::Focus,
    /// Set when the invitation in `focus` was saved but its email was not confirmed: whether Auth
    /// was asked for too many.
    unsent: Option<bool>,
    secret: Option<Secret>,
    refusal: Option<String>,
    reason: String,
    sign_in_again: bool,
    status: Option<StatusCode>,
}

/// What the account still has to ship, or none when Fulfillment does not answer in time.
async fn unshipped(viewer: &Viewer, config: &Shared, headers: &HeaderMap, id: &str) -> Option<Unshipped> {
    if !viewer.can("accounts.manage") {
        return None;
    }
    let caller = config.platform.caller(headers, config.proto, None);
    match tokio::time::timeout(UNSHIPPED_WAIT, api::unshipped(&caller, id)).await {
        Ok(Ok(orders)) => Some(orders),
        Ok(Err(error)) => {
            tracing::warn!("an account's orders to ship could not be counted: {error}");
            None
        }
        Err(_) => {
            tracing::warn!("an account's orders to ship were not counted in time");
            None
        }
    }
}

/// Whether the account can ship what it sells, or none when Fulfillment does not answer in time.
async fn shipping(viewer: &Viewer, config: &Shared, headers: &HeaderMap, id: &str) -> Option<Shipping> {
    if viewer.role_key != "platform-admin" {
        return None;
    }
    let caller = config.platform.caller(headers, config.proto, None);
    match tokio::time::timeout(UNSHIPPED_WAIT, api::shipping(&caller, id)).await {
        Ok(Ok(shipping)) => Some(shipping),
        Ok(Err(error)) => {
            tracing::warn!("an account's shipping could not be read: {error}");
            None
        }
        Err(_) => {
            tracing::warn!("an account's shipping was not read in time");
            None
        }
    }
}

/// Whether the account's staff may open every support case's photos, for the tab that says so, or none
/// when Identity does not answer in time.
async fn evidence_photos(viewer: &Viewer, config: &Shared, headers: &HeaderMap, id: &str, tab: Tab) -> Option<EvidencePhotos> {
    if viewer.role_key != "platform-admin" || tab != Tab::Overview {
        return None;
    }
    let caller = config.platform.caller(headers, config.proto, None);
    match tokio::time::timeout(UNSHIPPED_WAIT, api::evidence_photos(&caller, id)).await {
        Ok(Ok(photos)) => Some(photos),
        Ok(Err(error)) => {
            tracing::warn!("an account's access to support photos could not be read: {error}");
            None
        }
        Err(_) => {
            tracing::warn!("an account's access to support photos was not read in time");
            None
        }
    }
}

async fn draw(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, id: &str, shown: Shown) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, shown.receipt.as_ref());
    let mut catching_up = false;
    let (hub, unshipped, shipping, evidence_photos) = tokio::join!(
        api::hub(&caller, id, &shown.focus),
        unshipped(viewer, config, headers, id),
        shipping(viewer, config, headers, id),
        evidence_photos(viewer, config, headers, id, shown.tab)
    );
    let hub = match hub {
        Ok(hub) => hub,
        // admin-web's `onPending`: the write is not readable within the receipt's wait, so the
        // page is read without it and says so.
        Err(error) if shown.receipt.is_some() && error.catching_up() => {
            catching_up = true;
            match api::hub(&config.platform.caller(headers, config.proto, None), id, &shown.focus).await {
                Ok(hub) => hub,
                Err(error) => return read_failed(req, error, false),
            }
        }
        Err(error) => return read_failed(req, error, shown.receipt.is_some()),
    };
    let unsent =
        shown.focus.invitation.zip(shown.unsent).map(|(invitation_id, limited)| UnsentInvitation { invitation_id, limited });
    let screen = HubScreen {
        hub,
        tab: shown.tab.key(),
        secret: shown.secret,
        refusal: shown.refusal,
        catching_up,
        unsent,
        unshipped,
        shipping,
        reason: shown.reason,
        evidence_photos,
        sign_in_again: shown.sign_in_again,
    };
    let t: Acc = req.t();
    let view = html! { <views::AccountPage t={t} p={req.t()} viewer={viewer} screen={&screen} tab={shown.tab} /> };
    req.screen_with_status(
        shown.status.unwrap_or(StatusCode::OK),
        &screen,
        html! {
            <crate::views::Layout req={req} viewer={Some(viewer)} title={t.route_account()} head="">
                {view}
            </crate::views::Layout>
        },
    )
}

pub(crate) async fn write(
    req: Req,
    Caller(staff): Caller<Staff<AccountsView>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<corten::ClientIp>,
    Params(route): Params<url::AccountHub<'_>>,
    Form(form): Form<HubForm>,
) -> HtmlResult {
    let (id, viewer) = (route.id, &staff.viewer);
    let call = match call(viewer, &id, &form) {
        Some(Ok(call)) => call,
        Some(Err(status)) => return Err(corten::Error::status(status)),
        None => return Err(corten::Error::status(StatusCode::BAD_REQUEST)),
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    // The record the form acted on, which the page it comes back to is read for.
    let pick = Pick::of(&form);
    let focus = pick.map(Pick::focus).unwrap_or_default();
    let (tab, error) = match call {
        Call::Write { method, rest, body, tab } => match api::write(&caller, method, &rest, body.as_ref()).await {
            Ok(receipt) => {
                let after_write = receipt.as_ref().map(Receipt::param);
                return req.redirect(&at(&id, Some(tab.key()), pick, after_write));
            }
            Err(error) => (tab, error),
        },
        Call::Invite { invitation, rest, body } => match api::write(&caller, Method::POST, &rest, Some(&body)).await {
            Ok(receipt) => {
                let after = config.platform.caller(&headers, config.proto, receipt.as_ref()).client(client);
                let sent = api::invitation_link(&after, &invitation).await;
                let after_write = receipt.as_ref().map(Receipt::param);
                let mut to = at(&id, Some(Tab::Team.key()), pick, after_write);
                if let Err(error) = sent {
                    tracing::warn!("an invitation's acceptance link could not be asked for: {error}");
                    to.invitation = Some(&invitation);
                    let limited = error.status() == Some(StatusCode::TOO_MANY_REQUESTS);
                    to.unsent = Some(if limited { UNSENT_LIMITED } else { UNSENT_UNCONFIRMED });
                }
                return req.redirect(&to);
            }
            Err(error) => (Tab::Team, error),
        },
        Call::Secret { rest, body, created } => match api::with_secret(&caller, &rest, &body, created).await {
            Ok((secret, receipt)) => {
                let status = if created { StatusCode::CREATED } else { StatusCode::OK };
                let shown =
                    Shown { tab: Tab::ApiAccess, receipt, focus, secret: Some(secret), status: Some(status), ..Shown::default() };
                return draw(&req, viewer, &config, &headers, &id, shown).await;
            }
            Err(error) => (Tab::ApiAccess, error),
        },
        Call::Shipping { body } => {
            let p: crate::text::Pilot = req.t();
            let length = form.reason.trim().encode_utf16().count();
            let (status, words) = if length == 0 || length > SHIPPING_REASON_MAX {
                (StatusCode::UNPROCESSABLE_ENTITY, p.access_shipping_reason_needed())
            } else {
                match api::change_shipping(&caller, &body).await {
                    Ok(()) => return req.redirect(&at(&id, None, None, None)),
                    Err(error) if error.status() == Some(StatusCode::CONFLICT) => {
                        (StatusCode::CONFLICT, p.access_shipping_changed())
                    }
                    Err(error) => return refused(&req, viewer, &config, &headers, &id, Tab::Overview, focus, error).await,
                }
            };
            let shown =
                Shown { refusal: Some(words.to_owned()), reason: form.reason.clone(), status: Some(status), ..Shown::default() };
            return draw(&req, viewer, &config, &headers, &id, shown).await;
        }
        Call::EvidencePhotos { action, version } => {
            let p: crate::text::Pilot = req.t();
            let error = match api::change_evidence_photos(&caller, &id, action, version).await {
                Ok(()) => return req.redirect(&at(&id, None, None, None)),
                Err(error) => error,
            };
            // Identity answers a code and no words.
            let (status, words) = match error.code() {
                Some("recent_authentication_required") => (StatusCode::UNPROCESSABLE_ENTITY, p.access_evidence_photos_sign_in()),
                Some("administration_authority_required") => {
                    (StatusCode::UNPROCESSABLE_ENTITY, p.access_evidence_photos_not_listed())
                }
                Some("assignment_concurrency_conflict") => (StatusCode::CONFLICT, p.access_evidence_photos_changed()),
                _ => return refused(&req, viewer, &config, &headers, &id, Tab::Overview, focus, error).await,
            };
            let sign_in_again = error.code() == Some("recent_authentication_required");
            let shown = Shown { refusal: Some(words.to_owned()), sign_in_again, status: Some(status), ..Shown::default() };
            return draw(&req, viewer, &config, &headers, &id, shown).await;
        }
    };
    refused(&req, viewer, &config, &headers, &id, tab, focus, error).await
}

/// A form the API refused (4xx), as the workspace on its tab, read for the record the form acted
/// on, with the API's words; a session that ended signs in again, and anything else is a 502.
#[allow(clippy::too_many_arguments)]
async fn refused(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    tab: Tab,
    focus: api::Focus,
    error: ApiError,
) -> HtmlResult {
    let status = match error.status() {
        Some(StatusCode::UNAUTHORIZED) => return sign_in(req),
        Some(status) if status.is_client_error() => status,
        _ => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    let p: crate::text::Pilot = req.t();
    let refusal = Some(error.refusal().unwrap_or(p.access_refused()).to_owned());
    let status = if status == StatusCode::CONFLICT { status } else { StatusCode::UNPROCESSABLE_ENTITY };
    draw(req, viewer, config, headers, id, Shown { tab, focus, refusal, status: Some(status), ..Shown::default() }).await
}

/// A user's or a key's account, or the list searched for it: admin-web's redirects.
fn to_account(
    req: &Req,
    account: Option<String>,
    tab: Tab,
    pick: Pick<'_>,
    search: &str,
    list: impl FnOnce(super::url::ListQuery) -> String,
) -> HtmlResult {
    let to = match account {
        Some(account) => picked(&account, tab, pick),
        None => list(super::url::ListQuery { search: Some(search.to_owned()), ..Default::default() }),
    };
    req.redirect(&to.parse::<corten::http::Uri>().map_err(corten::Error::new)?)
}

pub(crate) async fn user(
    req: Req,
    Caller(_): Caller<Staff<SecurityManage>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<super::people::UserPage<'_>>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    match api::user_account(&caller, &route.id).await {
        Ok(account) => {
            to_account(&req, account, Tab::Team, Pick::User(&route.id), &route.id, |query| super::people::Users { query }.href())
        }
        Err(error) => read_failed(&req, error, false),
    }
}

pub(crate) async fn api_key(
    req: Req,
    Caller(_): Caller<Staff<SecurityManage>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<super::people::ApiKeyPage<'_>>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let account = match api::api_key(&caller, &route.id).await {
        Ok(key) => api::user_account(&caller, &key.user_id).await,
        Err(error) => Err(error),
    };
    match account {
        Ok(account) => to_account(&req, account, Tab::ApiAccess, Pick::ApiKey(&route.id), &route.id, |query| {
            super::people::ApiKeys { query }.href()
        }),
        Err(error) => read_failed(&req, error, false),
    }
}

/// A membership's account, on its team tab.
pub(crate) async fn membership(
    req: Req,
    Caller(_): Caller<Staff<MembershipsView>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<super::teams::MembershipPage<'_>>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    match api::membership(&caller, &route.id).await {
        Ok(m) => to_account(&req, Some(m.account_id), Tab::Team, Pick::Membership(&route.id), &route.id, |_| String::new()),
        Err(error) => read_failed(&req, error, false),
    }
}

/// An invitation's account, on its team tab.
pub(crate) async fn invitation(
    req: Req,
    Caller(_): Caller<Staff<MembershipsView>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<super::teams::InvitationPage<'_>>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    match api::invitation(&caller, &route.id).await {
        Ok(i) => to_account(&req, Some(i.account_id), Tab::Team, Pick::Invitation(&route.id), &route.id, |_| String::new()),
        Err(error) => read_failed(&req, error, false),
    }
}

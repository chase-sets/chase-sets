//! The account's team (Identity's marketplace `account-team` route): invite someone by email with
//! a role, and each member (Change role, then Remove behind a dialog or Add back) and invitation
//! (Send again, and Cancel behind a dialog, while it is pending). Every rule is the API's: who may be
//! invited, which roles may be granted, that the last owner keeps the account. The page offers only
//! what the API would take: no role above the reader's own, and nothing that leaves no owner. Who may
//! not manage the team reads its people by name, and is told what Identity leaves out for them.
//!
//! Each write is an Identity account-management attempt, as the shipping addresses' are: the
//! form's `SubmitKey` is the `Idempotency-Key`, an answer the pilot did not get is asked about at
//! once, and one the lookup cannot settle sends the page to ask again (`?check=`) with that form
//! off (see `addresses`). Every write posts to the page's own path, as marketplace's form action
//! does, and a committed one redirects to the page read after it.
//!
//! An invitation the API newly records or resends is then emailed: the pilot asks Auth to send its
//! acceptance link after the invitation's receipt, from the browser's address, as marketplace's
//! action does. A link that cannot be asked for leaves the invitation saved, and the page it returns
//! to says it was not emailed (`?unsent=`) so the owner can Resend it; an invitation the API had
//! already recorded is never emailed again.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/team?<place>` | the page, read after the write whose receipt it carries |
//! | `POST /account/team` | invite, resend or cancel an invitation, change a role, revoke or reinstate a member (`intent`) |
use crate::recovery::attempt_text;
use corten::{
    ClientIp,
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::receipt::Receipt;
use serde::Serialize;
use serde_json::json;
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{
    addresses::Said,
    api::{
        AccountAction, AccountAnswer, Addresses as _, ApiError, Invitation, LAST_OWNER, Membership, TeamCalls as _, UNRECORDED,
    },
    app::{MEMBERSHIPS_MANAGE, Shared, read_failed, sign_in, url},
    auth::{TeamOwner, Viewer},
    clock::Clock,
    recovery::valid_attempt,
    text::{Pilot, TeamMsg},
    views::{self, Layout},
};

/// The roles an invitation or a member may be given, in Identity's order (`GRANTABLE_ROLE_KEYS`).
pub const ROLES: [&str; 4] = ["owner", "manager", "fulfillment", "viewer"];

/// The roles someone with `actor` may give, most able first: none above their own. Every one when the
/// actor's role is not one an account grants (a platform administrator's).
pub fn grantable(actor: &str) -> &'static [&'static str] {
    &ROLES[ROLES.iter().position(|role| *role == actor).unwrap_or(0)..]
}

/// How long an invitation stays open: marketplace's action sends seven days from now.
const INVITATION_DAYS: i64 = 7;

/// An instant as Identity's `isInstant` takes it: RFC 3339 to the millisecond. A finer one is
/// refused (400 `validation-failed`), and no invitation is created.
fn instant(at: OffsetDateTime) -> String {
    let at = at.replace_nanosecond(u32::from(at.millisecond()) * 1_000_000).unwrap_or(at);
    at.format(&Rfc3339).unwrap_or_default()
}

/// What the page's address carries: the last write's receipt (`after_write`), the attempt that
/// answer settles (`saved`), an invitation that write saved but could not email (`unsent`), and an
/// attempt to ask the API about (`check`, its `action` and `target`).
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub after_write: Option<String>,
    pub saved: Option<String>,
    pub unsent: Option<String>,
    pub check: Option<String>,
    pub action: Option<AccountAction>,
    pub target: Option<String>,
}

/// Every form's fields: which write (`intent`, marketplace's), the attempt it was drawn with, an
/// invitation's email, the role, and the member or invitation a write is for.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct TeamInput {
    pub intent: String,
    pub attempt: Option<SubmitKey>,
    pub email: String,
    pub role_key: String,
    pub membership_id: String,
    pub invitation_id: String,
}

impl TeamInput {
    /// The write `intent` names: one of the page's six.
    pub fn action(&self) -> Option<AccountAction> {
        Some(match self.intent.as_str() {
            "create-invitation" => AccountAction::CreateInvitation,
            "resend-invitation" => AccountAction::ResendInvitation,
            "cancel-invitation" => AccountAction::CancelInvitation,
            "change-role" => AccountAction::ChangeRole,
            "revoke" => AccountAction::Revoke,
            "reinstate" => AccountAction::Reinstate,
            _ => return None,
        })
    }

    /// The role a form chose: marketplace sends `viewer` when none was.
    fn role(&self) -> &str {
        match self.role_key.trim() {
            "" => "viewer",
            role => role,
        }
    }
}

/// The invite form drawn again after a refusal: what was sent and what is wrong with it.
#[derive(Clone, Debug)]
pub struct Draft {
    pub input: TeamInput,
    pub errors: Errors,
}

/// The page: the account's members and invitations (as they were while the lists catch up with a
/// write), what the last write did, an invitation it could not email, a refusal's own words when it
/// has no form to say them in, and a refused invite.
#[derive(Serialize, ToJson)]
pub struct TeamScreen {
    pub memberships: Vec<Membership>,
    pub invitations: Vec<Invitation>,
    pub pending: bool,
    pub said: Said,
    pub unsent: Option<String>,
    #[serde(skip)]
    pub refused: Option<&'static str>,
    #[serde(skip)]
    pub posted: Option<Draft>,
}

impl TeamScreen {
    /// Whether `member` is the one active owner, whom Identity keeps as they are.
    pub fn only_owner(&self, member: &Membership) -> bool {
        let owns = |m: &Membership| m.status == "active" && m.role_key == "owner";
        owns(member) && self.memberships.iter().filter(|m| owns(m)).count() == 1
    }

    /// The invite form: a refused invite as it was sent, else empty with the role `viewer`.
    pub fn invite(&self) -> Draft {
        self.posted.clone().unwrap_or_else(|| Draft {
            input: TeamInput { role_key: "viewer".into(), ..TeamInput::default() },
            errors: Errors::new(),
        })
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(TeamOwner(viewer)): Caller<TeamOwner>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::team::Team>,
) -> HtmlResult {
    let place = route.place;
    let said = match (&place.check, place.action) {
        (Some(attempt), Some(action)) => {
            let caller = config.platform.caller(&headers, config.proto, None);
            check(&caller, action, place.target.as_deref(), attempt).await
        }
        (Some(_), None) => Said::NotFound,
        (None, _) if place.saved.is_some() => Said::Saved,
        (None, _) => Said::Editing,
    };
    let unsent = place.unsent.filter(|id| id.starts_with("ivt_") && id.len() <= 100);
    let read = Read { after_write: place.after_write.as_deref(), unsent, refused: None };
    render(&req, &viewer, &config, &headers, read, said, None, StatusCode::OK).await
}

/// What the page is read with: the write's receipt, an invitation it saved but could not email, and a
/// refusal's own words.
#[derive(Default)]
struct Read<'a> {
    after_write: Option<&'a str>,
    unsent: Option<String>,
    refused: Option<&'static str>,
}

/// What the API says came of `attempt`, for the page.
async fn check(caller: &crate::api::Caller<'_>, action: AccountAction, target: Option<&str>, attempt: &str) -> Said {
    let unconfirmed = || Said::Unconfirmed { attempt: attempt.to_owned(), action, target: target.map(str::to_owned) };
    if !valid_attempt(attempt) {
        return Said::NotFound;
    }
    match caller.account_attempt(action, target, attempt).await {
        Ok(AccountAnswer::Committed(_)) => Said::Saved,
        Ok(AccountAnswer::NotRecorded { .. }) => Said::NotFound,
        Ok(AccountAnswer::Conflict) => Said::Conflict,
        Ok(AccountAnswer::Indeterminate) => unconfirmed(),
        Err(error) => {
            tracing::warn!("the team attempt check failed: {error}");
            unconfirmed()
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    read: Read<'_>,
    said: Said,
    posted: Option<Draft>,
    status: StatusCode,
) -> HtmlResult {
    let clock = Clock::of(req);
    let receipt = Receipt::from_param(read.after_write);
    let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
    let manage = viewer.actor.can(MEMBERSHIPS_MANAGE);
    let ((memberships, mut invitations), pending) = match caller.team(manage).await {
        Ok(team) => (team, false),
        // The write's projection is not readable yet: the team as it was, marked as updating.
        Err(error) if receipt.is_some() && error.catching_up() => {
            let plain = config.platform.caller(headers, config.proto, None);
            match plain.team(manage).await {
                Ok(team) => (team, true),
                Err(error) => return read_failed(req, Some(viewer), error, None),
            }
        }
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let now = time::OffsetDateTime::now_utc();
    invitations.iter_mut().for_each(|invitation| invitation.mark_lapsed(now));
    let screen = TeamScreen { memberships, invitations, pending, said, unsent: read.unsent, refused: read.refused, posted };
    let t: TeamMsg = req.t();
    let head = html! {
        if pending {
            <ReadAgain after={std::time::Duration::from_secs(2)} />
        }
    };
    let view = html! { <views::TeamPage t={t} p={req.t()} clock={clock} viewer={viewer} screen={&screen} /> };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.route_title()} head={head}>{view}</Layout>
    };
    if status == StatusCode::OK { req.screen(&screen, page) } else { req.page_with_status(status, page) }
}

/// A write.
pub(crate) async fn write(
    req: Req,
    Caller(TeamOwner(viewer)): Caller<TeamOwner>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Form(input): Form<TeamInput>,
) -> HtmlResult {
    let (t, p): (TeamMsg, Pilot) = (req.t(), req.t());
    let (req, viewer, config, headers) = (&req, &viewer, &config, &headers);
    let action = input.action();
    let attempt = attempt_text(&input.attempt).to_owned();
    let refuse = |message: &'static str| {
        // Only the invite form is drawn again; any other refusal is said at the top of the page.
        let (said, read, posted) = if action == Some(AccountAction::CreateInvitation) {
            let mut errors = Errors::new();
            errors.add_form(message);
            (Said::Editing, Read::default(), Some(Draft { input: input.clone(), errors }))
        } else {
            (Said::NotSaved, Read { refused: Some(message), ..Read::default() }, None)
        };
        render(req, viewer, config, headers, read, said, posted, StatusCode::UNPROCESSABLE_ENTITY)
    };
    let Some(action) = action else { return refuse(t.manage_state_failed_safe()).await };
    if !valid_attempt(&attempt) {
        return refuse(p.check_attempt()).await;
    }
    let account = viewer.actor.account_id.as_str();
    let (target, body) = match action {
        AccountAction::CreateInvitation => {
            let expires = instant(OffsetDateTime::now_utc() + Duration::days(INVITATION_DAYS));
            // A new invitation id for each send: the API keeps the attempt's first one.
            let invitation = format!("ivt_{}", uuid::Uuid::new_v4().simple());
            let body = json!({
                "invitationId": invitation,
                "accountId": account,
                "email": input.email,
                "roleKey": input.role(),
                "expiresAt": expires,
            });
            (None, body)
        }
        AccountAction::ResendInvitation | AccountAction::CancelInvitation => match input.invitation_id.trim() {
            "" => return refuse(t.manage_state_failed_safe()).await,
            id if action == AccountAction::ResendInvitation => {
                let expires = instant(OffsetDateTime::now_utc() + Duration::days(INVITATION_DAYS));
                (Some(id.to_owned()), json!({ "expiresAt": expires }))
            }
            id => (Some(id.to_owned()), json!({})),
        },
        _ => match input.membership_id.trim() {
            "" => return refuse(t.manage_state_failed_safe()).await,
            id if action == AccountAction::ChangeRole => (Some(id.to_owned()), json!({ "roleKey": input.role() })),
            id => (Some(id.to_owned()), json!({})),
        },
    };
    let caller = config.platform.caller(headers, config.proto, None);
    let (answer, invited) = match caller.write_team(action, target.as_deref(), &attempt, &body).await {
        Ok(sent) => sent,
        Err(ApiError::Transport(error)) => {
            tracing::warn!("a team write had no answer: {error}");
            (AccountAnswer::Indeterminate, None)
        }
        Err(error) => return failed(req, viewer, config, headers, error).await,
    };
    // No answer that says what happened: ask what came of the attempt, as marketplace does. A
    // create found this way is not emailed: the lookup cannot say whether this call recorded it.
    let answer = match answer {
        AccountAnswer::Indeterminate => match caller.account_attempt(action, target.as_deref(), &attempt).await {
            Ok(AccountAnswer::Indeterminate) | Err(_) => {
                let place = Place { check: Some(attempt), action: Some(action), target, ..Place::default() };
                return req.redirect(&url::Team { place });
            }
            Ok(asked) => asked,
        },
        answer => answer,
    };
    match answer {
        AccountAnswer::Committed(after_write) => {
            let mut unsent = None;
            if let Some(invited) = invited.filter(|i| i.newly) {
                let receipt = Receipt::from_param(after_write.as_deref());
                let after = config.platform.caller(headers, config.proto, receipt.as_ref());
                if let Err(error) = after.invitation_link(&invited.invitation_id, client).await {
                    tracing::warn!("an invitation's acceptance link could not be asked for: {error}");
                    unsent = Some(invited.invitation_id);
                }
            }
            let place = Place { after_write, saved: Some(attempt), unsent, ..Place::default() };
            req.redirect(&url::Team { place })
        }
        AccountAnswer::NotRecorded { code, .. } if code == "validation-failed" => refuse(t.action_validation()).await,
        AccountAnswer::NotRecorded { code, .. } if code == UNRECORDED => refuse(t.manage_state_not_found()).await,
        AccountAnswer::NotRecorded { code, .. } if code == LAST_OWNER => refuse(p.account_pages_team_last_owner()).await,
        AccountAnswer::NotRecorded { .. } => refuse(t.manage_state_failed_safe()).await,
        AccountAnswer::Conflict => {
            render(req, viewer, config, headers, Read::default(), Said::Conflict, None, StatusCode::CONFLICT).await
        }
        AccountAnswer::Indeterminate => unreachable!("asked about above"),
    }
}

/// A write the API refused for who is asking: sign in again, or the page saying they may not. Any
/// other refusal (the last owner, a role that may not be granted) is a rule the API keeps, and the
/// page says nothing was recorded.
async fn failed(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, error: ApiError) -> HtmlResult {
    match error.status() {
        Some(StatusCode::UNAUTHORIZED) => sign_in(req),
        Some(StatusCode::FORBIDDEN) => {
            render(req, viewer, config, headers, Read::default(), Said::Denied, None, StatusCode::FORBIDDEN).await
        }
        Some(status) if status.is_client_error() => {
            render(req, viewer, config, headers, Read::default(), Said::NotSaved, None, StatusCode::UNPROCESSABLE_ENTITY).await
        }
        _ => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_invitations_expiry_is_to_the_millisecond_as_identity_takes_it() {
        let at = OffsetDateTime::from_unix_timestamp_nanos(1_793_305_000_123_456_789).unwrap();
        assert_eq!(instant(at), "2026-10-29T20:16:40.123Z");
        let whole = OffsetDateTime::from_unix_timestamp(1_793_305_000).unwrap();
        assert_eq!(instant(whole), "2026-10-29T20:16:40Z");
    }

    #[test]
    fn a_role_grants_none_above_itself_and_the_last_owner_is_known() {
        assert_eq!(grantable("owner"), ["owner", "manager", "fulfillment", "viewer"]);
        assert_eq!(grantable("manager"), ["manager", "fulfillment", "viewer"]);
        assert_eq!(grantable("viewer"), ["viewer"]);
        assert_eq!(grantable("platform-admin"), ROLES, "an administrator may give any");
        let member =
            |role: &str, status: &str| Membership { role_key: role.into(), status: status.into(), ..Membership::default() };
        let team = |memberships: Vec<Membership>| TeamScreen {
            memberships,
            invitations: Vec::new(),
            pending: false,
            said: Said::Editing,
            unsent: None,
            refused: None,
            posted: None,
        };
        let one = team(vec![member("owner", "active"), member("owner", "revoked"), member("manager", "active")]);
        assert!(one.only_owner(&one.memberships[0]), "a removed owner does not count");
        assert!(!one.only_owner(&one.memberships[1]) && !one.only_owner(&one.memberships[2]));
        let two = team(vec![member("owner", "active"), member("owner", "active")]);
        assert!(!two.only_owner(&two.memberships[0]));
    }

    #[test]
    fn the_intent_names_one_of_the_pages_writes_and_the_role_is_viewer_unless_chosen() {
        let with = |intent: &str| TeamInput { intent: intent.into(), ..TeamInput::default() };
        assert_eq!(with("create-invitation").action(), Some(AccountAction::CreateInvitation));
        assert_eq!(with("resend-invitation").action(), Some(AccountAction::ResendInvitation));
        assert_eq!(with("cancel-invitation").action(), Some(AccountAction::CancelInvitation));
        assert_eq!(with("change-role").action(), Some(AccountAction::ChangeRole));
        assert_eq!(with("revoke").action(), Some(AccountAction::Revoke));
        assert_eq!(with("reinstate").action(), Some(AccountAction::Reinstate));
        assert_eq!(with("revoke-api-key").action(), None, "a security write is not this page's");
        assert_eq!(with("").role(), "viewer");
        assert_eq!(TeamInput { role_key: " manager ".into(), ..TeamInput::default() }.role(), "manager");
    }
}

//! Where a sign-in lands that proved the first email or phone of an account somebody set up earlier
//! (Auth's first-proof rule, `firstProof` in the sign-in's answer). Auth ended what was set up before:
//! the page says so, asks for the password again or for a new one, and shows the details entered
//! earlier, each with the page that corrects it. Nothing here is required: Continue goes where the
//! sign-in was going, and until the person answers, the earlier password signs nobody in.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/check-details?returnTo=..` | the page |
//! | `POST /account/check-details?returnTo=..` | confirm the password, or set a new one (`intent`) |
use corten::{
    ClientIp,
    http::{HeaderMap, StatusCode},
    prelude::*,
};

use crate::{
    api::{
        Addresses as _, ApiError, Membership, PasswordStatus, SecurityCalls as _, SecurityUser, ShippingAddress, TeamCalls as _,
    },
    app::{ACCOUNTS_VIEW, MEMBERSHIPS_VIEW, Shared, read_failed, sign_in, url},
    auth::{SignedIn, Viewer},
    sign_in::{Back, DEFAULT_SUCCESS, safe_return_to},
    text::Pilot,
    views::{self, Layout},
};

/// The two forms' `intent`.
pub const CONFIRM: &str = "confirm-password";
pub const REPLACE: &str = "replace-password";

/// Either form's fields. What was typed is sent once and never drawn.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct DetailsInput {
    pub intent: String,
    pub password: String,
    pub new_password: String,
}

/// The page: the password's state, and what was entered before the proof. A list that could not be
/// read, or that the person may not see, is empty, and its page is still linked where they may open it.
pub struct DetailsScreen {
    pub password: PasswordStatus,
    pub user: SecurityUser,
    pub addresses: Vec<ShippingAddress>,
    /// The account's other active members.
    pub members: Vec<Membership>,
    pub confirm: Errors,
    pub replace: Errors,
    pub back: Back,
}

impl DetailsScreen {
    /// Where the sign-in was going.
    pub fn onward(&self) -> String {
        safe_return_to(self.back.return_to.as_deref(), DEFAULT_SUCCESS)
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(SignedIn(viewer)): Caller<SignedIn>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::CheckDetails>,
) -> HtmlResult {
    render(&req, &viewer, &config, &headers, route.back, Errors::new(), Errors::new(), StatusCode::OK).await
}

#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    back: Back,
    confirm: Errors,
    replace: Errors,
    status: StatusCode,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let actor = &viewer.actor;
    let addresses = async {
        if !actor.can(ACCOUNTS_VIEW) {
            return Vec::new();
        }
        unread("shipping addresses", caller.shipping_addresses(&actor.account_id).await)
    };
    let members = async {
        if !actor.can(MEMBERSHIPS_VIEW) {
            return Vec::new();
        }
        unread("members", caller.team(false).await.map(|(members, _)| members))
    };
    let (password, user, addresses, members) =
        tokio::join!(caller.password_status(), caller.user(&actor.user_id), addresses, members);
    let (password, user) = match (password, user) {
        (Ok(password), Ok(user)) => (password, user),
        (Err(error), _) | (_, Err(error)) => return read_failed(req, Some(viewer), error, None),
    };
    let members = members.into_iter().filter(|member| member.status == "active" && member.user_id != actor.user_id).collect();
    let screen = DetailsScreen { password, user, addresses, members, confirm, replace, back };
    let p: Pilot = req.t();
    let page = html! {
        <Layout
            req={req}
            viewer={Some(viewer)}
            title={p.check_details_title()}
            head={html! { <meta name="robots" content="noindex"> }}
        >
            <views::CheckDetailsPage p={p} viewer={viewer} screen={&screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

fn unread<T>(what: &str, read: Result<Vec<T>, ApiError>) -> Vec<T> {
    read.unwrap_or_else(|error| {
        tracing::warn!("the {what} to check were not listed: {error}");
        Vec::new()
    })
}

pub(crate) async fn write(
    req: Req,
    Caller(SignedIn(viewer)): Caller<SignedIn>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<url::CheckDetails>,
    Form(input): Form<DetailsInput>,
) -> HtmlResult {
    let back = route.back;
    let caller = config.platform.caller(&headers, config.proto, None).client(client);
    let confirming = input.intent == CONFIRM;
    let sent = if confirming {
        caller.confirm_password(&headers, &input.password).await
    } else {
        caller.set_password(&headers, "", &input.new_password).await.map(|_| ())
    };
    let error = match sent {
        // Read again, the page says the password is ready.
        Ok(()) => return req.redirect(&url::CheckDetails { back }),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
        Err(error) => error,
    };
    let p: Pilot = req.t();
    let f = DetailsInput::FIELDS;
    let mut errors = Errors::new();
    let mut status = StatusCode::UNPROCESSABLE_ENTITY;
    match (error.status(), error.code()) {
        (_, Some("current_password_incorrect")) => errors.add(f.password, p.check_details_wrong()),
        (_, Some("new_password_required")) => errors.add(f.new_password, p.account_pages_security_password_empty()),
        (_, Some("password_too_short")) => errors.add(f.new_password, p.sign_in_error_password_short()),
        (_, Some("password_too_common")) => errors.add(f.new_password, p.sign_in_error_password_common()),
        (_, Some("current_password_required" | "recent_sign_in_required")) => errors.add_form(p.check_details_stale()),
        (Some(StatusCode::TOO_MANY_REQUESTS), _) => {
            status = StatusCode::TOO_MANY_REQUESTS;
            errors.add_form(p.account_pages_security_password_limited());
        }
        (Some(refused), _) if refused.is_client_error() => {
            tracing::warn!("a password was not confirmed or replaced: {error}");
            errors.add_form(p.account_pages_security_password_refused());
        }
        _ => {
            tracing::warn!("a password's confirmation or change got no answer: {error}");
            status = StatusCode::BAD_GATEWAY;
            errors.add_form(p.check_details_unsure());
        }
    }
    let (confirm, replace) = if confirming { (errors, Errors::new()) } else { (Errors::new(), errors) };
    render(&req, &viewer, &config, &headers, back, confirm, replace, status).await
}

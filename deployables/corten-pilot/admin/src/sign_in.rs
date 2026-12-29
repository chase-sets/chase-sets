//! Signing in to admin: admin-web's `/access/sign-in` (and `/catalog/sign-in`, the same page),
//! `/access/sign-in/magic`, `/access/account-select` and `/access/sign-out`, through Auth's API
//! (`platform::auth`).
//!
//! The page asks for an email or phone first, as admin-web's does; that step is a GET to the same
//! page (`signInIdentifier`, `signInMethod=password`), so the page needs no script. An email
//! offers a passkey, a magic link and a password; a phone a code. Each method is a link to the same
//! address with its `signInMethod`, where admin-web's segmented control changes state.
//!
//! | Form (`intent`) | API | Then |
//! |---|---|---|
//! | `password` | `POST /api/auth/password-sign-in` | the session, or account selection |
//! | `magic-link-request` | `POST /api/auth/magic-link/request` | the page, saying the link is sent |
//! | `phone-code-request` | `POST /api/auth/phone-code/request` | the page, with the code's form |
//! | `phone-code-consume` | `POST /api/auth/phone-code/consume` | the session, or account selection |
//! | `passkey-sign-in` | `POST /api/auth/passkeys/sign-in` | the session, or account selection |
//!
//! A passkey is the browser's WebAuthn, through the shared passkey step (`platform::auth`'s
//! `passkey.js`): its press asks `POST /access/sign-in/passkey` for a challenge, the browser signs
//! it, and the form is sent with the credential. Without a script the form comes without one and
//! the page says the passkey sign-in failed. Google Workspace is a link to Auth's start
//! (`/api/auth/admin/pilot/social/google/start`), which the pilot relays where nothing else serves
//! `/api`: Google comes back to the page's origin through the normal callback. Auth binds the
//! Workspace destination at start; the pilot does not choose it again after issuance. The session
//! uses the platform cookie (`chase_sets_session`, HttpOnly, SameSite=Lax, Secure on https).
//! Ordinary sign-in returns to the pilot when it serves the path, and to admin-web otherwise.
use corten::{
    ClientIp, Local, Relay,
    http::{Body, HeaderMap, StatusCode, Uri, header},
    prelude::*,
    security::cookie::SetCookie,
};
use platform::auth::{
    Authenticated, ChallengeForm, Credential, Kind, Membership, Method, PasskeyChallenge, PhoneCodeSent, Refusal, call,
    safe_return_to, selection_token,
};
use serde_json::{Value, json};

use crate::{
    api::{ApiError, Caller},
    app::{Config, Shared},
    text::{Pilot, SignInMsg},
    views::{self, Layout},
};

/// Where a sign-in goes without a `returnTo` (`adminAuthHostConfig.defaultSuccessPath`).
pub const DEFAULT_SUCCESS: &str = "/";

/// The sign-in page and a magic link's landing. Public: no handler reads who is asking.
#[corten::routes(state = crate::app::Shared, area = SignIn)]
pub mod url {
    /// The page, at the step its address is on; every sign-in form posts to it.
    #[derive(Clone, Debug, Default)]
    #[route("/access/sign-in", get = crate::sign_in::page, post = crate::sign_in::write)]
    pub struct SignIn {
        #[route(query)]
        pub ask: crate::sign_in::Ask,
    }

    /// Where a magic link's email points: its token signs the browser in.
    #[derive(Clone, Debug, Default)]
    #[route("/access/sign-in/magic", get = crate::sign_in::magic)]
    pub struct MagicLink {
        #[route(query)]
        pub link: crate::sign_in::Link,
    }

    /// A passkey's challenge for the page's passkey step (JSON), kept by no cache.
    #[route("/access/sign-in/passkey", post = crate::sign_in::challenge, no_store)]
    pub struct PasskeyChallenge;
}

/// The catalog's sign-in, which admin-web serves as the same page: here, the access sign-in with
/// the same address. Public.
#[corten::routes(state = crate::app::Shared, area = CatalogSignIn)]
pub mod catalog {
    #[derive(Clone, Debug, Default)]
    #[route("/catalog/sign-in", get = crate::sign_in::catalog_page)]
    pub struct CatalogSignIn {
        #[route(query)]
        pub ask: crate::sign_in::Ask,
    }
}

/// The account a sign-in acts for, when the user may act for more than one. Public: the
/// selection's cookie says whose it is.
#[corten::routes(state = crate::app::Shared, area = AccountSelect)]
pub mod account_select {
    #[derive(Clone, Debug, Default)]
    #[route("/access/account-select", get = crate::sign_in::select_page, post = crate::sign_in::select)]
    pub struct AccountSelect {
        #[route(query)]
        pub back: crate::sign_in::Back,
    }
}

/// Signing out. Public: it ends whatever session the cookie names.
#[corten::routes(state = crate::app::Shared, area = SignOut)]
pub mod sign_out {
    #[route("/access/sign-out", post = crate::sign_in::sign_out)]
    pub struct SignOut;
}

#[corten::routes(state = crate::app::Shared, area = Appearance, caller = crate::auth::Viewer)]
pub mod appearance {
    #[route("/access/appearance", post = crate::sign_in::appearance)]
    pub struct Appearance;
}

pub(crate) async fn appearance(
    req: Req,
    corten::prelude::Caller(viewer): corten::prelude::Caller<crate::auth::Viewer>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(form): Form<platform::ui::appearance::AppearanceForm>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    platform::ui::appearance::save(&req, &caller, &headers, config.proto, &viewer.user_id, form).await
}

/// The page's address, named as admin-web's.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub return_to: Option<String>,
    pub workspace_return_to: Option<String>,
    pub sign_in_identifier: Option<String>,
    pub sign_in_method: Option<String>,
    pub social_login_error: Option<String>,
}

impl Ask {
    /// Signing in, back to `path`.
    pub fn back_to(path: &str) -> Self {
        Ask { return_to: Some(path.to_owned()), ..Ask::default() }
    }

    /// The identifier asked for, trimmed; none when empty.
    pub fn identifier(&self) -> Option<&str> {
        self.sign_in_identifier.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }

    /// The same address with `method` shown.
    pub fn with_method(&self, method: Method) -> Self {
        Ask { sign_in_method: Some(method.key().into()), social_login_error: None, ..self.clone() }
    }

    /// The first step again: another email or phone, back to the same place.
    pub fn change(&self) -> Self {
        Ask { return_to: self.return_to.clone(), ..Ask::default() }
    }

    /// Where the sign-in goes (`getSafeAdminReturnTo`).
    pub fn return_to(&self) -> String {
        safe_return_to(self.return_to.as_deref(), DEFAULT_SUCCESS)
    }
}

/// The account selection's address: where the sign-in goes once an account is chosen.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct Back {
    pub return_to: Option<String>,
}

/// The magic link's address, as the API writes it.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub token: Option<String>,
    pub return_to: Option<String>,
}

/// The form's fields, named as admin-web's forms name them; a passkey's are the credential the
/// passkey step fills in.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct SignInForm {
    pub intent: String,
    pub email: String,
    pub password: String,
    pub phone: String,
    pub code: String,
    pub token_id: String,
    pub challenge_id: String,
    pub challenge: String,
    pub external_credential_id: String,
    pub webauthn_response: String,
}

impl SignInForm {
    /// The passkey's credential, as the passkey step filled it in.
    pub fn credential(&self) -> Credential<'_> {
        Credential {
            challenge_id: &self.challenge_id,
            challenge: &self.challenge,
            external_credential_id: &self.external_credential_id,
            webauthn_response: &self.webauthn_response,
        }
    }
}

/// Account selection's form.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct SelectForm {
    pub account_id: String,
}

/// What a request sent, which the page says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    MagicLinkSent,
    /// The code's form sends the request's id back with the code.
    PhoneCodeSent {
        token_id: String,
    },
}

/// The sign-in page's view model.
pub struct SignInScreen {
    pub ask: Ask,
    pub identifier: Option<(String, Kind)>,
    pub method: Option<Method>,
    pub error: Option<&'static str>,
    /// The passkey sent, when Auth has no such one.
    pub unknown_passkey: Option<String>,
    pub social_error: Option<&'static str>,
    pub notice: Option<Notice>,
}

impl SignInScreen {
    fn new(t: SignInMsg, ask: Ask) -> Self {
        let identifier = ask.identifier().map(|id| (id.to_owned(), Kind::of(id)));
        let method = identifier.as_ref().map(|(_, kind)| kind.shown(ask.sign_in_method.as_deref()));
        SignInScreen {
            social_error: ask.social_login_error.as_deref().map(|code| social_error(t, code)),
            identifier,
            method,
            error: None,
            unknown_passkey: None,
            notice: None,
            ask,
        }
    }
}

/// A social sign-in's refusal, as the API names it in `socialLoginError` (`socialLoginErrorMessage`).
pub fn social_error(t: SignInMsg, code: &str) -> &'static str {
    match code {
        "unsupported_provider" => t.social_unsupported_provider(),
        "provider_not_configured" => t.social_provider_not_configured(),
        "authentication_required" => t.social_authentication_required(),
        "provider_failed" => t.social_provider_failed(),
        "workspace_domain_required" => t.social_admin_workspace_domain_required(),
        "provider_already_linked" => t.social_provider_already_linked(),
        "verified_email_required" => t.social_verified_email_required(),
        "admin_user_required" => t.social_admin_user_required(),
        "registration_admission_required" => t.gate_registration_requires_an_invitation(),
        "disposable_email_domain" => t.gate_disposable_email_domains_are_not_allowed(),
        "registration_consent_unavailable" => t.social_registration_consent_unavailable(),
        "identity_conflict" => t.social_identity_conflict(),
        "user_unavailable" => t.social_user_unavailable(),
        "admin_permission_required" => t.social_admin_permission_required(),
        _ => t.social_state_invalid(),
    }
}

/// A method's name on the page.
pub fn label(t: SignInMsg, method: Method) -> &'static str {
    match method {
        Method::Password => t.page_password(),
        Method::PhoneCode => t.page_phone_code(),
        Method::MagicLink => t.page_magic_link(),
        Method::Passkey => t.page_passkey(),
    }
}

/// A sign-in's refusal in the page's words, and the status the page has.
fn refusal(t: SignInMsg, p: Pilot, intent: &str, error: &ApiError) -> (StatusCode, &'static str) {
    let refused = Refusal::of(intent, error);
    let message = match refused {
        Refusal::Unavailable => t.host_sign_in_temporarily_unavailable(),
        Refusal::InvalidEmailOrPassword => t.password_invalid_email_or_password(),
        Refusal::InvalidPhoneCode => t.phone_phone_code_is_invalid_or_has(),
        Refusal::InvalidSelection => t.selection_api_account_selection_is_invalid_or_has(),
        Refusal::InvitationRequired => t.gate_registration_requires_an_invitation(),
        Refusal::DisposableEmail => t.gate_disposable_email_domains_are_not_allowed(),
        Refusal::ConsentUnavailable => t.social_registration_consent_unavailable(),
        Refusal::PasskeyUnknown => p.sign_in_passkey_unknown(),
        Refusal::PasskeyRefused => p.sign_in_passkey_refused(),
        Refusal::PasskeyUnconfirmed => p.sign_in_passkey_unconfirmed(),
        Refusal::RateLimited => t.host_rate_limited(),
        // Nobody chooses a password in admin.
        Refusal::PasswordUnconfirmed | Refusal::PasswordTooShort | Refusal::PasswordTooCommon | Refusal::Failed => {
            t.host_request_failed()
        }
    };
    (refused.status(), message)
}

/// Google Workspace's sign-in (`createAdminGoogleWorkspaceSocialLoginHref`): Auth's start, through
/// the pilot's relay where nothing else serves `/api`, so Google comes back to this origin. Its
/// link takes `data-reload`: the start is a redirect to Google, not a page, so a touch or a hover
/// must not prefetch it and a click must not fetch it as a page first.
fn workspace(req: &Req, hint: Option<&str>) -> crate::site::files::WorkspaceStart {
    let page = hint.and_then(local_target).filter(|to| {
        let path = to.path().trim_end_matches('/');
        let mut parts = path.trim_start_matches('/').split('/');
        let section = parts.next().unwrap_or("");
        let screen = parts.next();
        (path.is_empty() || crate::auth::SECTIONS.contains(&section))
            && !matches!(
                (section, screen),
                ("access" | "catalog", Some("sign-in")) | ("access", Some("account-select" | "sign-out"))
            )
            && !workspace_resource(path)
            && req.serves(to)
    });
    crate::site::files::WorkspaceStart { back: Back { return_to: Some(page.map_or_else(|| "/".into(), |to| to.to_string())) } }
}

// Downloads and live streams can have GET handlers without being sign-in landing pages.
fn workspace_resource(path: &str) -> bool {
    let segments: Vec<_> = path.trim_start_matches('/').split('/').collect();
    matches!(
        segments.as_slice(),
        [
            "catalog",
            "dimensions"
                | "fields"
                | "categories"
                | "components"
                | "blueprints"
                | "display-templates"
                | "reference-types"
                | "reference-records"
                | "catalog-items",
            "live"
        ] | ["catalog", "jobs", _, "live"]
            | ["platform", "projections" | "operations-attention", "live"]
            | ["commerce", "payout-operations", "live"]
            | ["growth", "google-shopping", "live"]
            | ["growth", "waitlist", "export"]
            | ["support", "platform-feedback", "export"]
            | ["support", "requests", _, "attachments", _]
    )
}

fn local_target(text: &str) -> Option<Local> {
    let local = Local::parse(text)?;
    if text.contains('#')
        || local.path().to_ascii_lowercase().contains("%2f")
        || text
            .match_indices('%')
            .any(|(i, _)| !text.as_bytes().get(i + 1..i + 3).is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit)))
        || percent_encoding::percent_decode_str(text).any(|b| b == b'\\' || b.is_ascii_control())
        || text.parse::<Uri>().is_err()
    {
        return None;
    }
    Some(local)
}

fn bound_target(text: &str) -> String {
    local_target(text).map_or_else(|| DEFAULT_SUCCESS.into(), |local| local.to_string())
}

/// Locally only: send the same fixed start as ingress. Host is for callback URL construction,
/// not for choosing the journey. Rebuild the query from the typed route, never the raw URI.
pub(crate) async fn workspace_start(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(start): Params<crate::site::files::WorkspaceStart>,
) -> corten::Result<Relay> {
    let caller = config.platform.caller(&headers, config.proto, None);
    let path = workspace(&req, start.back.return_to.as_deref()).href();
    workspace_relay(&caller, &headers, &path, None).await
}

async fn workspace_relay(caller: &Caller<'_>, headers: &HeaderMap, path: &str, callback: Option<&Req>) -> corten::Result<Relay> {
    let mut sent = caller.request_unfollowed(crate::api::Method::GET, path, "auth");
    if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
        sent = sent.header(header::HOST, host);
    }
    let gateway = |error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY);
    let res = sent.send().await.map_err(gateway)?;
    if let Some(req) = callback {
        let mut markers = res.headers().get_all("x-auth-admin-pilot-workspace").iter();
        if !(markers.next().is_some_and(|v| v == "1") && markers.next().is_none()) {
            return platform::auth::social_answer(res, |path| ordinary_target(req, path)).await;
        }
    }
    let status = res.status();
    let mut kept = HeaderMap::new();
    for name in [header::CACHE_CONTROL, header::CONTENT_TYPE, header::REFERRER_POLICY] {
        if let Some(value) = res.headers().get(&name) {
            kept.insert(name, value.clone());
        }
    }
    if let Some(location) = res.headers().get(header::LOCATION) {
        let value = if callback.is_some() {
            bound_target(location.to_str().unwrap_or("/")).parse().map_err(corten::Error::new)?
        } else {
            location.clone()
        };
        kept.insert(header::LOCATION, value);
    }
    if callback.is_some() {
        for cookie in res.headers().get_all(header::SET_COOKIE) {
            kept.append(header::SET_COOKIE, cookie.clone());
        }
    }
    Ok(Relay::new(status, kept, Body::from(res.bytes().await.map_err(gateway)?)))
}

/// Where a path on the site is: the pilot's page when it serves it, admin-web's otherwise.
fn destination(req: &Req, path: &str) -> Option<Uri> {
    match Local::parse(path) {
        Some(local) if req.serves(&local) => local.to_string().parse().ok(),
        _ => views::admin_web(path),
    }
}

/// Auth's sign-in fallback that names no journey (`/sign-in?socialLoginError=..`): its callback
/// answers it before it reads the state's journey, for a sign-in the user cancelled (no code) or
/// whose state expired or was already used. admin-web does not serve `/sign-in` either; this is
/// the pilot's sign-in with the same error and `returnTo`, and nothing else from Auth's query.
fn journeyless_refusal(location: &str) -> Option<String> {
    let (path, query) = location.split_once('?').unwrap_or((location, ""));
    if path != "/sign-in" {
        return None;
    }
    let decode = |text: &str| percent_encoding::percent_decode_str(&text.replace('+', " ")).decode_utf8_lossy().into_owned();
    let value = |key: &str| query.split('&').find_map(|pair| pair.strip_prefix(key)?.strip_prefix('=')).map(decode);
    let ask = Ask { return_to: value("returnTo"), social_login_error: Some(value("socialLoginError")?), ..Ask::default() };
    Some(url::SignIn { ask }.href().to_string())
}

/// A cookie, Secure only when browsers reach the pilot over https.
fn secure(config: &Config, cookie: SetCookie) -> SetCookie {
    if config.proto == "https" { cookie } else { cookie.insecure() }
}

/// The browser signed in: the session's cookie and back to `return_to`, or the selection's cookie
/// and the choice of account, which then goes there.
fn complete(req: &Req, config: &Config, return_to: &str, result: Authenticated) -> HtmlResult {
    // A token the API wrote that a cookie cannot carry is the API's mistake: 502, not a panic.
    let keep = result.cookie().ok_or_else(|| corten::Error::status(StatusCode::BAD_GATEWAY))?;
    let res = match &result {
        Authenticated::SessionStarted { .. } => {
            let to = destination(req, return_to).or_else(|| views::admin_web(DEFAULT_SUCCESS));
            let to = to.ok_or_else(|| corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR))?;
            req.redirect(&to)?
        }
        Authenticated::AccountSelectionRequired { .. } => {
            req.redirect(&account_select::AccountSelect { back: Back { return_to: Some(return_to.to_owned()) } })?
        }
    };
    Ok(with_auth_cookie(res, config, keep))
}

fn with_auth_cookie(res: corten::HtmlResponse, config: &Config, keep: SetCookie) -> corten::HtmlResponse {
    res.with_cookie(secure(config, SetCookie::remove(platform::auth::SELECTION_COOKIE))).with_cookie(secure(config, keep))
}

fn render(req: &Req, status: StatusCode, screen: &SignInScreen) -> HtmlResult {
    let t: SignInMsg = req.t();
    let workspace = workspace(req, screen.ask.workspace_return_to.as_deref().or(screen.ask.return_to.as_deref()));
    let page = html! {
        <Layout req={req} viewer={None} title={t.route_sign_in()} head={html! { <meta name="robots" content="noindex"> }}>
            <views::SignInPage t={t} screen={screen} workspace={&workspace} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// The page, at the step its address is on.
pub(crate) async fn page(req: Req, Params(route): Params<url::SignIn>) -> HtmlResult {
    let screen = SignInScreen::new(req.t(), route.ask);
    render(&req, StatusCode::OK, &screen)
}

/// A passkey's challenge for the page's passkey step.
pub(crate) async fn challenge(
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Form(form): Form<ChallengeForm>,
) -> JsonResult<PasskeyChallenge> {
    let caller = config.platform.caller(&headers, config.proto, None);
    platform::auth::passkey_challenge(&caller, client, &form).await
}

/// Shared social relay, including Google's return.
pub(crate) async fn social(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    Params(route): Params<crate::site::files::SocialSignIn<'_>>,
) -> corten::Result<Relay> {
    let caller = config.platform.caller(&headers, config.proto, None);
    if route.provider.as_str() == "google" && route.step.as_str() == "callback" {
        let callback = crate::site::files::SocialSignIn { provider: "google", step: "callback" }.href().to_string();
        let path = uri.query().map_or_else(|| callback.clone(), |query| format!("{callback}?{query}"));
        return workspace_relay(&caller, &headers, &path, Some(&req)).await;
    }
    let place = |path: &str| ordinary_target(&req, path);
    platform::auth::social(&caller, &headers, route.provider.as_str(), route.step.as_str(), uri.query(), place).await
}

fn ordinary_target(req: &Req, path: &str) -> Option<String> {
    journeyless_refusal(path).or_else(|| destination(req, path).map(|to| to.to_string()))
}

/// The catalog's sign-in: the same page, at the access sign-in's address.
pub(crate) async fn catalog_page(req: Req, Params(route): Params<catalog::CatalogSignIn>) -> HtmlResult {
    req.redirect(&url::SignIn { ask: route.ask })
}

/// The page's forms (admin-web's sign-in action).
pub(crate) async fn write(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<url::SignIn>,
    Form(form): Form<SignInForm>,
) -> HtmlResult {
    let t: SignInMsg = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let return_to = route.ask.return_to();
    let mut screen = SignInScreen::new(t, route.ask);
    let intent = form.intent.as_str();
    // The page shows the method the form was for (`withSignInAttempt`), on the identifier it sent.
    let method = Method::of_intent(intent);
    let identifier = if method == Method::PhoneCode { form.phone.trim() } else { form.email.trim() };
    if !identifier.is_empty() {
        screen.identifier = Some((identifier.to_owned(), Kind::of(identifier)));
        screen.method = Some(method);
    }
    let failed = |mut screen: SignInScreen, error: ApiError| {
        let (status, message) = refusal(t, req.t(), intent, &error);
        screen.error = Some(message);
        screen.unknown_passkey = form.credential().unknown_to_auth(&error);
        render(&req, status, &screen)
    };
    let started = match intent {
        "magic-link-request" => {
            let body = json!({ "email": form.email, "landingPath": url::MagicLink::PATH, "returnTo": return_to });
            return match call::<Value>(&caller, client, "/api/auth/magic-link/request", body).await {
                Ok(_) => {
                    screen.notice = Some(Notice::MagicLinkSent);
                    render(&req, StatusCode::OK, &screen)
                }
                Err(error) => failed(screen, error),
            };
        }
        "phone-code-request" => {
            return match call::<PhoneCodeSent>(&caller, client, "/api/auth/phone-code/request", json!({ "phone": form.phone }))
                .await
            {
                Ok(sent) => {
                    screen.notice = Some(Notice::PhoneCodeSent { token_id: sent.token_id });
                    render(&req, StatusCode::OK, &screen)
                }
                Err(error) => failed(screen, error),
            };
        }
        "phone-code-consume" => {
            let body = json!({ "tokenId": form.token_id, "phone": form.phone, "code": form.code });
            let started = call::<Authenticated>(&caller, client, "/api/auth/phone-code/consume", body).await;
            if started.is_err() {
                // The code's form stays, for another try at the same code request.
                screen.notice = Some(Notice::PhoneCodeSent { token_id: form.token_id.clone() });
            }
            started
        }
        // No credential: the step's script did not run, or the browser has no passkeys.
        "passkey-sign-in" if form.credential().is_missing() => {
            screen.error = Some(t.page_passkey_sign_in_failed());
            return render(&req, StatusCode::UNPROCESSABLE_ENTITY, &screen);
        }
        "passkey-sign-in" => platform::auth::passkey(&caller, client, &form.credential()).await,
        // admin-web's default intent is a password.
        _ => platform::auth::password(&caller, client, &form.email, &form.password).await,
    };
    match started {
        Ok(result) => complete(&req, &config, &return_to, result),
        Err(error) => failed(screen, error),
    }
}

/// The magic link's landing (`createMagicLinkLandingLoader`): the link's token signs the browser
/// in, or the page says why it could not.
pub(crate) async fn magic(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<url::MagicLink>,
) -> HtmlResult {
    let link = route.link;
    let t: SignInMsg = req.t();
    let return_to = safe_return_to(link.return_to.as_deref(), DEFAULT_SUCCESS);
    let failed = |status: StatusCode, title: &str, description: &str| {
        let again = url::SignIn { ask: Ask::back_to(&return_to) };
        req.page_with_status(
            status,
            html! {
                <Layout
                    req={&req}
                    viewer={None}
                    title={t.route_sign_in()}
                    head={html! { <meta name="robots" content="noindex"> }}
                >
                    <views::MagicLinkFailed t={t} title={title} description={description} again={&again} />
                </Layout>
            },
        )
    };
    let Some(token) = link.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return failed(StatusCode::BAD_REQUEST, t.magic_magic_link_could_not_be_completed(), t.magic_magic_link_is_missing());
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    match call::<Authenticated>(&caller, client, "/api/auth/magic-link/consume", json!({ "token": token })).await {
        Ok(result) => complete(&req, &config, &return_to, result),
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => {
            failed(StatusCode::UNAUTHORIZED, t.magic_magic_link_expired_or_used(), t.magic_request_a_new_sign_in_link())
        }
        Err(ApiError::Status { status, message, .. }) => {
            tracing::warn!("a magic link could not be used: {status} {message}");
            failed(StatusCode::BAD_GATEWAY, t.magic_sign_in_temporarily_unavailable(), &message)
        }
        Err(error) => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    }
}

/// No choice to make, or one that ended: the sign-in again, back to the same place
/// (`requireAccountSelectionTokenOrRedirect`).
fn sign_in_again(req: &Req, back: &Back) -> HtmlResult {
    req.redirect(&url::SignIn { ask: Ask::back_to(&safe_return_to(back.return_to.as_deref(), DEFAULT_SUCCESS)) })
}

async fn select_render(
    req: &Req,
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    token: &str,
    back: &Back,
    error: Option<(StatusCode, &'static str)>,
) -> HtmlResult {
    let memberships: Vec<Membership> = match platform::auth::memberships(caller, client, token).await {
        Ok(found) => found,
        // The choice ended: sign in again, back to the same place.
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in_again(req, back),
        Err(error) => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    let t: SignInMsg = req.t();
    let (status, message) = error.map_or((StatusCode::OK, None), |(status, message)| (status, Some(message)));
    let page = html! {
        <Layout
            req={req}
            viewer={None}
            title={t.route_account_selection()}
            head={html! { <meta name="robots" content="noindex"> }}
        >
            <views::AccountSelectPage t={t} memberships={&memberships} error={message} back={back} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// The accounts the user may act for, each a form (admin-web's account selection loader).
pub(crate) async fn select_page(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<account_select::AccountSelect>,
) -> HtmlResult {
    let back = route.back;
    let Some(token) = selection_token(&headers) else { return sign_in_again(&req, &back) };
    let caller = config.platform.caller(&headers, config.proto, None);
    select_render(&req, &caller, client, token, &back, None).await
}

/// The account chosen: the session, then where the sign-in was going.
pub(crate) async fn select(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<account_select::AccountSelect>,
    Form(form): Form<SelectForm>,
) -> HtmlResult {
    let back = route.back;
    let Some(token) = selection_token(&headers) else { return sign_in_again(&req, &back) };
    let caller = config.platform.caller(&headers, config.proto, None);
    let body = json!({ "selectionToken": token, "accountId": form.account_id });
    #[derive(serde::Deserialize)]
    struct Completed {
        #[serde(flatten)]
        result: Authenticated,
        #[serde(rename = "returnTo")]
        bound: Option<String>,
    }
    match call::<Completed>(&caller, client, "/api/auth/account-selection/complete", body).await {
        Ok(Completed { result, bound }) => {
            if let Some(path) = bound {
                if !matches!(result, Authenticated::SessionStarted { .. }) {
                    return Err(corten::Error::status(StatusCode::BAD_GATEWAY));
                }
                let keep = result.cookie().ok_or_else(|| corten::Error::status(StatusCode::BAD_GATEWAY))?;
                let to: Uri = bound_target(&path).parse().map_err(corten::Error::new)?;
                return Ok(with_auth_cookie(req.redirect(&to)?, &config, keep));
            }
            complete(&req, &config, &safe_return_to(back.return_to.as_deref(), DEFAULT_SUCCESS), result)
        }
        Err(error) if error.status() == Some(StatusCode::FORBIDDEN) => {
            let mut screen = SignInScreen::new(req.t(), Ask::default());
            screen.error = Some(req.t::<SignInMsg>().social_admin_permission_required());
            render(&req, StatusCode::FORBIDDEN, &screen)
        }
        Err(error) => {
            let refused = refusal(req.t(), req.t(), "account-selection", &error);
            select_render(&req, &caller, client, token, &back, Some(refused)).await
        }
    }
}

/// Signing out (`signOutActorViaAuthApi`): the session ended and the browser's cookies cleared
/// even when the API could not be reached; then the sign-in (`signedOutReturnTo`).
pub(crate) async fn sign_out(req: Req, State(config): State<Shared>, headers: HeaderMap, client: Option<ClientIp>) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let cleared = platform::auth::sign_out(&caller, client, &headers).await;
    let mut res = req.redirect(&url::SignIn::default())?;
    for name in cleared {
        res = res.with_cookie(secure(&config, SetCookie::remove(name)));
    }
    Ok(res)
}

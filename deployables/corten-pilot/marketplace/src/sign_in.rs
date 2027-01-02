//! Signing in: marketplace's `sign-in`, `sign-in/magic`, `account/select` and `sign-out` routes.
//!
//! The page asks for an email or phone first, as marketplace's does. Marketplace's identifier form
//! is a GET to the same page without JavaScript (`signInIdentifier`, and `signInMethod=password`);
//! the pilot's is that GET for everyone, so the step is the address and the page needs no script.
//! An email offers a passkey, a magic link and a password (the password first, as the GET asks); a
//! phone a code. Each method is a link to the same address with its `signInMethod`, where
//! marketplace's segmented control changes state.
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
//! `passkey.js`): its press asks `POST /sign-in/passkey` for a challenge (registration and an
//! invitation ask the same route), the browser signs it, and the form is sent with the
//! credential. Without a script the form comes without one and the page says the passkey sign-in
//! failed. A social sign-in is a link to Auth's start (`/api/auth/social/{provider}/start`), which
//! the pilot relays where nothing else serves `/api` (`platform::auth::social`): the provider comes
//! back to the page's origin, and Auth's answer to the pilot's page when it serves it. The magic link's email points at
//! `/sign-in/magic` on the host that asked for it, which the pilot serves.
//!
//! A session started here is marketplace's cookie (`chase_sets_session`, HttpOnly, SameSite=Lax,
//! Secure on https, Max-Age to the session's expiry); the browser then goes back to `returnTo`, on
//! the pilot when it serves the path and on marketplace otherwise.
//!
//! Every call forwards the browser's address (`X-Forwarded-For`), as marketplace's forwarded Auth
//! transport does: the API limits failed sign-ins by that address, and without it every browser
//! would share the web host's
//! ([chase-sets/chase-sets#10686](https://github.com/chase-sets/chase-sets/issues/10686)).
use corten::{
    ClientIp, Local, Relay,
    http::{HeaderMap, StatusCode, Uri},
    prelude::*,
    security::cookie::{self, SetCookie},
};
pub(crate) use platform::auth::{Authenticated, call, call_written, safe_return_to};
use platform::auth::{ChallengeForm, Credential, PasskeyChallenge, PhoneCodeSent, Refusal, selection_token};
pub use platform::auth::{GUEST_CHECKOUT_COOKIE, Kind, Membership, Method, SELECTION_COOKIE};
use serde_json::{Value, json};

use crate::email_verification::{Purpose, RETURN_PARAMETER};
use crate::{
    api::{AccountCalls, ApiError, Caller, segment},
    app::{Config, Shared, url},
    auth::{Session, Viewer},
    registration_consent::{self, Answer, Terms},
    text::Pilot,
    views::{self, Layout},
};

/// Where a sign-in goes without a `returnTo` (the host's `defaultSuccessPath`).
pub const DEFAULT_SUCCESS: &str = "/account";

/// The page's address, named as marketplace's.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub return_to: Option<String>,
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

    /// The first step again: another email or phone, by the same method and back to the same place.
    pub fn change(&self) -> Self {
        Ask { sign_in_identifier: None, social_login_error: None, ..self.clone() }
    }

    /// The method the first step goes on to: the one its address asks for (verifying an email asks for
    /// a link, which is what verifies it), else a password.
    pub fn first_method(&self) -> Method {
        let asked = self.sign_in_method.as_deref();
        Method::ALL.into_iter().find(|m| Some(m.key()) == asked).unwrap_or(Method::Password)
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

/// A method's name on the page.
pub trait Label {
    fn label(self, p: Pilot) -> &'static str;
}

impl Label for Method {
    fn label(self, p: Pilot) -> &'static str {
        match self {
            Method::Password => p.sign_in_method_password(),
            Method::PhoneCode => p.sign_in_method_code(),
            Method::MagicLink => p.sign_in_method_link(),
            Method::Passkey => p.sign_in_method_passkey(),
        }
    }
}

/// Where a path on the site is: the pilot's page when it has one there (`Req::serves`),
/// marketplace's otherwise.
pub fn destination(req: &Req, path: &str) -> Option<Uri> {
    match Local::parse(path) {
        Some(local) if req.serves(&local) => local.to_string().parse().ok(),
        _ => views::marketplace(path),
    }
}

/// The account pages that send a seller to verify their email (`auth::unable_to_sell`), each with the
/// pages under it.
const SELLING: [&str; 7] = [
    "/account/bulk-reprice",
    "/account/desk/pricing-health",
    "/account/desk/repricing",
    "/account/inventory/unlisted",
    "/account/listings",
    "/account/offers/matches",
    "/account/repricing",
    "/account/same-earnings",
];

/// What the member verifies their email to do on `return_to`: its marker, on the page it is for.
fn purpose(return_to: &str) -> Option<Purpose> {
    let (path, query) = return_to.split_once('?')?;
    let is = |purpose: Purpose| query.split('&').any(|pair| pair.split_once('=') == Some((RETURN_PARAMETER, purpose.key())));
    let on = |pages: &str| path.strip_prefix(pages).is_some_and(|id| !id.is_empty() && !id.contains('/'));
    let (purchase, checkout) = (on("/account/purchases/"), on("/checkout/buy/session/"));
    let under = |page: &str| path.strip_prefix(page).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
    let selling = on("/items/") || SELLING.into_iter().any(under);
    if purchase && is(Purpose::CancelPurchase) {
        Some(Purpose::CancelPurchase)
    } else if purchase && is(Purpose::PayPurchase) {
        Some(Purpose::PayPurchase)
    } else if checkout && is(Purpose::PayCheckout) {
        Some(Purpose::PayCheckout)
    } else if selling && is(Purpose::Sell) {
        Some(Purpose::Sell)
    } else {
        None
    }
}

/// What the sign-in says about where it returns to: work already saved, or an email to verify.
pub fn context(p: Pilot, return_to: &str) -> Option<(&'static str, &'static str)> {
    let (path, query) = return_to.split_once('?').unwrap_or((return_to, ""));
    let query: Vec<(&str, &str)> = query.split('&').filter_map(|pair| pair.split_once('=').or(Some((pair, "")))).collect();
    let has = |name: &str| query.iter().any(|(k, _)| *k == name);
    let is = |name: &str, value: &str| query.iter().any(|(k, v)| *k == name && *v == value);
    if path == "/account/sell-list" && is("registrationReturn", "seller-checkout") {
        return Some((p.sign_in_context_selling(), p.sign_in_context_selling_about()));
    }
    if path == "/account/listings/new" && has("claimListingIntent") {
        return Some((p.sign_in_context_listing(), p.sign_in_context_listing_about()));
    }
    if path.starts_with("/items/") && has(crate::watching::CLAIM) {
        return Some((p.sign_in_context_alert(), p.sign_in_context_alert_about()));
    }
    if has(crate::saving::CLAIM) {
        return Some((p.sign_in_context_product(), p.sign_in_context_product_about()));
    }
    purpose(return_to).map(|purpose| match purpose {
        Purpose::CancelPurchase => (p.sign_in_context_cancel(), p.sign_in_context_purchase_about()),
        Purpose::PayPurchase => (p.sign_in_context_pay(), p.sign_in_context_purchase_about()),
        Purpose::PayCheckout => (p.sign_in_context_checkout(), p.sign_in_context_checkout_about()),
        Purpose::Sell => (p.sign_in_context_sell(), p.sign_in_context_sell_about()),
    })
}

/// A social sign-in's refusal, as the API names it in `socialLoginError` (`socialLoginErrorMessage`).
/// The admin's own refusals, and any this page does not know, are the last one.
pub fn social_error(p: Pilot, code: &str) -> &'static str {
    match code {
        "unsupported_provider" | "provider_not_configured" => p.sign_in_social_unsupported(),
        "provider_failed" => p.sign_in_social_unreachable(),
        "provider_already_linked" => p.sign_in_social_linked(),
        "verified_email_required" => p.sign_in_social_unverified(),
        "registration_admission_required" => p.sign_in_error_invitation(),
        "disposable_email_domain" => p.sign_in_error_temporary_email(),
        "registration_consent_unavailable" => p.sign_in_terms_needed(),
        "identity_conflict" => p.sign_in_social_name_taken(),
        "user_unavailable" => p.sign_in_social_blocked(),
        _ => p.sign_in_social_failed(),
    }
}

/// The form's fields, named as marketplace's forms name them; a passkey's are the credential the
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
    /// The terms the page showed when the code makes a new account, and that the person agreed to them.
    pub terms: String,
    pub agree: String,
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

/// Someone signed in who is here only to verify their email: the page asks for no email and no
/// password, and offers the link that verifies it.
pub struct Verifying {
    pub viewer: Viewer,
    /// Their own email, which the link goes to.
    pub email: String,
    pub purpose: Purpose,
    /// The page they came from.
    pub return_to: String,
}

/// The [`Verifying`] page's facts, when the browser is signed in, came to verify its email and has
/// not asked for another one. The sign-in page stands in for it when Identity does not answer.
async fn verifying(caller: &Caller<'_>, session: Option<corten::prelude::Caller<Session>>, ask: &Ask) -> Option<Verifying> {
    let return_to = safe_return_to(ask.return_to.as_deref(), DEFAULT_SUCCESS);
    let purpose = purpose(&return_to).filter(|_| ask.identifier().is_none())?;
    let viewer = session?.0.viewer().filter(|viewer| !viewer.guest())?.clone();
    let email = caller.actor_display().await.ok()?.user.primary_email.filter(|email| !email.trim().is_empty())?;
    Some(Verifying { viewer, email, purpose, return_to })
}

/// The sign-in page's view model.
pub struct SignInScreen {
    pub ask: Ask,
    pub identifier: Option<(String, Kind)>,
    pub method: Option<Method>,
    pub context: Option<(&'static str, &'static str)>,
    pub error: Option<String>,
    /// The passkey sent, when Auth has no such one.
    pub unknown_passkey: Option<String>,
    pub social_error: Option<&'static str>,
    pub notice: Option<Notice>,
    pub verifying: Option<Verifying>,
    /// Asked in the code's form once the code turns out to make a new account.
    pub terms: Terms,
}

impl SignInScreen {
    fn new(p: Pilot, ask: Ask) -> Self {
        let identifier = ask.identifier().map(|id| (id.to_owned(), Kind::of(id)));
        let method = identifier.as_ref().map(|(_, kind)| kind.shown(ask.sign_in_method.as_deref()));
        let return_to = safe_return_to(ask.return_to.as_deref(), DEFAULT_SUCCESS);
        SignInScreen {
            context: context(p, &return_to),
            social_error: ask.social_login_error.as_deref().map(|code| social_error(p, code)),
            identifier,
            method,
            error: None,
            unknown_passkey: None,
            notice: None,
            verifying: None,
            terms: Terms::None,
            ask,
        }
    }
}

/// A sign-in's refusal in the page's words, and the status the page has.
pub(crate) fn refusal(p: Pilot, intent: &str, error: &ApiError) -> (StatusCode, String) {
    let refused = Refusal::of(intent, error);
    let message = match refused {
        Refusal::Unavailable => p.sign_in_error_unavailable(),
        Refusal::InvalidEmailOrPassword => p.sign_in_error_password(),
        Refusal::PasswordUnconfirmed => p.sign_in_error_password_unconfirmed(),
        Refusal::InvalidPhoneCode => p.sign_in_error_code(),
        Refusal::InvalidSelection => p.sign_in_error_choice(),
        Refusal::InvitationRequired => p.sign_in_error_invitation(),
        Refusal::DisposableEmail => p.sign_in_error_temporary_email(),
        Refusal::ConsentUnavailable => p.sign_in_terms_needed(),
        Refusal::PasswordTooShort => p.sign_in_error_password_short(),
        Refusal::PasswordTooCommon => p.sign_in_error_password_common(),
        Refusal::PasskeyUnknown => p.sign_in_error_passkey_unknown(),
        Refusal::PasskeyRefused => p.sign_in_error_passkey_refused(),
        Refusal::PasskeyUnconfirmed => p.sign_in_error_passkey_unconfirmed(),
        Refusal::RateLimited => p.sign_in_error_limited(),
        Refusal::Failed => p.sign_in_error_failed(),
    };
    (refused.status(), message.to_owned())
}

/// A cookie, Secure only when browsers reach the pilot over https.
pub(crate) fn secure(config: &Config, cookie: SetCookie) -> SetCookie {
    if config.proto == "https" { cookie } else { cookie.insecure() }
}

/// The browser signed in: the session's cookie and back to `return_to`, or the selection's cookie
/// and the choice of account, which then goes there. A first proof of an email or phone goes by the
/// page that asks for the password again (`check_details`).
pub(crate) fn complete(req: &Req, config: &Config, return_to: &str, result: Authenticated) -> HtmlResult {
    // A token the API wrote that a cookie cannot carry is the API's mistake: 502, not a panic.
    let checked = result.first_proof().then(|| url::CheckDetails { back: Back { return_to: Some(return_to.to_owned()) } }.href());
    let return_to = checked.as_deref().unwrap_or(return_to);
    let keep = result.cookie().ok_or_else(|| corten::Error::status(StatusCode::BAD_GATEWAY))?;
    let res = match &result {
        Authenticated::SessionStarted { .. } => {
            let to = destination(req, return_to).or_else(|| views::marketplace(DEFAULT_SUCCESS));
            let to = to.ok_or_else(|| corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR))?;
            req.redirect(&to)?
        }
        Authenticated::AccountSelectionRequired { .. } => {
            req.redirect(&url::AccountSelect { back: Back { return_to: Some(return_to.to_owned()) } })?
        }
    };
    Ok(res
        .with_cookie(secure(config, SetCookie::remove(registration_consent::COOKIE)))
        .with_cookie(secure(config, SetCookie::remove(SELECTION_COOKIE)))
        .with_cookie(secure(config, keep)))
}

/// A new attempt without an agreement must not carry an earlier person's answer.
pub(crate) fn forget_agreement(result: HtmlResult, config: &Config, headers: &HeaderMap) -> HtmlResult {
    let res = result?;
    Ok(match cookie::get(headers, registration_consent::COOKIE) {
        Some(_) => res.with_cookie(secure(config, SetCookie::remove(registration_consent::COOKIE))),
        None => res,
    })
}

/// A guest who saved its checkout to an account signed in: the same, with the guest checkout's
/// cookie cleared, since Auth ended the guest's access.
pub(crate) fn complete_claim(req: &Req, config: &Config, return_to: &str, result: Authenticated) -> HtmlResult {
    let res = complete(req, config, return_to, result)?;
    Ok(res.with_cookie(secure(config, SetCookie::remove(GUEST_CHECKOUT_COOKIE))))
}

fn render(req: &Req, status: StatusCode, screen: &SignInScreen) -> HtmlResult {
    let p: Pilot = req.t();
    let verifying = screen.verifying.as_ref();
    let page = html! {
        <Layout
            req={req}
            viewer={verifying.map(|v| &v.viewer)}
            title={if verifying.is_some() { p.auth_verify_email_title() } else { p.auth_sign_in_title() }}
            head={html! { <meta name="robots" content="noindex"> }}
        >
            if let Some(verifying) = verifying {
                <views::VerifyEmailPage p={p} screen={screen} verifying={verifying} />
            } else {
                <views::SignInPage p={p} screen={screen} />
            }
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// A social sign-in's start or the provider's return, relayed to Auth (`platform::auth::social`).
pub(crate) async fn social(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    Params(route): Params<url::SocialSignIn<'_>>,
) -> corten::Result<Relay> {
    let caller = config.platform.caller(&headers, config.proto, None);
    let place = |path: &str| destination(&req, path).map(|to| to.to_string());
    platform::auth::social(&caller, &headers, route.provider.as_str(), route.step.as_str(), uri.query(), place).await
}

/// The page, at the step its address is on.
pub(crate) async fn page(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    session: Option<corten::prelude::Caller<Session>>,
    Params(route): Params<crate::app::url::sign_in::SignIn>,
) -> HtmlResult {
    let ask = route.ask;
    let caller = config.platform.caller(&headers, config.proto, None);
    let verifying = verifying(&caller, session, &ask).await;
    let screen = SignInScreen { verifying, ..SignInScreen::new(req.t(), ask) };
    render(&req, StatusCode::OK, &screen)
}

/// A passkey's challenge for the passkey step.
pub(crate) async fn challenge(
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Form(form): Form<ChallengeForm>,
) -> JsonResult<PasskeyChallenge> {
    let caller = config.platform.caller(&headers, config.proto, None);
    platform::auth::passkey_challenge(&caller, client, &form).await
}

/// The page's forms (marketplace's sign-in action).
pub(crate) async fn write(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    session: Option<corten::prelude::Caller<Session>>,
    Params(route): Params<crate::app::url::sign_in::SignIn>,
    Form(form): Form<SignInForm>,
) -> HtmlResult {
    let ask = route.ask;
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let return_to = safe_return_to(ask.return_to.as_deref(), DEFAULT_SUCCESS);
    let intent = form.intent.as_str();
    // The link sent from the page that verifies an email answers on that page.
    let verifying = match intent {
        "magic-link-request" => verifying(&caller, session, &ask).await.filter(|v| v.email == form.email.trim()),
        _ => None,
    };
    let mut screen = SignInScreen { verifying, ..SignInScreen::new(p, ask) };
    // The page shows the method the form was for (`withSignInAttempt`), on the identifier it sent.
    let (identifier, method) = match intent {
        "phone-code-request" | "phone-code-consume" => (form.phone.trim(), Method::PhoneCode),
        "magic-link-request" => (form.email.trim(), Method::MagicLink),
        "passkey-sign-in" => (form.email.trim(), Method::Passkey),
        _ => (form.email.trim(), Method::Password),
    };
    if !identifier.is_empty() {
        screen.identifier = Some((identifier.to_owned(), Kind::of(identifier)));
        screen.method = Some(method);
    }
    let agreement = Answer::of(&form.terms, &form.agree);
    if intent == "phone-code-consume" && agreement == Answer::Missing {
        screen.notice = Some(Notice::PhoneCodeSent { token_id: form.token_id.clone() });
        screen.error = Some(p.sign_in_terms_needed().to_owned());
        screen.terms = Terms::read(&caller, req.t(), None).await;
        return render(&req, StatusCode::UNPROCESSABLE_ENTITY, &screen);
    }
    let failed = |mut screen: SignInScreen, error: ApiError| {
        let (status, message) = refusal(p, intent, &error);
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
                    forget_agreement(render(&req, StatusCode::OK, &screen), &config, &headers)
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
                    forget_agreement(render(&req, StatusCode::OK, &screen), &config, &headers)
                }
                Err(error) => failed(screen, error),
            };
        }
        "phone-code-consume" => {
            let body = agreement.with(json!({ "tokenId": form.token_id, "phone": form.phone, "code": form.code }));
            let started = call::<Authenticated>(&caller, client, "/api/auth/phone-code/consume", body).await;
            if let Err(error) = &started {
                // The code's form stays, for another try at the same code request, with the terms when
                // the phone is a new person's.
                screen.notice = Some(Notice::PhoneCodeSent { token_id: form.token_id.clone() });
                let refused = registration_consent::refused(error);
                if refused || agreement != Answer::Absent {
                    screen.terms = Terms::read(&caller, req.t(), agreement.given().filter(|_| !refused)).await;
                }
            }
            started
        }
        // No credential: the step's script did not run, or the browser has no passkeys.
        "passkey-sign-in" if form.credential().is_missing() => {
            screen.error = Some(p.sign_in_passkey_missing().to_owned());
            return render(&req, StatusCode::UNPROCESSABLE_ENTITY, &screen);
        }
        "passkey-sign-in" => platform::auth::passkey(&caller, client, &form.credential()).await,
        // Marketplace's default intent is a password.
        _ => platform::auth::password(&caller, client, &form.email, &form.password).await,
    };
    match started {
        Ok(result) => complete(&req, &config, &return_to, result),
        Err(error) => failed(screen, error),
    }
}

/// Which page a social sign-in was started from.
#[derive(Clone, Copy)]
pub(crate) enum Journey {
    SignIn,
    Registration,
}

/// A social sign-in's start: Auth's, through the pilot's relay where nothing else serves `/api`, so
/// the provider comes back to this origin.
pub(crate) fn social_start(provider: &str, journey: Journey, return_to: &str) -> String {
    let journey = match journey {
        Journey::SignIn => "sign-in",
        Journey::Registration => "registration",
    };
    format!("{}?journey={journey}&returnTo={}", url::SocialSignIn { provider, step: "start" }.href(), segment(return_to))
}

/// The form of a magic link that makes a new account: the terms shown, and the answer.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct MagicForm {
    pub terms: String,
    pub agree: String,
}

/// The magic link's landing (`createMagicLinkLandingLoader`): the link's token signs the browser
/// in, or the page says why it could not. One that makes a new account brings the answer the
/// registration page kept; without one the page asks here, and the link still works.
pub(crate) async fn magic(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::sign_in::MagicLink>,
) -> HtmlResult {
    open_link(req, config, headers, client, route.link, None).await
}

/// The same link, with the terms agreed to on its page.
pub(crate) async fn agree(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::sign_in::MagicLink>,
    Form(form): Form<MagicForm>,
) -> HtmlResult {
    open_link(req, config, headers, client, route.link, Some(Answer::of(&form.terms, &form.agree))).await
}

async fn open_link(
    req: Req,
    config: Shared,
    headers: HeaderMap,
    client: Option<ClientIp>,
    link: Link,
    submitted: Option<Answer>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let return_to = safe_return_to(link.return_to.as_deref(), DEFAULT_SUCCESS);
    let failed = |status: StatusCode, title: &str, text: &str| {
        let ask = Ask { sign_in_method: Some(Method::MagicLink.key().into()), ..Ask::back_to(&return_to) };
        let again = url::SignIn { ask };
        req.page_with_status(
            status,
            html! {
                <Layout
                    req={&req}
                    viewer={None}
                    title={p.auth_sign_in_title()}
                    head={html! { <meta name="robots" content="noindex"> }}
                >
                    <views::LinkFailed p={p} title={title} text={text} again={&again} />
                </Layout>
            },
        )
    };
    let Some(token) = link.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return failed(StatusCode::BAD_REQUEST, p.sign_in_link_broken(), p.sign_in_link_broken_about());
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let again = submitted.is_some();
    let mut body = json!({ "token": token });
    let agreement = submitted.unwrap_or_else(|| {
        match registration_consent::kept(cookie::get(&headers, registration_consent::COOKIE), "magic-link") {
            Some((id, answer)) => {
                body["registrationConsentTokenId"] = Value::String(id);
                Answer::Given(answer)
            }
            None => Answer::Absent,
        }
    });
    let answer = match agreement {
        Answer::Missing => None,
        _ => {
            let body = agreement.with(body);
            Some(call_written::<Authenticated>(&caller, client, "/api/auth/magic-link/consume", body).await)
        }
    };
    if answer.is_none() || matches!(&answer, Some(Err(error)) if registration_consent::refused(error)) {
        // The link makes a new account, so its terms are asked for here first.
        let Terms::Shown(shown) = Terms::read(&caller, req.t(), None).await else {
            return failed(StatusCode::BAD_GATEWAY, p.sign_in_terms_unavailable(), p.sign_in_link_down_about());
        };
        let page = html! {
            <Layout
                req={&req}
                viewer={None}
                title={p.auth_register_title()}
                head={html! { <meta name="robots" content="noindex"> }}
            >
                <views::LinkTerms p={p} link={&link} shown={&shown} again={again} />
            </Layout>
        };
        return if again { req.page_with_status(StatusCode::UNPROCESSABLE_ENTITY, page) } else { req.page(page) };
    }
    match answer.expect("the link was used") {
        Ok((result, receipt)) => {
            // The link may have made the account or verified its email, which the page it goes back
            // to is about.
            platform::auth::settle(&config.platform, &headers, config.proto, &result, receipt.as_ref()).await;
            complete(&req, &config, &return_to, result)
        }
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => {
            failed(StatusCode::UNAUTHORIZED, p.sign_in_link_used(), p.sign_in_link_used_about())
        }
        Err(ApiError::Status { status, message, .. }) => {
            tracing::warn!("a magic link could not be used: {status} {message}");
            failed(StatusCode::BAD_GATEWAY, p.sign_in_link_down(), p.sign_in_link_down_about())
        }
        Err(error) => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    }
}

/// No choice to make, or one that ended: the sign-in again, back to the same place
/// (`requireAccountSelectionTokenOrRedirect`).
fn sign_in_again(req: &Req, back: &Back) -> HtmlResult {
    let return_to = safe_return_to(back.return_to.as_deref(), DEFAULT_SUCCESS);
    req.redirect(&url::SignIn { ask: Ask::back_to(&return_to) })
}

async fn select_render(
    req: &Req,
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    token: &str,
    back: &Back,
    error: Option<(StatusCode, String)>,
) -> HtmlResult {
    let memberships = match platform::auth::memberships(caller, client, token).await {
        Ok(found) => found,
        // The choice ended: sign in again, back to the same place.
        Err(error) if error.status() == Some(StatusCode::UNAUTHORIZED) => return sign_in_again(req, back),
        Err(error) => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    let p: Pilot = req.t();
    let (status, message) = error.map_or((StatusCode::OK, None), |(status, message)| (status, Some(message)));
    let page = html! {
        <Layout
            req={req}
            viewer={None}
            title={p.auth_account_selection_title()}
            head={html! { <meta name="robots" content="noindex"> }}
        >
            <views::AccountSelectPage p={p} memberships={&memberships} error={message.as_deref()} back={back} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// The accounts the user may act for, each a form (marketplace's account selection loader).
pub(crate) async fn select_page(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<crate::app::url::account_select::AccountSelect>,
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
    Params(route): Params<crate::app::url::account_select::AccountSelect>,
    Form(form): Form<SelectForm>,
) -> HtmlResult {
    let back = route.back;
    let Some(token) = selection_token(&headers) else { return sign_in_again(&req, &back) };
    let caller = config.platform.caller(&headers, config.proto, None);
    let body = json!({ "selectionToken": token, "accountId": form.account_id });
    match call::<Authenticated>(&caller, client, "/api/auth/account-selection/complete", body).await {
        Ok(result) => complete(&req, &config, &safe_return_to(back.return_to.as_deref(), DEFAULT_SUCCESS), result),
        Err(error) => {
            let refused = refusal(req.t(), "account-selection", &error);
            select_render(&req, &caller, client, token, &back, Some(refused)).await
        }
    }
}

pub(crate) async fn appearance(
    req: Req,
    corten::prelude::Caller(session): corten::prelude::Caller<crate::auth::Session>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(form): Form<platform::ui::appearance::AppearanceForm>,
) -> HtmlResult {
    let viewer = session.viewer().ok_or_else(|| corten::Error::status(StatusCode::SERVICE_UNAVAILABLE))?;
    if viewer.guest() {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    platform::ui::appearance::save(&req, &caller, &headers, config.proto, &viewer.actor.user_id, form).await
}

/// Signing out (`signOutActorViaAuthApi`): the guest checkout ended when there is one, the session
/// ended, and the browser's cookies cleared even when the API could not be reached; then search
/// (the host's `signedOutReturnTo`).
pub(crate) async fn sign_out(req: Req, State(config): State<Shared>, headers: HeaderMap, client: Option<ClientIp>) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let cleared = platform::auth::sign_out(&caller, client, &headers).await;
    let mut res = req.redirect(&url::Search::default())?;
    for name in cleared {
        res = res.with_cookie(secure(&config, SetCookie::remove(name)));
    }
    forget_agreement(Ok(res), &config, &headers)
}

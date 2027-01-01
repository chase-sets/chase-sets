//! Creating an account: marketplace's `register` route.
//!
//! The page offers marketplace's four ways, in its order: a passkey (recommended), a phone code, a
//! magic link and a password. Marketplace switches between them with a segmented control; here
//! each is a link to the same page with its `registrationMethod`. A passkey is the browser's
//! WebAuthn, through the shared passkey step (`platform::auth`'s `passkey.js`), which asks the
//! sign-in's challenge route as on sign-in and creates a passkey for the email and name typed.
//!
//! | Form (`intent`) | API | Then |
//! |---|---|---|
//! | `passkey-register` | `POST /api/auth/passkeys/register` | the session, or the page saying the passkey was added (no session started) |
//! | `password` | `POST /api/auth/register` | the session |
//! | `phone-code-request` | `POST /api/auth/phone-code/request` | the page, with the code's form |
//! | `phone-code-consume` | `POST /api/auth/phone-code/consume` | the session |
//! | `magic-link-register` | `POST /api/auth/magic-link/request` | the page, saying the link is sent |
//!
//! Unlike marketplace, "Email link" sends one: marketplace's action reads the intent
//! as a password and creates the account at once, with no password and no email sent
//! ([chase-sets/chase-sets#10245](https://github.com/chase-sets/chase-sets/issues/10245)). The
//! link creates the account when it is used, under a name the API makes from the email, so that
//! form asks for no name.
//!
//! Every form carries the terms the page showed and the person's answer to them (see
//! `registration_consent`). While there is something to agree to, Google and Facebook are buttons of
//! the shown method's form (`provider`), so that the same checkbox answers for them.
//!
//! A new account lands on `returnTo`, or the account's page read after the identity's write
//! (`after_write`, marketplace's scoped continuation). Marketplace adds `authPrompt=add-passkey`
//! there, a prompt its layout draws; the pilot's layout has none.
//!
//! The page's analytics are marketplace's `registration_method` events (`trackRegistrationAnalytics`),
//! sent by its script (`views/register_analytics.js`) to window listeners and `dataLayer`: every
//! method shown when the page opens, one chosen, a form sent, one refused (with marketplace's
//! classification of the refusal, [`classification`]) and the page left unsent. A method is a link
//! here, so choosing one draws the page again; that page counts the choice, not every method shown
//! again. Without the script nothing is counted, and the page works the same.
use corten::{
    ClientIp, Local,
    http::{HeaderMap, StatusCode, Uri},
    prelude::*,
};
use platform::{
    auth::{Credential, PASSKEY_LABEL},
    receipt::Receipt,
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    account_home::Place,
    api::{ApiError, Caller},
    app::{Shared, url},
    registration_consent::{self, Answer, Terms},
    sign_in::{
        Authenticated, DEFAULT_SUCCESS, Journey, call, call_written, complete, context, refusal, safe_return_to, secure,
        forget_agreement, social_error, social_start,
    },
    text::Pilot,
    views::{self, Layout},
};

const AUTH: &str = "auth";
/// Where the providers' sign-in pages are: a phone's Facebook is on another host.
pub const GOOGLE: &str = "https://accounts.google.com";
pub const FACEBOOK: &str = "https://*.facebook.com";

/// The page's address, named as marketplace's (`returnTo`, `socialLoginError`), and the method
/// shown, the pilot's own.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct Join {
    pub return_to: Option<String>,
    pub registration_method: Option<String>,
    pub social_login_error: Option<String>,
}

impl Join {
    /// Creating an account, back to `path`.
    pub fn back_to(path: &str) -> Self {
        Join { return_to: Some(path.to_owned()), ..Join::default() }
    }

    /// The same address with `method` shown.
    pub fn with_method(&self, method: Method) -> Self {
        Join { registration_method: Some(method.key().into()), social_login_error: None, ..self.clone() }
    }
}

/// A way to create an account, in marketplace's order (`REGISTRATION_METHOD_OPTIONS`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    Passkey,
    PhoneCode,
    MagicLink,
    Password,
}

impl Method {
    pub const ALL: [Method; 4] = [Method::Passkey, Method::PhoneCode, Method::MagicLink, Method::Password];

    pub fn key(self) -> &'static str {
        match self {
            Method::Passkey => "passkey",
            Method::PhoneCode => "phone-code",
            Method::MagicLink => "magic-link",
            Method::Password => "password",
        }
    }

    pub fn label(self, p: Pilot) -> &'static str {
        match self {
            Method::Passkey => p.sign_in_method_passkey(),
            Method::PhoneCode => p.sign_in_method_code(),
            Method::MagicLink => p.sign_in_method_link(),
            Method::Password => p.sign_in_method_password(),
        }
    }

    /// The method asked for, else marketplace's first (`DEFAULT_REGISTRATION_METHOD`).
    pub fn shown(asked: Option<&str>) -> Method {
        asked.and_then(|key| Method::ALL.into_iter().find(|m| m.key() == key)).unwrap_or(Method::Passkey)
    }

    /// The method a form was for.
    fn of_intent(intent: &str) -> Method {
        match intent {
            "phone-code-request" | "phone-code-consume" => Method::PhoneCode,
            "magic-link-register" => Method::MagicLink,
            "passkey-register" => Method::Passkey,
            _ => Method::Password,
        }
    }
}

/// The page's forms (marketplace's register action's fields); a passkey's credential is the
/// passkey step's.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct RegisterForm {
    pub intent: String,
    pub display_name: String,
    pub email: String,
    pub password: String,
    pub phone: String,
    pub code: String,
    pub token_id: String,
    pub challenge_id: String,
    pub challenge: String,
    pub external_credential_id: String,
    pub webauthn_response: String,
    /// The terms the page showed, and that the person agreed to them (`registration_consent`).
    pub terms: String,
    pub agree: String,
    /// Google's or Facebook's button, which the form's agreement is for.
    pub provider: String,
}

impl RegisterForm {
    /// The passkey's credential, as the passkey step filled it in.
    pub fn credential(&self) -> Credential<'_> {
        Credential {
            challenge_id: &self.challenge_id,
            challenge: &self.challenge,
            external_credential_id: &self.external_credential_id,
            webauthn_response: &self.webauthn_response,
        }
    }

    /// What the page draws again: never a password, a code or a credential.
    fn typed(&self) -> Self {
        RegisterForm {
            display_name: self.display_name.clone(),
            email: self.email.clone(),
            phone: self.phone.clone(),
            ..Self::default()
        }
    }
}

/// What a request sent, which the page says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Notice {
    MagicLinkSent,
    /// The code's form sends the request's id back with the code.
    PhoneCodeSent {
        token_id: String,
    },
    /// The passkey was added to a user who already had one, so no session started
    /// (`passkey-recovery`): sign in with it.
    PasskeyAdded {
        message: &'static str,
    },
}

/// The page's view model. `typed` is what the last form sent, drawn again (never its password or
/// code). `opened` is the page as an address opens it, not a form's answer, and `failed` the
/// refused form's analytics reason.
pub struct RegisterScreen {
    pub opened: bool,
    pub failed: Option<&'static str>,
    pub join: Join,
    pub method: Method,
    pub return_to: String,
    pub context: Option<(&'static str, &'static str)>,
    pub error: Option<String>,
    pub social_error: Option<&'static str>,
    pub notice: Option<Notice>,
    pub typed: RegisterForm,
    pub terms: Terms,
}

impl RegisterScreen {
    fn new(p: Pilot, join: Join) -> Self {
        let return_to = safe_return_to(join.return_to.as_deref(), DEFAULT_SUCCESS);
        RegisterScreen {
            opened: false,
            failed: None,
            method: Method::shown(join.registration_method.as_deref()),
            context: context(p, &return_to),
            social_error: join.social_login_error.as_deref().map(|code| social_error(p, code)),
            error: None,
            notice: None,
            typed: RegisterForm::default(),
            terms: Terms::None,
            return_to,
            join,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PhoneCodeSent {
    token_id: String,
}

/// A passkey registration's answer: the session it started, if any.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PasskeyRegistered {
    auth_result: Option<Authenticated>,
}

fn render(req: &Req, status: StatusCode, screen: &RegisterScreen) -> HtmlResult {
    let p: Pilot = req.t();
    let page = html! {
        <Layout
            req={req}
            viewer={None}
            title={p.auth_register_title()}
            head={html! { <meta name="robots" content="noindex"> }}
        >
            <views::RegisterPage p={p} screen={screen} />
        </Layout>
    };
    if status == StatusCode::OK { req.page(page) } else { req.page_with_status(status, page) }
}

/// Where a new account goes: `returnTo`, and the account's page read after the write when that is
/// where it goes.
pub fn landing(return_to: &str, receipt: Option<&Receipt>) -> String {
    match (Local::parse(return_to), receipt) {
        (Some(local), Some(receipt)) if local.path() == DEFAULT_SUCCESS => {
            url::AccountHome { place: Place { after_write: Some(receipt.param()), ..Place::default() } }.href()
        }
        _ => return_to.to_owned(),
    }
}

/// The page, with the method its address asks for and the terms as they are now.
pub(crate) async fn page(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Register>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let terms = Terms::read(&caller, req.t(), None).await;
    let screen = RegisterScreen { opened: true, terms, ..RegisterScreen::new(req.t(), route.join) };
    render(&req, StatusCode::OK, &screen)
}

/// The page as a form's answer: the terms as they are now, agreed to already when `answered` was to
/// the same ones.
async fn answer(
    req: &Req,
    caller: &Caller<'_>,
    status: StatusCode,
    mut screen: RegisterScreen,
    answered: Option<&Value>,
) -> HtmlResult {
    screen.terms = Terms::read(caller, req.t(), answered).await;
    render(req, status, &screen)
}

/// How a refused form is classified, the reason the page's analytics give: `FIELD` for a phone the
/// API refused, `FORM` for a refusal the page names, and `INDETERMINATE` for anything else. The
/// API client here keeps no rejection details, so every `validation_failed` of a phone code's form
/// counts as a missing phone.
fn classification(intent: &str, error: &ApiError) -> &'static str {
    // No answer: the page says sign-in is unavailable, a form failure.
    let Some(status) = error.status() else { return "FORM" };
    let code = error.code();
    let consent = registration_consent::refused(error);
    match status.as_u16() {
        400 if code == Some("validation_failed") && intent.starts_with("phone-code-") => "FIELD",
        400 if matches!(code, Some("password_too_short" | "password_too_common")) => "FORM",
        400 if consent && matches!(intent, "password" | "phone-code-consume" | "passkey-register") => "FORM",
        401 if code.is_none_or(|c| matches!(c, "authentication_required" | "passkey_challenge_expired")) => "FORM",
        403 if matches!(code, Some("registration_admission_required" | "disposable_email_domain")) => "FORM",
        409 if code.is_none_or(|c| c == "conflict") => "FORM",
        429 if code.is_none_or(|c| c == "rate_limited") => "FORM",
        _ => "INDETERMINATE",
    }
}

/// The page's forms (marketplace's register action).
pub(crate) async fn write(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Params(route): Params<url::Register>,
    Form(form): Form<RegisterForm>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let mut screen = RegisterScreen::new(p, route.join);
    let intent = form.intent.clone();
    screen.method = Method::of_intent(&intent);
    screen.typed = form.typed();
    let agreement = Answer::of(&form.terms, &form.agree);
    if agreement == Answer::Missing {
        screen.error = Some(p.sign_in_terms_needed().to_owned());
        screen.failed = Some("FORM");
        if intent == "phone-code-consume" {
            screen.notice = Some(Notice::PhoneCodeSent { token_id: form.token_id.clone() });
        }
        return answer(&req, &caller, StatusCode::UNPROCESSABLE_ENTITY, screen, None).await;
    }
    if let Some(provider) = ["google", "facebook"].into_iter().find(|provider| *provider == form.provider) {
        let start = social_start(provider, Journey::Registration, &screen.return_to);
        let Some(given) = agreement.given() else {
            let to: Uri = start.parse().map_err(|_| corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR))?;
            return forget_agreement(req.redirect(&to), &config, &headers);
        };
        // Ask Auth for the redirect, never the provider. Its state binds this answer to this one trip.
        let mut sent = caller.request_unfollowed(crate::api::Method::GET, &start, AUTH);
        if let Some(host) = headers.get("host").and_then(|h| h.to_str().ok()) {
            sent = sent.header("host", host);
        }
        let bad = || corten::Error::status(StatusCode::BAD_GATEWAY);
        let reply = sent.send().await.map_err(|_| bad())?;
        let location = reply.headers().get("location").and_then(|h| h.to_str().ok()).ok_or_else(bad)?;
        let url = reqwest::Url::parse(location).map_err(|_| bad())?;
        if reply.status() != StatusCode::FOUND || url.scheme() != "https" {
            return Err(bad());
        }
        let (_, state) = url.query_pairs().find(|(key, _)| key == "state").ok_or_else(bad)?;
        let cookie = registration_consent::keep(provider, &state, given).ok_or_else(bad)?;
        let to: Uri = location.parse().map_err(|_| bad())?;
        return Ok(req.redirect(&to)?.with_cookie(secure(&config, cookie)));
    }
    let failed = |mut screen: RegisterScreen, error| {
        // A magic link's refusals are the sign-in's request's.
        let asked = if intent == "magic-link-register" { "magic-link-request" } else { intent.as_str() };
        let (status, message) = refusal(p, asked, &error);
        // Whatever was wrong, never that the account exists: the way to sign in is offered for all of it.
        let unsaid = message == p.sign_in_error_failed();
        screen.error = Some(if unsaid { p.sign_in_register_error_failed().to_owned() } else { message });
        screen.failed = Some(classification(asked, &error));
        // Refused over the terms: the page asks again, whatever was agreed to.
        let answered = agreement.given().filter(|_| !registration_consent::refused(&error));
        (status, screen, answered)
    };
    let started: Result<(Authenticated, Option<Receipt>), _> = match intent.as_str() {
        "magic-link-register" => {
            let body = json!({ "email": form.email, "landingPath": url::MagicLink::PATH, "returnTo": screen.return_to });
            return match call::<Value>(&caller, client, "/api/auth/magic-link/request", body).await {
                Ok(sent) => {
                    screen.notice = Some(Notice::MagicLinkSent);
                    let res = answer(&req, &caller, StatusCode::OK, screen, agreement.given()).await?;
                    let id = sent["tokenId"].as_str().unwrap_or_default();
                    match agreement.given().and_then(|given| registration_consent::keep("magic-link", id, given)) {
                        Some(cookie) => Ok(res.with_cookie(secure(&config, cookie))),
                        None => forget_agreement(Ok(res), &config, &headers),
                    }
                }
                Err(error) => {
                    let (status, screen, answered) = failed(screen, error);
                    answer(&req, &caller, status, screen, answered).await
                }
            };
        }
        "phone-code-request" => {
            return match call::<PhoneCodeSent>(&caller, client, "/api/auth/phone-code/request", json!({ "phone": form.phone }))
                .await
            {
                Ok(sent) => {
                    screen.notice = Some(Notice::PhoneCodeSent { token_id: sent.token_id });
                    let page = answer(&req, &caller, StatusCode::OK, screen, agreement.given()).await;
                    forget_agreement(page, &config, &headers)
                }
                Err(error) => {
                    let (status, screen, answered) = failed(screen, error);
                    answer(&req, &caller, status, screen, answered).await
                }
            };
        }
        "phone-code-consume" => {
            let body = json!({
                "tokenId": form.token_id, "displayName": form.display_name, "phone": form.phone, "code": form.code,
            });
            let started = call_written(&caller, client, "/api/auth/phone-code/consume", agreement.with(body)).await;
            if started.is_err() {
                // The code's form stays, for another try at the same code request.
                screen.notice = Some(Notice::PhoneCodeSent { token_id: form.token_id.clone() });
            }
            started
        }
        // No credential: the step's script did not run, or the browser has no passkeys.
        "passkey-register" if form.credential().is_missing() => {
            screen.error = Some(p.sign_in_register_passkey_missing().to_owned());
            screen.failed = Some("browser-passkey-failed");
            return answer(&req, &caller, StatusCode::UNPROCESSABLE_ENTITY, screen, agreement.given()).await;
        }
        "passkey-register" => {
            let mut body = form.credential().json();
            body.insert("displayName".into(), form.display_name.clone().into());
            body.insert("email".into(), form.email.clone().into());
            body.insert("label".into(), PASSKEY_LABEL.into());
            let body = agreement.with(Value::Object(body));
            match call_written::<PasskeyRegistered>(&caller, client, "/api/auth/passkeys/register", body).await {
                Ok((PasskeyRegistered { auth_result: Some(result) }, receipt)) => Ok((result, receipt)),
                Ok((PasskeyRegistered { auth_result: None }, _)) => {
                    screen.notice = Some(Notice::PasskeyAdded { message: p.auth_passkey_added_sign_in() });
                    return answer(&req, &caller, StatusCode::OK, screen, agreement.given()).await;
                }
                Err(error) => Err(error),
            }
        }
        // Marketplace's default intent is a password.
        _ => {
            let body = json!({ "displayName": form.display_name, "email": form.email, "password": form.password });
            let submission = match agreement.given() {
                Some(given) => Ok(given.clone()),
                // A page from before the terms were drawn sends none, and this route wants the
                // server's answer sent back: nobody agreed, so it says so.
                None => caller
                    .read::<Value>("/api/auth/registration-consent", AUTH)
                    .await
                    .map(|resolution| json!({ "resolution": resolution, "affirmed": false })),
            };
            match submission {
                Ok(submission) => call_written(&caller, client, "/api/auth/register", Answer::Given(submission).with(body)).await,
                Err(error) => Err(error),
            }
        }
    };
    match started {
        Ok((result, receipt)) => {
            platform::auth::settle(&config.platform, &headers, config.proto, &result, receipt.as_ref()).await;
            complete(&req, &config, &landing(&screen.return_to, receipt.as_ref()), result)
        }
        Err(error) => {
            let (status, screen, answered) = failed(screen, error);
            answer(&req, &caller, status, screen, answered).await
        }
    }
}

/// The page, back to `back`: a page that goes on with what the guest started (a draft listing, the
/// Sell List, a Watch alert, a product for a list).
pub fn href(back: &str) -> String {
    url::Register { join: Join::back_to(back) }.href()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_method_is_the_one_asked_for_else_a_passkey() {
        assert_eq!(Method::shown(Some("password")), Method::Password);
        assert_eq!(Method::shown(Some("phone-code")), Method::PhoneCode);
        assert_eq!(Method::shown(Some("anything")), Method::Passkey);
        assert_eq!(Method::shown(None), Method::Passkey);
        assert_eq!(Method::of_intent("magic-link-register"), Method::MagicLink);
        assert_eq!(Method::of_intent("phone-code-consume"), Method::PhoneCode);
        assert_eq!(Method::of_intent("passkey-register"), Method::Passkey);
        assert_eq!(Method::of_intent(""), Method::Password);
    }

    #[test]
    fn a_refusal_is_classified_as_marketplace_classifies_it() {
        let refused = |status: u16, code: Option<&str>| ApiError::Status {
            status: StatusCode::from_u16(status).unwrap(),
            code: code.map(str::to_owned),
            message: String::new(),
        };
        assert_eq!(classification("phone-code-request", &refused(400, Some("validation_failed"))), "FIELD");
        assert_eq!(classification("password", &refused(400, Some("validation_failed"))), "INDETERMINATE");
        assert_eq!(classification("password", &refused(400, Some("registration_consent_expired"))), "FORM");
        assert_eq!(classification("magic-link-request", &refused(400, Some("registration_consent_expired"))), "INDETERMINATE");
        assert_eq!(classification("password", &refused(400, Some("password_too_short"))), "FORM");
        assert_eq!(classification("password", &refused(400, Some("password_too_common"))), "FORM");
        assert_eq!(classification("password", &refused(401, None)), "FORM");
        assert_eq!(classification("password", &refused(401, Some("forbidden"))), "INDETERMINATE");
        assert_eq!(classification("magic-link-request", &refused(403, Some("disposable_email_domain"))), "FORM");
        assert_eq!(classification("password", &refused(403, None)), "INDETERMINATE");
        assert_eq!(classification("password", &refused(409, None)), "FORM");
        assert_eq!(classification("password", &refused(429, Some("rate_limited"))), "FORM");
        assert_eq!(classification("password", &refused(500, None)), "INDETERMINATE");
    }

    #[test]
    fn a_new_account_reads_its_page_after_the_write_and_elsewhere_goes_where_it_was_going() {
        let receipt = Receipt::of_event("identity", "7", "evt_1").unwrap();
        let home = landing("/account", Some(&receipt));
        assert!(home.starts_with("/account?after_write="), "{home}");
        assert_eq!(landing("/account", None), "/account");
        assert_eq!(landing("/items/charizard?x=1", Some(&receipt)), "/items/charizard?x=1");
    }
}

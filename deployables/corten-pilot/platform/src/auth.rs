//! Signing in through Auth's API: the ways to sign in, the API's answers, the calls (each
//! forwarding the browser's address), what a refusal means, and the cookies a sign-in or a sign-out
//! leaves. Each app draws its own pages and says the refusals in its own words.
//!
//! Every call forwards the browser's address (`X-Forwarded-For`): the API limits failed sign-ins by
//! that address, and without it every browser would share the web host's
//! ([chase-sets/chase-sets#10686](https://github.com/chase-sets/chase-sets/issues/10686)).
//!
//! A passkey is the browser's WebAuthn (`passkey.js`, Auth's passkey-browser.ts): the form's press
//! asks the app's challenge route ([`passkey_challenge`]) for a challenge, the browser signs it or
//! creates a credential for it, and the form is sent again with the [`Credential`], which the
//! app's action hands to Auth. Auth checks the credential against the origin the call forwards
//! (`X-Forwarded-Host` and `X-Forwarded-Proto`), the page's, as it checks the React hosts'.
use std::time::{Duration, SystemTime};

use corten::{
    ClientIp, Fields, Json, JsonResult, Local, Relay, ToJson,
    http::{Body, HeaderMap, HeaderValue, StatusCode, header},
    i18n::parse_timestamp,
    security::cookie::{self, SetCookie},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::{
    api::{ApiError, Caller, Identity, Method as Http, Platform},
    receipt::Receipt,
    session::SESSION_COOKIE,
};

/// The account selection a sign-in that may act for more than one account waits on.
pub const SELECTION_COOKIE: &str = "chase_sets_account_selection";
/// A guest checkout's session, which signing out ends.
pub const GUEST_CHECKOUT_COOKIE: &str = "chase_sets_guest_checkout";
/// The hosts retry a password sign-in the API never received, after these waits.
const RETRIES: [Duration; 2] = [Duration::from_millis(100), Duration::from_millis(250)];
const AUTH: &str = "auth";
/// How long a sign-in waits at most for Auth to catch up with its own writes ([`settle`]).
const SETTLE: Duration = Duration::from_secs(5);

/// A way to sign in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    Password,
    PhoneCode,
    MagicLink,
    Passkey,
}

impl Method {
    pub const ALL: [Method; 4] = [Method::Password, Method::PhoneCode, Method::MagicLink, Method::Passkey];

    pub fn key(self) -> &'static str {
        match self {
            Method::Password => "password",
            Method::PhoneCode => "phone-code",
            Method::MagicLink => "magic-link",
            Method::Passkey => "passkey",
        }
    }

    fn parse(key: &str) -> Option<Method> {
        Method::ALL.into_iter().find(|m| m.key() == key)
    }

    /// The method a sign-in form was for (`withSignInAttempt`).
    pub fn of_intent(intent: &str) -> Method {
        match intent {
            "phone-code-request" | "phone-code-consume" => Method::PhoneCode,
            "magic-link-request" | "magic-link-consume" => Method::MagicLink,
            "passkey-sign-in" => Method::Passkey,
            _ => Method::Password,
        }
    }
}

/// What the identifier is: the hosts read anything with an `@` as an email.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Email,
    Phone,
}

impl Kind {
    pub fn of(identifier: &str) -> Kind {
        if identifier.contains('@') { Kind::Email } else { Kind::Phone }
    }

    /// The methods the identifier offers, in the sign-in page's order (`EMAIL_METHOD_PRIORITY`).
    pub fn methods(self) -> &'static [Method] {
        match self {
            Kind::Email => &[Method::Passkey, Method::MagicLink, Method::Password],
            Kind::Phone => &[Method::PhoneCode],
        }
    }

    /// The method shown: the one asked for when the identifier offers it, else its first.
    pub fn shown(self, asked: Option<&str>) -> Method {
        let methods = self.methods();
        asked.and_then(Method::parse).filter(|m| methods.contains(m)).unwrap_or(methods[0])
    }
}

/// Where a sign-in goes back to: a path on this site (`Local`), else `fallback`. `/\host`, which a
/// browser reads as `//host`, another site, is refused, as Auth refuses it since
/// [chase-sets/chase-sets#10687](https://github.com/chase-sets/chase-sets/issues/10687); so are a
/// control character and a `.` or `..` segment.
pub fn safe_return_to(value: Option<&str>, fallback: &str) -> String {
    value.and_then(Local::parse).map_or_else(|| fallback.to_owned(), |path| path.to_string())
}

/// A sign-in the API answered: a session, or a choice of account first (`InteractiveAuthResult`).
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Authenticated {
    #[serde(rename_all = "camelCase")]
    SessionStarted {
        session_token: String,
        session: SessionRow,
        #[serde(default)]
        first_proof: bool,
    },
    #[serde(rename_all = "camelCase")]
    AccountSelectionRequired {
        selection_token: String,
        selection_expires_at: String,
        #[serde(default)]
        first_proof: bool,
    },
}

#[derive(Debug, Deserialize)]
pub struct SessionRow {
    pub expires_at: String,
}

impl Authenticated {
    /// The sign-in proved the first email or phone of somebody set up earlier: Auth ended what was set
    /// up before it, and the page it lands on asks for the password again and shows those details.
    pub fn first_proof(&self) -> bool {
        match self {
            Authenticated::SessionStarted { first_proof, .. } | Authenticated::AccountSelectionRequired { first_proof, .. } => {
                *first_proof
            }
        }
    }

    /// The cookie the browser keeps: the session's, or the selection's until the account is
    /// chosen, each for as long as the API says it lasts. `None` for a token a cookie cannot carry,
    /// which is the API's mistake.
    pub fn cookie(&self) -> Option<SetCookie> {
        let (name, token, expires_at) = match self {
            Authenticated::SessionStarted { session_token, session, .. } => (SESSION_COOKIE, session_token, &session.expires_at),
            Authenticated::AccountSelectionRequired { selection_token, selection_expires_at, .. } => {
                (SELECTION_COOKIE, selection_token, selection_expires_at)
            }
        };
        SetCookie::try_new(name, token).ok().map(|c| c.max_age(seconds_until(expires_at)))
    }
}

/// Waits until Auth reads the session a sign-in started together with what the sign-in wrote
/// (`receipt`): a new account's membership, or the email an emailed link verified. Sent on before
/// that, the browser can land on a page drawn for someone signed out, or on one that asks for the
/// email to be verified again. The API does the waiting, for [`SETTLE`] at most, and the sign-in
/// goes on either way.
pub async fn settle(
    platform: &Platform,
    headers: &HeaderMap,
    proto: &'static str,
    signed_in: &Authenticated,
    receipt: Option<&Receipt>,
) {
    let (Authenticated::SessionStarted { session_token, .. }, Some(receipt)) = (signed_in, receipt) else { return };
    let Ok(cookie) = HeaderValue::from_str(&format!("{SESSION_COOKIE}={session_token}")) else { return };
    let mut own = HeaderMap::new();
    own.insert(header::COOKIE, cookie);
    if let Some(host) = headers.get(header::HOST) {
        own.insert(header::HOST, host.clone());
    }
    let caller = platform.caller(&own, proto, Some(receipt));
    if !matches!(tokio::time::timeout(SETTLE, caller.identify()).await, Ok(Identity::Actor(_))) {
        tracing::warn!("a new session could not be read after the sign-in's writes");
    }
}

/// A code request's answer: its id, which the code's form sends back.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneCodeSent {
    pub token_id: String,
}

/// An account the user may act for.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Membership {
    pub account_id: String,
    pub account_name: String,
    pub role_label: String,
}

#[derive(Debug, Deserialize)]
struct Memberships {
    #[serde(default)]
    memberships: Vec<Membership>,
}

/// An auth call: the browser's cookies and host, as every call sends them, and its address.
pub async fn call<T: DeserializeOwned>(
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    path: &str,
    body: Value,
) -> Result<T, ApiError> {
    call_written(caller, client, path, body).await.map(|(answer, _)| answer)
}

/// An auth call that writes, and the receipt the next read waits for (a new identity's).
pub async fn call_written<T: DeserializeOwned>(
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    path: &str,
    body: Value,
) -> Result<(T, Option<Receipt>), ApiError> {
    sent(caller, caller.request(Http::POST, path, AUTH), client, body).await
}

/// An auth call only a host may make (the guest checkout's claim): the same call with the
/// platform's internal capability.
pub async fn call_internal<T: DeserializeOwned>(
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    path: &str,
    body: Value,
) -> Result<(T, Option<Receipt>), ApiError> {
    sent(caller, caller.request_internal(Http::POST, path, AUTH), client, body).await
}

/// An auth read only a host may make (a guest checkout's own contact): the read with the platform's
/// internal capability and the browser's address, which Auth's per-address limiter counts.
pub async fn read_internal<T: DeserializeOwned>(
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    path: &str,
) -> Result<T, ApiError> {
    let mut req = caller.request_internal(Http::GET, path, AUTH);
    if let Some(ClientIp(ip)) = client {
        req = req.header("x-forwarded-for", ip.to_string());
    }
    // A read names no receipt; `write` is only how the answer is checked and decoded.
    caller.write::<T>(req).await.map(|(answer, _)| answer)
}

async fn sent<T: DeserializeOwned>(
    caller: &Caller<'_>,
    req: crate::api::RequestBuilder,
    client: Option<ClientIp>,
    body: Value,
) -> Result<(T, Option<Receipt>), ApiError> {
    let mut req = req.json(&body);
    if let Some(ClientIp(ip)) = client {
        req = req.header("x-forwarded-for", ip.to_string());
    }
    caller.write::<T>(req).await
}

/// A password sign-in, sent again after a short wait when the API never received it
/// (`retryTransientPasswordSignIn`).
pub async fn password(
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    email: &str,
    password: &str,
) -> Result<Authenticated, ApiError> {
    let body = json!({ "email": email, "password": password });
    let mut waits = RETRIES.iter();
    loop {
        match call::<Authenticated>(caller, client, "/api/auth/password-sign-in", body.clone()).await {
            Err(ApiError::Transport(error)) if error.is_connect() => match waits.next() {
                Some(wait) => tokio::time::sleep(*wait).await,
                None => break Err(ApiError::Transport(error)),
            },
            answer => break answer,
        }
    }
}

/// The accounts a selection's token may choose from; a 401 when the choice ended.
pub async fn memberships(caller: &Caller<'_>, client: Option<ClientIp>, token: &str) -> Result<Vec<Membership>, ApiError> {
    let found: Memberships =
        call(caller, client, "/api/auth/account-selection/resolve", json!({ "selectionToken": token })).await?;
    Ok(found.memberships)
}

/// The selection's token: none without the cookie.
pub fn selection_token(headers: &HeaderMap) -> Option<&str> {
    cookie::get(headers, SELECTION_COOKIE).filter(|token| !token.is_empty())
}

// The passkey step's script: `passkey::sign_in`, `passkey::register` and `passkey::accept` on a
// form's `on:submit`, each listed with `passkey::COMPONENT` where its form is drawn.
corten::script::script!(pub mod passkey = "passkey.js");

/// The label Auth stores with a new passkey, as the React hosts send it.
pub const PASSKEY_LABEL: &str = "Passkey";

/// What a passkey's challenge is for (`requestChallenge`'s `purpose`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasskeyPurpose {
    SignIn,
    Register,
}

impl PasskeyPurpose {
    pub fn key(self) -> &'static str {
        match self {
            PasskeyPurpose::SignIn => "passkey-sign-in",
            PasskeyPurpose::Register => "passkey-register",
        }
    }

    pub fn parse(key: &str) -> Option<Self> {
        [PasskeyPurpose::SignIn, PasskeyPurpose::Register].into_iter().find(|p| p.key() == key)
    }
}

/// The challenge route's form: what the challenge is for, and the email it is for.
#[derive(Clone, Debug, Default, Fields)]
#[serde(rename_all = "camelCase", default)]
pub struct ChallengeForm {
    pub purpose: String,
    pub email: String,
}

/// A challenge the browser signs, and its id, which the form sends back with the credential
/// (`PasskeyChallengeResponse`).
#[derive(Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyChallenge {
    pub challenge_id: String,
    pub challenge: String,
}

/// A challenge the route could not give: the script shows the form's warning either way.
#[derive(Serialize, ToJson)]
pub struct ChallengeRefused {
    pub error: &'static str,
}

/// A challenge for the passkey step's script (`POST /api/auth/passkeys/challenge`), kept by no
/// cache. A purpose the step does not ask for is a 400, and Auth's refusal keeps its 4xx; no answer
/// from Auth is a 502.
pub async fn passkey_challenge(
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    form: &ChallengeForm,
) -> JsonResult<PasskeyChallenge> {
    let refused = |status: StatusCode, error: &'static str| Json(ChallengeRefused { error }).with_status(status).into();
    let Some(purpose) = PasskeyPurpose::parse(&form.purpose) else {
        return Err(refused(StatusCode::BAD_REQUEST, "unknown_purpose"));
    };
    let body = json!({ "purpose": purpose.key(), "email": form.email.trim() });
    match call::<PasskeyChallenge>(caller, client, "/api/auth/passkeys/challenge", body).await {
        Ok(issued) => Ok(Json(issued)),
        Err(error) => {
            tracing::warn!("a passkey challenge could not be issued: {error}");
            let status = error.status().filter(StatusCode::is_client_error).unwrap_or(StatusCode::BAD_GATEWAY);
            Err(refused(status, "challenge_unavailable"))
        }
    }
}

/// A passkey's credential as the form sends it back (`PasskeyHiddenFields`): the challenge it
/// signed and WebAuthn's answer, which Auth verifies.
#[derive(Clone, Copy, Debug)]
pub struct Credential<'a> {
    pub challenge_id: &'a str,
    pub challenge: &'a str,
    pub external_credential_id: &'a str,
    pub webauthn_response: &'a str,
}

impl Credential<'_> {
    /// The form came without one: no script ran, or the browser has no passkeys.
    pub fn is_missing(&self) -> bool {
        self.challenge_id.trim().is_empty() || self.webauthn_response.trim().is_empty()
    }

    /// The credential's id when Auth answered a sign-in with it that it has no such passkey: the browser
    /// can stop offering it (`passkey::forget`). Never for any other refusal, since the passkey may still
    /// sign somebody in.
    pub fn unknown_to_auth(&self, error: &ApiError) -> Option<String> {
        (error.code() == Some(PASSKEY_UNKNOWN)).then(|| self.external_credential_id.to_owned())
    }

    /// Its fields as Auth's calls name them, `label` included for a new passkey.
    pub fn json(&self) -> serde_json::Map<String, Value> {
        let mut fields = serde_json::Map::new();
        fields.insert("challengeId".into(), self.challenge_id.into());
        fields.insert("challenge".into(), self.challenge.into());
        fields.insert("externalCredentialId".into(), self.external_credential_id.into());
        fields.insert("webauthnResponse".into(), self.webauthn_response.into());
        fields
    }
}

/// Auth's code for a sign-in with a passkey it does not have.
const PASSKEY_UNKNOWN: &str = "passkey_unknown";

/// A passkey sign-in (`POST /api/auth/passkeys/sign-in`).
pub async fn passkey(
    caller: &Caller<'_>,
    client: Option<ClientIp>,
    credential: &Credential<'_>,
) -> Result<Authenticated, ApiError> {
    call(caller, client, "/api/auth/passkeys/sign-in", Value::Object(credential.json())).await
}

/// What a refusal means for the page, which each app says in its words.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// No answer from the API: sign-in is unavailable for now (503).
    Unavailable,
    InvalidEmailOrPassword,
    /// The password is right, but was set before the person proved an email or phone: they confirm it
    /// once, signed in another way.
    PasswordUnconfirmed,
    InvalidPhoneCode,
    InvalidSelection,
    InvitationRequired,
    DisposableEmail,
    ConsentUnavailable,
    /// A new password that is too easy to guess.
    PasswordTooShort,
    PasswordTooCommon,
    /// Auth has no such passkey: it was removed, or never added.
    PasskeyUnknown,
    /// The passkey does not sign in with the email. It says nothing of whether the email has an account.
    PasskeyRefused,
    /// Nothing was wrong with what was typed: the passkey's challenge ran out, or it was not checked.
    PasskeyUnconfirmed,
    /// Too many attempts (429).
    RateLimited,
    /// Any other refusal: the request failed.
    Failed,
}

impl Refusal {
    /// The refusal of a form (`intent`) the API answered with `error`.
    pub fn of(intent: &str, error: &ApiError) -> Refusal {
        let Some(status) = error.status() else {
            tracing::warn!("a sign-in call failed: {error}");
            return Refusal::Unavailable;
        };
        let code = error.code();
        match status.as_u16() {
            401 if code.is_none_or(|c| c == "authentication_required") => match intent {
                "password" => Refusal::InvalidEmailOrPassword,
                "phone-code-consume" => Refusal::InvalidPhoneCode,
                "account-selection" => Refusal::InvalidSelection,
                "passkey-sign-in" | "passkey-register" => Refusal::PasskeyUnconfirmed,
                _ => Refusal::Failed,
            },
            403 if code == Some("password_needs_confirmation") => Refusal::PasswordUnconfirmed,
            401 if code == Some(PASSKEY_UNKNOWN) => Refusal::PasskeyUnknown,
            401 if code == Some("passkey_refused") => Refusal::PasskeyRefused,
            401 if code == Some("passkey_challenge_expired") => Refusal::PasskeyUnconfirmed,
            403 if code == Some("registration_admission_required") => Refusal::InvitationRequired,
            403 if code == Some("disposable_email_domain") => Refusal::DisposableEmail,
            400 if code == Some("password_too_short") => Refusal::PasswordTooShort,
            400 if code == Some("password_too_common") => Refusal::PasswordTooCommon,
            400 if matches!(
                code,
                Some(
                    "registration_consent_not_server_minted"
                        | "registration_consent_expired"
                        | "registration_consent_affirmation_required"
                )
            ) && matches!(intent, "password" | "phone-code-consume" | "passkey-register") =>
            {
                Refusal::ConsentUnavailable
            }
            429 if code.is_none_or(|c| c == "rate_limited") => Refusal::RateLimited,
            _ => {
                tracing::warn!("a sign-in was refused: {error}");
                if intent == "passkey-sign-in" { Refusal::PasskeyUnconfirmed } else { Refusal::Failed }
            }
        }
    }

    /// The page's status.
    pub fn status(self) -> StatusCode {
        match self {
            Refusal::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            Refusal::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            _ => StatusCode::UNPROCESSABLE_ENTITY,
        }
    }
}

/// Signing out (`signOutActorViaAuthApi`): the guest checkout ended when there is one and the
/// session ended, each only logged when the API could not be reached; then the cookies to clear,
/// which the browser loses either way.
pub async fn sign_out(caller: &Caller<'_>, client: Option<ClientIp>, headers: &HeaderMap) -> [&'static str; 3] {
    if cookie::get(headers, GUEST_CHECKOUT_COOKIE).is_some()
        && let Err(error) = call::<Value>(caller, client, "/api/auth/guest-checkout/exit", json!({})).await
    {
        tracing::warn!("a guest checkout could not be ended: {error}");
    }
    if let Err(error) = call::<Value>(caller, client, "/api/auth/sign-out", json!({})).await {
        tracing::warn!("a session could not be ended: {error}");
    }
    [SELECTION_COOKIE, SESSION_COOKIE, GUEST_CHECKOUT_COOKIE]
}

/// The headers of Auth's social sign-in answer the browser gets: where it goes next, the session's
/// or the selection's cookie, and what the answer is.
const SOCIAL_KEPT: [header::HeaderName; 5] =
    [header::LOCATION, header::SET_COOKIE, header::CACHE_CONTROL, header::CONTENT_TYPE, header::REFERRER_POLICY];

/// A social sign-in's step (`GET /api/auth/social/{provider}/start` or `.../callback`, Auth's
/// social-login-routes.ts), relayed to Auth with its query and answered as Auth answers it: the
/// start's redirect to the provider, and the callback's redirect back to the page with the
/// session's or the selection's cookie, or with `socialLoginError`. The ingress sends `/api` to
/// the API before an app sees it; an app serves these only where nothing else does (locally).
///
/// The browser's `Host` goes with it, as the ingress passes it on: the API builds the provider's
/// return address from it where it does not trust `X-Forwarded-Host`, so the provider comes back
/// to the page's origin. A site-relative `Location` goes through `place` (the app's page when it
/// serves the path, the React host's otherwise), as a sign-in's `returnTo` does. A provider is a
/// lowercase word and a step is `start` or `callback`; anything else is not found, so the path
/// Auth gets cannot climb out of `/api/auth/social`.
pub async fn social(
    caller: &Caller<'_>,
    headers: &HeaderMap,
    provider: &str,
    step: &str,
    query: Option<&str>,
    place: impl Fn(&str) -> Option<String>,
) -> corten::Result<Relay> {
    let word = !provider.is_empty() && provider.bytes().all(|b| b.is_ascii_lowercase());
    if !word || !matches!(step, "start" | "callback") {
        return Err(corten::Error::status(StatusCode::NOT_FOUND));
    }
    let path = match query {
        Some(query) => format!("/api/auth/social/{provider}/{step}?{query}"),
        None => format!("/api/auth/social/{provider}/{step}"),
    };
    let mut sent = caller.request_unfollowed(Http::GET, &path, AUTH);
    if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
        sent = sent.header(header::HOST.as_str(), host);
    }
    let gateway = |error: reqwest::Error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY);
    let res = sent.send().await.map_err(gateway)?;
    social_answer(res, place).await
}

/// Relay an already fetched social response using the ordinary redirect and cookie rules.
pub async fn social_answer(res: reqwest::Response, place: impl Fn(&str) -> Option<String>) -> corten::Result<Relay> {
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut kept = HeaderMap::new();
    for name in SOCIAL_KEPT {
        for value in res.headers().get_all(name.as_str()) {
            let value = match value.to_str() {
                Ok(to) if name == header::LOCATION && to.starts_with('/') && !to.starts_with("//") => {
                    place(to).and_then(|to| HeaderValue::from_str(&to).ok())
                }
                _ => HeaderValue::from_bytes(value.as_bytes()).ok(),
            };
            if let Some(value) = value {
                kept.append(name.clone(), value);
            }
        }
    }
    let body = res.bytes().await.map_err(|error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY))?;
    Ok(Relay::new(status, kept, Body::from(body)))
}
/// Seconds until `expires_at`, none past it (`maxAgeSecondsFromExpiry`).
pub fn seconds_until(expires_at: &str) -> i64 {
    let Some(at) = parse_timestamp(expires_at) else { return 0 };
    at.duration_since(SystemTime::now()).map_or(0, |left| left.as_secs_f64().ceil() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_return_address_is_a_path_on_this_site() {
        assert_eq!(safe_return_to(Some("/account/cart?x=1"), "/account"), "/account/cart?x=1");
        assert_eq!(safe_return_to(None, "/account"), "/account");
        assert_eq!(safe_return_to(Some("https://example.com/"), "/account"), "/account");
        assert_eq!(safe_return_to(Some("//example.com/"), "/account"), "/account");
        assert_eq!(safe_return_to(Some("/\\example.com/"), "/account"), "/account", "a browser reads it as //example.com");
        assert_eq!(safe_return_to(Some("/a\nb"), "/account"), "/account");
        // The paths Auth's own routes refuse (`same-site-path.test-support.ts`).
        for path in ["account", "", "/account\\settings", "\t/account", "/account\n", " /account"] {
            assert_eq!(safe_return_to(Some(path), "/account/orders"), "/account/orders", "{path:?}");
        }
        for control in (0..=0x1f).chain([0x7f]).map(char::from) {
            let path = format!("/account{control}/settings");
            assert_eq!(safe_return_to(Some(&path), "/account/orders"), "/account/orders", "{path:?}");
        }
    }

    #[test]
    fn an_email_offers_a_password_and_a_phone_a_code() {
        assert_eq!(Kind::of("collector@chasesets.test"), Kind::Email);
        assert_eq!(Kind::of("+1 555 0100"), Kind::Phone);
        assert_eq!(Kind::Email.shown(Some("password")), Method::Password);
        assert_eq!(Kind::Email.shown(None), Method::Passkey, "the page's first, as it shows with JavaScript");
        assert_eq!(Kind::Phone.shown(Some("password")), Method::PhoneCode, "a phone has no password");
        assert_eq!(Kind::Email.shown(Some("phone-code")), Method::Passkey);
        assert_eq!(Method::of_intent("magic-link-request"), Method::MagicLink);
        assert_eq!(Method::of_intent("anything"), Method::Password);
    }

    #[test]
    fn the_api_answers_a_session_or_a_choice() {
        let started: Authenticated = serde_json::from_value(json!({
            "type": "session-started", "userId": "usr_1", "sessionId": "ses_1", "sessionToken": "tok",
            "session": { "expires_at": "2099-01-01T00:00:00.000Z" }, "memberships": [],
        }))
        .unwrap();
        assert!(matches!(started, Authenticated::SessionStarted { ref session_token, .. } if session_token == "tok"));
        assert!(started.cookie().is_some());
        let choice: Authenticated = serde_json::from_value(json!({
            "type": "account-selection-required", "userId": "usr_1", "selectionToken": "sel",
            "selectionExpiresAt": "2099-01-01T00:00:00.000Z", "memberships": [],
        }))
        .unwrap();
        assert!(
            matches!(choice, Authenticated::AccountSelectionRequired { ref selection_token, .. } if selection_token == "sel")
        );
        assert!(seconds_until("2099-01-01T00:00:00.000Z") > 0);
        assert_eq!(seconds_until("2000-01-01T00:00:00.000Z"), 0);
        let garbled = Authenticated::SessionStarted {
            session_token: "tok;Path=/evil".into(),
            session: SessionRow { expires_at: "2099-01-01T00:00:00.000Z".into() },
            first_proof: false,
        };
        assert!(garbled.cookie().is_none(), "a token a cookie cannot carry");
    }

    #[test]
    fn a_refusal_is_named_by_its_form() {
        let refused = |status: u16, code: Option<&str>| ApiError::Status {
            status: StatusCode::from_u16(status).unwrap(),
            code: code.map(str::to_owned),
            message: String::new(),
        };
        assert_eq!(Refusal::of("password", &refused(401, None)), Refusal::InvalidEmailOrPassword);
        assert_eq!(Refusal::of("phone-code-consume", &refused(401, Some("authentication_required"))), Refusal::InvalidPhoneCode);
        assert_eq!(Refusal::of("magic-link-request", &refused(401, None)), Refusal::Failed);
        assert_eq!(Refusal::of("password", &refused(429, None)).status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(Refusal::of("password", &refused(500, Some("internal"))), Refusal::Failed);
        let passkey = |status, code| Refusal::of("passkey-sign-in", &refused(status, code));
        assert_eq!(passkey(401, Some("passkey_unknown")), Refusal::PasskeyUnknown);
        assert_eq!(passkey(401, Some("passkey_refused")), Refusal::PasskeyRefused);
        assert_eq!(passkey(401, Some("passkey_challenge_expired")), Refusal::PasskeyUnconfirmed);
        // An Auth from before it named them, and one that broke: nothing was typed either way.
        assert_eq!(passkey(401, None), Refusal::PasskeyUnconfirmed);
        assert_eq!(passkey(500, Some("internal")), Refusal::PasskeyUnconfirmed);
        assert_eq!(
            Refusal::of("passkey-register", &refused(401, Some("passkey_challenge_expired"))),
            Refusal::PasskeyUnconfirmed
        );
        // Registering takes a name and an email, which may be what is wrong.
        assert_eq!(Refusal::of("passkey-register", &refused(409, None)), Refusal::Failed);
    }
}

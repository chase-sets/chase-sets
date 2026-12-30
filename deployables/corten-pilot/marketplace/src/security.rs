//! The user's security page (Identity's marketplace `account-security` route): how they sign in, with
//! the form that sets or changes their password, their names, and the API keys they already have, each
//! with Replace and Revoke. Every rule is the API's. The page offers no new key, since nothing signs in
//! with one; the write stays for the forms that send it.
//!
//! The password is Auth's (`POST /api/auth/password`), which keeps no attempt: it takes the same
//! passwords again as the same change. What was typed is sent once and never drawn, kept or put in an
//! address. A passkey is Auth's too (`POST /api/auth/passkeys/register`): the shared passkey step
//! (`platform::auth`'s `passkey.js`) creates it for the user's email. Without a script the form comes
//! without one and says this browser could not create it. Auth lists the passkeys the user has and
//! removes one (`POST /api/auth/passkeys/{id}/remove`), but never their only way to sign in. A removal
//! that was not confirmed can be sent again as it was, so the page offers that.
//!
//! Every other write is an Identity account-management attempt, as the shipping addresses' are: the
//! form's `SubmitKey` is the `Idempotency-Key`, an answer the pilot did not get is asked about at
//! once, and one the lookup cannot settle sends the page to ask again (`?check=`) with that form
//! off (see `addresses`).
//!
//! A create or rotate answers with the key's secret, once: the API keeps only its hash and its
//! attempt lookup never returns it. So the page answers that POST itself, with the secret and
//! `Cache-Control: no-store`, instead of redirecting to an address that would carry it. Every
//! write posts to the page's own path, as marketplace's form action does, so a reload sends the
//! same attempt again, which the API answers as already recorded, and the page says the secret
//! cannot be shown again (`committed-secret-unrecoverable`). A profile update or a revoke
//! redirects to the page read after the write, as marketplace's `navigateAfterWrite`.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/security?<place>` | the page, read after the write whose receipt it carries |
//! | `POST /account/security` | set the password, add or remove a passkey, update the user's names, or create, rotate or revoke a key (`intent`) |
use crate::recovery::attempt_text;
use corten::{
    ClientIp,
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::{auth::Credential, receipt::Receipt};
use serde::Serialize;

use crate::{
    addresses::Said,
    api::{
        AccountAction, AccountAnswer, ApiError, ApiKey, KeySecret, Passkeys, PasswordStatus, SecurityCalls as _, SecurityUser,
        UNRECORDED, UserCommand,
    },
    app::{Shared, read_failed, sign_in, url},
    auth::{SecurityOwner, Viewer},
    clock::Clock,
    recovery::valid_attempt,
    text::{Pilot, SecurityMsg},
    views::{self, Layout},
};

/// The password form's `intent`, and the passkey forms'.
pub const SET_PASSWORD: &str = "set-password";
pub const ADD_PASSKEY: &str = "add-passkey";
pub const REMOVE_PASSKEY: &str = "remove-passkey";

/// A write of Auth's that the page says is done, in its own words.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, corten::UrlValue)]
#[serde(rename_all = "kebab-case")]
pub enum Done {
    Password,
    Passkey,
    PasskeyRemoved,
}

/// What the page's address carries: the last write's receipt (`after_write`), the attempt that
/// answer settles (`saved`) or what it did (`done`), and an attempt to ask the API about (`check`,
/// its `action` and `target`).
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub after_write: Option<String>,
    pub saved: Option<String>,
    pub done: Option<Done>,
    pub check: Option<String>,
    pub action: Option<AccountAction>,
    pub target: Option<String>,
}

/// Every form's fields: which write (`intent`, marketplace's), the attempt it was drawn with, the
/// user's names, a new key's name and purpose, the key a rotate or revoke is for, the passwords, the
/// passkey to remove, and a new passkey's credential, which the passkey step fills in.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct SecurityInput {
    pub intent: String,
    pub attempt: Option<SubmitKey>,
    pub display_name: String,
    pub given_name: String,
    pub family_name: String,
    pub name: String,
    pub purpose: String,
    pub api_key_id: String,
    pub current_password: String,
    pub new_password: String,
    pub passkey_id: String,
    pub challenge_id: String,
    pub challenge: String,
    pub external_credential_id: String,
    pub webauthn_response: String,
}

impl SecurityInput {
    /// The new passkey's credential.
    pub fn credential(&self) -> Credential<'_> {
        Credential {
            challenge_id: &self.challenge_id,
            challenge: &self.challenge,
            external_credential_id: &self.external_credential_id,
            webauthn_response: &self.webauthn_response,
        }
    }

    pub fn of(user: &SecurityUser) -> Self {
        SecurityInput {
            display_name: user.display_name.clone(),
            given_name: user.given_name.clone(),
            family_name: user.family_name.clone(),
            ..SecurityInput::default()
        }
    }

    /// The Identity write `intent` names: one of the page's four.
    pub fn action(&self) -> Option<AccountAction> {
        Some(match self.intent.as_str() {
            "update-user" => AccountAction::UpdateUser,
            "create-api-key" => AccountAction::CreateApiKey,
            "rotate-api-key" => AccountAction::RotateApiKey,
            "revoke-api-key" => AccountAction::RevokeApiKey,
            _ => return None,
        })
    }

    /// The body marketplace sends for the names: the text as it was typed.
    pub fn user_command(&self) -> UserCommand {
        UserCommand {
            display_name: self.display_name.clone(),
            given_name: self.given_name.clone(),
            family_name: self.family_name.clone(),
        }
    }
}

/// The names form, drawn again after a refusal: what was sent and what is wrong with it.
#[derive(Clone, Debug)]
pub struct Draft {
    pub input: SecurityInput,
    pub errors: Errors,
}

/// The page: the user and its keys (as they were while the list catches up with a write), what
/// the last write did, a secret it issued (once), a refusal's own words, and refused names.
#[derive(Serialize, ToJson)]
pub struct SecurityScreen {
    pub user: SecurityUser,
    pub keys: Vec<ApiKey>,
    /// `None` when Auth could not list them.
    pub passkeys: Option<Passkeys>,
    /// The password waits to be confirmed, which its own page does (`check_details`).
    #[serde(skip)]
    pub unconfirmed: bool,
    pub pending: bool,
    pub said: Said,
    pub done: Option<Done>,
    /// The write the secret is from: a create or a rotate.
    pub issued_by: Option<AccountAction>,
    pub secret: KeySecret,
    #[serde(skip)]
    pub refused: Option<&'static str>,
    #[serde(skip)]
    pub posted: Option<Draft>,
    /// What was wrong with the password form, and with the new passkey's.
    #[serde(skip)]
    pub password: Errors,
    #[serde(skip)]
    pub passkey: Errors,
    #[serde(skip)]
    pub removal: Option<RemovalFailed>,
}

/// Why a passkey was not removed, and the passkey when the same removal can be sent again to finish it.
pub struct RemovalFailed {
    pub why: Errors,
    pub again: Option<String>,
}

impl SecurityScreen {
    /// Whether the form asks for the current password: the user has one, or Auth asked for it before
    /// Identity's list said so.
    pub fn asks_current(&self) -> bool {
        self.user.auth_methods.iter().any(|method| method == "password")
            || self.password.get(SecurityInput::FIELDS.current_password).is_some()
    }

    /// The names form: a refused one as it was sent, else the user's names.
    pub fn draft(&self) -> Draft {
        self.posted.clone().unwrap_or_else(|| Draft { input: SecurityInput::of(&self.user), errors: Errors::new() })
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(SecurityOwner(viewer)): Caller<SecurityOwner>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::security::Security>,
) -> HtmlResult {
    let place = route.place;
    let (said, secret) = match (&place.check, place.action) {
        (Some(attempt), Some(action)) => {
            let caller = config.platform.caller(&headers, config.proto, None);
            check(&caller, action, place.target.as_deref(), attempt).await
        }
        (Some(_), None) => (Said::NotFound, KeySecret::None),
        (None, _) if place.saved.is_some() => (Said::Saved, KeySecret::None),
        (None, _) => (Said::Editing, KeySecret::None),
    };
    let shown = Shown { done: place.done, secret, issued_by: place.action, ..Shown::said(said) };
    render(&req, &viewer, &config, &headers, place.after_write.as_deref(), shown, None, StatusCode::OK).await
}

/// What the API says came of `attempt`, for the page: a create or rotate it recorded says its
/// secret cannot be shown.
async fn check(caller: &crate::api::Caller<'_>, action: AccountAction, target: Option<&str>, attempt: &str) -> (Said, KeySecret) {
    let unconfirmed = || Said::Unconfirmed { attempt: attempt.to_owned(), action, target: target.map(str::to_owned) };
    if !valid_attempt(attempt) {
        return (Said::NotFound, KeySecret::None);
    }
    match caller.security_attempt(action, target, attempt).await {
        Ok((AccountAnswer::Committed(_), secret)) => (Said::Saved, secret),
        Ok((AccountAnswer::NotRecorded { .. }, _)) => (Said::NotFound, KeySecret::None),
        Ok((AccountAnswer::Conflict, _)) => (Said::Conflict, KeySecret::None),
        Ok((AccountAnswer::Indeterminate, _)) => (unconfirmed(), KeySecret::None),
        Err(error) => {
            tracing::warn!("the security attempt check failed: {error}");
            (unconfirmed(), KeySecret::None)
        }
    }
}

/// What the page says about the last write: the state, a secret it issued or lost, and a refusal's own
/// words when it has no form to say them in, or what was wrong with the password form or a passkey's.
struct Shown {
    said: Said,
    done: Option<Done>,
    secret: KeySecret,
    issued_by: Option<AccountAction>,
    refused: Option<&'static str>,
    password: Errors,
    passkey: Errors,
    removal: Option<RemovalFailed>,
}

impl Shown {
    fn said(said: Said) -> Self {
        Shown {
            said,
            done: None,
            secret: KeySecret::None,
            issued_by: None,
            refused: None,
            password: Errors::new(),
            passkey: Errors::new(),
            removal: None,
        }
    }
}

/// The user, its keys and its passkeys, read after the caller's receipt; an error when one has not caught
/// up with it. The rest of the page does not need the passkeys, so it is drawn when Auth cannot list them.
async fn read(caller: &crate::api::Caller<'_>, user: &str) -> Result<(SecurityUser, Vec<ApiKey>, Option<Passkeys>), ApiError> {
    let (found, keys, passkeys) = tokio::join!(caller.user(user), caller.api_keys(), caller.passkeys());
    let passkeys = match passkeys {
        Err(error) if error.catching_up() => return Err(error),
        Err(error) => {
            tracing::warn!("the passkeys were not listed: {error}");
            None
        }
        Ok(passkeys) => Some(passkeys),
    };
    Ok((found?, keys?, passkeys))
}

#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    after_write: Option<&str>,
    shown: Shown,
    posted: Option<Draft>,
    status: StatusCode,
) -> HtmlResult {
    let receipt = Receipt::from_param(after_write);
    let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
    let id = viewer.actor.user_id.as_str();
    let (found, password) = tokio::join!(read(&caller, id), caller.password_status());
    let unconfirmed = matches!(password, Ok(PasswordStatus::NeedsConfirmation));
    let ((user, keys, passkeys), pending) = match found {
        Ok(read) => (read, false),
        // The write's projection is not readable yet: the page as it was, marked as updating.
        Err(error) if receipt.is_some() && error.catching_up() => {
            let plain = config.platform.caller(headers, config.proto, None);
            match read(&plain, id).await {
                Ok(read) => (read, true),
                Err(error) => return read_failed(req, Some(viewer), error, None),
            }
        }
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let Shown { said, done, secret, issued_by, refused, password, passkey, removal } = shown;
    let issued_by = issued_by.filter(|_| matches!(secret, KeySecret::Issued { .. }));
    let screen = SecurityScreen {
        user,
        keys,
        passkeys,
        unconfirmed,
        pending,
        said,
        done,
        issued_by,
        secret,
        refused,
        posted,
        password,
        passkey,
        removal,
    };
    let t: SecurityMsg = req.t();
    // Reading the page again would lose a secret it shows: then the page says to reload instead.
    let again = pending && !matches!(screen.secret, KeySecret::Issued { .. });
    let head = html! {
        if again {
            <ReadAgain after={std::time::Duration::from_secs(2)} />
        }
    };
    let view = html! { <views::SecurityPage t={t} p={req.t()} clock={Clock::of(req)} viewer={viewer} screen={&screen} /> };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.route_title()} head={head}>{view}</Layout>
    };
    if status == StatusCode::OK { req.screen(&screen, page) } else { req.page_with_status(status, page) }
}

/// A write. Nothing may keep its answer, since a create's or rotate's carries the key's secret: the
/// route's `no_store(post)` (the page's GET keeps its own caching).
pub(crate) async fn write(
    req: Req,
    Caller(SecurityOwner(viewer)): Caller<SecurityOwner>,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<ClientIp>,
    Form(input): Form<SecurityInput>,
) -> HtmlResult {
    let (req, viewer, config, headers) = (&req, &viewer, &config, &headers);
    if input.intent == SET_PASSWORD {
        return set_password(req, viewer, config, headers, client, &input).await;
    }
    if input.intent == ADD_PASSKEY {
        return add_passkey(req, viewer, config, headers, client, &input).await;
    }
    if input.intent == REMOVE_PASSKEY {
        return remove_passkey(req, viewer, config, headers, client, &input).await;
    }
    let (t, p): (SecurityMsg, Pilot) = (req.t(), req.t());
    let action = input.action();
    let names = action == Some(AccountAction::UpdateUser);
    let attempt = attempt_text(&input.attempt).to_owned();
    let refuse_names = |errors: Errors| {
        let posted = Some(Draft { input: input.clone(), errors });
        render(req, viewer, config, headers, None, Shown::said(Said::Editing), posted, StatusCode::UNPROCESSABLE_ENTITY)
    };
    let refuse_names = &refuse_names;
    // Only the names form is drawn again; any other refusal is said at the top of the page.
    let refuse = |message: &'static str| async move {
        if names {
            let mut errors = Errors::new();
            errors.add_form(message);
            return refuse_names(errors).await;
        }
        let shown = Shown { refused: Some(message), ..Shown::said(Said::NotSaved) };
        render(req, viewer, config, headers, None, shown, None, StatusCode::UNPROCESSABLE_ENTITY).await
    };
    let Some(action) = action else { return refuse(t.manage_state_failed_safe()).await };
    if !valid_attempt(&attempt) {
        return refuse(p.check_attempt()).await;
    }
    let user = viewer.actor.user_id.as_str();
    let target = match action {
        AccountAction::UpdateUser => Some(user.to_owned()),
        AccountAction::CreateApiKey => None,
        _ => match input.api_key_id.trim() {
            "" => return refuse(t.manage_state_failed_safe()).await,
            key => Some(key.to_owned()),
        },
    };
    let caller = config.platform.caller(headers, config.proto, None);
    let sent = match action {
        AccountAction::UpdateUser => {
            caller.update_user(user, &attempt, &input.user_command()).await.map(|answer| (answer, KeySecret::None))
        }
        _ => {
            let name = (action == AccountAction::CreateApiKey).then_some(input.name.as_str());
            caller.write_key(user, action, target.as_deref(), &attempt, name).await
        }
    };
    let (answer, secret) = match sent {
        Ok(sent) => sent,
        Err(ApiError::Transport(error)) => {
            tracing::warn!("a security write had no answer: {error}");
            (AccountAnswer::Indeterminate, KeySecret::None)
        }
        Err(error) => return failed(req, viewer, config, headers, error).await,
    };
    // No answer that says what happened: ask what came of the attempt, as marketplace does.
    let (answer, secret) = match answer {
        AccountAnswer::Indeterminate => match caller.security_attempt(action, target.as_deref(), &attempt).await {
            Ok((AccountAnswer::Indeterminate, _)) | Err(_) => {
                let place = Place { check: Some(attempt), action: Some(action), target, ..Place::default() };
                return req.redirect(&url::Security { place });
            }
            Ok(asked) => asked,
        },
        answer => (answer, secret),
    };
    match answer {
        AccountAnswer::Committed(after_write) => match secret {
            KeySecret::None => {
                let place = Place { after_write, saved: Some(attempt), ..Place::default() };
                req.redirect(&url::Security { place })
            }
            // The secret, or that it is lost: this answer is the only place either is said.
            secret => {
                let shown = Shown { secret, issued_by: Some(action), ..Shown::said(Said::Saved) };
                render(req, viewer, config, headers, after_write.as_deref(), shown, None, StatusCode::OK).await
            }
        },
        // Identity names the blank display name it refused.
        AccountAnswer::NotRecorded { code, field, .. }
            if names && code == "validation-failed" && field.as_deref() == Some("displayName") =>
        {
            let mut errors = Errors::new();
            errors.add(SecurityInput::FIELDS.display_name, t.errors_display_name_required());
            refuse_names(errors).await
        }
        AccountAnswer::NotRecorded { code, .. } if code == "validation-failed" => refuse(t.action_validation()).await,
        AccountAnswer::NotRecorded { code, .. } if code == UNRECORDED && !names => {
            let shown = Shown::said(Said::NotFound);
            render(req, viewer, config, headers, None, shown, None, StatusCode::UNPROCESSABLE_ENTITY).await
        }
        AccountAnswer::NotRecorded { code, .. } if code == UNRECORDED => refuse(t.manage_state_not_found()).await,
        AccountAnswer::NotRecorded { .. } => refuse(t.manage_state_failed_safe()).await,
        AccountAnswer::Conflict => {
            render(req, viewer, config, headers, None, Shown::said(Said::Conflict), None, StatusCode::CONFLICT).await
        }
        AccountAnswer::Indeterminate => unreachable!("asked about above"),
    }
}

/// Set or change the password. Auth names what it refused; the form says it on the field it is about.
async fn set_password(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    input: &SecurityInput,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None).client(client);
    let error = match caller.set_password(headers, &input.current_password, &input.new_password).await {
        Ok(receipt) => {
            let after_write = receipt.map(|receipt| receipt.param());
            return req.redirect(&url::Security { place: Place { after_write, done: Some(Done::Password), ..Place::default() } });
        }
        Err(error) => error,
    };
    let p: Pilot = req.t();
    let f = SecurityInput::FIELDS;
    let mut password = Errors::new();
    let mut status = StatusCode::UNPROCESSABLE_ENTITY;
    match (error.status(), error.code()) {
        (Some(StatusCode::UNAUTHORIZED), _) => return sign_in(req),
        (_, Some("current_password_incorrect")) => password.add(f.current_password, p.account_pages_security_password_wrong()),
        (_, Some("current_password_required")) => password.add(f.current_password, p.account_pages_security_password_ask()),
        (_, Some("new_password_required")) => password.add(f.new_password, p.account_pages_security_password_empty()),
        (_, Some("new_password_unchanged")) => password.add(f.new_password, p.account_pages_security_password_same()),
        (_, Some("password_too_short")) => password.add(f.new_password, p.sign_in_error_password_short()),
        (_, Some("password_too_common")) => password.add(f.new_password, p.sign_in_error_password_common()),
        (_, Some("recent_sign_in_required")) => password.add_form(p.account_pages_security_password_stale()),
        (_, Some("password_change_conflict")) => {
            status = StatusCode::CONFLICT;
            password.add_form(p.account_pages_security_password_elsewhere());
        }
        (Some(StatusCode::TOO_MANY_REQUESTS), _) => {
            status = StatusCode::TOO_MANY_REQUESTS;
            password.add_form(p.account_pages_security_password_limited());
        }
        (Some(refused), _) if refused.is_client_error() => {
            tracing::warn!("a password change was refused: {error}");
            password.add_form(p.account_pages_security_password_refused());
        }
        // It may have been saved: the same passwords sent again finish it.
        _ => {
            tracing::warn!("a password change was not confirmed: {error}");
            status = StatusCode::BAD_GATEWAY;
            password.add_form(p.account_pages_security_password_unsure());
        }
    }
    render(req, viewer, config, headers, None, Shown { password, ..Shown::said(Said::Editing) }, None, status).await
}

/// Add the passkey the browser created.
async fn add_passkey(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    input: &SecurityInput,
) -> HtmlResult {
    let p: Pilot = req.t();
    let credential = input.credential();
    let (status, says) = if credential.is_missing() {
        (StatusCode::UNPROCESSABLE_ENTITY, p.account_pages_security_passkey_missing())
    } else {
        let caller = config.platform.caller(headers, config.proto, None).client(client);
        let error = match caller.add_passkey(headers, &credential).await {
            Ok(receipt) => {
                let after_write = receipt.map(|receipt| receipt.param());
                return req
                    .redirect(&url::Security { place: Place { after_write, done: Some(Done::Passkey), ..Place::default() } });
            }
            Err(error) => error,
        };
        match (error.status(), error.code()) {
            // The session ended meanwhile.
            (Some(StatusCode::CONFLICT), _) => return sign_in(req),
            (_, Some("recent_sign_in_required")) => (StatusCode::UNPROCESSABLE_ENTITY, p.account_pages_security_passkey_stale()),
            // The challenge was used or ran out.
            (Some(StatusCode::UNAUTHORIZED), _) => (StatusCode::UNPROCESSABLE_ENTITY, p.account_pages_security_passkey_expired()),
            (Some(refused), _) if refused.is_client_error() => {
                tracing::warn!("a new passkey was refused: {error}");
                (StatusCode::UNPROCESSABLE_ENTITY, p.account_pages_security_passkey_refused())
            }
            _ => {
                tracing::warn!("a new passkey was not confirmed: {error}");
                (StatusCode::BAD_GATEWAY, p.account_pages_security_passkey_unsure())
            }
        }
    };
    let mut passkey = Errors::new();
    passkey.add_form(says);
    render(req, viewer, config, headers, None, Shown { passkey, ..Shown::said(Said::Editing) }, None, status).await
}

/// Remove one of the user's passkeys.
async fn remove_passkey(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    client: Option<ClientIp>,
    input: &SecurityInput,
) -> HtmlResult {
    let p: Pilot = req.t();
    let caller = config.platform.caller(headers, config.proto, None).client(client);
    let error = match caller.remove_passkey(headers, &input.passkey_id).await {
        Ok(receipt) => {
            let after_write = receipt.map(|receipt| receipt.param());
            let place = Place { after_write, done: Some(Done::PasskeyRemoved), ..Place::default() };
            return req.redirect(&url::Security { place });
        }
        Err(error) => error,
    };
    let (status, says, again) = match (error.status(), error.code()) {
        (Some(StatusCode::UNAUTHORIZED), _) => return sign_in(req),
        (_, Some("recent_sign_in_required")) => {
            (StatusCode::UNPROCESSABLE_ENTITY, p.account_pages_security_passkey_remove_stale(), None)
        }
        (_, Some("last_sign_in_method")) => (StatusCode::CONFLICT, p.account_pages_security_passkey_only(), None),
        (Some(refused), _) if refused.is_client_error() => {
            tracing::warn!("a passkey's removal was refused: {error}");
            (StatusCode::UNPROCESSABLE_ENTITY, p.account_pages_security_passkey_remove_refused(), None)
        }
        // It may be gone, with the other sign-ins not ended yet: the same removal sent again finishes it.
        _ => {
            tracing::warn!("a passkey's removal was not confirmed: {error}");
            let again = Some(input.passkey_id.clone());
            (StatusCode::BAD_GATEWAY, p.account_pages_security_passkey_remove_unsure(), again)
        }
    };
    let mut why = Errors::new();
    why.add_form(says);
    let shown = Shown { removal: Some(RemovalFailed { why, again }), ..Shown::said(Said::Editing) };
    render(req, viewer, config, headers, None, shown, None, status).await
}

/// A write the API refused for who is asking: sign in again, or the page saying they may not.
async fn failed(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, error: ApiError) -> HtmlResult {
    match error.status() {
        Some(StatusCode::UNAUTHORIZED) => sign_in(req),
        Some(StatusCode::FORBIDDEN) => {
            render(req, viewer, config, headers, None, Shown::said(Said::Denied), None, StatusCode::FORBIDDEN).await
        }
        _ => Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_intent_names_one_of_the_pages_writes() {
        let with = |intent: &str| SecurityInput { intent: intent.into(), ..SecurityInput::default() }.action();
        assert_eq!(with("update-user"), Some(AccountAction::UpdateUser));
        assert_eq!(with("create-api-key"), Some(AccountAction::CreateApiKey));
        assert_eq!(with("rotate-api-key"), Some(AccountAction::RotateApiKey));
        assert_eq!(with("revoke-api-key"), Some(AccountAction::RevokeApiKey));
        assert_eq!(with("archive"), None, "an address write is not this page's");
        assert_eq!(with(""), None);
    }
}

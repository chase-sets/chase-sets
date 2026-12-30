//! The user's security page (Identity's `SecurityPage`): what the last write did; a secret a key's
//! write issued, once, with Copy (with the script) and a link that leaves it once it is stored; how
//! the user signs in, with the way to where they are signed in; their password, to set or change; their
//! passkeys, a card each with Remove (a dialog that asks first), and one to add; their names; and the API
//! keys they already have, a card each, with Replace and Revoke.
use corten::prelude::*;
use corten_ui::CopyButton;
use platform::{
    auth::{Method, passkey},
    buttons::{outline, primary},
    callout::Callout,
    section::Section,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        stack::{Gap, Stack},
    },
};

use super::{
    account_frame::{
        AccountHeader, AskFirst, ConfirmDialog, Fact, FactList, LastWrite, RecordActions, WideFact, outcome, sign_in_method,
        to_account,
    },
    account_home_page::humanized,
    form_fields::{FormBody, FormField, FormFields, FormRefusal, Kind},
    record_card::{RecordCard, RecordCards, RecordList},
};
use crate::{
    addresses::Said,
    api::{AccountAction, ApiKey, KeySecret, Passkey, Passkeys},
    app::url,
    auth::Viewer,
    clock::Clock,
    security::{ADD_PASSKEY, Done, Draft, Place, REMOVE_PASSKEY, RemovalFailed, SET_PASSWORD, SecurityInput, SecurityScreen},
    sign_in::{Ask, Back},
    text::{Pilot, SecurityMsg, pilot::AccountPagesSecurityWayLast},
};

/// The names form: a refused update draws it again.
#[derive(Id, Clone, Copy)]
pub struct UserFormId;

/// The password form.
#[derive(Id, Clone, Copy)]
pub struct PasswordFormId;

/// A new key's secret, which Copy copies.
#[derive(Id)]
pub struct SecretId;

/// The page.
#[component(css)]
pub fn SecurityPage<'a>(t: SecurityMsg, p: Pilot, clock: Clock, viewer: &'a Viewer, screen: &'a SecurityScreen) -> impl Render {
    let user = &screen.user;
    let methods = if user.auth_methods.is_empty() {
        p.account_pages_security_no_methods().to_owned()
    } else {
        user.auth_methods.iter().map(|method| sign_in_method(p, method)).collect::<Vec<_>>().join(", ")
    };
    // The secret's own panel says what a new one is, and a lost one is all there is to say.
    let said = match &screen.secret {
        KeySecret::Issued { .. } => None,
        KeySecret::Unrecoverable => Some((AlertVariant::Warning, p.account_pages_security_secret_lost())),
        KeySecret::None => match screen.done {
            Some(Done::Password) => Some((AlertVariant::Success, p.account_pages_security_password_saved())),
            Some(Done::Passkey) => Some((AlertVariant::Success, p.account_pages_security_passkey_added())),
            Some(Done::PasskeyRemoved) => Some((AlertVariant::Success, p.account_pages_security_passkey_removed())),
            None => outcome(&screen.said, t, screen.refused),
        },
    };
    let again = match &screen.said {
        Said::Unconfirmed { attempt, action, target } => Some(
            url::Security {
                place: Place { check: Some(attempt.clone()), action: Some(*action), target: target.clone(), ..Place::default() },
            }
            .href(),
        ),
        _ => None,
    };
    let pending =
        if matches!(screen.secret, KeySecret::Issued { .. }) { p.security_pending_secret() } else { p.security_pending() };
    html! {
        <AccountHeader
            p={p}
            title={t.page_security()}
            description={p.account_pages_security_about()}
            back={to_account(viewer, p)}
        />
        <LastWrite p={p} outcome={said} again={again} pending={screen.pending.then_some(pending)} />
        if let KeySecret::Issued { secret, .. } = &screen.secret {
            <SecretReveal p={p} secret={secret} />
        }
        <Section title={p.account_pages_security_sign_in()}>
            <div class={Stack { gap: Gap::Md }}>
                <FactList>
                    if let Some(email) = &user.primary_email {
                        <WideFact name={p.account_pages_security_email()} value={email} />
                    }
                    <WideFact name={p.account_pages_security_methods()} value={&methods} />
                </FactList>
                <RecordActions>
                    <a class={outline()} href={url::Sessions::default()}>{p.account_pages_security_sessions()}</a>
                </RecordActions>
            </div>
        </Section>
        <Section title={p.account_pages_security_password()}>
            if screen.unconfirmed {
                <div class={Stack { gap: Gap::Md }}>
                    <p>{p.account_pages_security_password_unconfirmed()}</p>
                    <RecordActions>
                        <a
                            class={primary()}
                            href={url::CheckDetails { back: Back { return_to: Some(url::Security::default().href()) } }}
                        >
                            {p.account_pages_security_password_confirm()}
                        </a>
                    </RecordActions>
                </div>
            } else {
                <PasswordForm p={p} asks_current={screen.asks_current()} errors={&screen.password} />
            }
        </Section>
        <Section title={p.account_pages_security_passkeys()}>
            <div class={Stack { gap: Gap::Lg }}>
                if let Some(failed) = &screen.removal {
                    <RemovalRefused p={p} failed={failed} />
                }
                match &screen.passkeys {
                    Some(passkeys) => <PasskeyCards p={p} clock={clock} passkeys={passkeys} />,
                    None => <p>{p.account_pages_security_passkeys_unread()}</p>,
                }
                // A passkey is created for an email, which signing in with it asks for.
                if let Some(email) = &user.primary_email {
                    <PasskeyForm p={p} email={email} errors={&screen.passkey} />
                }
            </div>
        </Section>
        <Section title={p.account_pages_security_name()}>
            <div class={Stack { gap: Gap::Md }}>
                <p>{p.account_pages_security_name_about()}</p>
                <NamesForm
                    p={p}
                    draft={&screen.draft()}
                    held={screen.said.holds(AccountAction::UpdateUser, Some(&user.user_id))}
                />
            </div>
        </Section>
        if !screen.keys.is_empty() {
            <RecordList
                id="api-keys"
                title={p.account_pages_security_keys()}
                about={Some(p.account_pages_security_keys_about())}
            >
                for key in &screen.keys {
                    <KeyCard p={p} key={key} said={&screen.said} />
                }
            </RecordList>
        }
    }
}

/// A secret a key's write issued: that this is the only time, the secret, Copy (corten-ui's, shown
/// with the script), and a link that leaves it once it is stored.
#[component(css = SecurityPage)]
fn SecretReveal<'a>(p: Pilot, secret: &'a str) -> impl Render {
    html! {
        <section class={(Callout::WARNING, Reveal)} aria-labelledby="secret-title" tabindex="-1" autofocus>
            <h2 id="secret-title">{p.account_pages_security_secret()}</h2>
            <p>{p.account_pages_security_secret_about()}</p>
            <pre class={Secret} aria-label={p.account_pages_security_secret_label()}><code id={SecretId}>{secret}</code></pre>
            <RecordActions>
                <CopyButton
                    text={SecretId}
                    label={p.account_pages_security_secret_copy()}
                    copied={p.account_pages_security_secret_copied()}
                    class={primary()}
                />
                <a class={outline()} href={url::Security::default()}>{p.account_pages_security_secret_stored()}</a>
            </RecordActions>
        </section>
    }
}

/// Setting a password, or changing it with the current one, which is not marked required: a recent
/// sign-in stands in for it. The way to such a sign-in is an email link.
#[component(css = SecurityPage)]
fn PasswordForm<'a>(p: Pilot, asks_current: bool, errors: &'a Errors) -> impl Render {
    let f = SecurityInput::FIELDS;
    let e = errors.within(PasswordFormId);
    let link = Method::MagicLink.key().to_owned();
    let again = Ask { sign_in_method: Some(link), ..Ask::back_to(&url::Security::default().href()) };
    html! {
        <form id={PasswordFormId} class={Stack { gap: Gap::Md }} method="post" action={url::Security::default()}>
            <input type="hidden" name={f.intent} value={SET_PASSWORD}>
            if asks_current {
                <p>{p.account_pages_security_password_about()}</p>
            } else {
                <p>{p.account_pages_security_password_none()}</p>
            }
            <FormRefusal errors={errors} />
            <FormBody held={false}>
                <FormFields>
                    if asks_current {
                        <FormField
                            label={p.account_pages_security_password_current()}
                            name={f.current_password}
                            value=""
                            kind={Kind::Password { refused: errors.has(f.current_password) }}
                            auto="current-password"
                            required={false}
                            hint={Some(p.account_pages_security_password_current_hint())}
                            errors={&e}
                        />
                    }
                    <FormField
                        label={p.account_pages_security_password_new()}
                        name={f.new_password}
                        value=""
                        kind={Kind::Password { refused: errors.has(f.new_password) }}
                        auto="new-password"
                        required={true}
                        hint={Some(p.sign_in_new_password_hint())}
                        errors={&e}
                    />
                </FormFields>
                <RecordActions>
                    <button class={primary()} type="submit">
                        {if asks_current { p.account_pages_security_password_change() } else { p.account_pages_security_password_set() }}
                    </button>
                    <a class={outline()} href={url::SignIn { ask: again }}>{p.account_pages_security_password_again()}</a>
                </RecordActions>
            </FormBody>
        </form>
    }
}

/// Why a passkey was not removed, read first, with the same removal to send again when it may be half done.
#[component(css = SecurityPage)]
fn RemovalRefused<'a>(p: Pilot, failed: &'a RemovalFailed) -> impl Render {
    let f = SecurityInput::FIELDS;
    html! {
        <form class={Stack { gap: Gap::Md }} method="post" action={url::Security::default()}>
            <FormRefusal errors={&failed.why} />
            if let Some(id) = &failed.again {
                <input type="hidden" name={f.intent} value={REMOVE_PASSKEY}>
                <input type="hidden" name={f.passkey_id} value={id}>
                <RecordActions>
                    <button class={outline()} type="submit">{p.account_pages_security_passkey_remove_again()}</button>
                </RecordActions>
            }
        </form>
    }
}

/// How the user still signs in once a passkey is gone. Nothing when Auth does not say.
fn still_signs_in(p: Pilot, ways: &[String]) -> Option<String> {
    // A device may have lost the other passkey, and nothing else would be left.
    if ways == ["passkey"] {
        return Some(p.account_pages_security_passkey_ways_passkey().to_owned());
    }
    let name = |way: &String| match way.as_str() {
        "password" => p.account_pages_security_way_password().to_owned(),
        "magic-link" => p.account_pages_security_way_link().to_owned(),
        "passkey" => p.account_pages_security_way_passkey().to_owned(),
        provider => sign_in_method(p, provider),
    };
    let mut names: Vec<_> = ways.iter().map(name).collect();
    let last = names.pop()?;
    let all = if names.is_empty() {
        last
    } else {
        p.account_pages_security_way_last(AccountPagesSecurityWayLast { ways: &names.join(", "), last: &last }).to_string()
    };
    Some(p.account_pages_security_passkey_ways(&all).to_string())
}

/// The user's passkeys. Auth keeps no name for one, so when it was added and last used tell them apart.
#[component(css = SecurityPage)]
fn PasskeyCards<'a>(p: Pilot, clock: Clock, passkeys: &'a Passkeys) -> impl Render {
    let mut asks = p.account_pages_security_passkey_remove_text().to_owned();
    if let Some(still) = still_signs_in(p, &passkeys.other_ways) {
        asks.push(' ');
        asks.push_str(&still);
    }
    html! {
        if passkeys.items.is_empty() {
            <p>{p.account_pages_security_passkeys_none()}</p>
        } else {
            <RecordCards>
                for passkey in &passkeys.items {
                    <PasskeyCard p={p} clock={clock} passkey={passkey} asks={passkeys.can_remove.then_some(asks.as_str())} />
                }
            </RecordCards>
        }
    }
}

/// A passkey: when it was added and last used, and Remove with what it `asks` first, or why it stays.
#[component(css = SecurityPage)]
fn PasskeyCard<'a>(p: Pilot, clock: Clock, passkey: &'a Passkey, asks: Option<&'a str>) -> impl Render {
    let f = SecurityInput::FIELDS;
    let added = clock.recorded_moment(&passkey.added_at);
    let used = match &passkey.last_used_at {
        Some(at) => clock.recorded_moment(at),
        None => p.account_pages_security_passkey_unused().to_owned(),
    };
    let dialog = format!("remove-passkey-dialog-{}", passkey.id);
    let name = p.account_pages_security_passkey_since(&added).to_string();
    let title = p.account_pages_security_passkey_remove_title(&added).to_string();
    html! {
        <RecordCard name={name} retired={false} badges={()}>
            <FactList><Fact name={p.account_pages_security_passkey_used()} value={&used} /></FactList>
            if let Some(asks) = asks {
                <RecordActions><AskFirst id={&dialog} label={p.account_pages_security_passkey_remove()} /></RecordActions>
                <ConfirmDialog
                    p={p}
                    id={&dialog}
                    title={&title}
                    text={asks}
                    action={url::Security::default()}
                    confirm={p.account_pages_security_passkey_remove()}
                    held={false}
                >
                    <input type="hidden" name={f.intent} value={REMOVE_PASSKEY}>
                    <input type="hidden" name={f.passkey_id} value={&passkey.id}>
                </ConfirmDialog>
            } else {
                <div class={Stack { gap: Gap::Md }}><p>{p.account_pages_security_passkey_only()}</p></div>
            }
        </RecordCard>
    }
}

/// Adding a passkey: the passkey step creates one for the user's email and sends the form with it.
#[component(css = SecurityPage)]
fn PasskeyForm<'a>(p: Pilot, email: &'a str, errors: &'a Errors) -> impl Render {
    let f = SecurityInput::FIELDS;
    let (challenge_id, challenge, credential_id, response, button, warning) = refs();
    let parts = passkey::Parts { challenge_id, challenge, credential_id, response, button, warning };
    let challenges = url::PasskeyChallenge.href();
    let again = Ask::back_to(&url::Security::default().href());
    html! {
        <form
            class={Stack { gap: Gap::Md }}
            method="post"
            action={url::Security::default()}
            on:submit={passkey::accept(event, target, parts, &challenges, email)}
        >
            <input type="hidden" name={f.intent} value={ADD_PASSKEY}>
            <input type="hidden" ref={challenge_id} name={f.challenge_id} value="">
            <input type="hidden" ref={challenge} name={f.challenge} value="">
            <input type="hidden" ref={credential_id} name={f.external_credential_id} value="">
            <input type="hidden" ref={response} name={f.webauthn_response} value="">
            <p>{p.account_pages_security_passkey_about()}</p>
            <FormRefusal errors={errors} />
            <div ref={warning} tabindex="-1" hidden>
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.account_pages_security_passkey_trouble()}</strong>
                    <p>{p.account_pages_security_passkey_trouble_about()}</p>
                </Alert>
            </div>
            <RecordActions>
                <button ref={button} class={primary()} type="submit">{p.account_pages_security_passkey_add()}</button>
                <a class={outline()} href={url::SignIn { ask: again }}>{p.account_pages_security_passkey_sign_in()}</a>
            </RecordActions>
        </form>
    }
}

/// The display, first and last names, off while their last write is unconfirmed.
#[component(css = SecurityPage)]
fn NamesForm<'a>(p: Pilot, draft: &'a Draft, held: bool) -> impl Render {
    let f = SecurityInput::FIELDS;
    let (i, e) = (&draft.input, draft.errors.within(UserFormId));
    let names = [
        (p.account_pages_security_display_name(), f.display_name, &i.display_name, "nickname", true),
        (p.account_pages_security_first_name(), f.given_name, &i.given_name, "given-name", false),
        (p.account_pages_security_last_name(), f.family_name, &i.family_name, "family-name", false),
    ];
    html! {
        <form id={UserFormId} method="post" action={url::Security::default()}>
            <input type="hidden" name={f.intent} value="update-user">
            {SubmitKey::field(f.attempt)}
            <FormRefusal errors={&draft.errors} />
            <FormBody held={held}>
                <FormFields>
                    for (label, name, value, auto, required) in names {
                        <FormField
                            label={label}
                            name={name}
                            value={value}
                            kind={Kind::Text}
                            auto={auto}
                            required={required}
                            hint={None}
                            errors={&e}
                        />
                    }
                </FormFields>
                <RecordActions>
                    <button class={primary()} type="submit">{p.addresses_save_changes()}</button>
                </RecordActions>
            </FormBody>
        </form>
    }
}

/// A key: its name and status, how it starts, and while it is active Replace and Revoke.
#[component(css = SecurityPage)]
fn KeyCard<'a>(p: Pilot, key: &'a ApiKey, said: &'a Said) -> impl Render {
    let f = SecurityInput::FIELDS;
    let id = key.api_key_id.as_str();
    let active = key.status == "active";
    let (tone, status) = match key.status.as_str() {
        "active" => (BadgeTone::Success, p.account_pages_security_key_active().to_owned()),
        "revoked" => (BadgeTone::Neutral, p.account_pages_security_key_revoked().to_owned()),
        other => (BadgeTone::Neutral, humanized(other).unwrap_or_default()),
    };
    let badge = html! {
        if !status.is_empty() {
            <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{&status}</span>
        }
    };
    let (replace, revoke) = (format!("replace-key-dialog-{id}"), format!("revoke-key-dialog-{id}"));
    let replace_title = p.account_pages_security_replace_title(&key.name).to_string();
    let revoke_title = p.account_pages_security_revoke_title(&key.name).to_string();
    html! {
        <RecordCard name={&key.name} retired={!active} badges={badge}>
            if !key.key_prefix.is_empty() {
                <p>{p.account_pages_security_key_starts(&key.key_prefix)}</p>
            }
            if active {
                <RecordActions>
                    <AskFirst id={&replace} label={p.account_pages_security_replace()} />
                    <AskFirst id={&revoke} label={p.account_pages_security_revoke()} />
                </RecordActions>
                <ConfirmDialog
                    p={p}
                    id={&replace}
                    title={&replace_title}
                    text={p.account_pages_security_replace_text()}
                    action={url::Security::default()}
                    confirm={p.account_pages_security_replace()}
                    held={said.holds(AccountAction::RotateApiKey, Some(id))}
                >
                    <input type="hidden" name={f.intent} value="rotate-api-key">
                    <input type="hidden" name={f.api_key_id} value={id}>
                    {SubmitKey::field(f.attempt)}
                </ConfirmDialog>
                <ConfirmDialog
                    p={p}
                    id={&revoke}
                    title={&revoke_title}
                    text={p.account_pages_security_revoke_text()}
                    action={url::Security::default()}
                    confirm={p.account_pages_security_revoke()}
                    held={said.holds(AccountAction::RevokeApiKey, Some(id))}
                >
                    <input type="hidden" name={f.intent} value="revoke-api-key">
                    <input type="hidden" name={f.api_key_id} value={id}>
                    {SubmitKey::field(f.attempt)}
                </ConfirmDialog>
            }
        </RecordCard>
    }
}

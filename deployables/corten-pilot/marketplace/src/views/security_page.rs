//! The user's security page (Identity's `SecurityPage`): what the last write did; a secret a key's
//! write issued, once, with Copy (with the script) and a link that leaves it once it is stored; how
//! the user signs in, with the way to where they are signed in; their names; and the API keys they
//! already have, a card each, with Replace and Revoke (dialogs that ask first).
use corten::prelude::*;
use corten_ui::CopyButton;
use platform::{
    buttons::{outline, primary},
    section::Section,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        stack::{Gap, Stack, StackStart},
    },
};

use super::{
    account_frame::{
        AccountHeader, AskFirst, ConfirmDialog, Fact, FactList, LastWrite, RecordActions, WideFact, outcome, sign_in_method,
        to_account,
    },
    account_home_page::humanized,
    form_fields::{FormBody, FormField, FormFields, FormRefusal, Kind},
    record_card::{RecordCard, RecordList},
};
use crate::{
    addresses::Said,
    api::{AccountAction, ApiKey, KeySecret},
    app::url,
    auth::Viewer,
    security::{Draft, Place, SecurityInput, SecurityScreen},
    text::{Pilot, SecurityMsg},
};

/// The names form: a refused update draws it again.
#[derive(Id, Clone, Copy)]
pub struct UserFormId;

/// A new key's secret, which Copy copies.
#[derive(Id)]
pub struct SecretId;

/// The page.
#[component(css)]
pub fn SecurityPage<'a>(t: SecurityMsg, p: Pilot, viewer: &'a Viewer, screen: &'a SecurityScreen) -> impl Render {
    let user = &screen.user;
    let methods = if user.auth_methods.is_empty() {
        p.account_pages_security_no_methods().to_owned()
    } else {
        user.auth_methods.iter().map(|method| sign_in_method(p, method)).collect::<Vec<_>>().join(", ")
    };
    // The secret's own panel says what a new one is, and a lost one is all there is to say.
    let said = match &screen.secret {
        KeySecret::Issued { .. } => None,
        KeySecret::Unrecoverable => Some((platform::ui::alert::AlertVariant::Warning, p.account_pages_security_secret_lost())),
        KeySecret::None => outcome(&screen.said, t, screen.refused),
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
                    <Fact name={p.account_pages_security_methods()} value={&methods} />
                </FactList>
                <RecordActions>
                    <a class={outline()} href={url::Sessions::default()}>{p.account_pages_security_sessions()}</a>
                </RecordActions>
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
        <section class={(StackStart { gap: Gap::Md }, Reveal)} aria-labelledby="secret-title" tabindex="-1" autofocus>
            <h2 id="secret-title" class={RevealTitle}>{p.account_pages_security_secret()}</h2>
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
                    <AskFirst id={&replace} label={p.account_pages_security_replace()} removes={false} />
                    <AskFirst id={&revoke} label={p.account_pages_security_revoke()} removes={true} />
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

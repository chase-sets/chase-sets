//! What an account's own pages share (its profile, security, sign-ins, team, agreements and addresses):
//! the header with the way back, what the last change did, a record's facts and its actions, the
//! question asked before something is taken away, and the words for a role, a way to sign in and a moment.
use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
    view::AttrValue,
};
use platform::{
    buttons::{destructive, ghost, outline},
    section::PageHeader,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
    },
};

use super::account_home_page::humanized;
use crate::{
    addresses::Said,
    app::{ACCOUNTS_VIEW, url},
    auth::Viewer,
    text::{AccountHomeMsg, AddressesMsg, ConsentsMsg, Pilot, SecurityMsg, TeamMsg},
};

/// The page's title and what it is for, with the way `back` beside it.
#[component(css)]
pub fn AccountHeader<'a>(p: Pilot, title: &'a str, description: &'a str, back: Option<(String, &'a str)>) -> impl Render {
    html! {
        <div class={Header}>
            <PageHeader eyebrow={p.account_pages_eyebrow()} title={title} description={description} />
            if let Some((href, label)) = &back {
                <a class={outline()} href={href}>{*label}</a>
            }
        </div>
    }
}

/// The way back to the account's own page, for who may open it.
pub fn to_account(viewer: &Viewer, p: Pilot) -> Option<(String, &'static str)> {
    viewer.actor.can(ACCOUNTS_VIEW).then(|| (url::AccountHome::default().href(), p.account_pages_back()))
}

/// The words each page's catalog has for what came of a change.
pub trait ChangeWords: Copy {
    fn saved(self) -> &'static str;
    fn not_saved(self) -> &'static str;
    fn not_found(self) -> &'static str;
    fn conflict(self) -> &'static str;
    fn unconfirmed(self) -> &'static str;
    fn denied(self) -> &'static str;
}

macro_rules! change_words {
    ($($words:ty),+) => {$(
        impl ChangeWords for $words {
            fn saved(self) -> &'static str { self.manage_state_succeeded() }
            fn not_saved(self) -> &'static str { self.manage_state_failed_safe() }
            fn not_found(self) -> &'static str { self.manage_state_not_found() }
            fn conflict(self) -> &'static str { self.manage_state_conflict() }
            fn unconfirmed(self) -> &'static str { self.manage_state_ambiguous() }
            fn denied(self) -> &'static str { self.manage_state_route_denied() }
        }
    )+};
}
change_words!(AddressesMsg, AccountHomeMsg, SecurityMsg, TeamMsg, ConsentsMsg);

/// What came of the last change, in a tone and words. `refused` is a refusal's own words, when it has
/// better ones than that nothing was changed.
pub fn outcome<W: ChangeWords>(said: &Said, words: W, refused: Option<&'static str>) -> Option<(AlertVariant, &'static str)> {
    Some(match said {
        Said::Editing => return None,
        Said::Saved => (AlertVariant::Success, words.saved()),
        Said::NotSaved => (AlertVariant::Destructive, refused.unwrap_or(words.not_saved())),
        Said::NotFound => (AlertVariant::Warning, words.not_found()),
        Said::Conflict => (AlertVariant::Warning, words.conflict()),
        Said::Unconfirmed { .. } => (AlertVariant::Warning, words.unconfirmed()),
        Said::Denied => (AlertVariant::Destructive, words.denied()),
    })
}

/// What the last change did, read first when the page comes back from one, with `again` to ask about one
/// that is not confirmed. `pending` says the page still shows what was there before it.
#[component(css = AccountHeader)]
pub fn LastWrite<'a>(
    p: Pilot,
    outcome: Option<(AlertVariant, &'a str)>,
    again: Option<String>,
    pending: Option<&'a str>,
) -> impl Render {
    html! {
        if let Some((variant, text)) = outcome {
            <div class={Status} tabindex="-1" autofocus>
                <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
                    <strong>{text}</strong>
                    if let Some(again) = &again {
                        <p><a href={again}>{p.addresses_check()}</a></p>
                    }
                </Alert>
            </div>
        }
        if let Some(pending) = pending {
            <div class={Status}>
                <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}><p>{pending}</p></Alert>
            </div>
        }
    }
}

/// What is known about a record, each fact under its name.
#[component(css = AccountHeader)]
pub fn FactList<C: Render>(children: C) -> impl Render {
    html! { <dl class={Facts}>{children}</dl> }
}

#[component(css = AccountHeader)]
pub fn Fact<'a>(name: &'a str, value: &'a str) -> impl Render {
    html! {
        <div class={FactRow}>
            <dt>{name}</dt>
            <dd>{value}</dd>
        </div>
    }
}

/// A fact whose value is long (an email address, a list of names): it takes the list's whole row, so it
/// is not broken in the middle to fit a column.
#[component(css = AccountHeader)]
pub fn WideFact<'a>(name: &'a str, value: &'a str) -> impl Render {
    html! {
        <div class={(FactRow, FactWide)}>
            <dt>{name}</dt>
            <dd>{value}</dd>
        </div>
    }
}

/// What can be done with a record, side by side where it fits.
#[component(css = AccountHeader)]
pub fn RecordActions<C: Render>(children: C) -> impl Render {
    html! { <div class={Actions}>{children}</div> }
}

/// The button that asks first: it opens the `ConfirmDialog` with the same `id`. One that `removes`
/// access or a record is the last of its record's actions, in the color of what cannot be undone,
/// quieter than the dialog's own button.
#[component(css = AccountHeader)]
pub fn AskFirst<'a>(id: &'a str, label: &'a str, removes: bool) -> impl Render {
    html! {
        <button class={(outline(), removes.then_some(Removes))} type="button" command="show-modal" commandfor={id}>
            {label}
        </button>
    }
}

/// The question asked before something is taken away. The form's hidden fields are its children, and it
/// is off while it is `held`: the same change is not confirmed yet.
#[component(css = AccountHeader)]
pub fn ConfirmDialog<'a, A: AttrValue, C: Render>(
    p: Pilot,
    id: &'a str,
    title: &'a str,
    text: &'a str,
    action: A,
    confirm: &'a str,
    held: bool,
    children: C,
) -> impl Render {
    let (title_id, text_id) = (format!("{id}-title"), format!("{id}-text"));
    html! {
        <dialog
            id={id}
            class={Dialog { size: DialogSize::Sm }}
            aria-labelledby={&title_id}
            aria-describedby={&text_id}
        >
            <div class={DialogHeader {}}><h2 id={&title_id}>{title}</h2></div>
            <p id={&text_id}>{text}</p>
            <form method="post" action={action}>
                {children}
                <div class={DialogFooter {}}>
                    <button class={ghost()} type="button" command="close" commandfor={id}>{p.addresses_cancel()}</button>
                    <button class={destructive()} type="submit" disabled={held}>{confirm}</button>
                </div>
            </form>
        </dialog>
    }
}

/// A role's name. One the pages do not know is shown as it reads.
pub fn role_name(p: Pilot, role: &str) -> String {
    let known = match role {
        "owner" => p.account_pages_role_owner(),
        "manager" => p.account_pages_role_manager(),
        "fulfillment" => p.account_pages_role_fulfillment(),
        "viewer" => p.account_pages_role_viewer(),
        "platform-admin" => p.account_pages_role_platform_admin(),
        _ => return humanized(role).unwrap_or_else(|| p.account_pages_role_unknown().to_owned()),
    };
    known.to_owned()
}

/// What a role may do in the account (Identity's role permissions).
pub fn role_does(p: Pilot, role: &str) -> Option<&'static str> {
    Some(match role {
        "owner" => p.account_pages_role_owner_does(),
        "manager" => p.account_pages_role_manager_does(),
        "fulfillment" => p.account_pages_role_fulfillment_does(),
        "viewer" => p.account_pages_role_viewer_does(),
        _ => return None,
    })
}

/// A way to sign in, in the words the sign-in page uses.
pub fn sign_in_method(p: Pilot, method: &str) -> String {
    let known = match method {
        "password" => p.account_pages_method_password(),
        "magic-link" => p.account_pages_method_email_link(),
        "passkey" => p.account_pages_method_passkey(),
        "sms-code" => p.account_pages_method_text_code(),
        "google" => p.account_pages_method_google(),
        "facebook" => p.account_pages_method_facebook(),
        "social-login" => p.account_pages_method_social(),
        _ => return humanized(method).unwrap_or_else(|| p.account_pages_method_unknown().to_owned()),
    };
    known.to_owned()
}

/// A day, or that it is not known.
pub fn day(p: Pilot, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| p.account_pages_date_unknown().to_owned(), |at| p.date(at, DateStyle::Medium).to_string())
}

/// A moment, or that it is not known.
pub fn moment(p: Pilot, at: &str) -> String {
    parse_timestamp(at).map_or_else(
        || p.account_pages_date_unknown().to_owned(),
        |at| p.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string(),
    )
}

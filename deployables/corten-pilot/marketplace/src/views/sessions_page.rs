//! Where the user is signed in (Auth's `SessionListPage` and `SessionDetailPage`). The list: a card per
//! sign-in, this browser's first, each with how and until when, and Sign out (a dialog that asks
//! first) for the others; then the way to past ones, and the pages. A sign-in's page: what the last
//! write did, its facts, Sign out, and Switch account while it has another account to switch to.
use corten::prelude::*;
use platform::{
    buttons::outline,
    section::Section,
    ui::{
        alert::AlertVariant,
        badge::{Badge, BadgeEmphasis, BadgeTone},
        empty_state::EmptyState,
        field::Field,
        select::Select,
        stack::{Gap, Stack},
    },
};

use super::{
    account_frame::{
        AccountHeader, AskFirst, ConfirmDialog, Fact, FactList, LastWrite, RecordActions, WideFact, moment, sign_in_method,
        to_account,
    },
    account_home_page::humanized,
    pager::Pager,
    record_card::{RecordCard, RecordList},
};
use crate::{
    api::SessionRecord,
    app::url,
    auth::Viewer,
    clock::Clock,
    sessions::{ListScreen, Place, Said, SessionScreen, SwitchInput},
    text::Pilot,
};

/// Switch account's choice.
#[derive(Id, Clone, Copy)]
pub struct SwitchToId;

/// A sign-in's name: the day and time it started, which is all that tells two of them apart (Auth
/// records no browser or device).
fn started(clock: Clock, p: Pilot, session: &SessionRecord) -> String {
    match &session.started_at {
        Some(at) => p.account_pages_sessions_started(&clock.recorded_moment(at)).to_string(),
        None => p.account_pages_sessions_unknown_start().to_owned(),
    }
}

fn is_this_one(viewer: &Viewer, session: &SessionRecord) -> bool {
    !session.session_id.is_empty() && session.session_id == viewer.actor.session_id
}

/// That it is the browser being used, else what became of it. One that is only signed in says so
/// where `every` sign-in is listed.
#[component(css = SessionsPage)]
fn StatusBadge<'a>(p: Pilot, session: &'a SessionRecord, this: bool, every: bool) -> impl Render {
    let status = session.status.as_str();
    let shown = match status {
        _ if this => Some((BadgeTone::Info, p.account_pages_sessions_this().to_owned())),
        "active" => every.then(|| (BadgeTone::Success, p.account_pages_sessions_status_active().to_owned())),
        "revoked" => Some((BadgeTone::Neutral, p.account_pages_sessions_status_revoked().to_owned())),
        "expired" => Some((BadgeTone::Neutral, p.account_pages_sessions_status_expired().to_owned())),
        other => humanized(other).map(|word| (BadgeTone::Neutral, word)),
    };
    html! {
        if let Some((tone, word)) = shown {
            <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{word}</span>
        }
    }
}

/// How, for which account and until when, and whose it is when it is not the reader's own (Auth lists
/// everyone's to an administrator).
#[component(css = SessionsPage)]
fn SessionFacts<'a>(p: Pilot, clock: Clock, viewer: &'a Viewer, session: &'a SessionRecord) -> impl Render {
    let until = match session.status.as_str() {
        "active" => Some((p.account_pages_sessions_until(), clock.recorded_moment(&session.expires_at))),
        "expired" => Some((p.account_pages_sessions_ended(), clock.recorded_moment(&session.expires_at))),
        _ => None,
    };
    html! {
        <FactList>
            if session.user_id != viewer.actor.user_id {
                <Fact name={p.account_pages_sessions_person()} value={session.user()} />
            }
            <Fact name={p.account_pages_sessions_method()} value={&sign_in_method(p, &session.authentication_method)} />
            <Fact name={p.account_pages_sessions_account()} value={session.account()} />
            if let Some((name, at)) = &until {
                <WideFact name={name} value={at} />
            }
        </FactList>
    }
}

/// Sign out and the dialog that asks first.
#[component(css = SessionsPage)]
fn SignOutDialog<'a>(p: Pilot, dialog: &'a str, session: &'a str) -> impl Render {
    html! {
        <ConfirmDialog
            p={p}
            id={dialog}
            title={p.account_pages_sessions_sign_out_title()}
            text={p.account_pages_sessions_sign_out_text()}
            action={url::SessionRevoke { id: session }}
            confirm={p.account_pages_sessions_sign_out()}
            held={false}
        >
            {()}
        </ConfirmDialog>
    }
}

/// The list.
#[component(css)]
pub fn SessionsPage<'a>(p: Pilot, clock: Clock, viewer: &'a Viewer, screen: &'a ListScreen) -> impl Render {
    let (title, other) = if screen.now() {
        (p.account_pages_sessions_now(), p.account_pages_sessions_show_all())
    } else {
        (p.account_pages_sessions_all(), p.account_pages_sessions_show_now())
    };
    html! {
        <AccountHeader
            p={p}
            title={p.account_pages_sessions_title()}
            description={p.account_pages_sessions_about()}
            back={to_account(viewer, p)}
        />
        if screen.sessions.is_empty() {
            // A page past the end is empty while others are not.
            <EmptyState
                title={if screen.paged() { p.account_pages_sessions_none_here() } else { p.account_pages_sessions_none() }}
            >
                <a class={outline()} href={&screen.other_href()}>{other}</a>
            </EmptyState>
        } else {
            <RecordList id="sign-ins" title={title} about={None}>
                for session in &screen.sessions {
                    <SessionCard p={p} clock={clock} viewer={viewer} session={session} every={!screen.now()} />
                }
            </RecordList>
            <p><a class={outline()} href={&screen.other_href()}>{other}</a></p>
        }
        if screen.paged() {
            <Pager p={p} page={screen.page().0} pages={screen.page().1} href={|page| screen.page_href(page)} />
        }
    }
}

/// A sign-in in the list.
#[component(css = SessionsPage)]
fn SessionCard<'a>(p: Pilot, clock: Clock, viewer: &'a Viewer, session: &'a SessionRecord, every: bool) -> impl Render {
    let id = session.session_id.as_str();
    let this = is_this_one(viewer, session);
    let active = session.status == "active";
    let dialog = format!("sign-out-dialog-{id}");
    html! {
        <RecordCard
            name={started(clock, p, session)}
            retired={!active}
            badges={html! { <StatusBadge p={p} session={session} this={this} every={every} /> }}
        >
            <SessionFacts p={p} clock={clock} viewer={viewer} session={session} />
            <RecordActions>
                <a class={outline()} href={url::SessionPage { id, place: Place::default() }}>{p.account_pages_details()}</a>
                if active && !this {
                    <AskFirst id={&dialog} label={p.account_pages_sessions_sign_out()} removes={true} />
                }
            </RecordActions>
            if active && !this {
                <SignOutDialog p={p} dialog={&dialog} session={id} />
            }
        </RecordCard>
    }
}

/// A sign-in's page.
#[component(css = SessionsPage)]
pub fn SessionPage<'a>(p: Pilot, clock: Clock, viewer: &'a Viewer, screen: &'a SessionScreen) -> impl Render {
    let s = &screen.session;
    let id = s.session_id.as_str();
    let this = is_this_one(viewer, s);
    let active = s.status == "active";
    let others: Vec<&str> = s.others().collect();
    let outcome = screen.said.map(|said| match said {
        Said::Revoked => (AlertVariant::Success, p.sessions_revoked()),
        Said::Switched => (AlertVariant::Success, p.sessions_switched()),
        Said::NotActive => (AlertVariant::Warning, p.sessions_not_active()),
        Said::SwitchRefused => (AlertVariant::Destructive, p.sessions_switch_refused()),
        Said::Failed => (AlertVariant::Warning, p.sessions_failed()),
    });
    let about = if this { p.account_pages_sessions_this_about() } else { p.account_pages_sessions_detail_about() };
    let f = SwitchInput::FIELDS;
    let dialog = "sign-out-dialog";
    html! {
        <AccountHeader
            p={p}
            title={p.account_pages_sessions_detail()}
            description={about}
            back={Some((url::Sessions::default().href(), p.account_pages_sessions_back()))}
        />
        <LastWrite p={p} outcome={outcome} again={None} pending={screen.pending.then(|| p.sessions_pending())} />
        <Section title={&started(clock, p, s)}>
            <div class={Stack { gap: Gap::Md }}>
                <p><StatusBadge p={p} session={s} this={this} every={true} /></p>
                <SessionFacts p={p} clock={clock} viewer={viewer} session={s} />
                if active && !this {
                    <RecordActions>
                        <AskFirst id={dialog} label={p.account_pages_sessions_sign_out()} removes={true} />
                    </RecordActions>
                    <SignOutDialog p={p} dialog={dialog} session={id} />
                }
            </div>
        </Section>
        if active && !others.is_empty() {
            <Section title={p.account_pages_sessions_switch()}>
                <form class={(Stack { gap: Gap::Md }, Switch)} method="post" action={url::SessionSwitch { id }}>
                    <p>{p.account_pages_sessions_switch_about()}</p>
                    <Field id={SwitchToId} label={p.account_pages_sessions_switch_to()} hint="" error="">
                        <select id={SwitchToId} class={Select {}} name={f.account_id} required>
                            for other in &others {
                                <option value={*other}>{*other}</option>
                            }
                        </select>
                    </Field>
                    <RecordActions>
                        <button class={outline()} type="submit">{p.account_pages_sessions_switch()}</button>
                    </RecordActions>
                </form>
            </Section>
        }
    }
}

//! Payout setup: where it stands with the one thing to do next, Check again, Stripe's messages about
//! the account, what is still needed, Stripe's form, what is needed later and the setup's progress.
//!
//! The page needs no script but Stripe's: Check again is a form and Try again a link to the page.
//! Stripe's components (`ConnectSurface`, `connect_surface.js`) say they are loading, then show
//! Stripe's form, or why it could not load; its messages load without a word and say only when they
//! could not. One column at every width, as wide as Stripe's form reads well.
use std::time::SystemTime;

use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::ui::{
    alert::{Alert, AlertEmphasis, AlertVariant},
    badge::{Badge, BadgeEmphasis, BadgeTone},
    button::{Button, ButtonSize, ButtonVariant},
};

use crate::{
    api::{ConnectSession, RequirementGroup, SetupStep},
    app::url,
    payout_setup::{Mode, Place, REFRESH, SetupForm, SetupScreen, Which, deadline},
    text::{MoneyMsg, Pilot},
};

fn date_time(t: MoneyMsg, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| at.to_owned(), |at| t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string())
}

/// What the page's one status says, and the link that goes with it.
struct Standing {
    variant: AlertVariant,
    title: &'static str,
    note: &'static str,
    next: Next,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Next {
    /// Setup is done, so the seller can request a payout.
    Payout,
    /// Only support can move it on.
    Support,
    /// Nothing to press: the form below, or waiting for Stripe.
    Nothing,
}

/// The words for Settlement's status and next step. Words that point to the form below are only for
/// a page that shows it.
fn standing(p: Pilot, screen: &SetupScreen) -> Standing {
    let readiness = &screen.readiness;
    let of = |variant, title, note, next| Standing { variant, title, note, next };
    let paused = |note, next| of(AlertVariant::Warning, p.payout_account_paused_title(), note, next);
    let ours = || of(AlertVariant::Warning, p.payout_account_ours_title(), p.payout_account_ours_note(), Next::Support);
    if readiness.status == "ready" {
        return of(AlertVariant::Success, p.payout_account_ready_title(), p.payout_account_ready_note(), Next::Payout);
    }
    match readiness.next_step.as_str() {
        "restricted_review" => paused(p.payout_account_paused_review(), Next::Nothing),
        "restricted_rejected" => {
            of(AlertVariant::Destructive, p.payout_account_rejected_title(), p.payout_account_rejected_note(), Next::Support)
        }
        "restricted_paused" => paused(p.payout_account_paused_paused(), Next::Support),
        "provider_review" => {
            of(AlertVariant::Info, p.payout_account_reviewing_title(), p.payout_account_reviewing_note(), Next::Nothing)
        }
        _ if !screen.offers_provider => ours(),
        "platform_review" => ours(),
        "restricted_past_due" => paused(p.payout_account_paused_overdue(), Next::Nothing),
        "restricted" => paused(p.payout_account_paused_other(), Next::Nothing),
        _ if readiness.status == "not-started" => {
            of(AlertVariant::Info, p.payout_account_start_title(), p.payout_account_start_note(), Next::Nothing)
        }
        "add_destination" => {
            of(AlertVariant::Info, p.payout_account_destination_title(), p.payout_account_destination_note(), Next::Nothing)
        }
        _ => of(AlertVariant::Info, p.payout_account_unfinished_title(), p.payout_account_unfinished_note(), Next::Nothing),
    }
}

/// A requirement group's name and what to do about it.
fn group(p: Pilot, id: &str) -> (&'static str, &'static str) {
    match id {
        "payout-account" => (p.payout_account_group_account(), p.payout_account_group_account_do()),
        "identity-and-business" => (p.payout_account_group_identity(), p.payout_account_group_identity_do()),
        "account-agreement" => (p.payout_account_group_agreement(), p.payout_account_group_agreement_do()),
        "platform-review" => (p.payout_account_group_ours(), p.payout_account_group_ours_do()),
        _ => (p.payout_account_group_verification(), p.payout_account_group_verification_do()),
    }
}

/// A step's name and where it is. The two approvals are Stripe's to give, so they are never the
/// seller's to do; starting is done once anything else has a state.
fn step(p: Pilot, step: &SetupStep) -> (String, &'static str, BadgeTone) {
    let (label, theirs) = match step.id.as_str() {
        "payout-setup" => (p.payout_account_steps_start(), false),
        "identity-and-business" => (p.payout_account_steps_identity(), false),
        "transfer-capability" => (p.payout_account_steps_transfers(), true),
        "payout-capability" => (p.payout_account_steps_payouts(), true),
        "payout-destination" => (p.payout_account_steps_destination(), false),
        _ => ("", false),
    };
    let label = if label.is_empty() { step.label.clone() } else { label.to_owned() };
    let (words, tone) = match step.status.as_str() {
        "ready" => (p.payout_account_steps_done(), BadgeTone::Success),
        "pending" if step.id == "payout-setup" => (p.payout_account_steps_done(), BadgeTone::Success),
        "pending" => (p.payout_account_steps_checking(), BadgeTone::Primary),
        "needs-attention" if theirs => (p.payout_account_steps_not_yet(), BadgeTone::Neutral),
        "needs-attention" => (p.payout_account_steps_to_do(), BadgeTone::Warning),
        _ => (p.payout_account_steps_not_started(), BadgeTone::Neutral),
    };
    (label, words, tone)
}

/// The page.
#[component(css)]
pub fn PayoutSetupPage<'a>(t: MoneyMsg, p: Pilot, screen: &'a SetupScreen) -> impl Render {
    let readiness = &screen.readiness;
    let standing = standing(p, screen);
    let started = !matches!(readiness.status.as_str(), "ready" | "not-started");
    let needed: &[RequirementGroup] = if started { &screen.progress.missing_requirement_groups } else { &[] };
    let later = &screen.progress.advisory_requirement_groups;
    let steps = &screen.progress.steps;
    let progress = started && steps.iter().any(|s| s.status != "ready");
    let here = url::PayoutSetup { place: Place::of(screen.mode, screen.return_to.clone()) };
    let (other, other_words, mode, form) = match screen.mode {
        Mode::Management => (Mode::Setup, p.payout_account_back_to_setup(), "management", p.payout_account_form_change()),
        Mode::Setup => (Mode::Management, p.payout_account_change(), "setup", p.payout_account_form_setup()),
    };
    let (checked, check) = readiness.updated_at.as_deref().map_or_else(
        || (p.payout_account_never_checked().to_owned(), p.payout_account_check_now()),
        |at| (p.payout_account_last_checked(&date_time(t, at)).to_string(), p.payout_account_check_again()),
    );
    let f = SetupForm::FIELDS;
    html! {
        <header class={Header}>
            <div class={Tight}>
                <h1 class={Title}>{p.payout_account_title()}</h1>
                <p class={Muted}>{p.payout_account_description()}</p>
            </div>
            <p class={Row}>
                if screen.has_provider {
                    <a
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                        href={url::PayoutSetup { place: Place::of(other, screen.return_to.clone()) }}
                    >
                        {other_words}
                    </a>
                }
                <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::Money::default()}>
                    {p.payout_account_back()}
                </a>
            </p>
        </header>
        <div class={Page}>
            if let Some(error) = &screen.error {
                <div tabindex="-1" autofocus>
                    <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.payout_account_check_failed()}</strong>
                        <p>{error}</p>
                    </Alert>
                </div>
            }
            <div class={Part} data-payout-standing={&readiness.next_step}>
                <Alert variant={standing.variant} emphasis={AlertEmphasis::Soft}>
                    <strong>{standing.title}</strong>
                    <p>{standing.note}</p>
                    match standing.next {
                        Next::Payout => {
                            <p class={Row}>
                                <a
                                    class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                                    href={url::Money::default()}
                                >
                                    {p.payout_account_ready_action()}
                                </a>
                            </p>
                        }
                        Next::Support => {
                            <p class={Row}>
                                <a
                                    class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                                    href={url::SupportList::default()}
                                >
                                    {p.payout_account_support()}
                                </a>
                            </p>
                        }
                        Next::Nothing => {}
                    }
                </Alert>
                <div class={Row}>
                    <p class={Muted}>
                        if screen.refreshed {
                            {p.payout_account_checked_now()}" "
                        }
                        {&checked}
                    </p>
                    <form method="post" action={&here}>
                        <input type="hidden" name={f.intent} value={REFRESH}>
                        <input type="hidden" name={f.mode} value={mode}>
                        <button
                            type="submit"
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                            id="payout-refresh"
                        >
                            {check}
                        </button>
                    </form>
                    if screen.offers_support && standing.next != Next::Support {
                        <a
                            class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                            href={url::SupportList::default()}
                        >
                            {p.payout_account_support()}
                        </a>
                    }
                </div>
                if screen.has_provider && screen.publishable_key.is_some() {
                    <ConnectSurface
                        p={p}
                        which={Which::of(ConnectSession::Notifications)}
                        key={screen.publishable_key.as_deref()}
                        retry={None}
                        label={p.payout_account_messages_label()}
                    />
                }
            </div>
            if !needed.is_empty() {
                <section class={Part} aria-labelledby="payout-needed-title">
                    <h2 id="payout-needed-title" class={PartTitle}>{p.payout_account_needed_title()}</h2>
                    if let Some((at, passed)) = deadline(readiness, SystemTime::now()) {
                        let at = date_time(t, at);
                        <p class={Strong}>
                            if passed {
                                {p.payout_account_needed_deadline_passed(&at)}
                            } else {
                                {p.payout_account_needed_deadline(&at)}
                            }
                        </p>
                    }
                    <Groups p={p} groups={needed} />
                </section>
            }
            if screen.offers_provider {
                <section class={Part} aria-labelledby="payout-provider-title">
                    <h2 id="payout-provider-title" class={PartTitle}>{form}</h2>
                    <ConnectSurface
                        p={p}
                        which={Which::of(screen.mode.session())}
                        key={screen.publishable_key.as_deref()}
                        retry={Some(&here)}
                        label={form}
                    />
                </section>
            }
            if !later.is_empty() {
                <section class={Part} aria-labelledby="payout-later-title">
                    <h2 id="payout-later-title" class={PartTitle}>{p.payout_account_needed_later()}</h2>
                    <p class={Muted}>{p.payout_account_needed_later_note()}</p>
                    <Groups p={p} groups={later} />
                </section>
            }
            if progress {
                <section class={Part} aria-labelledby="payout-steps-title">
                    <h2 id="payout-steps-title" class={PartTitle}>{p.payout_account_steps_title()}</h2>
                    <ol class={List}>
                        for s in steps {
                            let (label, words, tone) = step(p, s);
                            <li class={(Item, Line)}>
                                <span>{label}</span>
                                " "
                                <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{words}</span>
                            </li>
                        }
                    </ol>
                </section>
            }
        </div>
    }
}

/// What Stripe or Chase Sets asks for, each with what to do about it.
#[component(css = PayoutSetupPage)]
fn Groups<'a>(p: Pilot, groups: &'a [RequirementGroup]) -> impl Render {
    html! {
        <ul class={List}>
            for g in groups {
                <li class={Item} data-requirement={&g.id}>
                    <p class={Strong}>{group(p, &g.id).0}</p>
                    <p class={Muted}>{group(p, &g.id).1}</p>
                </li>
            }
        </ul>
    }
}

/// Stripe's component for `which`: the place Stripe's form joins, and why it could not load. The
/// setup form (one with `retry`) says it is loading, asks the seller to sign in again when
/// Settlement wants to know it is them, and offers Try again and support; without a key it says it
/// is not available, and without a script that Stripe's form needs one. Stripe's messages are
/// extra, so they say one quiet line, whatever went wrong.
#[component(css = PayoutSetupPage, js)]
pub fn ConnectSurface<'a>(
    p: Pilot,
    which: Which,
    key: Option<&'a str>,
    retry: Option<&'a url::PayoutSetup>,
    label: &'a str,
) -> impl Render {
    let session = url::PayoutSetupSession { which: which.clone() };
    let (loading, error, error_text, step_up, step_up_text) = refs();
    let parts = js::Parts { loading, error, error_text, step_up, step_up_text };
    let session = session.href();
    let (could_not_load, no_session) = (p.payout_account_form_failed_note(), p.payout_account_form_no_session());
    let back = retry.map(|r| url::SignIn { ask: crate::sign_in::Ask::back_to(&r.href()) });
    html! {
        <div class={Provider}>
            match key {
                Some(key) => {
                    <p ref={loading} class={Muted} role="status" hidden={retry.is_none()}>{p.payout_account_form_loading()}</p>
                    if retry.is_some() {
                        <noscript><p class={Muted}>{p.payout_account_form_no_script()}</p></noscript>
                    }
                    <div ref={error} hidden>
                        <Trouble p={p} title={p.payout_account_form_failed()} retry={retry} sign_in={None}>
                            <p ref={error_text} hidden={retry.is_none()}></p>
                        </Trouble>
                    </div>
                    <div ref={step_up} hidden>
                        <Trouble p={p} title={p.payout_account_form_confirm()} retry={retry} sign_in={back.as_ref()}>
                            <p ref={step_up_text} hidden={retry.is_none()}>{p.payout_account_form_confirm_note()}</p>
                        </Trouble>
                    </div>
                    <div
                        class={Surface}
                        role="group"
                        aria-label={label}
                        on:connect={js::mount(target, parts, key, &session, could_not_load, no_session, signal)}
                    ></div>
                }
                None => {
                    <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.payout_account_form_failed()}</strong>
                        <p>{p.payout_account_form_not_configured()}</p>
                    </Alert>
                }
            }
        </div>
    }
}

/// Why Stripe's component is not on the page, around the reason the script writes: for the form its
/// title and the way on (sign in, or try again and support), for Stripe's messages one quiet line.
#[component(css = PayoutSetupPage)]
fn Trouble<'a, C: Render>(
    p: Pilot,
    title: &'a str,
    retry: Option<&'a url::PayoutSetup>,
    sign_in: Option<&'a url::SignIn>,
    children: C,
) -> impl Render {
    html! {
        match retry {
            Some(retry) => {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{title}</strong>
                    {children}
                    <p class={Row}>
                        if let Some(sign_in) = sign_in {
                            <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={sign_in}>
                                {p.payout_account_form_sign_in()}
                            </a>
                        } else {
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={retry}>
                                {p.payout_account_try_again()}
                            </a>
                            <a
                                class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                                href={url::SupportList::default()}
                            >
                                {p.payout_account_support()}
                            </a>
                        }
                    </p>
                </Alert>
            }
            None => {
                <p class={Muted}>{p.payout_account_messages_failed()}</p>
                {children}
            }
        }
    }
}

/// An account that may not set up payouts, with the two ways on.
#[component(css = PayoutSetupPage)]
pub fn PayoutSetupAccessRequired<'a>(p: Pilot, back: &'a str) -> impl Render {
    let sign_in = url::SignIn { ask: crate::sign_in::Ask::back_to(back) };
    html! {
        <header class={Tight}>
            <h1 class={Title}>{p.payout_account_access_title()}</h1>
            <p class={Muted}>{p.payout_account_access_note()}</p>
        </header>
        <p class={(Row, Ways)}>
            <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={&sign_in}>
                {p.payout_account_access_switch()}
            </a>
            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={url::AccountHome::default()}>
                {p.payout_account_access_view()}
            </a>
        </p>
    }
}

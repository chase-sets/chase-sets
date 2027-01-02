//! The user's agreements (Identity's `ConsentHistoryPage`): what the last withdrawal did, then each
//! policy they agreed to, a card each, with when, which version, the current policy to read, and
//! Withdraw (a dialog that asks first) while the agreement is the one in force.
use corten::prelude::*;
use platform::{
    buttons::{outline, primary},
    ui::{
        alert::AlertVariant,
        badge::{Badge, BadgeEmphasis, BadgeTone},
        checkbox::Checkbox,
        empty_state::EmptyState,
    },
};

use super::{
    account_frame::{AccountHeader, AskFirst, ConfirmDialog, Fact, FactList, LastWrite, RecordActions, outcome, to_account},
    account_home_page::humanized,
    on_public,
    record_card::{RecordCard, RecordList},
};
use crate::{
    addresses::Said,
    api::{AccountAction, Agreement, Consent},
    app::url,
    auth::Viewer,
    clock::Clock,
    consents::{ConsentInput, ConsentsScreen, Place},
    registration_consent::Policy,
    text::{ConsentsMsg, Pilot},
};

/// A policy's name and where its current text is.
fn policy(t: ConsentsMsg, p: Pilot, key: &str) -> (String, Option<String>) {
    let Some(policy) = Policy::of(key) else {
        return (humanized(key).unwrap_or_else(|| p.account_pages_agreements_unknown().to_owned()), None);
    };
    let href = match policy {
        Policy::Terms => "/terms",
        Policy::Privacy => "/privacy",
        Policy::SellerAgreement => "/seller-agreement",
        Policy::PaymentsTerms => "/payments-terms",
    };
    (policy.name(t).to_owned(), Some(on_public(href)))
}

/// The page.
#[component]
pub fn ConsentsPage<'a>(t: ConsentsMsg, p: Pilot, clock: Clock, viewer: &'a Viewer, screen: &'a ConsentsScreen) -> impl Render {
    let again = match &screen.said {
        Said::Unconfirmed { attempt, target, .. } => Some(
            url::Consents { place: Place { check: Some(attempt.clone()), target: target.clone(), ..Place::default() } }.href(),
        ),
        _ => None,
    };
    let needs_review = screen.agreements.iter().any(|item| !item.accepted);
    let result = if screen.agreed {
        Some((AlertVariant::Success, p.account_pages_agreements_saved()))
    } else {
        outcome(&screen.said, t, screen.refused)
    };
    html! {
        <AccountHeader
            p={p}
            title={p.account_pages_agreements_title()}
            description={p.account_pages_agreements_about()}
            back={to_account(viewer, p)}
        />
        <LastWrite
            p={p}
            outcome={result}
            again={again}
            pending={screen.pending.then(|| p.account_pages_agreements_pending())}
        />
        if screen.review_unavailable {
            <p role="alert">{p.account_pages_agreements_unavailable()}</p>
        } else if needs_review {
            <RecordList id="review-agreements" title={p.account_pages_agreements_review()} about={None}>
                for item in screen.agreements.iter().filter(|item| !item.accepted) {
                    <Review t={t} p={p} item={item} back={screen.back.as_deref()} />
                }
            </RecordList>
        }
        if screen.consents.is_empty() && !needs_review && !screen.pending && !screen.review_unavailable {
            <EmptyState
                title={if screen.agreements.is_empty() {p.account_pages_agreements_none()} else {p.account_pages_agreements_complete()}}
            >
                {()}
            </EmptyState>
        } else if !screen.consents.is_empty() {
            <RecordList id="agreements" title={p.account_pages_agreements_list()} about={None}>
                for consent in &screen.consents {
                    <AgreementCard
                        t={t}
                        p={p}
                        clock={clock}
                        consent={consent}
                        screen={screen}
                        account={&viewer.actor.account_id}
                    />
                }
            </RecordList>
        }
    }
}

#[component]
fn Review<'a>(t: ConsentsMsg, p: Pilot, item: &'a Agreement, back: Option<&'a str>) -> impl Render {
    let f = ConsentInput::FIELDS;
    let (name, href) = policy(t, p, &item.policy_key);
    let confirm = p.account_pages_agreements_confirm(&name).to_string();
    let read = p.account_pages_agreements_open(&name).to_string();
    let about = match Policy::of(&item.policy_key) {
        Some(Policy::Terms) => p.account_pages_agreements_terms(),
        Some(Policy::Privacy) => p.account_pages_agreements_privacy(),
        Some(Policy::SellerAgreement) => p.account_pages_agreements_seller(),
        Some(Policy::PaymentsTerms) => p.account_pages_agreements_payments(),
        None => p.account_pages_agreements_unknown(),
    };
    html! {
        <RecordCard name={name} retired={false} badges={&item.version}>
            <p>{about}</p>
            if item.other_account {
                <p>{p.account_pages_agreements_other_account()}</p>
            }
            if let Some(href) = &href {
                <p><a class={outline()} href={href}>{read}</a></p>
                if item.can_accept {
                    <form method="post" action={url::Consents::default()}>
                        <input type="hidden" name={f.intent} value="agree">
                        <input type="hidden" name={f.policy_key} value={&item.policy_key}>
                        <input type="hidden" name={f.version} value={&item.version}>
                        <input type="hidden" name={f.fingerprint} value={&item.content_fingerprint}>
                        <input type="hidden" name={f.revision} value={&item.revision}>
                        if let Some(back) = back {
                            <input type="hidden" name={f.back} value={back}>
                        }
                        <RecordActions>
                            <Checkbox label={&confirm}>
                                <input type="checkbox" name={f.agree} value="yes" required>
                            </Checkbox>
                            <button class={primary()} type="submit">{p.account_pages_agreements_save()}</button>
                        </RecordActions>
                    </form>
                } else {
                    <p>
                        {if matches!(item.policy_key.as_str(), "seller-agreement"|"payments-terms") {p.account_pages_agreements_owner()} else {p.account_pages_agreements_person()}}
                    </p>
                }
            }
        </RecordCard>
    }
}

/// An agreement: the policy, whether it is in force, was withdrawn or was replaced by a later one,
/// when, and which version; the current policy to read, and Withdraw while it is in force.
#[component]
fn AgreementCard<'a>(
    t: ConsentsMsg,
    p: Pilot,
    clock: Clock,
    consent: &'a Consent,
    screen: &'a ConsentsScreen,
    account: &'a str,
) -> impl Render {
    let f = ConsentInput::FIELDS;
    let id = consent.consent_id.as_str();
    let (name, href) = policy(t, p, &consent.policy_key);
    let withdrawn = consent.status == "withdrawn";
    let in_force = consent.status == "recorded" && consent.is_current;
    let elsewhere = consent.subject_type == "user" && consent.account_id.as_deref().is_some_and(|id| id != account);
    let (tone, status) = match consent.status.as_str() {
        "recorded" if in_force && elsewhere => (BadgeTone::Neutral, p.account_pages_agreements_elsewhere().to_owned()),
        "recorded" if in_force => (BadgeTone::Success, p.account_pages_agreements_agreed().to_owned()),
        "recorded" => (BadgeTone::Neutral, p.account_pages_agreements_replaced().to_owned()),
        "withdrawn" => (BadgeTone::Neutral, p.account_pages_agreements_withdrawn().to_owned()),
        other => (BadgeTone::Neutral, humanized(other).unwrap_or_default()),
    };
    let badge = html! {
        if !status.is_empty() {
            <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{&status}</span>
        }
    };
    let ended = withdrawn.then(|| clock.recorded_day(consent.withdrawn_at.as_deref().unwrap_or(&consent.updated_at)));
    // A version that is not a plain token is not shown: it means nothing to the reader.
    let version = humanized(&consent.policy_version).map(|_| consent.policy_version.as_str());
    let title = p.account_pages_agreements_withdraw_title(&name).to_string();
    let dialog = format!("withdraw-consent-dialog-{id}");
    html! {
        <RecordCard name={name} retired={!in_force} badges={badge}>
            <FactList>
                <Fact name={p.account_pages_agreements_agreed_on()} value={&clock.recorded_day(&consent.recorded_at)} />
                if let Some(ended) = &ended {
                    <Fact name={p.account_pages_agreements_withdrawn_on()} value={ended} />
                }
                if let Some(version) = version {
                    <Fact name={p.account_pages_agreements_version()} value={version} />
                }
            </FactList>
            <RecordActions>
                if let Some(href) = &href {
                    <a class={outline()} href={href}>{p.account_pages_agreements_read()}</a>
                }
                if in_force && !elsewhere {
                    <AskFirst id={&dialog} label={p.account_pages_agreements_withdraw()} />
                }
            </RecordActions>
            if in_force && !elsewhere {
                <ConfirmDialog
                    p={p}
                    id={&dialog}
                    title={&title}
                    text={p.account_pages_agreements_withdraw_text()}
                    action={url::Consents::default()}
                    confirm={p.account_pages_agreements_withdraw()}
                    held={screen.said.holds(AccountAction::Withdraw, Some(id))}
                >
                    <input type="hidden" name={f.intent} value="withdraw">
                    <input type="hidden" name={f.consent_id} value={id}>
                    {SubmitKey::field(f.attempt)}
                </ConfirmDialog>
            }
        </RecordCard>
    }
}

//! The user's agreements (Identity's `ConsentHistoryPage`): what the last withdrawal did, then each
//! policy they agreed to, a card each, with when, which version, the current policy to read, and
//! Withdraw (a dialog that asks first) while the agreement is the one in force.
use corten::prelude::*;
use platform::{
    buttons::outline,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        empty_state::EmptyState,
    },
};

use super::{
    account_frame::{AccountHeader, AskFirst, ConfirmDialog, Fact, FactList, LastWrite, RecordActions, day, outcome, to_account},
    account_home_page::humanized,
    on_marketplace,
    record_card::{RecordCard, RecordList},
};
use crate::{
    addresses::Said,
    api::{AccountAction, Consent},
    app::url,
    auth::Viewer,
    clock::Clock,
    consents::{ConsentInput, ConsentsScreen, Place},
    text::{ConsentsMsg, Pilot},
};

/// A policy's name and where its current text is.
fn policy(t: ConsentsMsg, p: Pilot, key: &str) -> (String, Option<&'static str>) {
    let (name, path) = match key {
        "terms-of-service" => (t.policy_terms_of_service(), "/terms"),
        "privacy-policy" => (t.policy_privacy_policy(), "/privacy"),
        "seller-agreement" => (t.policy_seller_agreement(), "/seller-agreement"),
        "payments-terms" => (t.policy_payments_terms(), "/payments-terms"),
        _ => return (humanized(key).unwrap_or_else(|| p.account_pages_agreements_unknown().to_owned()), None),
    };
    (name.to_owned(), Some(path))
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
    html! {
        <AccountHeader
            p={p}
            title={p.account_pages_agreements_title()}
            description={p.account_pages_agreements_about()}
            back={to_account(viewer, p)}
        />
        <LastWrite
            p={p}
            outcome={outcome(&screen.said, t, screen.refused)}
            again={again}
            pending={screen.pending.then(|| p.account_pages_agreements_pending())}
        />
        if screen.consents.is_empty() {
            <EmptyState title={p.account_pages_agreements_none()}>{()}</EmptyState>
        } else {
            <RecordList id="agreements" title={p.account_pages_agreements_list()} about={None}>
                for consent in &screen.consents {
                    <AgreementCard t={t} p={p} clock={clock} consent={consent} said={&screen.said} />
                }
            </RecordList>
        }
    }
}

/// An agreement: the policy, whether it is in force, was withdrawn or was replaced by a later one,
/// when, and which version; the current policy to read, and Withdraw while it is in force.
#[component]
fn AgreementCard<'a>(t: ConsentsMsg, p: Pilot, clock: Clock, consent: &'a Consent, said: &'a Said) -> impl Render {
    let f = ConsentInput::FIELDS;
    let id = consent.consent_id.as_str();
    let (name, path) = policy(t, p, &consent.policy_key);
    let withdrawn = consent.status == "withdrawn";
    let in_force = consent.status == "recorded" && consent.is_current;
    let (tone, status) = match consent.status.as_str() {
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
                if let Some(path) = path {
                    <a class={outline()} href={&on_marketplace(path)}>{p.account_pages_agreements_read()}</a>
                }
                if in_force {
                    <AskFirst id={&dialog} label={p.account_pages_agreements_withdraw()} removes={true} />
                }
            </RecordActions>
            if in_force {
                <ConfirmDialog
                    p={p}
                    id={&dialog}
                    title={&title}
                    text={p.account_pages_agreements_withdraw_text()}
                    action={url::Consents::default()}
                    confirm={p.account_pages_agreements_withdraw()}
                    held={said.holds(AccountAction::Withdraw, Some(id))}
                >
                    <input type="hidden" name={f.intent} value="withdraw">
                    <input type="hidden" name={f.consent_id} value={id}>
                    {SubmitKey::field(f.attempt)}
                </ConfirmDialog>
            }
        </RecordCard>
    }
}

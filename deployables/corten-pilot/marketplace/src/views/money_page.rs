//! The Seller Desk's money page: the balance and the next payout, what the last write did, payouts
//! to look at, Request a payout or its preview, every payout and what moved the balance. A payout's
//! own page is here too: where it stands and what to do about it, its amounts and its progress.
//!
//! No script. A wallet adjustment's breakdown is a link to the page with its dialog drawn open,
//! modal once it joins the page (corten-ui's `dialog::modalClosedBy`), and Escape goes to its Close
//! link's address, so a reload does not open it again. One column on a phone; from 64rem the
//! balance's activity sits beside the payouts.
use corten::{form::Within, i18n::Currency, prelude::*};

use platform::{
    buttons::outline,
    callout::Callout,
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::{MoneyDisplay, StatValue},
    surface::{Elevation, Surface},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
        empty_state::EmptyState,
        field::Field,
        input::Input,
        stats::{Stat, StatTone, Stats, StatsSurface},
        steps::{Step, StepState, Steps, StepsLayout},
    },
};

use super::on_public;
use crate::{
    api::{BlockedPayout, Payout, WalletAdjustment, WalletEntry},
    app::url,
    clock::Clock,
    money::{Confirmation, May, MoneyInput, MoneyScreen, PayoutScreen, Place},
    text::{MoneyMsg, Pilot},
};

/// Request a payout's form.
#[derive(Id, Clone, Copy)]
pub struct PayoutFormId;
/// The open wallet adjustment's dialog.
#[derive(Id, Clone, Copy)]
pub struct AdjustmentDialogId;

const NONE: [(&str, &str); 0] = [];

/// An amount the API sent, in the request's locale (`formatMoney`), or as sent when it is not money.
fn money_display(t: MoneyMsg, amount: &str, currency: &str) -> MoneyDisplay {
    match (platform::money::decimal(amount), Currency::parse(currency.trim())) {
        (Some(amount), Some(currency)) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
        _ => MoneyDisplay::Fallback(format!("{amount} {}", currency.trim().to_ascii_uppercase()).trim().to_owned()),
    }
}

pub(super) fn money(t: MoneyMsg, amount: &str, currency: &str) -> String {
    money_display(t, amount, currency).into_text()
}

/// A money status code's words (`moneyStatusLabel`), if the catalog has them.
fn status_words(t: MoneyMsg, code: &str) -> Option<String> {
    t.by_key(&format!("status.{}", code.replace('-', "_")), &NONE).map(|m| m.to_string())
}

/// Why a payout failed, when Settlement knows more than that it did: its sentence as it is, or a
/// code read as words (`account_closed` is "account closed").
fn failure(reason: Option<&str>) -> Option<String> {
    let reason = reason.map(str::trim).filter(|r| !r.is_empty() && *r != "recent-payout-failure")?;
    let coded = !reason.contains(' ');
    Some(if coded { reason.replace(['-', '_'], " ") } else { reason.to_owned() })
}

/// An adjustment's status, in the seller's words, and its tone.
fn adjustment_status(t: MoneyMsg, status: &str) -> (&'static str, BadgeTone) {
    match status {
        "requested" | "approved" => (t.adjustment_status_under_review(), BadgeTone::Warning),
        "rejected" => (t.adjustment_status_not_applied(), BadgeTone::Neutral),
        "posted" => (t.adjustment_status_posted(), BadgeTone::Success),
        _ => (t.adjustment_status_reversed(), BadgeTone::Neutral),
    }
}

/// What an adjustment in this status did to the balance.
fn correction_says(p: Pilot, status: &str) -> &'static str {
    match status {
        "requested" | "approved" => p.money_correction_reviewing(),
        "rejected" => p.money_correction_not_applied(),
        "posted" => p.money_correction_applied(),
        _ => p.money_correction_reversed(),
    }
}

/// An adjustment's reason, in the seller's words: Settlement's code names its string.
fn reason(t: MoneyMsg, code: &str) -> String {
    let key = match code {
        "other-with-required-detail" => "reason.other".to_owned(),
        code => format!("reason.{}", code.replace('-', ".")),
    };
    t.by_key(&key, &NONE).map_or_else(|| t.reason_other().to_owned(), |m| m.to_string())
}

/// Whether the API sent a value (`Boolean(x)`: an empty one is none).
fn present(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|v| !v.is_empty())
}

/// What an amount did to the balance, so a debit never reads as money received.
fn signed(t: MoneyMsg, direction: &str, amount: &str, currency: &str) -> MoneyDisplay {
    let sign = match direction {
        "credit" => "+",
        "debit" => "\u{2212}",
        _ => "",
    };
    match money_display(t, amount, currency) {
        MoneyDisplay::Formatted(text) => MoneyDisplay::Formatted(format!("{sign}{text}")),
        MoneyDisplay::Fallback(text) => MoneyDisplay::Fallback(format!("{sign}{text}")),
    }
}

/// The page that changes where payouts go.
fn payout_account() -> url::PayoutSetup {
    url::PayoutSetup { place: crate::payout_setup::Place::of(crate::payout_setup::Mode::Management, None) }
}

/// A payout's badge and when that happened; one on its way says the date is when it was sent.
fn payout_state(clock: Clock, p: Pilot, payout: &Payout) -> (&'static str, BadgeTone, String) {
    let at = |moment: &Option<String>| clock.day(moment.as_deref().unwrap_or(&payout.updated_at));
    match payout.status.as_str() {
        "completed" => (p.money_status_paid(), BadgeTone::Success, at(&payout.completed_at)),
        "failed" => (p.money_status_failed(), BadgeTone::Destructive, at(&payout.failed_at)),
        "in-transit" => (p.money_status_sent(), BadgeTone::Primary, p.money_on_sent(&at(&payout.sent_at)).to_string()),
        _ => (p.money_status_requested(), BadgeTone::Neutral, clock.day(&payout.requested_at)),
    }
}

/// A payout's page: where it stands with what to do about it, its amounts, and its progress as the
/// kit's `Steps` drawn as a timeline.
#[component(css = MoneyPage)]
pub fn PayoutPage<'a>(t: MoneyMsg, p: Pilot, clock: Clock, screen: &'a PayoutScreen) -> impl Render {
    let payout = &screen.payout;
    let currency = payout.currency_code.as_str();
    let net = money(t, &payout.net_amount, currency);
    let failed = payout.status == "failed";
    let (variant, title, said) = match payout.status.as_str() {
        "completed" => (AlertVariant::Success, p.money_payout_paid_title(), p.money_payout_paid(&net).to_string()),
        "failed" => (AlertVariant::Destructive, p.money_payout_failed_title(), p.money_look_returns().to_owned()),
        "in-transit" => (AlertVariant::Info, p.money_payout_sent_title(), p.money_payout_sent(&net).to_string()),
        _ if screen.requested => {
            (AlertVariant::Success, p.money_payout_requested_title(), p.money_payout_requested(&net).to_string())
        }
        _ => (AlertVariant::Info, p.money_payout_requested_title(), p.money_payout_requested(&net).to_string()),
    };
    let why = if failed { failure(payout.failure_reason.as_deref()) } else { None };
    // A transfer reference alone is not sent: it is the money reaching the seller's Stripe account,
    // before the payout to their bank exists.
    let sent = payout.status == "completed"
        || payout.status == "in-transit"
        || present(&payout.sent_at)
        || present(&payout.provider_payout_reference);
    let moment = |at: &Option<String>| at.as_deref().map(|at| clock.moment(at)).unwrap_or_default();
    let done = || StepState::Done(p.steps_done());
    let todo = || StepState::Todo(p.steps_not_started());
    let mut steps = vec![(p.money_payout_step_requested(), clock.moment(&payout.requested_at), done())];
    if sent {
        steps.push((p.money_payout_step_sent(), moment(&payout.sent_at), done()));
    } else if !failed {
        steps.push((p.money_payout_step_sent(), p.money_payout_not_sent().to_owned(), StepState::Current));
    }
    steps.push(match payout.status.as_str() {
        "completed" => (p.money_payout_step_paid(), moment(&payout.completed_at), done()),
        "failed" => (p.money_payout_step_failed(), moment(&payout.failed_at), StepState::Failed(p.steps_failed())),
        _ if sent => (p.money_payout_step_paid(), p.money_payout_arrives().to_owned(), StepState::Current),
        _ => (p.money_payout_step_paid(), p.money_payout_arrives().to_owned(), todo()),
    });
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::Money::default().href()} label={p.money_payout_back()} />
                <h1 class={PageTitle {}}>{t.detail_payout_title(&payout.display_reference)}</h1>
            </div>
        </header>
        <div class={Narrow}>
            <div class={Callout { variant }} role={Callout::role(variant)}>
                <strong>{title}</strong>
                <p>{said}</p>
                if let Some(why) = &why {
                    <p>{p.money_look_reason(why)}</p>
                }
                if failed {
                    <p>{p.money_look_wait()}</p>
                    <p class={Row}>
                        if screen.may_setup {
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={payout_account()}>
                                {p.money_look_account()}
                            </a>
                        }
                        <a
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                            href={url::SupportList::default()}
                        >
                            {p.money_look_support()}
                        </a>
                    </p>
                }
            </div>
            <section class={Part} aria-labelledby="payout-amounts-title">
                <h2 id="payout-amounts-title" class={PartTitle {}}>{p.money_payout_amounts()}</h2>
                <dl class={(Panel, Breakdown, Surface { elevation: Elevation::Outlined })}>
                    <div>
                        <dt>{p.money_amounts_payout()}</dt>
                        <dd>{money_display(t, &payout.requested_amount, currency)}</dd>
                    </div>
                    <div>
                        <dt>{p.money_amounts_fee()}</dt>
                        <dd>{signed(t, "debit", &payout.fee_amount, currency)}</dd>
                    </div>
                    <div class={Total}>
                        <dt>{if failed { p.money_amounts_net_failed() } else { p.money_amounts_net() }}</dt>
                        <dd>{money_display(t, &payout.net_amount, currency)}</dd>
                    </div>
                    if let Some(note) = payout.note.as_deref().filter(|n| !n.is_empty()) {
                        <div>
                            <dt>{p.money_amounts_note()}</dt>
                            <dd class={Words}>{note}</dd>
                        </div>
                    }
                </dl>
            </section>
            <section class={Part} aria-labelledby="payout-progress-title">
                <h2 id="payout-progress-title" class={PartTitle {}}>{p.money_payout_progress()}</h2>
                let timeline: Vec<Step> = steps
                    .iter()
                    .map(|(label, says, state)| Step {
                        label,
                        description: (!says.is_empty()).then_some(says.as_str()),
                        link: None,
                        state: *state,
                    })
                    .collect();
                <Steps label={p.money_payout_progress()} layout={StepsLayout::Timeline} steps={&timeline} />
                if let Some(at) = &payout.last_reconciled_at {
                    <p class={Muted}>{p.money_payout_checked(&clock.moment(at))}</p>
                }
            </section>
        </div>
    }
}

/// A requested payout Settlement has not caught up to; the page reads again by itself.
#[component(css = MoneyPage)]
pub fn PayoutPreparing(p: Pilot) -> impl Render {
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::Money::default().href()} label={p.money_payout_back()} />
                <h1 class={PageTitle {}}>{p.money_payout_preparing()}</h1>
            </div>
        </header>
        <p class={Muted} role="status">{p.money_payout_preparing_note()}</p>
    }
}

/// The page.
#[component(css)]
pub fn MoneyPage<'a>(t: MoneyMsg, p: Pilot, clock: Clock, screen: &'a MoneyScreen) -> impl Render {
    let wallet = &screen.wallet;
    let currency = wallet.currency_code.as_str();
    let said = &screen.said;
    let summary = &screen.summary;
    let complete = summary.complete();
    let blocked = &summary.blocked_payouts;
    let next = summary.next_payout.as_ref().filter(|_| complete).map_or_else(
        || (MoneyDisplay::Fallback(t.page_none_scheduled().to_owned()), String::new()),
        |next| {
            let arrives = t.page_estimated_by(&clock.calendar_day(&next.estimated_arrival_at)).to_string();
            (MoneyDisplay::Formatted(money(t, &next.amount, &next.currency_code)), arrives)
        },
    );
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <h1 class={PageTitle {}}>{t.page_title()}</h1>
                <p class={Muted}>{p.money_description()}</p>
            </div>
            let withdraw = screen.may.withdraw && wallet.added_funds().is_some();
            if screen.may.setup || screen.may.add_funds || withdraw {
                <div class={Row}>
                    if screen.may.add_funds {
                        <a class={outline()} href={url::AddFunds::default()}>{p.add_funds_link()}</a>
                    }
                    if withdraw {
                        <a class={outline()} href={url::Withdraw}>{p.withdraw_link()}</a>
                    }
                    if screen.may.setup {
                        <a class={outline()} href={url::PayoutSetup::default()}>{t.page_manage_payout_account()}</a>
                    }
                </div>
            }
        </header>
        <section aria-label={p.money_figures()}>
            <dl class={Stats { surface: StatsSurface::Cards }}>
                // The balance is what can be paid out. Pending is a figure of its own, with what it is
                // waiting for one link away: a sale's money is pending until delivery and a clearance window.
                <Stat
                    label={p.money_balance()}
                    value={money(t, &wallet.available_balance_amount, currency)}
                    note=""
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={p.money_pending()}
                    value={money(t, &wallet.pending_balance_amount, currency)}
                    note={p.money_pending_note()}
                    tone={StatTone::Neutral}
                />
                // Shown only to an account that added money by card; it is never part of a payout.
                if let Some(added) = wallet.added_funds() {
                    <Stat
                        label={p.money_prepaid()}
                        value={money(t, added, currency)}
                        note={p.money_prepaid_note()}
                        tone={StatTone::Neutral}
                    />
                }
                if complete {
                    <Stat
                        label={t.page_next_payout()}
                        value={html! { <StatValue value={&next.0} /> }}
                        note={next.1}
                        tone={StatTone::Neutral}
                    />
                }
            </dl>
            for waiting in wallet.prepaid_waiting.iter().flatten() {
                let amount = money(t, &waiting.amount, currency);
                <p class={(Muted, Under)}>
                    {match &waiting.available_at {
                        Some(at) => p.money_waiting(crate::text::pilot::MoneyWaiting { amount: &amount, at: &clock.moment(at) }).to_string(),
                        None => p.money_waiting_unknown(&amount).to_string(),
                    }}
                </p>
            }
            if let Some(funding) = &screen.funding {
                if funding.reason.as_deref() == Some("funding_payments_terms_required") {
                    <p>
                        {p.add_funds_terms()} " "
                        <a class={outline()} href={crate::consents::review("funds")}>{p.account_pages_agreements_link()}</a>
                    </p>
                }
                <super::add_funds_page::FundingLimits p={p} clock={clock} standing={funding} />
            }
            if screen.bank_payments.iter().any(|payment| payment.bank_failure.is_none()) {
                <p>{p.add_funds_bank_processing()}</p>
            }
            for payment in &screen.bank_payments {
                <p>
                    if payment.bank_failure.is_some() {
                        <strong>{p.add_funds_bank_failed_amount(&crate::add_funds::dollars(p, &payment.gross_amount))}</strong>
                        " " {super::add_funds_page::bank_reason(p, payment.bank_failure.as_deref())} " "
                    }
                    if payment.bank_failure.is_some() && payment.status.as_deref() == Some("cancelled") && screen.may.add_funds {
                        <a class={More} href={url::AddFunds::default()}>{p.add_funds_bank_retry()}</a>
                    } else {
                        <a class={More} href={url::AddedFunds { id: &payment.funding_id, place: Default::default() }}>
                            {p.add_funds_bank_check(&crate::add_funds::dollars(p, &payment.gross_amount))}
                        </a>
                    }
                </p>
            }
            <p class={(Muted, Under)}>
                <a class={More} href={&on_public("/help/selling/getting-paid")}>{p.money_how_paid()}</a>
            </p>
        </section>
        if let Some(adjustment) = &screen.adjustment {
            <AdjustmentDialog t={t} p={p} clock={clock} adjustment={adjustment} />
        }
        <div class={Notices}>
            if let Some(error) = &said.error {
                <div tabindex="-1" autofocus>
                    <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.money_failed_action()}</strong>
                        <p>{error}</p>
                    </Alert>
                </div>
            }
            if said.checking {
                <div tabindex="-1" autofocus role="status">
                    <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.money_checking()}</strong>
                        <p>{p.money_checking_note()}</p>
                    </Alert>
                </div>
            }
            if !complete {
                <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.money_too_many_title()}</strong>
                    <p>{p.money_too_many(summary.completeness.total)}</p>
                </Alert>
            }
        </div>
        <div class={Columns}>
            <div class={Column}>
                if !blocked.is_empty() {
                    <section class={Part} aria-labelledby="money-attention-title">
                        <h2 id="money-attention-title" class={PartTitle {}}>{p.money_attention_title()}</h2>
                        <ul class={List}>
                            for row in blocked {
                                <BlockedRow t={t} p={p} screen={screen} row={row} />
                            }
                        </ul>
                    </section>
                }
                match &said.confirmation {
                    Some(confirmation) => { <Confirm t={t} p={p} currency={currency} confirmation={confirmation} /> }
                    None => { <Request t={t} p={p} clock={clock} screen={screen} /> }
                }
                <section class={Part} aria-labelledby="money-payouts-title">
                    <h2 id="money-payouts-title" class={PartTitle {}}>{p.money_payouts_title()}</h2>
                    if summary.items.is_empty() {
                        <EmptyState title={p.money_payouts_empty()}><p>{p.money_payouts_empty_note()}</p></EmptyState>
                    } else {
                        <ol class={List}>
                            for payout in &summary.items {
                                <PayoutRow t={t} p={p} clock={clock} payout={payout} />
                            }
                        </ol>
                    }
                </section>
            </div>
            <section class={Part} aria-labelledby="money-activity-title">
                <h2 id="money-activity-title" class={PartTitle {}}>{p.money_activity_title()}</h2>
                if screen.entries.is_empty() {
                    <EmptyState title={p.money_activity_empty()}><p>{p.money_activity_empty_note()}</p></EmptyState>
                } else {
                    <ol class={List}>
                        for entry in &screen.entries {
                            <EntryRow t={t} p={p} clock={clock} entry={entry} may={screen.may} />
                        }
                    </ol>
                }
            </section>
        </div>
    }
}

/// Settlement's reason a payout cannot be requested for a week after one fails.
const PAUSED: &str = "recent-payout-failure";

/// Request a payout: the form, or why there is none to fill in and where to fix it. After a failed
/// payout there is none until the time Settlement gives.
#[component(css = MoneyPage)]
fn Request<'a>(t: MoneyMsg, p: Pilot, clock: Clock, screen: &'a MoneyScreen) -> impl Render {
    let f = MoneyInput::FIELDS;
    let e = Within::none(PayoutFormId);
    let currency = screen.wallet.currency_code.as_str();
    let quick = &screen.quick_amounts;
    let availability = &screen.summary.availability;
    let full = platform::money::cents(&quick.full_available_amount).is_some_and(|c| c > 0);
    let draft = screen.said.draft.as_ref();
    let amount = draft.map_or("", |d| d.amount.as_str());
    let note = draft.and_then(|d| d.note.as_deref()).unwrap_or_default();
    // The pause after a failed payout is said in the page's own sentence, with when it ends.
    let paused = availability.unavailable_reasons.iter().any(|code| code == PAUSED);
    let until = availability.paused_until.as_deref().map(str::trim).filter(|at| !at.is_empty());
    let reasons: Vec<String> = availability
        .unavailable_reasons
        .iter()
        .filter(|code| *code != PAUSED)
        .map(|code| status_words(t, code).unwrap_or_else(|| code.replace('-', " ")))
        .collect();
    html! {
        <section
            class={(Part, Surface { elevation: Elevation::Process })}
            aria-labelledby="money-request-title"
            data-payout-request
        >
            <h2 id="money-request-title" class={PartTitle {}}>{p.money_request_title()}</h2>
            if availability.can_request {
                <form id={PayoutFormId} class={Form} method="post" action={url::Money::default()}>
                    <input type="hidden" name={f.intent} value="preview-payout">
                    <Field
                        id={e.id(f.amount)}
                        label={p.money_request_amount()}
                        hint={p.money_request_amount_hint(&money(t, &quick.full_available_amount, currency))}
                        error=""
                    >
                        <input
                            class={Input {}}
                            type="text"
                            value={amount}
                            inputmode="decimal"
                            placeholder="0.00"
                            autocomplete="off"
                            required
                            {..e.control(f.amount).hint()}
                        >
                    </Field>
                    <div class={Row}>
                        // A quick amount sends the form without the typed amount's check.
                        <button
                            type="submit"
                            class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                            name={f.quick_amount}
                            value="minimum"
                            formnovalidate
                        >
                            {p.money_request_minimum(&money(t, &quick.minimum_amount, currency))}
                        </button>
                        if full {
                            <button
                                type="submit"
                                class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                                name={f.quick_amount}
                                value="available"
                                formnovalidate
                            >
                                {p.money_request_all(&money(t, &quick.full_available_amount, currency))}
                            </button>
                        }
                    </div>
                    <Field id={e.id(f.note)} label={p.money_request_note()} hint={p.money_request_note_hint()} error="">
                        <input class={Input {}} type="text" value={note} {..e.control(f.note).hint()}>
                    </Field>
                    <div class={Row}>
                        <button type="submit" class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}>
                            {p.money_request_review()}
                        </button>
                    </div>
                </form>
            } else {
                <div class={Callout::INFO}>
                    <strong>{p.money_request_unavailable()}</strong>
                    for reason in reasons.iter() {
                        <p>{reason}</p>
                    }
                    if paused {
                        <p data-payout-pause>
                            {p.money_look_wait()}
                            if let Some(until) = until {
                                " "{p.money_request_paused_until(&clock.moment(until))}
                            }
                        </p>
                    }
                    if screen.setup_incomplete() && screen.may.setup {
                        <p class={Row}>
                            <a
                                class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                                href={url::PayoutSetup::default()}
                            >
                                {t.page_finish_payout_setup()}
                            </a>
                        </p>
                    }
                </div>
            }
            <FeeTerms p={p} />
        </section>
    }
}

/// A preview waiting for Confirm: what the seller gets, what is left after it, and Confirm (with
/// the form's attempt), or why Settlement would refuse it; then Change it or Cancel.
#[component(css = MoneyPage)]
fn Confirm<'a>(t: MoneyMsg, p: Pilot, currency: &'a str, confirmation: &'a Confirmation) -> impl Render {
    let f = MoneyInput::FIELDS;
    let preview = &confirmation.preview;
    html! {
        <section
            class={(Part, Surface { elevation: Elevation::Process })}
            aria-labelledby="money-confirm-title"
            data-payout-request
        >
            <h2 id="money-confirm-title" class={PartTitle {}} tabindex="-1" autofocus>{p.money_confirm_title()}</h2>
            <dl class={Breakdown}>
                <div>
                    <dt>{p.money_amounts_payout()}</dt>
                    <dd>{money_display(t, &preview.requested_amount, currency)}</dd>
                </div>
                for line in &preview.fee_lines {
                    <div>
                        <dt>{&line.label}</dt>
                        <dd>{signed(t, "debit", &line.amount, currency)}</dd>
                    </div>
                }
                <div class={Total}>
                    <dt>{p.money_amounts_net()}</dt>
                    <dd>{money_display(t, &preview.net_amount, currency)}</dd>
                </div>
            </dl>
            if preview.can_request {
                <div class={Tight}>
                    <p>{p.money_confirm_account()}</p>
                    <p>{p.money_confirm_after(&money(t, &preview.estimated_wallet_balance_after, currency))}</p>
                </div>
            } else {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.money_confirm_blocked()}</strong>
                    for reason in &preview.unavailable_reason_details {
                        <p>{&reason.message}</p>
                    }
                </Alert>
            }
            <div class={Row}>
                if preview.can_request {
                    <form method="post" action={url::Money::default()}>
                        <input type="hidden" name={f.intent} value="confirm-payout">
                        <input type="hidden" name={f.amount} value={&confirmation.amount}>
                        if let Some(note) = &confirmation.note {
                            <input type="hidden" name={f.note} value={note}>
                        }
                        {SubmitKey::field(f.attempt)}
                        <button type="submit" class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}>
                            {p.money_confirm_confirm()}
                        </button>
                    </form>
                }
                <form method="post" action={url::Money::default()}>
                    <input type="hidden" name={f.intent} value="edit-payout">
                    <input type="hidden" name={f.amount} value={&confirmation.amount}>
                    if let Some(note) = &confirmation.note {
                        <input type="hidden" name={f.note} value={note}>
                    }
                    <button type="submit" class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}>
                        {p.money_confirm_edit()}
                    </button>
                </form>
                <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::Money::default()}>
                    {p.money_confirm_cancel()}
                </a>
            </div>
            <FeeTerms p={p} />
        </section>
    }
}

/// The payout fee's terms and the seller's fees.
#[component(css = MoneyPage)]
fn FeeTerms(p: Pilot) -> impl Render {
    html! {
        <p class={Terms}>
            <a href={&on_public("/payments-terms#payout-timing-and-clearance")}>{p.money_request_fee_terms()}</a>
            <a href={&on_public("/seller-agreement#fees-and-deductions")}>{p.money_request_seller_fees()}</a>
        </p>
    }
}

/// A payout to look at: what happened to its money and the seller's next step. A failed one never
/// offers another payout (Request a payout says how long Settlement refuses one), and says its money
/// is back only once the balance's activity shows it.
#[component(css = MoneyPage)]
fn BlockedRow<'a>(t: MoneyMsg, p: Pilot, screen: &'a MoneyScreen, row: &'a BlockedPayout) -> impl Render {
    let f = MoneyInput::FIELDS;
    let failed = row.kind == "failed";
    let payout = screen.summary.items.iter().find(|payout| payout.payout_id == row.payout_id);
    let returned =
        screen.entries.iter().any(|e| e.kind == "payout-reversal" && e.payout_id.as_deref() == Some(row.payout_id.as_str()));
    let (badge, tone, said) = match row.kind.as_str() {
        "failed" => (p.money_status_failed(), BadgeTone::Destructive, p.money_look_failed()),
        "missing-provider-reference" => (p.money_status_unconfirmed(), BadgeTone::Warning, p.money_look_unconfirmed()),
        _ => (p.money_status_delayed(), BadgeTone::Warning, p.money_look_delayed()),
    };
    let why = if failed { failure(Some(&row.block_reason)) } else { None };
    let open = url::DeskPayout { id: &row.payout_id, place: Default::default() };
    html! {
        <li class={Item} data-blocked-payout={&row.payout_id}>
            <div class={Tight}>
                <p class={Lead}>
                    if let Some(payout) = payout {
                        <span class={Strong}>{money_display(t, &payout.net_amount, &payout.currency_code)}</span>
                    }
                    <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{badge}</span>
                </p>
                <p>
                    {said}
                    if failed {
                        " "{if returned { p.money_look_returned() } else { p.money_look_returns() }}
                    }
                </p>
                if let Some(why) = &why {
                    <p class={Muted}>{p.money_look_reason(why)}</p>
                }
                <p class={Muted}>{&row.reference}</p>
            </div>
            <div class={Row}>
                if failed && screen.may.setup {
                    <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={payout_account()}>
                        {p.money_look_account()}
                    </a>
                }
                if !failed && screen.may.reconcile {
                    <form method="post" action={url::Money::default()}>
                        <input type="hidden" name={f.intent} value={&row.next_action}>
                        <button type="submit" class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}>
                            {p.money_look_check()}
                        </button>
                    </form>
                }
                <a
                    class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                    href={&open}
                    aria-label={p.money_payouts_open_named(&row.reference)}
                >
                    {p.money_payouts_open()}
                </a>
                <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::SupportList::default()}>
                    {p.money_look_support()}
                </a>
            </div>
        </li>
    }
}

/// A payout: what reaches the seller, where it stands, when that happened, and its page.
#[component(css = MoneyPage)]
fn PayoutRow<'a>(t: MoneyMsg, p: Pilot, clock: Clock, payout: &'a Payout) -> impl Render {
    let (status, tone, when) = payout_state(clock, p, payout);
    let open = url::DeskPayout { id: &payout.payout_id, place: Default::default() };
    html! {
        <li class={(Item, Line)} data-payout={&payout.payout_id}>
            <div class={Tight}>
                <p class={Lead}>
                    <span class={Strong}>{money_display(t, &payout.net_amount, &payout.currency_code)}</span>
                    <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{status}</span>
                </p>
                <p class={Muted}>{&when}</p>
            </div>
            <a
                class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                href={&open}
                aria-label={p.money_payouts_open_named(&payout.display_reference)}
            >
                {p.money_payouts_open()}
            </a>
        </li>
    }
}

/// Whether an adjustment is a buyer's payment dispute: Settlement posts those with the order and
/// payment they are about, and an operator's correction with its own reference.
fn disputed(entry: &WalletEntry) -> bool {
    entry.kind == "adjustment"
        && !present(&entry.adjustment_display_reference)
        && (present(&entry.order_id) || present(&entry.payment_id))
}

/// What moved the balance, from its kind and direction. An entry's own description is not shown: it
/// can hold internal ids and an operator's explanation.
fn activity(p: Pilot, entry: &WalletEntry) -> &'static str {
    let back = entry.direction == "credit";
    match (entry.kind.as_str(), back) {
        ("sale", true) => p.money_activity_sale(),
        ("sale", false) => p.money_activity_sale_change(),
        ("rebate", true) => p.money_activity_shipping(),
        ("rebate", false) => p.money_activity_shipping_change(),
        ("refund", false) => p.money_activity_refund(),
        ("refund", true) => p.money_activity_refund_back(),
        ("platform-purchase", false) if present(&entry.payment_id) => p.money_activity_purchase(),
        ("platform-purchase", true) if present(&entry.payment_id) => p.money_activity_purchase_back(),
        ("platform-purchase", false) => p.money_activity_label(),
        ("platform-purchase", true) => p.money_activity_label_back(),
        ("payout", _) => p.money_activity_payout(),
        ("payout-reversal", _) => p.money_activity_payout_back(),
        ("fee", false) if present(&entry.payout_id) => p.money_activity_payout_fee(),
        ("fee", true) if present(&entry.payout_id) => p.money_activity_payout_fee_back(),
        ("fee", false) => p.money_activity_fee(),
        ("fee", true) => p.money_activity_fee_back(),
        ("authenticity-fee", _) => p.money_activity_authenticity(),
        ("adjustment", false) if disputed(entry) => p.money_activity_dispute(),
        ("adjustment", true) if disputed(entry) => p.money_activity_dispute_back(),
        ("adjustment", _) => p.money_activity_adjustment(),
        ("wallet-funding", true) => p.money_activity_added(),
        ("wallet-funding-refund", false) => p.money_activity_added_back(),
        ("wallet-funding-refund-failure", true) => p.money_activity_added_back_failed(),
        ("wallet-funding-clawback", false) => p.money_activity_added_dispute(),
        _ => p.money_activity_other(),
    }
}

/// One movement of the balance: what it was, when, how much and which way, and the page it came
/// from (a payout, a sale the viewer may open, or a correction's breakdown).
#[component(css = MoneyPage)]
fn EntryRow<'a>(t: MoneyMsg, p: Pilot, clock: Clock, entry: &'a WalletEntry, may: May) -> impl Render {
    let correction = entry.adjustment_display_reference.as_deref().filter(|r| entry.kind == "adjustment" && !r.is_empty());
    let sold = matches!(entry.kind.as_str(), "sale" | "rebate" | "refund") || disputed(entry);
    let order = entry.order_id.as_deref().filter(|id| may.sales && sold && !id.is_empty());
    let refund = may.withdraw && matches!(entry.kind.as_str(), "wallet-funding-refund" | "wallet-funding-refund-failure");
    let payout = entry.payout_id.as_deref().filter(|id| !id.is_empty());
    html! {
        <li class={(Item, Movement)} data-wallet-entry={&entry.ledger_entry_id}>
            <div class={Tight}>
                <p class={Lead}>
                    <span class={Strong}>{activity(p, entry)}</span>
                    if entry.funds_status == "pending" {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                            // A refund taken from pending money is paid: only the sale it came out of still waits.
                            if (entry.kind.as_str(), entry.direction.as_str()) == ("refund", "debit") {
                                {p.money_activity_from_pending()}
                            } else {
                                {p.money_activity_pending()}
                            }
                        </span>
                    }
                </p>
                <p class={Muted}>{clock.day(&entry.posted_at)}</p>
            </div>
            <p class={Amount}>{signed(t, &entry.direction, &entry.amount, &entry.currency_code)}</p>
            if let Some(reference) = correction {
                <a class={More} href={url::Money { place: Place::adjustment(reference) }}>{p.money_activity_see_details()}</a>
            } else if let Some(id) = payout {
                <a class={More} href={url::DeskPayout { id, place: Default::default() }}>{p.money_activity_see_payout()}</a>
            } else if let Some(id) = order {
                <a class={More} href={url::Sale { id, after: Default::default() }}>{p.money_activity_see_sale()}</a>
            } else if refund {
                <a class={More} href={url::Withdraw}>{p.withdraw_refunds()}</a>
            }
        </li>
    }
}

/// A wallet adjustment's breakdown, drawn open; Close goes back to the page.
#[component(css = MoneyPage)]
fn AdjustmentDialog<'a>(t: MoneyMsg, p: Pilot, clock: Clock, adjustment: &'a WalletAdjustment) -> impl Render {
    let (status, tone) = adjustment_status(t, &adjustment.status);
    let currency = adjustment.currency_code.as_str();
    let given = |reference: &'a Option<String>| reference.as_deref().filter(|r| !r.is_empty());
    let other = [
        (p.money_correction_takes_back(), given(&adjustment.reversal_of_display_reference)),
        (p.money_correction_taken_back_by(), given(&adjustment.reversed_by_display_reference)),
    ];
    let close = refs();
    html! {
        <dialog
            id={AdjustmentDialogId}
            class={Dialog { size: DialogSize::Md }}
            aria-labelledby="adjustment-title"
            aria-describedby="adjustment-description"
            open
            on:connect={corten_ui::dialog::modalClosedBy(target, close, signal)}
        >
            <div class={DialogHeader {}}>
                <h2 id="adjustment-title">{p.money_correction_title(&adjustment.display_reference)}</h2>
            </div>
            <p class={Lead}><span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{status}</span></p>
            <p id="adjustment-description">{correction_says(p, &adjustment.status)}</p>
            <dl class={Breakdown}>
                <div>
                    <dt>{p.money_correction_amount()}</dt>
                    <dd>{signed(t, &adjustment.direction, &adjustment.amount, currency)}</dd>
                </div>
                <div>
                    <dt>{p.money_correction_reason()}</dt>
                    <dd class={Words}>{reason(t, &adjustment.reason_code)}</dd>
                </div>
                <div>
                    <dt>{p.money_correction_requested()}</dt>
                    <dd>{clock.day(&adjustment.requested_at)}</dd>
                </div>
                for (label, reference) in other {
                    if let Some(reference) = reference {
                        <div>
                            <dt>{label}</dt>
                            <dd class={Words}>
                                <a href={url::Money { place: Place::adjustment(reference) }}>{reference}</a>
                            </dd>
                        </div>
                    }
                }
                if let Some(after) = &adjustment.available_balance_after {
                    <div class={Total}>
                        <dt>{p.money_correction_after()}</dt>
                        <dd>{money_display(t, after, currency)}</dd>
                    </div>
                }
            </dl>
            <div class={DialogFooter {}}>
                <a class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }} href={url::SupportList::default()}>
                    {p.money_look_support()}
                </a>
                <a
                    ref={close}
                    class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                    href={url::Money::default()}
                >
                    {p.money_correction_close()}
                </a>
            </div>
        </dialog>
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every reason Settlement records an adjustment under (`WALLET_ADJUSTMENT_REASON_CODES`).
    #[test]
    fn every_adjustment_reason_has_its_own_words() {
        let t = MoneyMsg::for_locale("en");
        let codes = [
            "transaction-correction",
            "refund-correction",
            "fee-correction",
            "dispute-resolution",
            "fraud-recovery",
            "support-resolution",
            "legal-obligation",
            "goodwill-cash-credit",
            "operational-error",
        ];
        for code in codes {
            assert_ne!(reason(t, code), t.reason_other(), "{code}");
        }
        assert_eq!(reason(t, "other-with-required-detail"), t.reason_other());
    }

    #[test]
    fn a_failure_reads_as_words_and_one_without_a_reason_says_nothing() {
        assert_eq!(failure(Some("account_closed")).as_deref(), Some("account closed"));
        assert_eq!(failure(Some("Bank account closed.")).as_deref(), Some("Bank account closed."));
        for nothing in [None, Some(""), Some(" "), Some("recent-payout-failure")] {
            assert_eq!(failure(nothing), None);
        }
    }
}

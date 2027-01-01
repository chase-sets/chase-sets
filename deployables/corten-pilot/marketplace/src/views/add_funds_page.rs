//! Add funds: the amount page, drawn with the money page's stylesheet, and a payment's page, drawn with
//! the payment page's, whose secure step it is.
//!
//! No script of its own. An amount is a link or a typed one, both a `GET` of the page with the fee and
//! total for it; Continue is a form. Only Stripe's fields need a script, and say so without one.
use corten::{form::Errors, prelude::*};
use platform::{
    buttons::{ghost, outline, primary},
    callout::Callout,
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle},
    money::cents,
    numeric_value::NumericValue,
    surface::{Elevation, Surface},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        field::Field,
        input::Input,
    },
};

use super::payment_page::{Entry, PaymentEntry, PaymentWatch};
use crate::{
    add_funds::{AddFundsScreen, FundingScreen, FundsInput, Limits, Place, Return, Review, Stage, Step, Usable, dollars},
    api::FundingAvailability,
    app::url,
    clock::Clock,
    payment::Defaults,
    postage::PostageInput,
    text::{PaymentMsg, Pilot, pilot},
};

/// The amount's form.
#[derive(Id, Clone, Copy)]
pub struct AmountFormId;
/// A payment's content, which the status part redraws.
#[derive(Id)]
pub struct FundingContentId;

/// The amounts to pick from: what the seller is short, when one payment can add it, then round ones.
fn presets(place: &Place, limits: &Limits) -> Vec<String> {
    let within = |amount: &i64| {
        cents(&limits.minimum).is_some_and(|minimum| *amount >= minimum)
            && cents(&limits.maximum).is_some_and(|maximum| *amount <= maximum)
    };
    let need = place.need.as_deref().and_then(cents);
    let mut amounts: Vec<i64> = need.into_iter().chain([2_500, 5_000, 10_000, 25_000]).filter(within).collect();
    let mut seen = Vec::new();
    amounts.retain(|amount| {
        !seen.contains(amount) && {
            seen.push(*amount);
            true
        }
    });
    amounts.into_iter().map(|amount| format!("{}.{:02}", amount / 100, amount % 100)).collect()
}

/// Back to where the seller came from. Labels are a form: their review is asked for again, with the
/// orders and weights that were chosen.
#[component]
fn Back<'a>(p: Pilot, back: &'a Return, lead: bool) -> impl Render {
    let f = PostageInput::FIELDS;
    let look = if lead { primary() } else { outline() };
    html! {
        if let Some(attempt) = &back.labels {
            <form method="post" action={url::Postage { batch: None }}>
                <input type="hidden" name={f.batch} value={attempt}>
                <button type="submit" class={look} name={f.step} value="resume">{p.add_funds_back_labels()}</button>
            </form>
        } else if let Some(session) = &back.checkout {
            <a class={look} href={url::BuyCheckout { id: session, place: Default::default() }}>{p.add_funds_back_checkout()}</a>
        } else {
            <a class={look} href={url::Money::default()}>{p.add_funds_back_money()}</a>
        }
    }
}

/// How long money added now waits before it can be spent, or nothing when it does not.
fn wait(p: Pilot, standing: &FundingAvailability) -> Option<String> {
    match if standing.allows("card") { standing.spend_wait_hours.card } else { 0 } {
        0 => None,
        hours if hours % 24 == 0 => Some(p.add_funds_wait_days(hours / 24).to_string()),
        hours => Some(p.add_funds_wait_hours(hours).to_string()),
    }
}

/// The limits Payments states for the account: how much added money it may hold and what still fits,
/// a new account's lower limits, and the wait. An answer without them draws nothing.
#[component(css = super::money_page::MoneyPage)]
pub fn FundingLimits<'a>(p: Pilot, clock: Clock, standing: &'a FundingAvailability) -> impl Render {
    let hold =
        standing.maximum_balance_amount.as_deref().zip(standing.balance_remaining_amount.as_deref()).map(|(cap, room)| {
            p.add_funds_hold(pilot::AddFundsHold { cap: &dollars(p, cap), room: &dollars(p, room) }).to_string()
        });
    let new = standing.new_account.as_ref().map(|new| {
        let each = dollars(p, &new.maximum_amount);
        let month = dollars(p, &new.rolling_thirty_day_maximum_amount);
        match new.until.as_deref().and_then(|until| clock.known_day(until)) {
            Some(day) => p.add_funds_new_until(pilot::AddFundsNewUntil { day: &day, each: &each, month: &month }).to_string(),
            None => p.add_funds_new(pilot::AddFundsNew { each: &each, month: &month }).to_string(),
        }
    });
    let bank = (standing.allows("bank-account") && standing.spend_wait_hours.bank > 0)
        .then(|| p.add_funds_bank_wait(standing.spend_wait_hours.bank).to_string());
    let sentences: Vec<String> = [hold, new, wait(p, standing), bank].into_iter().flatten().collect();
    html! {
        if !sentences.is_empty() {
            <p class={(Muted, Under)} data-funding-limits>{sentences.join(" ")}</p>
        }
    }
}

/// The amount page.
#[component(css = super::money_page::MoneyPage)]
pub fn AddFundsPage<'a>(p: Pilot, clock: Clock, screen: &'a AddFundsScreen) -> impl Render {
    let place = &screen.place;
    let need = place.need.as_deref().filter(|_| !matches!(screen.step, Step::Closed { .. })).map(|need| {
        let need = dollars(p, need);
        if place.labels.is_some() {
            p.add_funds_need_labels(&need).to_string()
        } else {
            p.add_funds_need_checkout(&need).to_string()
        }
    });
    let back = place.back();
    // New money that waits does not help with what the seller came for.
    let late = screen.standing.as_ref().is_some_and(|standing| !standing.allows("card") || standing.spend_wait_hours.card > 0);
    let bank = screen.standing.as_ref().is_some_and(|standing| standing.allows("bank-account"));
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                if let Some(session) = back.checkout.as_deref().filter(|_| back.labels.is_none()) {
                    <BackLink
                        href={&url::BuyCheckout { id: session, place: Default::default() }.href()}
                        label={p.add_funds_back_checkout()}
                    />
                } else if back.labels.is_none() {
                    <BackLink href={&url::Money::default().href()} label={p.add_funds_back_money()} />
                }
                <h1 class={PageTitle {}}>{p.add_funds_title()}</h1>
                if !matches!(screen.step, Step::Closed { .. }) {
                    <p class={Muted}>{if bank { p.add_funds_bank_intro() } else { p.add_funds_intro() }}</p>
                }
            </div>
            // The way back to a label review is a form, so it is a button beside the title.
            if back.labels.is_some() { <Back p={p} back={&back} lead={false} /> }
        </header>
        <div class={Narrow}>
            if let Some(need) = &need {
                <Alert
                    variant={if late { AlertVariant::Warning } else { AlertVariant::Info }}
                    emphasis={AlertEmphasis::Soft}
                >
                    <p>
                        {need}
                        if late { " " {p.add_funds_need_late()} }
                    </p>
                </Alert>
            }
            match &screen.step {
                Step::Amount { limits, typed, .. } => {
                    <Amount p={p} place={place} limits={limits} typed={typed} errors={&screen.errors} bank={bank} />
                }
                Step::Review { choices, changed } => { <Agree p={p} place={place} choices={choices} changed={*changed} /> }
                Step::Closed { why, again, support, review, posted } => {
                    <div class={Callout::WARNING} role="alert">
                        <strong>{p.add_funds_unavailable_title()}</strong>
                        <p>{why}</p>
                        if *posted { <p>{p.add_funds_not_charged()}</p> }
                        if *again || *support || *review {
                            <p class={Row}>
                                if *review {
                                    <a class={outline()} href={crate::consents::review("funds")}>
                                        {p.account_pages_agreements_link()}
                                    </a>
                                }
                                if *again {
                                    <a class={outline()} href={url::AddFunds { place: place.clone() }}>
                                        {p.add_funds_try_again()}
                                    </a>
                                }
                                if *support {
                                    <a class={outline()} href={url::SupportList::default()}>{p.add_funds_support()}</a>
                                }
                            </p>
                        }
                    </div>
                }
            }
            if let Some(standing) = &screen.standing {
                <FundingLimits p={p} clock={clock} standing={standing} />
            }
        </div>
    }
}

/// Choose or type an amount.
#[component(css = super::money_page::MoneyPage)]
fn Amount<'a>(p: Pilot, place: &'a Place, limits: &'a Limits, typed: &'a str, errors: &'a Errors, bank: bool) -> impl Render {
    let f = Place::FIELDS;
    let e = errors.within(AmountFormId);
    let hint = p
        .add_funds_amount_hint(pilot::AddFundsAmountHint {
            minimum: &dollars(p, &limits.minimum),
            maximum: &dollars(p, &limits.maximum),
        })
        .to_string();
    html! {
        <div class={(Part, Panel, Surface { elevation: Elevation::Process })}>
            <div class={Row} role="group" aria-label={p.add_funds_presets()}>
                for amount in presets(place, limits) {
                    <a class={outline()} href={url::AddFunds { place: Place { amount: Some(amount.clone()), ..place.clone() } }}>
                        {dollars(p, &amount)}
                    </a>
                }
            </div>
            <form id={AmountFormId} class={Form} method="get" action={url::AddFunds::default()}>
                for (name, value) in [(f.need, &place.need), (f.labels, &place.labels), (f.checkout, &place.checkout)] {
                    if let Some(value) = value { <input type="hidden" name={name} value={value}> }
                }
                <Field id={e.id(f.amount)} label={p.add_funds_amount()} hint={&hint} error={e.message(f.amount)}>
                    <input
                        class={Input {}}
                        type="text"
                        value={typed}
                        inputmode="decimal"
                        placeholder="0.00"
                        autocomplete="off"
                        required
                        {..e.control(f.amount).hint()}
                    >
                </Field>
                <div class={Row}>
                    <button type="submit" class={primary()}>{p.add_funds_review()}</button>
                </div>
            </form>
            <p class={Muted}>{if bank { p.add_funds_bank_returns() } else { p.add_funds_returns() }}</p>
        </div>
    }
}

/// The amount, its fee and the total to agree to.
#[component(css = super::money_page::MoneyPage)]
fn Agree<'a>(p: Pilot, place: &'a Place, choices: &'a [Review], changed: bool) -> impl Render {
    let here = Place { amount: None, ..place.clone() };
    let bank = choices.iter().any(|choice| choice.method == "bank-account");
    html! {
        <section
            class={(Part, Panel, Surface { elevation: Elevation::Process })}
            aria-labelledby="add-funds-review-title"
            data-add-funds-review
        >
            <h2 id="add-funds-review-title" class={PartTitle {}} tabindex="-1" autofocus>{p.add_funds_review_title()}</h2>
            if changed {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{if bank { p.add_funds_bank_changed() } else { p.add_funds_fee_changed_title() }}</strong>
                    <p>
                        {p.add_funds_fee_changed()} " " {if bank { p.add_funds_no_charge() } else { p.add_funds_not_charged() }}
                    </p>
                </Alert>
            }
            for review in choices {
                <Choice p={p} place={&here} review={review} />
            }
            <a class={ghost()} href={url::AddFunds { place: here }}>{p.add_funds_change()}</a>
        </section>
    }
}

#[component(css = super::money_page::MoneyPage)]
fn Choice<'a>(p: Pilot, place: &'a Place, review: &'a Review) -> impl Render {
    let f = FundsInput::FIELDS;
    let bank = review.method == "bank-account";
    html! {
        <div class={Part}>
            <h3 class={PartTitle {}}>{if bank { p.add_funds_bank_title() } else { p.add_funds_pay_title() }}</h3>
            <dl class={Breakdown}>
                <div>
                    <dt>{p.add_funds_row_added()}</dt>
                    <dd><NumericValue value={&dollars(p, &review.amount)} /></dd>
                </div>
                <div>
                    <dt>{if bank { p.add_funds_bank_fee() } else { p.add_funds_row_fee() }}</dt>
                    <dd><NumericValue value={&dollars(p, &review.fee)} /></dd>
                </div>
                <div class={Total}>
                    <dt>{if bank { p.add_funds_bank_total() } else { p.add_funds_row_total() }}</dt>
                    <dd><NumericValue value={&dollars(p, &review.total)} /></dd>
                </div>
            </dl>
            if bank {
                <p class={Muted}>{p.add_funds_bank_review()} " " {p.add_funds_bank_returns()}</p>
            } else {
                <p class={Muted}>{p.add_funds_review_note()} " " {p.add_funds_returns()}</p>
            }
            <form class={Row} method="post" action={url::AddFunds { place: place.clone() }}>
                <input type="hidden" name={f.funding} value={&review.funding}>
                <input type="hidden" name={f.method} value={&review.method}>
                <input type="hidden" name={f.amount} value={&review.amount}>
                <input type="hidden" name={f.quote} value={&review.quote}>
                <button type="submit" class={primary()}>
                    {if bank { p.add_funds_bank_proceed() } else { p.add_funds_proceed() }}
                </button>
            </form>
        </div>
    }
}

/// A payment's page: its content, which the status part redraws.
#[component(css = super::payment_page::PaymentPage)]
pub fn FundingPage<'a>(t: PaymentMsg, p: Pilot, clock: Clock, screen: &'a FundingScreen) -> impl Render {
    html! { <FundingContent t={t} p={p} clock={clock} screen={screen} /> }
}

/// Where the payment stands, its amounts, Stripe's fields while it can be paid, and what to do next.
/// The watch is beside the content, not in it: a patch reads again only what it asks at its top level.
#[component(css = super::payment_page::PaymentPage)]
pub fn FundingContent<'a>(t: PaymentMsg, p: Pilot, clock: Clock, screen: &'a FundingScreen) -> impl Patch {
    let funding = screen.funding.as_ref();
    let bank = funding.is_some_and(|f| f.payment_method_category.as_deref() == Some("bank-account"));
    let shown = |pick: fn(&crate::api::Funding) -> &String| funding.map(|funding| dollars(p, pick(funding))).unwrap_or_default();
    let (amount, total) = (shown(|f| &f.requested_amount), shown(|f| &f.gross_amount));
    let refunded = funding.map(|f| f.refunded_amount.as_str()).filter(|a| cents(a).is_some_and(|c| c > 0));
    // Money sent back to the card, or held by a dispute, is not there to use.
    let whole = funding.is_some_and(|f| f.status.as_deref() == Some("captured"));
    let use_it = || match &screen.usable {
        Usable::Now => Some(p.add_funds_added().to_owned()),
        Usable::From(Some(at)) => Some(p.add_funds_added_from(&clock.moment(at)).to_string()),
        Usable::From(None) => Some(p.add_funds_added_waits().to_owned()),
        Usable::Unknown => None,
    };
    let (title, says) = match screen.stage {
        Stage::Pay | Stage::Declined if bank => (
            p.add_funds_bank_title().to_owned(),
            Some(p.add_funds_bank_pay(pilot::AddFundsBankPay { total: &total, amount: &amount }).to_string()),
        ),
        Stage::Processing if bank => (p.add_funds_bank_pending().to_owned(), Some(p.add_funds_bank_processing().to_owned())),
        Stage::Unknown if funding.is_some_and(|f| f.bank_failure.is_some()) => {
            (p.add_funds_bank_failed().to_owned(), Some(p.add_funds_bank_closing().to_owned()))
        }
        Stage::Closed if bank => (
            p.add_funds_closed_title().to_owned(),
            Some(bank_reason(p, funding.and_then(|f| f.bank_failure.as_deref())).to_owned()),
        ),
        Stage::Stopped if bank => (p.add_funds_stopped_title().to_owned(), Some(p.add_funds_no_charge().to_owned())),
        Stage::Added if bank && funding.is_some_and(|f| f.status.as_deref() == Some("disputed")) => {
            (p.add_funds_bank_returned().to_owned(), Some(p.add_funds_bank_returned_note().to_owned()))
        }
        Stage::Pay | Stage::Declined => (
            p.add_funds_pay_title().to_owned(),
            Some(p.add_funds_pay_note(pilot::AddFundsPayNote { total: &total, amount: &amount }).to_string()),
        ),
        Stage::Processing => (p.add_funds_processing_title().to_owned(), Some(p.add_funds_processing().to_owned())),
        Stage::Adding => (p.add_funds_adding_title().to_owned(), Some(p.add_funds_adding(&amount).to_string())),
        Stage::Added => (p.add_funds_added_title(&amount).to_string(), whole.then(use_it).flatten()),
        Stage::Closed => (p.add_funds_closed_title().to_owned(), Some(p.add_funds_closed().to_owned())),
        Stage::Stopped => (p.add_funds_stopped_title().to_owned(), Some(p.add_funds_stopped().to_owned())),
        Stage::Unknown => (p.add_funds_unknown_title().to_owned(), Some(p.add_funds_unknown().to_owned())),
        Stage::Missing => (p.add_funds_missing_title().to_owned(), Some(p.add_funds_missing().to_owned())),
    };
    let paying = matches!(screen.stage, Stage::Pay | Stage::Declined);
    let waiting = matches!(screen.stage, Stage::Processing | Stage::Adding | Stage::Unknown | Stage::Missing);
    let watch = screen.watch();
    let f = crate::add_funds::Watch::FIELDS;
    let carry = [(f.labels.as_str(), &screen.back.labels), (f.checkout.as_str(), &screen.back.checkout)]
        .into_iter()
        .filter_map(|(name, value)| value.as_deref().map(|value| (name, value)))
        .collect();
    html! {
        <div id={FundingContentId} class={(Page, Narrow)} data-funding={&screen.id} data-stage={stage_name(screen.stage)}>
            <header class={HeadStack {}} role="status">
                <h1 class={PageTitle {}}>{&title}</h1>
                if let Some(says) = &says { <p>{says}</p> }
            </header>
            if screen.stage == Stage::Declined && !bank {
                <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.add_funds_declined_title()}</strong>
                    <p>{p.add_funds_declined()}</p>
                </Alert>
            }
            if let Some(funding) = funding.filter(|_| !matches!(screen.stage, Stage::Closed | Stage::Stopped)) {
                <dl class={(Card, Breakdown)}>
                    <div>
                        <dt>{p.add_funds_row_added()}</dt>
                        <dd><NumericValue value={&amount} /></dd>
                    </div>
                    <div>
                        <dt>{if bank { p.add_funds_bank_fee() } else { p.add_funds_row_fee() }}</dt>
                        <dd><NumericValue value={&dollars(p, &funding.fee_amount)} /></dd>
                    </div>
                    <div>
                        <dt>{if bank { p.add_funds_bank_total() } else { p.add_funds_row_total() }}</dt>
                        <dd><NumericValue value={&total} /></dd>
                    </div>
                    if let Some(refunded) = refunded {
                        <div>
                            <dt>{if bank { p.add_funds_bank_refunded() } else { p.add_funds_row_refunded() }}</dt>
                            <dd><NumericValue value={&dollars(p, refunded)} /></dd>
                        </div>
                    }
                </dl>
            }
            if let Some(confirmation) = funding.filter(|_| paying).and_then(|funding| funding.confirmation.as_ref()) {
                <PaymentEntry
                    t={t}
                    entry={&Entry {
                        stripe: Some((&confirmation.processor_client_secret, &confirmation.publishable_key)),
                        redirect: None,
                        defaults: Some(&Defaults { billing_details: None }),
                        action: screen.status_action(),
                        since: "confirming",
                        carry,
                        charged: (t.total(), total.clone()),
                    }}
                />
            }
            if waiting {
                if bank && screen.stage == Stage::Processing {
                    <p class={Muted}>{p.add_funds_bank_help(&screen.id)}</p>
                } else {
                    <p class={Muted}>{p.add_funds_help(&screen.id)}</p>
                }
            }
            <div class={NoticeActions}>
                if waiting {
                    <a class={primary()} href={url::AddedFunds { id: &screen.id, place: screen.back.clone() }}>
                        {p.add_funds_check()}
                    </a>
                }
                if screen.again {
                    <a class={outline()} href={url::AddFunds { place: again(&screen.back) }}>{p.add_funds_again()}</a>
                }
                <Back p={p} back={&screen.back} lead={screen.stage == Stage::Added} />
                if waiting {
                    <a class={ghost()} href={url::SupportList::default()}>{p.add_funds_support()}</a>
                }
            </div>
        </div>
        <PaymentWatch again={watch.as_ref()} />
    }
}

/// The amount page again, for the page the seller came from.
fn again(back: &Return) -> Place {
    Place { labels: back.labels.clone(), checkout: back.checkout.clone(), ..Place::default() }
}

pub(super) fn bank_reason(p: Pilot, reason: Option<&str>) -> &'static str {
    match reason {
        Some("insufficient-funds") => p.add_funds_bank_short(),
        Some("account-unavailable") => p.add_funds_bank_unavailable(),
        Some(_) => p.add_funds_bank_refused(),
        None => p.add_funds_bank_closed(),
    }
}

fn stage_name(stage: Stage) -> &'static str {
    match stage {
        Stage::Pay => "pay",
        Stage::Declined => "declined",
        Stage::Processing => "processing",
        Stage::Adding => "adding",
        Stage::Added => "added",
        Stage::Closed => "closed",
        Stage::Stopped => "stopped",
        Stage::Unknown => "unknown",
        Stage::Missing => "missing",
    }
}

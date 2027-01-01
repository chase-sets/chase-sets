//! Withdraw to card, drawn with the money page's stylesheet. No script: Withdraw is a form.
use corten::prelude::*;
use platform::{
    buttons::{outline, primary},
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::NumericValue,
    surface::{Elevation, Surface},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
    },
};

use super::on_public;
use crate::{
    add_funds::{dollars, text},
    app::url,
    clock::Clock,
    text::{Pilot, pilot},
    withdraw::{Asked, Refund, Row as LotRow, Said, Stage, WithdrawInput, WithdrawScreen},
};

/// Cents in the request's locale.
fn shown(p: Pilot, cents: i64) -> String {
    dollars(p, &text(cents))
}

/// The page: what became of the form, what can be withdrawn, and every payment with its refunds.
#[component(css = super::money_page::MoneyPage)]
pub fn WithdrawPage<'a>(p: Pilot, clock: Clock, screen: &'a WithdrawScreen) -> impl Render {
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::Money::default().href()} label={p.add_funds_back_money()} />
                <h1 class={PageTitle {}}>{p.withdraw_title()}</h1>
            </div>
        </header>
        <div class={Narrow}>
            if let Some(said) = &screen.said {
                <Answer p={p} said={said} read={screen.refundable.is_some()} />
            }
            if let Some(refundable) = screen.refundable {
                <Offer p={p} refundable={refundable} left={screen.left} />
            } else if screen.said.is_none() {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}><p>{p.withdraw_incomplete()}</p></Alert>
            }
            if screen.refundable.is_none() || screen.waiting() {
                <p class={Row}><a class={outline()} href={url::Withdraw}>{p.withdraw_check()}</a></p>
            }
            if !screen.rows.is_empty() {
                <section class={Part} aria-labelledby="withdraw-payments-title">
                    <h2 id="withdraw-payments-title" class={PartTitle {}}>{p.withdraw_payments()}</h2>
                    if screen.count > screen.rows.len() {
                        <p class={Muted}>
                            {p.withdraw_payments_shown(pilot::WithdrawPaymentsShown {
                                shown: &screen.rows.len().to_string(),
                                count: &screen.count.to_string(),
                            })}
                        </p>
                    }
                    <ul class={List}>
                        for row in &screen.rows {
                            <Payment p={p} clock={clock} row={row} />
                        }
                    </ul>
                </section>
            }
        </div>
    }
}

/// What can be withdrawn, what withdrawing does, and the button.
#[component(css = super::money_page::MoneyPage)]
fn Offer(p: Pilot, refundable: i64, left: i64) -> impl Render {
    let f = WithdrawInput::FIELDS;
    let amount = shown(p, refundable);
    html! {
        <section class={(Part, Panel, Tight, Surface { elevation: Elevation::Process })} aria-labelledby="withdraw-offer-title">
            <h2 id="withdraw-offer-title" class={PartTitle {}}>
                {if refundable > 0 { p.withdraw_available(&amount).to_string() } else { p.withdraw_nothing().to_owned() }}
            </h2>
            if left > refundable {
                <p>{p.withdraw_held(&shown(p, left - refundable))}</p>
            }
            if refundable > 0 {
                <p>{p.withdraw_disclosure()}</p>
            }
            <p class={Terms}><a href={&on_public("/payments-terms#wallet-balance")}>{p.withdraw_terms()}</a></p>
            if refundable > 0 {
                <form class={Row} method="post" action={url::Withdraw}>
                    <input type="hidden" name={f.amount} value={text(refundable)}>
                    {SubmitKey::field(f.attempt)}
                    <button type="submit" class={primary()}>{p.withdraw_submit(&amount)}</button>
                </form>
            }
        </section>
    }
}

/// What became of the form. `read` is whether the payments below were read again since.
#[component(css = super::money_page::MoneyPage)]
fn Answer<'a>(p: Pilot, said: &'a Said, read: bool) -> impl Render {
    let (variant, title, says): (AlertVariant, Option<String>, Vec<&str>) = match said {
        Said::Changed => (AlertVariant::Warning, Some(p.withdraw_changed_title().to_owned()), vec![p.withdraw_changed()]),
        Said::Incomplete => (AlertVariant::Warning, None, vec![p.withdraw_incomplete()]),
        Said::Asked(Asked { requested, refused, unsettled, unanswered, more }) => {
            let title = match requested {
                0 if *unanswered => p.withdraw_unanswered_title().to_owned(),
                0 => p.withdraw_none().to_owned(),
                cents => p.withdraw_requested(&shown(p, *cents)).to_string(),
            };
            let says = [
                (*refused > 0 && *requested > 0).then(|| p.withdraw_some_refused()),
                unanswered.then(|| p.withdraw_unanswered()),
                more.then(|| p.withdraw_more()),
                Some(if read { p.withdraw_see_list() } else { p.withdraw_unread() }),
            ];
            let clear = *refused == 0 && !unsettled && !unanswered && !more && read;
            let variant = if clear { AlertVariant::Info } else { AlertVariant::Warning };
            (variant, Some(title), says.into_iter().flatten().collect())
        }
    };
    html! {
        <div tabindex="-1" autofocus data-withdraw-answer>
            <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
                if let Some(title) = &title { <strong>{title}</strong> }
                for line in says { <p>{line}</p> }
            </Alert>
        </div>
    }
}

/// A payment: when it was made, what is left of it, and its refunds.
#[component(css = super::money_page::MoneyPage)]
fn Payment<'a>(p: Pilot, clock: Clock, row: &'a LotRow) -> impl Render {
    let lot = &row.lot;
    html! {
        <li class={(Item, Tight)} data-prepaid-payment={&lot.funding_id}>
            <p class={Strong}>
                {p.withdraw_payment(pilot::WithdrawPayment {
                    amount: &dollars(p, &lot.requested_amount),
                    date: &clock.day(&lot.captured_at),
                })}
            </p>
            <dl class={Breakdown}>
                for (label, amount) in [
                    (p.withdraw_row_fee(), &lot.fee_amount),
                    (p.withdraw_row_refunded(), &lot.refunded_amount),
                    (p.withdraw_row_left(), &lot.remaining_amount),
                ] {
                    <div>
                        <dt>{label}</dt>
                        <dd><NumericValue value={&dollars(p, amount)} /></dd>
                    </div>
                }
            </dl>
            if row.too_late {
                <p>{p.withdraw_bank_too_late()} " " <a href={url::SupportList::default()}>{p.add_funds_support()}</a></p>
            } else if let Some(before) = &row.refund_before {
                <p>{p.withdraw_bank_before(&clock.moment(before))}</p>
            }
            if let Some(why) = &row.refused {
                <p>
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                        {p.withdraw_refused(why)}
                    </span>
                </p>
            }
            for refund in &row.refunds {
                <Status p={p} refund={refund} />
            }
        </li>
    }
}

/// Where a refund stands.
#[component(css = super::money_page::MoneyPage)]
fn Status<'a>(p: Pilot, refund: &'a Refund) -> impl Render {
    let amount = dollars(p, &refund.amount);
    let (tone, says) = match refund.stage {
        Stage::InProgress => (BadgeTone::Info, p.withdraw_in_progress().to_owned()),
        Stage::Submitted => (BadgeTone::Success, p.withdraw_submitted().to_owned()),
        Stage::Returned => (BadgeTone::Neutral, p.withdraw_returned(&amount).to_string()),
        Stage::Checking => (BadgeTone::Warning, p.withdraw_checking(&amount).to_string()),
    };
    html! {
        <p class={Lead} data-refund={&refund.id}>
            <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{says}</span>
            if matches!(refund.stage, Stage::InProgress | Stage::Submitted) { <NumericValue value={&amount} /> }
        </p>
    }
}

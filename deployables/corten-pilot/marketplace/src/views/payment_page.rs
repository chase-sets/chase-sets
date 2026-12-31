//! A buyer's payment: a heading that says where the payment stands, with Back to
//! purchases, the payment summary (folded above the page on a phone, beside it from 64rem), a failed
//! or closed payment's notice with Retry payment, the deadline while it waits, the secure payment
//! step, the payment's history, staff's support details, and the purchases. A guest checkout's page
//! has no Back to purchases or Open purchase; its Retry payment is a form (see `payment`), and a
//! paid guest order offers Save this order, a link to the claim (see `guest_claim`).
//!
//! The secure payment step is Stripe's: the step's script (`payment_entry.js`) loads Stripe.js,
//! mounts the payment fields in the step and turns Confirm payment on once they are ready; Confirm
//! is Stripe's confirm in the browser. Without a script the step says it needs one. On a phone Confirm payment is also in a bar at the bottom with the total.
//!
//! While the payment waits for the buyer, the page's watch (an empty part and its `ReadAgain`) reads
//! the status part (see `payment`), which redraws the page's content once the status changes.
use std::time::Duration;

use corten::{i18n::Currency, prelude::*};

use super::{
    order_page::{display_reference, status_words},
    stripe_paper::StripePaper,
};
use crate::{
    api::{AccountPayment, BuyerAction, PaymentOrder, Side},
    app::url,
    clock::Clock,
    // `Defaults` by its name: payment_entry.js's `mount` takes its generated declaration.
    payment::{Defaults, GuestForm, PaymentScreen, Watch, WatchRoute},
    sign_in::Ask,
    text::{PaymentMsg, Pilot},
};
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    fold::Fold,
    heading::{BackLink, Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle},
    money::cents,
    numeric_value::{MoneyDisplay, NumericValue},
    surface::{Elevation, Surface},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        phone_summary::PhoneSummary,
    },
};

// Stripe.js and the theme in Stripe's terms, which both secure steps' scripts import
// (`payment_entry.js` here, `payment_setup.js` on the saved payment methods page).
corten::script::script!(pub mod stripe = "stripe.js");

/// The page's content, which the status part redraws.
#[derive(Id)]
pub struct PaymentContentId;
/// The page's watch over the payment's status.
#[derive(Id)]
pub struct PaymentWatchId;

/// An amount the API sent, in the request's locale (`formatMoney`), or as sent when it is not money.
fn money(t: PaymentMsg, amount: &str, currency: &str) -> String {
    match (platform::money::decimal(amount), Currency::parse(currency.trim())) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => format!("{amount} {}", currency.trim().to_ascii_uppercase()).trim().to_owned(),
    }
}

/// Whether an amount the API sent is more than nothing.
fn some(amount: &str) -> bool {
    cents(amount).is_some_and(|c| c > 0)
}

/// What the page is about, for its heading and the sentence under it. A payment that failed or was
/// cancelled has no sentence here: its notice says why and what to do.
fn heading(t: PaymentMsg, p: Pilot, screen: &PaymentScreen) -> (&'static str, Option<&'static str>) {
    if screen.deposits().is_some() {
        return (p.bank_deposits_title(), Some(p.bank_deposits_text()));
    }
    match screen.payment.status.as_str() {
        "pending-confirmation" if !screen.awaits_buyer() => (t.payment_in_progress(), Some(t.the_payment_is_being_updated_by())),
        "pending-confirmation" => (t.complete_your_payment(), Some(t.your_checkout_is_ready_confirm_payment())),
        "captured" => (t.payment_complete(), Some(t.payment_is_complete_and_the_covered())),
        "failed" => (t.payment_did_not_go_through(), None),
        "cancelled" => (t.payment_cancelled(), None),
        "refunded" => (t.payment_refunded(), Some(t.payment_refunded_in_full())),
        "partially-refunded" => (t.payment_partially_refunded(), Some(t.payment_refunded_in_part())),
        // Payments keeps the status once the dispute has ended.
        "disputed" => match screen.payment.dispute_state.as_deref() {
            Some("won") => (p.order_dispute_ended_title(), Some(p.order_dispute_won())),
            Some("lost") => (p.order_dispute_lost_title(), Some(p.order_dispute_lost())),
            _ => (t.payment_disputed(), Some(t.payment_dispute_opened())),
        },
        _ => (t.payment_in_progress(), Some(t.the_payment_is_being_updated_by())),
    }
}

/// The payment's history: when it started, what the provider told Payments, how it settled, and any
/// refund or dispute after that. The provider's own report of a step is that step, so it is not
/// listed twice, nor is a step it reported twice in the same minute.
fn history(clock: Clock, t: PaymentMsg, p: Pilot, screen: &PaymentScreen) -> Vec<(&'static str, &'static str, Option<String>)> {
    let payment = &screen.payment;
    let recorded = |at: &Option<String>, kind: &'static str| at.clone().map(|at| (kind, at));
    let settled = recorded(&payment.captured_at, "payment-captured")
        .or_else(|| recorded(&payment.failed_at, "payment-failed"))
        .or_else(|| recorded(&payment.cancelled_at, "payment-cancelled"));
    let refunded = recorded(&payment.refunded_at, "payment-refunded");
    // The provider reports a dispute again at every turn, and `disputed_at` moves with it: the first
    // report says when it opened.
    let opened = payment.provider_events.iter().find(|e| e.event_kind == "payment-disputed").map(|e| e.received_at.clone());
    let disputed = recorded(&opened.or_else(|| payment.disputed_at.clone()), "payment-disputed");
    let ended = recorded(&payment.dispute_ended_at, DISPUTE_ENDED);
    let reported = |step: &Option<(&'static str, String)>| {
        step.as_ref().and_then(|(kind, _)| payment.provider_events.iter().rposition(|e| e.event_kind == *kind))
    };
    let told = [reported(&settled), reported(&refunded)];
    // Stripe reports one capture for the charge and one for its checkout: the last stands for both.
    let captured = payment.provider_events.iter().rposition(|e| e.event_kind == "payment-captured");
    let (mut after, before): (Vec<_>, Vec<_>) = payment
        .provider_events
        .iter()
        .enumerate()
        .filter(|(n, _)| !told.contains(&Some(*n)))
        .filter(|(n, event)| event.event_kind != "payment-captured" || captured == Some(*n))
        .filter(|(_, event)| event.event_kind != "payment-disputed")
        .map(|(_, event)| (event.event_kind.as_str(), event.received_at.clone()))
        .partition(|(kind, _)| *kind == "payment-refunded");
    after.extend(refunded);
    after.extend(disputed);
    after.extend(ended);
    after.sort_by(|a, b| a.1.cmp(&b.1));

    let step = |(kind, at): (&str, String)| {
        let (says, tone) =
            if kind == DISPUTE_ENDED { (p.order_dispute_ended_title(), "accent") } else { provider_event(t, kind)? };
        Some((says, tone, Some(clock.moment(&at))))
    };
    let mut steps = vec![(t.payment_created(), "success", Some(clock.moment(&payment.created_at)))];
    steps.extend(before.into_iter().filter_map(step));
    match settled {
        Some(settled) => steps.extend(step(settled)),
        None if screen.deposits().is_some() => steps.push((p.bank_deposits_waiting(), "accent", None)),
        None if screen.awaits_buyer() => steps.push((t.ready_for_payment(), "accent", None)),
        None if after.is_empty() => steps.push((t.payment_in_progress(), "accent", None)),
        None => {}
    }
    steps.extend(after.into_iter().filter_map(step));
    steps.dedup();
    steps
}

/// A dispute's end, which no kind of provider report names.
const DISPUTE_ENDED: &str = "dispute-ended";

/// What the provider told Payments, in the page's words and tone. None for a report that is not the
/// buyer's to read, such as a fraud review.
fn provider_event(t: PaymentMsg, kind: &str) -> Option<(&'static str, &'static str)> {
    Some(match kind {
        "payment-authorized" => (t.provider_authorized_payment(), "accent"),
        "payment-captured" => (t.payment_captured(), "success"),
        "payment-failed" => (t.provider_reported_failure(), "danger"),
        "payment-cancelled" => (t.payment_cancelled_2(), "danger"),
        "payment-refunded" => (t.payment_refund_issued(), "accent"),
        "payment-disputed" => (t.payment_disputed(), "warning"),
        _ => return None,
    })
}

/// Save this order's address, carrying the receipt the page was read after
/// (`preserveFreshWriteMetadata`).
fn claim_place(screen: &PaymentScreen) -> crate::guest_claim::ClaimPlace {
    crate::guest_claim::ClaimPlace { after_write: screen.after_write.clone(), claim_continuation: None }
}

/// A label the catalog ends with `": "`, as a term.
fn term(label: &str) -> &str {
    label.trim_end_matches(": ")
}

/// The page: its content, which the status part redraws.
#[component(css)]
pub fn PaymentPage<'a>(t: PaymentMsg, p: Pilot, clock: Clock, screen: &'a PaymentScreen) -> impl Render {
    html! { <PaymentContent t={t} p={p} clock={clock} screen={screen} /> }
}

/// The page's content, a part of its own.
#[component(css = PaymentPage)]
pub fn PaymentContent<'a>(t: PaymentMsg, p: Pilot, clock: Clock, screen: &'a PaymentScreen) -> impl Patch {
    let payment = &screen.payment;
    let (title, says) = heading(t, p, screen);
    let total = MoneyDisplay::from(money(t, &payment.amount, &payment.currency_code));
    let closed = matches!(payment.status.as_str(), "failed" | "cancelled");
    let watching = screen.watch.as_ref().map(crate::payment::Watching::route);
    let retry = url::BuyerPaymentNew { place: crate::payment_start::StartPlace::of(&payment.order_ids) };
    html! {
        <div id={PaymentContentId} class={Page} data-payment={&payment.payment_id} data-status={&payment.status}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    if screen.guest {
                        <p class={Eyebrow {}}>{t.secure_checkout()}</p>
                    } else {
                        <BackLink href={&url::Purchases::default().href()} label={t.back_to_purchases()} />
                    }
                    <h1 class={PageTitle {}}>{title}</h1>
                    if let Some(says) = says {
                        <p>{says}</p>
                    }
                </div>
            </header>
            <PhoneSummary title={t.payment_summary()} note={None} amount={&total}>
                <Summary t={t} payment={payment} />
            </PhoneSummary>
            <div class={Flow}>
                <div class={Main}>
                    // Why Retry payment did not start one, even when the payment is no longer one to
                    // retry (a form drawn before it changed).
                    if let Some(error) = &screen.retry_error {
                        <div class={Callout::DANGER} role="alert">
                            <p class={Strong}>{t.could_not_retry_payment()}</p>
                            <p>{error}</p>
                        </div>
                    }
                    if closed {
                        <div class={Callout::WARNING} role="status">
                            if let Some(why) = payment.failure_message.as_deref().filter(|why| !why.is_empty()) {
                                <p class={Strong}>{why}</p>
                            }
                            <p>
                                {if payment.status == "cancelled" {
                                    t.this_secure_payment_session_is_no()
                                } else {
                                    t.try_again_or_use_another()
                                }}
                            </p>
                        </div>
                        if screen.guest {
                            <form method="post" action={url::GuestPayment { id: &payment.payment_id, place: Default::default() }}>
                                <button type="submit" class={primary()} name={GuestForm::FIELDS.intent} value="retry-payment">
                                    {t.retry_payment()}
                                </button>
                            </form>
                        } else {
                            <p><a class={primary()} href={&retry}>{t.retry_payment()}</a></p>
                        }
                    }
                    if let Some(deadline) = &screen.deadline {
                        <div class={Callout::INFO} role="status">
                            <p>{t.payment_deadline_description(&clock.moment(deadline))}</p>
                        </div>
                    }
                    if let Some(deposits) = screen.deposits() {
                        <Deposits p={p} clock={clock} deposits={deposits} />
                    } else if screen.awaits_buyer() {
                        <PaymentEntry
                            t={t}
                            entry={&Entry {
                                stripe: payment
                                    .processor_client_secret
                                    .as_deref()
                                    .zip(payment.processor_publishable_key.as_deref()),
                                redirect: payment.processor_redirect_url.as_deref(),
                                defaults: screen.defaults.as_ref(),
                                action: screen.status_action(),
                                since: &payment.status,
                                carry: Vec::new(),
                                charged: charged(t, payment, total.text()),
                            }}
                        />
                    }
                    // The claim's options (`guestClaimSection`), read after the write this page was. The
                    // page cannot tell whether Auth can claim the order, so the link promises nothing.
                    if screen.guest && payment.status == "captured" {
                        <p>
                            <a class={primary()} href={url::GuestClaim { id: &payment.payment_id, place: claim_place(screen) }}>
                                {t.account_options()}
                            </a>
                        </p>
                    }
                    <section
                        class={(Section, Surface { elevation: Elevation::Flush })}
                        aria-labelledby="payment-timeline-title"
                        data-surface-role="payment-timeline"
                    >
                        <h2 id="payment-timeline-title" class={PartTitle {}}>{t.event_timeline()}</h2>
                        <ol class={(Card, Timeline)}>
                            for (says, tone, at) in history(clock, t, p, screen) {
                                <li class={Step} data-tone={tone}>
                                    <p class={Strong}>{says}</p>
                                    if let Some(at) = at {
                                        <p class={Muted}>{at}</p>
                                    }
                                </li>
                            }
                        </ol>
                    </section>
                    if screen.support_details {
                        <SupportDetails t={t} clock={clock} payment={payment} />
                    }
                    <section
                        class={(Section, Surface { elevation: Elevation::Flush })}
                        aria-labelledby="payment-purchases-title"
                        data-surface-role="payment-purchases"
                    >
                        <h2 id="payment-purchases-title" class={PartTitle {}}>{t.purchases()}</h2>
                        <ul class={Rows}>
                            for order in &screen.orders {
                                <Purchase
                                    t={t}
                                    p={p}
                                    order={order}
                                    payment={payment}
                                    guest={screen.guest}
                                />
                            }
                        </ul>
                    </section>
                </div>
                <aside class={Aside} aria-label={t.payment_summary()}>
                    <Summary t={t} payment={payment} />
                </aside>
            </div>
            if let Some(from) = &watching {
                <PaymentWatch again={Some(from)} />
            }
        </div>
    }
}

/// The payment summary: the total and the fee in it, then how it is paid.
#[component(css = PaymentPage)]
fn Summary<'a>(t: PaymentMsg, payment: &'a AccountPayment) -> impl Render {
    let currency = payment.currency_code.as_str();
    let count = payment.order_ids.len();
    let purchases = if count == 1 { t.purchase_singular() } else { t.purchase_plural() };
    html! {
        <section
            class={(Card, SummaryCard, Surface { elevation: Elevation::Elevated })}
            aria-label={t.payment_summary()}
            data-surface-role="payment-summary"
        >
            <dl class={Breakdown}>
                <div class={Total}>
                    <dt>{t.total()}</dt>
                    <dd><NumericValue value={&money(t, &payment.amount, currency)} /></dd>
                </div>
                if some(&payment.marketplace_checkout_fee_amount) {
                    <div>
                        <dt>{t.includes_marketplace_checkout_fee()}</dt>
                        <dd><NumericValue value={&money(t, &payment.marketplace_checkout_fee_amount, currency)} /></dd>
                    </div>
                }
                if some(&payment.balance_credit_amount) {
                    <div>
                        <dt>{t.wallet_balance_used()}</dt>
                        <dd><NumericValue value={&money(t, &payment.balance_credit_amount, currency)} /></dd>
                    </div>
                }
                if some(&payment.processor_amount) {
                    <div>
                        <dt>
                            {if payment.payment_method_category.as_deref() == Some("bank-account") { t.bank_account() } else { t.card() }}
                        </dt>
                        <dd><NumericValue value={&money(t, &payment.processor_amount, currency)} /></dd>
                    </div>
                }
                if some(&payment.refunded_amount) {
                    <div>
                        <dt>{t.payment_refund_amount()}</dt>
                        <dd><NumericValue value={&money(t, &payment.refunded_amount, currency)} /></dd>
                    </div>
                }
            </dl>
            <p class={Muted}>
                {t.covers_purchases(crate::text::payment_msg::CoversPurchases { count: &count.to_string(), purchase_label: purchases })}
            </p>
            if payment.status == "captured" && some(&payment.balance_credit_amount) && !some(&payment.processor_amount) {
                <p class={Muted}>{t.this_purchase_was_covered_by_available()}</p>
            }
        </section>
    }
}

/// The small bank deposits the buyer confirms on the provider's page before the money is taken.
#[component(css = PaymentPage)]
fn Deposits<'a>(p: Pilot, clock: Clock, deposits: &'a BuyerAction) -> impl Render {
    html! {
        <section
            class={(Section, Entry, Surface { elevation: Elevation::Elevated })}
            aria-labelledby="bank-deposits-title"
            data-surface-role="bank-deposits"
        >
            <h2 id="bank-deposits-title" class={PartTitle {}}>{p.bank_deposits_step()}</h2>
            <div class={Body}>
                <p>
                    {if deposits.deposit_type == "descriptor-code" { p.bank_deposits_code() } else { p.bank_deposits_amounts() }}
                </p>
                if let Some(at) = &deposits.arrives_at {
                    <p>{p.bank_deposits_arrive(clock.day(at))}</p>
                }
                <p><a class={(primary(), Wide)} href={&deposits.url}>{p.bank_deposits_confirm()}</a></p>
            </div>
        </section>
    }
}

/// What the secure payment step needs, whichever page it is on: a payment's, or a card payment into
/// the prepaid balance (see `add_funds`).
pub struct Entry<'a> {
    /// The client secret and publishable key Stripe's fields are mounted from.
    pub stripe: Option<(&'a str, &'a str)>,
    /// The provider's own page, for a payment it hands off by address.
    pub redirect: Option<&'a str>,
    /// What Stripe's fields start with; none when they cannot be shown.
    pub defaults: Option<&'a Defaults>,
    /// Where the status form asks once Stripe confirms, and the status it asks from.
    pub action: String,
    pub since: &'a str,
    /// The rest of the status part's query.
    pub carry: Vec<(&'static str, &'a str)>,
    /// What Confirm payment charges, with its name, for the bar beside the button.
    pub charged: (&'static str, String),
}

/// With wallet balance in the payment, Confirm payment charges the card or bank account only its
/// part, so the bar beside the button says that amount and not the whole payment's.
fn charged(t: PaymentMsg, payment: &AccountPayment, total: &str) -> (&'static str, String) {
    if !some(&payment.balance_credit_amount) || !some(&payment.processor_amount) {
        return (t.total(), total.to_owned());
    }
    let bank = payment.payment_method_category.as_deref() == Some("bank-account");
    let method = if bank { t.bank_account() } else { t.card() };
    (method, money(t, &payment.processor_amount, &payment.currency_code))
}

/// The secure payment step (or the provider's own page, by address):
/// Stripe's fields, mounted by the script, Confirm payment (off until they are ready), and on a
/// phone the bar with the total and Confirm payment. Once Stripe confirms, the script sends the
/// step's hidden status form (a `GET` of the status part, `data-patch`), so the runtime reads the
/// part and draws its answer: a script may not draw markup from a string, since pages require
/// Trusted Types.
#[component(css = PaymentPage, js)]
pub fn PaymentEntry<'a>(t: PaymentMsg, entry: &'a Entry<'a>) -> impl Render {
    let (fields, skeleton, error, error_text, processing, status, until) = refs();
    let parts = js::Parts { fields, skeleton, error, error_text, processing, status, until };
    let w = Watch::FIELDS;
    html! {
        <section
            class={(Section, Entry, Surface { elevation: Elevation::Elevated })}
            aria-labelledby="payment-entry-title"
            data-payment-entry
            data-surface-role="payment-entry"
        >
            <h2 id="payment-entry-title" class={PartTitle {}}>{t.payment_details()}</h2>
            match entry.stripe {
                Some((secret, key)) => {
                    <div class={Body}>
                        <p>{t.payment_is_ready_enter_your_payment()}</p>
                        if let Some(defaults) = entry.defaults {
                            <div class={(Provider, StripePaper {})} data-theme="light" aria-busy="true">
                                <div ref={skeleton} class={Skeleton} aria-hidden="true"></div>
                                <div
                                    ref={fields}
                                    class={Fields}
                                    on:connect={js::mount(target, parts, key, secret, defaults, t.stripe_could_not_load(), signal)}
                                ></div>
                            </div>
                            <noscript><p class={Muted}>{t.stripe_can_only_load_in_the()}</p></noscript>
                            <div ref={error} class={Callout::DANGER} role="alert" hidden>
                                <p class={Strong}>{t.payment_issue()}</p>
                                <p ref={error_text}></p>
                            </div>
                            <div ref={processing} class={Callout::INFO} role="status" data-payment-processing hidden>
                                <p class={Strong}>{t.payment_in_progress()}</p>
                                <p>{t.the_payment_is_being_updated_by()}</p>
                            </div>
                            <form ref={status} method="get" action={&entry.action} data-patch hidden>
                                <input type="hidden" name={w.since} value={entry.since}>
                                <input type="hidden" ref={until} name={w.until} value="">
                                for (name, value) in &entry.carry {
                                    <input type="hidden" name={*name} value={*value}>
                                }
                            </form>
                            // A phone has the bar's button, so this one is drawn from 48rem only.
                            <button
                                type="button"
                                class={(primary(), Wide, InCard)}
                                data-payment-confirm
                                disabled
                                on:click={js::confirm(scope, parts, t.the_secure_processor_could_not_complete(), t.stripe_is_still_loading(), t.confirming_payment(), t.processing_payment())}
                            >
                                {t.confirm_payment()}
                            </button>
                            <div class={Bar} role="group" aria-label={t.payment_actions()}>
                                <p class={BarTotal}>
                                    <span class={Muted}>{entry.charged.0}</span>
                                    <span class={Strong}><NumericValue value={&entry.charged.1} /></span>
                                </p>
                                <button
                                    type="button"
                                    class={(primary(), Wide)}
                                    data-payment-confirm
                                    disabled
                                    on:click={js::confirm(scope, parts, t.the_secure_processor_could_not_complete(), t.stripe_is_still_loading(), t.confirming_payment(), t.processing_payment())}
                                >
                                    {t.confirm_payment()}
                                </button>
                            </div>
                        } else {
                            <div class={Callout::DANGER} role="alert">
                                <p class={Strong}>{t.payment_issue()}</p>
                                <p>{t.stripe_buyer_email_is_required()}</p>
                            </div>
                        }
                    </div>
                }
                None => {
                    if let Some(redirect) = entry.redirect {
                        <div class={Body}>
                            <p>{t.payment_is_ready_continue_to_the()}</p>
                            <p><a class={(primary(), Wide)} href={redirect}>{t.continue_to_secure_checkout()}</a></p>
                        </div>
                    } else {
                        <p class={Muted}>{t.secure_payment_confirmation_is_not_configured()}</p>
                    }
                }
            }
        </section>
    }
}

/// Staff's view of the provider's side (`showSupportDetails`), folded unless the payment failed.
#[component(css = PaymentPage)]
fn SupportDetails<'a>(t: PaymentMsg, clock: Clock, payment: &'a AccountPayment) -> impl Render {
    html! {
        let count = payment.provider_events.len().to_string();
        let status = t
            .provider_events_status_summary(crate::text::payment_msg::ProviderEventsStatusSummary {
                count: &count,
                status: &payment.processor_status,
            })
            .to_string();
        <Fold title={t.support_details()} note={Some(&status)} open={payment.failure_code.is_some()}>
            <dl class={Facts}>
                <div>
                    <dt>{term(t.internal_payment())}</dt>
                    <dd>{&payment.payment_id}</dd>
                </div>
                <div>
                    <dt>{term(t.account())}</dt>
                    <dd>{&payment.buyer_account_id}</dd>
                </div>
                if let Some(reference) = &payment.processor_payment_reference {
                    <div>
                        <dt>{term(t.processor_reference())}</dt>
                        <dd>{reference}</dd>
                    </div>
                }
                <div>
                    <dt>{term(t.processor_status())}</dt>
                    <dd>{&payment.processor_status}</dd>
                </div>
                <div>
                    <dt>{term(t.source())}</dt>
                    <dd>
                        {payment.source_context.as_deref().unwrap_or("direct")} " / "
                        {payment.source_reference_id.as_deref().unwrap_or("none")}
                    </dd>
                </div>
                <div>
                    <dt>{term(t.updated())}</dt>
                    <dd>{clock.moment(&payment.updated_at)}</dd>
                </div>
                <div>
                    <dt>{term(t.provider_events())}</dt>
                    <dd>{&count}</dd>
                </div>
                for event in &payment.provider_events {
                    <div>
                        <dt>{term(t.provider_event())}</dt>
                        <dd>{&event.provider_event_id} ": " {provider_event(t, &event.event_kind)}</dd>
                    </div>
                }
                if let Some(code) = &payment.failure_code {
                    <div>
                        <dt>{term(t.failure_code())}</dt>
                        <dd>{code}</dd>
                    </div>
                }
            </dl>
        </Fold>
    }
}

/// The order's status on its payment's page. Ordering hears of a payment a moment after Payments
/// does, so an order still waiting for money that was received is paid.
fn order_status<'a>(payment: &AccountPayment, order: &'a PaymentOrder) -> &'a str {
    match order.status.as_str() {
        "pending-payment" if payment.status == "captured" => "ready-for-fulfillment",
        status => status,
    }
}

/// One of the payment's purchases: its reference and status, its total, and Open purchase (the
/// pilot's purchase page).
#[component(css = PaymentPage)]
fn Purchase<'a>(t: PaymentMsg, p: Pilot, order: &'a PaymentOrder, payment: &'a AccountPayment, guest: bool) -> impl Render {
    let currency = payment.currency_code.as_str();
    html! {
        <li class={(Card, Line)}>
            <div class={Tight}>
                <p class={Strong}>{t.purchase()}{display_reference(&order.order_id)}</p>
                <p>
                    <span class={Badge { tone: BadgeTone::Primary, emphasis: BadgeEmphasis::Soft }}>
                        {status_words(p, Side::Buyer, order_status(payment, order))}
                    </span>
                </p>
            </div>
            <div class={Tight}>
                <p class={Muted}>{t.total()}</p>
                <p class={Strong}><NumericValue value={&money(t, &order.total_amount, currency)} /></p>
            </div>
            if !guest {
                <p>
                    <a class={outline()} href={url::Purchase { id: &order.order_id, after: Default::default() }}>
                        {t.open_purchase()}
                    </a>
                </p>
            }
        </li>
    }
}

/// The status part while the status is unchanged: the watch, empty, and while it has time left a
/// read of the part again in two seconds.
#[component]
pub fn PaymentWatch<'a>(again: Option<&'a WatchRoute<'a>>) -> impl Patch {
    let read = ReadAgain { after: Duration::from_secs(2) };
    html! {
        <p id={PaymentWatchId} hidden></p>
        match again {
            Some(WatchRoute::Account(from)) => { {read.from(from)} }
            Some(WatchRoute::Guest(from)) => { {read.from(from)} }
            Some(WatchRoute::Funds(from)) => { {read.from(from)} }
            None => {}
        }
    }
}

/// What a payment page that shows no payment offers to do next.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeNext {
    /// The account's purchases.
    Purchases,
    /// A guest whose link is no longer good: an account has the order, or there is more to buy.
    SignIn,
    /// Nothing: the page reads itself again, or the link works again later.
    Wait,
}

/// A payment the page cannot show: not found, still being prepared, or behind a link that is no
/// longer good.
#[component(css = PaymentPage)]
pub fn PaymentNotice(t: PaymentMsg, p: Pilot, title: &'static str, says: &'static str, next: NoticeNext) -> impl Render {
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    if next == NoticeNext::Purchases {
                        <BackLink href={&url::Purchases::default().href()} label={t.back_to_purchases()} />
                    } else {
                        <p class={Eyebrow {}}>{t.secure_checkout()}</p>
                    }
                    <h1 class={PageTitle {}}>{title}</h1>
                </div>
            </header>
            <div class={Callout::INFO} role="status">
                <p>{says}</p>
            </div>
            if next == NoticeNext::SignIn {
                <div class={NoticeActions}>
                    <a class={primary()} href={url::SignIn { ask: Ask::back_to(&url::Purchases::default().href()) }}>
                        {p.start_sign_in()}
                    </a>
                    <a class={outline()} href={url::Search::default()}>{p.notifications_browse()}</a>
                </div>
            }
        </div>
    }
}

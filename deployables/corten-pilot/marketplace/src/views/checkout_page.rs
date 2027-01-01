//! The buy checkout page's parts, after marketplace's `CheckoutSessionPage`: the header, the steps
//! (`PageStepper`), what a write was refused for and the page's one notice, then the checkout form
//! (`checkout-confirmation-form`) with a row per ready step and a section per step still to fill
//! in, or the payment's panel once Pay now started it; the order summary beside the form from
//! 64rem and in a disclosure above it on a phone; and on a phone the bar with the total and Pay now
//! (`CheckoutStickyActionBar`), which the in-form row replaces from 48rem.
//!
//! The form works without a script: Pay now writes the review again first when anything changed
//! since the totals were drawn, and the page says so. The page's script only says it sooner: a
//! change to a delivery, shipping or payment field marks the page, whose stylesheet then shows
//! "Totals need refresh" and Update totals in place of Pay now (marketplace's `markReviewStale`).
//!
//! A new card is the exception, as on marketplace's page since chase-sets/chase-sets#11670: with
//! Stripe's key set, the payment step mounts Stripe's fields for the quoted amount (`DeferredCard`),
//! Pay now stays off until they are ready, and pressing it has Stripe turn the card into a
//! confirmation token that the form then posts, so Checkout confirms the payment as it starts it.
//! Without the script Stripe's fields cannot load, and Pay now stays off.
//!
//! A purchase intent's page has no shipping or payment step, totals to refresh or notices: its summary prices
//! each line at the offer and says No payment today, and its one control is Submit offer.
use corten::{i18n::Currency, prelude::*, view::AttrValue};

use super::{
    left_out::LeftOut, on_public, order_page::display_reference, printing_line::PrintingLine, product_options::options,
    set_page::month_day, stripe_paper::StripePaper,
};
use crate::{
    api::{FulfillmentPreview, PaymentSummary, SessionLine},
    app::url,
    checkout::{
        CheckoutForm, ConfirmationScreen, ContactProblem, DeferredCard, Edit, MANUAL, NEW_METHOD, Notice, Place, Recovery,
        SHIPPING, Screen, signature, support_reference,
    },
    search::Terms,
    text::{CheckoutMsg, PaymentMsg, Pilot},
};
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    heading::{Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle, SubTitle},
    ink_foil::{AmountConclusion, AmountList},
    numeric_value::MoneyDisplay,
    surface::{Elevation, Surface},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        phone_summary::PhoneSummary,
        steps::{Step, StepState, Steps as KitSteps, StepsLayout},
        visually_hidden::VisuallyHidden,
    },
};

/// The checkout form, which the bar's Pay now also submits.
#[derive(Id, Clone, Copy)]
pub struct CheckoutFormId;

/// Why a guest's contact email was not saved, which the email field names.
#[derive(Id, Clone, Copy)]
pub struct ContactEmailErrorId;

/// An amount in dollars (`formatMoney(.., "USD")`), or the amount as sent when it is not money.
fn money(t: CheckoutMsg, amount: &str) -> MoneyDisplay {
    match (platform::money::decimal(amount), Currency::parse("USD")) {
        (Some(value), Some(usd)) => MoneyDisplay::Formatted(t.money(value, usd).to_string()),
        _ => MoneyDisplay::Fallback(amount.to_owned()),
    }
}

/// An amount, or Pending (`formatMoneyOrPending`).
fn money_or_pending(t: CheckoutMsg, amount: Option<&str>) -> MoneyDisplay {
    amount.filter(|a| !a.trim().is_empty()).map_or_else(|| MoneyDisplay::Fallback(t.page_pending().to_owned()), |a| money(t, a))
}

fn method_label(t: CheckoutMsg, method: &str) -> &'static str {
    match method {
        "bank-account" => t.page_bank_account(),
        "platform-credit" => t.page_platform_credit_only(),
        _ => t.page_card(),
    }
}

fn shipping_label(t: CheckoutMsg, option: &str) -> &'static str {
    match option {
        "expedited" => t.page_expedited(),
        "priority" => t.page_priority(),
        _ => t.page_standard_insured(),
    }
}

/// When the order is expected, in how many packages, and whether someone must sign for it: the
/// whole order's, not the first seller's.
fn estimate(t: CheckoutMsg, screen: &Screen) -> Option<String> {
    let arrival = screen.arrival()?;
    let window = match (month_day(arrival.earliest), month_day(arrival.latest)) {
        (Some(earliest), Some(latest)) if earliest != latest => Some(
            t.page_delivery_window(crate::text::checkout_msg::PageDeliveryWindow { earliest: &earliest, latest: &latest })
                .to_string(),
        ),
        (earliest, latest) => latest.or(earliest),
    };
    let facts = [
        window.map(|window| t.page_delivery_expected(&window).to_string()),
        (arrival.packages > 0).then(|| t.page_delivery_packages(arrival.packages).to_string()),
        arrival.signature.then(|| t.page_delivery_signature().to_owned()),
    ];
    let facts: Vec<String> = facts.into_iter().flatten().collect();
    // A preview with no days or packages yet still means shipping is chosen.
    Some(if facts.is_empty() { t.page_pending().to_owned() } else { facts.join(" \u{b7} ") })
}

/// A line's price from the preview (`previewLineForSessionLine`): the cart line's, the listing's,
/// or the product's.
fn line_amount<'a>(line: &SessionLine, preview: Option<&'a FulfillmentPreview>) -> Option<&'a str> {
    let lines = || preview.into_iter().flat_map(|p| &p.seller_groups).flat_map(|g| &g.lines);
    let found = lines()
        .find(|p| line.cart_line_id.as_deref().is_some_and(|id| p.line_key == id))
        .or_else(|| lines().find(|p| line.listing_id.is_some() && p.listing_id == line.listing_id))
        .or_else(|| lines().find(|p| p.product_id == line.product_id));
    found.and_then(|p| p.estimated_line_total_amount.as_deref())
}

/// A line's price on the summary: a purchase intent's offer (`offerPriceAmount`), else the
/// preview's.
fn line_price(t: CheckoutMsg, screen: &Screen, line: &SessionLine) -> MoneyDisplay {
    if screen.offer {
        money_or_pending(t, line.offer_price_amount.as_deref())
    } else {
        money_or_pending(t, line_amount(line, screen.preview.as_ref()))
    }
}

/// Each step's status (`buildCheckoutStepperItems`): complete once collected and collapsed,
/// current for the first still open, upcoming after it; Review is blocked while a line cannot be
/// bought. A guest's delivery and shipping are complete once given, though their form stays open.
fn steps(t: CheckoutMsg, screen: &Screen) -> Vec<(&'static str, &'static str, &'static str)> {
    let s = &screen.steps;
    let status = |ready: bool, open: bool, reached: bool| {
        if ready && !open {
            "complete"
        } else if reached {
            "current"
        } else {
            "upcoming"
        }
    };
    let contact = status(s.contact, s.show_contact, true);
    let delivery = if s.guest_delivery { "complete" } else { status(s.delivery, s.show_delivery, contact == "complete") };
    // A purchase intent has no shipping step, since an accepted offer ships standard, and no payment step.
    let shipping =
        if screen.offer || s.guest_shipping { "complete" } else { status(s.shipping, s.show_shipping, delivery == "complete") };
    let payment = if screen.offer {
        "complete"
    } else {
        status(s.payment, s.show_payment, contact == "complete" && shipping == "complete")
    };
    let all = [contact, delivery, shipping, payment].iter().all(|s| *s == "complete");
    let review = if !screen.can_confirm {
        "blocked"
    } else if all {
        "current"
    } else {
        "upcoming"
    };
    let mut steps = vec![
        (t.page_step_contact(), t.page_step_contact_description(), contact),
        (t.page_step_delivery(), t.page_step_delivery_description(), delivery),
        (t.page_step_shipping(), t.page_step_shipping_description(), shipping),
        (t.page_step_payment(), t.page_step_payment_description(), payment),
        (t.page_step_review(), t.page_step_review_description(), review),
    ];
    if screen.offer {
        steps.drain(2..4);
    }
    steps
}

/// A page that is not the checkout (marketplace's `CheckoutSessionRecoveryPage`). Every kind but
/// an unreadable checkout says the payment has not started, as marketplace's recoveries do;
/// `sign_in` is the sign-in back to this page, the second way out of access-required.
#[component(css = CheckoutPage)]
pub fn CheckoutRecovery<'a>(t: CheckoutMsg, p: Pilot, kind: Recovery, sign_in: &'a str) -> impl Render {
    let (title, description) = match kind {
        Recovery::NotFound => (t.route_checkout_session_not_found(), t.route_checkout_session_not_found_description()),
        Recovery::WrongAccount => {
            (t.route_checkout_belongs_to_another_account(), t.route_checkout_belongs_to_another_account_description())
        }
        Recovery::Preparing => (t.recovery_checkout_preparing(), t.recovery_checkout_preparing_auto_description()),
        Recovery::Unavailable => (t.route_checkout_unavailable(), t.route_checkout_unavailable_description()),
        Recovery::AccessRequired => (t.route_checkout_access_required(), t.route_checkout_access_required_description()),
        Recovery::CartChanged => (p.checkout_cart_changed_title(), p.checkout_cart_changed()),
    };
    let not_started = kind != Recovery::Unavailable;
    html! {
        <section class={(Panel, Lost)} data-recovery={format!("{kind:?}")}>
            <h1 class={PageTitle {}}>{title}</h1>
            <p class={Muted}>{description}</p>
            if not_started {
                <p class={Muted}>{t.route_payment_has_not_started()}</p>
            }
            <p class={Row}>
                if kind == Recovery::AccessRequired {
                    <a class={primary()} href={url::Search::default()}>{t.recovery_browse_marketplace()}</a>
                    <a class={outline()} href={sign_in}>{t.route_sign_in_to_continue()}</a>
                } else {
                    <a class={primary()} href={url::Cart::default()}>{t.recovery_view_buy_cart()}</a>
                    <a class={outline()} href={url::Search::default()}>{t.recovery_browse_marketplace()}</a>
                }
            </p>
        </section>
    }
}

/// The page.
#[component(css, js)]
pub fn CheckoutPage<'a>(t: CheckoutMsg, p: Pilot, pm: PaymentMsg, screen: &'a Screen) -> impl Render {
    let empty = screen.session.lines.is_empty();
    let copy = payment_copy(t, p, screen.recorded_payment.as_ref());
    let items = item_count(t, screen);
    html! {
        <div class={Checkout} data-checkout>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.page_secure_checkout()}</p>
                    <h1 class={PageTitle {}}>{t.page_checkout()}</h1>
                    // Orders waiting for payment take no change, so nothing here invites one.
                    if screen.session.payment_id.is_none() && !screen.cancelled && !screen.settled {
                        <p class={Muted}>
                            {if screen.offer {
                                t.page_confirm_shipping_place_purchase_intent()
                            } else if screen.guest {
                                t.page_simple_checkout_description()
                            } else {
                                t.page_signed_in_checkout_description()
                            }}
                        </p>
                    }
                </div>
                // Once the orders exist, the way back is to the account's purchases, not the cart.
                // It lets held stock go only when Pay now is withheld: a form's first submit is what
                // Enter in a field presses, which must not cancel a checkout that can still be paid.
                if !screen.can_confirm && screen.releases_for_cart() {
                    <button
                        type="submit"
                        class={outline()}
                        form={CheckoutFormId}
                        name={CheckoutForm::FIELDS.intent}
                        value="review-cart"
                        formnovalidate
                    >
                        {t.page_back_to_cart()}
                    </button>
                } else if screen.session.payment_id.is_none() && !screen.settled {
                    <a class={outline()} href={url::Cart::default()}>{t.page_back_to_cart()}</a>
                } else if !screen.guest {
                    <a class={outline()} href={url::Purchases::default()}>{p.recorded_payment_purchases()}</a>
                }
            </header>
            // Its totals are left out: nothing here can be paid any more.
            if screen.cancelled {
                <section class={Callout::SUCCESS} aria-labelledby="checkout-cancelled">
                    <h2 class={Strong} id="checkout-cancelled">{t.page_checkout_cancelled()}</h2>
                    <p role="status">{p.checkout_cancelled_text()}</p>
                    <p><a class={outline()} href={url::Search::default()}>{t.page_browse_marketplace()}</a></p>
                </section>
            } else if empty {
                <section class={(Panel, Lost)}>
                    <p class={Strong}>{t.page_your_cart_is_empty()}</p>
                    <p class={Muted}>{t.page_add_a_product_before_starting_checkout()}</p>
                    <p><a class={primary()} href={url::Search::default()}>{t.page_browse_marketplace()}</a></p>
                </section>
            } else {
                <PhoneSummary title={t.page_order_summary()} note={Some(items.as_str())} amount={&shown_total(t, screen)}>
                    <Summary t={t} p={p} screen={screen} in_disclosure={true} />
                </PhoneSummary>
                <div class={Flow}>
                    <section class={(Main, Surface { elevation: Elevation::Flush })} data-surface-role="checkout-workflow">
                        if screen.session.payment_id.is_none() {
                            <Stepper t={t} p={p} screen={screen} />
                        }
                        if let Some(error) = &screen.error {
                            <div class={Callout::DANGER} role="alert" data-checkout-error>
                                <p class={Strong}>{t.page_checkout_issue()}</p>
                                <p>{error}</p>
                            </div>
                        } else if screen.expired {
                            <div class={Callout::DANGER} role="alert" data-checkout-error>
                                <p class={Strong}>{t.recovery_checkout_handoff_expired()}</p>
                                <p>{t.recovery_checkout_handoff_expired_description()}</p>
                            </div>
                        } else if screen.preview_missing && !screen.settled {
                            <div class={Callout::DANGER} role="alert" data-checkout-error>
                                <p class={Strong}>{t.page_checkout_issue()}</p>
                                <p>{t.route_fulfillment_preview_temporarily_unavailable()}</p>
                            </div>
                        }
                        if screen.ambiguous {
                            <section class={Callout::WARNING} aria-labelledby="checkout-confirmation-result">
                                <h2 class={Strong} id="checkout-confirmation-result">
                                    {screen.held.map_or(t.page_confirmation_ambiguous_title(), |held| held.title(p))}
                                </h2>
                                <p role="status">
                                    {screen.held.map_or(t.page_confirmation_ambiguous_description(), |held| held.text(p))}
                                </p>
                                <p>
                                    <a
                                        class={outline()}
                                        href={url::BuyCheckout { id: &screen.session.session_id, place: Place::default() }}
                                    >
                                        {if screen.held.is_some() {
                                            p.checkout_payment_check()
                                        } else {
                                            t.page_confirmation_ambiguous_refresh()
                                        }}
                                    </a>
                                </p>
                            </section>
                        }
                        <PageNotice t={t} p={p} screen={screen} />
                        <LeftOut p={p} items={&screen.session.left_out()} />
                        if !screen.expired {
                            if let Some(payment) = &screen.session.payment_id {
                                <Confirmation t={t} screen={screen} payment={payment} copy={copy} />
                            } else {
                                <CheckoutFormPart t={t} p={p} pm={pm} screen={screen} />
                            }
                        }
                    </section>
                    <aside
                        class={(Aside, Surface { elevation: Elevation::Elevated })}
                        data-surface-role="checkout-summary"
                        aria-label={t.page_checkout_summary()}
                    >
                        <Summary t={t} p={p} screen={screen} in_disclosure={false} />
                    </aside>
                </div>
                if !screen.expired && screen.session.payment_id.is_none() {
                    <StickyBar t={t} p={p} screen={screen} />
                }
            }
        </div>
    }
}

fn item_count(t: CheckoutMsg, screen: &Screen) -> String {
    let count = screen.session.lines.iter().map(|line| line.quantity).sum::<u64>();
    let item_label = if count == 1 { t.start_item() } else { t.start_items() };
    t.start_item_count(crate::text::checkout_msg::StartItemCount { count, item_label }).to_string()
}

fn total(t: CheckoutMsg, screen: &Screen) -> MoneyDisplay {
    if screen.session.payment_id.is_some() {
        recorded_total(t, screen.recorded_payment.as_ref())
    } else {
        money_or_pending(t, screen.quoted_total())
    }
}

fn recorded_total(t: CheckoutMsg, payment: Option<&PaymentSummary>) -> MoneyDisplay {
    let value = payment.and_then(|p| Some((platform::money::decimal(&p.amount)?, Currency::parse(p.currency_code.trim())?)));
    match value {
        Some((amount, currency)) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
        None => MoneyDisplay::Fallback(t.confirmation_payment_total_pending().to_owned()),
    }
}

/// The total the summary and the bar show: No payment today for a purchase intent.
fn shown_total(t: CheckoutMsg, screen: &Screen) -> MoneyDisplay {
    if screen.offer { MoneyDisplay::Fallback(t.page_no_payment_today().to_owned()) } else { total(t, screen) }
}

/// The total's label (`totalsTotalLabel`).
fn total_label(t: CheckoutMsg, screen: &Screen) -> &'static str {
    if screen.offer {
        t.page_total()
    } else if screen.session.payment_id.is_some() {
        t.confirmation_payment_total()
    } else {
        t.page_payable_total()
    }
}

/// The steps (`PageStepper`), as the kit's `Steps`: a step is done, current, blocked (Review
/// while the session cannot be confirmed) or not started, with its words read after its name, and
/// its description under it from 40rem.
#[component(css = CheckoutPage)]
fn Stepper<'a>(t: CheckoutMsg, p: Pilot, screen: &'a Screen) -> impl Render {
    html! {
        let steps: Vec<Step> = steps(t, screen)
            .into_iter()
            .map(|(label, description, status)| Step { label, description: Some(description), link: None, state: step_state(p, status) })
            .collect();
        <div class={StepRow}>
            <KitSteps label={t.page_checkout_steps()} layout={StepsLayout::Row} steps={&steps} />
        </div>
    }
}

/// A step's status as the kit's state, with its words.
fn step_state(p: Pilot, status: &str) -> StepState<'static> {
    match status {
        "complete" => StepState::Done(p.steps_done()),
        "current" => StepState::Current,
        "blocked" => StepState::Blocked(p.steps_blocked()),
        _ => StepState::Todo(p.steps_not_started()),
    }
}

/// The way to fix a line that cannot be bought: the buy cart, or for Buy now, whose item was never
/// in the cart, other listings of it. The cart is a submit while this session may hold stock, so
/// what it holds is let go on the way there. `lead` is the page's one commit control.
#[component(css = CheckoutPage)]
fn WayOn<'a>(t: CheckoutMsg, p: Pilot, screen: &'a Screen, lead: bool) -> impl Render {
    let class = if lead { primary() } else { outline() };
    let wide = lead.then_some(Wide);
    html! {
        if let Some(item) = screen.buy_now() {
            <a class={(class, wide)} href={url::Search { terms: Terms { q: item.to_owned(), ..Terms::default() } }}>
                {p.checkout_find_another()}
            </a>
        } else if screen.releases_for_cart() {
            <button
                type="submit"
                class={(class, wide)}
                form={CheckoutFormId}
                name={CheckoutForm::FIELDS.intent}
                value="review-cart"
                formnovalidate
            >
                {t.page_review_buy_cart()}
            </button>
        } else {
            <a class={(class, wide)} href={url::Cart::default()}>{t.page_review_buy_cart()}</a>
        }
    }
}

/// The page's one notice (`CheckoutNoticeStack`), and "Totals need refresh", which the page's
/// script shows once a field changes. A line that cannot be bought keeps its notice instead, since
/// its totals cannot be refreshed.
#[component(css = CheckoutPage)]
fn PageNotice<'a>(t: CheckoutMsg, p: Pilot, screen: &'a Screen) -> impl Render {
    let buy_now = screen.buy_now().is_some();
    let notice: Option<(&str, String, Callout)> = screen.notice.as_ref().map(|n| match n {
        Notice::CartReview(_) if buy_now => {
            (p.checkout_listing_gone(), p.checkout_listing_gone_text().to_owned(), Callout::WARNING)
        }
        Notice::CartReview(count) => (
            t.page_checkout_needs_cart_review(),
            t.page_checkout_needs_cart_review_items(*count as u64).to_string(),
            Callout::WARNING,
        ),
        Notice::Short(_) => {
            let text = if buy_now { p.checkout_short_buy_now() } else { p.checkout_short_cart() };
            (p.checkout_short_title(), text.to_owned(), Callout::WARNING)
        }
        Notice::FulfillmentChanged(reasons) => (
            t.page_fulfillment_changed(),
            reasons.clone().unwrap_or_else(|| t.page_fulfillment_changed_description().to_owned()),
            Callout::WARNING,
        ),
        Notice::QuoteRequired => {
            (t.page_payment_quote_required(), t.page_payment_quote_required_description().to_owned(), Callout::INFO)
        }
        Notice::ReviewUpdated => (t.page_review_updated(), t.page_review_updated_description().to_owned(), Callout::SUCCESS),
        Notice::AwaitingPayment if screen.needs_quote => {
            let text = if screen.guest { p.checkout_no_total_guest() } else { p.checkout_no_total_text() };
            (p.checkout_no_total(), text.to_owned(), Callout::WARNING)
        }
        Notice::AwaitingPayment => (p.checkout_awaiting_payment(), p.checkout_awaiting_payment_text().to_owned(), Callout::INFO),
        Notice::FastCheckout { address, method } => (
            t.page_fast_checkout_ready(),
            t.page_fast_checkout_ready_description(crate::text::checkout_msg::PageFastCheckoutReadyDescription {
                address_label: address,
                payment_method_category: method,
            })
            .to_string(),
            Callout::SUCCESS,
        ),
        Notice::SavedPayment { address, method } => (
            t.page_saved_payment_step_ready(),
            t.page_saved_payment_step_ready_description(crate::text::checkout_msg::PageSavedPaymentStepReadyDescription {
                address_label: address,
                payment_method_category: method,
            })
            .to_string(),
            Callout::INFO,
        ),
        Notice::SavedAddress(address) => {
            (t.page_saved_address_ready(), t.page_saved_address_ready_description(address).to_string(), Callout::INFO)
        }
    });
    let blocked = matches!(screen.notice, Some(Notice::CartReview(_) | Notice::Short(_)));
    html! {
        if let (Some((title, description, tone)), true) = (&notice, blocked) {
            let short: &[String] = if let Some(Notice::Short(items)) = &screen.notice { items } else { &[] };
            // Pay now's answer takes focus: the page is new and nothing else on it says why.
            let answered = matches!(screen.notice, Some(Notice::Short(_)));
            <div
                class={*tone}
                role={if answered { "alert" } else { "status" }}
                tabindex={answered.then_some("-1")}
                autofocus={answered}
                data-checkout-notice
            >
                <p class={Strong}>{*title}</p>
                if !short.is_empty() {
                    <ul class={ShortItems}>
                        for item in short {
                            <li>{item}</li>
                        }
                    </ul>
                }
                <p>{description}</p>
                <p><WayOn t={t} p={p} screen={screen} lead={false} /></p>
            </div>
        } else if let Some((title, description, tone)) = notice {
            <div class={(tone, Drawn)} role="status" data-checkout-notice>
                <p class={Strong}>{title}</p>
                <p>{description}</p>
            </div>
        }
        if !screen.offer && !blocked {
            <div class={(Callout::WARNING, StaleOnly)} role="status" data-checkout-stale>
                if screen.settled {
                    <p class={Strong}>{p.checkout_method_changed()}</p>
                    <p>{p.checkout_method_changed_text()}</p>
                } else {
                    <p class={Strong}>{t.page_totals_need_refresh()}</p>
                    <p>{t.page_totals_need_refresh_description()}</p>
                }
            </div>
        }
    }
}

/// The checkout form: its hidden fields, the ready steps' rows, each open step, Pay now and the
/// policies.
#[component(css = CheckoutPage, js = CheckoutPage)]
fn CheckoutFormPart<'a>(t: CheckoutMsg, p: Pilot, pm: PaymentMsg, screen: &'a Screen) -> impl Render {
    let f = CheckoutForm::FIELDS;
    let s = &screen.session;
    let id = s.session_id.as_str();
    let a = &screen.address;
    let payment = screen.payment.as_ref();
    let (eligible, selected) = screen.authenticity();
    let offer = screen.preview.as_ref().and_then(|p| p.authenticity_check_offer.as_ref());
    let credit = if screen.wallet_unavailable {
        String::new()
    } else {
        payment
            .map(|p| p.wallet_credit.requested_amount.clone())
            .or_else(|| screen.wallet.as_ref().map(|w| w.balance().to_owned()))
            .unwrap_or_else(|| "0.00".into())
    };
    let option = s.shipping_option.as_deref().unwrap_or("standard");
    // Orders are paid with the address they were made for, word for word: the saved one it came from
    // may read differently by now.
    let picked = a.shipping_address_id.clone().filter(|_| !screen.settled).unwrap_or_else(|| MANUAL.into());
    let text = |v: &Option<String>| v.clone().unwrap_or_default();
    let steps = &screen.steps;
    html! {
        <form
            id={CheckoutFormId}
            class={Form}
            method="post"
            action={url::BuyCheckout { id, place: screen.shown.clone() }}
            on:change={js::stale(event)}
            on:input={js::stale(event)}
            on:submit={js::pay(event, f.confirmation_token_id)}
        >
            <input
                type="hidden"
                name={f.fulfillment_preview_revision}
                value={screen.confirm_revision.as_deref().unwrap_or("")}
            >
            <input
                type="hidden"
                name={f.marketplace_checkout_fee_quote_fingerprint}
                value={payment.map_or("", |p| p.marketplace_checkout_fee.quote_fingerprint.as_str())}
            >
            <input type="hidden" name={f.requested_balance_credit_amount} value={&credit}>
            <input type="hidden" name={f.payment_method_category} value={&screen.method}>
            <input type="hidden" name={f.reviewed_shipping_option} value={option}>
            <input type="hidden" name={f.reviewed_shipping_address_signature} value={signature(a)}>
            <input type="hidden" name={f.shipping_drawn_address_id} value={&picked}>
            <input
                type="hidden"
                name={f.acknowledged_material_changes}
                value={if screen.confirm_acknowledged { "true" } else { "" }}
            >
            <input type="hidden" name={f.accelerated_saved_payment} value={if screen.accelerated { "true" } else { "" }}>
            // Stripe's token for the card the payment step took, which Pay now's handler fills.
            <input type="hidden" name={f.confirmation_token_id} value="">
            // Verifying leaves this page, so it is offered before anything is typed here.
            if let Some(verify) = screen.verify_email.as_ref().filter(|_| screen.can_confirm) {
                <div class={Callout::INFO} data-verify-first>
                    <p class={Strong}>{p.checkout_verify_first()}</p>
                    <p>{p.checkout_verify_first_text()}</p>
                    <p><a class={outline()} href={verify.as_str()}>{p.checkout_verify_first_link()}</a></p>
                </div>
            }
            if steps.rows() {
                <SavedRows t={t} screen={screen} />
            }
            <Contact t={t} screen={screen} />
            if steps.show_delivery {
                <fieldset class={Part} data-step="delivery">
                    <legend class={PartTitle {}}>{t.page_delivery()}</legend>
                    if !steps.guest_delivery {
                        <p class={Muted}>
                            {if screen.offer {
                                t.page_destination_required_for_purchase_intent()
                            } else {
                                t.page_destination_required_for_sales_tax()
                            }}
                        </p>
                    }
                    if !screen.addresses.is_empty() {
                        <label class={Field}>
                            <span class={Label}>{t.page_saved_shipping_address()}</span>
                            <select name={f.shipping_address_id}>
                                <option value={MANUAL} selected={picked == MANUAL}>{t.page_enter_a_new_address()}</option>
                                for saved in &screen.addresses {
                                    <option value={&saved.shipping_address_id} selected={picked == saved.shipping_address_id}>
                                        if saved.is_default {
                                            {t.page_default_address_option(&saved.label)}
                                        } else {
                                            {&saved.label}
                                        }
                                    </option>
                                }
                            </select>
                        </label>
                    } else {
                        <input type="hidden" name={f.shipping_address_id} value={MANUAL}>
                    }
                    <div class={Fields}>
                        <TextField
                            label={t.page_recipient_name()}
                            name={f.shipping_name}
                            value={&a.name}
                            auto="shipping name"
                            required
                        />
                        <TextField
                            label={t.page_company()}
                            name={f.shipping_company}
                            value={&text(&a.company)}
                            auto="shipping organization"
                            required={false}
                        />
                        <label class={Field}>
                            <span class={Label}>{t.page_country()}</span>
                            <select name={f.shipping_country} autocomplete="shipping country">
                                <option value="US" selected>{t.page_country_united_states()}</option>
                            </select>
                        </label>
                        <TextField
                            label={t.page_address_line1()}
                            name={f.shipping_line1}
                            value={&a.line1}
                            auto="shipping address-line1"
                            required
                        />
                        <TextField
                            label={t.page_address_line2()}
                            name={f.shipping_line2}
                            value={&text(&a.line2)}
                            auto="shipping address-line2"
                            required={false}
                        />
                        <TextField
                            label={t.page_city()}
                            name={f.shipping_city}
                            value={&a.city}
                            auto="shipping address-level2"
                            required
                        />
                        <TextField
                            label={t.page_state()}
                            name={f.shipping_state}
                            value={&a.state}
                            auto="shipping address-level1"
                            required
                        />
                        <TextField
                            label={t.page_postal_code()}
                            name={f.shipping_postal_code}
                            value={&a.postal_code}
                            auto="shipping postal-code"
                            required
                        />
                        <TextField
                            label={t.page_phone()}
                            name={f.shipping_phone}
                            value={&text(&a.phone)}
                            auto="shipping tel"
                            required={false}
                        />
                    </div>
                </fieldset>
            } else {
                <input type="hidden" name={f.shipping_address_id} value={&picked}>
                <input type="hidden" name={f.shipping_name} value={&a.name}>
                <input type="hidden" name={f.shipping_company} value={text(&a.company)}>
                <input type="hidden" name={f.shipping_country} value={&a.country}>
                <input type="hidden" name={f.shipping_line1} value={&a.line1}>
                <input type="hidden" name={f.shipping_line2} value={text(&a.line2)}>
                <input type="hidden" name={f.shipping_city} value={&a.city}>
                <input type="hidden" name={f.shipping_state} value={&a.state}>
                <input type="hidden" name={f.shipping_postal_code} value={&a.postal_code}>
                <input type="hidden" name={f.shipping_phone} value={text(&a.phone)}>
            }
            if steps.show_shipping {
                <fieldset class={Part} data-step="shipping">
                    <legend class={PartTitle {}}>{t.page_shipping_method()}</legend>
                    <p class={Muted}>{t.page_shipping_method_description()}</p>
                    <label class={Field}>
                        <span class={Label}>{t.page_shipping_option()}</span>
                        <select name={f.shipping_option}>
                            for choice in SHIPPING {
                                <option value={choice} selected={choice == option}>{shipping_label(t, choice)}</option>
                            }
                        </select>
                    </label>
                    match estimate(t, screen) {
                        Some(summary) => {
                            <div class={Callout::INFO}>
                                <p class={Strong}>{t.page_delivery_estimate()}</p>
                                <p>{summary}</p>
                            </div>
                        }
                        None => {
                            <div class={Callout::INFO}>
                                <p class={Strong}>{t.page_shipping_after_address()}</p>
                                <p>{t.page_shipping_after_address_description()}</p>
                            </div>
                        }
                    }
                    if let Some(offer) = offer.filter(|_| eligible) {
                        <label class={Check}>
                            <input type="checkbox" name={f.authenticity_check_opt_in} value="true" checked={selected}>
                            <span>
                                <span class={Strong}>{t.page_authenticity_check_opt_in(money(t, &offer.fee_amount).text())}</span>
                                <span class={StepDescription}>{t.page_authenticity_check_opt_in_description()}</span>
                            </span>
                        </label>
                        <input
                            type="hidden"
                            name={f.authenticity_check_opt_in_quote_fingerprint}
                            value={&offer.quote_fingerprint}
                        >
                    } else {
                        <input
                            type="hidden"
                            name={f.authenticity_check_opt_in_quote_fingerprint}
                            value={s.authenticity_check_opt_in.as_ref().and_then(|o| o.quote_fingerprint.as_deref()).unwrap_or("")}
                        >
                    }
                </fieldset>
            } else if !screen.offer {
                <input type="hidden" name={f.shipping_option} value={option}>
                <input type="hidden" name={f.authenticity_check_opt_in} value={if selected { "true" } else { "false" }}>
                <input
                    type="hidden"
                    name={f.authenticity_check_opt_in_quote_fingerprint}
                    value={offer.map_or("", |o| o.quote_fingerprint.as_str())}
                >
            }
            <PaymentPart t={t} p={p} pm={pm} screen={screen} />
            <div class={CommitRow}>
                // When a cart's line cannot be bought, the way on beside this is the cart itself.
                if !screen.settled && (screen.can_confirm || screen.buy_now().is_some()) {
                    <a class={outline()} href={url::Cart::default()}>{t.page_back_to_cart()}</a>
                }
                <Commit t={t} p={p} screen={screen} in_form />
            </div>
            // After Pay now, never the form's first submit: Verify email in its place is only a link.
            if screen.holds_stock() && screen.can_confirm && screen.verify_email.is_none() {
                <section class={Policies} aria-labelledby="checkout-cancel">
                    <h2 class={SubTitle {}} id="checkout-cancel">{t.page_cancel_checkout_title()}</h2>
                    <p class={Muted}>{t.page_cancel_checkout_description()}</p>
                    <p>
                        <button type="submit" class={outline()} name={f.intent} value="cancel-checkout" formnovalidate>
                            {t.page_cancel_checkout()}
                        </button>
                    </p>
                </section>
            }
            <section class={Policies} aria-label={t.policy_label()}>
                <p class={Row}>
                    <a href={on_public("/terms")}>{t.policy_terms()}</a>
                    <a href={on_public("/privacy")}>{t.policy_privacy()}</a>
                    <a href={on_public("/refunds-and-returns")}>{t.policy_refunds()}</a>
                </p>
                <p class={Muted}>{t.policy_description()}</p>
                if screen.guest {
                    <p class={Muted}>{t.page_guest_data_description()}</p>
                }
            </section>
        </form>
    }
}

#[component(css = CheckoutPage)]
fn TextField<'a, N: AttrValue>(label: &'a str, name: N, value: &'a str, auto: &'a str, required: bool) -> impl Render {
    html! {
        <label class={Field}>
            <span class={Label}>{label}</span>
            <input type="text" name={name} value={value} autocomplete={auto} required={required}>
        </label>
    }
}

/// The Payment step: the method, a saved method, a new card's fields, saving this one, and what
/// comes next.
#[component(css = CheckoutPage)]
fn PaymentPart<'a>(t: CheckoutMsg, p: Pilot, pm: PaymentMsg, screen: &'a Screen) -> impl Render {
    let f = CheckoutForm::FIELDS;
    let retry = html! {
        if screen.wallet_unavailable {
            <div class={Callout::WARNING} role="status">
                <p class={Strong}>{t.page_wallet_unavailable()}</p>
                <p>{t.page_wallet_unavailable_description()}</p>
                <p>
                    <button type="submit" class={outline()} name={f.intent} value="retry-wallet-balance" formnovalidate>
                        {t.page_retry_wallet()}
                    </button>
                </p>
            </div>
        }
        if screen.balance_withheld() {
            <div class={Callout::INFO} role="status">
                <p class={Strong}>{p.checkout_balance_unusable()}</p>
                <p>{p.checkout_balance_unusable_text()}</p>
                if screen.review_terms {
                    <a class={outline()} href={crate::consents::review(&format!("checkout:{}", screen.session.session_id))}>
                        {p.account_pages_agreements_link()}
                    </a>
                }
            </div>
        }
    };
    html! {
        if screen.steps.show_payment {
            <fieldset class={Part} data-step="payment">
                <legend class={PartTitle {}}>{t.page_payment()}</legend>
                <p class={Muted}>{t.page_payment_section_description()}</p>
                {retry}
                <label class={Field}>
                    <span class={Label}>{t.page_payment_method()}</span>
                    <select name={f.preview_payment_method_category}>
                        for method in &screen.methods {
                            <option value={method} selected={*method == screen.method}>{method_label(t, method)}</option>
                        }
                    </select>
                </label>
                if !screen.instruments.is_empty() {
                    <label class={Field}>
                        <span class={Label}>{t.page_saved_payment()}</span>
                        <select name={f.saved_checkout_instrument_id}>
                            for i in &screen.instruments {
                                <option
                                    value={&i.instrument_id}
                                    selected={screen.instrument.as_ref().is_some_and(|s| s.instrument_id == i.instrument_id)}
                                >
                                    if i.is_default {
                                        {t.page_default_saved_payment_option(&i.display_label)}
                                    } else {
                                        {&i.display_label}
                                    }
                                </option>
                            }
                            <option value={NEW_METHOD} selected={screen.instrument.is_none()}>
                                {if screen.method == "card" { p.checkout_new_card() } else { p.checkout_new_bank_account() }}
                            </option>
                        </select>
                    </label>
                }
                // A new card's fields: Stripe mounts them once the page has its script, and Pay
                // now turns on when they are ready.
                if let Some(card) = &screen.card {
                    <CardEntry pm={pm} card={card} />
                }
                if screen.can_save_payment && screen.instrument.is_none() && screen.method != "platform-credit" {
                    <label class={Check}>
                        <input type="checkbox" name={f.save_payment_method_for_future} value="true">
                        <span>
                            <span class={Strong}>{t.page_save_payment_method()}</span>
                            <span class={StepDescription}>{t.page_save_payment_method_description()}</span>
                        </span>
                    </label>
                }
                // With a quote the total is on the page, so there is nothing more to say.
                if screen.payment.is_none() && !screen.settled {
                    <div class={Callout::INFO}>
                        <p class={Strong}>{t.page_payment_review_next()}</p>
                        if let Some(w) = &screen.wallet {
                            <p>
                                {t.page_payment_review_next_with_wallet(crate::text::checkout_msg::PagePaymentReviewNextWithWallet { amount: w.balance(), currency: &w.currency_code.to_uppercase() })}
                            </p>
                        } else {
                            <p>{t.page_payment_review_next_description()}</p>
                        }
                    </div>
                }
            </fieldset>
        } else {
            {retry}
            <input type="hidden" name={f.preview_payment_method_category} value={&screen.method}>
            if let Some(i) = &screen.instrument {
                <input type="hidden" name={f.saved_checkout_instrument_id} value={&i.instrument_id}>
            }
        }
    }
}

/// A new card's fields: the skeleton until Stripe mounts them, what Stripe could not complete, and
/// without the script that Stripe needs it.
#[component(css = CheckoutPage, js = CheckoutPage)]
fn CardEntry<'a>(pm: PaymentMsg, card: &'a DeferredCard) -> impl Render {
    let (fields, skeleton, error, error_text) = refs();
    let parts = js::Parts { fields, skeleton, error, error_text };
    html! {
        <div class={CardEntryPart}>
            <div class={(Provider, StripePaper {})} data-theme="light" aria-busy="true">
                <div ref={skeleton} class={Skeleton} aria-hidden="true"></div>
                <div
                    ref={fields}
                    class={ProviderFields}
                    on:connect={js::mount(target, parts, scope, card, pm.stripe_could_not_load(), pm.the_secure_processor_could_not_complete(), signal)}
                ></div>
            </div>
            <noscript><p class={Muted}>{pm.stripe_can_only_load_in_the()}</p></noscript>
            <div ref={error} class={Callout::DANGER} role="alert" hidden>
                <p class={Strong}>{pm.payment_issue()}</p>
                <p ref={error_text}></p>
            </div>
        </div>
    }
}

/// The ready steps as rows, each with Edit (`CheckoutSavedInfoSection`): a link to the page with
/// that step open.
#[component(css = CheckoutPage)]
fn SavedRows<'a>(t: CheckoutMsg, screen: &'a Screen) -> impl Render {
    let s = &screen.steps;
    let a = &screen.address;
    let edit = |step: Edit| url::BuyCheckout { id: &screen.session.session_id, place: screen.place.editing(step) };
    let region = [a.state.trim(), a.postal_code.trim()].iter().filter(|v| !v.is_empty()).copied().collect::<Vec<_>>().join(" ");
    let locality = [a.city.trim(), region.as_str()].iter().filter(|v| !v.is_empty()).copied().collect::<Vec<_>>().join(", ");
    let line2 = a.line2.as_deref().unwrap_or("").trim();
    let place = [a.line1.trim(), line2, locality.as_str(), a.country.trim()]
        .iter()
        .filter(|v| !v.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(", ");
    let phone = a.phone.as_deref().unwrap_or("").trim();
    let contact_text = if phone.is_empty() {
        t.page_contact_row_supporting().to_owned()
    } else {
        t.page_contact_row_supporting_phone(phone).to_string()
    };
    let option = shipping_label(t, screen.session.shipping_option.as_deref().unwrap_or("standard"));
    let fast = screen.instrument.as_ref().is_some_and(|i| i.confirmation_experience == "off-session-token");
    // Orders keep their shipping even while the quote that dates it cannot be read.
    let arrives = estimate(t, screen).or_else(|| screen.settled.then(|| t.page_pending().to_owned()));
    html! {
        <section class={(Part, Rows)} aria-labelledby="checkout-details">
            <h2 class={PartTitle {}} id="checkout-details">{t.page_saved_checkout_details()}</h2>
            <ul class={RowList}>
                if s.contact {
                    <SavedRow
                        label={t.page_contact()}
                        value={screen.bound_contact().map_or(a.email.as_deref().unwrap_or(""), |(_, name)| name)}
                        detail={screen.bound_contact().map_or(contact_text.as_str(), |(email, _)| email)}
                        ready={t.page_ready()}
                        status={BadgeTone::Success}
                        edit={(!s.show_contact && !screen.guest && !screen.settled).then(|| (edit(Edit::Contact).href(), t.page_edit_contact()))}
                    />
                }
                if s.delivery {
                    <SavedRow
                        label={t.page_ship_to()}
                        value={&a.name}
                        detail={&place}
                        ready={t.page_ready()}
                        status={BadgeTone::Success}
                        edit={(!s.show_delivery && !screen.settled).then(|| (edit(Edit::Delivery).href(), t.page_edit_delivery()))}
                    />
                }
                if let Some(summary) = arrives.filter(|_| s.shipping) {
                    <SavedRow
                        label={t.page_shipping()}
                        value={option}
                        detail={&summary}
                        ready={t.page_ready()}
                        status={BadgeTone::Success}
                        edit={(!s.show_shipping && !screen.settled).then(|| (edit(Edit::Shipping).href(), t.page_edit_shipping()))}
                    />
                }
                if let Some(i) = screen.instrument.as_ref().filter(|_| s.payment) {
                    <SavedRow
                        label={t.page_payment()}
                        value={&i.display_label}
                        detail={if fast { t.page_saved_payment_row_supporting_fast() } else { t.page_saved_payment_row_supporting_secure_step() }}
                        ready={if screen.payment.is_some() { t.page_ready() } else { t.page_review_required() }}
                        status={if screen.payment.is_some() { BadgeTone::Success } else { BadgeTone::Warning }}
                        edit={(!s.show_payment).then(|| (edit(Edit::Payment).href(), t.page_edit_payment()))}
                    />
                }
            </ul>
        </section>
    }
}

#[component(css = CheckoutPage)]
fn SavedRow<'a>(
    label: &'a str,
    value: &'a str,
    detail: &'a str,
    ready: &'a str,
    status: BadgeTone,
    edit: Option<(String, &'a str)>,
) -> impl Render {
    html! {
        <li class={SavedItem}>
            <div class={SavedText}>
                <p class={Label}>{label}</p>
                <p class={Strong}>{value}</p>
                <p class={Muted}>{detail}</p>
            </div>
            <div class={SavedEnd}>
                <span class={Badge { tone: status, emphasis: BadgeEmphasis::Soft }}>{ready}</span>
                if let Some((href, text)) = &edit {
                    <a class={outline()} href={href}>{*text}</a>
                }
            </div>
        </li>
    }
}

/// The one commit control (`checkoutCommitButton`): the way to fix a line that cannot be bought
/// (`WayOn`), Verify your email to pay while Auth withholds payment pending it, Update totals while
/// there is no quote, else Pay now, which the page's script swaps for Update totals once a field
/// changes. With a new card's fields on the page, Pay now starts off and the script turns it on
/// once they are ready (`paymentEntryPending`).
#[component(css = CheckoutPage)]
fn Commit<'a>(t: CheckoutMsg, p: Pilot, screen: &'a Screen, in_form: bool) -> impl Render {
    let f = CheckoutForm::FIELDS;
    let form = (!in_form).then_some(CheckoutFormId);
    // The orders keep their totals; only the payment method can still change what is charged.
    let refresh = if screen.settled { p.checkout_check_total() } else { t.page_update_totals() };
    let pay = if screen.accelerated {
        let label = screen.instrument.as_ref().map_or_else(|| screen.method.replace('-', " "), |i| i.display_label.clone());
        t.page_pay_now_with_saved_payment(&label).to_string()
    } else {
        t.page_pay_now().to_owned()
    };
    html! {
        if screen.offer {
            <button
                type="submit"
                class={(primary(), Wide)}
                form={form}
                name={f.intent}
                value="confirm-checkout"
                data-commit="offer"
                disabled={screen.ambiguous}
            >
                {t.page_place_purchase_intent()}
            </button>
        } else if screen.contact_unavailable() {
            // Nothing can be confirmed until the guest's contact can be read (`contactUnavailable`).
            <button type="submit" class={(primary(), Wide)} form={form} name={f.intent} value="confirm-checkout" disabled>
                {t.page_pay_now()}
            </button>
        } else if !screen.can_confirm {
            <WayOn t={t} p={p} screen={screen} lead />
        } else if let Some(verify) = &screen.verify_email {
            <a class={(primary(), Wide)} href={verify.as_str()}>{t.page_verify_email_to_pay()}</a>
        } else if screen.needs_quote {
            <button
                type="submit"
                class={(primary(), Wide)}
                form={form}
                name={f.intent}
                value="refresh-checkout-preview"
                data-commit="refresh"
                disabled={screen.ambiguous}
            >
                {refresh}
            </button>
        } else {
            <button
                type="submit"
                class={(primary(), Wide, PayOnly)}
                form={form}
                name={f.intent}
                value="confirm-checkout"
                data-commit="pay"
                disabled={screen.ambiguous || screen.card.is_some()}
            >
                {pay}
            </button>
            <button
                type="submit"
                class={(primary(), Wide, StaleOnly)}
                form={form}
                name={f.intent}
                value="refresh-checkout-preview"
                data-commit="refresh"
                disabled={screen.ambiguous}
            >
                {refresh}
            </button>
        }
    }
}

/// The Contact step (`CheckoutContactSection`): the email while the step is open, else a hidden
/// copy of it. A guest whose contact Auth does not hold also enters a name, and is told why the
/// last save failed; a guest whose contact Auth could not read is told so instead of a form.
#[component(css = CheckoutPage)]
fn Contact<'a>(t: CheckoutMsg, screen: &'a Screen) -> impl Render {
    let f = CheckoutForm::FIELDS;
    let email = screen.contact_email();
    let entry = screen.guest && !screen.offer && screen.bound_contact().is_none();
    let attempt = screen.contact_attempt.as_ref();
    let problem = attempt.map(|a| a.problem);
    let email_error = match problem {
        Some(ContactProblem::SignInRequired) => Some(t.page_contact_sign_in_required()),
        Some(ContactProblem::Invalid) => Some(t.page_contact_invalid()),
        _ => None,
    };
    html! {
        if screen.contact_unavailable() {
            <div class={Callout::WARNING} role="status" data-checkout-contact-unavailable>
                <p class={Strong}>{t.page_contact_unavailable_title()}</p>
                <p>{t.page_contact_unavailable_description()}</p>
            </div>
        } else if screen.steps.show_contact {
            <fieldset class={Part}>
                <legend class={PartTitle {}}>{t.page_contact()}</legend>
                if entry {
                    <label class={Field}>
                        <span class={Label}>{t.page_contact_name()}</span>
                        <input
                            type="text"
                            name={f.contact_name}
                            value={attempt.map_or("", |a| a.name.as_str())}
                            autocomplete="name"
                            required
                        >
                    </label>
                }
                <label class={Field}>
                    <span class={Label}>{t.page_email()}</span>
                    <input
                        type="email"
                        name={f.shipping_email}
                        value={email}
                        autocomplete="email"
                        required={!screen.offer}
                        aria-invalid={email_error.is_some().then_some("true")}
                        aria-describedby={email_error.is_some().then_some(ContactEmailErrorId)}
                    >
                </label>
                if let Some(error) = email_error {
                    <p id={ContactEmailErrorId} class={FieldError} role="alert">{error}</p>
                }
                if let Some(href) = screen.contact_sign_in.as_deref().filter(|_| problem == Some(ContactProblem::SignInRequired)) {
                    <a class={outline()} href={href}>{t.page_contact_sign_in()}</a>
                }
                if problem == Some(ContactProblem::RetryLater) {
                    <div class={Callout::WARNING} role="status">
                        <p>{t.page_contact_retry_later()}</p>
                    </div>
                }
            </fieldset>
        } else {
            <input type="hidden" name={f.shipping_email} value={email}>
            if screen.contact_locked {
                <div class={Callout::INFO} role="status">
                    <p>{t.page_contact_locked()}</p>
                </div>
            }
        }
    }
}

/// The bar a phone keeps at the bottom: the total and Pay now (`CheckoutStickyAction`).
#[component(css = CheckoutPage)]
fn StickyBar<'a>(t: CheckoutMsg, p: Pilot, screen: &'a Screen) -> impl Render {
    html! {
        <section class={Bar} aria-label={t.page_checkout_summary()}>
            <div class={BarTotal}>
                <p class={Label}>{total_label(t, screen)}</p>
                <p class={Amount}>{shown_total(t, screen)}</p>
            </div>
            <Commit t={t} p={p} screen={screen} in_form={false} />
            // An offer pays nothing yet, so its bar says what sending it keeps.
            if screen.offer {
                <p class={StepDescription}>{t.page_shipping_saved_for_seller_acceptance()}</p>
            }
        </section>
    }
}

/// An order's references, or none until there is one: a reference that reads Pending helps nobody.
fn order_references(ids: &[String]) -> Option<String> {
    (!ids.is_empty()).then(|| ids.iter().map(|id| display_reference(id)).collect::<Vec<_>>().join(", "))
}

/// Once Pay now started the payment (`CheckoutConfirmationSection`): the references there are and
/// the total, and Continue to payment: the payment's page, an account's or a guest's.
#[component(css = CheckoutPage)]
fn Confirmation<'a>(t: CheckoutMsg, screen: &'a Screen, payment: &'a str, copy: PaymentCopy) -> impl Render {
    let orders = order_references(&screen.session.order_ids);
    let support = support_reference(&screen.session);
    html! {
        <section class={(Panel, Confirmed)} aria-labelledby="checkout-confirmed" data-payment={payment}>
            <h2 class={PartTitle {}} id="checkout-confirmed">{copy.status}</h2>
            if copy.ready {
                <p class={Muted}>{t.page_purchases_have_been_created_and_payment()}</p>
            }
            <dl class={Facts}>
                <div>
                    <dt>{t.confirmation_payment_total()}</dt>
                    <dd>{total(t, screen)}</dd>
                </div>
                if let Some(orders) = &orders {
                    <div>
                        <dt>{t.page_order_reference()}</dt>
                        <dd data-orders>{orders}</dd>
                    </div>
                }
                if let Some(support) = &support {
                    <div>
                        <dt>{t.page_support_reference()}</dt>
                        <dd>{support}</dd>
                    </div>
                }
            </dl>
            if screen.contact_unavailable() {
                // As marketplace's page withholds the handoff (`paymentHandoffAvailable`): the payment
                // stays where it is until the guest's contact can be read again.
                <div class={Callout::WARNING} role="status" data-checkout-contact-unavailable>
                    <p class={Strong}>{t.page_contact_unavailable_title()}</p>
                    <p>{t.page_contact_unavailable_description()}</p>
                </div>
            } else {
                <p>
                    <a class={(primary(), Wide)} href={crate::checkout::payment_href(screen.guest, payment, None)}>
                        {copy.action}
                    </a>
                </p>
            }
        </section>
    }
}

#[derive(Clone, Copy)]
struct PaymentCopy {
    status: &'static str,
    action: &'static str,
    ready: bool,
}

fn payment_copy(t: CheckoutMsg, p: Pilot, payment: Option<&PaymentSummary>) -> PaymentCopy {
    let state = payment.map(|payment| payment.status.as_str());
    let status = match state {
        None => t.confirmation_payment_status_preparing(),
        Some("pending-confirmation") => t.confirmation_payment_status_ready(),
        Some("captured") => t.confirmation_payment_status_paid(),
        Some("failed") => t.confirmation_payment_status_failed(),
        Some("cancelled") => t.confirmation_payment_status_cancelled(),
        Some("refunded") => p.recorded_payment_refunded(),
        Some("partially-refunded") => p.recorded_payment_partial_refund(),
        Some("disputed") => p.recorded_payment_disputed(),
        _ => t.confirmation_payment_status_pending(),
    };
    let ready = state == Some("pending-confirmation");
    let action = if ready { t.page_continue_to_payment() } else { p.recorded_payment_view() };
    PaymentCopy { status, action, ready }
}

/// Checkout received (`BuyCheckoutConfirmationPage`): the header, then one panel with the payment's
/// status, its total, the order's status, the references there are, Continue to payment and the
/// order's protection. One column.
#[component(css = CheckoutPage)]
pub fn BuyConfirmationPage<'a>(t: CheckoutMsg, p: Pilot, screen: &'a ConfirmationScreen) -> impl Render {
    let orders = order_references(&screen.order_ids);
    let total = recorded_total(t, screen.payment.as_ref());
    let copy = payment_copy(t, p, screen.payment.as_ref());
    let order_status = if screen.order_ids.is_empty() {
        t.confirmation_order_status_pending()
    } else if copy.ready {
        t.confirmation_order_status_created()
    } else {
        p.recorded_payment_order_created()
    };
    html! {
        <div class={Checkout} data-confirmation={&screen.session_id}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.confirmation_eyebrow()}</p>
                    <h1 class={PageTitle {}}>{t.confirmation_title()}</h1>
                    if copy.ready {
                        <p class={Muted}>{t.confirmation_description()}</p>
                    }
                </div>
            </header>
            <LeftOut p={p} items={&screen.left_out} />
            <section class={(Panel, Confirmed)} aria-labelledby="checkout-received" data-payment={&screen.payment_id}>
                <h2 class={PartTitle {}} id="checkout-received">{copy.status}</h2>
                <dl class={Facts}>
                    <div>
                        <dt>{t.confirmation_payment_total()}</dt>
                        <dd>{&total}</dd>
                    </div>
                    <div>
                        <dt>{t.confirmation_order_status()}</dt>
                        <dd>{order_status}</dd>
                    </div>
                    if let Some(orders) = &orders {
                        <div>
                            <dt>{t.page_order_reference()}</dt>
                            <dd data-orders>{orders}</dd>
                        </div>
                    }
                    if let Some(support) = &screen.support_reference {
                        <div>
                            <dt>{t.page_support_reference()}</dt>
                            <dd>{support}</dd>
                        </div>
                    }
                </dl>
                <p><a class={(primary(), Wide)} href={&screen.payment_href}>{copy.action}</a></p>
                <ul class={Protections}>
                    <li>
                        <p class={Strong}>{t.page_buyer_protection()}</p>
                        <p class={Muted}>
                            {t.page_order_protection_terms_summary()} " "
                            <a href={on_public("/help/buying/order-protection")}>{t.page_order_protection_terms_link()}</a>
                        </p>
                    </li>
                </ul>
            </section>
        </div>
    }
}

/// The order summary (`CheckoutOrderSummarySection`): each line, the totals, the payable total and
/// the order's protections.
#[component(css = CheckoutPage)]
fn Summary<'a>(t: CheckoutMsg, p: Pilot, screen: &'a Screen, in_disclosure: bool) -> impl Render {
    let preview = screen.preview.as_ref();
    let totals = preview.map(|p| &p.totals);
    let payment = screen.payment.as_ref();
    let (_, authenticity) = screen.authenticity();
    let offer = preview.and_then(|p| p.authenticity_check_offer.as_ref());
    let started = screen.session.payment_id.is_some();
    // What the started payment was charged, so that the lines still add up to its total.
    let charged = screen.recorded_payment.as_ref().and_then(|p| p.marketplace_checkout_fee_amount.as_deref());
    let charged = charged.filter(|fee| platform::money::cents(fee).is_some_and(|c| c > 0));
    let pending = !screen.offer && screen.quoted_total().is_none() && screen.recorded_payment.is_none();
    let intent = screen.offer;
    // The fee and the wallet's part have the names the cart and the payment give them.
    let names = Pilot::default();
    html! {
        <section class={(Panel, SummaryPanel)} aria-label={t.page_order_summary()}>
            if in_disclosure {
                <h2 class={VisuallyHidden {}}>{t.page_order_summary()}</h2>
            } else {
                <div class={SummaryHead}>
                    <h2 class={PartTitle {}}>{t.page_order_summary()}</h2>
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{item_count(t, screen)}</span>
                </div>
            }
            <ul class={Items}>
                for line in &screen.session.lines {
                    <li class={ItemRow}>
                        <div class={SavedText}>
                            <p class={Strong}>{&line.item_title}</p>
                            if let Some(subtitle) = &line.item_subtitle {
                                <p class={StepDescription}>{subtitle}</p>
                            }
                            <PrintingLine
                                printing={line.card_variant.as_deref()}
                                said={line.item_subtitle.as_deref()}
                                lead={false}
                            />
                            if line.product_summary.is_some() {
                                <ul class={Chips}>
                                    for option in options(line.product_summary.as_deref()) {
                                        <li class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                            {option}
                                        </li>
                                    }
                                </ul>
                            }
                            <p class={StepDescription}>{t.page_quantity_summary(&line.quantity.to_string())}</p>
                        </div>
                        <p class={Price} data-line-price>{line_price(t, screen, line)}</p>
                    </li>
                }
            </ul>
            <dl class={AmountList {}}>
                // An offer has no order to price: its line shows the offer, and nothing is due.
                if !intent {
                    <div>
                        <dt>{t.page_subtotal()}</dt>
                        <dd>{money_or_pending(t, totals.and_then(|x| x.item_subtotal_amount.as_deref()))}</dd>
                    </div>
                    <div class={Quiet}>
                        <dt>{t.page_shipping_2()}</dt>
                        <dd>{money_or_pending(t, totals.and_then(|x| x.shipping_amount.as_deref()))}</dd>
                    </div>
                    <div class={Quiet}>
                        <dt>{t.page_estimated_tax()}</dt>
                        <dd>{money_or_pending(t, totals.and_then(|x| x.sales_tax_amount.as_deref()))}</dd>
                    </div>
                }
                if !intent && !started {
                    <div class={(payment.is_none()).then_some(Quiet)}>
                        <dt>{names.cart_fee()}</dt>
                        <dd data-fee>
                            match payment {
                                Some(p) => { {money(t, &p.marketplace_checkout_fee.marketplace_checkout_fee_amount)} }
                                None => { {t.page_calculated_before_payment()} }
                            }
                        </dd>
                    </div>
                }
                if let Some(fee) = charged {
                    <div>
                        <dt>{names.cart_fee()}</dt>
                        <dd data-fee>{money(t, fee)}</dd>
                    </div>
                }
                if let Some(o) = offer.filter(|_| authenticity) {
                    <div>
                        <dt>{t.page_authenticity_check_fee()}</dt>
                        <dd>{money(t, &o.fee_amount)}</dd>
                    </div>
                }
                <div class={(AmountConclusion {}, Total)}>
                    <dt>{total_label(t, screen)}</dt>
                    <dd class={(pending.then_some(Quiet), (!pending).then_some(Amount))} data-total>{shown_total(t, screen)}</dd>
                </div>
                // The total is before wallet credit, so what the wallet pays comes after it.
                if let (Some(_), Some(p)) = (&screen.wallet, payment) {
                    <div>
                        <dt>{names.cart_wallet_used()}</dt>
                        <dd>{money(t, &format!("-{}", p.wallet_credit.applied_amount))}</dd>
                    </div>
                }
                if let Some(w) = &screen.wallet {
                    <div class={Quiet}>
                        <dt>{t.page_available_balance()}</dt>
                        <dd>{money(t, w.balance())}</dd>
                    </div>
                }
            </dl>
            if let Some(place) = &screen.add_funds {
                <a class={platform::buttons::outline()} href={url::AddFunds { place: place.clone() }}>
                    {p.add_funds_checkout_link()}
                </a>
            }
            if !started && !intent {
                <p class={StepDescription}>
                    {if screen.needs_quote && screen.settled {
                        names.checkout_no_total()
                    } else if screen.needs_quote {
                        t.page_payment_quote_required_description()
                    } else {
                        t.page_secure_payment_confirmed_caption()
                    }}
                </p>
            }
            <ul class={Protections}>
                <li>
                    <p class={Strong}>{t.page_buyer_protection()}</p>
                    <p class={Muted}>
                        {t.page_order_protection_terms_summary()} " "
                        <a href={on_public("/help/buying/order-protection")}>{t.page_order_protection_terms_link()}</a>
                    </p>
                </li>
                <li>
                    if intent {
                        <p class={Strong}>{t.page_no_payment_today()}</p>
                        <p class={Muted}>{t.page_sellers_can_accept_purchase_intent_before_order()}</p>
                    } else {
                        <p class={Strong}>{t.page_secure_payment()}</p>
                        <p class={Muted}>{t.page_payment_starts_only_after_orders_are()}</p>
                    }
                </li>
                <li>
                    <p class={Strong}>{if intent { t.page_shipping() } else { t.page_fulfillment_ready() }}</p>
                    <p class={Muted}>
                        {if intent {
                            t.page_shipping_preference_is_captured_for_purchase_intent()
                        } else {
                            t.page_fulfillment_resolved_before_checkout()
                        }}
                    </p>
                </li>
                if authenticity {
                    <li>
                        <p class={Strong}>{t.page_authenticity_check_protection()}</p>
                        <p class={Muted}>{t.page_authenticity_check_protection_description()}</p>
                    </li>
                }
            </ul>
        </section>
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_and_unparseable_checkout_amounts_stay_plain() {
        let t = CheckoutMsg::for_locale("en");
        assert_eq!(money_or_pending(t, None).to_html(), "Pending");
        assert_eq!(money_or_pending(t, Some(" \t")).to_html(), "Pending");
        assert_eq!(money_or_pending(t, Some("Waiting <review>")).to_html(), "Waiting &lt;review&gt;");
    }
}

//! Checkout start: what the buyer is about to check out, and the one step to take. An account or a
//! running guest checkout continues; a visitor continues as a guest or signs in; an offer needs an
//! account. What stops a checkout (a cart to fix, a refused start) comes first, with its way out.
//!
//! Every step is a form or a link, so the page works without JavaScript. One column on a phone,
//! what is being bought first; from 60rem it sits beside the step.
use corten::prelude::*;
use platform::{
    callout::Callout,
    heading::{HeadStack, PageTitle, PartTitle},
    numeric_value::MoneyDisplay,
    surface::{Elevation, Surface},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        button::{Button, ButtonSize, ButtonVariant},
    },
};

use super::printing_line::PrintingLine;
use crate::{
    app::url,
    checkout_start::{Recovery, Said, Source, StartScreen, Who},
    text::{CheckoutMsg, Pilot},
};

fn money(t: CheckoutMsg, amount: &str, currency: &str) -> MoneyDisplay {
    match (platform::money::decimal(amount), corten::i18n::Currency::parse(currency.trim())) {
        (Some(amount), Some(currency)) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
        _ => MoneyDisplay::Fallback(format!("{amount} {}", currency.trim().to_ascii_uppercase()).trim().to_owned()),
    }
}

fn quantity(q: f64) -> String {
    if q.fract() == 0.0 { format!("{}", q as u64) } else { q.to_string() }
}

/// The entry's price for one.
fn price(t: CheckoutMsg, p: Pilot, source: &Source) -> MoneyDisplay {
    match source.price() {
        Some((amount, currency)) => money(t, amount, currency),
        None => MoneyDisplay::Fallback(p.start_price_unknown().to_owned()),
    }
}

/// The price of all of them when the entry names more than one, as the cart's item subtotal would.
fn subtotal(t: CheckoutMsg, source: &Source) -> Option<MoneyDisplay> {
    let (amount, currency) = source.price()?;
    let quantity = source.quantity();
    if quantity <= 1.0 || quantity.fract() != 0.0 {
        return None;
    }
    let cents = platform::money::cents(amount).filter(|c| *c >= 0)?.checked_mul(quantity as i64)?;
    Some(money(t, &format!("{}.{:02}", cents / 100, cents % 100), currency))
}

/// The page's heading and what happens next.
fn header(t: CheckoutMsg, p: Pilot, screen: &StartScreen) -> (&'static str, &'static str) {
    if screen.nothing_to_buy() {
        return (t.recovery_buy_cart_empty(), t.recovery_buy_cart_empty_description());
    }
    match (screen.offer(), screen.who) {
        (true, Who::Account) => (p.start_title_offer(), p.start_about_offer()),
        (true, _) => (p.start_title_offer_account(), p.start_about_offer_account()),
        (false, Who::Visitor) if screen.can_be_guest() => (p.start_title_choose(), p.start_about()),
        (false, _) => (p.start_title(), p.start_about()),
    }
}

/// A recovery's words and its links (`checkoutRecoveryForKind`): (title, description, primary,
/// secondary), each link (href, label).
type Link = (String, &'static str);

fn recovery(t: CheckoutMsg, p: Pilot, kind: Recovery, screen: &StartScreen) -> (&'static str, &'static str, Link, Option<Link>) {
    let browse = || ("/search".to_owned(), t.recovery_browse_marketplace());
    let cart = || ("/account/cart".to_owned(), t.recovery_view_buy_cart());
    let sign_in = || (screen.sign_in.clone(), t.route_sign_in_to_continue());
    match kind {
        Recovery::Closed => (t.recovery_checkout_closed(), t.recovery_checkout_closed_description(), cart(), None),
        Recovery::AttemptChanged => (
            t.recovery_checkout_attempt_changed(),
            t.recovery_checkout_attempt_changed_description(),
            (screen.here.clone(), t.recovery_refresh_checkout()),
            Some(cart()),
        ),
        Recovery::AccessRequired => {
            (t.route_checkout_access_required(), t.route_checkout_access_required_description(), browse(), Some(sign_in()))
        }
        Recovery::CartEmpty => (t.recovery_buy_cart_empty(), t.recovery_buy_cart_empty_description(), cart(), Some(browse())),
        Recovery::CartTooLarge => (p.start_cart_too_large_title(), p.start_cart_too_large(), cart(), None),
        Recovery::NotStarted => (
            p.start_not_started_title(),
            p.start_not_started(),
            (screen.here.clone(), t.recovery_refresh_checkout()),
            Some(cart()),
        ),
        Recovery::TooMany => (
            p.start_guest_limit_title(),
            p.start_guest_limit(),
            (screen.here.clone(), t.recovery_refresh_checkout()),
            Some(sign_in()),
        ),
        Recovery::Preparing => (
            t.recovery_checkout_preparing(),
            t.recovery_checkout_preparing_description(),
            (screen.here.clone(), t.recovery_refresh_checkout()),
            Some(browse()),
        ),
        Recovery::GuestExpired => (
            t.route_guest_checkout_access_expired(),
            t.route_guest_checkout_access_expired_description(),
            browse(),
            Some(sign_in()),
        ),
        Recovery::Validation => {
            (t.recovery_checkout_needs_attention(), t.recovery_checkout_needs_attention_description(), cart(), Some(browse()))
        }
        Recovery::NotFound => {
            (t.route_checkout_session_not_found(), t.route_checkout_session_not_found_description(), browse(), Some(sign_in()))
        }
        Recovery::WrongAccount => (
            t.route_checkout_belongs_to_another_account(),
            t.route_checkout_belongs_to_another_account_description(),
            sign_in(),
            Some(browse()),
        ),
    }
}

/// The checkout start page.
#[component(css)]
pub fn CheckoutStartPage<'a>(t: CheckoutMsg, p: Pilot, screen: &'a StartScreen) -> impl Render {
    let (heading, about) = header(t, p, screen);
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <h1 class={PageTitle {}}>{heading}</h1>
                <p class={Muted}>{about}</p>
            </header>
            <div class={Flow}>
                <Summary t={t} p={p} screen={screen} />
                <div class={Main}>
                    <Stopped t={t} p={p} screen={screen} />
                    <Step p={p} screen={screen} />
                </div>
            </div>
        </div>
    }
}

/// What stops the checkout, or what came of the last start, with its way out.
#[component(css = CheckoutStartPage)]
fn Stopped<'a>(t: CheckoutMsg, p: Pilot, screen: &'a StartScreen) -> impl Render {
    let cart = url::Cart::default().href();
    html! {
        match screen.said {
            // The heading already says so; what is left is the way to fill it.
            Some(Said::Recovery(Recovery::CartEmpty)) => {
                <div class={Row}>
                    <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Lg }} href={url::Search::default()}>
                        {t.recovery_browse_marketplace()}
                    </a>
                </div>
            }
            Some(Said::Recovery(kind)) => {
                let (title, words, (first_href, first_label), second) = recovery(t, p, kind, screen);
                <div class={Callout::WARNING} role="alert">
                    <strong>{title}</strong>
                    if let Some(refusal) = &screen.refusal {
                        <p>{refusal}</p>
                    }
                    <p>{words}</p>
                    <div class={Row}>
                        <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={first_href}>
                            {first_label}
                        </a>
                        if let Some((href, label)) = second {
                            <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={href}>{label}</a>
                        }
                    </div>
                </div>
            }
            Some(Said::EntryAmbiguous) => {
                <div class={Callout::WARNING} role="alert">
                    <strong>{t.start_entry_ambiguous_title()}</strong>
                    <p>{t.start_entry_ambiguous_description()}</p>
                    <div class={Row}>
                        <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={&cart}>
                            {p.start_review_cart()}
                        </a>
                    </div>
                </div>
            }
            Some(Said::SignInRequired) => {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{t.start_sign_in_required()}</strong>
                    <p>{t.start_register_or_sign_in_to_place_purchase_intent()}</p>
                </Alert>
            }
            None => {
                if screen.cart_needs_review() {
                    <div class={Callout::WARNING} role="alert">
                        <strong>{t.start_cart_needs_review()}</strong>
                        <p>
                            {screen.cart.as_ref().and_then(|c| c.fact.as_deref()).unwrap_or(t.start_cart_needs_review_description())}
                        </p>
                        <div class={Row}>
                            <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={&cart}>
                                {p.start_review_cart()}
                            </a>
                        </div>
                    </div>
                }
            }
        }
    }
}

/// The step to take: Continue for an account or a running guest checkout; for a visitor, Continue
/// as a guest or Sign in, or an account for an offer. Nothing while the checkout cannot start.
#[component(css = CheckoutStartPage)]
fn Step<'a>(p: Pilot, screen: &'a StartScreen) -> impl Render {
    let offer = screen.offer();
    let primary = || Button { variant: ButtonVariant::Primary, size: ButtonSize::Lg };
    let outline = || Button { variant: ButtonVariant::Outline, size: ButtonSize::Lg };
    html! {
        if screen.can_continue() {
            <section
                class={(Panel, Surface { elevation: Elevation::Process })}
                aria-label={if offer { p.start_title_offer() } else { p.start_title() }}
                data-surface-role="checkout-entry"
            >
                if screen.who == Who::Guest {
                    <p class={Muted}>{p.start_guest_contact()}</p>
                }
                <form method="post" action={&screen.here}>
                    <Entry screen={screen} />
                    <button type="submit" class={(primary(), Wide)} disabled={screen.entry_ambiguous()}>
                        {if offer { p.start_go_offer() } else { p.start_go() }}
                    </button>
                </form>
            </section>
        } else if offer {
            <section
                class={(Panel, Surface { elevation: Elevation::Process })}
                aria-label={p.start_title_offer_account()}
                data-surface-role="checkout-entry"
            >
                <a class={(primary(), Wide)} href={&screen.sign_in}>{p.start_sign_in()}</a>
                <a class={(outline(), Wide)} href={&screen.register}>{p.start_create_account()}</a>
            </section>
        } else if screen.who == Who::Visitor {
            <section
                class={(Panel, Surface { elevation: Elevation::Process })}
                aria-label={p.start_title_choose()}
                data-surface-role="checkout-entry"
            >
                if screen.can_be_guest() {
                    <form method="post" action={&screen.here}>
                        <Entry screen={screen} />
                        <button type="submit" class={(primary(), Wide)}>{p.start_guest()}</button>
                    </form>
                    <p class={Muted}>{p.start_guest_contact()}</p>
                    <hr class={Rule}>
                }
                <a class={(outline(), Wide)} href={&screen.sign_in}>{p.start_sign_in()}</a>
                <p class={Muted}>
                    {if screen.nothing_to_buy() { p.start_account_cart() } else { p.start_account_keeps() }}
                </p>
            </section>
        }
    }
}

/// What a start sends: its key, so that it starts one checkout however often it is sent, and the
/// entry it is for.
#[component]
fn Entry<'a>(screen: &'a StartScreen) -> impl Render {
    html! {
        <input type="hidden" name="entryAttemptKey" value={&screen.entry_key}>
        match &screen.source {
            Some(source) => {
                for (name, value) in source.fields() {
                    <input type="hidden" name={name} value={value}>
                }
            }
            None => { <input type="hidden" name="source" value="cart"> }
        }
    }
}

/// What the checkout is for: the listing or the offer, or how much is in the cart.
#[component(css = CheckoutStartPage)]
fn Summary<'a>(t: CheckoutMsg, p: Pilot, screen: &'a StartScreen) -> impl Render {
    let offer = screen.offer();
    let label = match &screen.source {
        Some(_) if offer => p.start_summary_offer(),
        Some(_) => p.start_summary(),
        None => p.start_summary_cart(),
    };
    html! {
        if !screen.nothing_to_buy() {
            <aside
                class={(Panel, Aside, Surface { elevation: Elevation::Elevated })}
                aria-label={label}
                data-surface-role="checkout-summary"
            >
                <h2 class={PartTitle {}}>{label}</h2>
                match &screen.source {
                    Some(source) => {
                        if !source.title().is_empty() {
                            <div>
                                <p class={Strong}>{source.title()}</p>
                                if let Some(subtitle) = source.subtitle() {
                                    <p class={Muted}>{subtitle}</p>
                                }
                                <PrintingLine
                                    printing={source.card_variant.as_deref()}
                                    said={source.subtitle()}
                                    lead={false}
                                />
                            </div>
                        }
                        <dl class={Lines}>
                            <div>
                                <dt>{if offer { p.start_offer() } else { p.start_price() }}</dt>
                                <dd>{price(t, p, source)}</dd>
                            </div>
                            <div>
                                <dt>{p.start_quantity()}</dt>
                                <dd>{quantity(source.quantity())}</dd>
                            </div>
                            if let Some(seller) = source.seller() {
                                <div>
                                    <dt>{p.start_seller()}</dt>
                                    <dd>{seller}</dd>
                                </div>
                            }
                            // An offer is a price for each; what it comes to is settled when a seller accepts.
                            if let Some(subtotal) = subtotal(t, source).filter(|_| !offer) {
                                <div class={Sum}>
                                    <dt>{p.start_subtotal()}</dt>
                                    <dd>{subtotal}</dd>
                                </div>
                            }
                        </dl>
                    }
                    None => {
                        if screen.cart_count > 0 {
                            <p class={Strong}>{p.start_items(screen.cart_count)}</p>
                        }
                    }
                }
                if !offer {
                    <p class={Muted}>{p.start_totals()}" "{p.start_protection()}</p>
                }
            </aside>
        }
    }
}

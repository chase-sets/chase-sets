//! Seller checkout (Checkout's `SignedInSellCheckoutPage` and `GuestSellCheckoutPage`) and its saved
//! confirmation (`SellCheckoutConfirmationPage`).
//!
//! One form, no script. An account's saved details (contact, ship-from, payout, label) each fold
//! under a `<details>` whose summary is the saved row and whose body is its fields, so the fields
//! are sent whether the seller opened them or not; a section that is not complete, or that was
//! refused, is open. Marketplace swaps a saved row for its fields with a script (Edit). A guest's
//! sections are all open. One column on a phone with the estimated payout and the call to action
//! in a bar at the bottom and the summary folded above the form; the summary beside the form from
//! 64rem, and the fields two across from 40rem.
//!
//! A confirm not known to have finished, or finished in part, draws each line's result above the
//! form with the same form to send again, and holds the form's buttons (marketplace's
//! `SellListAttemptBoundary`).
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    buttons::{outline, primary},
    callout::{Callout, CalloutApart},
    heading::{BackLink, Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::MoneyDisplay,
    theme::gap_3,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        phone_summary::PhoneSummary,
        stack::{Gap, Stack as KitStack},
    },
};

use crate::{
    api::{SaleEstimateLine, SavedAddress, SellListConfirmation, SellListRow},
    app::url,
    cart_attempt::State as Attempted,
    clock::Clock,
    sell_checkout::{Attempt, DRAWN_ADDRESS, Errors, LineResult, MANUAL, Payout, Place, Recovery, Screen, Shipping, Values},
    sell_list::support_reference,
    text::{Pilot, SellCheckoutMsg, SellListMsg},
    views::{on_public, product_options::options_text},
};

/// The page's one form.
#[derive(Id, Clone, Copy)]
pub struct SellCheckoutFormId;

fn usd() -> Currency {
    Currency::parse("USD").expect("USD")
}

fn dollars(t: SellCheckoutMsg, cents: i64) -> String {
    t.money(Decimal::new(i128::from(cents), 2), usd()).to_string()
}

/// An estimate in dollars, or that it is not quoted: a payout is never guessed from the offer price.
fn estimated(t: SellCheckoutMsg, cents: Option<i64>) -> MoneyDisplay {
    cents.map_or_else(
        || MoneyDisplay::Fallback(t.route_estimate_not_quoted().to_owned()),
        |cents| MoneyDisplay::Formatted(dollars(t, cents)),
    )
}

/// What a line pays in this sale. A line only listed pays when it sells, which is not an amount.
fn line_payout(t: SellCheckoutMsg, estimate: Option<&SaleEstimateLine>) -> MoneyDisplay {
    match estimate {
        Some(line) if line.sale_quantity == 0 && line.listing.is_some() => {
            MoneyDisplay::Fallback(t.route_estimate_line_pays_later().to_owned())
        }
        line => estimated(t, line.and_then(|l| l.payout_amount.as_deref()).and_then(platform::money::cents)),
    }
}

/// Units that neither sell nor go on a listing in this sale. They stay in the Sell List.
fn units_left(estimate: Option<&SaleEstimateLine>, quantity: u64) -> Option<u64> {
    let line = estimate?;
    let listed = line.listing.as_ref().map_or(0, |listing| listing.quantity);
    quantity.checked_sub(line.sale_quantity + listed).filter(|left| *left > 0)
}

/// The words that differ between an account's page and a guest's.
#[derive(Clone, Copy)]
struct Words {
    title: &'static str,
    description: &'static str,
    back_to_sell_list: &'static str,
    review_sell_list: &'static str,
    review_sale: &'static str,
    fix_details: &'static str,
    standard: &'static str,
    summary_title: &'static str,
    summary_selected_offer: &'static str,
    summary_product_line: &'static str,
    summary_ready: &'static str,
    summary_needs_review: &'static str,
    estimated_payout: &'static str,
    mobile_summary: &'static str,
    contact_title: &'static str,
    contact_description: &'static str,
    seller_name: &'static str,
    email: &'static str,
    phone: &'static str,
    ship_from_title: &'static str,
    ship_from_description: &'static str,
    ship_from_name: &'static str,
    company: &'static str,
    line1: &'static str,
    line2: &'static str,
    city: &'static str,
    state: &'static str,
    postal_code: &'static str,
    country: &'static str,
    payout_title: &'static str,
    payout_description: &'static str,
    payout_method: &'static str,
    label_title: &'static str,
    label_description: &'static str,
    label_preference: &'static str,
    label_prepaid: &'static str,
    label_later: &'static str,
    terms_title: &'static str,
    terms_description: &'static str,
    terms_accept: &'static str,
    terms_accept_description: &'static str,
    side_effect_boundary: &'static str,
}

impl Words {
    /// A sale adds to the seller's balance; a payout is the transfer to their bank. So what a sale
    /// comes to is "what you get" here, and the words about it are the pilot's.
    fn of(t: SellCheckoutMsg, p: Pilot, account: bool) -> Self {
        if account {
            Words {
                title: t.signed_title(),
                description: p.sale_review_description(),
                back_to_sell_list: t.signed_back_to_sell_list(),
                review_sell_list: t.signed_review_sell_list(),
                review_sale: t.signed_review_sale(),
                fix_details: t.signed_fix_details(),
                standard: t.signed_standard(),
                summary_title: t.signed_summary_title(),
                summary_selected_offer: t.signed_summary_selected_offer(),
                summary_product_line: t.signed_summary_product_line(),
                summary_ready: t.signed_summary_ready(),
                summary_needs_review: t.signed_summary_needs_review(),
                estimated_payout: p.sale_review_you_get(),
                mobile_summary: t.signed_mobile_summary(),
                contact_title: t.signed_contact_title(),
                contact_description: t.signed_contact_description(),
                seller_name: t.signed_seller_name(),
                email: t.signed_email(),
                phone: t.signed_phone(),
                ship_from_title: t.signed_ship_from_title(),
                ship_from_description: t.signed_ship_from_description(),
                ship_from_name: t.signed_ship_from_name(),
                company: t.signed_company(),
                line1: t.signed_address_line1(),
                line2: t.signed_address_line2(),
                city: t.signed_city(),
                state: t.signed_state(),
                postal_code: t.signed_postal_code(),
                country: t.signed_country(),
                payout_title: t.signed_payout_title(),
                payout_description: t.signed_payout_description(),
                payout_method: t.signed_payout_method(),
                label_title: t.signed_label_title(),
                label_description: t.signed_label_description(),
                label_preference: t.signed_label_preference(),
                label_prepaid: t.signed_label_prepaid(),
                label_later: t.signed_label_later(),
                terms_title: t.signed_terms_title(),
                terms_description: p.sale_review_terms(),
                terms_accept: p.sale_review_accept(),
                terms_accept_description: p.sale_review_accept_text(),
                side_effect_boundary: t.signed_side_effect_boundary(),
            }
        } else {
            Words {
                title: t.guest_title(),
                description: t.guest_description(),
                back_to_sell_list: t.guest_back_to_sell_list(),
                review_sell_list: t.guest_review_sell_list(),
                review_sale: t.guest_review_sale(),
                fix_details: t.guest_fix_details(),
                standard: t.guest_standard(),
                summary_title: t.guest_summary_title(),
                summary_selected_offer: t.guest_summary_selected_offer(),
                summary_product_line: t.guest_summary_product_line(),
                summary_ready: t.guest_summary_ready(),
                summary_needs_review: t.guest_summary_needs_review(),
                estimated_payout: p.sale_review_you_get(),
                mobile_summary: t.guest_mobile_summary(),
                contact_title: t.guest_contact_title(),
                contact_description: t.guest_contact_description(),
                seller_name: t.guest_seller_name(),
                email: t.guest_email(),
                phone: t.guest_phone(),
                ship_from_title: t.guest_ship_from_title(),
                ship_from_description: t.guest_ship_from_description(),
                ship_from_name: t.guest_ship_from_name(),
                company: t.guest_company(),
                line1: t.guest_address_line1(),
                line2: t.guest_address_line2(),
                city: t.guest_city(),
                state: t.guest_state(),
                postal_code: t.guest_postal_code(),
                country: t.guest_country(),
                payout_title: t.guest_payout_title(),
                payout_description: t.guest_payout_description(),
                payout_method: t.guest_payout_method(),
                label_title: t.guest_label_title(),
                label_description: t.guest_label_description(),
                label_preference: t.guest_label_preference(),
                label_prepaid: t.guest_label_prepaid(),
                label_later: t.guest_label_later(),
                terms_title: t.guest_terms_title(),
                terms_description: t.guest_terms_description(),
                terms_accept: t.guest_terms_accept(),
                terms_accept_description: t.guest_terms_accept_description(),
                side_effect_boundary: t.guest_side_effect_boundary(),
            }
        }
    }
}

fn recovery_title(t: SellCheckoutMsg, account: bool, recovery: &Recovery) -> &'static str {
    match (recovery, account) {
        (Recovery::MissingSellList, true) => t.signed_recovery_missing_sell_list(),
        (Recovery::MissingSellList, false) => t.guest_recovery_missing_sell_list(),
        (Recovery::EmptySellList, true) => t.signed_recovery_empty_sell_list(),
        (Recovery::EmptySellList, false) => t.guest_recovery_empty_sell_list(),
        (Recovery::ReadinessRequired, true) => t.signed_recovery_readiness_required(),
        (Recovery::ReadinessRequired, false) => t.guest_recovery_readiness_required(),
        (Recovery::ReadinessStale(_), true) => t.signed_recovery_readiness_stale(),
        (Recovery::ReadinessStale(_), false) => t.guest_recovery_readiness_stale(),
        (Recovery::ReadinessBlocked, true) => t.signed_recovery_readiness_blocked(),
        (Recovery::ReadinessBlocked, false) => t.guest_recovery_readiness_blocked(),
    }
}

fn recovery_description(t: SellCheckoutMsg, account: bool, recovery: &Recovery) -> String {
    if let Recovery::ReadinessStale(Some(detail)) = recovery {
        return detail.clone();
    }
    match (recovery, account) {
        (Recovery::MissingSellList, true) => t.signed_recovery_missing_sell_list_description(),
        (Recovery::MissingSellList, false) => t.guest_recovery_missing_sell_list_description(),
        (Recovery::EmptySellList, true) => t.signed_recovery_empty_sell_list_description(),
        (Recovery::EmptySellList, false) => t.guest_recovery_empty_sell_list_description(),
        (Recovery::ReadinessRequired, true) => t.signed_recovery_readiness_required_description(),
        (Recovery::ReadinessRequired, false) => t.guest_recovery_readiness_required_description(),
        (Recovery::ReadinessStale(_), true) => t.signed_recovery_readiness_stale_description(),
        (Recovery::ReadinessStale(_), false) => t.guest_recovery_readiness_stale_description(),
        (Recovery::ReadinessBlocked, true) => t.signed_recovery_readiness_blocked_description(),
        (Recovery::ReadinessBlocked, false) => t.guest_recovery_readiness_blocked_description(),
    }
    .to_owned()
}

/// A line's options by their labels, or Standard for a product with none. Options with no saved
/// summary have only Catalog's codes, which are not shown.
fn options(w: Words, line: &SellListRow) -> Option<String> {
    options_text(line.product_summary.as_deref()).or_else(|| line.selected_options.is_empty().then(|| w.standard.to_owned()))
}

fn address_summary(v: &Values) -> String {
    let region =
        [v.state.as_str(), v.postal_code.as_str()].iter().filter(|s| !s.trim().is_empty()).copied().collect::<Vec<_>>().join(" ");
    let locality =
        [v.city.as_str(), region.as_str()].iter().filter(|s| !s.trim().is_empty()).copied().collect::<Vec<_>>().join(", ");
    [v.line1.as_str(), v.line2.as_str(), locality.as_str(), v.country.as_str()]
        .iter()
        .filter(|s| !s.trim().is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(", ")
}

/// Whether any of `fields` was refused.
fn refused(errors: &Errors, fields: &[&str]) -> bool {
    fields.iter().any(|f| errors.contains_key(f))
}

/// The page.
#[component(css)]
pub fn SellCheckoutPage<'a>(t: SellCheckoutMsg, s: SellListMsg, p: Pilot, screen: &'a Screen) -> impl Render {
    let w = Words::of(t, p, screen.account);
    let total = estimated(t, screen.payout_cents());
    // What the seller has to do about shipping first, once nothing else comes before it.
    let shipping =
        screen.shipping.as_ref().filter(|shipping| shipping.stops() && screen.recovery.is_none() && screen.attempt.is_none());
    let blocked = screen.recovery.is_some() || screen.attempt.is_some() || shipping.is_some();
    // While something else has to happen first, that step leads and this button is not filled.
    let confirm = move || if blocked { outline() } else { primary() };
    let quantity: u64 = screen.lines.iter().map(|l| l.quantity).sum();
    let count = t.signed_summary_count(quantity).to_string();
    let back = url::SellList::PATH;
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={back} label={w.back_to_sell_list} />
                <h1 class={PageTitle {}}>{w.title}</h1>
                // A confirm not known to have finished may already have sold something, so neither this
                // nor the summary says that nothing is sold yet.
                if screen.attempt.is_none() {
                    <p class={Muted}>{w.description}</p>
                }
            </div>
            <a class={outline()} href={url::ShippingSetup::PATH}>{t.shipping_setup()}</a>
        </header>
        if let Some(attempt) = &screen.attempt {
            <AttemptBanner s={s} p={p} screen={screen} attempt={attempt} />
        }
        if let Some(recovery) = &screen.recovery {
            <div class={(Callout::WARNING, CalloutApart {})} role="status">
                <p class={Strong}>{recovery_title(t, screen.account, recovery)}</p>
                <p>{recovery_description(t, screen.account, recovery)}</p>
                <p><a class={primary()} href={back}>{w.review_sell_list}</a></p>
            </div>
        }
        if let Some(shipping) = shipping {
            <ShippingFirst t={t} p={p} shipping={shipping} again={&review_address(screen)} />
        }
        <div class={Layout}>
            <div class={Main}>
                <PhoneSummary title={w.mobile_summary} note={Some(count.as_str())} amount={&total}>
                    <Summary t={t} p={p} w={w} screen={screen} total={&total} count={&count} />
                </PhoneSummary>
                <form id={SellCheckoutFormId} class={Form} method="post" novalidate={false}>
                    <input type="hidden" name="sessionId" value={&screen.session_id}>
                    <input
                        type="hidden"
                        name="readinessSnapshotId"
                        value={screen.readiness.as_ref().map_or("", |r| r.snapshot_id.as_str())}
                    >
                    <input
                        type="hidden"
                        name="readinessSourceRevision"
                        value={screen.readiness.as_ref().map_or("", |r| r.source_revision.as_str())}
                    >
                    if let Some(message) = screen.errors.get("form") {
                        <div class={(Callout::DANGER, CalloutApart {})} role="alert">
                            <p class={Strong}>{w.fix_details}</p>
                            <p>{message}</p>
                        </div>
                    }
                    if let Some(message) = screen.errors.get("shipping").filter(|_| shipping.is_none()) {
                        <div class={(Callout::DANGER, CalloutApart {})} role="alert">
                            <p class={Strong}>{p.sale_review_shipping_differs_title()}</p>
                            <p>{message}</p>
                            <p><a class={outline()} href={url::ShippingSetup::PATH}>{p.sale_review_shipping_change()}</a></p>
                        </div>
                    }
                    if screen.account {
                        <AccountSections t={t} p={p} w={w} screen={screen} />
                    } else {
                        <GuestSections t={t} w={w} screen={screen} />
                    }
                    <section class={(Card, Section)} aria-labelledby="sell-checkout-terms">
                        <h2 id="sell-checkout-terms" class={PartTitle {}}>{w.terms_title}</h2>
                        <p class={Hint}>{w.terms_description}</p>
                        <label class={Check}>
                            <input
                                type="checkbox"
                                name="termsAccepted"
                                value="accepted"
                                checked={screen.values.terms_accepted}
                                required
                                aria-invalid={screen.errors.contains_key("termsAccepted").then_some("true")}
                            >
                            <span class={Tight}>
                                <span class={Strong}>{w.terms_accept}</span>
                                <span class={Hint}>{w.terms_accept_description}</span>
                            </span>
                        </label>
                        <FieldError errors={&screen.errors} name="termsAccepted" />
                        <p class={Hint}>{w.side_effect_boundary}</p>
                        if screen.account {
                            <p class={Hint}>{t.signed_seller_readiness_detail()}</p>
                        }
                    </section>
                    <section class={Policies} aria-label={t.policy_label()}>
                        <p class={Row}>
                            <a href={on_public("/terms")}>{t.policy_terms()}</a>
                            <a href={on_public("/privacy")}>{t.policy_privacy()}</a>
                            <a href={on_public("/refunds-and-returns")}>{t.policy_refunds()}</a>
                        </p>
                        <p class={Hint}>{t.policy_description()}</p>
                        if !screen.account {
                            <p class={Hint}>{t.guest_guest_data_description()}</p>
                        }
                    </section>
                    <p class={(Row, Desktop)}>
                        <button class={confirm()} type="submit" disabled={blocked}>{w.review_sale}</button>
                        <a class={outline()} href={back}>{w.back_to_sell_list}</a>
                    </p>
                </form>
                <div class={Dock}>
                    <p class={Total}><span class={Big}>{&total}</span> <span class={Hint}>{w.estimated_payout}</span></p>
                    <button class={confirm()} type="submit" form={SellCheckoutFormId} disabled={blocked}>{w.review_sale}</button>
                </div>
            </div>
            <aside class={Aside} aria-label={w.summary_title}>
                <div class={Card}>
                    <h2 class={PartTitle {}}>{w.summary_title}</h2>
                    <Summary t={t} p={p} w={w} screen={screen} total={&total} count={&count} />
                </div>
            </aside>
        </div>
    }
}

/// This review's own address, which reads everything again.
fn review_address(screen: &Screen) -> String {
    let place = Place {
        readiness_snapshot_id: screen.readiness.as_ref().map(|r| r.snapshot_id.clone()),
        readiness_source_revision: screen.readiness.as_ref().map(|r| r.source_revision.clone()),
        after_write: None,
    };
    url::SellCheckout { id: &screen.session_id, place }.href()
}

/// Why no sale can be confirmed yet, and the step that comes first: a shipping setup to save, one
/// support has to turn shipping on for, or one to read again.
#[component(css = SellCheckoutPage)]
fn ShippingFirst<'a>(t: SellCheckoutMsg, p: Pilot, shipping: &'a Shipping, again: &'a str) -> impl Render {
    let (title, words, href, step) = match shipping {
        Shipping::Missing => (
            p.sale_review_shipping_missing_title(),
            p.sale_review_shipping_missing(),
            url::ShippingSetup::PATH.to_owned(),
            t.shipping_setup(),
        ),
        Shipping::Unknown => (
            p.sale_review_shipping_unread_title(),
            p.sale_review_shipping_unread(),
            again.to_owned(),
            p.sale_review_shipping_unread_retry(),
        ),
        Shipping::Waiting(_) => (
            p.sale_review_shipping_waiting_title(),
            p.sale_review_shipping_waiting(),
            again.to_owned(),
            p.sale_review_shipping_unread_retry(),
        ),
        Shipping::Off(_) | Shipping::Ready(_) => {
            (p.sale_review_shipping_off_title(), p.sale_review_shipping_off(), on_public("/contact"), p.sale_review_contact())
        }
    };
    html! {
        <div class={(Callout::WARNING, CalloutApart {})} role="status">
            <p class={Strong}>{title}</p>
            <p>{words}</p>
            <p><a class={primary()} href={&href}>{step}</a></p>
        </div>
    }
}

/// A confirm not known to have finished, or finished in part: each line's result by its item, and
/// the same form to send again.
#[component(css = SellCheckoutPage)]
fn AttemptBanner<'a>(s: SellListMsg, p: Pilot, screen: &'a Screen, attempt: &'a Attempt) -> impl Render {
    let title = if attempt.state == Attempted::Partial { s.attempt_partial() } else { s.attempt_ambiguous() };
    let item = |id: &'a str| -> &'a str { screen.lines.iter().find(|l| l.line_id == id).map_or(id, |l| l.item_title.as_str()) };
    html! {
        <div class={(Callout::WARNING, CalloutApart {})} role="alert" tabindex="-1" autofocus>
            <p class={Strong}>{title}</p>
            if !attempt.lines.is_empty() {
                <dl class={Facts} aria-label={p.sell_list_results()}>
                    for (id, result) in &attempt.lines {
                        <div>
                            <dt>{item(id)}</dt>
                            <dd>
                                {match result {
                                    LineResult::Completed => p.sell_list_completed(),
                                    LineResult::Partial => p.sell_list_partial(),
                                    LineResult::Conflict => p.sell_list_conflict(),
                                    LineResult::Unconfirmed => p.sell_list_unconfirmed(),
                                    LineResult::NotSent => p.sell_list_not_sent(),
                                }}
                            </dd>
                        </div>
                    }
                </dl>
            }
            <form class={Row} method="post">
                for (name, value) in &attempt.resend {
                    <input type="hidden" name={name} value={value}>
                }
                <button class={primary()} type="submit">{s.attempt_retry()}</button>
            </form>
        </div>
    }
}

/// The sale summary (`SummaryPanel`): how many items and whether they are ready, each line with what
/// it brings in this sale, and their sum, which is what the seller gets.
#[component(css = SellCheckoutPage)]
fn Summary<'a>(
    t: SellCheckoutMsg,
    p: Pilot,
    w: Words,
    screen: &'a Screen,
    total: &'a MoneyDisplay,
    count: &'a str,
) -> impl Render {
    let reassurance = if screen.account { t.signed_summary_reassurance() } else { t.guest_summary_reassurance() };
    let ready = screen.readiness.as_ref().is_some_and(|r| r.status == "ready");
    let lists = screen.estimate.iter().flat_map(|e| &e.lines).any(|l| l.listing.is_some());
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            <p class={Row}>
                <span class={Hint}>{count}</span>
                if ready {
                    <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{w.summary_ready}</span>
                } else {
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                        {w.summary_needs_review}
                    </span>
                }
            </p>
            <ul class={Lines}>
                for line in &screen.lines {
                    let estimate = screen.line_estimate(&line.line_id);
                    <li class={Line}>
                        <p class={Spread}>
                            <span class={Strong}>{&line.item_title}</span>
                            <span class={Strong}>{line_payout(t, estimate)}</span>
                        </p>
                        if let Some(sub) = line.item_subtitle.as_deref() {
                            <p class={Hint}>{sub}</p>
                        }
                        <p class={Hint}>
                            if let Some(options) = options(w, line) { {options} " · " }
                            "×" {line.quantity.to_string()}
                        </p>
                        <p class={Hint}>{if line.is_offer() { w.summary_selected_offer } else { w.summary_product_line }}</p>
                        // The amount beside a line is for the units that sell now, which can be fewer than it holds.
                        if let Some(sold) = estimate.map(|e| e.sale_quantity).filter(|sold| *sold > 0 && *sold < line.quantity) {
                            <p class={Hint}>
                                {p.sale_review_sells_now(crate::text::pilot::SaleReviewSellsNow { sold, total: line.quantity }).to_string()}
                            </p>
                        }
                        if let Some(left) = units_left(estimate, line.quantity) {
                            <p class={Hint}>
                                {if left == 1 {
                                    p.sale_review_left_one(crate::text::pilot::SaleReviewLeftOne { count: left }).to_string()
                                } else {
                                    p.sale_review_left_many(crate::text::pilot::SaleReviewLeftMany { count: left }).to_string()
                                }}
                            </p>
                        }
                        if let Some(listing) = estimate.and_then(|e| e.listing.as_ref()) {
                            if let Some(price) = platform::money::cents(&listing.price_amount) {
                                <p class={Hint}>
                                    {t.route_estimate_line_listing(crate::text::sell_checkout_msg::RouteEstimateLineListing { quantity: listing.quantity, price: &dollars(t, price) }).to_string()}
                                </p>
                            }
                        }
                    </li>
                }
            </ul>
            <dl class={Facts}>
                <div class={Sum}>
                    <dt>{w.estimated_payout}</dt>
                    <dd>{total}</dd>
                </div>
            </dl>
            if screen.payout_cents().is_some() {
                <p class={Hint}>
                    {if lists { t.route_estimate_basis_listings() } else { t.route_estimate_basis() }}
                </p>
            }
            if screen.attempt.is_none() {
                <p class={Hint}>{reassurance}</p>
            }
        </div>
    }
}

/// An account's sections: the saved rows, each folding its fields.
#[component(css = SellCheckoutPage)]
fn AccountSections<'a>(t: SellCheckoutMsg, p: Pilot, w: Words, screen: &'a Screen) -> impl Render {
    let v = &screen.values;
    let e = &screen.errors;
    let payout = screen.payout.clone().unwrap_or(Payout::Unavailable);
    let contact_open = !v.contact_ready() || refused(e, &["sellerName", "email", "phone"]);
    let ship_open = !v.ship_from_ready()
        || refused(
            e,
            &[
                "shipFromName",
                "shipFromLine1",
                "shipFromCity",
                "shipFromState",
                "shipFromPostalCode",
                "shipFromCountry",
                "shipping",
            ],
        );
    let payout_open = !payout.ready() || refused(e, &["payoutMethod"]);
    let label_open = refused(e, &["labelPreference"]);
    let supporting = if v.phone.trim().is_empty() {
        t.signed_contact_supporting().to_owned()
    } else {
        t.signed_contact_supporting_phone(&v.phone).to_string()
    };
    let (payout_label, payout_text) = match &payout {
        Payout::Ready => (t.signed_payout_ready(), p.sale_review_payout_ready().to_owned()),
        Payout::NeedsSetup { status, missing } => {
            let requirements = if missing.is_empty() { status.clone() } else { missing.join(", ") };
            (t.signed_payout_needs_setup(), t.signed_payout_needs_setup_description(&requirements).to_string())
        }
        Payout::Unavailable => (t.signed_payout_unavailable(), t.signed_payout_unavailable_description().to_owned()),
    };
    let label_value = if v.label_preference == "seller-label-later" { w.label_later } else { w.label_prepaid };
    html! {
        <section class={(Card, Section)} aria-labelledby="sell-checkout-saved">
            <h2 id="sell-checkout-saved" class={PartTitle {}}>{t.signed_saved_title()}</h2>
            <details class={Saved} open={contact_open}>
                <summary class={SavedRow}>
                    <span class={Tight}>
                        <span class={Hint}>{w.contact_title}</span>
                        <span class={Strong}>
                            {if v.email.is_empty() { t.signed_contact_missing() } else { v.email.as_str() }}
                        </span>
                        // Without a contact the open fields say what it is for.
                        if v.contact_ready() {
                            <span class={Hint}>{&supporting}</span>
                        }
                    </span>
                    <SavedStatus t={t} ready={v.contact_ready()} edit={t.signed_edit_contact()} />
                </summary>
                <div class={Fields}>
                    <p class={Hint}>{w.contact_description}</p>
                    <ContactFields w={w} v={v} e={e} />
                </div>
            </details>
            <details class={Saved} open={ship_open}>
                <summary class={SavedRow}>
                    <span class={Tight}>
                        <span class={Hint}>{w.ship_from_title}</span>
                        if v.ship_from_name.is_empty() && v.line1.is_empty() {
                            <span class={Strong}>{t.signed_ship_from_missing()}</span>
                        } else {
                            <span class={Strong}>{&v.ship_from_name}</span>
                            <span class={Hint}>{address_summary(v)}</span>
                        }
                    </span>
                    <SavedStatus t={t} ready={v.ship_from_ready()} edit={t.signed_edit_ship_from()} />
                </summary>
                <div class={Fields}>
                    <p class={Hint}>{w.ship_from_description}</p>
                    if !screen.addresses.is_empty() {
                        <SavedAddresses t={t} addresses={&screen.addresses} chosen={&v.ship_from_address_id} />
                    }
                    <ShipFromFields w={w} v={v} e={e} />
                </div>
            </details>
            <details class={Saved} open={payout_open}>
                <summary class={SavedRow}>
                    <span class={Tight}>
                        <span class={Hint}>{w.payout_title}</span>
                        <span class={Strong}>{payout_label}</span>
                        <span class={Hint}>{&payout_text}</span>
                    </span>
                    <SavedStatus t={t} ready={payout.ready()} edit={t.signed_edit_payout()} />
                </summary>
                <div class={Fields}>
                    <p class={Hint}>{w.payout_description}</p>
                    <label class={Field}>
                        <span class={Label}>{w.payout_method}</span>
                        <select name="payoutMethod" required aria-invalid={e.contains_key("payoutMethod").then_some("true")}>
                            <option value="saved-payout" selected={v.payout_method == "saved-payout"}>{payout_label}</option>
                            <option value="setup-payout" selected={v.payout_method == "setup-payout"}>
                                {t.signed_payout_setup()}
                            </option>
                        </select>
                    </label>
                    <FieldError errors={e} name="payoutMethod" />
                </div>
            </details>
            <details class={Saved} open={label_open}>
                <summary class={SavedRow}>
                    <span class={Tight}>
                        <span class={Hint}>{w.label_title}</span>
                        <span class={Strong}>{label_value}</span>
                        <span class={Hint}>{t.signed_label_row_supporting()}</span>
                    </span>
                    <SavedStatus t={t} ready={true} edit={t.signed_edit_label()} />
                </summary>
                <div class={Fields}>
                    <p class={Hint}>{w.label_description}</p>
                    <LabelField w={w} v={v} e={e} />
                </div>
            </details>
        </section>
    }
}

/// A saved row's status and its Edit cue (the summary itself opens the fields). Only a ready row
/// has a status: one that is not opens on its fields, as checkout's page shows their form.
#[component(css = SellCheckoutPage)]
fn SavedStatus(t: SellCheckoutMsg, ready: bool, edit: &'static str) -> impl Render {
    html! {
        <span class={Status}>
            if ready {
                <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{t.signed_ready()}</span>
            }
            <span class={Edit} aria-hidden="true">{edit}</span>
        </span>
    }
}

/// A guest's sections, all open.
#[component(css = SellCheckoutPage)]
fn GuestSections<'a>(t: SellCheckoutMsg, w: Words, screen: &'a Screen) -> impl Render {
    let v = &screen.values;
    let e = &screen.errors;
    html! {
        <section class={(Card, Section)} aria-labelledby="sell-checkout-contact">
            <h2 id="sell-checkout-contact" class={PartTitle {}}>{w.contact_title}</h2>
            <p class={Hint}>{w.contact_description}</p>
            <ContactFields w={w} v={v} e={e} />
        </section>
        <section class={(Card, Section)} aria-labelledby="sell-checkout-ship-from">
            <h2 id="sell-checkout-ship-from" class={PartTitle {}}>{w.ship_from_title}</h2>
            <p class={Hint}>{w.ship_from_description}</p>
            <ShipFromFields w={w} v={v} e={e} />
        </section>
        <section class={(Card, Section)} aria-labelledby="sell-checkout-payout">
            <h2 id="sell-checkout-payout" class={PartTitle {}}>{w.payout_title}</h2>
            <p class={Hint}>{w.payout_description}</p>
            <label class={Field}>
                <span class={Label}>{w.payout_method}</span>
                <select name="payoutHandoff" required aria-invalid={e.contains_key("payoutHandoff").then_some("true")}>
                    <option value="create-account" selected>{t.guest_payout_create_account()}</option>
                </select>
            </label>
            <FieldError errors={e} name="payoutHandoff" />
        </section>
        <section class={(Card, Section)} aria-labelledby="sell-checkout-label">
            <h2 id="sell-checkout-label" class={PartTitle {}}>{w.label_title}</h2>
            <p class={Hint}>{w.label_description}</p>
            <LabelField w={w} v={v} e={e} />
        </section>
    }
}

#[component(css = SellCheckoutPage)]
fn ContactFields<'a>(w: Words, v: &'a Values, e: &'a Errors) -> impl Render {
    html! {
        <div class={Grid}>
            <TextField
                label={w.seller_name}
                name="sellerName"
                value={&v.seller_name}
                auto="name"
                kind="text"
                required={true}
                e={e}
            />
            <TextField label={w.email} name="email" value={&v.email} auto="email" kind="email" required={true} e={e} />
            <TextField label={w.phone} name="phone" value={&v.phone} auto="tel" kind="tel" required={false} e={e} />
        </div>
    }
}

#[component(css = SellCheckoutPage)]
fn ShipFromFields<'a>(w: Words, v: &'a Values, e: &'a Errors) -> impl Render {
    html! {
        <div class={Grid}>
            <TextField
                label={w.ship_from_name}
                name="shipFromName"
                value={&v.ship_from_name}
                auto="name"
                kind="text"
                required={true}
                e={e}
            />
            <TextField
                label={w.company}
                name="company"
                value={&v.company}
                auto="organization"
                kind="text"
                required={false}
                e={e}
            />
            <TextField
                label={w.line1}
                name="shipFromLine1"
                value={&v.line1}
                auto="address-line1"
                kind="text"
                required={true}
                e={e}
            />
            <TextField
                label={w.line2}
                name="shipFromLine2"
                value={&v.line2}
                auto="address-line2"
                kind="text"
                required={false}
                e={e}
            />
            <TextField
                label={w.city}
                name="shipFromCity"
                value={&v.city}
                auto="address-level2"
                kind="text"
                required={true}
                e={e}
            />
            <TextField
                label={w.state}
                name="shipFromState"
                value={&v.state}
                auto="address-level1"
                kind="text"
                required={true}
                e={e}
            />
            <TextField
                label={w.postal_code}
                name="shipFromPostalCode"
                value={&v.postal_code}
                auto="postal-code"
                kind="text"
                required={true}
                e={e}
            />
            <TextField
                label={w.country}
                name="shipFromCountry"
                value={&v.country}
                auto="country"
                kind="text"
                required={true}
                e={e}
            />
        </div>
    }
}

/// The saved ship-from addresses to pick from; Enter a new one keeps the typed fields.
#[component(css = SellCheckoutPage)]
fn SavedAddresses<'a>(t: SellCheckoutMsg, addresses: &'a [SavedAddress], chosen: &'a str) -> impl Render {
    html! {
        <input type="hidden" name={DRAWN_ADDRESS} value={chosen}>
        <label class={Field}>
            <span class={Label}>{t.signed_saved_ship_from()}</span>
            <select name="shipFromAddressId">
                <option value={MANUAL} selected={chosen == MANUAL}>{t.signed_enter_new_ship_from()}</option>
                for a in addresses {
                    <option value={&a.shipping_address_id} selected={chosen == a.shipping_address_id}>
                        if a.is_default { {t.signed_default_ship_from_option(&a.label).to_string()} } else { {&a.label} }
                    </option>
                }
            </select>
        </label>
    }
}

#[component(css = SellCheckoutPage)]
fn LabelField<'a>(w: Words, v: &'a Values, e: &'a Errors) -> impl Render {
    html! {
        <label class={Field}>
            <span class={Label}>{w.label_preference}</span>
            <select name="labelPreference" required aria-invalid={e.contains_key("labelPreference").then_some("true")}>
                <option value="prepaid-label" selected={v.label_preference != "seller-label-later"}>{w.label_prepaid}</option>
                <option value="seller-label-later" selected={v.label_preference == "seller-label-later"}>{w.label_later}</option>
            </select>
        </label>
        <FieldError errors={e} name="labelPreference" />
    }
}

#[component(css = SellCheckoutPage)]
fn TextField<'a>(
    label: &'static str,
    name: &'static str,
    value: &'a str,
    auto: &'static str,
    kind: &'static str,
    required: bool,
    e: &'a Errors,
) -> impl Render {
    let refused = e.contains_key(name);
    html! {
        <label class={Field}>
            <span class={Label}>{label}</span>
            <input
                type={kind}
                name={name}
                value={value}
                autocomplete={auto}
                required={required}
                aria-invalid={refused.then_some("true")}
            >
            if let Some(message) = e.get(name) {
                <span class={Error}>{message}</span>
            }
        </label>
    }
}

#[component(css = SellCheckoutPage)]
fn FieldError<'a>(errors: &'a Errors, name: &'static str) -> impl Render {
    html! {
        if let Some(message) = errors.get(name) {
            <p class={Error} role="alert">{message}</p>
        }
    }
}

/// What the saved confirmation is called and says: a sale only when an offer was accepted.
pub fn confirmation_words(t: SellCheckoutMsg, p: Pilot, confirmation: &SellListConfirmation) -> (&'static str, &'static str) {
    let summary = &confirmation.handoff_summary;
    match (summary.accepted_offer_count > 0, summary.published_listing_count > 0) {
        // An accepted offer is an order its buyer has yet to pay for.
        (true, true) => (t.signed_confirmation_title(), p.sale_review_confirmed_both()),
        (true, false) => (t.signed_confirmation_title(), p.sale_review_confirmed_offers()),
        (false, true) => (t.signed_confirmation_listings_title(), t.signed_confirmation_listings_description()),
        (false, false) => (t.signed_confirmation_none_title(), t.signed_confirmation_none_description()),
    }
}

/// The saved confirmation (`SellCheckoutConfirmationPage`): what was confirmed and its one reference,
/// each line's outcome, and what happens next.
#[component(css = SellCheckoutPage)]
pub fn SellConfirmationPage<'a>(
    t: SellCheckoutMsg,
    s: SellListMsg,
    p: Pilot,
    clock: Clock,
    confirmation: &'a SellListConfirmation,
) -> impl Render {
    let summary = &confirmation.handoff_summary;
    let (title, description) = confirmation_words(t, p, confirmation);
    let (sold, listed) = (summary.accepted_offer_count > 0, summary.published_listing_count > 0);
    // What the confirm did; a count of none is not a fact worth a row.
    let counts = [
        (s.page_latest_confirmation_accepted_offers(), summary.accepted_offer_count),
        (s.page_latest_confirmation_listings_published(), summary.published_listing_count),
        (s.page_latest_confirmation_status_skipped(), summary.skipped_line_count),
    ];
    let recorded_at = clock.moment(&confirmation.confirmed_at);
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                if sold || listed {
                    <BackLink href={url::SellList::PATH} label={t.signed_back_to_sell_list()} />
                } else {
                    <p class={Eyebrow {}}>{t.signed_eyebrow()}</p>
                }
                <h1 class={PageTitle {}}>{title}</h1>
                <p class={Muted}>{description}</p>
            </div>
            // Where what was confirmed goes on: a sale, else a listing, else the list it came from.
            if sold {
                <a class={primary()} href={<url::Sales as Route>::PATH}>{t.signed_view_committed_sales()}</a>
            } else if listed {
                <a class={primary()} href={<url::SellerListings as Route>::PATH}>{p.sell_list_view_listings()}</a>
            } else {
                <a class={primary()} href={url::SellList::PATH}>{t.signed_back_to_sell_list()}</a>
            }
        </header>
        <div class={Layout}>
            <div class={Main}>
                <section class={(Card, Section)} aria-labelledby="sell-confirmation-lines">
                    <h2 id="sell-confirmation-lines" class={PartTitle {}}>
                        if sold || listed {
                            {s.page_latest_confirmation_line_outcomes()}
                        } else {
                            {p.sale_review_kept_items()}
                        }
                    </h2>
                    <ul class={Lines}>
                        for line in &summary.line_outcomes {
                            <li class={Line}>
                                <p class={Spread}>
                                    <span class={Strong}>{&line.item_title}</span>
                                    <span class={Hint}>"×" {line.quantity.to_string()}</span>
                                </p>
                                // A finished line's action says it all; any other needs its reason.
                                if line.status != "completed" {
                                    <p class={Hint}>{&line.detail}</p>
                                }
                                <p class={Row}>
                                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                        {crate::views::sell_list_status(s, &line.action)}
                                    </span>
                                    if line.status != "completed" {
                                        <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                                            {crate::views::sell_list_status(s, &line.status)}
                                        </span>
                                    }
                                    if line.remaining_quantity > 0 {
                                        <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                                            {s.page_latest_confirmation_remaining()}
                                        </span>
                                    }
                                </p>
                            </li>
                        }
                    </ul>
                </section>
                if sold || listed {
                    <section class={(Card, Section)} aria-labelledby="sell-confirmation-next">
                        <h2 id="sell-confirmation-next" class={PartTitle {}}>{t.signed_confirmation_label_title()}</h2>
                        if sold {
                            <p>{p.sale_review_next()}</p>
                        }
                        if listed {
                            <p>{p.sell_list_listing_next()}</p>
                        }
                        <p class={Hint}>{t.signed_confirmation_side_effects_description()}</p>
                    </section>
                }
            </div>
            <section class={(Card, Section)} aria-labelledby="sell-confirmation-facts">
                <h2 id="sell-confirmation-facts" class={PartTitle {}}>{t.signed_summary_title()}</h2>
                <dl class={Facts}>
                    <div>
                        <dt>{t.signed_confirmation_reference()}</dt>
                        <dd class={Strong}>{support_reference(&confirmation.confirmation_id)}</dd>
                    </div>
                    <div>
                        <dt>{s.page_latest_confirmation_recorded()}</dt>
                        <dd>{&recorded_at}</dd>
                    </div>
                    for (name, count) in counts.into_iter().filter(|(_, count)| *count > 0) {
                        <div>
                            <dt>{name}</dt>
                            <dd>{count.to_string()}</dd>
                        </div>
                    }
                </dl>
            </section>
        </div>
    }
}

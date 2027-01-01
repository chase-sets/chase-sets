//! Starting a payment: the header with Back to purchases, the
//! payment summary (folded above the page on a phone, beside it from 64rem) with the photos the
//! seller's offer was accepted on, the form (payment method and wallet credit, Continue to payment), every
//! method's quote, and the purchases. On a phone Continue to payment is also in a bar at the bottom
//! with the total. While Payments withholds the wallet, the card says above the form that the
//! balance can't pay yet, as checkout does, with a link to review agreements.
//! While a read after a write catches up it offers Refresh wallet status. No
//! script: the form posts to the page.
use corten::{i18n::Currency, prelude::*};
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle, SubTitle},
    numeric_value::{MoneyDisplay, NumericValue},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        phone_summary::PhoneSummary,
    },
};

use super::order_page::{display_reference, status_words};
use crate::{
    api::{FeeQuote, PaymentOrder, Side},
    app::url,
    payment::Held,
    payment_start::{StartForm, StartPlace, StartScreen, amount},
    text::{PaymentStartMsg, Pilot},
    views::on_public,
};

/// The form, which the phone's bar submits too.
#[derive(Id)]
pub struct StartFormId;

/// An amount the API sent, in the request's locale (`formatMoney`, always US dollars), or as sent
/// when it is not money.
fn money(t: PaymentStartMsg, value: &str) -> String {
    match (platform::money::decimal(value), Currency::parse("USD")) {
        (Some(decimal), Some(usd)) => t.money(decimal, usd).to_string(),
        _ => value.to_owned(),
    }
}

/// A payment method's name (`paymentMethodLabel`).
fn method(t: PaymentStartMsg, category: &str) -> &'static str {
    match category {
        "bank-account" => t.bank_account(),
        "platform-credit" => t.platform_credit(),
        _ => t.card(),
    }
}

/// The page.
#[component(css)]
pub fn PaymentStartPage<'a>(t: PaymentStartMsg, p: Pilot, screen: &'a StartScreen) -> impl Render {
    let fee = &screen.quote.marketplace_checkout_fee;
    let total_due = MoneyDisplay::from(money(t, &fee.total_amount));
    // The wallet alone is a choice in the form, not a method to compare with the others.
    let quotes = screen
        .quote
        .payment_method_quotes
        .iter()
        .filter(|quote| quote.payment_method_category != "platform-credit")
        .collect::<Vec<_>>();
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <BackLink href={&url::Purchases::default().href()} label={t.back_to_purchases()} />
                    <h1 class={PageTitle {}}>{t.start_payment()}</h1>
                    <p class={Muted}>{t.review_the_purchases_created_by_checkout()}</p>
                </div>
            </header>
            <PhoneSummary title={t.total_due()} note={None} amount={&total_due}>
                <Summary t={t} screen={screen} />
            </PhoneSummary>
            <div class={Flow}>
                <div class={Main}>
                    <StartCard t={t} screen={screen} />
                    if !quotes.is_empty() {
                        <section class={Section} aria-labelledby="start-quotes-title">
                            <h2 id="start-quotes-title" class={PartTitle {}}>{t.payment_method_fee_preview()}</h2>
                            <ul class={Quotes}>
                                for quote in quotes {
                                    <Quote t={t} quote={quote} />
                                }
                            </ul>
                        </section>
                    }
                    <Purchases t={t} p={p} screen={screen} />
                </div>
                <aside class={Aside} aria-label={t.checkout_summary()}>
                    <Summary t={t} screen={screen} />
                </aside>
            </div>
            <div class={Bar} role="group" aria-label={t.continue_to_payment()}>
                <p class={BarTotal}>
                    <span class={Muted}>{t.total_due()}</span>
                    <span class={Strong}>{&total_due}</span>
                </p>
                <button type="submit" class={(primary(), Wide)} form={StartFormId}>{t.continue_to_payment()}</button>
            </div>
        </div>
    }
}

/// The form: the payment method, how much of the wallet to use, and Continue to payment
/// (marketplace's payment setup card).
#[component(css = PaymentStartPage)]
fn StartCard<'a>(t: PaymentStartMsg, screen: &'a StartScreen) -> impl Render {
    let f = StartForm::FIELDS;
    let chosen = &screen.chosen;
    let count = screen.orders.len();
    let label = if count == 1 { t.purchase_singular() } else { t.purchase_plural() };
    let withheld = screen.wallet_withheld();
    // What Payments applies of the wallet's most and what that leaves, not the balance: a hold or
    // withholding applies less (marketplace's `maxBalanceCreditAmount` and `externalAfterMax`).
    let (max_credit, external_after_max) = screen.wallet_credit();
    let usable = screen.wallet_usable();
    let credit_only_off = withheld || external_after_max > 0;
    // A wallet that may not pay pays nothing, whatever the form was drawn with.
    let mode = if usable { chosen.balance_credit_mode.as_str() } else { "none" };
    let wallet_says = if withheld {
        t.wallet_external_only().to_owned()
    } else if !usable {
        t.no_wallet_balance_is_available_for().to_owned()
    } else if external_after_max == 0 {
        t.wallet_covers_all().to_owned()
    } else {
        t.maximum_leaves_external_payment(&money(t, &amount(external_after_max))).to_string()
    };
    let p = Pilot::default();
    // The page read after the write it carries, which its forms and Refresh wallet status keep.
    let action = url::BuyerPaymentNew { place: StartPlace { order_ids: None, after_write: screen.after_write.clone() } };
    let refresh = url::BuyerPaymentNew {
        place: StartPlace { order_ids: Some(screen.order_ids.join(",")), after_write: screen.after_write.clone() },
    };
    html! {
        <section class={Card} aria-label={t.payment_setup()}>
            <p>
                {t.payment_covers_purchases(crate::text::payment_start_msg::PaymentCoversPurchases { count: &count.to_string(), purchase_label: label })}
            </p>
            if screen.pending {
                <div class={Callout::WARNING} role="status">
                    <p class={Strong}>{t.wallet_unavailable()}</p>
                    <p>{t.wallet_catching_up()}</p>
                </div>
                <div class={Actions}>
                    <a class={outline()} href={on_public("/terms")}>{t.terms_review()}</a>
                    <a class={outline()} href={&refresh}>{t.wallet_refresh()}</a>
                </div>
            } else if withheld {
                <div class={Callout::INFO} role="status">
                    <p class={Strong}>{p.checkout_balance_unusable()}</p>
                    <p>{p.checkout_balance_unusable_text()}</p>
                    if screen.review_terms {
                        <a class={outline()} href={crate::consents::review(&format!("payment:{}", screen.order_ids.join(",")))}>
                            {p.account_pages_agreements_link()}
                        </a>
                    }
                </div>
            }
            // Anything else Payments withholds from this quote, in its words.
            for reason in screen.quote.unavailable_reason_details.iter().filter(|r| screen.terms_reason().is_none_or(|terms| terms.code != r.code)) {
                <div class={Callout::WARNING} role="status">
                    <p>{&reason.message}</p>
                </div>
            }
            if let Some(error) = &screen.error {
                <div class={Callout::DANGER} role="alert">
                    <p>{error}</p>
                </div>
            }
            <form id={StartFormId} method="post" action={&action} class={Fields}>
                <input type="hidden" name={f.order_ids} value={screen.order_ids.join(",")}>
                <label class={Field}>
                    <span class={Label}>{t.payment_method()}</span>
                    <select name={f.payment_method_category} aria-describedby="start-method-says">
                        <option value="card" selected={chosen.payment_method_category == "card"}>{t.card()}</option>
                        <option value="bank-account" selected={chosen.payment_method_category == "bank-account"}>
                            {t.bank_account()}
                        </option>
                        if screen.wallet_shown() {
                            <option
                                value="platform-credit"
                                disabled={credit_only_off}
                                selected={chosen.payment_method_category == "platform-credit"}
                            >
                                {t.platform_credit_only()}
                            </option>
                        }
                    </select>
                    <span id="start-method-says" class={Muted}>{t.marketplace_checkout_fee_description()}</span>
                </label>
                if screen.wallet_shown() {
                    <label class={Field}>
                        <span class={Label}>{t.wallet_balance()}</span>
                        <select name={f.balance_credit_mode} aria-describedby="start-wallet-says">
                            <option value="none" selected={mode == "none"}>{t.do_not_use_balance()}</option>
                            <option value="max" disabled={!usable} selected={mode == "max"}>
                                {t.use_up_to_amount(&money(t, &amount(max_credit)))}
                            </option>
                            <option value="custom" disabled={!usable} selected={mode == "custom"}>
                                {t.use_a_custom_amount()}
                            </option>
                        </select>
                        <span id="start-wallet-says" class={Muted}>
                            if let Some(wallet) = &screen.wallet {
                                {t.available_balance()} " " {money(t, wallet.balance())} ". "
                            }
                            {&wallet_says}
                        </span>
                    </label>
                } else {
                    <p class={Muted}>{&wallet_says}</p>
                }
                // Only a wallet that may pay takes an amount.
                if usable {
                    <label class={Field}>
                        <span class={Label}>{t.custom_wallet_amount()}</span>
                        <input
                            name={f.requested_balance_credit_amount}
                            value={&chosen.requested_balance_credit_amount}
                            placeholder="0.00"
                            inputmode="decimal"
                            aria-describedby="start-custom-says"
                        >
                        <span id="start-custom-says" class={Muted}>
                            {t.wallet_available_custom_description(&money(t, &amount(max_credit)))}
                        </span>
                    </label>
                }
                // A phone has the bar's button, so this one is drawn from 48rem only.
                <button type="submit" class={(primary(), Wide, InCard)}>{t.continue_to_payment()}</button>
            </form>
        </section>
    }
}

/// The purchases the page is for.
#[component(css = PaymentStartPage)]
fn Purchases<'a>(t: PaymentStartMsg, p: Pilot, screen: &'a StartScreen) -> impl Render {
    html! {
        <section class={Section} aria-labelledby="start-purchases-title">
            <h2 id="start-purchases-title" class={PartTitle {}}>{t.purchases()}</h2>
            <ul class={Rows}>
                for order in &screen.orders {
                    <Purchase t={t} p={p} order={order} />
                }
            </ul>
        </section>
    }
}

/// The page while the orders can start no payment: why, and the way to the payment they have. It
/// offers no method and no total, as both would be for a payment that cannot start.
#[component(css = PaymentStartPage)]
pub fn PaymentStartHeld<'a>(
    t: PaymentStartMsg,
    p: Pilot,
    screen: &'a StartScreen,
    held: Held,
    payment: Option<&'a str>,
) -> impl Render {
    let words = if held == Held::Already && payment.is_some() { p.checkout_payment_already_open() } else { held.text(p) };
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <BackLink href={&url::Purchases::default().href()} label={t.back_to_purchases()} />
                    <h1 class={PageTitle {}}>{held.title(p)}</h1>
                </div>
            </header>
            <div class={Callout::WARNING} role="alert">
                <p>{words}</p>
                // Without the payment's page, each purchase below has its own link.
                if let Some(id) = payment {
                    <p>
                        <a class={outline()} href={url::BuyerPayment { id, place: Default::default() }}>
                            {p.order_go_to_payment()}
                        </a>
                    </p>
                }
            </div>
            <Purchases t={t} p={p} screen={screen} />
        </div>
    }
}

/// The payment summary: what the total due is made of, how the page's quote would pay it when there
/// is a wallet to pay with, and the photos the seller's offer was accepted on.
#[component(css = PaymentStartPage)]
fn Summary<'a>(t: PaymentStartMsg, screen: &'a StartScreen) -> impl Render {
    let fee = &screen.quote.marketplace_checkout_fee;
    let totals = &screen.totals;
    let charged = platform::money::cents(&fee.processor_amount).is_some_and(|cents| cents > 0);
    let evidence = screen.orders.iter().flat_map(|o| o.listing_evidence.iter()).collect::<Vec<_>>();
    html! {
        <section class={(Card, SummaryCard)} aria-label={t.checkout_summary()}>
            <dl class={Breakdown}>
                <div>
                    <dt>{t.purchases()}</dt>
                    <dd><NumericValue value={&money(t, &amount(totals.total - totals.tax))} /></dd>
                </div>
                if totals.tax > 0 {
                    <div>
                        <dt>{t.sales_tax()}</dt>
                        <dd><NumericValue value={&money(t, &amount(totals.tax))} /></dd>
                    </div>
                }
                <div>
                    <dt>{t.marketplace_checkout_fee()}</dt>
                    <dd><NumericValue value={&money(t, &fee.marketplace_checkout_fee_amount)} /></dd>
                </div>
                <div class={Total}>
                    <dt>{t.total_due()}</dt>
                    <dd><NumericValue value={&money(t, &fee.total_amount)} /></dd>
                </div>
                if screen.wallet_shown() {
                    <div>
                        <dt>{Pilot::default().cart_wallet_used()}</dt>
                        <dd>
                            <NumericValue
                                value={&money(t, &amount(if screen.wallet_withheld() { 0 } else { screen.wallet_credit().0 }))}
                            />
                        </dd>
                    </div>
                    if charged {
                        <div>
                            <dt>{t.payment_method_charge(method(t, &fee.payment_method_category))}</dt>
                            <dd><NumericValue value={&money(t, &fee.processor_amount)} /></dd>
                        </div>
                    }
                }
            </dl>
            if !evidence.is_empty() {
                <h3 class={SubTitle {}}>{t.seller_evidence_at_acceptance()}</h3>
                for line in evidence {
                    <div class={Evidence}>
                        <p class={Strong}>{&line.item_title}</p>
                        <ul class={Photos}>
                            for image in &line.gallery {
                                if let Some(asset) = image
                                    .assets
                                    .iter()
                                    .find(|a| a.role == "catalog-detail")
                                    .or_else(|| image.assets.iter().find(|a| a.role == "search-card"))
                                    .or_else(|| image.assets.first()) {
                                    <li>
                                        <img
                                            src={&asset.public_url}
                                            alt={image.alt_text.clone().unwrap_or_else(|| format!("{} evidence", line.item_title))}
                                            width={asset.width.to_string()}
                                            height={asset.height.to_string()}
                                            loading="lazy"
                                        >
                                    </li>
                                }
                            }
                        </ul>
                        <p class={Muted}>{t.seller_evidence_at_acceptance_description()}</p>
                    </div>
                }
            }
        </section>
    }
}

/// One method's quote: its fee, how much less than the card's it is, and the payment's total.
#[component(css = PaymentStartPage)]
fn Quote<'a>(t: PaymentStartMsg, quote: &'a FeeQuote) -> impl Render {
    let tone = if quote.payment_method_category == "card" { BadgeTone::Primary } else { BadgeTone::Success };
    let reduced = platform::money::cents(&quote.marketplace_checkout_fee_reduction_amount).is_some_and(|c| c > 0);
    html! {
        <li class={Card}>
            <p><span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{method(t, &quote.payment_method_category)}</span></p>
            <p class={Strong}>{t.marketplace_checkout_fee_amount(&money(t, &quote.marketplace_checkout_fee_amount))}</p>
            if reduced {
                <p class={Muted}>{t.reduction_from_card(&money(t, &quote.marketplace_checkout_fee_reduction_amount))}</p>
            }
            <p class={Muted}>{t.final_payment(&money(t, &quote.total_amount))}</p>
        </li>
    }
}

/// One of the purchases: its reference and status, its total, and Open purchase.
#[component(css = PaymentStartPage)]
fn Purchase<'a>(t: PaymentStartMsg, p: Pilot, order: &'a PaymentOrder) -> impl Render {
    html! {
        <li class={(Card, Line)}>
            <div class={Tight}>
                <p class={Strong}>{t.purchase()}{display_reference(&order.order_id)}</p>
                <p>
                    <span class={Badge { tone: BadgeTone::Primary, emphasis: BadgeEmphasis::Soft }}>
                        {status_words(p, Side::Buyer, &order.status)}
                    </span>
                </p>
            </div>
            <div class={Tight}>
                <p class={Muted}>{t.total()}</p>
                <p class={Strong}><NumericValue value={&money(t, &order.total_amount)} /></p>
            </div>
            <p>
                <a class={outline()} href={url::Purchase { id: &order.order_id, after: Default::default() }}>
                    {t.open_purchase()}
                </a>
            </p>
        </li>
    }
}

/// Orders the account does not have (marketplace's 404 Purchase not found).
#[component(css = PaymentStartPage)]
pub fn PaymentStartMissing(t: PaymentStartMsg) -> impl Render {
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <BackLink href={&url::Purchases::default().href()} label={t.back_to_purchases()} />
                    <h1 class={PageTitle {}}>{t.purchase_not_found()}</h1>
                </div>
            </header>
            <div class={Callout::WARNING} role="status">
                <p>{t.purchase_not_found_description()}</p>
            </div>
        </div>
    }
}

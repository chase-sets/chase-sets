//! The Seller Desk's proceeds turnaround page. It deliberately keeps Settlement cash attribution
//! separate from Pricing's existing quantity estimate and states when publication linkage is absent.
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
    style::Class,
};
use platform::numeric_value::MoneyDisplay;

use crate::{
    api::PricingHealth,
    app::url,
    text::TurnaroundMsg,
    turnaround::{CurrencyAttribution, TurnaroundScreen},
};

fn word(t: TurnaroundMsg, key: &str, args: &[(&str, &str)]) -> String {
    t.by_key(key, args).map_or_else(String::new, |message| message.to_string())
}

fn money(t: TurnaroundMsg, cents: i64, currency: &str) -> MoneyDisplay {
    let amount = Decimal::new(i128::from(cents), 2);
    Currency::parse(currency).map_or_else(
        || MoneyDisplay::Fallback(format!("{cents} {}", currency.to_ascii_uppercase())),
        |currency| MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
    )
}

fn ratio(value: Option<f64>) -> String {
    value.filter(|v| v.is_finite()).map_or_else(|| "Unavailable".into(), |v| format!("{:.1}%", v * 100.0))
}

#[allow(clippy::too_many_arguments)]
fn currency_card(
    t: TurnaroundMsg,
    currency: &str,
    values: &CurrencyAttribution,
    card: Class,
    part_title: Class,
    figures: Class,
    number_class: Class,
    muted: Class,
) -> impl Render {
    let waiting = money(t, values.waiting_cents(), currency);
    let available = money(t, values.available_cents(), currency);
    let corrections = values.waiting_corrections_cents.saturating_add(values.available_corrections_cents);
    let corrected = money(t, corrections, currency);
    html! {
        <section class={card} aria-labelledby={format!("turnaround-{currency}")}>
            <h2 id={format!("turnaround-{currency}")} class={part_title}>{word(t, "currency", &[("currency", currency)])}</h2>
            <dl class={figures}>
                <div>
                    <dt>{t.waiting()}</dt>
                    <dd class={number_class}>{waiting}</dd>
                </div>
                <div>
                    <dt>{t.available()}</dt>
                    <dd class={number_class}>{available}</dd>
                </div>
                <div>
                    <dt>{t.corrections()}</dt>
                    <dd class={number_class}>{corrected}</dd>
                </div>
            </dl>
            if values.invalid_entry_count > 0 {
                <p class={muted}>{t.invalid_rows()}</p>
            }
        </section>
    }
}

fn quantity_proxy(
    t: TurnaroundMsg,
    pricing: Option<&PricingHealth>,
    section: Class,
    part_title: Class,
    muted: Class,
    list: Class,
) -> impl Render {
    let summary = pricing.and_then(|p| p.health.as_ref());
    html! {
        <section class={section} aria-labelledby="turnaround-quantity-proxy">
            <h2 id="turnaround-quantity-proxy" class={part_title}>{t.quantity_proxy()}</h2>
            <p class={muted}>{t.quantity_proxy_description()}</p>
            if let Some(summary) = summary {
                <ul class={list}>
                    for (currency, values) in &summary.currencies {
                        <li>
                            <strong>{word(t, "currency", &[("currency", currency)])}</strong>
                            <span>
                                {word(t, "median_wait", &[("days", &values.expected_wait.median_days.map_or_else(|| "Unavailable".into(), |days| format!("{days:.1}")))])}
                            </span>
                            <span>{word(t, "coverage_units", &[("ratio", &ratio(values.coverage.unit_ratio))])}</span>
                            <span>{word(t, "coverage_listings", &[("ratio", &ratio(values.coverage.listing_ratio))])}</span>
                        </li>
                    }
                </ul>
            } else {
                <p class={muted}>{t.pricing_unavailable()}</p>
            }
            <p class={muted}>{t.observed_unavailable()}</p>
        </section>
    }
}

#[component(css)]
pub fn TurnaroundPage<'a>(t: TurnaroundMsg, screen: &'a TurnaroundScreen) -> impl Render {
    html! {
        <div class={Page}>
            <header class={Header}>
                <div class={Tight}>
                    <p class={Eyebrow}>{"Seller money"}</p>
                    <h1 class={Title}>{t.title()}</h1>
                    <p class={Muted}>{t.description()}</p>
                </div>
                <a href={url::Desk}>{t.back()}</a>
            </header>
            <section class={Section} aria-labelledby="turnaround-publication">
                <h2 id="turnaround-publication" class={PartTitle}>{"Cash-to-publication timing"}</h2>
                <div class={Banner} data-tone="info">
                    <p>{t.publication_unavailable()}</p>
                </div>
            </section>
            if screen.currencies.is_empty() {
                <section class={Section}><p class={Muted}>{t.no_money()}</p></section>
            } else {
                <div class={Cards}>
                    for (currency, values) in &screen.currencies {
                        {currency_card(t, currency, values, Card, PartTitle, Figures, Number, Muted)}
                    }
                </div>
            }
            if screen.pricing_error {
                <p class={Muted}>{t.pricing_unavailable()}</p>
            }
            {quantity_proxy(t, screen.pricing.as_ref(), Section, PartTitle, Muted, List)}
        </div>
    }
}

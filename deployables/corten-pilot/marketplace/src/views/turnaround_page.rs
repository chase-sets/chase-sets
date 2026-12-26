//! Seller Desk proceeds turnaround: one plain headline, the money in each state per currency, and
//! the measurement behind a fold. A hop reads Unknown only when no attributed cents cover it.
use corten::{i18n::Decimal, prelude::*, style::Class};
use platform::{callout::Callout, numeric_value::NumericValue};

use super::Fold;
use crate::{
    api::{PricingHealth, TurnaroundCurrency, TurnaroundHop},
    app::url,
    text::{TurnaroundMsg, turnaround_msg},
    turnaround::TurnaroundScreen,
};

fn word(t: TurnaroundMsg, key: &str, args: &[(&str, &str)]) -> String {
    t.by_key(key, args).map_or_else(String::new, |message| message.to_string())
}

fn ratio(t: TurnaroundMsg, value: Option<f64>) -> String {
    value.filter(|v| v.is_finite()).map_or_else(|| t.unknown().to_string(), |v| format!("{:.1}%", v * 100.0))
}

/// Integer cents as text, in the request's locale; the code alone when it is not a currency.
pub fn money(t: TurnaroundMsg, cents: &str, currency: &str) -> String {
    let Ok(value) = cents.trim().parse::<i128>() else {
        return t.unknown().to_owned();
    };
    match corten::i18n::Currency::parse(currency.trim()) {
        Some(code) => t.money(Decimal::new(value, 2), code).to_string(),
        None => format!("{}.{:02} {}", value / 100, (value % 100).abs(), currency.trim()),
    }
}

fn cents(value: &str) -> i128 {
    value.trim().parse().unwrap_or(0)
}

fn days(value: f64) -> String {
    format!("{value:.1}")
}

fn hop(t: TurnaroundMsg, hop: &TurnaroundHop) -> String {
    match hop.median_days.filter(|d| d.is_finite()) {
        Some(median) => t
            .hop_days(turnaround_msg::HopDays { days: &days(median), count: &t.number(hop.observations).to_string() })
            .to_string(),
        None => t.unknown().to_owned(),
    }
}

fn sources(t: TurnaroundMsg, report: &TurnaroundCurrency) -> String {
    t.sources_value(turnaround_msg::SourcesValue {
        imported: &t.number(report.lots.import_supplied).to_string(),
        manual: &t.number(report.lots.seller_supplied).to_string(),
    })
    .to_string()
}

fn of(t: TurnaroundMsg, part: u64, whole: u64) -> String {
    t.of(turnaround_msg::Of { part: &t.number(part).to_string(), whole: &t.number(whole).to_string() }).to_string()
}

/// The currencies with the one holding the most attributed money first.
fn ranked(currencies: &[TurnaroundCurrency]) -> Vec<&TurnaroundCurrency> {
    let total =
        |c: &TurnaroundCurrency| cents(&c.waiting_cents) + cents(&c.in_lots_unpublished_cents) + cents(&c.published_cents);
    let mut ranked: Vec<_> = currencies.iter().collect();
    ranked.sort_by(|a, b| total(b).cmp(&total(a)).then_with(|| a.currency_code.cmp(&b.currency_code)));
    ranked
}

/// The page's one sentence, about the currency that leads (`ranked`).
fn headline(t: TurnaroundMsg, lead: Option<&TurnaroundCurrency>) -> String {
    let Some(lead) = lead else {
        return t.headline_empty().to_owned();
    };
    // Some proceeds are gross whenever Inventory could not net a fee; the details say which and why.
    let gross = lead.sales.fees_not_reported + lead.sales.fees_not_allocated > 0;
    let currency = &lead.currency_code;
    match lead.hops.sale_to_publication.median_days.filter(|d| d.is_finite()) {
        Some(median) if gross => {
            t.headline_known_gross(turnaround_msg::HeadlineKnownGross { days: &days(median), currency }).to_string()
        }
        Some(median) => t.headline_known(turnaround_msg::HeadlineKnown { days: &days(median), currency }).to_string(),
        None => {
            let waiting = money(t, &lead.waiting_cents, currency);
            if gross {
                t.headline_waiting_gross(turnaround_msg::HeadlineWaitingGross { waiting: &waiting, currency }).to_string()
            } else {
                t.headline_waiting(turnaround_msg::HeadlineWaiting { waiting: &waiting, currency }).to_string()
            }
        }
    }
}

fn wait(t: TurnaroundMsg, median: Option<f64>) -> String {
    match median.filter(|d| d.is_finite()) {
        Some(median) => word(t, "median_wait_days", &[("days", &days(median))]),
        None => t.unknown().to_owned(),
    }
}

/// Pricing's forecast of how long what is listed now takes to sell: a separate estimate.
fn quantity_proxy(
    t: TurnaroundMsg,
    pricing: Option<&PricingHealth>,
    section: Class,
    part_title: Class,
    currency_title: Class,
    muted: Class,
    facts: Class,
) -> impl Render {
    let summary = pricing.and_then(|p| p.health.as_ref());
    html! {
        <section class={section} aria-labelledby="turnaround-quantity-proxy">
            <h2 id="turnaround-quantity-proxy" class={part_title}>{t.quantity_proxy()}</h2>
            <p class={muted}>{t.quantity_proxy_description()}</p>
            if let Some(summary) = summary {
                for (currency, values) in &summary.currencies {
                    <h3 class={currency_title}>{word(t, "currency", &[("currency", currency)])}</h3>
                    <dl class={facts}>
                        <div>
                            <dt>{t.median_wait()}</dt>
                            <dd data-turnaround="wait">{wait(t, values.expected_wait.median_days)}</dd>
                        </div>
                        <div>
                            <dt>{t.coverage_units()}</dt>
                            <dd>{ratio(t, values.coverage.unit_ratio)}</dd>
                        </div>
                        <div>
                            <dt>{t.coverage_listings()}</dt>
                            <dd>{ratio(t, values.coverage.listing_ratio)}</dd>
                        </div>
                    </dl>
                }
            } else {
                <p class={muted}>{t.pricing_unavailable()}</p>
            }
        </section>
    }
}

#[component(css)]
pub fn TurnaroundPage<'a>(t: TurnaroundMsg, screen: &'a TurnaroundScreen) -> impl Render {
    let report = screen.report.as_ref();
    let currencies = report.map_or_else(Vec::new, |r| ranked(&r.currencies));
    html! {
        <div class={Page}>
            <header class={Header}>
                <div class={Tight}>
                    <p class={Eyebrow}>{t.eyebrow()}</p>
                    <h1 class={Title}>{t.title()}</h1>
                    <p class={Muted}>{t.description()}</p>
                </div>
                <a href={url::Desk}>{t.back()}</a>
            </header>
            <section class={Section} aria-labelledby="turnaround-publication">
                <h2 id="turnaround-publication" class={PartTitle}>{t.timing_title()}</h2>
                if let Some(summary) = report {
                    <p class={Headline} data-turnaround="headline">{headline(t, currencies.first().copied())}</p>
                    for report in &currencies {
                        <section class={Currency} aria-label={word(t, "currency", &[("currency", &report.currency_code)])}>
                            <h3 class={CurrencyTitle}>{word(t, "currency", &[("currency", &report.currency_code)])}</h3>
                            <dl class={Facts}>
                                <div>
                                    <dt>{t.waiting()}</dt>
                                    <dd data-turnaround="waiting">
                                        <NumericValue value={&money(t, &report.waiting_cents, &report.currency_code)} />
                                    </dd>
                                </div>
                                <div>
                                    <dt>{t.in_lots()}</dt>
                                    <dd data-turnaround="in-lots">
                                        <NumericValue
                                            value={&money(t, &report.in_lots_unpublished_cents, &report.currency_code)}
                                        />
                                    </dd>
                                </div>
                                <div>
                                    <dt>{t.published()}</dt>
                                    <dd data-turnaround="published">
                                        <NumericValue value={&money(t, &report.published_cents, &report.currency_code)} />
                                    </dd>
                                </div>
                            </dl>
                            <Fold title={t.details()} note={None} open={false}>
                                <p class={Muted}>{t.method()}</p>
                                <dl class={Facts}>
                                    <div>
                                        <dt>{t.hop_sale_to_receipt()}</dt>
                                        <dd data-hop="sale-to-receipt">{hop(t, &report.hops.sale_to_receipt)}</dd>
                                    </div>
                                    <div>
                                        <dt>{t.hop_receipt_to_publication()}</dt>
                                        <dd data-hop="receipt-to-publication">{hop(t, &report.hops.receipt_to_publication)}</dd>
                                    </div>
                                    <div>
                                        <dt>{t.hop_sale_to_publication()}</dt>
                                        <dd data-hop="sale-to-publication">{hop(t, &report.hops.sale_to_publication)}</dd>
                                    </div>
                                    <div>
                                        <dt>{t.coverage_sales()}</dt>
                                        <dd>{of(t, report.sales.timed, report.sales.total)}</dd>
                                    </div>
                                    <div>
                                        <dt>{t.coverage_fees()}</dt>
                                        <dd>{of(t, report.sales.fees_known, report.sales.with_amount)}</dd>
                                    </div>
                                    <div>
                                        <dt>{t.coverage_lots()}</dt>
                                        <dd>{of(t, report.lots.usable, report.lots.total)}</dd>
                                    </div>
                                    <div>
                                        <dt>{t.coverage_publication()}</dt>
                                        <dd>{of(t, report.publication.published_lots, report.publication.funded_lots)}</dd>
                                    </div>
                                    <div>
                                        <dt>{t.sources()}</dt>
                                        <dd>{sources(t, report)}</dd>
                                    </div>
                                    if report.sales.refused_units > 0 {
                                        <div>
                                            <dt>{t.refused()}</dt>
                                            <dd data-turnaround="refused">{t.number(report.sales.refused_units).to_string()}</dd>
                                        </div>
                                    }
                                    if cents(&report.untimed_cents) > 0 {
                                        <div>
                                            <dt>{t.untimed()}</dt>
                                            <dd>
                                                <NumericValue value={&money(t, &report.untimed_cents, &report.currency_code)} />
                                            </dd>
                                        </div>
                                    }
                                </dl>
                                if report.sales.fees_not_reported > 0 {
                                    <p class={Muted} data-turnaround="fees-not-reported">
                                        {t.fees_not_reported(report.sales.fees_not_reported)}
                                    </p>
                                }
                                if report.sales.fees_not_allocated > 0 {
                                    <p class={Muted} data-turnaround="fees-not-allocated">
                                        {t.fees_not_allocated(report.sales.fees_not_allocated)}
                                    </p>
                                }
                            </Fold>
                        </section>
                    }
                    if summary.sales_without_price > 0 {
                        <p class={Muted}>{t.unpriced(summary.sales_without_price)}</p>
                    }
                    if summary.lots_not_attributable > 0 {
                        <p class={Muted}>{t.unmatched_lots(summary.lots_not_attributable)}</p>
                    }
                } else if screen.report_hidden {
                    <p class={Muted}>{t.report_hidden()}</p>
                } else {
                    <div class={Callout::WARNING}>
                        <p>{t.report_unavailable()}</p>
                    </div>
                }
            </section>
            {quantity_proxy(t, screen.pricing.as_ref(), Section, PartTitle, CurrencyTitle, Muted, Facts)}
        </div>
    }
}

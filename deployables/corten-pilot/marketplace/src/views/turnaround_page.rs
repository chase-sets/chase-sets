//! Seller Desk proceeds turnaround. Cash attribution remains unavailable until the platform API
//! composes channel sales, receipt lots and listing publication facts.
use corten::{prelude::*, style::Class};

use crate::{api::PricingHealth, app::url, text::TurnaroundMsg, turnaround::TurnaroundScreen};

fn word(t: TurnaroundMsg, key: &str, args: &[(&str, &str)]) -> String {
    t.by_key(key, args).map_or_else(String::new, |message| message.to_string())
}

fn ratio(t: TurnaroundMsg, value: Option<f64>) -> String {
    value.filter(|v| v.is_finite()).map_or_else(|| t.unknown().to_string(), |v| format!("{:.1}%", v * 100.0))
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
                                {word(t, "median_wait", &[("days", &values.expected_wait.median_days.map_or_else(|| t.unknown().to_string(), |days| format!("{days:.1}")))])}
                            </span>
                            <span>{word(t, "coverage_units", &[("ratio", &ratio(t, values.coverage.unit_ratio))])}</span>
                            <span>{word(t, "coverage_listings", &[("ratio", &ratio(t, values.coverage.listing_ratio))])}</span>
                        </li>
                    }
                </ul>
            } else {
                <p class={muted}>{t.pricing_unavailable()}</p>
            }
        </section>
    }
}

#[component(css)]
pub fn TurnaroundPage<'a>(t: TurnaroundMsg, screen: &'a TurnaroundScreen) -> impl Render {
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
                <div class={Banner} data-tone="info">
                    <p>{t.timing_unavailable()}</p>
                    <p>{t.source_unavailable()}</p>
                </div>
                <details class={Details}>
                    <summary>{t.details()}</summary>
                    <p class={Muted}>{t.missing_facts()}</p>
                    <dl class={Facts}>
                        <div>
                            <dt>{t.waiting()}</dt>
                            <dd>{t.unknown()}</dd>
                        </div>
                        <div>
                            <dt>{t.in_lots()}</dt>
                            <dd>{t.unknown()}</dd>
                        </div>
                        <div>
                            <dt>{t.published()}</dt>
                            <dd>{t.unknown()}</dd>
                        </div>
                        <div>
                            <dt>{t.coverage()}</dt>
                            <dd>{t.unknown()}</dd>
                        </div>
                    </dl>
                    <p class={Muted}>{t.manual_fallback()}</p>
                </details>
            </section>
            if screen.pricing_error {
                <p class={Muted}>{t.pricing_unavailable()}</p>
            }
            {quantity_proxy(t, screen.pricing.as_ref(), Section, PartTitle, Muted, List)}
        </div>
    }
}

//! What the seller's TCGplayer and eBay sales earned. The Channels API adds everything up; a part it
//! does not know is named here and never shown as zero.
use crate::{
    app::{Shared, read_failed, url},
    auth::OrderSeller,
    text::{Pilot, pilot},
    views::Layout,
};
use corten::{
    http::HeaderMap,
    i18n::{Currency, DateStyle, parse_timestamp},
    prelude::*,
};
use platform::ui::badge::{Badge, BadgeEmphasis, BadgeTone};
use serde::Deserialize;

const EARNINGS: &str = "/api/channels/sale-earnings";
const PERIODS: [u32; 3] = [7, 30, 90];
const PERIOD: u32 = 30;

#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    pub days: Option<u32>,
    pub offset: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Earnings {
    days: u32,
    limited: bool,
    order_count: u64,
    complete_count: u64,
    missing: Missing,
    gross: String,
    refund: String,
    fees: String,
    postage: String,
    cost: String,
    earned: String,
    estimated: bool,
    items: Vec<Sale>,
    next: Option<u32>,
    previous: Option<u32>,
}

/// How many sales lack each part.
#[derive(Deserialize)]
struct Missing {
    total: u64,
    /// An API from before eBay sales does not count it.
    #[serde(default)]
    refund: u64,
    fees: u64,
    postage: u64,
    cost: u64,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Channel {
    /// An API from before eBay sales names no channel.
    #[default]
    Tcgplayer,
    Ebay,
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sale {
    #[serde(default)]
    channel: Channel,
    order_number: String,
    sold_at: String,
    quantity: u64,
    /// What is left after the parts that are known. None when the channel gave no order total.
    earned: Option<String>,
    missing: Vec<String>,
    estimated: bool,
}

pub(crate) async fn page(
    req: Req,
    Caller(OrderSeller(viewer)): Caller<OrderSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::SaleEarnings>,
) -> HtmlResult {
    let days = route.place.days.filter(|days| PERIODS.contains(days)).unwrap_or(PERIOD);
    let caller = config.platform.caller(&headers, config.proto, None);
    let read = format!("{EARNINGS}?days={days}&offset={}", route.place.offset.unwrap_or(0));
    let earnings = match caller.read::<Earnings>(&read, "channels").await {
        Ok(earnings) => earnings,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let t: Pilot = req.t();
    req.page(html! {
        <Layout req={&req} viewer={Some(&viewer)} title={t.earnings_title()} head="">
            <EarningsPage t={t} earnings={&earnings} />
        </Layout>
    })
}

fn dollars(t: Pilot, amount: &str) -> String {
    match (platform::money::decimal(amount), Currency::parse("USD")) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => t.earnings_unknown().to_owned(),
    }
}

/// "Earned $6.69", or "Lost $4.81".
fn result(t: Pilot, amount: &str) -> String {
    match amount.strip_prefix('-') {
        Some(lost) => t.earnings_lost(&dollars(t, lost)).to_string(),
        None => t.earnings_earned(&dollars(t, amount)).to_string(),
    }
}

/// The amount a sale leads with: final, what is left so far, or not known at all.
fn sale_result(t: Pilot, sale: &Sale) -> String {
    match &sale.earned {
        Some(amount) if sale.missing.is_empty() => result(t, amount),
        Some(amount) => t.earnings_so_far(&dollars(t, amount)).to_string(),
        None => t.earnings_unknown().to_owned(),
    }
}

fn missing_parts(t: Pilot, sale: &Sale) -> String {
    let parts: Vec<_> = sale
        .missing
        .iter()
        .filter_map(|part| match part.as_str() {
            "total" => Some(t.earnings_part_total()),
            "refund" => Some(t.earnings_part_refund()),
            "fees" => Some(t.earnings_part_fees()),
            "postage" => Some(t.earnings_part_postage()),
            "cost" => Some(t.earnings_part_cost()),
            _ => None,
        })
        .collect();
    parts.join(", ")
}

fn sold(t: Pilot, sale: &Sale) -> String {
    let channel = match sale.channel {
        Channel::Tcgplayer => t.earnings_tcgplayer(),
        Channel::Ebay => t.earnings_ebay(),
        Channel::Other => t.earnings_other_channel(),
    };
    t.earnings_sold(pilot::EarningsSold { channel, date: &date(t, &sale.sold_at), quantity: sale.quantity }).to_string()
}

fn date(t: Pilot, value: &str) -> String {
    parse_timestamp(value).map_or_else(|| value.to_owned(), |date| t.date(date, DateStyle::Medium).to_string())
}

fn at(days: u32, offset: Option<u32>) -> url::SaleEarnings {
    url::SaleEarnings { place: Place { days: (days != PERIOD).then_some(days), offset: offset.filter(|offset| *offset > 0) } }
}

#[component(css)]
pub fn EarningsPage<'a>(t: Pilot, earnings: &'a Earnings) -> impl Render {
    let days = earnings.days;
    let left_out = earnings.order_count.saturating_sub(earnings.complete_count);
    let missing = &earnings.missing;
    let reasons: Vec<String> = [
        (missing.total, t.earnings_missing_total(missing.total).to_string()),
        (missing.refund, t.earnings_missing_refund(missing.refund).to_string()),
        (missing.fees, t.earnings_missing_fees(missing.fees).to_string()),
        (missing.postage, t.earnings_missing_postage(missing.postage).to_string()),
        (missing.cost, t.earnings_missing_cost(missing.cost).to_string()),
    ]
    .into_iter()
    .filter_map(|(count, reason)| (count > 0).then_some(reason))
    .collect();
    html! {
        <section class={Page}>
            <a href={url::Sales::default()}>{t.earnings_back()}</a>
            <header class={Intro}>
                <h1>{t.earnings_title()}</h1>
                <p class={Muted}>{t.earnings_intro()}</p>
            </header>
            <nav class={Periods} aria-label={t.earnings_period()}>
                for period in PERIODS {
                    <a href={at(period, None)} aria-current={(period == days).then_some("page")}>{t.earnings_days(period)}</a>
                }
            </nav>
            if earnings.order_count == 0 {
                <p class={Panel}>{t.earnings_none(days)}</p>
            } else {
                <div class={Panel}>
                    if earnings.complete_count == 0 {
                        <strong class={Result}>{t.earnings_none_complete()}</strong>
                    } else {
                        <div class={Lead}>
                            <strong class={Result}>{result(t, &earnings.earned)}</strong>
                            <span class={Muted}>{t.earnings_from(earnings.complete_count)}</span>
                            if earnings.estimated { <Estimate t={t} /> }
                        </div>
                        <dl class={Facts}>
                            <div>
                                <dt>{t.earnings_total()}</dt>
                                <dd>{dollars(t, &earnings.gross)}</dd>
                            </div>
                            <div>
                                <dt>{t.earnings_refund()}</dt>
                                <dd>{dollars(t, &earnings.refund)}</dd>
                            </div>
                            <div>
                                <dt>{t.earnings_fees()}</dt>
                                <dd>{dollars(t, &earnings.fees)}</dd>
                            </div>
                            <div>
                                <dt>{t.earnings_postage()}</dt>
                                <dd>{dollars(t, &earnings.postage)}</dd>
                            </div>
                            <div>
                                <dt>{t.earnings_cost()}</dt>
                                <dd>{dollars(t, &earnings.cost)}</dd>
                            </div>
                        </dl>
                    }
                    if left_out > 0 {
                        <div>
                            <p>{t.earnings_left_out(left_out)}</p>
                            <ul class={Reasons}>
                                for reason in &reasons { <li>{reason}</li> }
                            </ul>
                        </div>
                    }
                    if earnings.limited { <p>{t.earnings_limited(earnings.order_count)}</p> }
                    <details>
                        <summary>{t.earnings_how()}</summary>
                        <p>{t.earnings_how_note()}</p>
                        <p>{t.earnings_how_estimate()}</p>
                    </details>
                </div>
                <h2>{t.earnings_sales()}</h2>
                <ul class={Sales}>
                    for sale in &earnings.items {
                        <li class={Row}>
                            <div class={About}>
                                <strong>{t.earnings_order(&sale.order_number)}</strong>
                                <span class={Muted}>{sold(t, sale)}</span>
                            </div>
                            <div class={Amount}>
                                <strong>{sale_result(t, sale)}</strong>
                                if !sale.missing.is_empty() {
                                    <span class={Muted}>{t.earnings_waiting(&missing_parts(t, sale))}</span>
                                }
                                if sale.estimated { <Estimate t={t} /> }
                            </div>
                        </li>
                    }
                </ul>
                <nav class={Pages} aria-label={t.earnings_sales()}>
                    if let Some(previous) = earnings.previous { <a href={at(days, Some(previous))}>{t.earnings_newer()}</a> }
                    if let Some(next) = earnings.next { <a href={at(days, Some(next))}>{t.earnings_older()}</a> }
                </nav>
            }
        </section>
    }
}

#[component]
fn Estimate(t: Pilot) -> impl Render {
    html! {
        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{t.earnings_estimate()}</span>
    }
}

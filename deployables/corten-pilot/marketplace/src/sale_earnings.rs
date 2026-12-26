//! What the seller's TCGplayer, eBay and Chase Sets sales earned. The Channels API adds everything up; a part it
//! does not know is named here and never shown as zero.
use crate::{
    api::{self, ApiError, Method},
    app::{
        CHANNELS_MANAGE, CHANNELS_VIEW, LISTINGS_VIEW, ORDERS_MANAGE, ORDERS_VIEW, PAYOUTS_VIEW, Shared, VIEW as INVENTORY_VIEW,
        read_failed, url,
    },
    auth::{OrderSeller, Viewer},
    clock::Clock,
    text::{Pilot, pilot},
    views::Layout,
};
use corten::{
    form::Errors,
    http::{HeaderMap, StatusCode},
    i18n::Currency,
    prelude::*,
};
use platform::{
    fold::Fold,
    heading::{BackLink, PageTitle, PartTitle},
    numeric_value::NumericValue,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant, FormAlert},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        chip::{Chip, Chips},
        field::Field,
        input::Input,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::json;

const EARNINGS: &str = "/api/channels/sale-earnings";
const STAMP_COST: &str = "/api/channels/sale-earnings/stamp-cost";
/// The most Channels takes for one letter, in cents.
const MAX_STAMP_COST: i64 = 1_000;
const PERIODS: [u32; 3] = [7, 30, 90];
const PERIOD: u32 = 30;

#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    pub days: Option<u32>,
    pub offset: Option<u32>,
    /// A save of the stamped letter's cost returned here.
    pub saved: Option<u8>,
}

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct StampCost {
    pub amount: String,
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
    /// What the seller says one stamped letter costs. An API from before it names neither.
    #[serde(default)]
    stamp_cost: Option<String>,
    /// Shipped sales with no label from here that fit in one letter.
    #[serde(default)]
    stamp_count: u64,
    items: Vec<Sale>,
    next: Option<u32>,
    previous: Option<u32>,
}

/// What the last 30 days earned, for the Seller Desk: the same read's totals, without its sales.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    pub days: u32,
    pub limited: bool,
    pub order_count: u64,
    pub complete_count: u64,
    pub earned: String,
    pub estimated: bool,
}

/// Whether this member may see what sales earned: it shows costs and fees together, so each part's
/// permission is needed, and a sale's pages need the first two.
pub(crate) fn may_view(viewer: &Viewer) -> bool {
    [ORDERS_VIEW, LISTINGS_VIEW, CHANNELS_VIEW, INVENTORY_VIEW, PAYOUTS_VIEW].iter().all(|need| viewer.actor.can(need))
}

/// The totals the page opens on.
pub(crate) async fn recent(caller: &api::Caller<'_>) -> Result<Recent, ApiError> {
    caller.read(&format!("{EARNINGS}?days={PERIOD}&offset=0"), "channels").await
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
#[serde(rename_all = "kebab-case")]
enum Channel {
    /// An API from before eBay sales names no channel.
    #[default]
    Tcgplayer,
    Ebay,
    ChaseSets,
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
    show(&req, &viewer, &config, &headers, &route.place, None).await
}

/// Keeps what one stamped letter costs the seller. An empty answer stops counting them.
pub(crate) async fn save(
    req: Req,
    Caller(OrderSeller(viewer)): Caller<OrderSeller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::SaleEarnings>,
    Form(typed): Form<StampCost>,
) -> HtmlResult {
    if !can_save(&viewer) {
        return read_failed(&req, Some(&viewer), refused(StatusCode::FORBIDDEN), None);
    }
    let t: Pilot = req.t();
    let mut errors = Errors::new();
    let amount = typed.amount.trim();
    let cents = platform::money::cents(amount.strip_prefix('$').unwrap_or(amount));
    let cost = cents.filter(|cents| (1..=MAX_STAMP_COST).contains(cents));
    if cost.is_none() && !amount.is_empty() {
        errors.add(StampCost::FIELDS.amount, t.earnings_stamp_range());
        return show(&req, &viewer, &config, &headers, &route.place, Some((&typed, &errors))).await;
    }
    let body = json!({ "amount": cost.map(|cents| format!("{}.{:02}", cents / 100, cents % 100)) });
    let caller = config.platform.caller(&headers, config.proto, None);
    match caller.request(Method::PUT, STAMP_COST, "channels").json(&body).send().await.map(|answer| answer.status()) {
        Ok(status) if status.is_success() => {
            let mut place = at(period(&route.place), route.place.offset);
            place.place.saved = Some(1);
            return req.redirect(&place);
        }
        Ok(status) if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => {
            return read_failed(&req, Some(&viewer), refused(status), None);
        }
        Ok(StatusCode::BAD_REQUEST) => errors.add(StampCost::FIELDS.amount, t.earnings_stamp_range()),
        // The same cost sent again changes nothing, so an answer that never came is safe to repeat.
        _ => errors.add_form(t.earnings_stamp_unconfirmed()),
    }
    show(&req, &viewer, &config, &headers, &route.place, Some((&typed, &errors))).await
}

fn refused(status: StatusCode) -> ApiError {
    ApiError::Status { status, code: None, message: String::new() }
}

fn can_save(viewer: &Viewer) -> bool {
    viewer.actor.can(CHANNELS_MANAGE) && viewer.actor.can(ORDERS_MANAGE)
}

fn period(place: &Place) -> u32 {
    place.days.filter(|days| PERIODS.contains(days)).unwrap_or(PERIOD)
}

/// The page, with what the seller typed and why it was not saved when `refusal` says so.
async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    place: &Place,
    refusal: Option<(&StampCost, &Errors)>,
) -> HtmlResult {
    let clock = Clock::of(req);
    let caller = config.platform.caller(headers, config.proto, None);
    let read = format!("{EARNINGS}?days={}&offset={}", period(place), place.offset.unwrap_or(0));
    let earnings = match caller.read::<Earnings>(&read, "channels").await {
        Ok(earnings) => earnings,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let t: Pilot = req.t();
    let saved = StampCost { amount: earnings.stamp_cost.clone().unwrap_or_default() };
    let none = Errors::new();
    let (typed, errors) = refusal.unwrap_or((&saved, &none));
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.earnings_title()} head="">
            <EarningsPage
                t={t}
                clock={clock}
                earnings={&earnings}
                typed={typed}
                errors={errors}
                offset={place.offset}
                saved={place.saved.is_some() && refusal.is_none()}
                can_save={can_save(viewer)}
            />
        </Layout>
    };
    if refusal.is_none() { req.page(page) } else { req.page_with_status(StatusCode::UNPROCESSABLE_ENTITY, page) }
}

fn dollars(t: Pilot, amount: &str) -> String {
    match (platform::money::decimal(amount), Currency::parse("USD")) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => t.earnings_unknown().to_owned(),
    }
}

/// "Earned $6.69", or "Lost $4.81".
pub(crate) fn result(t: Pilot, amount: &str) -> String {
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

fn sold(clock: Clock, t: Pilot, sale: &Sale) -> String {
    let channel = match sale.channel {
        Channel::Tcgplayer => t.earnings_tcgplayer(),
        Channel::Ebay => t.earnings_ebay(),
        Channel::ChaseSets => t.earnings_chase_sets(),
        Channel::Other => t.earnings_other_channel(),
    };
    t.earnings_sold(pilot::EarningsSold { channel, date: &clock.day(&sale.sold_at), quantity: sale.quantity }).to_string()
}

fn at(days: u32, offset: Option<u32>) -> url::SaleEarnings {
    let place = Place { days: (days != PERIOD).then_some(days), offset: offset.filter(|offset| *offset > 0), saved: None };
    url::SaleEarnings { place }
}

#[derive(Id, Clone, Copy)]
struct StampFormId;

/// The one field for what a stamped letter costs, posting to the page it is on.
#[component]
fn StampForm<'a>(t: Pilot, typed: &'a StampCost, errors: &'a Errors, action: url::SaleEarnings) -> impl Render {
    let f = StampCost::FIELDS;
    let e = errors.within(StampFormId);
    html! {
        <form id={StampFormId} method="post" action={action}>
            <FormAlert errors={errors} emphasis={AlertEmphasis::Soft} />
            <Field
                id={e.id(f.amount)}
                label={t.earnings_stamp_label()}
                hint={t.earnings_stamp_hint()}
                error={e.message(f.amount)}
            >
                <input
                    class={Input {}}
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    placeholder="0.78"
                    value={&typed.amount}
                    autofocus={!errors.is_empty()}
                    {..e.control(f.amount).hint()}
                >
            </Field>
            <p>
                <button class={Button {variant:ButtonVariant::Secondary,size:ButtonSize::Md}} type="submit">
                    {t.earnings_stamp_save()}
                </button>
            </p>
        </form>
    }
}

/// It takes the focus, which also brings it into view: a phone shows the page's top first.
#[component]
fn Saved<'a>(says: &'a str) -> impl Render {
    html! {
        <div tabindex="-1" autofocus>
            <Alert variant={AlertVariant::Success} emphasis={AlertEmphasis::Soft}><p>{says}</p></Alert>
        </div>
    }
}

#[component(css)]
pub fn EarningsPage<'a>(
    t: Pilot,
    clock: Clock,
    earnings: &'a Earnings,
    typed: &'a StampCost,
    errors: &'a Errors,
    offset: Option<u32>,
    saved: bool,
    can_save: bool,
) -> impl Render {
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
            <header class={Intro}>
                <BackLink href={&url::Sales::default().href()} label={t.earnings_back()} />
                <h1 class={PageTitle {}}>{t.earnings_title()}</h1>
                <p class={Muted}>{t.earnings_intro()}</p>
            </header>
            <nav class={Chips {}} aria-label={t.earnings_period()}>
                for period in PERIODS {
                    <a class={Chip {}} href={at(period, None)} aria-current={(period == days).then_some("page")}>
                        {t.earnings_days(period)}
                    </a>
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
                                <dd><NumericValue value={&dollars(t, &earnings.gross)} /></dd>
                            </div>
                            <div>
                                <dt>{t.earnings_refund()}</dt>
                                <dd><NumericValue value={&dollars(t, &earnings.refund)} /></dd>
                            </div>
                            <div>
                                <dt>{t.earnings_fees()}</dt>
                                <dd><NumericValue value={&dollars(t, &earnings.fees)} /></dd>
                            </div>
                            <div>
                                <dt>{t.earnings_postage()}</dt>
                                <dd><NumericValue value={&dollars(t, &earnings.postage)} /></dd>
                            </div>
                            <div>
                                <dt>{t.earnings_cost()}</dt>
                                <dd><NumericValue value={&dollars(t, &earnings.cost)} /></dd>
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
                if let Some(cost) = &earnings.stamp_cost {
                    <section class={Panel}>
                        <h2 class={PartTitle {}}>{t.earnings_stamp_title()}</h2>
                        if saved { <Saved says={t.earnings_stamp_saved()} /> }
                        <p>
                            {t.earnings_stamp_counted(pilot::EarningsStampCounted {
                                count: earnings.stamp_count,
                                amount: dollars(t, cost),
                            })}
                        </p>
                        if can_save {
                            <Fold title={t.earnings_stamp_change()} note={None} open={!errors.is_empty()}>
                                <StampForm t={t} typed={typed} errors={errors} action={at(days, offset)} />
                                <p class={Muted}>{t.earnings_stamp_change_note()}</p>
                            </Fold>
                        }
                    </section>
                } else if can_save && (earnings.stamp_count > 0 || saved || !errors.is_empty()) {
                    <section class={Panel}>
                        <h2 class={PartTitle {}}>{t.earnings_stamp_title()}</h2>
                        if saved { <Saved says={t.earnings_stamp_stopped()} /> }
                        if earnings.stamp_count > 0 { <p>{t.earnings_stamp_ask(earnings.stamp_count)}</p> }
                        <StampForm t={t} typed={typed} errors={errors} action={at(days, offset)} />
                    </section>
                }
                <h2 class={PartTitle {}}>{t.earnings_sales()}</h2>
                <ul class={Sales}>
                    for sale in &earnings.items {
                        <li class={Row}>
                            <div class={About}>
                                <strong>{t.earnings_order(&sale.order_number)}</strong>
                                <span class={Muted}>{sold(clock, t, sale)}</span>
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

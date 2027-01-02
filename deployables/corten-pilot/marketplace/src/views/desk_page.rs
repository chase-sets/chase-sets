//! The Seller Desk home (marketplace's `SellerDeskHomePage`): the attention queue ("Needs you")
//! with its count, then the seller's figures and the places a seller goes next.
//!
//! The queue's items carry a semantic code and its parameters; the page puts them in the Seller
//! Desk's own words (`resolveAttentionSummary`), looked up by key with the API's parameters.
//! The queue has no limit of its own, so the page shows the first [`SHOWN`] rows, which are the most
//! urgent, and folds the rest. It says "Nothing needs you" only when every source answered.
//! No script: every row is a link and the fold is a `FoldLine`. One column until 64rem, where the
//! figures and the places move beside the queue.
use corten::prelude::*;
use platform::{
    fold::FoldLine,
    heading::{HeadStack, PageTitle, PartTitle},
    numeric_value::{MoneyDisplay, StatValue},
    surface::{Elevation, Surface},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        empty_state::EmptyState,
        stats::{Stat, StatTone, Stats, StatsSurface},
    },
};
use serde_json::{Map, Value};

use super::money_page::money;
use crate::{
    api::{AttentionItem, AttentionQueue, AttentionSource},
    app::url,
    clock::Clock,
    desk::{DeskMoney, DeskScreen, EarningsFigure, Kpis, PayoutFigure},
    sale_earnings::result,
    text::{DeskMsg, MoneyMsg, Pilot},
};

type Params = Map<String, Value>;

/// The rows the page shows before it folds the rest.
pub const SHOWN: usize = 10;

/// No arguments, for a message that takes none, found by its key.
const NONE: [(&str, &str); 0] = [];

/// A queue row's summary, by its place: the row's link is described by it, so "Review offer" says
/// which offer.
#[derive(Id)]
struct DeskSummaryId(usize);

/// A badge's tone for a severity (`severityTone`).
fn tone(severity: &str) -> BadgeTone {
    match severity {
        "critical" => BadgeTone::Destructive,
        "warning" => BadgeTone::Warning,
        _ => BadgeTone::Info,
    }
}

fn severity(t: DeskMsg, severity: &str) -> &'static str {
    match severity {
        "critical" => t.severity_critical(),
        "warning" => t.severity_warning(),
        _ => t.severity_info(),
    }
}

/// The highest severity in the queue, which tones its count.
fn highest(queue: &AttentionQueue) -> &'static str {
    let by = queue.rollup.by_severity;
    if by.critical > 0 {
        "critical"
    } else if by.warning > 0 {
        "warning"
    } else {
        "info"
    }
}

/// A message the catalog has under `key`, with `args`; none when it has no such key or an
/// argument is missing.
fn found(t: DeskMsg, key: &str, args: &Params) -> Option<String> {
    t.by_key(key, args).map(|message| message.to_string())
}

/// A health reason's label (`channelHealthReasonLabel`).
fn channel_reason(t: DeskMsg, reason: Option<&Value>) -> String {
    match reason.and_then(Value::as_str) {
        Some("connector-liveness") => t.reason_connector_liveness().to_owned(),
        Some(
            reason @ ("credential"
            | "seller-setup"
            | "subscription"
            | "polling"
            | "drift"
            | "provider-rate"
            | "provider-availability"
            | "sale-follow-up"),
        ) => t.by_key(&format!("channel_reason.{reason}"), &NONE).map_or_else(String::new, |m| m.to_string()),
        _ => t.source_channel_action().to_owned(),
    }
}

/// A channel connection's open attention: its health, the listings that differ, a manual sync's
/// state and its orders, each when the item says (`channel-action-open`).
fn channel_open(t: DeskMsg, params: &Params) -> String {
    let number = |key: &str| params.get(key).is_some_and(Value::is_number);
    let one = |key: &str| params.get(key).and_then(Value::as_i64) == Some(1);
    let health = params.get("topReason").and_then(|reason| {
        let mut args = params.clone();
        args.insert("topReason".into(), Value::String(channel_reason(t, Some(reason))));
        found(t, "summary.channel_action_open", &args)
    });
    let drift = number("affectedListingCount")
        .then(|| {
            let key = if one("hasMore") { "summary.channel_drift_overflow" } else { "summary.channel_drift_count" };
            found(t, key, params)
        })
        .flatten();
    let manual = match params.get("manualReason").and_then(Value::as_str) {
        Some(reason @ ("ready" | "unknown" | "recovery")) => {
            found(t, &format!("manual.{reason}"), params).map(|m| format!("{m}."))
        }
        _ => None,
    };
    let orders = number("orderCount")
        .then(|| found(t, if one("orderOverflow") { "orders_overflow" } else { "orders_count" }, params))
        .flatten();
    [health, drift, manual, orders].into_iter().flatten().collect::<Vec<_>>().join(" ")
}

/// A listing that needs the seller, by what it waits for: a draft, a pause, or a restock its
/// publication checks refused (`inventoryCapacityRecoveryAction`).
fn listing(t: DeskMsg, params: &Params) -> Option<String> {
    let action = params.get("action").and_then(Value::as_str).unwrap_or_default();
    if let Some(block) = action.strip_prefix("inventory-capacity:") {
        let fix = match block {
            "evidence-incomplete" => t.capacity_evidence(),
            "seller-away" => t.capacity_away(),
            "native-visibility-disabled" => t.capacity_visibility(),
            "shipping-measure-missing" => t.capacity_measure(),
            "price-incomplete" => t.capacity_price(),
            _ => t.capacity_unavailable(),
        };
        let mut args = params.clone();
        args.insert("action".into(), Value::String(fix.to_owned()));
        return found(t, "capacity.summary", &args);
    }
    let key = match action {
        "draft" => "summary.listing_draft",
        "paused" => "summary.listing_paused",
        _ => "summary.listing_needs_action",
    };
    found(t, key, params)
}

/// An item's summary in the Desk's words (`resolveAttentionSummary`): the message its code
/// names, with its parameters; the neutral fallback for a code the page does not know.
pub fn summary(t: DeskMsg, item: &AttentionItem) -> String {
    let (code, params) = (item.summary.code.as_str(), &item.summary.params);
    let key = match code {
        "channel-action-open" => return channel_open(t, params),
        "listing-needs-action" => return listing(t, params).unwrap_or_else(|| t.summary_fallback().to_owned()),
        "channel-ready" | "channel-unknown" | "channel-recovery" => format!("manual.{}", &code["channel-".len()..]),
        "fulfillment.command-center.needs-packing" => "summary.shipment_needs_packing".to_owned(),
        "fulfillment.command-center.needs-label" => "summary.shipment_needs_label".to_owned(),
        "fulfillment.command-center.ready-to-dispatch" => "summary.shipment_ready_to_dispatch".to_owned(),
        "fulfillment.command-center.exceptions" => "summary.shipment_exception".to_owned(),
        _ => format!("summary.{}", code.replace('-', "_")),
    };
    // These counts can run into the thousands: grouped ("2,341"), as marketplace writes them.
    let grouped = matches!(
        code,
        "import-rows-unresolved"
            | "repricing-floor-binding"
            | "repricing-paused-for-missing-input"
            | "repricing-notify-requested"
            | "repricing-budget-exhausted"
            | "repricing-frozen"
            | "channel-packages-to-ship"
            | "channel-orders-ready"
            | "channel-orders-blocked"
    );
    let args = match params.get("count").and_then(Value::as_u64) {
        Some(count) if grouped => {
            let mut args = params.clone();
            args.insert("count".into(), Value::String(t.number(count).to_string()));
            std::borrow::Cow::Owned(args)
        }
        _ => std::borrow::Cow::Borrowed(params),
    };
    found(t, &key, &args).unwrap_or_else(|| t.summary_fallback().to_owned())
}

/// The link's words, a verb for the fix it leads to (`attentionActionLabel`).
pub fn action(t: DeskMsg, item: &AttentionItem) -> &'static str {
    match item.source.as_str() {
        "fulfillment-ship-by" => t.action_ship_by_link(),
        "fulfillment-channel-orders" => t.action_channel_orders_link(),
        "settlement-blocked-payout" => t.action_payout_link(),
        "inventory-resolution" => t.action_resolution_link(),
        "channel-action" if item.summary.code != "channel-action-open" || item.summary.params.contains_key("manualReason") => {
            t.manual_action()
        }
        "channel-action" => t.action_channel_attention(),
        "offer-response" => t.action_offer_link(),
        "pricing-repricing" => t.action_repricing_link(),
        "dispute-response" => t.action_dispute_link(),
        _ => t.action_listing_link(),
    }
}

/// A source's name for the seller (`attentionSourceLabel`).
pub fn source(t: DeskMsg, id: &str) -> &str {
    match id {
        "fulfillment-ship-by" => t.source_fulfillment_ship_by(),
        "fulfillment-channel-orders" => t.source_fulfillment_channel_orders(),
        "settlement-blocked-payout" => t.source_settlement_blocked_payout(),
        "inventory-resolution" => t.source_inventory_resolution(),
        "channel-action" => t.source_channel_action(),
        "offer-response" => t.source_offer_response(),
        "listing-action" => t.source_listing_action(),
        "pricing-repricing" => t.source_pricing_repricing(),
        "dispute-response" => t.source_dispute_response(),
        other => other,
    }
}

/// Where an item's link goes. An account page is this app's own. The queue sends an import to a
/// drawer on the Desk, which this app has as the import's page.
pub fn link(href: &str) -> String {
    let import = href.strip_prefix("/account/desk?drawer=resolution-drawer&entity=");
    if let Some(batch) = import.filter(|batch| !batch.is_empty() && !batch.contains(['&', '/', '?', '#'])) {
        return format!("/account/inventory/imports/{batch}");
    }
    if href.starts_with("/account/") {
        return href.to_owned();
    }
    super::on_marketplace(href)
}

/// The queue's rows from `first`, numbered as they are in the whole queue.
#[component(css = DeskPage)]
fn Rows<'a>(t: DeskMsg, items: &'a [AttentionItem], first: usize) -> impl Render {
    html! {
        <ol class={Queue} start={first + 1} data-seller-desk-queue="true">
            for (at, item) in items.iter().enumerate() {
                <li class={Item} data-seller-desk-item={&item.id} data-seller-desk-severity={&item.severity}>
                    <p class={Severity}>
                        <span class={Badge { tone: tone(&item.severity), emphasis: BadgeEmphasis::Soft }}>
                            {severity(t, &item.severity)}
                        </span>
                    </p>
                    <p id={DeskSummaryId(first + at)} class={Summary}>{summary(t, item)}</p>
                    <a
                        class={(Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }, Action)}
                        href={link(&item.deep_link.href)}
                        aria-describedby={DeskSummaryId(first + at)}
                    >
                        {action(t, item)}
                    </a>
                </li>
            }
        </ol>
    }
}

/// What the page could not check: the whole queue, or the areas it names (the API's reasons are
/// internal). Something may need the seller there, so it never reads as an empty queue.
#[component(css = DeskPage)]
fn Unchecked<'a>(t: DeskMsg, missing: &'a [&'a AttentionSource], all: bool) -> impl Render {
    let (title, description) =
        if all { (t.failed_title(), t.failed_description()) } else { (t.degraded_title(), t.degraded_description()) };
    html! {
        <div data-seller-desk-degraded="true">
            <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                <strong>{title}</strong>
                <p>{description}</p>
                if !all {
                    <ul>
                        for health in missing {
                            <li>{source(t, &health.id)}</li>
                        }
                    </ul>
                }
                <a
                    class={(Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }, Retry)}
                    href={url::Desk}
                    data-reload
                >
                    {t.degraded_retry()}
                </a>
            </Alert>
        </div>
    }
}

/// The next payout's value and its note.
fn payout(clock: Clock, t: DeskMsg, m: MoneyMsg, next: &PayoutFigure) -> (MoneyDisplay, String) {
    match next {
        PayoutFigure::Unavailable => (MoneyDisplay::Fallback(t.kpis_unavailable().to_owned()), String::new()),
        PayoutFigure::NoneScheduled => (MoneyDisplay::Fallback(m.page_none_scheduled().to_owned()), String::new()),
        PayoutFigure::Next(next) => (
            MoneyDisplay::Formatted(money(m, &next.amount, &next.currency_code)),
            m.page_estimated_by(&clock.calendar_day(&next.estimated_arrival_at)).to_string(),
        ),
    }
}

/// What the last 30 days of sales earned, and what that figure leaves out.
fn earned(t: DeskMsg, p: Pilot, earnings: &EarningsFigure) -> (MoneyDisplay, String) {
    let EarningsFigure::Known(recent) = earnings else {
        return (MoneyDisplay::Fallback(t.kpis_unavailable().to_owned()), String::new());
    };
    let counted = recent.complete_count > 0;
    let left_out = recent.order_count.saturating_sub(recent.complete_count);
    let value = if counted {
        MoneyDisplay::Fallback(result(p, &recent.earned))
    } else {
        MoneyDisplay::Fallback(p.earnings_unknown().to_owned())
    };
    let note = [
        recent.limited.then(|| p.earnings_limited(recent.order_count).to_string()),
        counted.then(|| p.earnings_recent_from(recent.complete_count).to_string()),
        (left_out > 0).then(|| p.earnings_recent_left_out(left_out).to_string()),
        (counted && recent.estimated).then(|| p.earnings_recent_estimate().to_owned()),
    ];
    (value, note.into_iter().flatten().collect::<Vec<_>>().join(" "))
}

/// The seller's figures; the money only for a seller who may see payouts.
#[component(css = DeskPage)]
fn Glance<'a>(t: DeskMsg, m: MoneyMsg, p: Pilot, clock: Clock, kpis: &'a Kpis) -> impl Render {
    let unknown = move || MoneyDisplay::Fallback(t.kpis_unavailable().to_owned());
    let count = move |value: Option<u64>| value.map_or_else(unknown, |n| t.number(n).to_string().into());
    let balance = move |held: &DeskMoney| {
        held.wallet.as_ref().map_or_else(unknown, |w| money(m, &w.available_balance_amount, &w.currency_code).into())
    };
    html! {
        <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="desk-kpis-title">
            <h2 id="desk-kpis-title" class={PartTitle {}}>{t.kpis_title()}</h2>
            <dl class={Stats { surface: StatsSurface::Plain }}>
                <Stat
                    label={t.kpis_open_orders_to_ship()}
                    value={html! { <StatValue value={&count(kpis.open_orders_to_ship)} /> }}
                    note=""
                    tone={StatTone::Neutral}
                />
                <Stat
                    label={t.kpis_active_listings()}
                    value={html! { <StatValue value={&count(kpis.active_listings)} /> }}
                    note=""
                    tone={StatTone::Neutral}
                />
                if let Some(held) = &kpis.money {
                    let (value, note) = payout(clock, t, m, &held.next_payout);
                    // The figure and the page it comes from, by the names the Money page gives them.
                    <Stat
                        label={p.money_balance()}
                        value={html! { <StatValue value={&balance(held)} /> }}
                        note=""
                        tone={StatTone::Neutral}
                    />
                    <Stat
                        label={t.kpis_next_payout()}
                        value={html! { <StatValue value={&value} /> }}
                        note={note}
                        tone={StatTone::Neutral}
                    />
                }
                if let Some(earnings) = &kpis.earnings {
                    let (value, note) = earned(t, p, earnings);
                    <Stat
                        label={p.earnings_recent_label()}
                        value={html! { <StatValue value={&value} /> }}
                        note={note}
                        tone={StatTone::Neutral}
                    />
                }
            </dl>
        </section>
    }
}

/// The page.
#[component(css)]
pub fn DeskPage<'a>(t: DeskMsg, m: MoneyMsg, p: Pilot, clock: Clock, screen: &'a DeskScreen) -> impl Render {
    let queue = &screen.queue;
    let missing: Vec<_> = queue.sources.iter().filter(|s| s.status == "unavailable").collect();
    let failed = queue.items.is_empty() && !missing.is_empty() && missing.len() == queue.sources.len();
    let (first, rest) = queue.items.split_at(queue.items.len().min(SHOWN));
    let rows = u64::try_from(rest.len()).unwrap_or(u64::MAX);
    html! {
        <header class={(HeadStack {}, Header)}>
            <h1 class={PageTitle {}}>{t.title()}</h1>
            <p class={Muted}>{t.description()}</p>
        </header>
        <div class={Desk}>
            <section
                class={(Needs, Surface { elevation: Elevation::Process })}
                data-surface-role="seller-queue"
                aria-labelledby="desk-queue-title"
            >
                <div class={Heading}>
                    <h2 id="desk-queue-title" class={PartTitle {}}>{t.queue_title()}</h2>
                    if queue.rollup.total > 0 {
                        <span class={Badge { tone: tone(highest(queue)), emphasis: BadgeEmphasis::Soft }}>
                            {t.queue_count(queue.rollup.total)}
                        </span>
                    }
                </div>
                if !missing.is_empty() {
                    <Unchecked t={t} missing={&missing} all={failed} />
                }
                if !first.is_empty() {
                    <Rows t={t} items={first} first={0} />
                    if !rest.is_empty() {
                        <FoldLine title={&t.queue_more(t.number(rows)).to_string()} open={false}>
                            <Rows t={t} items={rest} first={SHOWN} />
                        </FoldLine>
                    }
                } else if !failed {
                    <EmptyState title={if missing.is_empty() { t.empty_title() } else { t.partial_title() }}>
                        if missing.is_empty() {
                            <p>{t.empty_description()}</p>
                        }
                        <p class={Row}>
                            <a class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} href={url::NewListing}>
                                {t.empty_create_listing()}
                            </a>
                            <a
                                class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                                href={url::Inventory::default()}
                            >
                                {t.empty_view_inventory()}
                            </a>
                        </p>
                    </EmptyState>
                }
            </section>
            <div class={Side}>
                <Glance t={t} m={m} p={p} clock={clock} kpis={&screen.kpis} />
                <section class={(Panel, Surface { elevation: Elevation::Outlined })} aria-labelledby="desk-surfaces-title">
                    <h2 id="desk-surfaces-title" class={PartTitle {}}>{t.surfaces_title()}</h2>
                    <nav class={Places} aria-labelledby="desk-surfaces-title">
                        <a href={url::Sales::default()}>{t.surfaces_sales()}</a>
                        if screen.may_view_earnings {
                            <a href={url::SaleEarnings::default()}>{p.earnings_title()}</a>
                        }
                        <a href={url::SaleShipments::default()}>{t.surfaces_shipments()}</a>
                        <a href={url::SellerListings::default()}>{t.surfaces_listings()}</a>
                        if screen.may_view_channels {
                            <a href={url::ListingsToFix::default()}>{p.listings_to_fix_title()}</a>
                        }
                        <a href={url::Inventory::default()}>{t.surfaces_inventory()}</a>
                        <a href={url::OfferMatches::default()}>{t.surfaces_offers()}</a>
                        <a href={url::Money::default()}>{m.page_title()}</a>
                        <a href={url::Turnaround}>{t.surfaces_turnaround()}</a>
                    </nav>
                </section>
            </div>
        </div>
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_queue_links_this_apps_pages_as_they_are_and_an_import_to_its_page() {
        for own in [
            "/account/listings/lst_1",
            "/account/sales/shipments/shp%201",
            "/account/sales/shipments",
            "/account/channels/conn_1",
            "/account/payouts/pay_1",
            "/account/repricing",
        ] {
            assert_eq!(link(own), own);
        }
        assert_eq!(
            link("/account/desk?drawer=resolution-drawer&entity=imp%201"),
            "/account/inventory/imports/imp%201",
            "the queue names a drawer the Desk does not have"
        );
        assert_eq!(link("/account/desk?drawer=resolution-drawer&entity="), "/account/desk?drawer=resolution-drawer&entity=");
        assert!(link("/help/seller-guide").starts_with("http"), "marketplace's");
    }
}

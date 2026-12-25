//! The seller's list of listings (marketplace's `MarketplaceListingListPage` and
//! `TimeAwayCapacityCard`): the header with Create listing and Import inventory, what a write was
//! refused for, the time away and order capacity card, the listings' counts, the seller's
//! reliability, the filters as a GET form with the applied ones as chips, the listings (each with
//! a box for Pause selected and Withdraw selected), a page at a time as links, and the fee lock
//! report in a disclosure. Above them, what came of the change the address names
//! (ListingRecoveryNotice); while that change is recorded or not confirmed, the writes are off.
//!
//! Every action is a form and works without JavaScript; a day form is drawn where the seller is
//! (`seller_listings::seller_zone`), names that zone, and sends it back for the server to read the
//! picked day's start in. The page's script counts the checked listings. One column on a phone; a
//! listing's facts beside it from 64rem.
use corten::{
    SubmitKey,
    i18n::{Currency, DateStyle, Day, Decimal, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::{
    glyphs,
    ink_foil::{Density, FoilPanel},
    surface::{Elevation, Surface},
    theme::gap_3,
    ui::stack::{Gap, Stack as KitStack},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        icon::Icon,
        missing_picture::MissingPicture,
        motion::{Effect, Motion},
    },
};

use super::{product_options::options, product_picture, srcset_on_marketplace};
use crate::{
    api::{FeeLockRow, ListingPage, ListingRow, SellerMetrics, StatusCounts},
    app::url,
    seller_listings::{Filters, ListingsForm, ListingsScreen, Place, REASONS, STATUSES},
    text::{ListingRecoveryMsg, Pilot, SellerListingsMsg},
    views::ListingRecoveryNotice,
};

corten::script::script!(pub mod handlers = "seller_listings_page.js");

/// Turn listings off (or update the away settings).
#[derive(Id, Clone, Copy)]
pub struct DisableFormId;
/// Schedule an away window.
#[derive(Id, Clone, Copy)]
pub struct AwayFormId;
/// The order capacity.
#[derive(Id, Clone, Copy)]
pub struct CapacityFormId;
/// The bulk form around the listings.
#[derive(Id, Clone, Copy)]
pub struct BulkFormId;
/// The parts a change to the account's listings draws again.
#[derive(Id)]
pub struct ListingHealthId;
#[derive(Id)]
pub struct ListingRowsId;
/// Keep focus on the same offer when a live refresh moves it to another row.
#[derive(Id)]
struct SellerListingRowId<'a>(&'a str);
#[derive(Id)]
pub struct FeeReportId;

/// An amount in its currency, or "Not set" (`formatMoney`).
fn money(t: SellerListingsMsg, amount: Option<&str>, currency: Option<&str>) -> String {
    match (amount.and_then(platform::money::decimal), currency.and_then(|c| Currency::parse(c.trim()))) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => t.list_not_set().to_owned(),
    }
}

/// A time the API sent, in UTC as marketplace's `formatDateTime` writes it, or "Not set".
fn when(t: SellerListingsMsg, at: Option<&str>) -> String {
    match at {
        Some(at) => parse_timestamp(at)
            .map_or_else(|| at.to_owned(), |at| t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string()),
        None => t.list_not_set().to_owned(),
    }
}

/// What a sale pays after its fee, and how much of the price the seller puts toward the buyer's
/// shipping and order protection, each on its own line.
fn fee_lines(t: SellerListingsMsg, p: Pilot, row: &ListingRow) -> Vec<String> {
    if row.marketplace_sales_fee_unit_amount.is_none() && row.seller_net_unit_amount.is_none() {
        return vec![t.list_fee_quote_unavailable().to_owned()];
    }
    let currency = row.price_currency_code.as_deref();
    let bps = row.shipping_allowance_percentage_bps.unwrap_or_default();
    let mut lines = vec![
        p.seller_listings_net_after_fee(crate::text::pilot::SellerListingsNetAfterFee {
            net: &money(t, row.seller_net_unit_amount.as_deref(), currency),
            fee: &money(t, row.marketplace_sales_fee_unit_amount.as_deref(), currency),
        })
        .to_string(),
    ];
    if bps > 0 {
        lines.push(t.list_buyer_shipping_credit_summary(&t.percent(Decimal::new(i128::from(bps), 4), 2).to_string()).to_string());
    }
    lines
}

/// Which terms priced the listing (`termsSource`).
fn terms_source(t: SellerListingsMsg, p: Pilot, row: &FeeLockRow) -> String {
    match (&row.terms_agreement_id, &row.terms_schedule_id) {
        (Some(_), _) => p.seller_listing_terms_seller().to_owned(),
        (None, Some(_)) => p.seller_listing_terms_standard().to_owned(),
        (None, None) => t.list_source_unavailable().to_owned(),
    }
}

fn status(p: Pilot, status: &str) -> &str {
    match status {
        "draft" => p.seller_listing_status_draft(),
        "active" => p.seller_listing_status_active(),
        "paused" => p.seller_listing_status_paused(),
        "withdrawn" => p.seller_listing_status_withdrawn(),
        other => other,
    }
}

fn tone(status: &str) -> BadgeTone {
    match status {
        "active" => BadgeTone::Primary,
        "paused" => BadgeTone::Warning,
        "withdrawn" => BadgeTone::Destructive,
        _ => BadgeTone::Neutral,
    }
}

/// A status filter's words (`statusFilterLabel`).
fn filter_label(t: SellerListingsMsg, status: Option<&str>) -> &str {
    match status {
        Some("draft") => t.list_status_filter_draft(),
        Some("active") => t.list_status_filter_active(),
        Some("paused") => t.list_status_filter_paused(),
        Some("withdrawn") => t.list_status_filter_withdrawn(),
        _ => t.list_status_filter_all(),
    }
}

/// An away reason's words (`availabilityReasonLabel`).
fn reason_label(t: SellerListingsMsg, reason: Option<&str>) -> &str {
    match reason {
        Some("travel") => t.list_reason_travel(),
        Some("audit") => t.list_reason_audit(),
        Some("operations") => t.list_reason_operations(),
        Some("other") => t.list_reason_other(),
        _ => t.list_reason_not_set(),
    }
}

fn language(t: SellerListingsMsg, code: &str) -> &str {
    match code.trim().to_ascii_lowercase().as_str() {
        "en" => t.language_en(),
        "ja" => t.language_ja(),
        _ => code.trim(),
    }
}

/// One measure: a rate from 0 to 1 as a percentage with at most one decimal
/// (`formatBehavioralMetricRate`) over what it counts, or "Not enough orders yet" alone while
/// there is nothing to divide by.
#[component(css = SellerListingsPage)]
fn Rate<'a>(t: SellerListingsMsg, label: &'a str, value: Option<&'a str>, counted: &'a str) -> impl Render {
    html! {
        <div>
            <dt>{label}</dt>
            if let Some(value) = value.and_then(Decimal::parse) {
                <dd class={Big}>{t.percent(value, 1)}</dd>
                <dd class={Hint}>{counted}</dd>
            } else {
                <dd class={Muted}>{t.list_not_enough_orders_yet()}</dd>
            }
        </div>
    }
}

/// The value a refused form was sent with, else the page's.
fn sent(screen: &ListingsScreen, intent: &str, field: impl Fn(&ListingsForm) -> &str, otherwise: &str) -> String {
    if screen.sent.intent == intent { field(&screen.sent).to_owned() } else { otherwise.to_owned() }
}

/// The day a refused form was sent with, as typed, else the page's.
fn sent_day(screen: &ListingsScreen, intent: &str, field: impl Fn(&ListingsForm) -> &Entry<Day>, otherwise: &str) -> String {
    if screen.sent.intent != intent {
        return otherwise.to_owned();
    }
    let day = field(&screen.sent);
    day.text().map_or_else(|| day.value().map(|day| day.to_string()).unwrap_or_default(), str::to_owned)
}

/// The page.
#[component(css)]
pub fn SellerListingsPage<'a>(
    t: SellerListingsMsg,
    p: Pilot,
    r: ListingRecoveryMsg,
    screen: &'a ListingsScreen,
    returning_to_settings: bool,
) -> impl Render {
    let filters = &screen.filters;
    let available = screen.availability.available();
    let show_controls = returning_to_settings
        || !available
        || screen.availability.away_window_starts_at.is_some()
        || !screen.sent.intent.is_empty()
        || screen.open_orders.is_none()
        || matches!((screen.open_orders, screen.capacity.max_open_orders), (Some(open), Some(cap)) if open >= cap);
    let live = url::SellerListingsLive { place: filters.here().place };
    let (here, clear) = (screen.action.href(), filters.here().href());
    let names: Vec<(&str, &str)> =
        screen.page.items.iter().filter_map(|l| Some((l.listing_id.as_str(), l.item_title.as_deref()?))).collect();
    html! {
        <div class={Motion {effect: Effect::Controls}}>
            if let Some(recovery) = &screen.recovery {
                <ListingRecoveryNotice t={r} recovery={recovery} names={&names} here={&here} clear={&clear} />
            }
            if screen.unsent {
                <div class={Banner} data-tone="warning" role="status">
                    <p class={Strong}>{p.listing_page_unsent_title()}</p>
                    <p>{p.listing_page_unsent()}</p>
                </div>
            }
            <header class={Header}>
                <div class={Heading}>
                    <p class={Eyebrow}>
                        <Icon glyph={glyphs::STORE} />
                        {t.list_seller()}
                    </p>
                    <h1 class={Title}>{t.list_listings()}</h1>
                    <p class={Muted}>{t.list_create_publish_and_manage_seller_listings()}</p>
                </div>
                <p class={Actions}>
                    <a class={Button} href={url::NewListing}>{t.list_create_listing()}</a>
                    <a class={(Button, Secondary)} href={url::Imports::default()}>{t.list_advanced_import()}</a>
                </p>
            </header>
            <div class={Notes} role="status" aria-live="polite">
                if let Some(message) = screen.errors.form() {
                    <div class={Banner} data-tone="danger" tabindex="-1">
                        <p class={Strong}>{t.list_listings()}</p>
                        <p>{message}</p>
                    </div>
                }
            </div>
            <details class={Controls} open={show_controls}>
                <summary>
                    <Icon glyph={glyphs::SETTINGS} />
                    <span id="time-away-title">{t.list_time_away_and_order_capacity()}</span>
                    <span
                        class={Badge { tone: if available { BadgeTone::Success } else { BadgeTone::Warning }, emphasis: BadgeEmphasis::Soft }}
                    >
                        {if available {t.list_listings_available()} else {t.list_listings_unavailable()}}
                    </span>
                    <Icon glyph={glyphs::CHEVRON_DOWN} />
                </summary>
                <div class={(Card, Tinted)}>
                    <AvailabilityPart t={t} screen={screen} />
                    <AwayWindowPart t={t} screen={screen} />
                    <CapacityPart t={t} screen={screen} />
                </div>
            </details>
            if screen.metrics.is_none() {
                <div class={Banner} data-tone="warning">
                    <p class={Strong}>{t.list_seller_reliability()}</p>
                    <p>{t.list_seller_reliability_unavailable()}</p>
                </div>
            }
            <Health t={t} counts={&screen.page.status_counts} filters={filters} />
            <section
                class={(Section, Surface { elevation: Elevation::Flush })}
                data-surface-role="seller-listings"
                aria-labelledby="current-title"
            >
                <h2 id="current-title" class={PartTitle}>{t.list_current_listings()}</h2>
                <FilterForm t={t} filters={filters} />
                <BulkForm t={t} p={p} screen={screen} />
            </section>
            if let Some(metrics) = &screen.metrics {
                <Reliability t={t} metrics={metrics} />
            }
            <section
                class={(Section, Surface { elevation: Elevation::Flush })}
                data-surface-role="seller-fee-report"
                aria-label={t.list_fee_lock_report()}
            >
                <FeeReport t={t} p={p} fees={&screen.fees} />
            </section>
            // The counts, the rows and the report again on each change to the account's listings
            // (`seller_listings::live`).
            <corten-live src={&live.href()}></corten-live>
        </div>
    }
}

/// The parts of the page `<corten-live>` draws again on a change to the account's listings.
pub fn seller_listings_live_parts<'a>(
    t: SellerListingsMsg,
    p: Pilot,
    page: &'a ListingPage,
    fees: &'a [FeeLockRow],
    filters: &'a Filters,
) -> impl Render + 'a {
    html! {
        <Health t={t} counts={&page.status_counts} filters={filters} />
        <Rows t={t} p={p} page={page} filters={filters} />
        <FeeReport t={t} p={p} fees={fees} />
    }
}

/// Whether listings are on, and the form that turns them off (or updates the away settings) or
/// on (`AvailabilitySection`).
#[component(css = SellerListingsPage)]
fn AvailabilityPart<'a>(t: SellerListingsMsg, screen: &'a ListingsScreen) -> impl Render {
    let a = &screen.availability;
    let available = a.available();
    let f = ListingsForm::FIELDS;
    let e = screen.errors.within(DisableFormId);
    let intent = "disable-listing-availability";
    let reason = sent(screen, intent, |s| &s.reason_category, a.disabled_reason_category.as_deref().unwrap_or_default());
    let on = sent_day(screen, intent, |s| &s.available_again_on, a.available_again_on.as_deref().unwrap_or_default());
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            <p class={Badges}>
                <span
                    class={Badge { tone: if available { BadgeTone::Success } else { BadgeTone::Warning }, emphasis: BadgeEmphasis::Soft }}
                >
                    if available {
                        {t.list_listings_available()}
                    } else {
                        {t.list_listings_unavailable()}
                    }
                </span>
                <span class={Strong}>{t.list_account_wide_listing_control()}</span>
            </p>
            <p class={Muted}>
                if available {
                    {t.list_availability_available_description()}
                } else {
                    {t.list_availability_unavailable_description(crate::text::seller_listings_msg::ListAvailabilityUnavailableDescription { reason: reason_label(t, a.disabled_reason_category.as_deref()), date: a.available_again_on.as_deref().unwrap_or(t.list_no_return_date()) })}
                }
            </p>
            if !available && a.available_again_at.is_some() {
                <div class={Banner}>
                    <p class={Strong}>{t.list_scheduled_restore_title()}</p>
                    <p>{t.list_scheduled_restore_notice(&when(t, a.available_again_at.as_deref()))}</p>
                </div>
            }
            <div class={Grid}>
                if available {
                    <div class={Banner}>
                        <p class={Strong}>{t.list_impact_preview_title()}</p>
                        <p>{t.list_impact_preview_description(screen.page.status_counts.active)}</p>
                    </div>
                } else {
                    <form method="post" action={screen.action.clone()}>
                        {SubmitKey::field(f.attempt)}
                        <button
                            class={Button}
                            type="submit"
                            name={f.intent}
                            value="enable-listing-availability"
                            disabled={screen.blocked()}
                        >
                            {t.list_turn_on_listings()}
                        </button>
                    </form>
                }
                <form
                    id={DisableFormId}
                    class={Form}
                    method="post"
                    action={screen.action.clone()}
                >
                    {SubmitKey::field(f.attempt)}
                    {screen.zone.field(f.zone)}
                    <div class={Grid}>
                        <label class={Field}>
                            <span class={Label}>{t.list_reason()}</span>
                            <ReasonSelect t={t} name={f.reason_category} chosen={&reason} />
                        </label>
                        <div class={Field}>
                            <label class={Label} for="available-again-on">{t.list_available_again_on()}</label>
                            <input
                                id="available-again-on"
                                type="date"
                                name={f.available_again_on}
                                value={&on}
                                {..e.aria(f.available_again_on)}
                            >
                            <small class={Muted}>{screen.zone.name()}</small>
                            {e.message(f.available_again_on)}
                        </div>
                    </div>
                    {e.message(f.reason_category)}
                    <p class={Row}>
                        <button
                            class={(Button, Secondary)}
                            type="submit"
                            name={f.intent}
                            value={intent}
                            disabled={screen.blocked()}
                        >
                            if available {
                                {t.list_turn_off_listings()}
                            } else {
                                {t.list_update_away_settings()}
                            }
                        </button>
                    </p>
                </form>
            </div>
        </div>
    }
}

/// A reason select (`reasonItems`).
#[component(css = SellerListingsPage)]
fn ReasonSelect<'a>(t: SellerListingsMsg, name: FieldName<String>, chosen: &'a str) -> impl Render {
    html! {
        <select name={name}>
            <option value="" selected={chosen.is_empty()}>{t.list_reason_not_set()}</option>
            for reason in REASONS {
                <option value={reason} selected={chosen == reason}>{reason_label(t, Some(reason))}</option>
            }
        </select>
    }
}

/// The scheduled away window and Cancel, or the form that schedules one (`AwayWindowSection`).
#[component(css = SellerListingsPage)]
fn AwayWindowPart<'a>(t: SellerListingsMsg, screen: &'a ListingsScreen) -> impl Render {
    let a = &screen.availability;
    let f = ListingsForm::FIELDS;
    let e = screen.errors.within(AwayFormId);
    let intent = "schedule-away-window";
    let reason = sent(screen, intent, |s| &s.away_window_reason_category, "");
    let starts = sent_day(screen, intent, |s| &s.away_window_starts_on, "");
    let ends = sent_day(screen, intent, |s| &s.away_window_ends_on, "");
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            <h3 class={Strong}>{t.list_away_window()}</h3>
            if let Some(starts_at) = &a.away_window_starts_at {
                <p class={Muted}>
                    {t.list_away_window_scheduled_description(crate::text::seller_listings_msg::ListAwayWindowScheduledDescription { reason: reason_label(t, a.away_window_reason_category.as_deref()), start_date: &when(t, Some(starts_at)), end_date: &a.away_window_ends_at.as_deref().map_or_else(|| t.list_no_return_date().to_owned(), |at| when(t, Some(at))) })}
                </p>
                <div class={Banner}>
                    <p class={Strong}>{t.list_scheduled_restore_title()}</p>
                    <p>
                        if let Some(ends_at) = &a.away_window_ends_at {
                            {t.list_scheduled_restore_notice_window(crate::text::seller_listings_msg::ListScheduledRestoreNoticeWindow { start_date: &when(t, Some(starts_at)), end_date: &when(t, Some(ends_at)) })}
                        } else {
                            {t.list_scheduled_restore_notice_window_indefinite(&when(t, Some(starts_at)))}
                        }
                    </p>
                </div>
                <form method="post" action={screen.action.clone()}>
                    {SubmitKey::field(f.attempt)}
                    <button
                        class={(Button, Secondary)}
                        type="submit"
                        name={f.intent}
                        value="cancel-away-window"
                        disabled={screen.blocked()}
                    >
                        {t.list_cancel_away_window()}
                    </button>
                </form>
            } else if a.available() {
                <form
                    id={AwayFormId}
                    class={Form}
                    method="post"
                    action={screen.action.clone()}
                >
                    {SubmitKey::field(f.attempt)}
                    {screen.zone.field(f.zone)}
                    <p class={Muted}>{t.list_away_window_description()}</p>
                    <div class={Grid3}>
                        <div class={Field}>
                            <label class={Label} for="away-reason">{t.list_reason()}</label>
                            <select
                                id="away-reason"
                                name={f.away_window_reason_category}
                                required
                                {..e.aria(f.away_window_reason_category)}
                            >
                                <option value="" selected={reason.is_empty()}>{t.list_reason_not_set()}</option>
                                for value in REASONS {
                                    <option value={value} selected={reason == *value}>{reason_label(t, Some(value))}</option>
                                }
                            </select>
                            {e.message(f.away_window_reason_category)}
                        </div>
                        <div class={Field}>
                            <label class={Label} for="away-starts">{t.list_away_window_starts_on()}</label>
                            <input
                                id="away-starts"
                                type="date"
                                name={f.away_window_starts_on}
                                value={&starts}
                                required
                                {..e.aria(f.away_window_starts_on)}
                            >
                            <small class={Muted}>{screen.zone.name()}</small>
                            {e.message(f.away_window_starts_on)}
                        </div>
                        <div class={Field}>
                            <label class={Label} for="away-ends">{t.list_away_window_ends_on()}</label>
                            <input
                                id="away-ends"
                                type="date"
                                name={f.away_window_ends_on}
                                value={&ends}
                                {..e.aria(f.away_window_ends_on)}
                            >
                            <small class={Muted}>{screen.zone.name()}</small>
                            {e.message(f.away_window_ends_on)}
                        </div>
                    </div>
                    <p class={Row}>
                        <button
                            class={(Button, Secondary)}
                            type="submit"
                            name={f.intent}
                            value={intent}
                            disabled={screen.blocked()}
                        >
                            {t.list_schedule_away_window()}
                        </button>
                    </p>
                </form>
            } else {
                <p class={Muted}>{t.list_away_window_unavailable_while_away()}</p>
            }
        </div>
    }
}

/// The order capacity, Ordering's count against it, and its form (`OrderCapacitySection`).
#[component(css = SellerListingsPage)]
fn CapacityPart<'a>(t: SellerListingsMsg, screen: &'a ListingsScreen) -> impl Render {
    let cap = screen.capacity.max_open_orders;
    let f = ListingsForm::FIELDS;
    let e = screen.errors.within(CapacityFormId);
    let current = cap.map(|c| c.to_string()).unwrap_or_default();
    let value = sent(screen, "set-order-capacity", |s| &s.max_open_orders, &current);
    let open = match (screen.open_orders, cap) {
        (None, _) => t.list_order_capacity_open_orders_unavailable().to_owned(),
        (Some(count), Some(cap)) => t
            .list_order_capacity_open_orders_now(crate::text::seller_listings_msg::ListOrderCapacityOpenOrdersNow { count, cap })
            .to_string(),
        (Some(count), None) => t.list_order_capacity_open_orders_now_unlimited(count).to_string(),
    };
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            <h3 class={Strong}>{t.list_order_capacity()}</h3>
            <p class={Muted}>{t.list_order_capacity_description()}</p>
            <div class={Tight}>
                <p>
                    if let Some(cap) = cap {
                        {t.list_order_capacity_current(cap)}
                    } else {
                        {t.list_order_capacity_unlimited()}
                    }
                </p>
                <p class={Hint}>{&open}</p>
                <p class={Hint}>{t.list_order_capacity_sourced_from_ordering()}</p>
            </div>
            <form id={CapacityFormId} class={Form} method="post" action={screen.action.clone()}>
                {SubmitKey::field(f.attempt)}
                <div class={Grid}>
                    <div class={Field}>
                        <label class={Label} for="max-open-orders">{t.list_order_capacity_max_open_orders()}</label>
                        <input
                            id="max-open-orders"
                            type="number"
                            inputmode="numeric"
                            min="1"
                            step="1"
                            name={f.max_open_orders}
                            value={&value}
                            {..e.aria(f.max_open_orders)}
                        >
                        {e.message(f.max_open_orders)}
                    </div>
                </div>
                <p class={Row}>
                    <button
                        class={(Button, Secondary)}
                        type="submit"
                        name={f.intent}
                        value="set-order-capacity"
                        disabled={screen.blocked()}
                    >
                        {t.list_order_capacity_set()}
                    </button>
                    if cap.is_some() {
                        <button
                            class={(Button, Secondary)}
                            type="submit"
                            name={f.intent}
                            value="clear-order-capacity"
                            formnovalidate
                            disabled={screen.blocked()}
                        >
                            {t.list_order_capacity_clear()}
                        </button>
                    }
                </p>
            </form>
        </div>
    }
}

/// The listings' counts by status (`Listing health`).
#[component(css = SellerListingsPage)]
fn Health<'a>(t: SellerListingsMsg, counts: &'a StatusCounts, filters: &'a Filters) -> impl Patch {
    html! {
        <section id={ListingHealthId} class={(Panel, FoilPanel { density: Density::Work })} aria-labelledby="health-title">
            <div class={Tight}>
                <h2 id="health-title" class={PartTitle}>{t.list_listing_health()}</h2>
                <p class={Muted}>{t.list_track_active_supply_drafts_and_sellable()}</p>
            </div>
            <dl class={(Metrics, StatusRail)}>
                for (status, label, count, hint) in [
                    ("active", t.list_active_listings(), counts.active, t.list_visible_to_buyers()),
                    ("draft", t.list_draft_listings(), counts.draft, t.list_not_visible_yet()),
                    ("paused", t.list_paused_listings(), counts.paused, t.list_paused_listings_detail()),
                    ("withdrawn", t.list_withdrawn_listings(), counts.withdrawn, t.list_withdrawn_listings_detail()),
                ] {
                    <div>
                        <dt>
                            <a
                                href={Filters {status: Some(status), ..filters.clone()}.at(0)}
                                aria-current={(filters.status == Some(status)).then_some("page")}
                                aria-describedby={format!("listing-status-{status}")}
                            >
                                {label}
                                <Icon glyph={glyphs::CHEVRON_RIGHT} />
                            </a>
                        </dt>
                        <dd class={Big}>{t.number(count)}</dd>
                        <dd class={Hint} id={format!("listing-status-{status}")}>{hint}</dd>
                    </div>
                }
            </dl>
        </section>
    }
}

/// The seller's own reliability (`SellerReliabilityPanel`).
#[component(css = SellerListingsPage)]
fn Reliability<'a>(t: SellerListingsMsg, metrics: &'a SellerMetrics) -> impl Render {
    html! {
        <section class={(Panel, FoilPanel { density: Density::Work })} aria-labelledby="reliability-title">
            <div class={Tight}>
                <h2 id="reliability-title" class={PartTitle}>{t.list_seller_reliability()}</h2>
                <p class={Muted}>{t.list_seller_reliability_description(metrics.window_days)}</p>
            </div>
            <dl class={Metrics}>
                <Rate
                    t={t}
                    label={t.list_on_time_shipment_rate()}
                    value={metrics.on_time_shipment_rate.as_deref()}
                    counted={&t.list_on_time_shipment_rate_detail(metrics.shipments_dispatched_count).to_string()}
                />
                <Rate
                    t={t}
                    label={t.list_cancellation_rate()}
                    value={metrics.cancellation_rate.as_deref()}
                    counted={&t.list_cancellation_rate_detail(metrics.orders_created_count).to_string()}
                />
                <Rate
                    t={t}
                    label={t.list_dispute_rate()}
                    value={metrics.dispute_rate.as_deref()}
                    counted={&t.list_dispute_rate_detail(metrics.orders_created_count).to_string()}
                />
            </dl>
        </section>
    }
}

/// The filters (a GET form) and the applied ones as chips, each a link without it.
#[component(css = SellerListingsPage)]
fn FilterForm<'a>(t: SellerListingsMsg, filters: &'a Filters) -> impl Render {
    let f = Place::FIELDS;
    let all = url::SellerListings { place: Place::default() };
    let applied = filters.status.is_some() || !filters.search.is_empty();
    html! {
        <form
            class={(Form, SearchForm)}
            method="get"
            action={all.clone()}
            role="search"
            aria-label={t.list_filters()}
            data-listings-search
        >
            <div class={Grid}>
                <label class={Field}>
                    <span class={Label}>{t.list_search_by_title()}</span>
                    <input
                        type="search"
                        name={f.search}
                        value={&filters.search}
                        placeholder={t.list_search_by_title_placeholder()}
                    >
                </label>
                <label class={Field}>
                    <span class={Label}>{t.list_status()}</span>
                    <select name={f.status}>
                        <option value="all" selected={filters.status.is_none()}>{t.list_status_filter_all()}</option>
                        for status in STATUSES {
                            <option value={status} selected={filters.status == Some(status)}>
                                {filter_label(t, Some(status))}
                            </option>
                        }
                    </select>
                </label>
            </div>
            <p class={Row}>
                <button class={Button} type="submit">{t.list_apply_filters()}</button>
                <a class={(Button, Secondary)} href={all}>{t.list_clear_filters()}</a>
            </p>
        </form>
        if applied {
            <p class={Chips}>
                if !filters.search.is_empty() {
                    <a class={Chip} href={filters.without_search()}>{t.list_search_filter_chip(&filters.search)}</a>
                }
                if filters.status.is_some() {
                    <a class={Chip} href={filters.without_status()}>
                        {t.list_status_filter_chip(filter_label(t, filters.status))}
                    </a>
                }
            </p>
        }
    }
}

/// The listings in the bulk form, and its bar: how many are checked (with the script), Pause
/// selected, Withdraw selected and Clear selection (the form's reset).
#[component(css = SellerListingsPage)]
fn BulkForm<'a>(t: SellerListingsMsg, p: Pilot, screen: &'a ListingsScreen) -> impl Render {
    let f = ListingsForm::FIELDS;
    let (form, count) = refs();
    html! {
        <form
            ref={form}
            id={BulkFormId}
            class={Bulk}
            method="post"
            action={screen.action.clone()}
            on:change={handlers::picked(form, count, t.js().list_bulk_selected())}
            on:reset={handlers::cleared(form, count, t.js().list_bulk_selected())}
            on:connect={handlers::picked(form, count, t.js().list_bulk_selected())}
        >
            {SubmitKey::field(f.attempt)}
            <Rows t={t} p={p} page={&screen.page} filters={&screen.filters} />
            <div class={Bar}>
                <output ref={count} class={Strong}></output>
                <p class={Row}>
                    <button class={Button} type="submit" name={f.intent} value="bulk-pause-listings" disabled={screen.blocked()}>
                        {t.list_pause_selected()}
                    </button>
                    <button
                        class={(Button, Secondary)}
                        type="submit"
                        name={f.intent}
                        value="bulk-withdraw-listings"
                        disabled={screen.blocked()}
                    >
                        {t.list_withdraw_selected()}
                    </button>
                    <button class={(Button, Secondary)} type="reset">{t.list_clear_selection()}</button>
                </p>
            </div>
        </form>
    }
}

/// The page of listings, or that there are none, and the links to the others.
#[component(css = SellerListingsPage)]
fn Rows<'a>(t: SellerListingsMsg, p: Pilot, page: &'a ListingPage, filters: &'a Filters) -> impl Patch {
    let f = ListingsForm::FIELDS;
    let limit = filters.limit.max(1);
    let pages = page.total.div_ceil(limit).max(1);
    let current = (filters.offset / limit).saturating_add(1);
    let paged = !page.items.is_empty() && (page.total > limit || filters.offset > 0);
    let next = filters.offset.saturating_add(limit);
    html! {
        <div
            id={ListingRowsId}
            class={(KitStack { gap: Gap::App }, gap_3(), Stack)}
            data-empty={page.items.is_empty().then_some("")}
        >
            if page.items.is_empty() {
                <div class={Card}>
                    if filters.offset > 0 && page.total > 0 {
                        <p class={Strong}>{t.list_empty_page()}</p>
                        <a class={(Button, Secondary)} href={filters.at(0)}>{t.list_first_page()}</a>
                    } else if filters.status.is_some() || !filters.search.is_empty() {
                        <p class={Strong}>{t.list_no_filter_matches()}</p>
                        <p class={Muted}>{t.list_filter_help()}</p>
                    } else {
                        <p class={Strong}>{t.list_no_listings_yet()}</p>
                        <p class={Muted}>{t.list_create_a_listing_from_available_inventory()}</p>
                    }
                </div>
            } else {
                <ul class={Listings}>
                    for row in &page.items {
                        <li id={SellerListingRowId(&row.listing_id)} class={Listing}>
                            <label class={Pick}>
                                <input
                                    type="checkbox"
                                    name={f.listing_ids}
                                    value={&row.listing_id}
                                    aria-label={p.seller_listings_select(row.item_title.as_deref().unwrap_or(&row.catalog_catalog_item_id)).to_string()}
                                >
                            </label>
                            <ListingFacts t={t} p={p} row={row} />
                        </li>
                    }
                </ul>
            }
            if paged {
                <nav class={Pages} aria-label={p.seller_listings_pages()}>
                    if filters.offset > 0 {
                        <a class={(Button, Secondary)} href={filters.at(filters.offset.saturating_sub(limit))} rel="prev">
                            {p.seller_listings_previous()}
                        </a>
                    }
                    <span>{p.seller_listings_page_of(crate::text::pilot::SellerListingsPageOf { page: current, pages })}</span>
                    if next < page.total {
                        <a class={(Button, Secondary)} href={filters.at(next)} rel="next">{p.seller_listings_next()}</a>
                    }
                </nav>
            }
        </div>
    }
}

/// The seller's first photo of the listing, else the catalog's picture, which says it is not one, else
/// a space for one.
#[component(css = SellerListingsPage)]
fn ListingPicture<'a>(p: Pilot, row: &'a ListingRow, title: &'a str) -> impl Render {
    let photos = row.active_photos();
    let photo = photos.iter().find_map(|photo| Some((*photo, photo.asset_set.as_ref()?.public_thumbnail()?)));
    let catalog = row.catalog_picture.as_ref().filter(|_| photo.is_none());
    let catalog = catalog.and_then(|picture| Some((picture, product_picture(Some(&picture.url))?)));
    html! {
        <div class={Media}>
            <div class={Thumb}>
                if let Some((photo, src)) = photo {
                    <img
                        src={src}
                        alt={photo.alt_text.clone().filter(|text| !text.trim().is_empty()).unwrap_or_else(|| p.seller_listings_photo_alt(title).to_string())}
                        loading="lazy"
                        decoding="async"
                    >
                } else if let Some((picture, src)) = &catalog {
                    <img
                        src={src}
                        srcset={picture.srcset.as_deref().map(srcset_on_marketplace)}
                        sizes="4rem"
                        width={picture.width}
                        height={picture.height}
                        alt={p.seller_listings_catalog_picture_alt(title)}
                        loading="lazy"
                        decoding="async"
                    >
                } else {
                    <MissingPicture caption={None} />
                }
            </div>
            if catalog.is_some() {
                // The picture's own text says this and more.
                <span class={Caption} aria-hidden="true">{p.seller_listings_catalog_picture()}</span>
            }
        </div>
    }
}

/// A listing's picture, title, badges and facts, and Open.
#[component(css = SellerListingsPage)]
fn ListingFacts<'a>(t: SellerListingsMsg, p: Pilot, row: &'a ListingRow) -> impl Render {
    let title = row.item_title.as_deref().unwrap_or(&row.catalog_catalog_item_id);
    let open = url::SellerListing { id: &row.listing_id, place: crate::seller_listing::Place::default() };
    let photos = row.active_photos().len();
    html! {
        <div class={Pictured}>
            <ListingPicture p={p} row={row} title={title} />
            <div class={Main}>
                <p class={Strong}>{title}</p>
                <p class={Badges}>
                    <span class={Badge { tone: tone(&row.status), emphasis: BadgeEmphasis::Soft }}>
                        {status(p, &row.status)}
                    </span>
                    if let Some(code) = &row.item_language_code {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                            {language(t, code)}
                        </span>
                    }
                    if row.product_measure_snapshot.is_none() {
                        <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>
                            {t.list_shipping_measure_missing()}
                        </span>
                    }
                </p>
                if let Some(subtitle) = &row.item_subtitle {
                    <p class={Hint}>{subtitle}</p>
                }
                if row.product_summary.is_some() {
                    <p class={Tags}>
                        for option in options(row.product_summary.as_deref()) {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {option}
                            </span>
                        }
                    </p>
                }
                if photos == 1 {
                    <p class={Hint}>{p.seller_listings_one_photo()}</p>
                } else if photos > 1 {
                    <p class={Hint}>{t.list_photo_count(photos)}</p>
                }
            </div>
        </div>
        <dl class={Lines}>
            <div>
                <dt>{t.list_price_2()}</dt>
                <dd>
                    <span class={Strong}>
                        if row.price_currency_code.is_some() {
                            {money(t, Some(&row.price_amount), row.price_currency_code.as_deref())}
                        } else {
                            {t.list_price_incomplete()}
                        }
                    </span>
                    for line in fee_lines(t, p, row) {
                        <span class={Hint}>{&line}</span>
                    }
                </dd>
            </div>
            <div>
                <dt>{t.list_cap()}</dt>
                <dd>
                    if row.offers_all_stock() {
                        {p.seller_listings_all_in_stock()}
                        if let Some(available) = row.visible_quantity.filter(|_| row.status == "active") {
                            <span class={Hint}>{p.seller_listings_available(available)}</span>
                        }
                    } else {
                        {p.seller_listings_up_to(row.quantity_cap)}
                        if let Some(left) = row.left_in_stock() {
                            <span class={Hint}>{p.seller_listings_left_in_stock(left)}</span>
                        }
                    }
                </dd>
            </div>
            <div>
                <dt>{t.list_inventory()}</dt>
                <dd>{row.storage_location_name.as_deref().unwrap_or(t.list_location_unavailable())}</dd>
            </div>
        </dl>
        <a class={(Button, Secondary, Open)} href={open}>{t.list_open()}</a>
    }
}

/// The fee lock report, folded (`ProgressiveDisclosure`).
#[component(css = SellerListingsPage)]
fn FeeReport<'a>(t: SellerListingsMsg, p: Pilot, fees: &'a [FeeLockRow]) -> impl Patch {
    html! {
        <details id={FeeReportId} class={Disclosure} data-tone={if fees.is_empty() { "neutral" } else { "info" }}>
            <summary>
                <h2 class={PartTitle}>{t.list_fee_lock_report()}</h2>
                <span class={Hint}>
                    if fees.len() == 1 {
                        {p.seller_listings_one_fee_lock()}
                    } else {
                        {t.list_fee_lock_records_summary(fees.len())}
                    }
                </span>
            </summary>
            if fees.is_empty() {
                <p class={Strong}>{t.list_no_fee_locks()}</p>
                <p class={Muted}>{t.list_fee_lock_report_empty()}</p>
            } else {
                <ul class={Listings}>
                    for row in fees {
                        <li class={Card}>
                            <p class={Strong}>{row.item_title.as_deref().unwrap_or(&row.inventory_item_id)}</p>
                            if row.product_summary.is_some() {
                                <p class={Tags}>
                                    for option in options(row.product_summary.as_deref()) {
                                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                            {option}
                                        </span>
                                    }
                                </p>
                            }
                            <dl class={Lines}>
                                <div>
                                    <dt>{t.list_locked_fee()}</dt>
                                    <dd>
                                        <span>
                                            {money(t, row.marketplace_sales_fee_unit_amount.as_deref(), row.price_currency_code.as_deref())}
                                        </span>
                                        <span class={Hint}>
                                            {t.list_seller_net_report(&money(t, row.seller_net_unit_amount.as_deref(), row.price_currency_code.as_deref()))}
                                        </span>
                                    </dd>
                                </div>
                                <div>
                                    <dt>{t.list_terms_source()}</dt>
                                    <dd>
                                        <span>{terms_source(t, p, row)}</span>
                                        <span class={Hint}>{when(t, row.terms_resolved_at.as_deref())}</span>
                                    </dd>
                                </div>
                                <div>
                                    <dt>{t.list_status()}</dt>
                                    <dd>
                                        <span class={Badge { tone: tone(&row.status), emphasis: BadgeEmphasis::Soft }}>
                                            {status(p, &row.status)}
                                        </span>
                                    </dd>
                                </div>
                                <div>
                                    <dt>{t.list_cap()}</dt>
                                    <dd>{p.seller_listings_up_to(row.quantity_cap)}</dd>
                                </div>
                                <div>
                                    <dt>{t.list_updated()}</dt>
                                    <dd>{when(t, row.updated_at.as_deref())}</dd>
                                </div>
                            </dl>
                        </li>
                    }
                </ul>
            }
        </details>
    }
}

//! The seller's list of listings (marketplace's `MarketplaceListingListPage` and
//! `TimeAwayCapacityCard`): the header with Create listing and Import inventory, what a write was
//! refused for, the time away and order capacity card, the listings' counts, the seller's
//! reliability, the filters as a GET form with the applied ones as chips, the listings (each with
//! a box for Pause selected and Withdraw selected), a page at a time as links, and the fee lock
//! report in a disclosure. Above them, what came of the change the address names
//! (ListingRecoveryNotice); while that change is not confirmed, or did not apply to every listing,
//! the writes are off.
//!
//! Every action is a form and works without JavaScript; a day form is drawn where the seller is
//! (`seller_listings::seller_zone`), names that zone, and sends it back for the server to read the
//! picked day's start in. The page's script counts the checked listings. One column on a phone; a
//! listing's facts beside it from 64rem.
use corten::{
    SubmitKey,
    form::Within,
    i18n::{Currency, Day, Decimal},
    prelude::*,
};
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    glyphs,
    heading::{Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle},
    ink_foil::{Density, FoilPanel},
    numeric_value::MoneyDisplay,
    surface::{Elevation, Surface},
    theme::gap_3,
    ui::stack::{Gap, Stack as KitStack},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        chip::{Chip, ChipRemove, Chips},
        icon::Icon,
        missing_picture::MissingPicture,
        motion::{Effect, Motion},
        radio_group::{Radio, RadioGroup},
    },
};

use super::{printing_line::PrintingLine, product_options::options, product_picture, srcset_on_marketplace};
use crate::{
    api::{Availability, AwayScope, FeeLockRow, ListingPage, ListingRow, SellerMetrics, StatusCounts},
    app::url,
    clock::Clock,
    seller_listings::{Filters, ListingsForm, ListingsScreen, MAX_ORDER_CAPACITY, Place, REASONS},
    text::{ListingRecoveryMsg, Pilot, SellerListingsMsg},
    views::{Fold, ListingRecoveryNotice},
};

corten::script::script!(pub mod handlers = "seller_listings_page.js");

/// Start time away, or change it.
#[derive(Id, Clone, Copy)]
pub struct DisableFormId;
/// Schedule time away.
#[derive(Id, Clone, Copy)]
pub struct AwayFormId;
/// What a blank return day does while the form's own side has one.
#[derive(Id, Clone, Copy)]
struct AwayKeepDateId;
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
fn money(t: SellerListingsMsg, amount: Option<&str>, currency: Option<&str>) -> MoneyDisplay {
    match (amount.and_then(platform::money::decimal), currency.and_then(|c| Currency::parse(c.trim()))) {
        (Some(amount), Some(currency)) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
        _ => MoneyDisplay::Fallback(t.list_not_set().to_owned()),
    }
}

/// What one sale pays, in a few words: the list says once, above its rows, what that figure leaves
/// out, and the listing's own page has the fee and what the seller puts toward shipping.
fn pay_line(t: SellerListingsMsg, p: Pilot, row: &ListingRow) -> String {
    let net = row.seller_net_unit_amount.as_deref().and_then(platform::money::decimal);
    let currency = row.price_currency_code.as_deref().and_then(|c| Currency::parse(c.trim()));
    match (net, currency) {
        (Some(net), Some(currency)) => p.seller_listings_net_each(&t.money(net, currency).to_string()).to_string(),
        _ => t.list_fee_quote_unavailable().to_owned(),
    }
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
    clock: Clock,
    r: ListingRecoveryMsg,
    screen: &'a ListingsScreen,
    returning_to_settings: bool,
) -> impl Render {
    let filters = &screen.filters;
    let show_controls = returning_to_settings
        || screen.availability.away().is_some()
        || screen.availability.away_window_starts_at.is_some()
        || !screen.sent.intent.is_empty()
        || screen.open_orders.is_none()
        || matches!((screen.open_orders, screen.capacity.max_open_orders), (Some(open), Some(cap)) if open >= cap);
    let live = url::SellerListingsLive { place: filters.here().place };
    let (here, clear) = (screen.action.href(), filters.here().href());
    let titled = screen.page.items.iter().filter(|l| l.item_title.is_some());
    let names: Vec<_> = titled.map(|l| (l.listing_id.as_str(), l.name())).collect();
    html! {
        <div class={Motion {effect: Effect::Controls}}>
            if let Some(recovery) = &screen.recovery {
                <ListingRecoveryNotice
                    t={r}
                    recovery={recovery}
                    names={&names.iter().map(|(id, name)| (*id, name.as_str())).collect::<Vec<_>>()}
                    here={&here}
                    clear={(!screen.saved()).then_some(clear.as_str())}
                />
            }
            if screen.unsent {
                <div class={(Callout::WARNING, Apart)} role="status">
                    <p class={Strong}>{p.listing_page_unsent_title()}</p>
                    <p>{p.listing_page_unsent()}</p>
                </div>
            }
            <header class={(HeadRow {}, Header)}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.list_seller()}</p>
                    <h1 class={PageTitle {}}>{t.list_listings()}</h1>
                    <p class={Muted}>{t.list_create_publish_and_manage_seller_listings()}</p>
                </div>
                <p class={Actions}>
                    <a class={primary()} href={url::NewListing}>{t.list_create_listing()}</a>
                    <a class={outline()} href={url::Imports::default()}>{t.list_advanced_import()}</a>
                    <a class={outline()} href={url::SameEarnings::default()}>{p.same_earnings_title()}</a>
                </p>
            </header>
            <div class={Notes} role="status" aria-live="polite">
                if let Some(message) = screen.errors.form().or_else(|| not_scheduled(p, screen)) {
                    <div class={Callout::DANGER} tabindex="-1">
                        <p class={Strong}>{t.list_listings()}</p>
                        <p>{message}</p>
                    </div>
                }
            </div>
            <div class={Controls} data-time-away>
                <Fold
                    title={t.list_time_away_and_order_capacity()}
                    note={Some(away_note(p, &screen.availability))}
                    open={show_controls}
                >
                    <AvailabilityPart t={t} p={p} clock={clock} screen={screen} />
                    <AwayWindowPart t={t} p={p} clock={clock} screen={screen} />
                    <CapacityPart t={t} screen={screen} />
                </Fold>
            </div>
            if screen.metrics.is_none() {
                <div class={(Callout::WARNING, Apart)}>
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
                <h2 id="current-title" class={PartTitle {}}>{t.list_current_listings()}</h2>
                <FilterForm t={t} p={p} filters={filters} />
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
                <FeeReport t={t} p={p} clock={clock} fees={&screen.fees} />
            </section>
            // The counts, the rows and the report again on each change to the account's listings
            // (`seller_listings::live`).
            <corten-live src={&clock.keep(live.href())}></corten-live>
        </div>
    }
}

/// The parts of the page `<corten-live>` draws again on a change to the account's listings.
pub fn seller_listings_live_parts<'a>(
    clock: Clock,
    t: SellerListingsMsg,
    p: Pilot,
    page: &'a ListingPage,
    fees: &'a [FeeLockRow],
    filters: &'a Filters,
) -> impl Render + 'a {
    html! {
        <Health t={t} counts={&page.status_counts} filters={filters} />
        <Rows t={t} p={p} page={page} filters={filters} />
        <FeeReport t={t} p={p} clock={clock} fees={fees} />
    }
}

/// What the fold says before it is opened: what is hidden now, or that time away is scheduled.
fn away_note(p: Pilot, availability: &Availability) -> &'static str {
    match availability.away() {
        Some(AwayScope::Both) => p.seller_listings_away_note_both(),
        Some(AwayScope::Listings) => p.seller_listings_away_note_listings(),
        Some(AwayScope::Offers) => p.seller_listings_away_note_offers(),
        None if availability.away_window_starts_at.is_some() => p.seller_listings_away_note_scheduled(),
        None => p.seller_listings_away_note_none(),
    }
}

fn covers_label(p: Pilot, scope: AwayScope) -> &'static str {
    match scope {
        AwayScope::Both => p.seller_listings_away_covers_both(),
        AwayScope::Listings => p.seller_listings_away_covers_listings(),
        AwayScope::Offers => p.seller_listings_away_covers_offers(),
    }
}

/// What a form's time away covers: as a refused form was sent, else `otherwise`.
fn covers(screen: &ListingsScreen, intent: &str, otherwise: AwayScope) -> Option<AwayScope> {
    if screen.sent.intent == intent { AwayScope::named(screen.sent.scope.trim()) } else { Some(otherwise) }
}

/// The messages of the form that sends `intent`. Both time away forms have a `scope`, so one refused
/// for it says nothing by the other's.
fn refused<'a, I: Id>(screen: &'a ListingsScreen, intent: &str, form: I) -> Within<'a, I> {
    if screen.sent.intent == intent { screen.errors.within(form) } else { Within::none(form) }
}

/// Why time away sent from a page drawn earlier was not scheduled, when the page now has no schedule
/// form to say it by (`AwayWindowPart`): it is already scheduled, or has begun.
fn not_scheduled(p: Pilot, screen: &ListingsScreen) -> Option<&'static str> {
    if screen.sent.intent != "schedule-away-window" || screen.errors.is_empty() {
        return None;
    }
    let a = &screen.availability;
    if a.away_window_starts_at.is_some() {
        Some(p.seller_listings_away_busy_scheduled())
    } else {
        a.away().map(|_| p.seller_listings_away_busy())
    }
}

/// One side of time away: whether it is visible or hidden, what that means, why, and until when.
#[component(css = SellerListingsPage)]
fn AwaySide<'a>(away: bool, state: &'a str, about: &'a str, reason: Option<&'a str>, until: Option<&'a str>) -> impl Render {
    html! {
        <li class={Tight}>
            <p class={Badges}>
                <span
                    class={Badge { tone: if away { BadgeTone::Warning } else { BadgeTone::Success }, emphasis: BadgeEmphasis::Soft }}
                >
                    {state}
                </span>
            </p>
            <p class={Muted}>{about}</p>
            if let Some(until) = until {
                <p>{until}</p>
            }
            if let Some(reason) = reason {
                <p class={Hint}>{reason}</p>
            }
        </li>
    }
}

/// Whether the account's listings and its offers are visible, the button that ends time away, and
/// the form that starts it or changes it (`AvailabilitySection`).
#[component(css = SellerListingsPage)]
fn AvailabilityPart<'a>(t: SellerListingsMsg, p: Pilot, clock: Clock, screen: &'a ListingsScreen) -> impl Render {
    let a = &screen.availability;
    let away = a.away();
    let (listings_away, offers_away) = (away.is_some_and(AwayScope::listings), away.is_some_and(AwayScope::offers));
    let f = ListingsForm::FIELDS;
    let intent = "disable-listing-availability";
    let e = refused(screen, intent, DisableFormId);
    // The form starts as things are: what is away now, its reason and its return.
    let covers = covers(screen, intent, away.unwrap_or(AwayScope::Both));
    let offers_only = away == Some(AwayScope::Offers);
    let reason = if offers_only { &a.offers_reason_category } else { &a.disabled_reason_category };
    let reason = sent(screen, intent, |s| &s.reason_category, reason.as_deref().unwrap_or_default());
    // The day is read from the moment: `available_again_on` is that moment's day in UTC, the day before
    // for a seller east of it, and the form would send it back.
    let back = |at: &Option<String>| at.as_deref().and_then(|at| clock.field_day(at));
    let on = if offers_only {
        back(&a.offers_available_again_at)
    } else {
        back(&a.available_again_at).or_else(|| a.available_again_on.clone())
    };
    let on = sent_day(screen, intent, |s| &s.available_again_on, &on.unwrap_or_default());
    let keeps_day = offers_away && !on.is_empty();
    let why = |reason: &Option<String>| {
        reason.as_deref().map(|reason| p.seller_listings_away_reason(reason_label(t, Some(reason))).to_string())
    };
    let listings_until = match (&a.available_again_at, &a.available_again_on) {
        (Some(at), _) => p.seller_listings_away_listings_back(&clock.moment(at)).to_string(),
        (None, Some(on)) => p.seller_listings_away_planned(&clock.calendar_day(on)).to_string(),
        (None, None) => p.seller_listings_away_open().to_owned(),
    };
    let offers_until = match &a.offers_available_again_at {
        Some(at) => p.seller_listings_away_offers_back(&clock.moment(at)).to_string(),
        None => p.seller_listings_away_open().to_owned(),
    };
    let (listings_why, offers_why) = (why(&a.disabled_reason_category), why(&a.offers_reason_category));
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            <h3 class={Strong}>{p.seller_listings_away_title()}</h3>
            <ul class={Sides}>
                if listings_away {
                    <AwaySide
                        away={true}
                        state={p.seller_listings_away_listings_off()}
                        about={p.seller_listings_away_listings_off_about()}
                        reason={listings_why.as_deref()}
                        until={Some(listings_until.as_str())}
                    />
                } else {
                    <AwaySide
                        away={false}
                        state={p.seller_listings_away_listings_on()}
                        about={p.seller_listings_away_listings_on_about()}
                        reason={None}
                        until={None}
                    />
                }
                if offers_away {
                    <AwaySide
                        away={true}
                        state={p.seller_listings_away_offers_off()}
                        about={p.seller_listings_away_offers_off_about()}
                        reason={offers_why.as_deref()}
                        until={Some(offers_until.as_str())}
                    />
                } else {
                    <AwaySide
                        away={false}
                        state={p.seller_listings_away_offers_on()}
                        about={p.seller_listings_away_offers_on_about()}
                        reason={None}
                        until={None}
                    />
                }
            </ul>
            if away.is_some() {
                <form method="post" action={screen.action.clone()}>
                    {SubmitKey::field(f.attempt)}
                    <button
                        class={primary()}
                        type="submit"
                        name={f.intent}
                        value="enable-listing-availability"
                        disabled={screen.blocked()}
                    >
                        {p.seller_listings_away_end()}
                    </button>
                </form>
            }
            <div class={Grid}>
                <form
                    id={DisableFormId}
                    class={Form}
                    method="post"
                    action={screen.action.clone()}
                >
                    {SubmitKey::field(f.attempt)}
                    {screen.zone.field(f.zone)}
                    <RadioGroup legend={p.seller_listings_away_covers()}>
                        for scope in AwayScope::ALL {
                            <Radio label={covers_label(p, scope)}>
                                <input
                                    type="radio"
                                    name={f.scope}
                                    value={scope.as_str()}
                                    checked={covers == Some(scope)}
                                    required
                                    {..e.aria(f.scope)}
                                >
                            </Radio>
                        }
                        {e.message(f.scope)}
                    </RadioGroup>
                    <div class={Grid}>
                        <label class={Field}>
                            <span class={Label}>{t.list_reason()}</span>
                            <ReasonSelect t={t} name={f.reason_category} chosen={&reason} />
                        </label>
                        <div class={Field}>
                            <label class={Label} for="available-again-on">{p.seller_listings_away_back_on()}</label>
                            <input
                                id="available-again-on"
                                type="date"
                                name={f.available_again_on}
                                value={&on}
                                {..if keeps_day { e.aria(f.available_again_on).hint(&AwayKeepDateId) } else { e.aria(f.available_again_on) }}
                            >
                            <small class={Muted}>{screen.zone.name()}</small>
                            {e.message(f.available_again_on)}
                        </div>
                    </div>
                    {e.message(f.reason_category)}
                    if keeps_day {
                        <p id={AwayKeepDateId} class={Hint}>{p.seller_listings_away_keep_date()}</p>
                    }
                    <p class={Row}>
                        <button
                            class={outline()}
                            type="submit"
                            name={f.intent}
                            value={intent}
                            disabled={screen.blocked()}
                        >
                            if away.is_some() {
                                {p.seller_listings_away_save()}
                            } else {
                                {p.seller_listings_away_start()}
                            }
                        </button>
                    </p>
                </form>
                if away.is_none() {
                    <div class={(Callout::INFO, Effects)}>
                        <p class={Strong}>{p.seller_listings_away_effect()}</p>
                        <ul>
                            <li>{p.seller_listings_away_effect_listings()}</li>
                            <li>{p.seller_listings_away_effect_offers()}</li>
                            <li>{p.seller_listings_away_effect_orders()}</li>
                        </ul>
                    </div>
                }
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

/// The time away that is scheduled and Cancel, or the form that schedules it (`AwayWindowSection`).
#[component(css = SellerListingsPage)]
fn AwayWindowPart<'a>(t: SellerListingsMsg, p: Pilot, clock: Clock, screen: &'a ListingsScreen) -> impl Render {
    let a = &screen.availability;
    let f = ListingsForm::FIELDS;
    let intent = "schedule-away-window";
    let e = refused(screen, intent, AwayFormId);
    let covers = covers(screen, intent, AwayScope::Both);
    let reason = sent(screen, intent, |s| &s.away_window_reason_category, "");
    let starts = sent_day(screen, intent, |s| &s.away_window_starts_on, "");
    let ends = sent_day(screen, intent, |s| &s.away_window_ends_on, "");
    html! {
        <div class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            <h3 class={Strong}>{p.seller_listings_away_schedule_title()}</h3>
            if let Some(starts_at) = &a.away_window_starts_at {
                <div class={Callout::INFO}>
                    <p class={Strong}>{covers_label(p, a.away_window_scope)}</p>
                    <p>
                        if let Some(ends_at) = &a.away_window_ends_at {
                            {p.seller_listings_away_from_until(crate::text::pilot::SellerListingsAwayFromUntil { start: &clock.moment(starts_at), end: &clock.moment(ends_at) })}
                        } else {
                            {p.seller_listings_away_from(&clock.moment(starts_at))}
                        }
                    </p>
                    <p>
                        {p.seller_listings_away_reason(reason_label(t, a.away_window_reason_category.as_deref()))}
                        if a.away_window_scope.listings() && a.away_window_ends_at.is_some() {
                            {" "}
                            {p.seller_listings_away_notify()}
                        }
                    </p>
                </div>
                <form method="post" action={screen.action.clone()}>
                    {SubmitKey::field(f.attempt)}
                    <button
                        class={outline()}
                        type="submit"
                        name={f.intent}
                        value="cancel-away-window"
                        disabled={screen.blocked()}
                    >
                        {p.seller_listings_away_cancel()}
                    </button>
                </form>
            } else if a.away().is_none() {
                <form
                    id={AwayFormId}
                    class={Form}
                    method="post"
                    action={screen.action.clone()}
                >
                    {SubmitKey::field(f.attempt)}
                    {screen.zone.field(f.zone)}
                    <p class={Muted}>{p.seller_listings_away_schedule_about()}</p>
                    <RadioGroup legend={p.seller_listings_away_covers()}>
                        for scope in AwayScope::ALL {
                            <Radio label={covers_label(p, scope)}>
                                <input
                                    type="radio"
                                    name={f.scope}
                                    value={scope.as_str()}
                                    checked={covers == Some(scope)}
                                    required
                                    {..e.aria(f.scope)}
                                >
                            </Radio>
                        }
                        {e.message(f.scope)}
                    </RadioGroup>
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
                            <label class={Label} for="away-ends">{p.seller_listings_away_back_on()}</label>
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
                            class={outline()}
                            type="submit"
                            name={f.intent}
                            value={intent}
                            disabled={screen.blocked()}
                        >
                            {p.seller_listings_away_schedule()}
                        </button>
                    </p>
                </form>
            } else {
                <p class={Muted}>{p.seller_listings_away_busy()}</p>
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
                            max={MAX_ORDER_CAPACITY.to_string()}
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
                        class={outline()}
                        type="submit"
                        name={f.intent}
                        value="set-order-capacity"
                        disabled={screen.blocked()}
                    >
                        {t.list_order_capacity_set()}
                    </button>
                    if cap.is_some() {
                        <button
                            class={outline()}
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
                <h2 id="health-title" class={PartTitle {}}>{t.list_listing_health()}</h2>
                <p class={Muted}>{t.list_track_active_supply_drafts_and_sellable()}</p>
            </div>
            <dl class={(Metrics, StatusRail)}>
                // The heading says these are listings; each tile says only which.
                for (status, count, hint) in [
                    ("active", counts.active, t.list_visible_to_buyers()),
                    ("draft", counts.draft, t.list_not_visible_yet()),
                    ("paused", counts.paused, t.list_paused_listings_detail()),
                    ("withdrawn", counts.withdrawn, t.list_withdrawn_listings_detail()),
                ] {
                    <div>
                        <dt>
                            <a
                                href={Filters {status: Some(status), ..filters.clone()}.at(0)}
                                aria-current={(filters.status == Some(status)).then_some("page")}
                                aria-describedby={format!("listing-status-{status}")}
                            >
                                {filter_label(t, Some(status))}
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
                <h2 id="reliability-title" class={PartTitle {}}>{t.list_seller_reliability()}</h2>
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

/// The search (a GET form, which keeps the status the tiles above it chose) and the applied filters
/// as chips, each a link without it.
#[component(css = SellerListingsPage)]
fn FilterForm<'a>(t: SellerListingsMsg, p: Pilot, filters: &'a Filters) -> impl Render {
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
            if let Some(status) = filters.status {
                <input type="hidden" name={f.status} value={status}>
            }
            <label class={Field}>
                <span class={Label}>{t.list_search_by_title()}</span>
                <input type="search" name={f.search} value={&filters.search} placeholder={t.list_search_by_title_placeholder()}>
            </label>
            <p class={Row}>
                <button class={outline()} type="submit">{p.seller_listings_search()}</button>
                <a class={outline()} href={all}>{t.list_clear_filters()}</a>
            </p>
        </form>
        if applied {
            <p class={Chips {}}>
                if !filters.search.is_empty() {
                    <a
                        class={Chip {}}
                        href={filters.without_search()}
                        aria-label={p.seller_listings_remove_filter(&t.list_search_filter_chip(&filters.search).to_string()).to_string()}
                    >
                        {t.list_search_filter_chip(&filters.search)}
                        <ChipRemove />
                    </a>
                }
                if filters.status.is_some() {
                    <a
                        class={Chip {}}
                        href={filters.without_status()}
                        aria-label={p.seller_listings_remove_filter(&t.list_status_filter_chip(filter_label(t, filters.status)).to_string()).to_string()}
                    >
                        {t.list_status_filter_chip(filter_label(t, filters.status))}
                        <ChipRemove />
                    </a>
                }
            </p>
        }
    }
}

/// The listings in the bulk form, and its bar: how many are checked (with the script), Pause
/// selected, Withdraw selected and Clear selection (the form's reset). Above the rows, what the
/// boxes are for and what the pay figure leaves out, and Select all on this page. That box is the
/// script's: it is outside the rows a live change draws again, checks the boxes that are in the page
/// when it is pressed, and is not drawn at all until the script has counted once (`data-picked`),
/// so without a script there is no box that does nothing.
#[component(css = SellerListingsPage)]
fn BulkForm<'a>(t: SellerListingsMsg, p: Pilot, screen: &'a ListingsScreen) -> impl Render {
    let f = ListingsForm::FIELDS;
    let (form, count, all) = refs();
    html! {
        <form
            ref={form}
            id={BulkFormId}
            class={Bulk}
            method="post"
            action={screen.action.clone()}
            on:change={handlers::picked(event, form, count, all, t.js().list_bulk_selected())}
            on:reset={handlers::cleared(form, count, all, t.js().list_bulk_selected())}
            on:connect={handlers::counted(form, count, all, t.js().list_bulk_selected())}
        >
            {SubmitKey::field(f.attempt)}
            <div class={Above}>
                <label class={All}>
                    <input ref={all} type="checkbox">
                    <span>{p.seller_listings_select_all()}</span>
                </label>
                <p class={Hint}>{p.seller_listings_bulk_hint()}</p>
                <p class={Hint}>{p.seller_listings_net_note()}</p>
            </div>
            <Rows t={t} p={p} page={&screen.page} filters={&screen.filters} />
            <div class={Bar}>
                <output ref={count} class={Strong}></output>
                <p class={Row}>
                    <button
                        class={primary()}
                        type="submit"
                        name={f.intent}
                        value="bulk-pause-listings"
                        disabled={screen.blocked()}
                    >
                        {t.list_pause_selected()}
                    </button>
                    <button
                        class={outline()}
                        type="submit"
                        name={f.intent}
                        value="bulk-withdraw-listings"
                        disabled={screen.blocked()}
                    >
                        {t.list_withdraw_selected()}
                    </button>
                    <button class={outline()} type="reset">{t.list_clear_selection()}</button>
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
                        <a class={outline()} href={filters.at(0)}>{t.list_first_page()}</a>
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
                                    aria-label={p.seller_listings_select(&row.name()).to_string()}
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
                        <a class={outline()} href={filters.at(filters.offset.saturating_sub(limit))} rel="prev">
                            {p.seller_listings_previous()}
                        </a>
                    }
                    <span>{p.seller_listings_page_of(crate::text::pilot::SellerListingsPageOf { page: current, pages })}</span>
                    if next < page.total {
                        <a class={outline()} href={filters.at(next)} rel="next">{p.seller_listings_next()}</a>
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

/// What keeps a sold out listing off sale after a new quantity, when something does.
fn also_paused(p: Pilot, row: &ListingRow) -> Option<&'static str> {
    match row.pause_reason_before_sold.as_deref()? {
        "seller" => Some(p.seller_listings_all_sold_seller()),
        "channel-inbound-dark" => Some(p.seller_listings_all_sold_channel()),
        "policy-input-missing" => Some(p.seller_listings_all_sold_prices()),
        _ => None,
    }
}

/// A listing's picture, title, badges and facts, and Open.
#[component(css = SellerListingsPage)]
fn ListingFacts<'a>(t: SellerListingsMsg, p: Pilot, row: &'a ListingRow) -> impl Render {
    let title = row.item_title.as_deref().unwrap_or(&row.catalog_catalog_item_id);
    let name = row.name();
    let open = url::SellerListing { id: &row.listing_id, place: crate::seller_listing::Place::default() };
    let photos = row.active_photos().len();
    html! {
        <div class={Pictured}>
            <ListingPicture p={p} row={row} title={&name} />
            <div class={Main}>
                <div class={Name}>
                    <p class={Strong}>{title}</p>
                    if let Some(subtitle) = &row.item_subtitle {
                        <p class={Hint}>{subtitle}</p>
                    }
                    <PrintingLine printing={row.card_variant.as_deref()} said={row.item_subtitle.as_deref()} lead={false} />
                </div>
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
                    <span class={Hint}>{pay_line(t, p, row)}</span>
                </dd>
            </div>
            <div>
                <dt>{t.list_cap()}</dt>
                <dd>
                    if row.sold_out() {
                        {p.seller_listings_all_sold()}
                        if let Some(also) = also_paused(p, row) {
                            <span class={Hint}>{also}</span>
                        }
                    } else if row.offers_all_stock() {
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
        <a class={(outline(), Open)} href={open} aria-label={format!("{}: {name}", t.list_open())}>{t.list_open()}</a>
    }
}

/// The fee lock report, folded (`ProgressiveDisclosure`).
#[component(css = SellerListingsPage)]
fn FeeReport<'a>(t: SellerListingsMsg, p: Pilot, clock: Clock, fees: &'a [FeeLockRow]) -> impl Patch {
    let count = if fees.len() == 1 {
        p.seller_listings_one_fee_lock().to_owned()
    } else {
        t.list_fee_lock_records_summary(fees.len()).to_string()
    };
    html! {
        <div id={FeeReportId}>
            <Fold title={t.list_fee_lock_report()} note={Some(count.as_str())} open={false}>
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
                                                {t.list_seller_net_report(money(t, row.seller_net_unit_amount.as_deref(), row.price_currency_code.as_deref()).text())}
                                            </span>
                                        </dd>
                                    </div>
                                    <div>
                                        <dt>{t.list_terms_source()}</dt>
                                        <dd>
                                            <span>{terms_source(t, p, row)}</span>
                                            <span class={Hint}>
                                                {row.terms_resolved_at.as_deref().map_or_else(|| t.list_not_set().to_owned(), |at| clock.moment(at))}
                                            </span>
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
                                        <dt>{t.list_updated()}</dt>
                                        <dd>
                                            {row.updated_at.as_deref().map_or_else(|| t.list_not_set().to_owned(), |at| clock.moment(at))}
                                        </dd>
                                    </div>
                                </dl>
                            </li>
                        }
                    </ul>
                }
            </Fold>
        </div>
    }
}

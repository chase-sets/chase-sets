//! The buyer's offers (`/account/offers/submitted`) and one offer's page.
//!
//! The list: links to each status with its count, what the last change did, the offers under their
//! status with what each needs from the buyer, and the automatic prices below them. A reader who may
//! change their offers has Pause, Resume and Withdraw on each card and a box to choose several for the
//! bar at the bottom. Every action is a form and works without JavaScript; Withdraw asks first in a
//! `<dialog>` its button opens (`command="show-modal"`). The bar shows once an offer is chosen, which
//! CSS decides; the script only counts them.
//!
//! An offer's page: where it stands and the next step, then what was offered.
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    buttons::{destructive, ghost, outline, primary},
    heading::{BackLink, HeadStack, PageTitle, PartTitle},
    numeric_value::{MoneyDisplay, NumericValue},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        card::{CardPanel, CardSize, CardSurface},
        chip::{Chip, Chips},
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
        empty_state::EmptyState,
    },
};

use super::{
    MarketFollowing,
    account_frame::{AccountHeader, Fact, FactList, LastWrite, RecordActions},
    market_following::{AutomaticPricesId, On},
    printing_line::PrintingLine,
    product_options::options,
    record_card::{RecordCard, RecordList},
};
use crate::{
    api::{LifecycleOutcome, OfferStatusCounts, SubmittedOffer},
    app::url,
    clock::Clock,
    printing::named,
    submitted_offers::{LifecycleForm, OfferPlace, OfferScreen, OffersScreen, Place, STATUSES, actions},
    text::{Pilot, SubmittedOffersMsg, pilot},
};

corten::script::script!(pub mod handlers = "submitted_offers_page.js");

/// The form around the offers, for the bar and every card's change.
#[derive(Id, Clone, Copy)]
pub struct OffersFormId;
/// The dialog that asks before the chosen offers are withdrawn.
#[derive(Id, Clone, Copy)]
pub struct BulkWithdrawId;
/// An offer's Withdraw dialog, its title and its text.
#[derive(Id, Clone, Copy)]
pub struct WithdrawId<'a>(pub &'a str);
#[derive(Id, Clone, Copy)]
struct WithdrawTitleId<'a>(&'a str);
#[derive(Id, Clone, Copy)]
struct WithdrawTextId<'a>(&'a str);
/// The box that chooses an offer: named, so a list drawn again keeps each choice on its own offer.
#[derive(Id, Clone, Copy)]
struct PickId<'a>(&'a str);
/// The parts a change to the account's offers draws again.
#[derive(Id)]
pub struct OfferFiltersId;
#[derive(Id)]
struct OfferFilterId<'a>(&'a str);
#[derive(Id)]
pub struct SubmittedRowsId;

/// An amount in its currency, or as the API sent it.
pub(super) fn money(p: Pilot, amount: &str, currency: &str) -> String {
    match (platform::money::decimal(amount), Currency::parse(currency.trim())) {
        (Some(value), Some(currency)) => p.money(value, currency).to_string(),
        _ => amount.to_owned(),
    }
}

/// What the buyer offered for each, or that it is not known.
fn price(p: Pilot, offer: &SubmittedOffer) -> MoneyDisplay {
    match offer.price_currency_code.as_deref() {
        Some(currency) if !offer.price_amount.is_empty() => money(p, &offer.price_amount, currency).into(),
        _ => MoneyDisplay::Fallback(p.submitted_offers_price_missing().to_owned()),
    }
}

/// The items' price together, when there is more than one.
fn item_total(p: Pilot, offer: &SubmittedOffer) -> Option<String> {
    let currency = Currency::parse(offer.price_currency_code.as_deref()?.trim())?;
    let each = platform::money::cents(&offer.price_amount)?;
    let quantity = i64::try_from(offer.quantity_requested).ok().filter(|q| *q > 1)?;
    Some(p.money(Decimal::new(i128::from(each.checked_mul(quantity)?), 2), currency).to_string())
}

/// A status's word; an unknown one as the API sent it.
pub fn status_label(t: SubmittedOffersMsg, status: &str) -> String {
    match status {
        "submitted" => t.lifecycle_status_submitted().to_owned(),
        "paused" => t.lifecycle_status_paused().to_owned(),
        "withdrawn" => t.lifecycle_status_withdrawn().to_owned(),
        "accepted" => t.lifecycle_status_accepted().to_owned(),
        other => other.to_owned(),
    }
}

/// Where an offer stands: its status, and for an open one what its automatic price means for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Standing {
    Open,
    Following,
    /// Open, but sellers see none of the account's offers while it is away.
    Away,
    /// Open, but sellers cannot accept it while its automatic price is paused.
    HeldPaused,
    /// Open, but its automatic price was stopped, so no seller can accept it again.
    HeldStopped,
    Paused,
    Accepted,
    Withdrawn,
    Other,
}

fn standing(status: &str, managed: Option<&str>, away: bool) -> Standing {
    match (status, managed) {
        ("submitted", Some("paused")) => Standing::HeldPaused,
        ("submitted", Some("stopped")) => Standing::HeldStopped,
        ("submitted", _) if away => Standing::Away,
        ("submitted", Some("active")) => Standing::Following,
        ("submitted", _) => Standing::Open,
        ("paused", _) => Standing::Paused,
        ("accepted", _) => Standing::Accepted,
        ("withdrawn", _) => Standing::Withdrawn,
        _ => Standing::Other,
    }
}

impl Standing {
    /// Open, but no seller can accept it.
    fn hidden(self) -> bool {
        matches!(self, Standing::Away | Standing::HeldPaused | Standing::HeldStopped)
    }

    /// Its automatic price is on this page.
    fn automatic(self) -> bool {
        matches!(self, Standing::Following | Standing::HeldPaused | Standing::HeldStopped)
    }

    fn tone(self) -> BadgeTone {
        match self {
            Standing::Open | Standing::Following => BadgeTone::Primary,
            Standing::Paused | Standing::Away | Standing::HeldPaused | Standing::HeldStopped => BadgeTone::Warning,
            Standing::Accepted => BadgeTone::Success,
            Standing::Withdrawn | Standing::Other => BadgeTone::Neutral,
        }
    }

    /// What a card's badge says; the list says once that the buyer is away.
    fn badge(self, t: SubmittedOffersMsg, p: Pilot, status: &str) -> String {
        match self {
            Standing::Away => p.submitted_offers_away_badge().to_owned(),
            Standing::HeldPaused | Standing::HeldStopped => p.submitted_offers_hold_badge().to_owned(),
            _ => status_label(t, status),
        }
    }

    /// What a card says beyond the status, when the buyer needs to know more. `ordered` is whether its
    /// order is linked beside it.
    fn note(self, p: Pilot, ordered: bool) -> Option<&'static str> {
        Some(match self {
            Standing::Following => p.submitted_offers_follows(),
            Standing::HeldPaused => p.submitted_offers_hold_paused(),
            Standing::HeldStopped => p.submitted_offers_hold_stopped(),
            Standing::Paused => p.submitted_offers_paused_about(),
            Standing::Accepted => accepted_about(p, ordered),
            Standing::Open | Standing::Away | Standing::Withdrawn | Standing::Other => return None,
        })
    }
}

/// What an accepted offer needs next, with its order linked beside it or not.
fn accepted_about(p: Pilot, ordered: bool) -> &'static str {
    if ordered { p.submitted_offers_accepted_order_about() } else { p.submitted_offers_accepted_about() }
}

/// An order an accepted offer became.
fn order_href(id: &str) -> String {
    url::Purchase { id, after: Default::default() }.href()
}

/// The list. `back` is the way to the account's page, for who may open it.
#[component(css)]
pub fn SubmittedOffersPage<'a>(
    t: SubmittedOffersMsg,
    p: Pilot,
    clock: Clock,
    screen: &'a OffersScreen,
    back: Option<(String, &'static str)>,
) -> impl Render {
    html! {
        <AccountHeader p={p} title={p.submitted_offers_title()} description={p.submitted_offers_about()} back={back.clone()} />
        <LastWrite
            p={p}
            outcome={screen.refusal.map(|said| (AlertVariant::Destructive, said))}
            again={None}
            pending={None}
        />
        if let Some(outcomes) = &screen.outcomes {
            <Outcomes p={p} outcomes={outcomes} title={|id: &str| title_of(screen, id)} />
        }
        <Filters t={t} screen={screen} />
        if screen.change {
            <OffersForm t={t} p={p} clock={clock} screen={screen} />
        } else {
            <Rows t={t} p={p} clock={clock} screen={screen} />
        }
        if let Some(following) = &screen.following {
            <MarketFollowing
                p={p}
                following={following}
                offers={&screen.offers.items}
                manage={screen.manage}
                on={On::List(&screen.place)}
            />
        }
        // The counts and the rows again on each change to the account's offers
        // (`submitted_offers::live`).
        <corten-live src={&clock.keep(url::SubmittedOffersLive { place: screen.place.clone() }.href())}></corten-live>
    }
}

/// The item an offer is for, in words.
pub fn item(offer: &SubmittedOffer) -> String {
    named(&offer.item_title, offer.card_variant.as_deref())
}

/// The item a changed offer is for.
fn title_of(screen: &OffersScreen, id: &str) -> Option<String> {
    screen.offers.items.iter().chain(&screen.elsewhere).find(|o| o.offer_id == id).map(item)
}

/// The offers in the form the bar and every card's change post, and the bar: how many are chosen
/// (with the script), Pause, Resume, Withdraw (asked first) and Clear (the form's reset).
#[component(css = SubmittedOffersPage)]
fn OffersForm<'a>(t: SubmittedOffersMsg, p: Pilot, clock: Clock, screen: &'a OffersScreen) -> impl Render {
    let f = LifecycleForm::FIELDS;
    let here = url::SubmittedOffers { place: screen.place.clone() };
    let (form, count) = refs();
    let selected = p.js().submitted_offers_selected();
    html! {
        <form
            ref={form}
            id={OffersFormId}
            class={Bulk}
            method="post"
            action={&here}
            on:change={handlers::picked(form, count, selected)}
            on:reset={handlers::cleared(form, count, selected)}
            on:connect={handlers::picked(form, count, selected)}
        >
            // Enter in a box submits a form's first button: this one, which is off, not a card's Pause.
            <button type="submit" hidden disabled></button>
            <Rows t={t} p={p} clock={clock} screen={screen} />
            <div class={Bar}>
                <output ref={count} class={Count}></output>
                <button class={(ghost(), Clear)} type="reset">{p.submitted_offers_clear()}</button>
                <div class={Choices}>
                    <button class={outline()} type="submit" name={f.lifecycle_action} value="pause">
                        {p.submitted_offers_pause()}
                    </button>
                    <button class={outline()} type="submit" name={f.lifecycle_action} value="resume">
                        {p.submitted_offers_resume()}
                    </button>
                    <button class={outline()} type="button" command="show-modal" commandfor={BulkWithdrawId}>
                        {p.submitted_offers_withdraw()}
                    </button>
                </div>
                <dialog
                    id={BulkWithdrawId}
                    class={Dialog { size: DialogSize::Sm }}
                    aria-labelledby="bulk-withdraw-title"
                    aria-describedby="bulk-withdraw-text"
                >
                    <div class={DialogHeader {}}>
                        <h2 id="bulk-withdraw-title">{p.submitted_offers_withdraw_selected_title()}</h2>
                    </div>
                    <p id="bulk-withdraw-text">{p.submitted_offers_withdraw_selected_about()}</p>
                    <div class={DialogFooter {}}>
                        <button class={ghost()} type="button" command="close" commandfor={BulkWithdrawId}>
                            {p.submitted_offers_withdraw_keep()}
                        </button>
                        <button class={destructive()} type="submit" name={f.lifecycle_action} value="withdraw">
                            {p.submitted_offers_withdraw_selected_confirm()}
                        </button>
                    </div>
                </dialog>
            </div>
        </form>
    }
}

/// The parts of the list `<corten-live>` draws again.
pub fn submitted_offers_live_parts<'a>(
    clock: Clock,
    t: SubmittedOffersMsg,
    p: Pilot,
    screen: &'a OffersScreen,
) -> impl Render + 'a {
    html! {
        <Filters t={t} screen={screen} />
        <Rows t={t} p={p} clock={clock} screen={screen} />
    }
}

/// A filter's label with its count.
fn filter_label(t: SubmittedOffersMsg, status: Option<&str>, counts: &OfferStatusCounts) -> String {
    match status {
        None => t.lifecycle_filter_all(counts.submitted + counts.paused + counts.withdrawn + counts.accepted).to_string(),
        Some("submitted") => t.lifecycle_filter_submitted(counts.submitted).to_string(),
        Some("paused") => t.lifecycle_filter_paused(counts.paused).to_string(),
        Some("withdrawn") => t.lifecycle_filter_withdrawn(counts.withdrawn).to_string(),
        Some(_) => t.lifecycle_filter_accepted(counts.accepted).to_string(),
    }
}

/// The statuses as links, each with its count; none before the first offer, when there is nothing to
/// choose between.
#[component(css = SubmittedOffersPage)]
fn Filters<'a>(t: SubmittedOffersMsg, screen: &'a OffersScreen) -> impl Patch {
    let current = screen.place.status();
    let statuses = std::iter::once(None).chain(STATUSES.into_iter().map(Some));
    let counts = screen
        .offers
        .status_counts
        .as_ref()
        .filter(|c| current.is_some() || c.submitted + c.paused + c.withdrawn + c.accepted > 0);
    html! {
        <div id={OfferFiltersId}>
            if let Some(counts) = counts {
                <nav class={Chips {}} aria-label={t.lifecycle_status_filter()} data-keep-place>
                    for status in statuses {
                        <a
                            class={Chip {}}
                            id={OfferFilterId(status.unwrap_or("all"))}
                            href={url::SubmittedOffers { place: Place::of(status) }}
                            aria-current={if status == current { Some("page") } else { None }}
                        >
                            {filter_label(t, status, counts)}
                        </a>
                    }
                </nav>
            }
        </div>
    }
}

/// The offers under their status, or that there are none.
#[component(css = SubmittedOffersPage)]
fn Rows<'a>(t: SubmittedOffersMsg, p: Pilot, clock: Clock, screen: &'a OffersScreen) -> impl Patch {
    let items = &screen.offers.items;
    // What a buyer can still act on comes first, then what became an order, then what is over.
    let order = ["submitted", "paused", "accepted", "withdrawn"];
    let mut groups: Vec<(&'a str, Vec<&'a SubmittedOffer>)> = Vec::new();
    for offer in items {
        match groups.iter_mut().find(|(status, _)| *status == offer.status) {
            Some((_, group)) => group.push(offer),
            None => groups.push((offer.status.as_str(), vec![offer])),
        }
    }
    groups.sort_by_key(|(status, _)| order.iter().position(|known| known == status).unwrap_or(order.len()));
    let shown = items.len() as u64;
    let away = items.iter().any(|o| o.status == "submitted" && o.offers_away);
    html! {
        <div id={SubmittedRowsId}>
            if away {
                <div class={Apart}>
                    <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.submitted_offers_away_all()}</strong>
                        if screen.time_away {
                            <p><a href={url::SellerListings::default()}>{p.submitted_offers_away_change()}</a></p>
                        }
                    </Alert>
                </div>
            }
            if items.is_empty() {
                match screen.place.status() {
                    None => {
                        <div class={Apart}>
                            <EmptyState title={p.submitted_offers_empty_title()}>
                                <p>{p.submitted_offers_empty_about()}</p>
                                <p><a class={primary()} href={url::Home::default()}>{p.submitted_offers_empty_browse()}</a></p>
                            </EmptyState>
                        </div>
                    }
                    Some(status) => {
                        <div class={Apart}>
                            <EmptyState title={empty_title(p, status)}>
                                <p>{p.submitted_offers_empty_filter_about()}</p>
                            </EmptyState>
                        </div>
                    }
                }
            } else {
                for (status, group) in &groups {
                    <RecordList id={&format!("offers-{status}")} title={&status_label(t, status)} about={None}>
                        for offer in group {
                            <OfferCard
                                t={t}
                                p={p}
                                clock={clock}
                                offer={offer}
                                managed={screen.managed.get(&offer.offer_id).map(String::as_str)}
                                order={screen.orders.get(&offer.offer_id).map(String::as_str)}
                                change={screen.change}
                            />
                        }
                    </RecordList>
                }
                if screen.offers.total > shown {
                    <p class={Muted}>
                        {p.submitted_offers_showing(pilot::SubmittedOffersShowing { shown, total: screen.offers.total })}
                    </p>
                }
            }
        </div>
    }
}

fn empty_title(p: Pilot, status: &str) -> &'static str {
    match status {
        "submitted" => p.submitted_offers_empty_submitted(),
        "paused" => p.submitted_offers_empty_paused(),
        "withdrawn" => p.submitted_offers_empty_withdrawn(),
        _ => p.submitted_offers_empty_accepted(),
    }
}

/// The options that name the product, as tags.
#[component(css = SubmittedOffersPage)]
fn Tags<'a>(summary: Option<&'a str>) -> impl Render {
    let options = options(summary);
    html! {
        if !options.is_empty() {
            <p class={Tags}>
                for option in options {
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</span>
                }
            </p>
        }
    }
}

/// One offer: its item, where it stands, what was offered, and what can be done with it.
#[component(css = SubmittedOffersPage)]
fn OfferCard<'a>(
    t: SubmittedOffersMsg,
    p: Pilot,
    clock: Clock,
    offer: &'a SubmittedOffer,
    managed: Option<&'a str>,
    order: Option<&'a str>,
    change: bool,
) -> impl Render {
    let f = LifecycleForm::FIELDS;
    let (name, id) = (item(offer), offer.offer_id.as_str());
    let link = (name != offer.item_title).then(|| name.clone());
    let pick = p.submitted_offers_select(&name).to_string();
    let standing = standing(&offer.status, managed, offer.offers_away);
    let can: &[&str] = if change { actions(&offer.status) } else { &[] };
    let label = standing.badge(t, p, &offer.status);
    let rating = rating(p, offer);
    html! {
        <RecordCard
            name={html! {
                <a
                    class={ItemLink}
                    href={url::SubmittedOffer { id, place: OfferPlace::default() }}
                    aria-label={link.as_deref()}
                >
                    {&offer.item_title}
                </a>
            }}
            retired={standing == Standing::Withdrawn}
            badges={html! {
                <span class={Badge { tone: standing.tone(), emphasis: BadgeEmphasis::Soft }}>{label}</span>
                if !can.is_empty() {
                    <label class={Pick}>
                        <input
                            id={PickId(id)}
                            type="checkbox"
                            name={f.offer_ids}
                            value={id}
                            aria-label={pick.as_str()}
                        >
                    </label>
                }
            }}
        >
            if let Some(subtitle) = &offer.item_subtitle {
                <p class={Muted}>{subtitle}</p>
            }
            <PrintingLine printing={offer.card_variant.as_deref()} said={offer.item_subtitle.as_deref()} lead={false} />
            <Tags summary={offer.product_summary.as_deref()} />
            <FactList>
                <Fact name={p.submitted_offers_price_each()} value={price(p, offer)} />
                <Fact name={p.submitted_offers_quantity()} value={&offer.quantity_requested.to_string()} />
                if let Some(rating) = &rating {
                    <Fact name={p.submitted_offers_seller()} value={rating} />
                }
                <Fact name={p.submitted_offers_updated()} value={&clock.day(&offer.updated_at)} />
            </FactList>
            if let Some(note) = standing.note(p, order.is_some()) {
                <p class={Note}>
                    {note}
                    if standing.automatic() {
                        " "
                        <a href={url::SubmittedOffer { id, place: OfferPlace::default() }.at(AutomaticPricesId)}>
                            {p.submitted_offers_see_automatic()}
                        </a>
                    }
                </p>
            }
            if standing == Standing::Accepted {
                <RecordActions>
                    if let Some(order) = order {
                        <a
                            class={outline()}
                            href={&order_href(order)}
                            aria-label={p.submitted_offers_open_order_for(&name).to_string()}
                        >
                            {p.submitted_offers_open_order()}
                        </a>
                    } else {
                        <a class={outline()} href={url::Purchases::default()}>{p.submitted_offers_view_purchases()}</a>
                    }
                </RecordActions>
            }
            if !can.is_empty() {
                <OfferActions p={p} id={id} title={&name} can={can} first={false} />
            }
        </RecordCard>
    }
}

/// An offer's Pause or Resume, and Withdraw, which asks first. They post in the form around them.
/// `first` is the page's main step, for an offer that waits on it.
#[component(css = SubmittedOffersPage)]
fn OfferActions<'a>(p: Pilot, id: &'a str, title: &'a str, can: &'static [&'static str], first: bool) -> impl Render {
    let f = LifecycleForm::FIELDS;
    html! {
        <RecordActions>
            for action in can {
                match *action {
                    "withdraw" => {
                        <button
                            class={ghost()}
                            type="button"
                            command="show-modal"
                            commandfor={WithdrawId(id)}
                            aria-label={p.submitted_offers_withdraw_for(title).to_string()}
                        >
                            {p.submitted_offers_withdraw()}
                        </button>
                        <dialog
                            id={WithdrawId(id)}
                            class={Dialog { size: DialogSize::Sm }}
                            aria-labelledby={WithdrawTitleId(id)}
                            aria-describedby={WithdrawTextId(id)}
                        >
                            <div class={DialogHeader {}}>
                                <h2 id={WithdrawTitleId(id)}>{p.submitted_offers_withdraw_title(title)}</h2>
                            </div>
                            <p id={WithdrawTextId(id)}>{p.submitted_offers_withdraw_about()}</p>
                            <div class={DialogFooter {}}>
                                <button class={ghost()} type="button" command="close" commandfor={WithdrawId(id)}>
                                    {p.submitted_offers_withdraw_keep()}
                                </button>
                                <button class={destructive()} type="submit" name={f.row} value={format!("withdraw:{id}")}>
                                    {p.submitted_offers_withdraw_confirm()}
                                </button>
                            </div>
                        </dialog>
                    }
                    "pause" => {
                        <button
                            class={outline()}
                            type="submit"
                            name={f.row}
                            value={format!("pause:{id}")}
                            aria-label={p.submitted_offers_pause_for(title).to_string()}
                        >
                            {p.submitted_offers_pause()}
                        </button>
                    }
                    _ => {
                        <button
                            class={if first { primary() } else { outline() }}
                            type="submit"
                            name={f.row}
                            value={format!("resume:{id}")}
                            aria-label={p.submitted_offers_resume_for(title).to_string()}
                        >
                            {p.submitted_offers_resume()}
                        </button>
                    }
                }
            }
        </RecordActions>
    }
}

/// How others rate the seller who accepted, for an accepted offer.
fn rating(p: Pilot, offer: &SubmittedOffer) -> Option<String> {
    if offer.status != "accepted" || offer.accepted_seller_account_id.is_none() {
        return None;
    }
    let count = offer.accepted_seller_review_count.unwrap_or(0);
    let rating = offer.accepted_seller_average_rating.as_deref().and_then(|r| r.parse::<f64>().ok()).filter(|r| r.is_finite());
    Some(match rating.filter(|_| count > 0) {
        Some(rating) => {
            p.submitted_offers_rating(pilot::SubmittedOffersRating { count, rating: &format!("{rating:.1}") }).to_string()
        }
        None => p.submitted_offers_unrated().to_owned(),
    })
}

/// What the change did, read first when the page comes back from one: a sentence for one offer, a
/// list for several.
#[component(css = SubmittedOffersPage)]
fn Outcomes<'a, T: Fn(&str) -> Option<String>>(p: Pilot, outcomes: &'a [LifecycleOutcome], title: T) -> impl Render {
    let count = |kind: &str| outcomes.iter().filter(|o| o.outcome == kind).count();
    let (changed, unchanged) = (count("changed"), count("unchanged"));
    let refused = outcomes.len() - changed - unchanged;
    let variant = match (changed, refused) {
        (_, 0) if changed > 0 => AlertVariant::Success,
        (_, 0) => AlertVariant::Info,
        (0, _) if unchanged == 0 => AlertVariant::Destructive,
        _ => AlertVariant::Warning,
    };
    // A closed lifecycle refuses the whole request, so it is said once.
    let closed = !outcomes.is_empty() && outcomes.iter().all(|o| o.code.as_deref() == Some("offer_lifecycle_closed"));
    let lines: Vec<String> = if closed {
        vec![p.submitted_offers_refused_closed().to_owned()]
    } else {
        outcomes.iter().map(|o| outcome_line(p, o, title(&o.offer_id).as_deref())).collect()
    };
    html! {
        <div class={Status} tabindex="-1" autofocus>
            <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
                match lines.as_slice() {
                    [line] => { <strong>{line}</strong> }
                    lines => {
                        <strong>
                            {p.submitted_offers_changed_some(pilot::SubmittedOffersChangedSome { changed, total: outcomes.len() })}
                        </strong>
                        <ul>
                            for line in lines {
                                <li>{line}</li>
                            }
                        </ul>
                    }
                }
            </Alert>
        </div>
    }
}

fn outcome_line(p: Pilot, outcome: &LifecycleOutcome, title: Option<&str>) -> String {
    let offer = title
        .map_or_else(|| p.submitted_offers_subject_unnamed().to_owned(), |title| p.submitted_offers_subject(title).to_string());
    let offer = offer.as_str();
    let status = outcome.status.as_deref().unwrap_or_default();
    match (outcome.outcome.as_str(), status, outcome.code.as_deref()) {
        ("changed", "submitted", _) => p.submitted_offers_now_open(offer).to_string(),
        ("changed", "paused", _) => p.submitted_offers_now_paused(offer).to_string(),
        ("changed", "withdrawn", _) => p.submitted_offers_now_withdrawn(offer).to_string(),
        ("unchanged", "submitted", _) => p.submitted_offers_already_open(offer).to_string(),
        ("unchanged", "paused", _) => p.submitted_offers_already_paused(offer).to_string(),
        ("unchanged", "withdrawn", _) => p.submitted_offers_already_withdrawn(offer).to_string(),
        (_, _, Some("not_found")) => p.submitted_offers_refused_missing(offer).to_string(),
        (_, _, Some("offer_transition_rejected")) => p.submitted_offers_refused_final(offer).to_string(),
        (_, _, Some("offer_conflict")) => p.submitted_offers_refused_conflict(offer).to_string(),
        (_, _, Some("history_incomplete")) => p.submitted_offers_refused_unreadable(offer).to_string(),
        (_, _, Some("offer_lifecycle_closed")) => p.submitted_offers_refused_closed().to_owned(),
        _ => p.submitted_offers_refused_unknown(offer).to_string(),
    }
}

/// One offer's page: where it stands and the next step, what was offered, and its automatic price.
#[component(css = SubmittedOffersPage)]
pub fn SubmittedOfferPage<'a>(p: Pilot, clock: Clock, screen: &'a OfferScreen) -> impl Render {
    let offer = &screen.offer;
    let (id, name) = (offer.offer_id.as_str(), item(offer));
    let standing = standing(&offer.status, screen.managed.as_deref(), offer.offers_away);
    let (heading, about) = match standing {
        Standing::Open => (p.submitted_offers_open_title(), p.submitted_offers_open_about()),
        Standing::Following => (p.submitted_offers_open_title(), p.submitted_offers_follows()),
        Standing::Away => (p.submitted_offers_away_title(), p.submitted_offers_away_about()),
        Standing::HeldPaused => (p.submitted_offers_hold_title(), p.submitted_offers_hold_paused()),
        Standing::HeldStopped => (p.submitted_offers_hold_title(), p.submitted_offers_hold_stopped()),
        Standing::Paused => (p.submitted_offers_paused_title(), p.submitted_offers_paused_about()),
        Standing::Accepted => (p.submitted_offers_accepted_title(), accepted_about(p, screen.order.is_some())),
        Standing::Withdrawn => (p.submitted_offers_withdrawn_title(), p.submitted_offers_withdrawn_about()),
        Standing::Other => (offer.status.as_str(), ""),
    };
    let can: &[&str] = if screen.change { actions(&offer.status) } else { &[] };
    let options = super::product_options::options_text(offer.product_summary.as_deref());
    let (total, rating) = (item_total(p, offer), rating(p, offer));
    let panel = || CardPanel { size: CardSize::Md, surface: CardSurface::Outline };
    html! {
        <header class={(HeadStack {}, OfferHead)}>
            <BackLink href={&url::SubmittedOffers::default().href()} label={p.submitted_offers_back()} />
            <h1 class={PageTitle {}}>{&offer.item_title}</h1>
            if let Some(subtitle) = &offer.item_subtitle {
                <p class={Muted}>{subtitle}</p>
            }
            <PrintingLine printing={offer.card_variant.as_deref()} said={offer.item_subtitle.as_deref()} lead={true} />
        </header>
        <LastWrite
            p={p}
            outcome={screen.refusal.map(|said| (AlertVariant::Destructive, said))}
            again={None}
            pending={None}
        />
        if let Some(outcomes) = &screen.outcomes {
            <Outcomes p={p} outcomes={outcomes} title={|of: &str| (of == id).then(|| name.clone())} />
        }
        <div class={Overview}>
            <section class={(panel(), Part)} aria-labelledby="offer-standing" data-standing={standing.hidden().then_some("held")}>
                <h2 id="offer-standing" class={PartTitle {}}>{heading}</h2>
                if !about.is_empty() {
                    <p>{about}</p>
                }
                if standing == Standing::Away && screen.time_away {
                    <p><a href={url::SellerListings::default()}>{p.submitted_offers_away_change()}</a></p>
                }
                if standing == Standing::Accepted {
                    <RecordActions>
                        if let Some(order) = &screen.order {
                            <a class={primary()} href={&order_href(order)}>{p.submitted_offers_open_order()}</a>
                        } else {
                            <a class={primary()} href={url::Purchases::default()}>{p.submitted_offers_view_purchases()}</a>
                        }
                    </RecordActions>
                }
                if !can.is_empty() {
                    <form method="post" action={url::SubmittedOffer { id, place: OfferPlace::default() }}>
                        <OfferActions p={p} id={id} title={&name} can={can} first={true} />
                    </form>
                }
            </section>
            <section class={(panel(), Part)} aria-labelledby="offer-facts">
                <h2 id="offer-facts" class={PartTitle {}}>{p.submitted_offers_what_offered()}</h2>
                <FactList>
                    <Fact name={p.submitted_offers_price_each()} value={price(p, offer)} />
                    <Fact name={p.submitted_offers_quantity()} value={&offer.quantity_requested.to_string()} />
                    if let Some(total) = &total {
                        <Fact name={p.submitted_offers_item_total()} value={html! { <NumericValue value={total} /> }} />
                    }
                    if let Some(options) = &options {
                        <Fact name={p.submitted_offers_options()} value={options} />
                    }
                    if let Some(rating) = &rating {
                        <Fact name={p.submitted_offers_seller()} value={rating} />
                    }
                    <Fact name={p.submitted_offers_updated()} value={&clock.day(&offer.updated_at)} />
                </FactList>
                <RecordActions>
                    <a
                        class={outline()}
                        href={url::Item { slug: &offer.catalog_catalog_item_id, state: Default::default(), after: Default::default() }}
                    >
                        {p.submitted_offers_view_item()}
                    </a>
                </RecordActions>
            </section>
        </div>
        <MarketFollowing
            p={p}
            following={&screen.following}
            offers={std::slice::from_ref(offer)}
            manage={screen.manage}
            on={On::Offer(id)}
        />
    }
}

/// An offer whose read has not caught up with the write the address follows: that it is being saved,
/// with the link that reads it again. The page also reads itself again in 2 s.
#[component(css = SubmittedOffersPage)]
pub fn SubmittedOfferPreparing(p: Pilot, refresh: String) -> impl Render {
    let back = (url::SubmittedOffers::default().href(), p.submitted_offers_back());
    html! {
        <AccountHeader p={p} title={p.submitted_offers_preparing_title()} description="" back={Some(back)} />
        <div class={(CardPanel { size: CardSize::Md, surface: CardSurface::Outline }, Part)} role="status">
            <p>{p.submitted_offers_preparing_about()}</p>
            <RecordActions><a class={primary()} href={&refresh}>{p.submitted_offers_preparing_refresh()}</a></RecordActions>
        </div>
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::submitted_offers::ACTIONS;

    #[test]
    fn an_open_offer_says_when_its_automatic_price_keeps_sellers_from_accepting_it() {
        assert_eq!(standing("submitted", None, false), Standing::Open);
        assert_eq!(standing("submitted", Some("active"), false), Standing::Following);
        assert_eq!(standing("submitted", Some("paused"), false), Standing::HeldPaused);
        assert_eq!(standing("submitted", Some("stopped"), false), Standing::HeldStopped);
        // Being away hides every open offer; a stopped automatic price outlasts it, so it is said first.
        assert_eq!(standing("submitted", None, true), Standing::Away);
        assert_eq!(standing("submitted", Some("active"), true), Standing::Away);
        assert_eq!(standing("submitted", Some("stopped"), true), Standing::HeldStopped);
        assert_eq!(standing("paused", None, true), Standing::Paused);
        // An offer that is not open is what its own status says, whatever its automatic price does.
        assert_eq!(standing("paused", Some("active"), false), Standing::Paused);
        assert_eq!(standing("accepted", Some("stopped"), false), Standing::Accepted);
        assert!(ACTIONS.iter().all(|action| actions("submitted").contains(action) || actions("paused").contains(action)));
    }
}

//! The seller's offer matches (marketplace's `MarketplaceOfferMatchListPage` and
//! `MarketplaceOfferMatchDetailPage`): the list with its figures, the way to the Sell List and
//! each match's item, listing, best offer, how it compares with the seller's price, quantities and
//! actions; and an offer match's page with its overview, the fee terms accepting it would be priced
//! with, the shipping allowance and what happens next. A match from inventory (`InventoryOfferMatchAction`) has no
//! listing: its row and page show the inventory it could be filled from and link to Create listing
//! for the item at the offer's price, or say there is not enough stock.
//!
//! Every action is a form and works without JavaScript; the list is drawn again live. One column
//! on a phone, where a match's actions sit at the bottom of the screen on its page; a match's
//! facts sit beside it from 64rem.
use corten::{
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    callout::Callout,
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::{NumericValue, UnitValue},
    theme::gap_3,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        empty_state::EmptyState,
        stack::{Gap, Stack as KitStack},
        stats::{Stat, StatTone, Stats, StatsSurface},
    },
};

use super::{printing_line::PrintingLine, product_options::options};
use crate::{
    api::{AcceptanceTerms, OfferMatch, OfferMatches, segment},
    app::url,
    clock::Clock,
    offer_matches::{OfferForm, OfferScreen},
    printing::named,
    text::{OfferMatchesMsg, Pilot},
};

/// The parts a change to the account's offers draws again.
#[derive(Id)]
pub struct OfferSnapshotId;
#[derive(Id)]
pub struct OfferRowsId;

fn money(amount: &str, currency: Option<&str>, t: OfferMatchesMsg) -> String {
    match (platform::money::decimal(amount), currency.and_then(|c| Currency::parse(c.trim()))) {
        (Some(amount), Some(currency)) => t.money(amount, currency).to_string(),
        _ => amount.to_owned(),
    }
}

/// Basis points as a percentage with at most two decimals (`formatBpsPercent`).
fn bps(t: OfferMatchesMsg, bps: u32) -> String {
    t.percent(Decimal::new(i128::from(bps), 4), 2).to_string()
}

/// The offer's price against the listing's (`formatPriceGap`): below, over or meeting the ask.
/// The API sends the gap with two decimals, as marketplace shows it.
fn gap(t: OfferMatchesMsg, amount: &str) -> String {
    let amount = amount.trim();
    let (over, size) = match amount.strip_prefix('-') {
        Some(size) => (true, size),
        None => (false, amount.strip_prefix('+').unwrap_or(amount)),
    };
    if Decimal::parse(size).is_none() {
        return t.gap_unknown().to_owned();
    }
    if size.chars().all(|c| c == '0' || c == '.') {
        return t.gap_meets_ask().to_owned();
    }
    let usd = money(size, Some("USD"), t);
    if over { t.gap_over_ask(&usd).to_string() } else { t.gap_below_ask(&usd).to_string() }
}

/// That the account has as many open orders as its limit allows, on each page an offer is accepted
/// from: Ordering makes no order for a seller at the limit (`SellerListingList::reached_order_limit`).
#[component]
pub fn AtOrderLimit(p: Pilot, limit: Option<u64>) -> impl Render {
    html! {
        if let Some(limit) = limit {
            <div class={Callout::WARNING}>
                <p><strong>{p.offer_matches_limit_title()}</strong></p>
                <p>{p.offer_matches_limit(limit)}</p>
                <p>
                    <a
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                        href={url::SellerListings::default()}
                    >
                        {p.offer_matches_limit_change()}
                    </a>
                </p>
            </div>
        }
    }
}

/// Whether the seller can take it, in marketplace's order: listings off, a managed state, else
/// whether there is supply, and room for the order it would become.
fn readiness(t: OfferMatchesMsg, p: Pilot, offer: &OfferMatch, limit: Option<u64>) -> (String, BadgeTone) {
    if offer.seller_listing_availability_status == "unavailable" {
        (t.list_listings_unavailable().to_owned(), BadgeTone::Warning)
    } else if let Some(state) = offer.managed_status.as_deref() {
        (managed(t, state).to_owned(), BadgeTone::Warning)
    } else if offer.can_fulfill && limit.is_some() {
        (p.offer_matches_limit_badge().to_owned(), BadgeTone::Warning)
    } else if offer.can_fulfill {
        (t.list_can_fulfill().to_owned(), BadgeTone::Success)
    } else {
        (t.list_needs_supply().to_owned(), BadgeTone::Warning)
    }
}

/// An offer's status in the words the buyer's own offers use (`submittedOfferStatusLabel`).
fn status(t: OfferMatchesMsg, offer: &OfferMatch) -> &str {
    match offer.status.as_str() {
        "submitted" => t.status_submitted(),
        "paused" => t.status_paused(),
        "withdrawn" => t.status_withdrawn(),
        "accepted" => t.status_accepted(),
        other => other,
    }
}

/// What the offer pays for one item.
fn unit(t: OfferMatchesMsg, offer: &OfferMatch) -> String {
    money(&offer.price_amount, offer.price_currency_code.as_deref(), t)
}

/// The offer's price, for one item when the buyer asks for several.
fn price(t: OfferMatchesMsg, offer: &OfferMatch) -> String {
    let price = unit(t, offer);
    if offer.quantity_requested > 1 { t.list_price_each(&price).to_string() } else { price }
}

fn managed(t: OfferMatchesMsg, state: &str) -> &str {
    match state {
        "unavailable" => t.managed_unavailable(),
        "held" => t.managed_held(),
        "refresh_required" => t.managed_refresh_required(),
        other => other,
    }
}

fn buyer(offer: &OfferMatch) -> &str {
    offer.buyer_display_name.as_deref().unwrap_or(&offer.buyer_account_id)
}

/// Create listing with the inventory item and the offer's unit price (`inventoryMatchListingHref`).
fn inventory_listing_href(offer: &OfferMatch) -> String {
    let item = offer.inventory_item_id.as_deref().unwrap_or_default();
    format!("{}?inventoryItemId={}&recommendedPrice={}", url::NewListing.href(), segment(item), segment(&offer.price_amount))
}

/// List to fill this Offer, or that there is not enough stock to (`InventoryOfferMatchAction`);
/// nothing once the offer is no longer submitted. It leads on the offer's own page, not in a row.
#[component(css = OfferMatchesPage)]
fn InventoryAction<'a>(t: OfferMatchesMsg, offer: &'a OfferMatch, variant: ButtonVariant) -> impl Render {
    html! {
        if offer.status == "submitted" {
            if offer.inventory_available_quantity >= offer.quantity_requested {
                <a class={Button { variant, size: ButtonSize::Md }} href={&inventory_listing_href(offer)}>
                    {t.source_list_to_fill_offer()}
                </a>
            } else {
                <p class={Hint}>{t.source_not_enough_stock()}</p>
            }
        }
    }
}

/// The list. `limit` is the account's open order limit, once it is reached.
#[component(css)]
pub fn OfferMatchesPage<'a>(
    t: OfferMatchesMsg,
    p: Pilot,
    clock: Clock,
    matches: &'a OfferMatches,
    limit: Option<u64>,
) -> impl Render {
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <h1 class={PageTitle {}}>{t.list_offer_matches()}</h1>
                <p class={Muted}>{t.list_compare_best_offers_to_your_listing()}</p>
            </div>
            <p class={Actions}>
                <a
                    class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                    href={&crate::selling::sell_list_href("")}
                >
                    {t.list_review_checkout_sell_list()}
                </a>
                <a class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} href={url::SellerListings::default()}>
                    {t.list_view_listings()}
                </a>
            </p>
        </header>
        <Snapshot t={t} p={p} matches={matches} limit={limit} />
        <section class={Section} aria-labelledby="matches-title">
            <h2 id="matches-title" class={PartTitle {}}>{t.list_best_offer_matches()}</h2>
            <Rows t={t} p={p} clock={clock} matches={matches} limit={limit} />
        </section>
        // The snapshot and the rows again on each change to the account's offers
        // (`offer_matches::live`).
        <corten-live src={&clock.keep(url::OfferMatchesLive.href())}></corten-live>
    }
}

/// The parts of the list `<corten-live>` draws again.
pub fn offer_matches_live_parts<'a>(
    clock: Clock,
    t: OfferMatchesMsg,
    p: Pilot,
    matches: &'a OfferMatches,
    limit: Option<u64>,
) -> impl Render + 'a {
    html! {
        <Snapshot t={t} p={p} matches={matches} limit={limit} />
        <Rows t={t} p={p} clock={clock} matches={matches} limit={limit} />
    }
}

/// The offers' figures (`MarketplaceDashboardPanel`), and that listings are off or there is no room
/// for another order. The price and listings-off figures are the listings' matches only, since a
/// match from inventory has no ask.
#[component(css = OfferMatchesPage)]
fn Snapshot<'a>(t: OfferMatchesMsg, p: Pilot, matches: &'a OfferMatches, limit: Option<u64>) -> impl Patch {
    let items = &matches.items;
    let listed = || items.iter().filter(|o| !o.is_from_inventory());
    let ready = items.iter().filter(|o| o.can_fulfill && limit.is_none()).count();
    let at_ask = listed().filter(|o| o.offer_to_listing_price_bps >= 10_000).count();
    let best = listed().map(|o| o.offer_to_listing_price_bps).max().map_or_else(|| "\u{2013}".to_owned(), |best| bps(t, best));
    let count = |n: usize| t.number(u64::try_from(n).unwrap_or(u64::MAX)).to_string();
    let off = listed().any(|o| o.seller_listing_availability_status == "unavailable");
    html! {
        <div id={OfferSnapshotId} class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            if !items.is_empty() {
                <dl class={Stats { surface: StatsSurface::Cards }}>
                    <Stat label={t.list_active_matches()} value={count(items.len())} note="" tone={StatTone::Neutral} />
                    <Stat label={t.list_ready_to_accept()} value={count(ready)} note="" tone={StatTone::Neutral} />
                    <Stat label={t.list_at_or_above_ask()} value={count(at_ask)} note="" tone={StatTone::Neutral} />
                    <Stat label={t.list_best_match()} value={best} note={t.list_best_match_note()} tone={StatTone::Neutral} />
                </dl>
            }
            if off {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{t.list_listings_unavailable()}</strong>
                    <p>{t.list_turn_listings_on_before_accepting()}</p>
                </Alert>
            }
            if !items.is_empty() {
                <AtOrderLimit p={p} limit={limit} />
            }
        </div>
    }
}

/// The matches, or that there are none.
#[component(css = OfferMatchesPage)]
fn Rows<'a>(t: OfferMatchesMsg, p: Pilot, clock: Clock, matches: &'a OfferMatches, limit: Option<u64>) -> impl Patch {
    html! {
        <div id={OfferRowsId} class={(KitStack { gap: Gap::App }, gap_3(), Stack)}>
            if matches.items.is_empty() {
                <EmptyState title={t.list_no_offer_matches()}>
                    <p>{t.list_offer_matches_appear_here_when_submitted()}</p>
                </EmptyState>
            } else {
                <ul class={Matches}>
                    for offer in &matches.items {
                        <li class={Match}><MatchRow t={t} p={p} clock={clock} offer={offer} limit={limit} /></li>
                    }
                </ul>
            }
        </div>
    }
}

/// A match: the item, whether the seller can fill it, the listing or the inventory, the best offer,
/// how it compares with a listing's price, the quantities and the actions, each labelled, since a
/// phone shows them one under another. The status shows only once the offer is no longer open.
#[component(css = OfferMatchesPage)]
fn MatchRow<'a>(t: OfferMatchesMsg, p: Pilot, clock: Clock, offer: &'a OfferMatch, limit: Option<u64>) -> impl Render {
    let open = url::OfferMatch { id: &offer.offer_id };
    let submitted = offer.status == "submitted";
    let inventory = offer.is_from_inventory();
    let (ready, tone) = readiness(t, p, offer, limit);
    let available = if inventory { offer.inventory_available_quantity } else { offer.seller_available_quantity };
    let f = OfferForm::FIELDS;
    let (who, name) = (buyer(offer), named(&offer.item_title, offer.card_variant.as_deref()));
    html! {
        <div class={Main}>
            <p class={Strong}>
                <a href={&open} aria-label={(name != offer.item_title).then_some(name.as_str())}>{&offer.item_title}</a>
            </p>
            if let Some(subtitle) = &offer.item_subtitle {
                <p class={Hint}>{subtitle}</p>
            }
            <PrintingLine printing={offer.card_variant.as_deref()} said={offer.item_subtitle.as_deref()} lead={false} />
            if offer.product_summary.is_some() {
                <p class={Tags}>
                    for option in options(offer.product_summary.as_deref()) {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</span>
                    }
                </p>
            }
            <p class={Badges}>
                if !submitted {
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{status(t, offer)}</span>
                }
                if !inventory {
                    <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{ready}</span>
                } else if let Some(state) = offer.managed_status.as_deref() {
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>{managed(t, state)}</span>
                }
            </p>
        </div>
        <dl class={Lines}>
            <div>
                <dt>{t.list_your_listing()}</dt>
                <dd>
                    if inventory {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                            {t.source_from_inventory()}
                        </span>
                        <span class={Hint}>{t.source_inventory_quantity(offer.inventory_available_quantity)}</span>
                    } else {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                            {t.source_from_listing()}
                        </span>
                        <span class={Strong}>
                            <NumericValue
                                value={&money(&offer.listing_price_amount, Some(&offer.listing_price_currency_code), t)}
                            />
                        </span>
                        <span class={Hint}>
                            {t.list_listing_quantity(crate::text::offer_matches_msg::ListListingQuantity { visible: offer.listing_visible_quantity, cap: offer.listing_quantity_cap })}
                        </span>
                    }
                </dd>
            </div>
            <div>
                <dt>{t.list_best_offer()}</dt>
                <dd>
                    <span class={Strong}><UnitValue words={&price(t, offer)} figure={&unit(t, offer)} /></span>
                    <Buyer t={t} p={p} offer={offer} />
                </dd>
            </div>
            if !inventory {
                <div>
                    <dt>{t.list_offer_vs_ask()}</dt>
                    <dd>
                        <span
                            class={Badge { tone: if offer.offer_to_listing_price_bps >= 10_000 { BadgeTone::Success } else { BadgeTone::Primary }, emphasis: BadgeEmphasis::Soft }}
                        >
                            {bps(t, offer.offer_to_listing_price_bps)}
                        </span>
                        <span class={Hint}>{gap(t, &offer.offer_price_gap_amount)}</span>
                    </dd>
                </div>
            }
            <div>
                <dt>{t.list_quantity()}</dt>
                <dd>
                    <span>{t.list_requested_quantity(offer.quantity_requested)}</span>
                    <span class={Hint}>{t.list_available_quantity(available)}</span>
                </dd>
            </div>
            <div>
                <dt>{t.list_updated()}</dt>
                <dd>{clock.day(&offer.updated_at)}</dd>
            </div>
        </dl>
        if inventory {
            <div class={Row}>
                <InventoryAction t={t} offer={offer} variant={ButtonVariant::Outline} />
                <a
                    class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                    href={&open}
                    aria-label={p.offer_matches_open_for(crate::text::pilot::OfferMatchesOpenFor { buyer: who, title: &name }).to_string()}
                >
                    {t.list_open()}
                </a>
            </div>
        } else {
            <div class={Row}>
                <form method="post" action={&open}>
                    <input type="hidden" name={f.intent} value="add-selected-offer">
                    {SubmitKey::field(f.attempt_id)}
                    <button
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }}
                        type="submit"
                        disabled={!offer.can_fulfill || !submitted}
                        aria-label={p.offer_matches_add_for(crate::text::pilot::OfferMatchesAddFor { buyer: who, title: &name }).to_string()}
                    >
                        {t.list_add_to_sell_list()}
                    </button>
                </form>
                <a
                    class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                    href={&open}
                    aria-label={p.offer_matches_open_for(crate::text::pilot::OfferMatchesOpenFor { buyer: who, title: &name }).to_string()}
                >
                    {t.list_open()}
                </a>
                <form method="post" action={&open}>
                    <input type="hidden" name={f.intent} value="decline-offer">
                    {SubmitKey::field(f.attempt_id)}
                    <button
                        class={Button { variant: ButtonVariant::Ghost, size: ButtonSize::Md }}
                        type="submit"
                        disabled={!submitted}
                        aria-label={p.offer_matches_decline_for(crate::text::pilot::OfferMatchesDeclineFor { buyer: who, title: &name }).to_string()}
                    >
                        {t.list_decline()}
                    </button>
                </form>
            </div>
        }
    }
}

/// The buyer's name and rating (`AccountReputationSummary`): "New" with no reviews.
#[component(css = OfferMatchesPage)]
fn Buyer<'a>(t: OfferMatchesMsg, p: Pilot, offer: &'a OfferMatch) -> impl Render {
    let rating = offer.buyer_average_rating.as_deref().and_then(|r| r.parse::<f64>().ok()).filter(|r| r.is_finite());
    html! {
        <span class={Who}>
            <span class={Strong}>{buyer(offer)}</span>
            match rating.filter(|_| offer.buyer_review_count > 0) {
                Some(r) => {
                    <span
                        class={Hint}
                        role="img"
                        aria-label={p.offer_matches_rating(crate::text::pilot::OfferMatchesRating { rating: &format!("{r:.1}"), reviews: offer.buyer_review_count }).to_string()}
                    >
                        <span aria-hidden="true">"\u{2605} " {format!("{r:.1}")} " (" {offer.buyer_review_count} ")"</span>
                    </span>
                }
                None => { <span class={Hint} title={t.list_no_buyer_feedback_yet()}>{p.offer_matches_new_buyer()}</span> }
            }
        </span>
    }
}

/// An offer match's page: a listing's, or one from inventory, which the seller lists first.
#[component(css = OfferMatchesPage)]
pub fn OfferMatchPage<'a>(t: OfferMatchesMsg, p: Pilot, clock: Clock, screen: &'a OfferScreen) -> impl Render {
    html! {
        if screen.offer.is_from_inventory() {
            <InventoryMatchPage t={t} p={p} screen={screen} />
        } else {
            <ListingMatchPage t={t} p={p} clock={clock} screen={screen} />
        }
    }
}

/// A match from inventory's page (`InventoryOfferMatchDetailPage`): no listing to accept or
/// decline it against, so its one action is to list the item.
#[component(css = OfferMatchesPage)]
fn InventoryMatchPage<'a>(t: OfferMatchesMsg, p: Pilot, screen: &'a OfferScreen) -> impl Render {
    let offer = &screen.offer;
    let submitted = offer.status == "submitted";
    let label = |text: &'a str| text.trim_end_matches([':', ' ']);
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::OfferMatches::default().href()} label={t.detail_back_to_offer_matches()} />
                <h1 class={PageTitle {}}>{&offer.item_title}</h1>
                <p class={Muted}>{t.source_list_before_responding()}</p>
            </div>
        </header>
        <div class={Notes} role="status" aria-live="polite">
            if let Some(refusal) = &screen.refusal {
                <div class={Callout::DANGER} tabindex="-1">
                    <p>{refusal}</p>
                </div>
            }
        </div>
        if let Some(state) = offer.managed_status.as_deref() {
            <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}><p>{managed(t, state)}</p></Alert>
        }
        if submitted {
            <AtOrderLimit p={p} limit={screen.limit} />
        }
        <section class={Section} aria-labelledby="overview-title">
            <h2 id="overview-title" class={PartTitle {}}>{t.detail_offer_match_overview()}</h2>
            <div class={Card}>
                <p class={Badges}>
                    <span
                        class={Badge { tone: if submitted { BadgeTone::Primary } else { BadgeTone::Neutral }, emphasis: BadgeEmphasis::Soft }}
                    >
                        {status(t, offer)}
                    </span>
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                        {t.source_from_inventory()}
                    </span>
                </p>
                <p class={Big}><UnitValue words={&price(t, offer)} figure={&unit(t, offer)} /></p>
                if let Some(subtitle) = &offer.item_subtitle {
                    <p class={Muted}>{subtitle}</p>
                }
                <PrintingLine printing={offer.card_variant.as_deref()} said={offer.item_subtitle.as_deref()} lead={false} />
                if offer.product_summary.is_some() {
                    <p class={Tags}>
                        for option in options(offer.product_summary.as_deref()) {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</span>
                        }
                    </p>
                }
                <dl class={Facts}>
                    <div>
                        <dt>{label(t.detail_buyer())}</dt>
                        <dd><Buyer t={t} p={p} offer={offer} /></dd>
                    </div>
                    <div>
                        <dt>{label(t.detail_quantity_requested())}</dt>
                        <dd>{offer.quantity_requested}</dd>
                    </div>
                    <div>
                        <dt>{label(t.detail_active_supply_available())}</dt>
                        <dd>{offer.inventory_available_quantity}</dd>
                    </div>
                </dl>
                <div class={Actions}><InventoryAction t={t} offer={offer} variant={ButtonVariant::Primary} /></div>
            </div>
        </section>
    }
}

/// A listing's match's page.
#[component(css = OfferMatchesPage)]
fn ListingMatchPage<'a>(t: OfferMatchesMsg, p: Pilot, clock: Clock, screen: &'a OfferScreen) -> impl Render {
    let offer = &screen.offer;
    let submitted = offer.status == "submitted";
    let (ready, tone) = readiness(t, p, offer, screen.limit);
    let offer_price = price(t, offer);
    let listing_price = money(&offer.listing_price_amount, Some(&offer.listing_price_currency_code), t);
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::OfferMatches::default().href()} label={t.detail_back_to_offer_matches()} />
                <h1 class={PageTitle {}}>{&offer.item_title}</h1>
                <p class={Muted}>{t.detail_review_an_offer_match_that_matches()}</p>
            </div>
        </header>
        <div class={Notes} role="status" aria-live="polite">
            if let Some(refusal) = &screen.refusal {
                <div class={Callout::DANGER} tabindex="-1">
                    <p>{refusal}</p>
                </div>
            }
        </div>
        if let Some(state) = offer.managed_status.as_deref() {
            <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}><p>{managed(t, state)}</p></Alert>
        }
        if submitted {
            <AtOrderLimit p={p} limit={screen.limit} />
        }
        if offer.seller_listing_availability_status == "unavailable" {
            <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                <strong>{t.detail_listings_unavailable()}</strong>
                <p>{t.detail_turn_listings_on_before_accepting()}</p>
            </Alert>
        }
        <section class={Section} aria-labelledby="overview-title">
            <h2 id="overview-title" class={PartTitle {}}>{t.detail_offer_match_overview()}</h2>
            <div class={Overview}>
                <div class={Card}>
                    <p class={Badges}>
                        <span
                            class={Badge { tone: if submitted { BadgeTone::Primary } else { BadgeTone::Neutral }, emphasis: BadgeEmphasis::Soft }}
                        >
                            {status(t, offer)}
                        </span>
                        <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>{ready}</span>
                    </p>
                    <p class={Big}><UnitValue words={&price(t, offer)} figure={&unit(t, offer)} /></p>
                    <p class={Muted}>
                        {t.detail_offer_is_percentage_of_ask(crate::text::offer_matches_msg::DetailOfferIsPercentageOfAsk { percentage: &bps(t, offer.offer_to_listing_price_bps), gap: &gap(t, &offer.offer_price_gap_amount) })}
                    </p>
                    if let Some(subtitle) = &offer.item_subtitle {
                        <p class={Muted}>{subtitle}</p>
                    }
                    <PrintingLine
                        printing={offer.card_variant.as_deref()}
                        said={offer.item_subtitle.as_deref()}
                        lead={false}
                    />
                    if offer.product_summary.is_some() {
                        <p class={Tags}>
                            for option in options(offer.product_summary.as_deref()) {
                                <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</span>
                            }
                        </p>
                    }
                    <dl class={Facts}>
                        <div>
                            <dt>{t.detail_buyer().trim_end_matches([':', ' '])}</dt>
                            <dd><Buyer t={t} p={p} offer={offer} /></dd>
                        </div>
                        <div>
                            <dt>{t.detail_listing_price().trim_end_matches([':', ' '])}</dt>
                            <dd><NumericValue value={&listing_price} /></dd>
                        </div>
                        <div>
                            <dt>{t.detail_quantity_requested().trim_end_matches([':', ' '])}</dt>
                            <dd>{offer.quantity_requested}</dd>
                        </div>
                        <div>
                            <dt>{t.detail_active_supply_available().trim_end_matches([':', ' '])}</dt>
                            <dd>{offer.seller_available_quantity}</dd>
                        </div>
                    </dl>
                </div>
                if let Some(terms) = &screen.terms {
                    <Terms t={t} p={p} clock={clock} terms={terms} offer={offer} />
                }
                if let Some(rate) = screen.terms.as_ref().and_then(|terms| terms.shipping_allowance_percentage_bps) {
                    <div class={Card}>
                        <h3 class={PartTitle {}}>{t.detail_seller_shipping_allowance()}</h3>
                        <p class={Muted}>{t.detail_accepting_this_offer_earns_percentage_toward_shipping(&bps(t, rate))}</p>
                    </div>
                }
                <Next t={t} p={p} offer={offer} limit={screen.limit} />
            </div>
            if submitted {
                <OfferActions t={t} offer={offer} price={&offer_price} ready={&ready} />
            }
        </section>
    }
}

/// Add to Sell List, where the seller reviews the fees and accepts it, and Decline: after the overview from 48rem, at the bottom of the screen on a phone
/// for the whole page.
#[component(css = OfferMatchesPage)]
fn OfferActions<'a>(t: OfferMatchesMsg, offer: &'a OfferMatch, price: &'a str, ready: &'a str) -> impl Render {
    let f = OfferForm::FIELDS;
    html! {
        <div class={Bar}>
            <p class={Total}><span class={Strong}>{price}</span> <span class={Hint}>{ready}</span></p>
            <div class={Actions}>
                <form method="post">
                    <input type="hidden" name={f.intent} value="add-selected-offer">
                    {SubmitKey::field(f.attempt_id)}
                    <button
                        class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }}
                        type="submit"
                        disabled={!offer.can_fulfill}
                    >
                        {t.detail_add_to_sell_list()}
                    </button>
                </form>
                // Marketplace's Decline here is off while the seller cannot fulfill the offer, which is
                // when declining it matters most; the list's is not, and the pilot follows the list.
                <form method="post">
                    <input type="hidden" name={f.intent} value="decline-offer">
                    {SubmitKey::field(f.attempt_id)}
                    <button class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Md }} type="submit">
                        {t.detail_decline()}
                    </button>
                </form>
            </div>
        </div>
    }
}

/// What accepting it would be priced with (`PriceBreakdown`).
#[component(css = OfferMatchesPage)]
fn Terms<'a>(t: OfferMatchesMsg, p: Pilot, clock: Clock, terms: &'a AcceptanceTerms, offer: &'a OfferMatch) -> impl Render {
    let usd = |amount: Option<&str>| amount.map(|a| money(a, Some("USD"), t)).unwrap_or_default();
    let label = |text: &'a str| text.trim_end_matches([':', ' ']);
    html! {
        <div class={Card}>
            <h3 class={PartTitle {}}>{t.detail_payout_title()}</h3>
            <dl class={Facts}>
                <div>
                    <dt>{label(t.detail_offer_price())}</dt>
                    <dd><UnitValue words={&price(t, offer)} figure={&unit(t, offer)} /></dd>
                </div>
                <div>
                    <dt>{label(t.detail_marketplace_fee())}</dt>
                    <dd><NumericValue value={&usd(terms.marketplace_sales_fee_unit_amount.as_deref())} /></dd>
                </div>
                if terms.agreement_id.is_some() {
                    <div>
                        <dt>{label(t.detail_terms_source())}</dt>
                        <dd>{p.offer_matches_seller_terms()}</dd>
                    </div>
                }
                <div class={Sum}>
                    <dt>{label(t.detail_seller_net())}</dt>
                    <dd><NumericValue value={&usd(terms.seller_net_unit_amount.as_deref())} /></dd>
                </div>
            </dl>
            <p class={Hint}>{t.detail_payout_basis()}</p>
            if let Some(at) = terms.resolved_at.as_deref().and_then(|at| clock.known_moment(at)) {
                <p class={Hint}>{t.detail_quote_time(&at).to_string()}</p>
            }
        </div>
    }
}

/// What happens next (`MarketplaceStatusTimeline`): nothing once it is accepted, else how to accept
/// it or what stands in the way.
#[component(css = OfferMatchesPage)]
fn Next<'a>(t: OfferMatchesMsg, p: Pilot, offer: &'a OfferMatch, limit: Option<u64>) -> impl Render {
    let words = match offer.status.as_str() {
        "accepted" => t.detail_this_offer_match_has_already_been(),
        "submitted" if offer.can_fulfill && limit.is_some() => p.offer_matches_limit_next(),
        "submitted" if offer.can_fulfill => t.detail_accept_this_match_to_create_the_sale(),
        "submitted" => t.detail_add_enough_available_supply_before_accepting(),
        _ => t.detail_no_longer_open(),
    };
    html! {
        <div class={Card}>
            <h3 class={PartTitle {}}>{t.detail_next_title()}</h3>
            <p class={Muted}>{words}</p>
        </div>
    }
}

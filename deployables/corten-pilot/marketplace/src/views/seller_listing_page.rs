//! The seller's listing page: what came of the last change, whether the listing is on sale and what
//! it still needs, its price, fees and quantity in one panel, the forms that change them, its photos
//! and its price history.
//!
//! The page leads with the listing's status and offers only what applies to it: Publish once nothing
//! is missing, Pause while it is on sale, Withdraw (which asks first in a dialog its button opens,
//! `command="show-modal"`) until it is withdrawn. Every action is a form and works without
//! JavaScript. After a change that applied, or one Marketplace refused, the forms are ready for the
//! next change (`ListingScreen::settled`); while one is not confirmed they are off.
//!
//! One column, mobile first; from 64rem the panel sits beside the rest.
use corten::{
    SubmitKey,
    form::Within,
    i18n::{Currency, Decimal},
    prelude::*,
};
use platform::{
    buttons::{destructive, outline, primary},
    heading::{BackLink, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::MoneyDisplay,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        dialog::{Dialog, DialogFooter, DialogHeader, DialogSize},
        field::Field,
        input::Input,
        missing_picture::MissingPicture,
        select::Select,
    },
};

use super::{
    Fold, on_public,
    photo_checks::{PhotoChecks, view},
    printing_line::PrintingLine,
    product_options::options,
    product_picture, srcset_on_marketplace,
    take_home_line::TakeHomeLine,
};
use crate::{
    api::{CatalogPicture, FeeHistoryEntry, GalleryImage, ListingPhoto, RecoveryPhase, SellerListing, TermsPreview},
    app::url,
    clock::Clock,
    listing_new::PICTURES,
    seller_listing::{ListingForm, ListingScreen, Place},
    text::{ListingRecoveryMsg, Pilot, SellerListingMsg, SellerListingsMsg, pilot},
    views::ListingRecoveryNotice,
};

/// The price form.
#[derive(Id, Clone, Copy)]
pub struct PriceFormId;
/// The quantity form.
#[derive(Id, Clone, Copy)]
pub struct QuantityFormId;
/// The buyer limits form.
#[derive(Id, Clone, Copy)]
pub struct LimitsFormId;
/// A graded draft's certification number form.
#[derive(Id, Clone, Copy)]
pub struct CertificationFormId;
/// The photos' section, which a listing missing one links to.
#[derive(Id)]
pub struct ListingPhotosId;
/// Withdraw's confirmation.
#[derive(Id)]
pub struct WithdrawDialogId;
/// A photo's description.
#[derive(Id)]
pub struct AltTextId<'a>(pub &'a str);
/// Its refusal.
#[derive(Id)]
pub struct AltTextErrorId<'a>(pub &'a str);

/// Why a photo can't show the view chosen for it, in the form that says what several show.
#[derive(Id)]
pub struct PhotoViewErrorId<'a>(pub &'a str);

const fn small() -> Button {
    Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }
}

/// Where the page's forms post: the page, naming the change it names while that is not settled.
fn here<'a>(id: &'a str, screen: &ListingScreen) -> url::SellerListing<'a> {
    url::SellerListing { id, place: screen.place() }
}

/// Where the photo uploads post.
fn photos_at<'a>(id: &'a str, screen: &ListingScreen) -> url::SellerListingPhotos<'a> {
    url::SellerListingPhotos { id, place: screen.place() }
}

/// An amount in its currency, or nothing without both.
fn money(t: SellerListingMsg, amount: Option<&str>, currency: Option<&str>) -> Option<String> {
    let amount = amount.and_then(platform::money::decimal)?;
    let currency = Currency::parse(currency?.trim())?;
    Some(t.money(amount, currency).to_string())
}

/// A rate in basis points as a percentage.
fn percent(t: SellerListingMsg, bps: u32) -> String {
    t.percent(Decimal::new(i128::from(bps), 4), 2).to_string()
}

/// Whose fees priced the listing.
fn terms(p: Pilot, agreement: Option<&str>, schedule: Option<&str>) -> Option<&'static str> {
    match (agreement, schedule) {
        (Some(_), _) => Some(p.seller_listing_terms_seller()),
        (None, Some(_)) => Some(p.seller_listing_terms_standard()),
        (None, None) => None,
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

fn language(t: SellerListingMsg, code: &str) -> &str {
    match code.trim().to_ascii_lowercase().as_str() {
        "en" => t.language_en(),
        "ja" => t.language_ja(),
        _ => code.trim(),
    }
}

/// How many are for sale: everything in stock, or the number set.
fn quantity(p: Pilot, l: &SellerListing) -> String {
    if l.sold_out() {
        p.seller_listings_all_sold().to_owned()
    } else if l.offers_all_stock() {
        p.seller_listings_all_in_stock().to_owned()
    } else {
        l.quantity_cap.to_string()
    }
}

/// The limits set, or that there are none.
fn limits(p: Pilot, l: &SellerListing) -> String {
    let set: Vec<String> = [
        l.max_units_per_order.map(|n| p.listing_page_limit_order(n).to_string()),
        l.max_units_per_day.map(|n| p.listing_page_limit_day(n).to_string()),
        l.max_units_per_customer_account.map(|n| p.listing_page_limit_buyer(n).to_string()),
    ]
    .into_iter()
    .flatten()
    .collect();
    if set.is_empty() { p.listing_page_no_limits().to_owned() } else { set.join(", ") }
}

/// The page. `manage` is whether this person may change the listing.
#[component(css)]
#[allow(clippy::too_many_arguments)]
pub fn SellerListingPage<'a>(
    t: SellerListingMsg,
    p: Pilot,
    clock: Clock,
    r: ListingRecoveryMsg,
    s: SellerListingsMsg,
    id: &'a str,
    screen: &'a ListingScreen,
    manage: bool,
) -> impl Render {
    let l = &screen.listing;
    let title = l.item_title.as_deref().unwrap_or(&l.catalog_catalog_item_id);
    let editable = manage && l.status != "withdrawn";
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&url::SellerListings::default().href()} label={t.page_back_to_listings()} />
                <h1 class={PageTitle {}}>{title}</h1>
                if let Some(subtitle) = &l.item_subtitle {
                    <p class={Muted}>{subtitle}</p>
                }
                <PrintingLine printing={l.card_variant.as_deref()} said={l.item_subtitle.as_deref()} lead={true} />
                <p class={Badges}>
                    for option in options(l.product_summary.as_deref()) {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{option}</span>
                    }
                    if let Some(code) = &l.item_language_code {
                        <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{language(t, code)}</span>
                    }
                </p>
            </div>
        </header>
        <Said t={t} p={p} r={r} id={id} screen={screen} />
        <div class={Columns}>
            <section class={Part} aria-labelledby="listing-status">
                <Status p={p} screen={screen} manage={manage} />
                // A graded card's number can be set until its first publish, so every graded draft offers it.
                if editable && l.status == "draft" && l.graded_card.is_some() {
                    <Certification t={t} s={s} id={id} screen={screen} />
                }
                if editable {
                    <Actions p={p} id={id} screen={screen} />
                }
            </section>
            <Summary t={t} p={p} clock={clock} listing={l} />
            if editable && !l.channel_only() {
                <div class={Part}><Changes t={t} p={p} id={id} screen={screen} /></div>
            }
            <Photos t={t} p={p} id={id} screen={screen} editable={editable} />
            <FeeHistory t={t} p={p} clock={clock} listing={l} fees={&screen.fees} />
        </div>
    }
}

/// What came of the last change: that it is saved, why it was refused, or, while it is not
/// confirmed, the notice that reads it back.
#[component(css = SellerListingPage)]
fn Said<'a>(t: SellerListingMsg, p: Pilot, r: ListingRecoveryMsg, id: &'a str, screen: &'a ListingScreen) -> impl Render {
    let e = &screen.edits;
    let open = screen.recovery.as_ref().filter(|_| !screen.settled());
    let photos = screen.listing.active_photos();
    let refused_photo = e.photo_refused.as_ref().and_then(|id| photos.iter().position(|photo| photo.photo_id == *id));
    let (here, clear) = (here(id, screen).href(), url::SellerListing { id, place: Place::default() }.href());
    let saved = screen.recovery.as_ref().filter(|r| screen.settled() && r.phase == RecoveryPhase::Succeeded).map(|r| {
        match r.identity.as_ref().map(|change| change.mutation_kind.as_str()) {
            Some("listing.publish") => p.listing_page_saved_publish(),
            Some("listing.pause") => p.listing_page_saved_pause(),
            Some("listing.withdraw") => p.listing_page_saved_withdraw(),
            Some("listing.update-price") => p.listing_page_saved_price(),
            Some("listing.update-quantity") => p.listing_page_saved_quantity(),
            Some("listing.update-purchase-limits") => p.listing_page_saved_limits(),
            _ => p.listing_page_saved(),
        }
    });
    html! {
        <div class={Notes} role="status" aria-live="polite">
            if let Some(recovery) = open {
                <ListingRecoveryNotice t={r} recovery={recovery} names={&[]} here={&here} clear={Some(clear.as_str())} />
            }
            if let Some(saved) = saved {
                <Alert variant={AlertVariant::Success} emphasis={AlertEmphasis::Soft}><strong>{saved}</strong></Alert>
            }
            if screen.unsent() {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.listing_page_unsent_title()}</strong>
                    <p>
                        {p.listing_page_unsent()}
                        if e.photos_lost {
                            " " {p.seller_listing_photos_again()}
                        }
                    </p>
                </Alert>
            }
            if let Some(refused) = &e.alt_text {
                <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.listing_page_text_refused_title()}</strong>
                    <p>{&refused.message}</p>
                    <p>
                        {t.recovery_draft_kept()} " "
                        <a href={AltTextId(&refused.photo).fragment()}>{p.listing_page_photo_text()}</a>
                    </p>
                </Alert>
            } else if e.refused || e.errors.form().is_some() {
                <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.listing_page_refused_title()}</strong>
                    <p>
                        if let Some(index) = refused_photo {
                            {p.listing_page_photo(index + 1)} ": "
                        }
                        {e.errors.form().unwrap_or(p.listing_page_refused())}
                        if e.photos_lost {
                            " " {p.seller_listing_photos_again()}
                        }
                    </p>
                </Alert>
            }
        </div>
    }
}

/// Why a listing is paused, which decides whether publishing it is the way back.
#[derive(Clone, Copy)]
enum Paused<'a> {
    Seller,
    /// Its stock no longer covers it, alone or together with the item's other listings. It returns by
    /// itself when stock is added; after a listing's quantity changes it has to be published.
    NoStock,
    /// Stock is back, and the named check keeps it paused.
    StockBack(&'a str),
    /// Its pricing policy had no prices to work from, and it returns with them.
    NoPrices,
    /// Chase Sets could not see another channel's orders, so it could have sold twice.
    ChannelUnseen,
    /// Chase Sets asks for photos it doesn't have. The seller's channels keep it.
    NoPhotos,
    /// Every unit offered has sold, and publishing is refused until there is a new quantity. That puts it
    /// back on sale unless the named reason keeps it paused too.
    Sold(Option<&'a str>),
    Unknown,
}

impl<'a> Paused<'a> {
    fn of(l: &'a crate::api::SellerListing) -> Option<Self> {
        (l.status == "paused").then_some(match (l.pause_reason.as_deref(), l.inventory_capacity_recovery_block.as_deref()) {
            (Some("seller"), _) => Self::Seller,
            (Some("inventory-capacity"), None) => Self::NoStock,
            (Some("inventory-capacity"), Some(block)) => Self::StockBack(block),
            (Some("policy-input-missing"), _) => Self::NoPrices,
            (Some("channel-inbound-dark"), _) => Self::ChannelUnseen,
            (Some("photos-missing"), _) => Self::NoPhotos,
            (Some("quantity-sold"), _) => Self::Sold(l.pause_reason_before_sold.as_deref()),
            _ => Self::Unknown,
        })
    }

    /// Publishing is the seller's next step, not a way around a pause that ends by itself.
    fn publish_next(self) -> bool {
        matches!(self, Self::Seller | Self::StockBack(_) | Self::NoPhotos)
    }
}

/// Why it is paused, how that ends and where to go for it.
#[component(css = SellerListingPage)]
fn PausedBecause<'a>(
    p: Pilot,
    listing: &'a crate::api::SellerListing,
    why: Paused<'a>,
    ready: bool,
    manage: bool,
) -> impl Render {
    html! {
        <p>
            {match why {
                Paused::Seller => p.listing_page_paused_seller(),
                Paused::NoStock => p.listing_page_paused_stock(),
                Paused::StockBack(_) => p.listing_page_paused_stock_back(),
                Paused::NoPrices => p.listing_page_paused_prices(),
                Paused::ChannelUnseen => p.listing_page_paused_channel(),
                Paused::NoPhotos if ready => p.listing_page_paused_photos_ready(),
                Paused::NoPhotos => p.listing_page_paused_photos(),
                Paused::Sold(Some("seller")) => p.listing_page_paused_sold_seller(),
                Paused::Sold(Some("channel-inbound-dark")) => p.listing_page_paused_sold_channel(),
                Paused::Sold(Some("policy-input-missing")) => p.listing_page_paused_sold_prices(),
                Paused::Sold(Some("photos-missing")) => p.listing_page_paused_sold_photos(),
                Paused::Sold(_) => p.listing_page_paused_sold(),
                Paused::Unknown => p.listing_page_paused(),
            }}
            if ready && why.publish_next() {
                " "
                {match why {
                    Paused::StockBack("seller-away") => p.listing_page_paused_away(),
                    Paused::StockBack("native-visibility-disabled") => p.listing_page_paused_visibility(),
                    _ => p.listing_page_paused_publish(),
                }}
            }
        </p>
        if manage && matches!(why, Paused::Sold(_)) {
            <p><a href={QuantityFormId.fragment()}>{p.listing_page_change_quantity()}</a></p>
        }
        match why {
            Paused::NoStock => {
                if let Some(id) = listing.inventory_item_id.as_deref() {
                    <p>
                        <a href={url::StockItem { id, place: Default::default(), check: Default::default() }}>
                            {p.listing_page_paused_stock_open()}
                        </a>
                    </p>
                }
            }
            Paused::StockBack("seller-away") => {
                <p><a href={url::SellerListings::default()}>{p.listing_page_paused_away_open()}</a></p>
            }
            Paused::NoPrices | Paused::Sold(Some("policy-input-missing")) => {
                <p><a href={url::Repricing::default()}>{p.listing_page_paused_prices_open()}</a></p>
            }
            Paused::ChannelUnseen | Paused::Sold(Some("channel-inbound-dark")) => {
                <p><a href={url::Channels::default()}>{p.listing_page_paused_channel_open()}</a></p>
            }
            _ => {}
        }
    }
}

/// Whether the listing is on sale, and what it needs before it can be.
#[component(css = SellerListingPage)]
fn Status<'a>(p: Pilot, screen: &'a ListingScreen, manage: bool) -> impl Render {
    let l = &screen.listing;
    let unshippable = l.product_measure_snapshot.is_none();
    let waiting = matches!(l.status.as_str(), "draft" | "paused");
    // What Publish needs says nothing about a listing Chase Sets never publishes.
    let elsewhere = l.channel_only() && l.status != "withdrawn";
    let missing = waiting && screen.incomplete() && !elsewhere;
    let paused = Paused::of(l).filter(|_| !elsewhere);
    let (variant, title) = match l.status.as_str() {
        _ if elsewhere => (AlertVariant::Neutral, p.listing_page_channel_only_title()),
        "active" if unshippable => (AlertVariant::Warning, p.listing_page_unshippable_title()),
        "active" if l.visible_quantity == Some(0) => (AlertVariant::Warning, p.listing_page_live_title()),
        "active" => (AlertVariant::Success, p.listing_page_live_title()),
        "paused" => (AlertVariant::Warning, p.listing_page_paused_title()),
        "withdrawn" => (AlertVariant::Neutral, p.listing_page_withdrawn_title()),
        "draft" => (AlertVariant::Info, p.listing_page_status_draft_title()),
        other => (AlertVariant::Neutral, status(p, other)),
    };
    let contact = on_public("/contact");
    html! {
        <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
            <h2 id="listing-status">{title}</h2>
            if let Some(why) = paused {
                <PausedBecause p={p} listing={l} why={why} ready={!missing} manage={manage} />
            }
            if missing {
                <p>{if paused.is_some() { p.listing_page_paused_needs() } else { p.listing_page_needs() }}</p>
                <ul class={Needs}>
                    if l.price_currency_code.is_none() {
                        <li><a href={PriceFormId.fragment()}>{p.listing_page_need_price()}</a></li>
                    }
                    if l.requires_certification() {
                        <li><a href={CertificationFormId.fragment()}>{p.listing_page_need_certification()}</a></li>
                    }
                    if l.evidence_readiness.needs_photos() {
                        <li><a href={ListingPhotosId.fragment()}>{p.listing_page_need_photos()}</a></li>
                    }
                    if l.evidence_readiness.needs_trust() {
                        <li>{p.listing_page_need_trust()}</li>
                    }
                    if unshippable {
                        <li>{p.listing_page_need_shipping()}</li>
                    }
                </ul>
            } else if paused.is_none() {
                <p>
                    match l.status.as_str() {
                        _ if elsewhere => { {p.listing_page_channel_only()} }
                        "active" if unshippable => { {p.listing_page_unshippable()} }
                        "active" => {
                            {match l.visible_quantity {
                                Some(0) => p.listing_page_live_none().to_owned(),
                                Some(count) => p.listing_page_live_count(count).to_string(),
                                None => p.listing_page_live().to_owned(),
                            }}
                        }
                        "withdrawn" => { {p.listing_page_withdrawn()} }
                        "draft" => { {p.listing_page_ready()} }
                        _ => {}
                    }
                </p>
            }
            if unshippable && !elsewhere && l.status != "withdrawn" {
                <p><a href={&contact}>{p.listing_page_support()}</a></p>
            }
            if manage && l.status == "withdrawn" {
                <p><a href={url::NewListing}>{p.listing_page_create()}</a></p>
            }
            if !manage {
                <p>{p.listing_page_read_only()}</p>
            }
        </Alert>
    }
}

/// Publish, Pause and Withdraw, each only while it applies.
#[component(css = SellerListingPage)]
fn Actions<'a>(p: Pilot, id: &'a str, screen: &'a ListingScreen) -> impl Render {
    let f = ListingForm::FIELDS;
    let l = &screen.listing;
    let off = screen.blocked();
    let paused = Paused::of(l);
    let publish = matches!(l.status.as_str(), "draft" | "paused") && !screen.incomplete() && !l.channel_only() && !l.sold_out();
    let next = paused.is_none_or(Paused::publish_next);
    let guidelines = on_public("/help/buying/community-guidelines-and-enforcement");
    let contact = on_public("/contact");
    html! {
        if publish {
            <p class={Hint}>
                {p.listing_page_public()}
                " "
                <a href={&guidelines}>{p.listing_page_guidelines()}</a>
                " · "
                <a href={&contact}>{p.listing_page_support()}</a>
            </p>
        }
        <div class={Row}>
            if publish {
                <form method="post" action={here(id, screen)}>
                    <input type="hidden" name={f.intent} value="publish">
                    {SubmitKey::field(f.attempt)}
                    if let Some(fingerprint) = screen.listed_fingerprint() {
                        <input type="hidden" name={f.fee_quote_fingerprint} value={fingerprint}>
                    }
                    <button class={if next { primary() } else { outline() }} type="submit" disabled={off}>
                        {p.listing_page_publish()}
                    </button>
                </form>
            }
            if l.status == "active" {
                <form method="post" action={here(id, screen)}>
                    <input type="hidden" name={f.intent} value="pause">
                    {SubmitKey::field(f.attempt)}
                    <button class={outline()} type="submit" disabled={off}>{p.listing_page_pause()}</button>
                </form>
            }
            <button class={outline()} type="button" command="show-modal" commandfor={WithdrawDialogId} disabled={off}>
                {p.listing_page_withdraw()}
            </button>
        </div>
        <dialog
            id={WithdrawDialogId}
            class={Dialog { size: DialogSize::Sm }}
            closedby="any"
            aria-labelledby="withdraw-title"
            aria-describedby="withdraw-text"
        >
            <div class={DialogHeader {}}><h2 id="withdraw-title">{p.listing_page_withdraw_ask()}</h2></div>
            <p id="withdraw-text">
                {if l.status == "active" { p.listing_page_withdraw_text() } else { p.listing_page_withdraw_text_unlisted() }}
            </p>
            <form method="post" action={here(id, screen)}>
                <input type="hidden" name={f.intent} value="withdraw">
                {SubmitKey::field(f.attempt)}
                <div class={DialogFooter {}}>
                    <button class={outline()} type="button" command="close" commandfor={WithdrawDialogId}>
                        {p.listing_page_withdraw_cancel()}
                    </button>
                    <button
                        class={destructive()}
                        type="submit"
                        disabled={off}
                    >
                        {p.listing_page_withdraw()}
                    </button>
                </div>
            </form>
        </dialog>
    }
}

/// A graded draft's certification number, which it needs before it can be published and may change
/// until then: the saved number fills the field, sent under the form's own attempt, and refused at its
/// field with what was typed kept.
#[component(css = SellerListingPage)]
fn Certification<'a>(t: SellerListingMsg, s: SellerListingsMsg, id: &'a str, screen: &'a ListingScreen) -> impl Render {
    let f = ListingForm::FIELDS;
    let l = &screen.listing;
    let e = screen.edits.errors.within(CertificationFormId);
    let saved = l.graded_card.as_ref().and_then(|g| g.certification_number.as_deref());
    let number = screen.edits.certification_number.as_deref().or(saved).unwrap_or_default();
    let hint = if l.requires_certification() { s.error_certification_number_required() } else { "" };
    html! {
        <form id={CertificationFormId} class={(Form, Boxed)} method="post" action={here(id, screen)}>
            <input type="hidden" name={f.intent} value="set-certification-number">
            {SubmitKey::field(f.attempt)}
            <Field
                id={e.id(f.certification_number)}
                label={t.page_certification_number()}
                hint={hint}
                error={e.message(f.certification_number)}
            >
                <input
                    class={Input {}}
                    type="text"
                    value={number}
                    autocomplete="off"
                    required
                    {..e.control(f.certification_number).hint()}
                >
            </Field>
            <p class={Row}>
                <button class={outline()} type="submit" disabled={screen.blocked()}>{t.page_save_certification_number()}</button>
            </p>
        </form>
    }
}

/// One fact of the panel.
#[component(css = SellerListingPage)]
fn Fact<'a, V: Render>(label: &'a str, value: V, note: Option<&'a str>) -> impl Render {
    html! {
        <div>
            <dt>{label}</dt>
            <dd>
                {value}
                if let Some(note) = note {
                    <span class={Note}>{note}</span>
                }
            </dd>
        </div>
    }
}

/// The listing's price and what it pays, how many are for sale, and where they ship from.
#[component(css = SellerListingPage)]
fn Summary<'a>(t: SellerListingMsg, p: Pilot, clock: Clock, listing: &'a SellerListing) -> impl Render {
    let l = listing;
    let currency = l.price_currency_code.as_deref();
    let or_not_set = |amount: Option<String>| {
        amount.map_or_else(|| MoneyDisplay::Fallback(p.listing_page_not_set().to_owned()), MoneyDisplay::Formatted)
    };
    let contribution = l
        .shipping_allowance_percentage_bps
        .filter(|bps| *bps > 0)
        .map(|bps| p.listing_page_contribution_text(&percent(t, bps)).to_string());
    let left = match (l.offers_all_stock(), l.status == "active") {
        _ if l.sold_out() => None,
        (true, true) => l.visible_quantity.map(|n| p.seller_listings_available(n).to_string()),
        (false, _) => l.left_in_stock().map(|n| p.seller_listings_left_in_stock(n).to_string()),
        (true, false) => None,
    };
    let place = l.storage_location_name.as_deref().filter(|name| !name.trim().is_empty());
    let code = l.ship_from_code.as_deref().filter(|code| !code.trim().is_empty());
    let fees = terms(p, l.terms_agreement_id.as_deref(), l.terms_schedule_id.as_deref());
    let set = l.terms_resolved_at.as_deref().map(|at| clock.moment(at));
    let net = money(t, l.seller_net_unit_amount.as_deref(), currency);
    // What a sale pays is explained only once there is an amount to explain.
    let priced = net.is_some();
    html! {
        <section class={Panel} aria-labelledby="listing-summary">
            <h2 id="listing-summary" class={PartTitle {}}>{p.listing_page_summary()}</h2>
            <dl class={Facts}>
                <Fact
                    label={p.listing_page_price()}
                    value={or_not_set(money(t, Some(&l.price_amount), currency))}
                    note={None}
                />
                <Fact
                    label={p.listing_page_sales_fee()}
                    value={or_not_set(money(t, l.marketplace_sales_fee_unit_amount.as_deref(), currency))}
                    note={None}
                />
                <div class={Total}>
                    <dt>{p.listing_page_you_get()}</dt>
                    <dd>
                        <strong>{or_not_set(net)}</strong>
                        if priced {
                            <span class={Note}>{p.listing_page_you_get_basis()}</span>
                        }
                    </dd>
                </div>
            </dl>
            if let Some(contribution) = contribution.as_deref().filter(|_| priced) {
                <p class={Hint}>{contribution}</p>
            }
            <dl class={(Facts, Rest)}>
                <Fact label={p.listing_page_quantity()} value={quantity(p, l)} note={left.as_deref()} />
                <Fact label={p.listing_page_limits()} value={limits(p, l)} note={None} />
                <Fact label={p.listing_page_location()} value={place.unwrap_or(p.listing_page_no_location())} note={code} />
                if let Some(graded) = &l.graded_card {
                    <Fact label={t.page_grading_company()} value={&graded.grading_company} note={None} />
                    <Fact label={t.page_grade()} value={&graded.grade} note={None} />
                    // A draft shows its number in its form, where the seller can change it.
                    if let Some(number) = graded.certification_number.as_deref().filter(|n| !n.is_empty() && l.status != "draft") {
                        <Fact label={t.page_certification_number()} value={number} note={None} />
                    }
                }
                if let Some(set) = &set {
                    <Fact label={p.listing_page_fees_set()} value={set} note={fees} />
                }
            </dl>
        </section>
    }
}

/// The forms that change the price, the quantity and the buyer limits, each folded until it is wanted.
#[component(css = SellerListingPage)]
fn Changes<'a>(t: SellerListingMsg, p: Pilot, id: &'a str, screen: &'a ListingScreen) -> impl Render {
    let f = ListingForm::FIELDS;
    let l = &screen.listing;
    let e = &screen.edits;
    let currency = screen.currency();
    let price = e.price_amount.as_deref().unwrap_or(&l.price_amount);
    let price_now = money(t, Some(&l.price_amount), l.price_currency_code.as_deref());
    // A refused quantity is answered with today's fee, which is for the units it would add.
    let added = e.quantity_cap.is_some();
    let price_open = e.price_amount.is_some() || (e.preview.is_some() && !added) || l.price_currency_code.is_none();
    let cap = e
        .quantity_cap
        .clone()
        .unwrap_or_else(|| if l.follows_stock || l.sold_out() { String::new() } else { l.quantity_cap.to_string() });
    let (pe, qe) = (e.errors.within(PriceFormId), e.errors.within(QuantityFormId));
    let (quantity_now, limits_now) = (quantity(p, l), limits(p, l));
    let quantity_hint = p.listing_page_quantity_hint();
    let quantity_open = e.quantity_cap.is_some() || l.sold_out();
    let amount = |amount: &Option<String>| money(t, amount.as_deref(), Some(currency));
    let adding = e.preview.as_ref().filter(|_| added).and_then(|quote| {
        let price = amount(&quote.basis_amount)?;
        let net = amount(&quote.seller_net_unit_amount)?;
        let fee = amount(&quote.marketplace_sales_fee_unit_amount)?;
        Some(p.listing_page_quote_added(pilot::ListingPageQuoteAdded { price: &price, net: &net, fee: &fee }).to_string())
    });
    html! {
        <Fold title={p.listing_page_change_price()} note={price_now.as_deref()} open={price_open}>
            <form id={PriceFormId} class={Form} method="post" action={here(id, screen)}>
                {SubmitKey::field(f.attempt)}
                if let Some(fingerprint) = screen.fingerprint() {
                    <input type="hidden" name={f.fee_quote_fingerprint} value={fingerprint}>
                }
                if l.price_currency_code.is_none() {
                    <p class={Hint}>{p.listing_page_currency_missing()}</p>
                }
                <div class={Pair}>
                    <Field id={pe.id(f.price_amount)} label={p.listing_page_price()} hint="" error={pe.message(f.price_amount)}>
                        <input
                            class={Input {}}
                            type="text"
                            value={price}
                            inputmode="decimal"
                            autocomplete="off"
                            required
                            {..pe.control(f.price_amount).hint()}
                        >
                    </Field>
                    <Field
                        id={pe.id(f.price_currency_code)}
                        label={p.listing_page_currency()}
                        hint={p.listing_page_currency_hint()}
                        error={pe.message(f.price_currency_code)}
                    >
                        <input
                            class={Input {}}
                            type="text"
                            value={currency}
                            minlength="3"
                            maxlength="3"
                            autocapitalize="characters"
                            autocomplete="off"
                            required
                            {..pe.control(f.price_currency_code).hint()}
                        >
                    </Field>
                </div>
                if let Some(preview) = e.preview.as_ref().filter(|_| !added) {
                    <PriceCheck t={t} p={p} preview={preview} currency={currency} />
                }
                <div class={Row}>
                    <button class={primary()} type="submit" name={f.intent} value="update-price" disabled={screen.blocked()}>
                        {p.listing_page_save_price()}
                    </button>
                    <button
                        class={outline()}
                        type="submit"
                        name={f.preview}
                        value="1"
                        formmethod="get"
                        disabled={screen.blocked()}
                    >
                        {p.listing_page_check_fees()}
                    </button>
                </div>
            </form>
        </Fold>
        <Fold title={p.listing_page_change_quantity()} note={Some(quantity_now.as_str())} open={quantity_open}>
            <form id={QuantityFormId} class={Form} method="post" action={here(id, screen)}>
                <input type="hidden" name={f.intent} value="update-quantity-cap">
                {SubmitKey::field(f.attempt)}
                if let Some(fingerprint) = screen.listed_fingerprint() {
                    <input type="hidden" name={f.fee_quote_fingerprint} value={fingerprint}>
                }
                <Field
                    id={qe.id(f.quantity_cap)}
                    label={p.listing_page_quantity_label()}
                    hint={quantity_hint}
                    error={qe.message(f.quantity_cap)}
                >
                    <input
                        class={Input {}}
                        type="number"
                        value={&cap}
                        min="1"
                        step="1"
                        inputmode="numeric"
                        placeholder={p.seller_listings_all_in_stock()}
                        {..qe.control(f.quantity_cap).hint()}
                    >
                </Field>
                if let Some(adding) = adding.as_deref() {
                    <p class={Hint}>{adding}</p>
                }
                <p class={Row}>
                    <button class={primary()} type="submit" disabled={screen.blocked()}>{p.listing_page_save_quantity()}</button>
                </p>
            </form>
        </Fold>
        <Fold title={p.listing_page_change_limits()} note={Some(limits_now.as_str())} open={e.limits.is_some()}>
            <Limits p={p} id={id} screen={screen} />
        </Fold>
    }
}

/// What saving the checked price gives: each unit keeps the fee it was listed with, so a listing with
/// units from different times can pay different amounts. Says what today's fee is when it is lower.
#[component(css = SellerListingPage)]
fn PriceCheck<'a>(t: SellerListingMsg, p: Pilot, preview: &'a TermsPreview, currency: &'a str) -> impl Render {
    let amount = |amount: Option<&str>| money(t, amount, Some(currency));
    let price = amount(preview.basis_amount.as_deref());
    let today = preview.marketplace_sales_fee_unit_amount.as_deref();
    let units = preview.listing_units.as_slice();
    let (net, fee) = match units {
        [only] => (Some(only.seller_net_unit_amount.as_str()), Some(only.marketplace_sales_fee_unit_amount.as_str())),
        [] => (preview.seller_net_unit_amount.as_deref(), today),
        // Said for each below, or not at all.
        _ => (None, None),
    };
    let mixed: Option<Vec<String>> = (units.len() > 1)
        .then(|| {
            units
                .iter()
                .map(|same| {
                    let net = amount(Some(&same.seller_net_unit_amount))?;
                    let fee = amount(Some(&same.marketplace_sales_fee_unit_amount))?;
                    let words = pilot::ListingPageQuoteUnits { net: &net, count: same.unit_count, fee: &fee };
                    Some(p.listing_page_quote_units(words).to_string())
                })
                .collect()
        })
        .flatten();
    let cents = |fee: &str| platform::money::cents(fee);
    let lower = today.filter(|today| {
        let now = cents(today);
        now.is_some() && units.iter().any(|same| cents(&same.marketplace_sales_fee_unit_amount) > now)
    });
    html! {
        if let (Some(mixed), Some(price)) = (&mixed, price.as_deref()) {
            <p class={Strong}>{p.listing_page_quote_mixed(price)}</p>
            <ul class={Needs}>
                for line in mixed {
                    <li>{line}</li>
                }
            </ul>
        } else {
            <TakeHomeLine p={p} price={price.as_deref()} net={amount(net).as_deref()} fee={amount(fee).as_deref()} />
        }
        if let Some(today) = amount(lower).as_deref() {
            <p class={Hint}>{p.listing_page_quote_keeps_fee(today)}</p>
        }
    }
}

/// The buyer limits' form.
#[component(css = SellerListingPage)]
fn Limits<'a>(p: Pilot, id: &'a str, screen: &'a ListingScreen) -> impl Render {
    let f = ListingForm::FIELDS;
    let l = &screen.listing;
    let limit = |n: Option<u64>| n.map(|n| n.to_string()).unwrap_or_default();
    let [per_order, per_day, per_buyer] =
        screen.edits.limits.clone().unwrap_or_else(|| {
            [limit(l.max_units_per_order), limit(l.max_units_per_day), limit(l.max_units_per_customer_account)]
        });
    let e = screen.edits.errors.within(LimitsFormId);
    html! {
        <form id={LimitsFormId} class={Form} method="post" action={here(id, screen)}>
            <input type="hidden" name={f.intent} value="update-purchase-limits">
            {SubmitKey::field(f.attempt)}
            <p class={Hint}>{p.listing_page_limits_hint()}</p>
            <div class={Pair}>
                <Limit label={p.listing_page_per_order()} name={f.max_units_per_order} value={&per_order} errors={&e} />
                <Limit label={p.listing_page_per_day()} name={f.max_units_per_day} value={&per_day} errors={&e} />
                <Limit
                    label={p.listing_page_per_buyer()}
                    name={f.max_units_per_customer_account}
                    value={&per_buyer}
                    errors={&e}
                />
            </div>
            <p class={Row}>
                <button class={primary()} type="submit" disabled={screen.blocked()}>{p.listing_page_save_limits()}</button>
            </p>
        </form>
    }
}

#[component(css = SellerListingPage)]
fn Limit<'a>(label: &'a str, name: FieldName<String>, value: &'a str, errors: &'a Within<'a, LimitsFormId>) -> impl Render {
    html! {
        <Field id={errors.id(name)} label={label} hint="" error={errors.message(name)}>
            <input
                class={Input {}}
                type="number"
                value={value}
                min="1"
                step="1"
                inputmode="numeric"
                {..errors.control(name).hint()}
            >
        </Field>
    }
}

/// The photos: which are still needed, the ones buyers see, and, before the listing is on sale, the
/// forms that add and change them. A listing that needs none says they are optional, not unwanted.
/// With none to show, the catalog's picture, which says it is not one.
#[component(css = SellerListingPage)]
fn Photos<'a>(t: SellerListingMsg, p: Pilot, id: &'a str, screen: &'a ListingScreen, editable: bool) -> impl Render {
    let f = ListingForm::FIELDS;
    let l = &screen.listing;
    let readiness = &l.evidence_readiness;
    let photos = l.active_photos();
    let ids: Vec<&str> = photos.iter().map(|photo| photo.photo_id.as_str()).collect();
    let forms = editable && matches!(l.status.as_str(), "draft" | "paused");
    let gallery: Vec<&GalleryImage> = readiness.public_gallery.iter().filter(|image| !image.assets.is_empty()).collect();
    html! {
        <section id={ListingPhotosId} class={Part} aria-labelledby="photos-heading">
            <h2 id="photos-heading" class={PartTitle {}}>{p.listing_page_photos()}</h2>
            if l.status != "withdrawn" && !l.channel_only() {
                <PhotoChecks p={p} coverage={&readiness.coverage} requirements={&readiness.requirements} />
            }
            if forms {
                <NamePhotos p={p} id={id} screen={screen} photos={&photos} />
                if photos.is_empty() && !readiness.needs_photos() && !l.channel_only() {
                    <div>
                        <p class={Strong}>{t.evidence_ready_title()}</p>
                        <p class={Hint}>{t.evidence_ready_description()}</p>
                    </div>
                }
                if !photos.is_empty() {
                    <ul class={Cards}>
                        for (index, photo) in photos.iter().enumerate() {
                            <li class={Card}>
                                <PhotoCard p={p} id={id} screen={screen} photo={photo} index={index} ids={&ids} />
                            </li>
                        }
                    </ul>
                }
                <form class={(Form, Drop)} method="post" action={photos_at(id, screen)} enctype="multipart/form-data">
                    <input type="hidden" name={f.intent} value="add-photos">
                    <label class={File}>
                        <span class={Strong}>{p.listing_page_add_photos()}</span>
                        <span class={Hint}>{p.listing_page_add_photos_hint()}</span>
                        <input type="file" name={f.evidence} accept={PICTURES} multiple required>
                    </label>
                    <p class={Row}>
                        <button class={outline()} type="submit" disabled={screen.blocked()}>{p.listing_page_upload()}</button>
                    </p>
                </form>
            } else if gallery.is_empty() {
                <p class={Muted}>{p.listing_page_photos_none()}</p>
            } else {
                <p class={Muted}>{p.listing_page_photos_seen()}</p>
                <ul class={Gallery}>
                    for (index, image) in gallery.iter().enumerate() {
                        <li><Picture p={p} image={image} index={index + 1} /></li>
                    }
                </ul>
            }
            if let Some(picture) = l.catalog_picture.as_ref().filter(|_| photos.is_empty() && gallery.is_empty()) {
                <Reference p={p} picture={picture} title={&l.name()} />
            }
        </section>
    }
}

/// What several photos show, said once: the photos no needed view is matched to, each with the views
/// still needed, and one Save. Nothing when no view is needed or every photo has one. One photo for
/// one view is the only choice there is, so it is chosen already, and the seller still saves it.
#[component(css = SellerListingPage)]
fn NamePhotos<'a>(p: Pilot, id: &'a str, screen: &'a ListingScreen, photos: &'a [&'a ListingPhoto]) -> impl Render {
    let f = ListingForm::FIELDS;
    let readiness = &screen.listing.evidence_readiness;
    let needed: Vec<_> = readiness.coverage.slots.iter().filter(|slot| !slot.satisfied).collect();
    let matched = |photo: &ListingPhoto| {
        readiness.requirements.required_slots.iter().any(|slot| photo.slot_id.as_ref() == Some(&slot.slot_id))
    };
    let unmatched: Vec<_> = photos.iter().enumerate().filter(|(_, photo)| !matched(photo)).collect();
    let only = needed.len() == 1 && unmatched.len() == 1;
    let said = |photo: &str, slot: &str| format!("{photo}={slot}");
    let chosen = move |value: &str| match &screen.edits.photo_views {
        Some(sent) => sent.iter().any(|sent| sent == value),
        None => only,
    };
    let refused = screen.edits.photo_refused.as_deref();
    html! {
        if !needed.is_empty() && !unmatched.is_empty() {
            <form class={Card} method="post" action={here(id, screen)}>
                <input type="hidden" name={f.intent} value="name-photos">
                <div>
                    <h3 class={Strong}>{p.listing_page_name_photos()}</h3>
                    <p class={Hint}>{p.listing_page_name_photos_hint()}</p>
                </div>
                <ul class={Cards}>
                    for (index, photo) in &unmatched {
                        <li class={Shown}>
                            <div class={Thumb}><SellerPhoto p={p} screen={screen} photo={photo} index={*index} /></div>
                            <div class={About}>
                                <span class={Strong}>{p.listing_page_photo(index + 1)}</span>
                                <label class={File}>
                                    <span class={Label}>{p.listing_page_photo_shows_label()}</span>
                                    <select
                                        class={Select {}}
                                        name={f.photo_views}
                                        aria-invalid={(refused == Some(&photo.photo_id)).then_some("true")}
                                        aria-describedby={(refused == Some(&photo.photo_id)).then_some(PhotoViewErrorId(&photo.photo_id))}
                                    >
                                        <option value={said(&photo.photo_id, "")}>{p.listing_page_photo_else()}</option>
                                        for slot in &needed {
                                            <option
                                                value={said(&photo.photo_id, &slot.slot_id)}
                                                selected={chosen(&said(&photo.photo_id, &slot.slot_id))}
                                            >
                                                {capital(&view(p, &slot.view_kind))}
                                            </option>
                                        }
                                    </select>
                                </label>
                                if refused == Some(&photo.photo_id) {
                                    <p id={PhotoViewErrorId(&photo.photo_id)} class={Error}>
                                        {screen.edits.errors.form().unwrap_or_default()}
                                    </p>
                                }
                            </div>
                        </li>
                    }
                </ul>
                <p class={Row}>
                    <button class={primary()} type="submit" disabled={screen.blocked()}>{p.listing_page_photo_save()}</button>
                </p>
            </form>
        }
    }
}

/// One of the seller's photos, or that its picture can't be shown.
#[component(css = SellerListingPage)]
fn SellerPhoto<'a>(p: Pilot, screen: &'a ListingScreen, photo: &'a ListingPhoto, index: usize) -> impl Render {
    let gallery = &screen.listing.evidence_readiness.public_gallery;
    let image = gallery.iter().find(|i| i.photo_id == photo.photo_id && !i.assets.is_empty());
    html! {
        match image {
            Some(image) => { <Picture p={p} image={image} index={index + 1} /> }
            None => { <MissingPicture caption={None} /> }
        }
    }
}

/// The catalog's picture of the item, and that it is not a photo of the seller's.
#[component(css = SellerListingPage)]
fn Reference<'a>(p: Pilot, picture: &'a CatalogPicture, title: &'a str) -> impl Render {
    html! {
        if let Some(src) = product_picture(Some(&picture.url)) {
            <figure class={(Shown, Reference)}>
                <img
                    class={Shot}
                    src={&src}
                    srcset={picture.srcset.as_deref().map(srcset_on_marketplace)}
                    sizes="5.5rem"
                    width={picture.width}
                    height={picture.height}
                    alt={p.listing_page_catalog_picture_alt(title)}
                    loading="lazy"
                    decoding="async"
                >
                <figcaption class={Hint}>{p.listing_page_catalog_picture()}</figcaption>
            </figure>
        }
    }
}

/// A photo as buyers see it: the catalog-detail size at density 1, the others of its role as its
/// `srcset`.
#[component(css = SellerListingPage)]
fn Picture<'a>(p: Pilot, image: &'a GalleryImage, index: usize) -> impl Render {
    let primary =
        image.assets.iter().find(|a| a.role == "catalog-detail" && a.density == Some(1)).or_else(|| image.assets.first());
    let srcset = primary.map(|primary| {
        image
            .assets
            .iter()
            .filter(|a| a.role == primary.role)
            .map(|a| format!("{} {}w", a.public_url, a.width))
            .collect::<Vec<_>>()
            .join(", ")
    });
    let alt = image.alt_text.clone().unwrap_or_else(|| p.listing_page_photo(index).to_string());
    html! {
        if let Some(primary) = primary {
            <img
                class={Shot}
                src={&primary.public_url}
                srcset={srcset.as_deref().filter(|s| !s.is_empty())}
                sizes="(min-width: 48rem) 15rem, 50vw"
                width={primary.width}
                height={primary.height}
                alt={&alt}
                loading="lazy"
                decoding="async"
            >
        }
    }
}

/// A photo the seller can still change: its picture and what it shows, the forms that describe and
/// replace it, folded, and its order.
#[component(css = SellerListingPage)]
fn PhotoCard<'a>(
    p: Pilot,
    id: &'a str,
    screen: &'a ListingScreen,
    photo: &'a ListingPhoto,
    index: usize,
    ids: &'a [&'a str],
) -> impl Render {
    let f = ListingForm::FIELDS;
    let readiness = &screen.listing.evidence_readiness;
    let slots = &readiness.requirements.required_slots;
    let refused = screen.edits.alt_text.as_ref().filter(|r| r.photo == photo.photo_id);
    let alt = refused.map_or(photo.alt_text.as_deref().unwrap_or_default(), |r| r.text.as_str());
    let invalid = refused.is_some_and(|r| r.field_level);
    let chosen = photo.slot_id.as_deref().unwrap_or_default();
    let shows = match photo.view_kind.as_deref().filter(|kind| !kind.is_empty()) {
        Some(kind) => p.listing_page_photo_shows(&view(p, kind)).to_string(),
        None => p.listing_page_photo_unset().to_owned(),
    };
    let moved = |to: usize| -> String {
        let mut order = ids.to_vec();
        order.swap(index, to);
        order.join(",")
    };
    let off = screen.blocked();
    let edit = p.listing_page_photo_edit(index + 1).to_string();
    html! {
        <div class={Shown}>
            <div class={Thumb}><SellerPhoto p={p} screen={screen} photo={photo} index={index} /></div>
            <div class={About}>
                <h3 class={Strong}>{p.listing_page_photo(index + 1)}</h3>
                if let Some(text) = photo.alt_text.as_deref().filter(|text| !text.trim().is_empty()) {
                    <p class={Hint}>{text}</p>
                }
                if !slots.is_empty() {
                    <p class={Hint}>{&shows}</p>
                }
            </div>
        </div>
        <Fold title={&edit} note={None} open={refused.is_some()}>
            <form class={Form} method="post" action={here(id, screen)}>
                <input type="hidden" name={f.intent} value="classify-photo">
                <input type="hidden" name={f.photo_id} value={&photo.photo_id}>
                if slots.is_empty() {
                    <input type="hidden" name={f.slot_id} value="">
                } else {
                    <label class={File}>
                        <span class={Label}>{p.listing_page_photo_shows_label()}</span>
                        <select class={Select {}} name={f.slot_id}>
                            <option value="" selected={chosen.is_empty()}>{p.listing_page_photo_else()}</option>
                            for slot in slots {
                                <option value={&slot.slot_id} selected={slot.slot_id == chosen}>
                                    {capital(&view(p, &slot.view_kind))}
                                </option>
                            }
                        </select>
                    </label>
                }
                <div class={File}>
                    <label class={Label} for={AltTextId(&photo.photo_id)}>{p.listing_page_photo_text()}</label>
                    <input
                        id={AltTextId(&photo.photo_id)}
                        class={Input {}}
                        type="text"
                        name={f.alt_text}
                        value={alt}
                        aria-invalid={invalid.then_some("true")}
                        aria-describedby={invalid.then_some(AltTextErrorId(&photo.photo_id))}
                    >
                    if let Some(refused) = refused.filter(|r| r.field_level) {
                        <p id={AltTextErrorId(&photo.photo_id)} class={Error}>{&refused.message}</p>
                    }
                    <span class={Hint}>{p.listing_page_photo_text_hint()}</span>
                </div>
                <p class={Row}>
                    <button class={outline()} type="submit" disabled={off}>{p.listing_page_photo_save()}</button>
                </p>
            </form>
            <form class={Form} method="post" action={photos_at(id, screen)} enctype="multipart/form-data">
                <input type="hidden" name={f.intent} value="replace-photo">
                <input type="hidden" name={f.photo_id} value={&photo.photo_id}>
                <input type="hidden" name={f.slot_id} value={photo.slot_id.as_deref().unwrap_or_default()}>
                <input type="hidden" name="viewKind" value={photo.view_kind.as_deref().unwrap_or_default()}>
                <label class={File}>
                    <span class={Label}>{p.listing_page_photo_replace()}</span>
                    <input type="file" name={f.listing_photo} accept={PICTURES} required>
                </label>
                <p class={Row}>
                    <button class={outline()} type="submit" disabled={off}>{p.listing_page_photo_replace_action()}</button>
                </p>
            </form>
        </Fold>
        <div class={Row}>
            if index > 0 {
                <form method="post" action={here(id, screen)}>
                    <input type="hidden" name={f.intent} value="reorder-photos">
                    <input type="hidden" name={f.ordered_photo_ids} value={moved(index - 1)}>
                    <button
                        class={small()}
                        type="submit"
                        disabled={off}
                        aria-label={p.seller_listing_move_earlier_label(index + 1).to_string()}
                    >
                        {p.listing_page_earlier()}
                    </button>
                </form>
            }
            if index + 1 < ids.len() {
                <form method="post" action={here(id, screen)}>
                    <input type="hidden" name={f.intent} value="reorder-photos">
                    <input type="hidden" name={f.ordered_photo_ids} value={moved(index + 1)}>
                    <button
                        class={small()}
                        type="submit"
                        disabled={off}
                        aria-label={p.seller_listing_move_later_label(index + 1).to_string()}
                    >
                        {p.listing_page_later()}
                    </button>
                </form>
            }
            <form method="post" action={here(id, screen)}>
                <input type="hidden" name={f.intent} value="remove-photo">
                <input type="hidden" name={f.photo_id} value={&photo.photo_id}>
                <button
                    class={small()}
                    type="submit"
                    disabled={off}
                    aria-label={p.seller_listing_remove_label(index + 1).to_string()}
                >
                    {p.listing_page_remove()}
                </button>
            </form>
        </div>
    }
}

/// Words that start a line.
fn capital(words: &str) -> String {
    let mut chars = words.chars();
    chars.next().map(|first| first.to_uppercase().to_string() + chars.as_str()).unwrap_or_default()
}

/// What the listing's price and fees were, newest first as Marketplace sends them, folded.
#[component(css = SellerListingPage)]
fn FeeHistory<'a>(
    t: SellerListingMsg,
    p: Pilot,
    clock: Clock,
    listing: &'a SellerListing,
    fees: &'a [FeeHistoryEntry],
) -> impl Render {
    // An entry without a price is in the listing's currency.
    let currency = |e: &'a FeeHistoryEntry| {
        if e.price_amount.is_none() { listing.price_currency_code.as_deref() } else { e.price_currency_code.as_deref() }
    };
    let event = |event: &str| match event {
        "marketplace.listing.created" => p.listing_page_event_created(),
        "marketplace.listing.published" => p.listing_page_event_published(),
        "marketplace.listing.price-updated" => p.listing_page_event_price(),
        "marketplace.listing.quantity-cap-updated" => p.listing_page_event_quantity(),
        _ => p.listing_page_event_changed(),
    };
    let count = p.listing_page_history_count(fees.len()).to_string();
    html! {
        if !fees.is_empty() {
            <div class={Part}>
                <Fold title={p.listing_page_history()} note={Some(count.as_str())} open={false}>
                    <ol class={History}>
                        for e in fees {
                            <li>
                                <p class={Strong}>{event(&e.event_type)}</p>
                                if let Some(at) = &e.recorded_at {
                                    <p class={Hint}>{clock.moment(at)}</p>
                                }
                                <dl class={Facts}>
                                    if let Some(price) = money(t, e.price_amount.as_deref().or(Some(&listing.price_amount)), currency(e)) {
                                        <Fact label={p.listing_page_price()} value={MoneyDisplay::from(price)} note={None} />
                                    }
                                    if let Some(fee) = money(t, e.marketplace_sales_fee_unit_amount.as_deref(), currency(e)) {
                                        <Fact label={p.listing_page_sales_fee()} value={MoneyDisplay::from(fee)} note={None} />
                                    }
                                    if let Some(net) = money(t, e.seller_net_unit_amount.as_deref(), currency(e)) {
                                        <Fact label={p.listing_page_you_get()} value={MoneyDisplay::from(net)} note={None} />
                                    }
                                    if let Some(cap) = e.quantity_cap {
                                        <Fact label={p.listing_page_quantity()} value={cap} note={None} />
                                    }
                                </dl>
                            </li>
                        }
                    </ol>
                </Fold>
            </div>
        }
    }
}

/// The listing is not readable yet after its write: the page reads itself again, and Refresh
/// listing does the same.
#[component(css = SellerListingPage)]
pub fn ListingPreparing<'a>(t: SellerListingMsg, p: Pilot, again: &'a str) -> impl Render {
    html! {
        <header class={(HeadRow {}, Header)}><h1 class={PageTitle {}}>{t.route_listing_preparing()}</h1></header>
        <div role="status">
            <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}><p>{p.listing_page_preparing()}</p></Alert>
        </div>
        <p class={(Row, After)}><a class={primary()} href={again}>{t.recover_refresh_listing()}</a></p>
    }
}

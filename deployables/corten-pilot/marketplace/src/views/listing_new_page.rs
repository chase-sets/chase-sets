//! Create listing's page (marketplace's `MarketplaceListingCreatePage`): the header with Back to
//! listings, then one form. Its left column is the product (the seller's stock as it is, the catalog
//! search and its matches, or the chosen item and its options), the price, the quantity and, for an account without its
//! Listing stock, the ship-from address; the right is the photos and the ones the item still
//! needs. The seller's own stock and the buyer limits fold under them, then the three buttons and
//! what the price would pay.
//!
//! The form posts `multipart/form-data` with its photos; every other button is a `GET` of the
//! page with the form's fields. Its first button is Update, hidden, so Enter in a field draws
//! the form again rather than choosing a match or writing. With JavaScript the parts that change
//! (`NewListingParts`) are patched, and the photo input, outside them, keeps its files.
use corten::{i18n::Currency, prelude::*};
use platform::{
    buttons::{ghost, outline, primary},
    callout::Callout,
    heading::{BackLink, Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle},
};

use super::{
    Fold, on_public,
    photo_checks::PhotoChecks,
    printing_line::PrintingLine,
    product_options::{named_options, options_text},
    take_home_line::TakeHomeLine,
};
use crate::{
    api::{Dimension, SupplyItem, TermsPreview},
    app::url,
    items::{self, Picks},
    listing_new::{self, Catalog, Intent, ListingFields, NewListingScreen, OPTION, PICTURES, STOCK, USD},
    text::{InventoryMsg, ListingNewMsg, Pilot},
};

corten::script::script!(pub mod handlers = "listing_new.js");

/// The form.
#[derive(Id, Clone, Copy)]
pub struct ListingFormId;
/// The error summary, separate from the polite status region.
#[derive(Id)]
struct ListingFormRefusalId;
/// The message patched inside the persistent status region.
#[derive(Id)]
struct NoticeMessageId;

/// The photos' heading, which names the input.
#[derive(Id)]
struct ListingPhotosNameId;
/// The photo input's hint, which describes the input ahead of its error.
#[derive(Id)]
pub struct ListingPhotosHintId;
/// The product, price, quantity, ship-from and advanced parts.
#[derive(Id)]
pub struct ProductId;
/// The photos the inventory item needs.
#[derive(Id)]
pub struct ReadinessId;
/// What a refused form says of an option that was not chosen, by its dimension.
#[derive(Id)]
struct MissingOptionId<'a>(&'a str);
/// What the price would pay.
#[derive(Id)]
pub struct FeesId;
/// The seller's own stock and the buyer limits: a redraw finds their fold by this, whatever is above it.
#[derive(Id)]
struct StockId;
/// The three buttons, which the product turns on and off.
#[derive(Id)]
pub struct ActionsId;
/// The photos' fieldset: patched with its input, which keeps its files through a refusal.
#[derive(Id)]
pub struct PhotosId;

/// An amount in dollars; none when it is not one.
fn money(t: ListingNewMsg, amount: Option<&str>) -> Option<String> {
    let currency = Currency::parse(USD)?;
    Some(t.money(amount.and_then(platform::money::decimal)?, currency).to_string())
}

/// An inventory item as the select shows it (`inventoryLabel`).
fn inventory_label(t: ListingNewMsg, item: &SupplyItem) -> String {
    let summary = options_text(item.product_summary.as_deref());
    let measure = item.product_measure_snapshot.is_none().then(|| t.page_shipping_measure_missing().to_owned());
    let available = Some(t.page_quantity_available(item.available_quantity).to_string());
    [
        Some(item.item_title.clone().unwrap_or_else(|| item.catalog_catalog_item_id.clone())),
        item.item_subtitle.clone(),
        summary,
        measure,
        available,
        item.storage_location_name.clone(),
    ]
    .into_iter()
    .flatten()
    .filter(|s| !s.is_empty())
    .collect::<Vec<_>>()
    .join(" - ")
}

/// The page: the header, then the form.
#[component(css)]
pub fn NewListingPage<'a>(t: ListingNewMsg, p: Pilot, m: InventoryMsg, screen: &'a NewListingScreen) -> impl Render {
    let f = ListingFields::FIELDS;
    let back = url::SellerListings::default().href();
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <BackLink href={&back} label={t.page_back_to_listings()} />
                <h1 class={PageTitle {}}>{t.page_create_listing()}</h1>
                <p class={Muted}>{t.page_choose_a_product_price_and_quantity()} " " {t.page_list_without_managing_inventory()}</p>
            </div>
        </header>
        <form
            id={ListingFormId}
            class={Form}
            method="post"
            action={url::NewListing}
            enctype="multipart/form-data"
            data-patch
            on:change={handlers::redraw(event)}
            on:input={handlers::find(event)}
        >
            <button
                class={Unseen}
                type="submit"
                name={f.redraw}
                value="1"
                formmethod="get"
                formnovalidate
                tabindex="-1"
                aria-hidden="true"
            >
                {p.listing_new_update_options()}
            </button>
            {SubmitKey::field(f.attempt)}
            <div class={Notices}>
                <FormRefusalPart t={t} p={p} screen={screen} />
                <div class={NoticeRegion} role="status" aria-live="polite">
                    <NoticePart t={t} p={p} screen={screen} />
                </div>
            </div>
            <div class={Columns}>
                <ProductPart t={t} p={p} m={m} screen={screen} />
                <div class={Column}>
                    <PhotosPart t={t} screen={screen} />
                    <ReadinessPart t={t} p={p} screen={screen} />
                </div>
            </div>
            <div class={Guidance}>
                <p class={Muted}>{t.guidance_description()}</p>
                <p class={Links}>
                    <a href={&on_public("/help/buying/community-guidelines-and-enforcement")}>
                        {t.guidance_community_guidelines()}
                    </a>
                    <a href={&on_public("/contact")}>{t.guidance_contact_support()}</a>
                </p>
            </div>
            // What the price pays is read before the buttons that create the listing, not under them.
            <div class={FeesRegion} role="status">
                <FeesPart t={t} p={p} screen={screen} />
            </div>
            <ActionsPart t={t} screen={screen} />
        </form>
    }
}

/// The parts a `GET` of the form or a refused create redraws in place, as a patch.
#[component(css = NewListingPage)]
pub fn NewListingParts<'a>(t: ListingNewMsg, p: Pilot, m: InventoryMsg, screen: &'a NewListingScreen) -> impl Patch {
    html! {
        <FormRefusalPart t={t} p={p} screen={screen} />
        <NoticePart t={t} p={p} screen={screen} />
        <ProductPart t={t} p={p} m={m} screen={screen} />
        <PhotosPart t={t} screen={screen} />
        <ReadinessPart t={t} p={p} screen={screen} />
        <ActionsPart t={t} screen={screen} />
        <FeesPart t={t} p={p} screen={screen} />
    }
}

/// The photos' fieldset: the file input, marked invalid with its message after a refusal. A
/// patch keeps the files chosen in it (Corten's `keep`), so a refused create redraws it in place.
#[component(css = NewListingPage)]
fn PhotosPart<'a>(t: ListingNewMsg, screen: &'a NewListingScreen) -> impl Patch {
    let f = ListingFields::FIELDS;
    let e = screen.errors.within(ListingFormId);
    html! {
        <fieldset id={PhotosId} class={Photos}>
            <legend id={ListingPhotosNameId} class={Label}>{t.page_listing_photos()}</legend>
            <p class={Muted}>{t.page_listing_photos_description()}</p>
            <input
                type="file"
                name={f.evidence}
                accept={PICTURES}
                multiple
                aria-labelledby={ListingPhotosNameId}
                {..e.aria(f.evidence).hint(&ListingPhotosHintId)}
            >
            <p id={ListingPhotosHintId} class={Hint}>{t.page_choose_photos()}</p>
            {e.message(f.evidence)}
        </fieldset>
    }
}

/// A refusal and the recovery steps. The form error supplies its own alert, and takes the focus as
/// no field does.
#[component(css = NewListingPage)]
fn FormRefusalPart<'a>(t: ListingNewMsg, p: Pilot, screen: &'a NewListingScreen) -> impl Patch {
    let draft = screen.draft_saved.as_deref().map(|id| crate::seller_listing::at(id, None, None).href());
    html! {
        <div id={ListingFormRefusalId} class={FormRefusal}>
            if !screen.errors.is_empty() {
                <div class={Callout::DANGER} tabindex="-1" autofocus={screen.errors.form().is_some()}>
                    <p class={Strong}>
                        {if draft.is_some() { p.listing_new_draft_title() } else { p.listing_new_check_title() }}
                    </p>
                    {screen.errors.form_message()}
                    if let Some(draft) = &draft {
                        <p>{p.listing_new_draft_saved()} <a href={draft}>{p.listing_new_open_draft()}</a></p>
                    }
                    if screen.photos_lost {
                        <p>{p.listing_new_photos_again()}</p>
                    }
                </div>
            }
        </div>
    }
}

/// Why the page started without what its address asked, and the selected inventory's notices.
/// Only the message is a patch target; the status region must already be present.
#[component(css = NewListingPage)]
fn NoticePart<'a>(t: ListingNewMsg, p: Pilot, screen: &'a NewListingScreen) -> impl Patch {
    let selected = screen.selected();
    html! {
        <div id={NoticeMessageId} class={NoticeMessage}>
            if let Some(notice) = &screen.notice {
                <div class={Callout::DANGER}>
                    <p class={Strong}>{p.listing_new_check_title()}</p>
                    <p>{notice}</p>
                </div>
            }
            if let Some(item) = selected {
                <div class={Callout::INFO}>
                    <p class={Strong}>{t.page_advanced_inventory_selected()}</p>
                    <p>{inventory_label(t, item)}</p>
                    <p>{t.page_the_listing_will_use_this_inventory()}</p>
                </div>
            }
            if screen.blocks_creation() {
                <div class={Callout::WARNING}>
                    <p class={Strong}>{t.page_shipping_measure_missing()}</p>
                    <p>{t.error_shipping_measure_missing()}</p>
                </div>
            }
        </div>
    }
}

/// The product, price, quantity, ship-from, and the advanced inventory and limits.
#[component(css = NewListingPage)]
fn ProductPart<'a>(t: ListingNewMsg, p: Pilot, m: InventoryMsg, screen: &'a NewListingScreen) -> impl Patch {
    let f = ListingFields::FIELDS;
    let e = screen.errors.within(ListingFormId);
    let d = &screen.draft;
    let stocked = !d.inventory_item_id.is_empty();
    html! {
        <div id={ProductId} class={Column}>
            <input type="hidden" name={f.stock_shown} value={screen.selected().map_or("", |item| item.item_id.as_str())}>
            if let Some(item) = screen.selected() {
                <ChosenStock p={p} screen={screen} item={item} />
            } else {
                <CatalogPicker t={t} p={p} m={m} screen={screen} />
            }
            <div class={Grid}>
                <label class={Field}>
                    <span class={Label}>{p.listing_new_price()}</span>
                    <input
                        type="text"
                        name={f.price_amount}
                        value={&d.price_amount}
                        inputmode="decimal"
                        placeholder="24.99"
                        required
                        {..e.aria(f.price_amount)}
                    >
                    {e.message(f.price_amount)}
                </label>
                <label class={Field}>
                    <span class={Label}>{t.page_quantity_cap()}</span>
                    <input
                        type="number"
                        name={f.quantity_cap}
                        value={&d.quantity_cap}
                        min="1"
                        step="1"
                        inputmode="numeric"
                        placeholder={stocked.then(|| p.seller_listings_all_in_stock())}
                        required={!stocked}
                    >
                </label>
            </div>
            <p class={Hint}>
                {t.page_quantity_cap_exposure_copy()}
                if stocked {
                    " " {p.seller_listing_all_in_stock_hint()}
                }
            </p>
            if !screen.has_stock_location {
                <fieldset class={Group}>
                    <legend class={Label}>{t.page_ship_from()}</legend>
                    <div class={Grid}>
                        <label class={Field}>
                            <span class={Label}>{t.page_ship_from_name()}</span>
                            <input type="text" name={f.ship_from_name} value={&d.ship_from.name} autocomplete="name">
                        </label>
                        <label class={Field}>
                            <span class={Label}>{t.page_ship_from_line1()}</span>
                            <input type="text" name={f.ship_from_line1} value={&d.ship_from.line1} autocomplete="address-line1">
                        </label>
                        <label class={Field}>
                            <span class={Label}>{t.page_ship_from_city()}</span>
                            <input type="text" name={f.ship_from_city} value={&d.ship_from.city} autocomplete="address-level2">
                        </label>
                        <label class={Field}>
                            <span class={Label}>{t.page_ship_from_state()}</span>
                            <input type="text" name={f.ship_from_state} value={&d.ship_from.state} autocomplete="address-level1">
                        </label>
                        <label class={Field}>
                            <span class={Label}>{t.page_ship_from_postal_code()}</span>
                            <input
                                type="text"
                                name={f.ship_from_postal_code}
                                value={&d.ship_from.postal_code}
                                autocomplete="postal-code"
                            >
                        </label>
                        <label class={Field}>
                            <span class={Label}>{t.page_ship_from_country()}</span>
                            <input type="text" name={f.ship_from_country} value={&d.ship_from.country} autocomplete="country">
                        </label>
                    </div>
                </fieldset>
            }
            <div id={StockId}>
                <Fold title={t.page_advanced_inventory_and_limits()} note={None} open={stocked || d.stock_open}>
                    <div class={Column}>
                        <p class={Links}>
                            <a href={url::Inventory::default()}>{t.page_inventory()}</a>
                            <a href={url::Imports::default()}>{t.page_import()}</a>
                            <a href={url::Locations::default()}>{t.page_locations()}</a>
                        </p>
                        if screen.supply.is_empty() {
                            <p class={Hint}>{t.page_no_advanced_inventory_available()}</p>
                        } else {
                            <div class={Inline}>
                                <label class={Field}>
                                    <span class={Label}>{t.page_use_existing_inventory()}</span>
                                    <select name={f.inventory_item_id} data-redraw>
                                        <option value="" selected={d.inventory_item_id.is_empty()}>
                                            {t.page_automatic_listing_stock()}
                                        </option>
                                        for item in &screen.supply {
                                            <option value={&item.item_id} selected={item.item_id == d.inventory_item_id}>
                                                {inventory_label(t, item)}
                                            </option>
                                        }
                                    </select>
                                </label>
                                <button
                                    class={outline()}
                                    type="submit"
                                    name={f.redraw}
                                    value={STOCK}
                                    formmethod="get"
                                    formnovalidate
                                >
                                    {p.listing_new_use_inventory()}
                                </button>
                            </div>
                        }
                        <div class={Grid}>
                            <label class={Field}>
                                <span class={Label}>{t.page_limit_per_order()}</span>
                                <input
                                    type="number"
                                    name={f.max_units_per_order}
                                    value={&d.max_units_per_order}
                                    min="1"
                                    step="1"
                                    inputmode="numeric"
                                >
                            </label>
                            <label class={Field}>
                                <span class={Label}>{t.page_limit_per_day()}</span>
                                <input
                                    type="number"
                                    name={f.max_units_per_day}
                                    value={&d.max_units_per_day}
                                    min="1"
                                    step="1"
                                    inputmode="numeric"
                                >
                            </label>
                            <label class={Field}>
                                <span class={Label}>{t.page_limit_per_customer()}</span>
                                <input
                                    type="number"
                                    name={f.max_units_per_customer_account}
                                    value={&d.max_units_per_customer_account}
                                    min="1"
                                    step="1"
                                    inputmode="numeric"
                                >
                            </label>
                        </div>
                        <p class={Hint}>{t.page_purchase_limits_copy()}</p>
                    </div>
                </Fold>
            </div>
        </div>
    }
}

/// The seller's stock the listing is made from: its options are what it is, not a choice. An item
/// chosen before it goes along unseen, for a seller who leaves the stock again.
#[component(css = NewListingPage)]
fn ChosenStock<'a>(p: Pilot, screen: &'a NewListingScreen, item: &'a SupplyItem) -> impl Render {
    let f = ListingFields::FIELDS;
    let d = &screen.draft;
    let facts = if item.selected_options.is_empty() { Vec::new() } else { named_options(item.product_summary.as_deref()) };
    html! {
        <div class={Picker}>
            if !d.catalog_item_id.is_empty() {
                <input type="hidden" name={f.catalog_item_id} value={&d.catalog_item_id}>
                for (dimension, option) in &d.options {
                    <input type="hidden" name={format!("{OPTION}{dimension}")} value={option}>
                }
            }
            <div class={Chosen}>
                <div>
                    <p class={Strong}>{item.item_title.as_deref().unwrap_or(&item.catalog_catalog_item_id)}</p>
                    if let Some(subtitle) = item.item_subtitle.as_ref().filter(|s| !s.trim().is_empty()) {
                        <p class={Muted}>{subtitle}</p>
                    }
                    if !facts.is_empty() {
                        <dl class={Facts}>
                            for (name, value) in facts {
                                <div>
                                    <dt>{name.unwrap_or(p.inventory_options())}</dt>
                                    <dd>{value}</dd>
                                </div>
                            }
                        </dl>
                    }
                </div>
                <button class={ghost()} type="submit" name={f.change} value="1" formmethod="get" formnovalidate>
                    {p.listing_new_change_item()}
                </button>
            </div>
        </div>
    }
}

/// The catalog search and its matches, or the chosen item and its options.
#[component(css = NewListingPage)]
fn CatalogPicker<'a>(t: ListingNewMsg, p: Pilot, m: InventoryMsg, screen: &'a NewListingScreen) -> impl Render {
    let f = ListingFields::FIELDS;
    let d = &screen.draft;
    let status = match &screen.catalog {
        Catalog::Idle => Some(t.page_select_a_catalog_item()),
        Catalog::Matches(_) => Some(t.page_choose_the_visible_catalog_item()),
        Catalog::NoMatch => Some(t.page_no_active_catalog_items_matched()),
        Catalog::Failed => Some(t.page_catalog_item_lookup_failed()),
        Catalog::Chosen { .. } => None,
    };
    let missing = |dimension: &Dimension, picks: &Picks| screen.refused && listing_new::unchosen(dimension, picks);
    html! {
        <div class={Picker}>
            if let Catalog::Chosen { item, picks, reset } = &screen.catalog {
                <input type="hidden" name={f.catalog_item_id} value={&item.catalog_item_id}>
                <div class={Chosen}>
                    <div>
                        <p class={Strong}>{&item.title}</p>
                        if let Some(subtitle) = &item.subtitle {
                            <p class={Muted}>{subtitle}</p>
                        }
                        <PrintingLine printing={item.printing()} said={item.subtitle.as_deref()} lead={false} />
                    </div>
                    <button class={ghost()} type="submit" name={f.change} value="1" formmethod="get" formnovalidate>
                        {p.listing_new_change_item()}
                    </button>
                </div>
                // Not twice: a listing refused for this says it at the top of the form.
                if screen.catalog.inactive() && screen.errors.form() != Some(m.list_catalog_item_not_active()) {
                    <div class={Callout::WARNING}><p>{m.list_catalog_item_not_active()}</p></div>
                }
                if *reset {
                    <div class={Callout::WARNING}><p>{t.page_product_options_changed()}</p></div>
                }
                if let Some(schema) = &item.product_schema {
                    <div class={Grid}>
                        for dimension in items::active_dimensions(schema, picks) {
                            <div class={Field}>
                                <label class={Field}>
                                    <span class={Label}>{&dimension.dimension_name}</span>
                                    <select
                                        name={format!("{OPTION}{}", dimension.dimension_id)}
                                        data-redraw
                                        required={dimension.required}
                                        aria-invalid={missing(dimension, picks).then_some("true")}
                                        aria-describedby={missing(dimension, picks).then_some(MissingOptionId(&dimension.dimension_id))}
                                    >
                                        if !picks.contains_key(&dimension.dimension_id) {
                                            <option value="" selected>{t.page_choose_product_option()}</option>
                                        }
                                        for option in items::ordered_options(dimension, picks) {
                                            <option
                                                value={&option.option_id}
                                                selected={picks.get(&dimension.dimension_id) == Some(&option.option_id)}
                                            >
                                                {items::option_label(option)}
                                            </option>
                                        }
                                    </select>
                                </label>
                                if missing(dimension, picks) {
                                    <p id={MissingOptionId(&dimension.dimension_id)} class="field-error">
                                        {p.listing_new_choose_option(&dimension.dimension_name)}
                                    </p>
                                }
                            </div>
                        }
                    </div>
                    <p>
                        <button
                            class={outline()}
                            type="submit"
                            name={f.redraw}
                            value="1"
                            formmethod="get"
                            formnovalidate
                        >
                            {p.listing_new_update_options()}
                        </button>
                    </p>
                }
            } else {
                <label class={Field}>
                    <span class={Label}>{t.page_search_catalog()}</span>
                    <input
                        type="search"
                        name={f.q}
                        value={&d.q}
                        placeholder={t.page_search_or_paste_catalog_item()}
                        aria-describedby="catalog-search-hint catalog-search-status"
                        autocomplete="off"
                        data-find
                    >
                </label>
                <p id="catalog-search-hint" class={Hint}>{t.page_search_by_title_or_paste_catalog()}</p>
                <div class={Inline}>
                    <button
                        class={outline()}
                        type="submit"
                        name={f.redraw}
                        value="1"
                        formmethod="get"
                        formnovalidate
                        data-find
                    >
                        {p.listing_new_find()}
                    </button>
                    if let Some(status) = status {
                        <p id="catalog-search-status" class={Hint}>{status}</p>
                    }
                </div>
                if let Catalog::Matches(found) = &screen.catalog {
                    <ul class={Matches}>
                        for item in found {
                            <li class={Match}>
                                <div>
                                    <p class={Strong}>{&item.title}</p>
                                    if let Some(about) = item.subtitle.as_ref().filter(|s| !s.trim().is_empty()).or(item.category.as_ref()) {
                                        <p class={Muted}>{about}</p>
                                    }
                                    <PrintingLine
                                        printing={item.card_variant.as_deref()}
                                        said={item.subtitle.as_deref()}
                                        lead={false}
                                    />
                                </div>
                                <button
                                    class={outline()}
                                    type="submit"
                                    name={f.choose}
                                    value={&item.catalog_item_id}
                                    formmethod="get"
                                    formnovalidate
                                    aria-label={&format!("{}: {}", p.listing_new_choose(), item.identity())}
                                >
                                    {p.listing_new_choose()}
                                </button>
                            </li>
                        }
                    </ul>
                }
            }
        </div>
    }
}

/// The photos the chosen stock's item needs, or how to see them.
#[component(css = NewListingPage)]
fn ReadinessPart<'a>(t: ListingNewMsg, p: Pilot, screen: &'a NewListingScreen) -> impl Patch {
    html! {
        <div id={ReadinessId} class={Column}>
            if let Some(readiness) = &screen.readiness {
                <div class={if readiness.ready { Callout::SUCCESS } else { Callout::WARNING }}>
                    if readiness.ready {
                        <p class={Strong}>{t.evidence_ready_title()}</p>
                        <p>{t.evidence_ready_description()}</p>
                    }
                    if readiness.needs_photos() {
                        <p class={Strong}>{t.evidence_required_title()}</p>
                        <p>{t.evidence_required_description()}</p>
                    }
                    if readiness.needs_trust() {
                        <p>{p.listing_page_need_trust()}</p>
                    }
                </div>
                <PhotoChecks p={p} coverage={&readiness.coverage} requirements={&readiness.requirements} />
            } else {
                <div class={Callout::INFO}>
                    if screen.draft.inventory_item_id.is_empty() {
                        <p class={Strong}>{t.evidence_readiness_pending_title()}</p>
                        <p>{t.evidence_readiness_select_inventory()}</p>
                    } else {
                        <p>{p.listing_new_photos_unknown()}</p>
                    }
                </div>
            }
        </div>
    }
}

/// Create and publish, Check what you'd get and Save as draft.
#[component(css = NewListingPage)]
fn ActionsPart<'a>(t: ListingNewMsg, screen: &'a NewListingScreen) -> impl Patch {
    let f = ListingFields::FIELDS;
    let blocked = screen.blocks_writes();
    html! {
        <div id={ActionsId} class={Actions}>
            <button
                class={primary()}
                type="submit"
                name={f.intent}
                value={Intent::Publish.as_str()}
                disabled={!screen.can_publish()}
            >
                {t.page_create_and_publish()}
            </button>
            <button
                class={outline()}
                type="submit"
                name={f.preview}
                value="1"
                formmethod="get"
                formnovalidate
                disabled={blocked}
            >
                {t.page_preview_fees()}
            </button>
            <button
                class={ghost()}
                type="submit"
                name={f.intent}
                value={Intent::Draft.as_str()}
                disabled={blocked || screen.blocks_creation()}
            >
                {t.page_save_as_draft()}
            </button>
        </div>
    }
}

/// What the price would pay, once asked for. The page keeps the status region around it, so a
/// patch of the answer is read out.
#[component(css = NewListingPage)]
fn FeesPart<'a>(t: ListingNewMsg, p: Pilot, screen: &'a NewListingScreen) -> impl Patch {
    html! {
        <div id={FeesId}>
            if let Some(preview) = &screen.preview {
                <Fees t={t} p={p} preview={preview} />
            }
        </div>
    }
}

#[component(css = NewListingPage)]
fn Fees<'a>(t: ListingNewMsg, p: Pilot, preview: &'a TermsPreview) -> impl Render {
    let amount = |amount: &Option<String>| money(t, amount.as_deref());
    let contribution = preview.shipping_allowance_percentage_bps.filter(|bps| *bps > 0).map(|bps| {
        let percentage = t.percent(corten::i18n::Decimal::new(i128::from(bps), 4), 2).to_string();
        p.listing_page_contribution_text(&percentage).to_string()
    });
    html! {
        <div class={Fees}>
            <TakeHomeLine
                p={p}
                price={amount(&preview.basis_amount).as_deref()}
                net={amount(&preview.seller_net_unit_amount).as_deref()}
                fee={amount(&preview.marketplace_sales_fee_unit_amount).as_deref()}
            />
            <p class={Hint}>
                if let Some(contribution) = &contribution {
                    {contribution} " "
                }
                {t.page_if_you_create_the_listing_now()}
            </p>
        </div>
    }
}

/// An account that may not manage listings (the routes' `AccountAccessRequiredPage`): sign in
/// with another, coming `back` to the page asked for.
#[component(css = NewListingPage)]
pub fn ListingAccessRequired<'a>(t: ListingNewMsg, back: &'a str) -> impl Render {
    let sign_in = url::SignIn { ask: crate::sign_in::Ask::back_to(back) };
    html! {
        <header class={(HeadRow {}, Header)}>
            <div class={HeadStack {}}>
                <p class={Eyebrow {}}>{t.route_account_access()}</p>
                <h1 class={PageTitle {}}>{t.route_account_access_required_title()}</h1>
                <p class={Muted}>{t.route_account_access_required_description()}</p>
            </div>
        </header>
        <section class={Group} aria-labelledby="next-step-title">
            <h2 id="next-step-title" class={PartTitle {}}>{t.route_next_step()}</h2>
            <p>{t.route_use_an_account_with_listing_access()}</p>
            <p class={Actions}>
                <a class={primary()} href={&sign_in}>{t.route_use_a_different_account()}</a>
                <a class={outline()} href={url::AccountHome::default()}>{t.route_view_account()}</a>
            </p>
        </section>
    }
}

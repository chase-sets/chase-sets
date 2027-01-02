//! The item page's parts, after marketplace's: the layout (`MarketplaceProductDetailLayout`), the
//! summary and the picture, the product selector (`ProductSelector`), the market summary
//! (`MarketplaceMarketSummary`), the rail with the listing or offer chosen, and the market book
//! (`ItemDetailMarketBook`). Every choice is a link to the same page with the choice in its
//! address (`items::Address`); a dimension with more than five options is a GET form. Corten's
//! keep-place navigation keeps the reader on those controls while reading the new selection.
use corten::prelude::*;
use corten::script::ElementId;
use platform::ui::motion::{Effect, Motion, gesture};
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    chart::{self, Chart, TimeSeries},
    glyphs,
    heading::{Eyebrow, PageTitle, PartTitle, SubTitle},
    numeric_value::{MoneyDisplay, StatValue},
    surface::{Elevation, Surface},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        chip::Chip,
        empty_state::EmptyState,
        icon::Icon,
        missing_picture::MissingPicture,
        segmented::{SegmentedLinks, SegmentedWidth},
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
    },
};
use serde_json::{Value, json};

use super::{
    item_tile::{ItemShelf, ItemTile, TileArt, TileBody, TileNote, TilePrinting, TileStage, TileTitle},
    on_marketplace,
    product_options::options_text,
    save_dialog::{SaveDialog, SaveToListId},
    search_page::identity,
};
use crate::{
    api::{
        ContentLine, FieldValue, Item, LinkedItem, Listing, MarketAggregate, MarketState, Offer, Reference, RollupPoint,
        SimilarItem,
    },
    app::url,
    buying::{BuyFields, BuyNotice, Intent as BuyIntent, RailForm, field},
    category_names::CategoryName,
    clock::Clock,
    email_verification::{self, Purpose},
    items::{
        Address, Book, History, ItemScreen, ListingSetup, Market, MarketParts, MarketRedraw, OptionMarket, Picks, Range,
        active_dimensions, available, normalize, option_label, ordered_options,
    },
    listing::{self, ListFields},
    listing_new::USD,
    printing,
    saving::{self, SaveState},
    selling::{self, SellForm, SellIntent},
    text::{ItemMsg, Pilot, SearchMsg},
    watching::{self, Side},
};

// The item page's and search's analytics (marketplace-web's `trackItemDetailRailEvent`).
corten::script::script!(pub mod analytics = "rail_analytics.js");
corten::script::script!(pub mod book_choices = "item_book_choices.js");

/// Add to List, beside the item's title.
const fn small() -> Button {
    Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }
}

/// A rail form with one set of analytics labels, whichever button sends it.
const ONE_WAY: [&str; 0] = [];

/// The product selector, where Select options and the rail's choose-options link go.
#[derive(Id)]
pub struct SelectOptionsId;

/// Stable focus targets when the item page is drawn again for a same-item choice.
#[derive(Id)]
struct ItemChoiceId;

#[derive(Id)]
struct MarketBookId;

#[derive(Id)]
struct SelectedEvidenceId;

#[derive(Id)]
struct ItemChoiceBookId(&'static str);

/// The Buy side's offer form, which the Sell side leads a buyer to.
#[derive(Id)]
struct MakeOfferId;

#[derive(Id)]
struct SalesRangesId<'a>(&'a str);

/// The host Chase Sets' production marketplace answers on: only its pages get structured data
/// (`isProductionMarketplaceUrl`).
const PRODUCTION_HOST: &str = "marketplace.chasesets.com";

/// An amount in the request's locale (`formatMoney`): "Unavailable" without an amount or a
/// currency, `<amount> <CODE>` when it is not money.
fn money(t: ItemMsg, amount: Option<&str>, currency: Option<&str>) -> MoneyDisplay {
    let (Some(amount), Some(currency)) = (amount.filter(|a| !a.is_empty()), currency) else {
        return MoneyDisplay::Fallback(t.page_unavailable().to_owned());
    };
    match (platform::money::decimal(amount), corten::i18n::Currency::parse(currency.trim())) {
        (Some(amount), Some(currency)) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
        _ => MoneyDisplay::Fallback(format!("{amount} {}", currency.trim().to_ascii_uppercase()).trim().to_owned()),
    }
}

fn listing_price(t: ItemMsg, l: &Listing) -> MoneyDisplay {
    money(t, Some(&l.price_amount), l.price_currency_code.as_deref())
}

fn offer_price(t: ItemMsg, o: &Offer) -> MoneyDisplay {
    money(t, Some(&o.price_amount), o.price_currency_code.as_deref())
}

/// The item's picture.
pub struct Image {
    pub src: String,
    pub srcset: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// One of the gallery's pictures: the picture, its thumbnail and its words.
pub struct Shot {
    pub image: Image,
    pub thumb: String,
    pub alt: String,
}

/// The gallery's pictures (`buildItemDetailImages`, then `ImageGallery`'s): the catalog-detail
/// rendition, else every image URL, then the fallback when it stays (`permanent`), which
/// marketplace shows as one more picture. The default picture shows only for an item with no
/// picture of its own.
pub fn item_shots(t: ItemMsg, item: &Item) -> Vec<Shot> {
    let mut shots = Vec::new();
    let detail = item_picture(item)
        .filter(|_| item.product_asset_sets.iter().any(|s| s.variants.iter().any(|v| v.role == "catalog-detail")));
    if let Some(image) = detail {
        let thumb = item
            .product_asset_sets
            .iter()
            .flat_map(|s| &s.variants)
            .filter(|v| v.role == "thumbnail")
            .min_by_key(|v| (v.density != 1, v.width))
            .map_or_else(|| image.src.clone(), |v| on_marketplace(&v.public_url));
        shots.push(Shot {
            image,
            thumb,
            alt: t.page_image_alt(crate::text::item_msg::PageImageAlt { title: &item.title, index: 1 }).to_string(),
        });
    } else {
        for (i, url) in item.image_urls.iter().enumerate() {
            let src = on_marketplace(url);
            let image = Image { src: src.clone(), srcset: None, width: None, height: None };
            shots.push(Shot {
                image,
                thumb: src,
                alt: t.page_image_alt(crate::text::item_msg::PageImageAlt { title: &item.title, index: i + 1 }).to_string(),
            });
        }
    }
    if let Some(fallback) = item.image_fallback.as_ref().filter(|f| f.usage == "permanent") {
        let src = on_marketplace(&fallback.url);
        let thumb =
            fallback.variants.get("thumbnail").and_then(|v| v.one_x.as_deref()).map_or_else(|| src.clone(), on_marketplace);
        let image = Image { src, srcset: None, width: None, height: None };
        shots.push(Shot { image, thumb, alt: fallback.alt.clone() });
    }
    shots
}

/// What the page shows as the item's picture. An item whose fallback is only for loading, or which
/// has no Catalog rendition at all, shows the neutral no-image state instead of a synthetic image.
fn item_image(item: &Item) -> Option<Image> {
    item_picture(item)
}

/// The item's own picture (`selectItemImage`): its catalog-detail rendition, else its first
/// image, else the fallback when it stays (`permanent`).
pub fn item_picture(item: &Item) -> Option<Image> {
    for set in &item.product_asset_sets {
        let mut variants: Vec<_> = set.variants.iter().filter(|v| v.role == "catalog-detail").collect();
        variants.sort_by_key(|v| v.width);
        if let Some(one) = variants.iter().find(|v| v.density == 1).or(variants.first()) {
            let srcset = variants.iter().map(|v| format!("{} {}w", on_marketplace(&v.public_url), v.width)).collect::<Vec<_>>();
            return Some(Image {
                src: on_marketplace(&one.public_url),
                srcset: Some(srcset.join(", ")),
                width: Some(one.width),
                height: Some(one.height),
            });
        }
    }
    if let Some(url) = item.image_urls.first() {
        return Some(Image { src: on_marketplace(url), srcset: None, width: None, height: None });
    }
    item.image_fallback.as_ref().filter(|f| f.usage == "permanent").map(|f| Image {
        src: on_marketplace(&f.url),
        srcset: None,
        width: None,
        height: None,
    })
}

/// The canonical address is on the production marketplace (`isProductionMarketplaceUrl`).
pub(super) fn production(canonical: &str) -> bool {
    canonical.strip_prefix("https://").and_then(|rest| rest.split('/').next()) == Some(PRODUCTION_HOST)
}

/// The item as a schema.org Product (`buildItemDetailProductJsonLd`): only an active item with a
/// description, a picture and a price, on the production marketplace.
pub fn product_json_ld(item: &Item, categories: &[CategoryName], canonical: &str) -> Option<Value> {
    let description = item.description.as_deref().map(str::trim).filter(|d| !d.is_empty())?;
    let image = item_picture(item)?;
    let summary = item.market_summary.as_ref()?;
    let lowest = summary.lowest_price_amount.as_deref()?;
    if item.status != "active" || !production(canonical) || summary.active_listing_count == 0 {
        return None;
    }
    let mut product = json!({
        "@context": "https://schema.org",
        "@type": "Product",
        "name": item.title,
        "description": description,
        "image": image.src,
        "sku": item.catalog_item_id,
        "offers": {
            "@type": "AggregateOffer",
            "url": canonical,
            "priceCurrency": "USD",
            "lowPrice": lowest,
            "offerCount": summary.active_listing_count,
            "availability": if summary.total_visible_quantity > 0 { "https://schema.org/InStock" } else { "https://schema.org/OutOfStock" },
        },
    });
    if let Some(category) = categories.first() {
        product["category"] = json!(category.path());
    }
    Some(product)
}

/// Home, the categories above the item's first one, that one and the item, as a schema.org
/// BreadcrumbList, on the production marketplace (`buildItemDetailBreadcrumbListJsonLd`). Each needs
/// an address, so a category above without a page is named with the first one instead.
pub fn breadcrumb_json_ld(t: ItemMsg, item: &Item, categories: &[CategoryName], canonical: &str) -> Option<Value> {
    if !production(canonical) {
        return None;
    }
    let origin = format!("https://{PRODUCTION_HOST}");
    let mut trail = vec![(t.page_home().to_owned(), format!("{origin}/"))];
    if let Some(category) = categories.first() {
        let page = |slug: &str| format!("{origin}/categories/{slug}");
        trail.extend(category.ancestors.iter().filter_map(|a| Some((a.name.clone(), page(a.slug.as_deref()?)))));
        let named = category.ancestors.iter().all(|a| a.slug.is_some());
        trail.push((if named { category.name.clone() } else { category.label() }, page(&category.slug)));
    }
    trail.push((item.title.clone(), canonical.to_owned()));
    let items: Vec<Value> = trail
        .iter()
        .enumerate()
        .map(|(i, (name, url))| json!({ "@type": "ListItem", "position": i + 1, "name": name, "item": url }))
        .collect();
    Some(json!({ "@context": "https://schema.org", "@type": "BreadcrumbList", "itemListElement": items }))
}

/// A listing's or offer's product in a few words (`formatCompactProductSummary`).
fn compact(summary: Option<&str>, described: &[(&str, &str)], fallback: &str) -> String {
    let values: Vec<&str> = described.iter().map(|(_, v)| v.trim()).filter(|v| !v.is_empty()).collect();
    let source =
        if values.is_empty() { options_text(summary).unwrap_or_else(|| fallback.to_owned()) } else { values.join(" \u{b7} ") };
    source.split(['/', '|', '\u{b7}']).map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" \u{b7} ")
}

/// The purchase limit a listing shows (`formatListingPurchaseLimit`; marketplace's own English).
pub fn purchase_limit(l: &Listing) -> Option<String> {
    if let Some(n) = l.max_units_per_customer_account.filter(|n| *n > 0) {
        return Some(format!("Limit {n} per customer"));
    }
    if let Some(n) = l.max_units_per_day.filter(|n| *n > 0) {
        return Some(format!("Limit {n} per day"));
    }
    l.max_units_per_order.filter(|n| *n > 0).map(|n| format!("Limit {n} per order"))
}

/// A language code's name (`formatLanguageCodeLabel`).
fn language(t: ItemMsg, code: &str) -> String {
    match code.trim().to_ascii_lowercase().as_str() {
        "en" => t.language_en().to_owned(),
        "ja" => t.language_ja().to_owned(),
        _ => code.trim().to_owned(),
    }
}

/// A field's value as text (`formatFieldValue`): text, a number, localized text in English.
fn field_text(value: &Value) -> String {
    match value {
        Value::Null => "-".into(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Object(map) => match map.get("values").and_then(Value::as_object) {
            Some(values) => values.get("en").or(values.values().next()).and_then(Value::as_str).unwrap_or("-").to_owned(),
            None => value.to_string(),
        },
        Value::Array(_) => value.to_string(),
    }
}

fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

/// A reference type's name (`formatReferenceTypeLabel`): `trading_card_set` is Trading Card Set.
fn type_label(key: &str) -> String {
    key.split(['-', '_'])
        .filter(|p| !p.is_empty())
        .map(|p| if p == "tcg" { "TCG".to_owned() } else { capitalize(p) })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The details list's rows (`buildReferenceDetailRows`): each field, then each record its
/// references relate to (an expansion's series), four deep at most, each record once.
/// A details row: its label, its value, and the reference record it names, if any.
type DetailRow<'a> = (String, String, Option<&'a Reference>);

fn detail_rows(fields: &[FieldValue]) -> Vec<DetailRow<'_>> {
    let mut rows: Vec<DetailRow<'_>> = fields
        .iter()
        .map(|f| {
            let label = if f.field_name.starts_with("fld_") || f.field_name.starts_with("fld-") {
                f.field_name
                    .trim_start_matches("fld_")
                    .trim_start_matches("seed_")
                    .split(['-', '_'])
                    .filter(|p| !p.is_empty())
                    .map(capitalize)
                    .collect::<Vec<_>>()
                    .join(" ")
            } else {
                f.field_name.clone()
            };
            let value = f.reference.as_ref().map_or_else(|| field_text(&f.value), |r| r.name.clone());
            (label, value, f.reference.as_ref())
        })
        .collect();
    let direct: std::collections::BTreeSet<&str> =
        fields.iter().filter_map(|f| f.reference.as_ref()).map(|r| r.reference_id.as_str()).collect();
    let mut inherited = std::collections::BTreeSet::new();
    let mut counts = std::collections::BTreeMap::<String, usize>::new();
    fn walk<'a>(
        reference: &'a Reference,
        path: &mut Vec<&'a str>,
        direct: &std::collections::BTreeSet<&str>,
        inherited: &mut std::collections::BTreeSet<&'a str>,
        counts: &mut std::collections::BTreeMap<String, usize>,
        rows: &mut Vec<DetailRow<'a>>,
    ) {
        if path.len() > 4 {
            return;
        }
        for relationship in &reference.relationships {
            let Some(related) = &relationship.reference else { continue };
            if path.contains(&related.reference_id.as_str()) {
                continue;
            }
            if !direct.contains(related.reference_id.as_str()) && inherited.insert(related.reference_id.as_str()) {
                let base = type_label(&related.type_key);
                let count = counts.entry(base.clone()).or_default();
                let label = if *count == 0 { base } else { format!("{base} ({})", type_label(&relationship.relationship_type)) };
                *count += 1;
                rows.push((label, related.name.clone(), Some(related)));
            }
            path.push(&related.reference_id);
            walk(related, path, direct, inherited, counts, rows);
            path.pop();
        }
    }
    for f in fields {
        if let Some(reference) = &f.reference {
            let mut path = vec![reference.reference_id.as_str()];
            walk(reference, &mut path, &direct, &mut inherited, &mut counts, &mut rows);
        }
    }
    rows
}

/// The page.
pub fn item_page<'a>(
    clock: Clock,
    t: ItemMsg,
    screen: &'a ItemScreen,
    address: &'a Address,
    slug: &'a str,
    notice: Option<&'a BuyNotice>,
) -> impl Render + 'a {
    html! { <ItemDetail t={t} clock={clock} screen={screen} address={address} slug={slug} notice={notice} /> }
}

/// The page: breadcrumbs; the summary, the picture, the options and the market; the rail with
/// the listing or offer chosen; and the market book. Stacked on a phone; the picture beside the
/// rest from 48rem.
#[component(css)]
pub fn ItemDetail<'a>(
    t: ItemMsg,
    clock: Clock,
    screen: &'a ItemScreen,
    address: &'a Address,
    slug: &'a str,
    notice: Option<&'a BuyNotice>,
) -> impl Render {
    let item = &screen.item;
    let category = screen.categories.first();
    let image = item_image(item);
    let shots = item_shots(t, item);
    let p = Pilot::default();
    let fallback_alt = item.image_fallback.as_ref().map_or(t.page_default_product_image(), |f| f.alt.as_str());
    let alt = if item.product_asset_sets.is_empty() && item.image_urls.is_empty() {
        fallback_alt.to_owned()
    } else {
        t.page_image_alt(crate::text::item_msg::PageImageAlt { title: &item.title, index: 1 }).to_string()
    };
    let live = clock.keep(url::ItemLive { id: &item.catalog_item_id, state: address.clone() }.href());
    let live = MarketRedraw::keep(&live, &item_live_parts(clock, t, screen, address, slug).kept);
    html! {
        <nav class={Crumbs} aria-label="Breadcrumb">
            <ol>
                <li><a href={&on_marketplace("/")}>{t.page_home()}</a></li>
                match category {
                    Some(c) => {
                        for above in &c.ancestors {
                            <li>
                                match &above.slug {
                                    Some(slug) => { <a href={&on_marketplace(&format!("/categories/{slug}"))}>{&above.name}</a> }
                                    None => { <span>{&above.name}</span> }
                                }
                            </li>
                        }
                        <li><a href={&on_marketplace(&format!("/categories/{}", c.slug))}>{&c.name}</a></li>
                    }
                    None => { <li><a href={&on_marketplace("/search")}>{t.page_search()}</a></li> }
                }
                <li aria-current="page">{&item.title}</li>
            </ol>
        </nav>
        <div
            class={(Detail, Surface { elevation: Elevation::Flush }, Motion { effect: Effect::Controls })}
            data-surface-role="item-detail"
        >
            <header class={Summary}>
                <div class={Identity}>
                    // In shoppers' words, as the breadcrumbs have it. The template's name is the catalog's
                    // own, and each game's is worded differently.
                    if let Some(kind) = category
                        .map(CategoryName::in_full)
                        .or_else(|| item.blueprint.as_ref().map(|b| b.name.clone())) {
                        <p class={Eyebrow {}}>{kind}</p>
                    }
                    <h1 class={PageTitle {}}>{&item.title}</h1>
                    if let Some(subtitle) = &item.subtitle {
                        <p class={Subtitle}>{subtitle}</p>
                    }
                    if let Some(printing) = printing::unsaid(printing::of(item), item.subtitle.as_deref()) {
                        <p class={Printing}>{printing}</p>
                    }
                </div>
                if screen.product_id.is_some() {
                    <SaveToList t={t} screen={screen} address={address} slug={slug} notice={notice} />
                }
            </header>
            <div class={Media}>
                if shots.len() > 1 {
                    <Gallery shots={&shots} />
                } else {
                    match &image {
                        Some(image) => {
                            <img
                                src={&image.src}
                                srcset={image.srcset.as_deref()}
                                sizes={image.srcset.as_ref().map(|_| "(min-width: 768px) 308px, min(100vw, 276px)")}
                                width={image.width}
                                height={image.height}
                                fetchpriority="high"
                                alt={&alt}
                            >
                        }
                        None => {
                            <div class={NoImage}>
                                <MissingPicture caption={Some(t.page_image_coming_soon())} />
                            </div>
                        }
                    }
                }
                if !shots.is_empty() || image.is_some() {
                    <p class={CatalogLabel}>{p.evidence_catalog()}</p>
                }
            </div>
            <div class={MarketCol}>
                if screen.stale_listing {
                    <Stale
                        title={t.page_selected_listing_unavailable()}
                        text={t.page_selected_listing_unavailable_description()}
                    />
                } else if screen.stale_offer {
                    <Stale title={t.page_selected_offer_unavailable()} text={t.page_selected_offer_unavailable_description()} />
                }
                <Intent t={t} screen={screen} address={address} slug={slug} />
                <Selector t={t} screen={screen} address={address} slug={slug} />
                <MarketSummary t={t} screen={screen} />
                <Rail t={t} screen={screen} address={address} slug={slug} notice={notice} />
            </div>
            <div class={Below}>
                <Contents t={t} p={p} lines={&item.contents} />
                <MarketBook t={t} clock={clock} screen={screen} address={address} slug={slug} />
                <IncludedIn t={t} p={p} lines={&item.included_in} />
                if !screen.similar.is_empty() {
                    <Similar t={t} items={&screen.similar} />
                }
            </div>
        </div>
        <Dock t={t} screen={screen} address={address} slug={slug} />
        // The market parts again on each change to the item (`items::live`).
        <corten-live src={&live}></corten-live>
    }
}

/// The parts of the page `<corten-live>` draws again on a change to the item: the market
/// summary, market book, mobile dock and selected seller evidence. Don't replace purchase drafts.
pub fn item_live_parts(clock: Clock, t: ItemMsg, screen: &ItemScreen, address: &Address, slug: &str) -> MarketParts {
    let mut kept = vec![
        html! { <MarketSummary t={t} screen={screen} /> }.to_html(),
        html! { <MarketBook t={t} clock={clock} screen={screen} address={address} slug={slug} /> }.to_html(),
        html! { <Dock t={t} screen={screen} address={address} slug={slug} /> }.to_html(),
    ];
    // The chosen listing's photos.
    if address.market == Market::Buy && address.listing.is_some() {
        kept.push(html! { <SelectedEvidence screen={screen} address={address} slug={slug} /> }.to_html());
    }
    MarketParts { kept, fresh: String::new() }
}

#[component(css = ItemDetail)]
fn SelectedEvidence<'a>(screen: &'a ItemScreen, address: &'a Address, slug: &'a str) -> impl Render {
    let refresh = url::Item { slug, state: address.clone(), after: Default::default() }.href();
    let selected = screen
        .selected_listing()
        .filter(|l| screen.listing_explicit && screen.product_id.as_deref() == Some(l.product_id.as_str()));
    html! {
        <div id={SelectedEvidenceId}>
            if let Some(l) = selected {
                <super::listing_evidence::ListingEvidence p={Pilot::default()} listing={l} refresh={&refresh} />
            }
        </div>
    }
}

/// Marketplace's mobile action dock (`CommerceActionBar` in `MarketplaceProductMobileActionDock`),
/// held at the bottom of the screen below 80rem: the price, then Buy, Sell and Watch, or one
/// Select options while the options name no product. Marketplace's buttons open the rail's card in
/// a bottom sheet, which needs its script. The pilot's are links to the rail on that side
/// (`#rail-title`), so they work without JavaScript, and the rail is the one form.
#[component(css = ItemDetail)]
fn Dock<'a>(t: ItemMsg, screen: &'a ItemScreen, address: &'a Address, slug: &'a str) -> impl Render {
    let to_rail = move |market: Market| {
        format!("{}#rail-title", url::Item { slug, state: address.with_market(market), after: Default::default() }.href())
    };
    let track = move |market: Market| {
        let (workflow, selection) = screen.rail_labels(market);
        analytics::railIntent(true, market.as_str(), workflow, selection, screen.rail_viewer(), "mobile_action_bar")
    };
    let summary = &screen.summary;
    let price = match screen.market {
        Market::Buy if screen.selected_listing().is_some() => screen.selected_listing().map(|l| listing_price(t, l)),
        Market::Sell => screen.offers.first().map(|o| offer_price(t, o)),
        _ => summary
            .lowest_price_currency_code
            .as_ref()
            .map(|_| money(t, summary.lowest_price_amount.as_deref(), summary.lowest_price_currency_code.as_deref())),
    };
    let price = price.unwrap_or_else(|| {
        MoneyDisplay::Fallback(nothing_open(screen).unwrap_or_else(|| t.view_market_price_unavailable()).to_owned())
    });
    html! {
        <div class={Dock} id="item-dock">
            <nav class={(DockBar, Motion { effect: Effect::Controls })} aria-label={t.page_choose_market_intent()}>
                if screen.product_id.is_some() {
                    <p class={DockPrice}>{&price}</p>
                    <div class={DockActions}>
                        <a
                            class={Chip {}}
                            aria-current={(screen.market == Market::Buy).then_some("page")}
                            href={&to_rail(Market::Buy)}
                            on:click={track(Market::Buy)}
                        >
                            {t.page_buy_2()}
                        </a>
                        <a
                            class={Chip {}}
                            aria-current={(screen.market == Market::Sell).then_some("page")}
                            href={&to_rail(Market::Sell)}
                            on:click={track(Market::Sell)}
                        >
                            {t.route_sell_2()}
                        </a>
                        <a
                            class={Chip {}}
                            aria-current={(screen.market == Market::Watch).then_some("page")}
                            href={&to_rail(Market::Watch)}
                            on:click={track(Market::Watch)}
                        >
                            {t.route_watch()}
                        </a>
                    </div>
                } else {
                    <a class={(primary(), Wide)} href={SelectOptionsId.fragment()}>{t.page_select_options()}</a>
                }
            </nav>
        </div>
    }
}

/// Marketplace's `ImageGallery` with its thumbnails on the left: one picture at a time, picked by
/// its thumbnail. Each thumbnail is a radio button (no form: it posts nothing) drawn before its
/// picture, and the stylesheet shows the picture after the checked one, so it needs no script, and
/// arrow keys move through them. A picture not shown is `loading="lazy"`, so the browser does not
/// fetch it until it is picked.
#[component(css = ItemDetail)]
fn Gallery<'a>(shots: &'a [Shot]) -> impl Render {
    html! {
        <div class={(Gallery, Motion { effect: Effect::Gallery })} on:connect={gesture::photos(target, signal)}>
            for (i, shot) in shots.iter().enumerate() {
                <label class={Thumb}>
                    <input
                        id={(ItemChoiceId, "-photo-", i)}
                        type="radio"
                        name="item-gallery"
                        checked={i == 0}
                        aria-label={&shot.alt}
                    >
                    <img src={&shot.thumb} alt="" width="64" height="64" loading="lazy" decoding="async">
                </label>
                <img
                    class={Shot}
                    draggable="false"
                    src={&shot.image.src}
                    srcset={shot.image.srcset.as_deref()}
                    sizes={shot.image.srcset.as_ref().map(|_| "(min-width: 768px) 308px, min(100vw, 276px)")}
                    width={shot.image.width}
                    height={shot.image.height}
                    loading={if i == 0 { "eager" } else { "lazy" }}
                    fetchpriority={(i == 0).then_some("high")}
                    alt={&shot.alt}
                >
            }
        </div>
    }
}

/// What the lines about one thing say of it, each once: how many there are in every copy of the product, or what
/// there is when it is not in every copy. Nothing when the catalog does not know how many.
fn inclusion(p: Pilot, lines: &[&ContentLine], sure: impl Fn(u32) -> String) -> Vec<String> {
    let mut notes = Vec::new();
    for line in lines {
        let guaranteed = line.inclusion_policy_id.as_deref() == Some(GUARANTEED);
        let policy = line.inclusion_policy_label.as_deref().filter(|label| !label.is_empty());
        let note = match (line.quantity, policy) {
            (Some(count), _) if guaranteed => sure(count),
            (Some(count), Some(policy)) => {
                p.item_contents_policy_quantity(crate::text::pilot::ItemContentsPolicyQuantity { policy, count }).to_string()
            }
            (Some(count), None) => p.item_contents_when_included(count).to_string(),
            (None, Some(policy)) if !guaranteed => policy.to_owned(),
            (None, _) => continue,
        };
        if !notes.contains(&note) {
            notes.push(note);
        }
    }
    notes
}

/// Catalog's policy for a part every copy of the product has (`pcp_seed_guaranteed`).
const GUARANTEED: &str = "pcp_seed_guaranteed";

/// The items at the other end that can be looked at, each with the lines about it. A line about some versions of
/// the product alone is left out, since nothing here says which.
fn linked<'a>(
    lines: &'a [ContentLine],
    end: impl Fn(&'a ContentLine) -> Option<&'a LinkedItem>,
) -> Vec<(&'a SimilarItem, Vec<&'a ContentLine>)> {
    let mut found: Vec<(&SimilarItem, Vec<&ContentLine>)> = Vec::new();
    for line in lines.iter().filter(|line| line.container_selected_options.as_ref().is_none_or(Vec::is_empty)) {
        let Some(LinkedItem { item, .. }) = end(line).filter(|linked| linked.status == "active") else { continue };
        match found.iter_mut().find(|(other, _)| other.catalog_item_id == item.catalog_item_id) {
            Some((_, lines)) => lines.push(line),
            None => found.push((item, vec![line])),
        }
    }
    found
}

/// What comes in a sealed product. Above the market book, because it is what the price buys.
#[component(css = ItemDetail)]
fn Contents<'a>(t: ItemMsg, p: Pilot, lines: &'a [ContentLine]) -> impl Render {
    let inside = linked(lines, |line| line.contained_item.as_ref());
    html! {
        if !inside.is_empty() {
            <section class={SimilarSection} aria-labelledby="item-contents">
                <h2 class={PartTitle {}} id="item-contents">{p.item_contents_title()}</h2>
                <p class={Muted}>{p.item_contents_about()}</p>
                <ul class={ItemShelf {}}>
                    for (item, lines) in &inside {
                        <Alike
                            t={t}
                            item={item}
                            notes={inclusion(p, lines, |n| p.item_contents_quantity(n).to_string())}
                            similar={false}
                        />
                    }
                </ul>
            </section>
        }
    }
}

/// The products a card, or anything else, comes in.
#[component(css = ItemDetail)]
fn IncludedIn<'a>(t: ItemMsg, p: Pilot, lines: &'a [ContentLine]) -> impl Render {
    let products = linked(lines, |line| line.container_item.as_ref());
    html! {
        if !products.is_empty() {
            <section class={SimilarSection} aria-labelledby="item-included-in">
                <h2 class={PartTitle {}} id="item-included-in">{p.item_included_in_title()}</h2>
                <ul class={ItemShelf {}}>
                    for (item, lines) in &products {
                        <Alike
                            t={t}
                            item={item}
                            notes={inclusion(p, lines, |n| p.item_included_in_quantity(n).to_string())}
                            similar={false}
                        />
                    }
                </ul>
            </section>
        }
    }
}

/// Items like this one, a shelf of the tiles Browse draws. Below the market book, so each picture is
/// `loading="lazy"`.
#[component(css = ItemDetail)]
fn Similar<'a>(t: ItemMsg, items: &'a [SimilarItem]) -> impl Render {
    html! {
        <section class={SimilarSection} aria-labelledby="similar-items">
            <h2 class={PartTitle {}} id="similar-items">{t.similar_title()}</h2>
            <ul class={ItemShelf {}}>
                for item in items {
                    <Alike t={t} item={item} notes={Vec::new()} similar={true} />
                }
            </ul>
        </section>
    }
}

/// A tile of a shelf on this page. Only a recommendation (`similar`) counts as one when it is chosen.
#[component(css = ItemDetail)]
fn Alike<'a>(t: ItemMsg, item: &'a SimilarItem, notes: Vec<String>, similar: bool) -> impl Render {
    let slug = if item.slug.is_empty() { item.catalog_item_id.as_str() } else { item.slug.as_str() };
    let href = url::Item { slug, state: Address::default(), after: Default::default() };
    let image = similar_image(item);
    let search = SearchMsg::default();
    let name = search.card_view_details_for(&identity(search, item)).to_string();
    html! {
        <li class={ItemTile {}}>
            <a class={TileStage {}} href={&href} tabindex="-1" aria-hidden="true" on:click={similar.then(analytics::similarItem)}>
                <TileArt image={image.as_ref()} missing={t.page_image_coming_soon()} priority={false} />
            </a>
            <div class={TileBody {}}>
                <h3 class={(SubTitle {}, TileTitle {})}>
                    <a href={&href} aria-label={&name} on:click={similar.then(analytics::similarItem)}>{&item.title}</a>
                </h3>
                if let Some(subtitle) = item.subtitle.as_deref().filter(|s| !s.is_empty()) {
                    <p class={TileNote {}}>{subtitle}</p>
                }
                if let Some(printing) = item.printing() {
                    <p class={TilePrinting {}}>{printing}</p>
                }
                for note in notes.iter() {
                    <p class={TileNote {}}>{note}</p>
                }
            </div>
        </li>
    }
}

/// A similar item's card picture (`buildDiscoveryProductAssetImage(.., "search-card", ..)`, then
/// the first image, then the card back when it stays, at its card size).
pub fn similar_image(item: &SimilarItem) -> Option<Image> {
    for set in &item.product_asset_sets {
        let mut variants: Vec<_> = set.variants.iter().filter(|v| v.role == "search-card").collect();
        variants.sort_by_key(|v| v.width);
        if let Some(one) = variants.iter().find(|v| v.density == 1).or(variants.first()) {
            let srcset = variants.iter().map(|v| format!("{} {}w", on_marketplace(&v.public_url), v.width)).collect::<Vec<_>>();
            return Some(Image {
                src: on_marketplace(&one.public_url),
                srcset: Some(srcset.join(", ")),
                width: Some(one.width),
                height: Some(one.height),
            });
        }
    }
    if let Some(url) = item.image_urls.first() {
        return Some(Image { src: on_marketplace(url), srcset: None, width: None, height: None });
    }
    let fallback = item.image_fallback.as_ref().filter(|f| f.usage == "permanent")?;
    let card = fallback.variants.get("card");
    let srcset = card.map(|v| {
        [(v.one_x.as_deref(), "1x"), (v.two_x.as_deref(), "2x")]
            .into_iter()
            .filter_map(|(url, density)| url.map(|url| format!("{} {density}", on_marketplace(url))))
            .collect::<Vec<_>>()
            .join(", ")
    });
    Some(Image { src: on_marketplace(&fallback.url), srcset: srcset.filter(|s| !s.is_empty()), width: None, height: None })
}

/// The Sales tab (`ItemDetailMarketPanel`): the spread, then for each currency the product has
/// sold in its last sale, its 30- and 90-day medians and its sale prices over the range, which are
/// links. Neutral words only, as marketplace's: counts, prices and dates.
#[component(css = ItemDetail)]
fn Sales<'a>(t: ItemMsg, clock: Clock, screen: &'a ItemScreen, address: &'a Address, slug: &'a str) -> impl Render {
    let p = Pilot::default();
    let again = url::Item { slug, state: address.clone(), after: Default::default() }.href();
    html! {
        <div class={Panel}>
            match &screen.history {
                Some(History::NoProduct) => {
                    <EmptyState title={t.panel_select_condition_title()}>
                        <p>{t.panel_select_condition_description()}</p>
                    </EmptyState>
                }
                Some(History::Failed) => {
                    <div class={Callout::WARNING} role="alert">
                        <p class={Strong}>{t.panel_error_title()}</p>
                        <p>{t.panel_error_description()}</p>
                        <a class={outline()} href={&again} data-reload>{p.error_retry()}</a>
                    </div>
                }
                Some(History::Read { stats, series }) => {
                    <SalesRead
                        t={t}
                        clock={clock}
                        stats={stats}
                        series={series}
                        title={&screen.item.title}
                        address={address}
                        slug={slug}
                    />
                }
                // A refused form's page does not read the history again: the page itself does.
                None => {
                    <p class={Count}>
                        <a
                            data-keep-place
                            href={&again}
                            on:click={book_choices::keepFocus(event, ElementId::of(&ItemChoiceBookId(Book::Sales.as_str())))}
                        >
                            {p.item_sales_again()}
                        </a>
                    </p>
                }
            }
        </div>
    }
}

/// One currency's numbers and chart on the Sales tab.
struct CurrencySales {
    heading: Option<String>,
    sold: (MoneyDisplay, Option<String>),
    m30: (MoneyDisplay, String),
    m90: (MoneyDisplay, String),
    chart: SalesChart,
    currency_key: String,
}

/// The Sales tab's numbers and chart, once read.
#[component(css = ItemDetail)]
fn SalesRead<'a>(
    t: ItemMsg,
    clock: Clock,
    stats: &'a crate::api::MarketStats,
    series: &'a [(String, Vec<RollupPoint>)],
    title: &'a str,
    address: &'a Address,
    slug: &'a str,
) -> impl Render {
    let minimum = stats.stat_hygiene.as_ref().map_or(3, |h| h.minimum_trade_sample);
    let markers = stats.display_policy.as_ref().is_none_or(|d| d.show_verified_markers);
    let (spread, spread_note) = spread(t, stats.market_state.as_ref());
    let aggregates: Vec<Option<&MarketAggregate>> =
        if stats.aggregates.is_empty() { vec![None] } else { stats.aggregates.iter().map(Some).collect() };
    let several = stats.aggregates.len() > 1;
    let groups: Vec<CurrencySales> = aggregates
        .into_iter()
        .map(|aggregate| {
            let currency = aggregate.map(|a| a.currency_code.as_str());
            let points: &[RollupPoint] =
                series.iter().find(|(c, _)| Some(c.as_str()) == currency).map_or(&[], |(_, points)| points.as_slice());
            CurrencySales {
                heading: currency.filter(|_| several).map(|c| t.panel_currency_group(c).to_string()),
                sold: last_sold(clock, t, aggregate),
                m30: median(t, aggregate, 30, minimum),
                m90: median(t, aggregate, 90, minimum),
                chart: SalesChart::of(t, points, currency, markers),
                currency_key: currency.unwrap_or("none").to_ascii_lowercase(),
            }
        })
        .collect();
    let label = t.panel_chart_label(title).to_string();
    html! {
        <dl class={KitStats { surface: StatsSurface::Cards }}>
            <Stat
                label={t.panel_spread_label()}
                value={html! { <StatValue value={&spread} /> }}
                note={spread_note.as_deref()}
                tone={StatTone::Neutral}
            />
        </dl>
        for group in &groups {
            <section class={SalesGroup}>
                if let Some(heading) = &group.heading {
                    <h3 class={Label}>{heading}</h3>
                }
                <dl class={KitStats { surface: StatsSurface::Cards }}>
                    <Stat
                        label={t.panel_last_sold_label()}
                        value={html! { <StatValue value={&group.sold.0} /> }}
                        note={group.sold.1.as_deref()}
                        tone={StatTone::Neutral}
                    />
                    <Stat
                        label={t.panel_median30d_label()}
                        value={html! { <StatValue value={&group.m30.0} /> }}
                        note={group.m30.1.as_str()}
                        tone={StatTone::Neutral}
                    />
                    <Stat
                        label={t.panel_median90d_label()}
                        value={html! { <StatValue value={&group.m90.0} /> }}
                        note={group.m90.1.as_str()}
                        tone={StatTone::Neutral}
                    />
                </dl>
                <Ranges t={t} address={address} slug={slug} currency_key={&group.currency_key} />
                match &group.chart.chart {
                    Chart::Plot(plot) => {
                        <TimeSeries
                            plot={plot}
                            label={&label}
                            summary={&group.chart.summary}
                            summary_id={&format!("sales-summary-{}", group.currency_key)}
                        />
                    }
                    Chart::Empty => {
                        <EmptyState title={t.panel_chart_empty_title()}>
                            <p>{t.panel_chart_empty_description()}</p>
                        </EmptyState>
                    }
                    Chart::Insufficient => {
                        <EmptyState title={t.panel_chart_insufficient_title()}>
                            <p>{t.panel_chart_insufficient_description()}</p>
                        </EmptyState>
                    }
                }
            </section>
        }
    }
}

/// The chart's time range, each a link to the page with it (`SegmentedControl`, as wide as its
/// choices: the kit's `SegmentedLinks`). Marketplace
/// draws it only above a plot; the pilot draws it above an empty chart too, since a wider range
/// may have the sales a narrow one lacks.
#[component(css = ItemDetail)]
fn Ranges<'a>(t: ItemMsg, address: &'a Address, slug: &'a str, currency_key: &'a str) -> impl Render {
    let range = move |r: Range| {
        url::Item { slug, state: address.with_range(r), after: Default::default() }.at(SalesRangesId(currency_key)).href()
    };
    let current = move |r: Range| (address.range == r).then_some("page");
    html! {
        <nav
            id={SalesRangesId(currency_key)}
            class={(SegmentedLinks { width: SegmentedWidth::Fit }, ChartRanges)}
            aria-label={t.panel_range_selector_label()}
        >
            for r in Range::EVERY {
                <a
                    id={(ItemChoiceId, "-sales-summary-", currency_key, format!("-{}", r.as_str()))}
                    data-keep-place
                    href={&range(r)}
                    aria-current={current(r)}
                >
                    {range_label(t, r)}
                </a>
            }
        </nav>
    }
}

fn range_label(t: ItemMsg, range: Range) -> &'static str {
    match range {
        Range::Days30 => t.panel_range_30d(),
        Range::Days90 => t.panel_range_90d(),
        Range::Year => t.panel_range_1y(),
        Range::All => t.panel_range_all(),
    }
}

/// The spread and what it is between (`formatSpread`): ask and bid, or only one of them.
fn spread(t: ItemMsg, state: Option<&MarketState>) -> (MoneyDisplay, Option<String>) {
    // Marketplace formats these without a currency, which it reads as dollars.
    let usd = |amount: &str| money(t, Some(amount), Some("USD"));
    let unavailable = || MoneyDisplay::Fallback(t.panel_unavailable().to_owned());
    let Some(state) = state else { return (unavailable(), None) };
    let ask = state.min_ask_amount.as_deref().filter(|a| !a.is_empty());
    let bid = state.max_bid_amount.as_deref().filter(|a| !a.is_empty());
    match (ask, bid) {
        (Some(ask), Some(bid)) => (
            state.spread_amount.as_deref().filter(|a| !a.is_empty()).map_or_else(unavailable, usd),
            Some(
                t.panel_ask_and_bid(crate::text::item_msg::PanelAskAndBid { ask: usd(ask).text(), bid: usd(bid).text() })
                    .to_string(),
            ),
        ),
        (Some(ask), None) => (usd(ask), Some(t.panel_ask_only().to_owned())),
        (None, Some(bid)) => (usd(bid), Some(t.panel_bid_only().to_owned())),
        (None, None) => (unavailable(), None),
    }
}

/// The last sale and when (`formatLastSold`).
fn last_sold(clock: Clock, t: ItemMsg, aggregate: Option<&MarketAggregate>) -> (MoneyDisplay, Option<String>) {
    let Some((aggregate, at)) = aggregate.and_then(|a| a.last_sold_at.as_deref().map(|at| (a, at))) else {
        return (MoneyDisplay::Fallback(t.panel_no_sales_yet().to_owned()), None);
    };
    let date = clock.moment(at);
    (
        money(t, aggregate.last_sold_price_amount.as_deref(), Some(&aggregate.currency_code)),
        Some(t.panel_sold_on(&date).to_string()),
    )
}

/// A window's median, or why it is not shown (`formatMedianWindow`): no sales, or fewer than
/// the minimum sample.
fn median(t: ItemMsg, aggregate: Option<&MarketAggregate>, days: u32, minimum: u64) -> (MoneyDisplay, String) {
    let (amount, volume, trades) = match (aggregate, days) {
        (Some(a), 30) => (a.median_price30d.as_deref(), a.volume30d, a.trade_count30d),
        (Some(a), _) => (a.median_price90d.as_deref(), a.volume90d, a.trade_count90d),
        (None, _) => (None, 0, 0),
    };
    if let (Some(a), Some(amount)) = (aggregate, amount.filter(|m| !m.is_empty())) {
        let sold = if volume == 1 {
            t.panel_units_sold_singular(volume).to_string()
        } else {
            t.panel_units_sold_plural(volume).to_string()
        };
        return (money(t, Some(amount), Some(&a.currency_code)), sold);
    }
    let unavailable = MoneyDisplay::Fallback(t.panel_unavailable().to_owned());
    if trades == 0 {
        return (unavailable, t.panel_no_sales_in_window(days).to_string());
    }
    let note = if trades == 1 {
        t.panel_median_suppressed_singular(crate::text::item_msg::PanelMedianSuppressedSingular {
            count: trades,
            days,
            minimum_sample: minimum,
        })
        .to_string()
    } else {
        t.panel_median_suppressed_plural(crate::text::item_msg::PanelMedianSuppressedPlural {
            count: trades,
            days,
            minimum_sample: minimum,
        })
        .to_string()
    };
    (unavailable, note)
}

/// A currency's sale prices as a chart (`TimeSeriesChart`, drawn by `platform::chart`): the line
/// of each period's last price, the band from its lowest to its highest, a mark on each period
/// with a verified sale, and the summary a screen reader reads.
struct SalesChart {
    chart: Chart,
    summary: String,
}

impl SalesChart {
    fn of(t: ItemMsg, points: &[RollupPoint], currency: Option<&str>, markers: bool) -> Self {
        let p = Pilot::default();
        let price = |v: f64| money(t, Some(&format!("{v:.2}")), currency);
        let amount = |a: &Option<String>| a.as_deref().and_then(|a| a.parse::<f64>().ok());
        let mut sorted: Vec<&RollupPoint> = points.iter().collect();
        sorted.sort_by(|a, b| a.day.cmp(&b.day));
        let mut marks = Vec::new();
        let chart = Chart::of(
            sorted
                .iter()
                .map(|point| {
                    let value = amount(&point.last_price_amount);
                    let mark = value.filter(|_| markers && point.verified_trade_count > 0).map(|v| {
                        let label = t
                            .panel_verified_sale_marker(crate::text::item_msg::PanelVerifiedSaleMarker {
                                price: price(v).text(),
                                date: &point.day,
                            })
                            .to_string();
                        marks.push(label.clone());
                        label
                    });
                    // A period without a price is left out, its band too.
                    let band = value.and(amount(&point.min_price_amount).zip(amount(&point.max_price_amount)));
                    chart::Point { day: &point.day, value, band, mark }
                })
                .collect(),
        );
        let name = t.panel_chart_series_name();
        let mut summary = match &chart {
            Chart::Plot(plot) => p
                .item_chart_summary(crate::text::pilot::ItemChartSummary {
                    name,
                    count: plot.count,
                    min: price(plot.min).text(),
                    max: price(plot.max).text(),
                })
                .to_string(),
            Chart::Empty | Chart::Insufficient => String::new(),
        };
        for label in &marks {
            summary.push(' ');
            summary.push_str(&p.item_chart_marker(crate::text::pilot::ItemChartMarker { name, label }).to_string());
        }
        SalesChart { chart, summary }
    }
}

/// A listing or offer the address chose that the market no longer has.
#[component(css = ItemDetail)]
fn Stale<'a>(title: &'a str, text: &'a str) -> impl Render {
    html! {
        <div class={Callout::WARNING} role="status">
            <p class={Strong}>{title}</p>
            <p>{text}</p>
        </div>
    }
}

/// Buy, Sell or Watch (`SegmentedControl` "Choose market intent"), each a link to the same page
/// on that side, sharing the rail's width (the kit's `SegmentedLinks` with `Fill`).
#[component(css = ItemDetail)]
fn Intent<'a>(t: ItemMsg, screen: &'a ItemScreen, address: &'a Address, slug: &'a str) -> impl Render {
    let link = move |market: Market| url::Item { slug, state: address.with_market(market), after: Default::default() }.href();
    let current = move |market: Market| (screen.market == market).then_some("page");
    let track = move |market: Market| {
        let (workflow, selection) = screen.rail_labels(market);
        let changed = screen.market != market;
        analytics::railIntent(changed, market.as_str(), workflow, selection, screen.rail_viewer(), "desktop_rail")
    };
    html! {
        <nav
            class={SegmentedLinks { width: SegmentedWidth::Fill }}
            aria-label={t.page_choose_market_intent()}
            data-market-intents
        >
            <a
                id={(ItemChoiceId, "-intent-buy")}
                data-keep-place
                href={&link(Market::Buy)}
                aria-current={current(Market::Buy)}
                on:click={track(Market::Buy)}
            >
                {t.page_buy()}
            </a>
            <a
                id={(ItemChoiceId, "-intent-sell")}
                data-keep-place
                href={&link(Market::Sell)}
                aria-current={current(Market::Sell)}
                on:click={track(Market::Sell)}
            >
                {t.page_sell()}
            </a>
            <a
                id={(ItemChoiceId, "-intent-watch")}
                data-keep-place
                href={&link(Market::Watch)}
                aria-current={current(Market::Watch)}
                on:click={track(Market::Watch)}
            >
                {t.page_watch()}
            </a>
        </nav>
    }
}

/// What an option's market is, after its name: "2 from $389.00", "1 requested from $380.00", or
/// "none".
fn option_note(t: ItemMsg, market: Market, summary: Option<&OptionMarket>) -> String {
    let Some(summary) = summary else { return nothing_in(market).to_owned() };
    let price = summary.price.as_ref().map_or_else(|| money(t, None, None), |p| money(t, Some(&p.amount), Some(&p.currency)));
    if market == Market::Sell {
        t.page_offer_option_summary(crate::text::item_msg::PageOfferOptionSummary { count: summary.count, price: price.text() })
            .to_string()
    } else {
        t.page_option_summary(crate::text::item_msg::PageOptionSummary { count: summary.count, price: price.text() }).to_string()
    }
}

/// The product's options (`ProductSelector`): each dimension that applies, five options or fewer
/// as links, more as a GET form; "Any" takes the dimension's option away.
#[component(css = ItemDetail)]
fn Selector<'a>(t: ItemMsg, screen: &'a ItemScreen, address: &'a Address, slug: &'a str) -> impl Render {
    let schema = screen.item.product_schema.as_ref().filter(|s| !s.dimensions.is_empty());
    let picks = &screen.picks;
    let chosen = screen.chosen();
    let current = if chosen.is_empty() {
        if picks.is_empty() { t.page_all_listings() } else { t.page_filtered_active_listings() }
    } else {
        ""
    };
    html! {
        if let Some(schema) = schema {
            <section class={Card} id={SelectOptionsId} aria-labelledby="choose-options">
                <h2 class={PartTitle {}} id="choose-options">{t.page_choose_options()}</h2>
                for dimension in active_dimensions(schema, picks) {
                    <DimensionChoice t={t} screen={screen} address={address} slug={slug} dimension={dimension} />
                }
                <h3 class={Label}>{t.page_chosen_options()}</h3>
                if chosen.is_empty() {
                    <p class={Muted}>{current}</p>
                } else {
                    <ul class={Chips}>
                        for (dimension, option) in &chosen {
                            <li class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>
                                {*dimension} " " <strong>{*option}</strong>
                            </li>
                        }
                    </ul>
                }
            </section>
        }
    }
}

/// One dimension's options.
#[component(css = ItemDetail)]
fn DimensionChoice<'a>(
    t: ItemMsg,
    screen: &'a ItemScreen,
    address: &'a Address,
    slug: &'a str,
    dimension: &'a crate::api::Dimension,
) -> impl Render {
    let schema = screen.item.product_schema.as_ref();
    let picks = &screen.picks;
    let id = dimension.dimension_id.as_str();
    let selected = picks.get(id);
    let options = ordered_options(dimension, picks);
    let summaries = screen.option_summaries.get(id);
    let note = move |option: &str| option_note(t, screen.market, summaries.and_then(|s| s.get(option)).and_then(Option::as_ref));
    let with = move |option: Option<&str>| -> String {
        let Some(schema) = schema else { return String::new() };
        let mut next: Picks = picks.clone();
        match option {
            Some(option) => {
                next.insert(id.to_owned(), option.to_owned());
            }
            None => {
                next.remove(id);
            }
        }
        let next = normalize(schema, &next);
        url::Item { slug, state: address.with_picks(schema, &next, option.is_none().then_some(id)), after: Default::default() }
            .href()
    };
    let name = format!("dimension.{id}");
    html! {
        <div class={DimensionBlock}>
            if options.len() <= 5 {
                <p class={Label} id={&format!("dim-{id}")}>{&dimension.dimension_name}</p>
                <ul class={Options} aria-labelledby={&format!("dim-{id}")}>
                    <li>
                        <a
                            id={(ItemChoiceId, "-any-", id)}
                            class={OptionLink}
                            data-keep-place
                            href={&with(None)}
                            aria-current={selected.is_none().then_some("true")}
                        >
                            {t.selector_any()}
                        </a>
                    </li>
                    for option in &options {
                        <li>
                            <a
                                id={(ItemChoiceId, "-option-", format!("{id}-{}", option.option_id))}
                                class={OptionLink}
                                data-keep-place
                                href={&with(Some(&option.option_id))}
                                aria-current={(selected == Some(&option.option_id)).then_some("true")}
                            >
                                <span class={Strong}>{option_label(option)}</span>
                                <span class={Note}>{note(&option.option_id)}</span>
                            </a>
                        </li>
                    }
                </ul>
            } else {
                let other_picks: Picks = picks.iter().filter(|(d, _)| d.as_str() != id).map(|(d, o)| (d.clone(), o.clone())).collect();
                let state = schema.map_or_else(Vec::new, |schema| address.with_picks(schema, &other_picks, None).pairs());
                let action = url::Item { slug, state: Default::default(), after: Default::default() };
                <form class={Pick} method="get" action={action} autocomplete="off" data-keep-place>
                    for (key, value) in &state {
                        <input type="hidden" name={key} value={value}>
                    }
                    <label class={Label} for={&format!("dim-{id}")}>{&dimension.dimension_name}</label>
                    <div class={PickRow}>
                        <select id={&format!("dim-{id}")} name={&name}>
                            <option value="any" selected={selected.is_none()}>{t.selector_any()}</option>
                            for option in &options {
                                <option value={&option.option_id} selected={selected == Some(&option.option_id)}>
                                    {format!("{} \u{b7} {}", option_label(option), note(&option.option_id))}
                                </option>
                            }
                        </select>
                        <button id={(ItemChoiceId, "-apply-", id)} class={outline()} type="submit">
                            {t.page_select()}
                        </button>
                    </div>
                </form>
            }
        </div>
    }
}

/// The words for a side of the market with nothing on it.
fn nothing_in(market: Market) -> &'static str {
    let p = Pilot::default();
    if market == Market::Sell { p.item_no_offers() } else { p.item_no_listings() }
}

/// Those words when the options shown have no offer to sell to, or no listing to buy.
fn nothing_open(screen: &ItemScreen) -> Option<&'static str> {
    let nothing = match screen.market {
        Market::Sell => screen.offers.is_empty(),
        Market::Buy | Market::Watch => screen.summary.active_listing_count == 0,
    };
    nothing.then(|| nothing_in(screen.market))
}

/// The market for the options chosen (`MarketplaceMarketSummary`): the lowest price or the best
/// offer, and three facts. With nothing on this side it says so once, without a row of zeros; the
/// rail below says what to do next. Where the rail below leads with a listing's or an offer's own price, this
/// is one short strip, so the page does not open with the same amount twice.
#[component(css = ItemDetail)]
fn MarketSummary<'a>(t: ItemMsg, screen: &'a ItemScreen) -> impl Render {
    let sell = screen.market == Market::Sell;
    let s = &screen.summary;
    let price = if sell {
        let currency = {
            let mut currencies = screen.offers.iter().map(|o| o.price_currency_code.as_deref());
            match currencies.next().flatten() {
                Some(first) if currencies.all(|c| c == Some(first)) => Some(first),
                _ => None,
            }
        };
        let best = screen.offers.first().filter(|o| platform::money::cents(&o.price_amount).is_some());
        money(t, best.map(|o| o.price_amount.as_str()), currency)
    } else if s.lowest_price_currency_code.is_some() {
        money(t, s.lowest_price_amount.as_deref(), s.lowest_price_currency_code.as_deref())
    } else {
        MoneyDisplay::Fallback(t.view_market_price_unavailable().to_owned())
    };
    let led = match screen.market {
        Market::Buy => screen.selected_listing().is_some(),
        Market::Sell => screen.selected_offer().is_some(),
        Market::Watch => false,
    };
    let can_select_options = screen.item.product_schema.as_ref().is_some_and(|schema| !schema.dimensions.is_empty());
    // The options chosen are listed above, under the choices. This says what the price covers without any.
    let note = (!led && can_select_options && screen.chosen().is_empty()).then(|| match (sell, screen.picks.is_empty()) {
        (true, true) => t.page_all_offers(),
        (true, false) => t.page_filtered_offers(),
        (false, true) => t.page_all_active_listings(),
        (false, false) => t.page_filtered_active_listings(),
    });
    let facts: [(&str, u64); 3] = if sell {
        [
            (t.page_requested(), screen.offers.iter().map(|o| o.quantity_requested).sum()),
            (t.page_offers(), screen.offers.len() as u64),
            (t.page_buyers(), s.buyers as u64),
        ]
    } else {
        [
            (t.page_available(), s.total_visible_quantity),
            (t.page_listings(), s.active_listing_count as u64),
            (t.page_sellers(), s.sellers as u64),
        ]
    };
    html! {
        <section class={(Card, led.then_some(Brief))} id="market-summary" aria-labelledby="market-price">
            <p class={Label} id="market-price">{if sell { t.page_best_offer() } else { t.page_lowest_ask() }}</p>
            if let Some(nothing) = nothing_open(screen) {
                <p class={NoPrice}>{nothing}</p>
                // The options hide some. With none at all, the rail and the book say so below.
                if sell && screen.all_offers > 0 {
                    <p class={Muted}>{t.page_no_offers_match_these_filters()}</p>
                } else if !sell && screen.all_listings > 0 {
                    <p class={Muted}>{t.page_no_active_listings_match_these_filters()}</p>
                }
            } else {
                <p class={Price}>{&price}</p>
                if let Some(note) = note {
                    <p class={Muted}>{note}</p>
                }
                <dl class={Facts}>
                    for (label, value) in facts {
                        <div>
                            <dt>{label}</dt>
                            <dd>{t.number(value)}</dd>
                        </div>
                    }
                </dl>
            }
        </section>
    }
}

/// What the buyer would act on, and the buy forms (marketplace's purchase section): for the listing
/// shown, Buy this listing and Add listing to Buy Cart; for the product chosen (folded under the
/// listing when there is one), Add product to Buy Cart and Buy best match. Each is a plain form,
/// so it works without JavaScript (`buying`). A write that is not known to have applied holds the
/// adds until the buyer sends it again or looks at the cart. On the Sell tab, the sell forms
/// (`SellForms`); on Watch, the alerts (`WatchForms`).
#[component(css = ItemDetail)]
fn Rail<'a>(
    t: ItemMsg,
    screen: &'a ItemScreen,
    address: &'a Address,
    slug: &'a str,
    notice: Option<&'a BuyNotice>,
) -> impl Render {
    let p = Pilot::default();
    let sell = screen.market == Market::Sell;
    let watch = screen.market == Market::Watch;
    let listing = (screen.market == Market::Buy).then(|| screen.selected_listing()).flatten();
    let inspect = listing.filter(|_| address.listing.is_none()).map(|l| {
        format!("{}#rail-title", url::Item { slug, state: address.with_listing(&l.listing_id), after: Default::default() }.href())
    });
    let offer = sell.then(|| screen.selected_offer()).flatten();
    let title = match (listing, offer) {
        _ if watch => t.route_watch(),
        (Some(_), _) if screen.listing_explicit => t.page_selected_listing(),
        // The first of listings whose sellers are all at capacity: none of them is available.
        (Some(l), _) if l.seller_at_capacity => p.item_buy_title(),
        (Some(_), _) => t.route_best_available_listing(),
        (_, Some(_)) if screen.offer_explicit => t.route_selected_offer_heading(),
        (_, Some(_)) => t.route_best_offer_heading(),
        _ if sell => p.item_sell_title(),
        _ => p.item_buy_title(),
    };
    let here = url::Item { slug, state: address.clone(), after: Default::default() }.href();
    let buying = screen.market == Market::Buy;
    let product = screen.product_id.as_deref().filter(|_| buying);
    let refused = match notice {
        Some(BuyNotice::Refused { message, input }) => Some((message.as_str(), input)),
        _ => None,
    };
    let held = matches!(notice, Some(BuyNotice::Ambiguous { .. }));
    let resend = match notice {
        Some(BuyNotice::Ambiguous { resend, .. }) => resend.pairs(),
        _ => Vec::new(),
    };
    let from = move |form: RailForm| refused.filter(|(_, i)| i.intent.form() == form);
    let typed = move |form: RailForm| from(form).map_or("1", |(_, i)| i.quantity.as_str());
    let error = move |form: RailForm| from(form).map(|(m, _)| m);
    let offered = from(RailForm::Offer).map(|(_, i)| i);
    let lowest = screen.listings.first().map(|l| listing_price(t, l));
    let at_capacity = listing.is_some_and(|l| l.seller_at_capacity);
    let page = address.pairs();
    let cart = url::ItemCart { slug }.href();
    let buy_now = url::ItemBuy { slug }.href();
    let open_product = listing.is_none() || from(RailForm::Product).is_some();
    let offer_path = url::ItemOffer { slug }.href();
    let matches = screen.listings.len();
    let match_label = if matches == 1 { t.route_listing_matches_singular() } else { t.route_listing_matches_plural() };
    // The rail analytics' labels (marketplace's `PurchaseSection` and `OfferSection`).
    let viewer = screen.rail_viewer();
    let (listing_workflow, listing_selection) = screen.rail_labels(Market::Buy);
    let checkout_labels = [listing_workflow, listing_selection, "listing_checkout", ""];
    let cart_labels = ["listing_buy_cart", listing_selection, "listing_buy_cart", ""];
    let listing_refused_workflow = match from(RailForm::Listing) {
        Some((_, input)) if input.intent == BuyIntent::AddListing => "listing_buy_cart",
        _ => listing_workflow,
    };
    html! {
        <section class={(Card, RailCard)} aria-labelledby="rail-title">
            <h2 class={PartTitle {}} id="rail-title">{title}</h2>
            if let Some(l) = listing {
                <p class={Price}>{&listing_price(t, l)}</p>
                <p class={Muted}>
                    {l.seller_display_name.as_deref().unwrap_or(t.page_seller())} " \u{b7} "
                    {t.page_listing_available_count(available(l))}
                </p>
                <SellerBadges t={t} listing={l} />
                if let Some(href) = &inspect {
                    <a class={Inspect} href={href}>{p.evidence_inspect()}</a>
                }
            } else if let Some(o) = offer {
                <p class={Price}>{&offer_price(t, o)}</p>
                <p class={Muted}>
                    {o.buyer_display_name.as_deref().unwrap_or(&o.buyer_account_id)} " \u{b7} "
                    {t.page_offer_requested_count(o.quantity_requested)}
                </p>
                // A seller whose listing matches the offer sees whether it can fill it.
                if let Some(m) = screen.selected_match() {
                    <p>
                        <span
                            class={Badge {
                                tone: if m.can_fulfill { BadgeTone::Success } else { BadgeTone::Warning },
                                emphasis: BadgeEmphasis::Soft,
                            }}
                        >
                            {if m.can_fulfill { t.route_can_fulfill() } else { t.route_needs_supply() }}
                        </span>
                    </p>
                }
            }
            if buying && address.listing.is_some() {
                <SelectedEvidence screen={screen} address={address} slug={slug} />
            }
            if let Some(BuyNotice::Added(to)) = notice {
                // The add is a form the browser posts, so this page is a full load and its nav has the count.
                <div class={Callout::SUCCESS} role="status">
                    <p class={Strong}>{t.route_added_to_cart()}</p>
                    <p>{t.route_added_to_cart_description(&screen.item.title)}</p>
                    <p><a class={outline()} href={to}>{t.route_view_cart()}</a></p>
                </div>
            }
            if let Some(BuyNotice::Ambiguous { cart: to, .. }) = notice {
                <div class={Callout::WARNING} role="status">
                    <p class={Strong}>{t.route_add_to_cart_ambiguous_title()}</p>
                    <p>{t.route_add_to_cart_ambiguous_description()}</p>
                    <form class={Resend} method="post" action={&cart}>
                        <Hidden pairs={&resend} />
                        <button type="submit" class={outline()}>{t.route_add_to_cart_resend()}</button>
                        <a class={outline()} href={to}>{t.route_view_cart()}</a>
                    </form>
                </div>
            }
            if buying && product.is_none() {
                // With nothing for sale there is no Buy to promise: what the options lead to then.
                if screen.all_listings == 0 {
                    <p class={Muted}>{p.item_choose_options_unlisted()}</p>
                } else {
                    <p class={Muted}>{t.route_product_intent_choose_options_guidance()}</p>
                }
            }
            if let (Some(product), Some(l)) = (product, listing) {
                <form
                    class={Buy}
                    method="post"
                    action={&cart}
                    on:submit={analytics::submitted(event, "buy", checkout_labels, cart_labels, BuyIntent::AddListing.as_str())}
                >
                    {SubmitKey::field(BuyFields::FIELDS.attempt)}
                    <Hidden pairs={&page} />
                    <input type="hidden" name={field::PRODUCT} value={product}>
                    <input type="hidden" name={field::LOCK} value={&l.listing_id}>
                    if at_capacity {
                        <div class={Callout::WARNING} role="status">
                            <p class={Strong}>{t.route_seller_at_capacity()}</p>
                            <p>{t.route_seller_at_capacity_description()}</p>
                        </div>
                    }
                    if let Some(message) = error(RailForm::Listing) {
                        <p
                            class={Error}
                            role="alert"
                            on:connect={analytics::refused("buy", listing_refused_workflow, listing_selection, "")}
                        >
                            {message}
                        </p>
                    }
                    <Quantity t={t} id="buy-listing-quantity" value={typed(RailForm::Listing)} />
                    <fieldset class={BuyActions} disabled={held}>
                        <button
                            type="submit"
                            class={primary()}
                            formaction={&buy_now}
                            name={field::INTENT}
                            value="buy-now"
                            disabled={at_capacity}
                        >
                            if at_capacity {
                                {t.route_seller_at_capacity()}
                            } else if screen.listing_explicit {
                                {t.route_buy_now()}
                            } else {
                                {t.route_buy_best_available_listing()}
                            }
                        </button>
                        <button type="submit" class={outline()} name={field::INTENT} value="add-listing" disabled={at_capacity}>
                            {t.route_add_listing_to_cart()}
                        </button>
                    </fieldset>
                </form>
            }
            if let Some(product) = product {
                <details class={ProductBuy} open={open_product}>
                    <summary on:click={analytics::workflow(target, "buy", "selected_product", "", viewer)}>
                        <span class={Strong}>{p.item_any_seller()}</span>
                        <span class={Muted}>{t.route_add_to_cart_workflow_helper()}</span>
                        <Icon glyph={glyphs::CHEVRON_DOWN} />
                    </summary>
                    <form
                        class={Buy}
                        method="post"
                        action={&cart}
                        on:submit={analytics::submitted(event, "buy", ["product_buy_cart", "none", "product_buy_cart", ""], ONE_WAY, "")}
                    >
                        {SubmitKey::field(BuyFields::FIELDS.attempt)}
                        <Hidden pairs={&page} />
                        <input type="hidden" name={field::PRODUCT} value={product}>
                        if matches > 0 {
                            <p class={Muted}>
                                {t.route_listing_match_count(crate::text::item_msg::RouteListingMatchCount { count: matches, listing_label: match_label })}
                            </p>
                        } else {
                            <p class={Muted}>{t.route_add_to_cart_saves_buyer_intent()}</p>
                        }
                        if let Some(message) = error(RailForm::Product) {
                            <p class={Error} role="alert" on:connect={analytics::refused("buy", "product_buy_cart", "none", "")}>
                                {message}
                            </p>
                        }
                        <Quantity t={t} id="buy-product-quantity" value={typed(RailForm::Product)} />
                        <fieldset class={BuyActions} disabled={held}>
                            <button
                                type="submit"
                                class={if listing.is_none() { primary() } else { outline() }}
                                name={field::INTENT}
                                value="add-product"
                            >
                                {t.route_add_to_cart()}
                            </button>
                            if matches > 0 {
                                <button type="submit" class={outline()} name={field::INTENT} value="buy-best-match">
                                    {t.route_buy_best_match()}
                                </button>
                            }
                        </fieldset>
                    </form>
                </details>
                <details id={MakeOfferId} class={ProductBuy} open={offered.is_some()}>
                    <summary on:click={analytics::workflow(target, "buy", "make_offer", "", viewer)}>
                        <span class={Strong}>{t.route_make_an_offer()}</span>
                        <span class={Muted}>{t.route_make_offer_action_description()}</span>
                        <Icon glyph={glyphs::CHEVRON_DOWN} />
                    </summary>
                    <form
                        class={Buy}
                        method="post"
                        action={&offer_path}
                        on:submit={analytics::submitted(event, "buy", ["make_offer", "", "make_offer", ""], ONE_WAY, "")}
                    >
                        <Hidden pairs={&page} />
                        <input type="hidden" name={field::PRODUCT} value={product}>
                        if let Some(lowest) = &lowest {
                            <p class={Muted}>{t.route_current_lowest_listing_summary(lowest.text())}</p>
                        }
                        if let Some(message) = error(RailForm::Offer) {
                            <p class={Error} role="alert" on:connect={analytics::refused("buy", "make_offer", "", "make_offer")}>
                                {message}
                            </p>
                        }
                        <div class={OfferFields}>
                            <div class={QuantityField}>
                                <label class={Label} for="offer-price">{t.route_offer_price()}</label>
                                <input
                                    id="offer-price"
                                    type="number"
                                    name={field::PRICE}
                                    min="0.01"
                                    step="0.01"
                                    inputmode="decimal"
                                    placeholder="24.99"
                                    required
                                    value={offered.map(|i| i.price.as_str())}
                                >
                            </div>
                            <input type="hidden" name={field::CURRENCY} value={USD}>
                        </div>
                        <Quantity t={t} id="offer-quantity" value={typed(RailForm::Offer)} />
                        <button type="submit" class={outline()}>{t.route_make_offer_action()}</button>
                    </form>
                </details>
            }
            if sell {
                <SellForms t={t} screen={screen} page={&page} slug={slug} here={&here} notice={notice} />
            }
            if watch {
                <WatchForms t={t} screen={screen} page={&page} slug={slug} notice={notice} />
            }
        </section>
    }
}

/// An amount of cents as the API writes one (`12.30`); never negative here.
fn cents_text(cents: i128) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// Basis points as a percent in the request's locale, to at most two decimals (`formatBpsPercent`).
fn bps_percent(t: ItemMsg, bps: i64) -> String {
    format!("{}%", t.number(percent_of(bps)))
}

/// Basis points as a percent, with no trailing zero decimals (`maximumFractionDigits: 2`).
fn percent_of(bps: i64) -> corten::i18n::Decimal {
    let bps = i128::from(bps);
    match (bps % 100, bps % 10) {
        (0, _) => corten::i18n::Decimal::new(bps / 100, 0),
        (_, 0) => corten::i18n::Decimal::new(bps / 10, 1),
        _ => corten::i18n::Decimal::new(bps, 2),
    }
}

/// What accepting `offer` pays under `terms` (`MarketplaceOfferMatchSection`'s payout list): the
/// requested quantity, the payout after the fee, and the shipping allowance, each for the whole
/// quantity. Marketplace writes these in USD whatever the offer's currency; the pilot writes the
/// offer's.
fn payout(t: ItemMsg, offer: &Offer, terms: &crate::api::StandardTerms) -> Option<Vec<(String, String)>> {
    let quantity = i128::from(offer.quantity_requested);
    let cents = |amount: &str| platform::money::cents(amount).map(i128::from);
    let total = cents(&offer.price_amount)? * quantity;
    let fee = cents(&terms.marketplace_sales_fee_unit_amount)? * quantity;
    let net = cents(&terms.seller_net_unit_amount)? * quantity;
    let allowance = (total * i128::from(terms.shipping_allowance_percentage_bps) + 5_000) / 10_000;
    let currency = offer.price_currency_code.as_deref();
    let write = |c: i128| money(t, Some(&cents_text(c)), currency);
    Some(vec![
        (t.route_requested().to_owned(), t.route_requested_count(offer.quantity_requested).to_string()),
        (
            t.route_seller_payout().to_owned(),
            t.route_seller_payout_after_fee(crate::text::item_msg::RouteSellerPayoutAfterFee {
                payout: write(net).text(),
                fee: write(fee).text(),
            })
            .to_string(),
        ),
        (
            t.route_shipping_allowance().to_owned(),
            t.route_shipping_allowance_amount(crate::text::item_msg::RouteShippingAllowanceAmount {
                amount: write(allowance).text(),
                percentage: &bps_percent(t, terms.shipping_allowance_percentage_bps),
            })
            .to_string(),
        ),
    ])
}

/// The offer's total and what accepting it pays, or that its terms are worked out later.
#[component(css = ItemDetail)]
fn OfferPays<'a>(
    t: ItemMsg,
    total: Option<&'a MoneyDisplay>,
    rows: Option<&'a [(String, String)]>,
    labels: (&'static str, &'static str),
) -> impl Render {
    let (workflow, selection) = labels;
    html! {
        if let Some(total) = total {
            <p class={Strong}>{t.route_offer_total(total.text())}</p>
        }
        if let Some(rows) = rows {
            <dl class={Pairs} on:connect={analytics::payout(true, workflow, selection)}>
                for (label, value) in rows {
                    <div>
                        <dt>{label}</dt>
                        <dd>{value}</dd>
                    </div>
                }
            </dl>
        } else {
            <p class={Muted} on:connect={analytics::payout(false, workflow, selection)}>
                {t.route_offer_terms_calculated_before_acceptance()}
            </p>
        }
    }
}

/// The Sell tab's forms (marketplace's sell action card): for the offer shown, its total and what
/// accepting it pays, Accept offer and Add offer to Sell List; for the product chosen (folded
/// under the offer when there is one), Add product to Sell List. Plain forms (`selling`). An offer
/// is accepted from the seller's own listing, so a visitor is asked to sign in instead, and the
/// viewer's own offer has no form.
#[component(css = ItemDetail)]
fn SellForms<'a>(
    t: ItemMsg,
    screen: &'a ItemScreen,
    page: &'a [(String, String)],
    slug: &'a str,
    here: &'a str,
    notice: Option<&'a BuyNotice>,
) -> impl Render {
    let p = Pilot::default();
    let offer = screen.selected_offer();
    let product = screen.product_id.as_deref();
    let refused = match notice {
        Some(BuyNotice::SellRefused { message, form, quantity }) => Some((message.as_str(), *form, quantity.as_str())),
        _ => None,
    };
    let error = move |form: SellForm| refused.filter(|(_, f, _)| *f == form).map(|(m, _, _)| m);
    let typed = refused.filter(|(_, f, _)| *f == SellForm::Product).map_or("1", |(_, _, q)| q);
    // An add not known to have applied holds both forms until it is sent again or the page is read
    // again (`SellListAttemptBoundary`).
    let resend = match notice {
        Some(BuyNotice::SellAmbiguous { resend }) => Some(resend.as_slice()),
        _ => None,
    };
    let held = resend.is_some();
    let action = url::ItemSellList { slug }.href();
    let accept = if screen.seller_features { SellIntent::SellNow } else { SellIntent::AddOffer };
    // A seller's match says whether their listing can fill the offer and whether it is already on
    // their Sell List (`selectedOfferCanFulfill`, `selectedOfferInSellList`); without one, both
    // buttons are offered.
    let matched = screen.selected_match();
    let can_fill = matched.is_none_or(|m| m.can_fulfill);
    let listed = matched.is_some_and(|m| m.in_sell_list);
    let total = offer.and_then(|o| {
        let cents = platform::money::cents(&o.price_amount)? as i128 * i128::from(o.quantity_requested);
        Some(money(t, Some(&cents_text(cents)), o.price_currency_code.as_deref()))
    });
    let rows = offer.zip(screen.offer_terms.as_ref()).and_then(|(o, terms)| payout(t, o, terms));
    let open_product = offer.is_none() || error(SellForm::Product).is_some();
    // The rail analytics' labels (marketplace's `OfferMatchSection` and `ProductSellListSection`).
    let viewer = screen.rail_viewer();
    let (offer_workflow, offer_selection) = screen.rail_labels(Market::Sell);
    let accept_labels = [offer_workflow, offer_selection, "accept_offer", "commit"];
    let sell_list_labels = [offer_workflow, offer_selection, "offer_sell_list", "sell_list"];
    html! {
        if let Some(resend) = resend {
            <div class={Callout::WARNING} role="status">
                <p class={Strong} tabindex="-1" autofocus>{t.sell_attempt_ambiguous()}</p>
                <form class={Resend} method="post" action={&action}>
                    <Hidden pairs={resend} />
                    <button type="submit" class={outline()}>{t.sell_attempt_retry()}</button>
                </form>
            </div>
        }
        if offer.is_some() && screen.viewer_account_id.is_none() {
            <div class={Buy}>
                <OfferPays t={t} total={total.as_ref()} rows={rows.as_deref()} labels={(offer_workflow, offer_selection)} />
                <p class={Muted}>{p.item_offer_sign_in_about()}</p>
                <a class={primary()} href={url::SignIn { ask: crate::sign_in::Ask::back_to(here) }}>
                    {p.item_offer_sign_in()}
                </a>
            </div>
        } else if offer.is_some_and(|o| screen.viewer_account_id.as_deref() == Some(o.buyer_account_id.as_str())) {
            <div class={Buy}>
                <p class={Muted}>{p.item_offer_own()}</p>
            </div>
        } else if let Some(o) = offer {
            <form
                class={Buy}
                method="post"
                action={&action}
                on:submit={analytics::submitted(event, "sell", accept_labels, sell_list_labels, SellIntent::AddOffer.as_str())}
            >
                {SubmitKey::field(selling::SellFields::FIELDS.attempt)}
                <Hidden pairs={page} />
                <input type="hidden" name={selling::field::OFFER} value={&o.offer_id}>
                <OfferPays t={t} total={total.as_ref()} rows={rows.as_deref()} labels={(offer_workflow, offer_selection)} />
                if let Some(message) = error(SellForm::Offer) {
                    <p
                        class={Error}
                        role="alert"
                        tabindex="-1"
                        autofocus
                        on:connect={analytics::refused("sell", offer_workflow, offer_selection, "")}
                    >
                        {message}
                    </p>
                } else if screen.seller_features && matched.is_none() {
                    <p class={Muted}>{p.item_offer_needs_listing()}</p>
                }
                <fieldset class={BuyActions} disabled={held}>
                    <button
                        type="submit"
                        class={primary()}
                        name={selling::field::INTENT}
                        value={accept.as_str()}
                        disabled={!can_fill}
                    >
                        {t.route_sell_now()}
                    </button>
                    <button
                        type="submit"
                        class={outline()}
                        name={selling::field::INTENT}
                        value={SellIntent::AddOffer.as_str()}
                        disabled={!can_fill || listed}
                    >
                        {if listed { t.route_in_sell_list() } else { t.route_add_to_sell_list() }}
                    </button>
                </fieldset>
            </form>
        } else if product.is_none() {
            <p class={Muted}>{t.route_choose_options_to_review_matching_offers()}</p>
        } else {
            <p class={Muted}>{t.route_no_offers_match_this_product_yet()}</p>
        }
        if let Some(product) = product {
            <details class={ProductBuy} open={open_product}>
                <summary on:click={analytics::workflow(target, "sell", "selected_product", "", viewer)}>
                    <span class={Strong}>{t.route_add_product_to_sell_list()}</span>
                    <span class={Muted}>{t.route_add_product_to_sell_list_action_description()}</span>
                    <Icon glyph={glyphs::CHEVRON_DOWN} />
                </summary>
                <form
                    class={Buy}
                    method="post"
                    action={&action}
                    on:submit={analytics::submitted(event, "sell", ["selected_product", "", "product_sell_list", ""], ONE_WAY, "")}
                >
                    {SubmitKey::field(selling::SellFields::FIELDS.attempt)}
                    <Hidden pairs={page} />
                    <input type="hidden" name={selling::field::PRODUCT} value={product}>
                    if let Some(message) = error(SellForm::Product) {
                        <p
                            class={Error}
                            role="alert"
                            on:connect={analytics::refused("sell", "selected_product", "", "product_sell_list")}
                        >
                            {message}
                        </p>
                    }
                    <Quantity t={t} id="sell-product-quantity" value={typed} />
                    <button
                        type="submit"
                        class={if offer.is_none() { primary() } else { outline() }}
                        name={selling::field::INTENT}
                        value={SellIntent::AddProduct.as_str()}
                        disabled={held}
                    >
                        {t.route_add_product_to_sell_list()}
                    </button>
                </form>
            </details>
            <ListForms t={t} screen={screen} page={page} slug={slug} here={here} product={product} notice={notice} />
        }
    }
}

/// List this product, the Sell tab's third action (marketplace's `MarketplaceListingSubmissionSection`
/// and `ListingStockShipFromSetupSection`, or its listing registration panel), folded like the
/// others and open when the address chose the seller's own listing or a listing form was refused.
///
/// A seller who may list sees their own listing of the product and Manage listing, or the form:
/// the price (the best listing's to start) in dollars and the quantity. Without a Listing
/// stock location the form says the ship-from setup comes first, its button is disabled, and the
/// setup's form follows. A guest drafts the listing without a ship-from and registers to publish
/// it. An account that lists as soon as its email is verified gets the link that verifies it, and any
/// other is sent to marketplace's registration, as marketplace sends it. Plain forms (`listing`).
#[component(css = ItemDetail)]
fn ListForms<'a>(
    t: ItemMsg,
    screen: &'a ItemScreen,
    page: &'a [(String, String)],
    slug: &'a str,
    here: &'a str,
    product: &'a str,
    notice: Option<&'a BuyNotice>,
) -> impl Render {
    let own = screen.own_listing();
    let may_list = screen.listing_features || screen.guest_listing_draft;
    let (refused, typed, draft) = match notice {
        Some(BuyNotice::ListRefused { message, input, draft }) => (Some(message.as_str()), Some(input), draft.as_deref()),
        _ => (None, None, None),
    };
    let ship = match notice {
        Some(BuyNotice::ShipFromRefused { message, input }) => Some((message.as_str(), input)),
        _ => None,
    };
    let needs_setup = screen.listing_features && screen.listing_setup != ListingSetup::Ready;
    let setup_note = match &screen.listing_setup {
        ListingSetup::Recovering => t.route_ship_from_setup_pending_fresh_write(),
        ListingSetup::Failed(message) => message.as_str(),
        _ => t.route_ship_from_setup_required(),
    };
    let pending = screen.listing_pending.as_deref();
    let open = refused.is_some() || ship.is_some() || pending.is_some() || (own.is_some() && screen.listing_explicit);
    let p = Pilot::default();
    let best = screen.listings.first();
    let price = typed.map(|i| i.price.as_str()).or(best.map(|l| l.price_amount.as_str()));
    let quantity = typed.map_or("1", |i| i.quantity.as_str());
    let manage = |id: &str| crate::seller_listing::at(id, None, None).href();
    let register = crate::register::href(here);
    let register_label =
        if screen.selected_offer().is_some() { t.route_sign_in_or_register_to_list() } else { t.route_register_to_sell() };
    let action = url::ItemList { slug }.href();
    let ship_action = url::ItemShipFrom { slug }.href();
    let typed_ship = move |pick: fn(&listing::ShipFromInput) -> &str| ship.map(|(_, i)| pick(i));
    let f = ListFields::FIELDS;
    // The rail analytics' labels (marketplace's `MarketplaceListingSubmissionSection` and its
    // registration gate, `create_listing`).
    let viewer = screen.rail_viewer();
    let gate = if may_list { "" } else { "create_listing" };
    html! {
        <details class={ProductBuy} open={open}>
            <summary on:click={analytics::workflow(target, "sell", "create_listing", gate, viewer)}>
                <span class={Strong}>{t.route_sell_on_chase_sets()}</span>
                <span class={Muted}>{t.route_list_for_sale_action_description()}</span>
                <Icon glyph={glyphs::CHEVRON_DOWN} />
            </summary>
            if screen.listing_unverified {
                <p class={Muted}>{p.item_list_verify_about()}</p>
                <a class={primary()} href={email_verification::sign_in_href(here, Purpose::Sell)}>{p.item_list_verify()}</a>
            } else if !may_list {
                <dl class={Pairs}>
                    <div>
                        <dt>{t.route_asking_price()}</dt>
                        <dd>{t.route_set_after_registration()}</dd>
                    </div>
                    <div>
                        <dt>{t.route_inventory()}</dt>
                        <dd>{t.route_confirm_after_registration()}</dd>
                    </div>
                </dl>
                <p class={Muted}>{t.route_reference_info_create_listing_summary()}</p>
                <a
                    class={primary()}
                    href={&register}
                    on:connect={analytics::gateShown(target, "sell", "create_listing", "create_listing", viewer)}
                    on:click={analytics::registering("sell", "create_listing", "create_listing", viewer)}
                >
                    {register_label}
                </a>
            } else if let Some(id) = pending {
                <div role="status">
                    <p class={Strong}>{p.item_listing_published()}</p>
                    <p class={Muted}>{p.item_listing_published_description()}</p>
                </div>
                <a class={outline()} href={&manage(id)}>{t.route_manage_listing()}</a>
            } else if let Some(l) = own {
                <p class={Muted}>
                    {t.route_your_listing_summary(crate::text::item_msg::RouteYourListingSummary { status: &l.status, price: listing_price(t, l).text() })}
                </p>
                <a class={outline()} href={&manage(&l.listing_id)}>{t.route_manage_listing()}</a>
            } else {
                <form
                    class={Buy}
                    method="post"
                    action={&action}
                    on:submit={analytics::submitted(event, "sell", ["create_listing", "", "create_listing", ""], ONE_WAY, "")}
                >
                    {SubmitKey::field(f.attempt)}
                    <Hidden pairs={page} />
                    <input type="hidden" name={listing::field::PRODUCT} value={product}>
                    if let Some(l) = best {
                        <p class={Muted}>{t.route_current_best_listing_summary(listing_price(t, l).text())}</p>
                    }
                    <p class={Muted}>
                        {if screen.guest_listing_draft {
                            t.route_reference_info_create_listing_line1()
                        } else {
                            t.route_reference_info_create_listing_summary()
                        }}
                    </p>
                    if let Some(message) = refused {
                        <p
                            class={Error}
                            role="alert"
                            on:connect={analytics::refused("sell", "create_listing", "", "create_listing")}
                        >
                            {message}
                        </p>
                    }
                    if let Some(id) = draft {
                        <a class={outline()} href={&manage(id)}>{t.route_manage_listing()}</a>
                    }
                    <div class={OfferFields}>
                        <div class={QuantityField}>
                            <label class={Label} for="list-price">{t.route_listing_price()}</label>
                            <input
                                id="list-price"
                                type="number"
                                name={listing::field::PRICE}
                                min="0"
                                step="0.01"
                                inputmode="decimal"
                                placeholder="24.99"
                                required
                                value={price}
                            >
                        </div>
                        <input type="hidden" name={listing::field::CURRENCY} value={USD}>
                    </div>
                    <Quantity t={t} id="list-quantity" value={quantity} />
                    if needs_setup {
                        <p class={Muted}>{setup_note}</p>
                    }
                    <button type="submit" class={primary()} disabled={needs_setup}>{t.route_list_for_sale()}</button>
                </form>
                if screen.listing_features && screen.listing_setup == ListingSetup::Missing {
                    <form class={Buy} method="post" action={&ship_action}>
                        {SubmitKey::field(f.attempt)}
                        <Hidden pairs={page} />
                        <p class={Strong}>{t.route_ship_from_setup()}</p>
                        <p class={Muted}>{t.route_ship_from_setup_description()}</p>
                        if let Some((message, _)) = ship {
                            <p class={Error} role="alert">{message}</p>
                        }
                        <div class={AddressFields}>
                            <div class={(TextField, Full)}>
                                <label class={Label} for="ship-from-name">{t.route_ship_from_name()}</label>
                                <input
                                    id="ship-from-name"
                                    type="text"
                                    name={listing::field::NAME}
                                    autocomplete="name"
                                    required
                                    value={typed_ship(|i| &i.name)}
                                >
                            </div>
                            <div class={(TextField, Full)}>
                                <label class={Label} for="ship-from-line1">{t.route_ship_from_line1()}</label>
                                <input
                                    id="ship-from-line1"
                                    type="text"
                                    name={listing::field::LINE1}
                                    autocomplete="address-line1"
                                    required
                                    value={typed_ship(|i| &i.line1)}
                                >
                            </div>
                            <div class={TextField}>
                                <label class={Label} for="ship-from-city">{t.route_ship_from_city()}</label>
                                <input
                                    id="ship-from-city"
                                    type="text"
                                    name={listing::field::CITY}
                                    autocomplete="address-level2"
                                    required
                                    value={typed_ship(|i| &i.city)}
                                >
                            </div>
                            <div class={TextField}>
                                <label class={Label} for="ship-from-state">{t.route_ship_from_state()}</label>
                                <input
                                    id="ship-from-state"
                                    type="text"
                                    name={listing::field::STATE}
                                    autocomplete="address-level1"
                                    required
                                    value={typed_ship(|i| &i.state)}
                                >
                            </div>
                            <div class={TextField}>
                                <label class={Label} for="ship-from-postal-code">{t.route_ship_from_postal_code()}</label>
                                <input
                                    id="ship-from-postal-code"
                                    type="text"
                                    name={listing::field::POSTAL_CODE}
                                    autocomplete="postal-code"
                                    required
                                    value={typed_ship(|i| &i.postal_code)}
                                >
                            </div>
                            <div class={TextField}>
                                <label class={Label} for="ship-from-country">{t.route_ship_from_country()}</label>
                                <input
                                    id="ship-from-country"
                                    type="text"
                                    name={listing::field::COUNTRY}
                                    autocomplete="country"
                                    required
                                    value={typed_ship(|i| &i.country).unwrap_or("US")}
                                >
                            </div>
                        </div>
                        <button type="submit" class={outline()}>{t.route_save_ship_from_setup()}</button>
                    </form>
                }
            }
        </details>
    }
}

/// The Watch tab's forms (marketplace's `WatchActionCard`): Watch listings (a maximum listing
/// price) and Watch offers (a minimum offer price), each folded in a `<details>` (listings open),
/// for the product chosen. A guest registers to save the alert. Plain forms (`watching`).
#[component(css = ItemDetail)]
fn WatchForms<'a>(
    t: ItemMsg,
    screen: &'a ItemScreen,
    page: &'a [(String, String)],
    slug: &'a str,
    notice: Option<&'a BuyNotice>,
) -> impl Render {
    let product = screen.product_id.as_deref();
    let refused = match notice {
        Some(BuyNotice::WatchRefused { message, input }) => Some((message.as_str(), input)),
        _ => None,
    };
    let from = move |side: Side| refused.filter(|(_, i)| i.side == side);
    let action = url::ItemWatch { slug }.href();
    let open_offers = from(Side::Offer).is_some();
    // The rail analytics' labels (marketplace's `ProductAlertSection`).
    let viewer = screen.rail_viewer();
    let labels = |side: Side| match side {
        Side::Listing => ("watch_listings", "listing_alert"),
        Side::Offer => ("watch_offers", "offer_alert"),
    };
    let sides = [
        (
            Side::Listing,
            t.route_watch_listings(),
            t.route_watch_listings_description(),
            t.route_alert_maximum_listing_price(),
            t.route_set_listing_alert(),
            "25.00",
            !open_offers,
        ),
        (
            Side::Offer,
            t.route_watch_offers(),
            t.route_watch_offers_description(),
            t.route_alert_minimum_offer_price(),
            t.route_set_offer_alert(),
            "15.00",
            open_offers,
        ),
    ];
    html! {
        <p class={Muted}>{t.route_watch_card_description()}</p>
        if let Some(BuyNotice::Watched(alerts)) = notice {
            <div class={Callout::SUCCESS} role="status">
                <p class={Strong}>{t.route_watch_saved()}</p>
                <p>{t.route_watch_saved_description()}</p>
                <p><a class={outline()} href={alerts}>{t.route_watch_manage_alerts()}</a></p>
            </div>
        }
        if let Some(product) = product {
            for (side, title, help, label, set, placeholder, open) in sides {
                <details class={ProductBuy} open={open}>
                    <summary on:click={analytics::workflow(target, "watch", labels(side).0, "", viewer)}>
                        <span class={Strong}>{title}</span>
                        <span class={Muted}>{help}</span>
                        <Icon glyph={glyphs::CHEVRON_DOWN} />
                    </summary>
                    <form
                        class={Buy}
                        method="post"
                        action={&action}
                        on:submit={analytics::submitted(event, "watch", [labels(side).0, "", labels(side).1, ""], ONE_WAY, "")}
                    >
                        <Hidden pairs={page} />
                        {SubmitKey::field(watching::WatchFields::FIELDS.attempt)}
                        <input type="hidden" name={watching::field::PRODUCT} value={product}>
                        <input type="hidden" name={watching::field::SIDE} value={side.as_str()}>
                        if screen.viewer_account_id.is_none() {
                            <p class={Muted}>{t.route_reference_info_watch_listings_line1()}</p>
                        }
                        if let Some((message, _)) = from(side) {
                            <p
                                class={Error}
                                role="alert"
                                on:connect={analytics::refused("watch", labels(side).0, "", labels(side).1)}
                            >
                                {message}
                            </p>
                        }
                        <div class={OfferFields}>
                            <div class={QuantityField}>
                                <label class={Label} for={&format!("watch-{}-price", side.as_str())}>{label}</label>
                                <input
                                    id={&format!("watch-{}-price", side.as_str())}
                                    type="number"
                                    name={watching::field::THRESHOLD}
                                    min="0"
                                    step="0.01"
                                    inputmode="decimal"
                                    placeholder={placeholder}
                                    value={from(side).map(|(_, i)| i.threshold.as_str())}
                                >
                            </div>
                            <input type="hidden" name={watching::field::CURRENCY} value={USD}>
                        </div>
                        <button type="submit" class={if side == Side::Listing { primary() } else { outline() }}>{set}</button>
                    </form>
                </details>
            }
        } else {
            <p class={Muted}>{t.route_product_intent_choose_options_guidance()}</p>
        }
    }
}

/// A buy form's quantity (`NumberField`), a whole number from 1.
#[component(css = ItemDetail)]
fn Quantity<'a>(t: ItemMsg, id: &'a str, value: &'a str) -> impl Render {
    html! {
        <div class={QuantityField}>
            <label class={Label} for={id}>{t.route_quantity()}</label>
            <input id={id} type="number" name={field::QUANTITY} min="1" step="1" inputmode="numeric" required value={value}>
        </div>
    }
}

/// Add to List (marketplace's `AddToSavedListControl`), above the market's side, for the product
/// chosen. An account's button opens the dialog the page drew (`command="show-modal"`, no
/// script); a guest's posts the product, which goes to registration. After Add Product the page
/// says which list the product went to.
#[component(css = ItemDetail)]
fn SaveToList<'a>(
    t: ItemMsg,
    screen: &'a ItemScreen,
    address: &'a Address,
    slug: &'a str,
    notice: Option<&'a BuyNotice>,
) -> impl Render {
    let p = Pilot::default();
    let product = screen.product_id.as_deref().unwrap_or_default();
    let label = saving::product_label(screen);
    let accessible = t.saved_accessible(&label).to_string();
    let action = url::Item { slug, state: Default::default(), after: Default::default() }.href();
    let page = address.pairs();
    let refused = match notice {
        Some(BuyNotice::SaveRefused { message, input }) => Some((Some(message.as_str()), input)),
        Some(BuyNotice::SaveOpen { input }) => Some((None, input)),
        _ => None,
    };
    let saved = match notice {
        Some(BuyNotice::Saved(saved)) => Some(saved),
        _ => None,
    };
    let guest = matches!(screen.save, SaveState::Guest);
    let opens = matches!(screen.save, SaveState::Forbidden | SaveState::Failed | SaveState::Ready { .. });
    html! {
        if guest {
            <form class={Save} method="post" action={&action}>
                <Hidden pairs={&page} />
                <input type="hidden" name={saving::field::PRODUCT} value={product}>
                if let Some((Some(message), _)) = refused {
                    <p class={Error} role="alert">{message}</p>
                }
                <button type="submit" class={small()} aria-label={&accessible}>{p.item_save()}</button>
            </form>
        } else if opens {
            <div class={Save}>
                <button type="button" class={small()} command="show-modal" commandfor={SaveToListId} aria-label={&accessible}>
                    {p.item_save()}
                </button>
                <SaveDialog
                    t={t}
                    save={Some(&screen.save)}
                    label={&label}
                    product={product}
                    page={&page}
                    action={&action}
                    input={refused.map(|(_, input)| input)}
                    message={refused.and_then(|(message, _)| message)}
                />
            </div>
        }
        if let Some(saved) = saved {
            <div class={(Callout::SUCCESS, Added)} role="status">
                <p class={Strong}>
                    match &saved.title {
                        Some(title) => { {t.saved_success_title(title)} }
                        None => { {p.item_saved_to_list()} }
                    }
                </p>
                if saved.merged {
                    <p>{t.saved_success_merged(&saved.quantity)}</p>
                } else {
                    <p>{t.saved_success_added(&saved.quantity)}</p>
                }
            </div>
        }
    }
}

/// Fields a form posts as they are: the page's address, or a write sent again.
#[component(css = ItemDetail)]
fn Hidden<'a>(pairs: &'a [(String, String)]) -> impl Render {
    html! {
        for (name, value) in pairs {
            <input type="hidden" name={name} value={value}>
        }
    }
}

/// The chosen listing's seller's trusted seller and founder badges, in the public profile's words
/// (marketplace's `PurchaseSection` drew `TrustedSellerBadge` and `FounderBadge`). Other account badges,
/// such as manual payout review, are not the buyer's to see.
#[component(css = ItemDetail)]
fn SellerBadges<'a>(t: ItemMsg, listing: &'a Listing) -> impl Render {
    let trusted = listing.seller_badges.iter().any(|b| b == "trusted-seller");
    let founder = listing.seller_badges.iter().any(|b| b == "founding-account").then(|| match listing.seller_founder_number {
        Some(n) if n > 0 => format!("{} #{n:03}", t.badges_founder()),
        _ => t.badges_founder().to_owned(),
    });
    let badge = |tone| Badge { tone, emphasis: BadgeEmphasis::Soft };
    html! {
        if trusted || founder.is_some() {
            <p data-seller-badges>
                if trusted {
                    <span class={badge(BadgeTone::Info)} title={t.badges_trusted_seller_explainer()}>
                        {t.badges_trusted_seller()}
                    </span>
                    " "
                }
                if let Some(founder) = &founder {
                    <span class={badge(BadgeTone::Primary)} title={t.badges_founder_explainer()}>{founder}</span>
                }
            </p>
        }
    }
}

/// A seller's or buyer's name, its feedback link and rating (`AccountReputationSummary`).
#[component(css = ItemDetail)]
fn Reputation<'a>(t: ItemMsg, name: &'a str, slug: Option<&'a str>, rating: Option<&'a str>, reviews: u64) -> impl Render {
    let rating = rating.and_then(|r| r.parse::<f64>().ok()).filter(|r| r.is_finite());
    let href = slug.map(crate::accounts::feedback);
    html! {
        <span class={Who}>
            match &href {
                Some(href) => { <a class={Strong} href={href}>{name}</a> }
                None => { <span class={Strong}>{name}</span> }
            }
            match rating {
                Some(r) => {
                    <span class={Note}>
                        <span aria-hidden="true">"\u{2605}"</span> " " {format!("{r:.1}")} " " {format!("({reviews})")}
                    </span>
                }
                None => { <span class={Note}>{t.page_no_feedback_yet()}</span> }
            }
        </span>
    }
}

/// The market book (`ItemDetailMarketBook`): the listings, the offers, the sales (the market's
/// history, `Sales`) and the details, a tab each, as links.
#[component(css = ItemDetail)]
fn MarketBook<'a>(t: ItemMsg, clock: Clock, screen: &'a ItemScreen, address: &'a Address, slug: &'a str) -> impl Render {
    let book = address.book();
    let schema = screen.item.product_schema.as_ref();
    let filtered = !screen.picks.is_empty();
    let clear = schema.map(|schema| {
        url::Item {
            slug,
            state: address.with_picks(schema, &Picks::new(), screen.picks.keys().next().map(String::as_str)),
            after: Default::default(),
        }
        .href()
    });
    html! {
        <section class={BookSection} id="market-book-section" aria-labelledby={MarketBookId}>
            <h2 class={PartTitle {}} id={MarketBookId}>{t.page_market_book()}</h2>
            <BookLinks t={t} address={address} slug={slug} />
            match book {
                Book::Listings => {
                    <Listings t={t} screen={screen} address={address} slug={slug} clear={clear.as_deref().filter(|_| filtered)} />
                }
                Book::Offers => {
                    <Offers t={t} screen={screen} address={address} slug={slug} clear={clear.as_deref().filter(|_| filtered)} />
                }
                Book::Sales => { <Sales t={t} clock={clock} screen={screen} address={address} slug={slug} /> }
                Book::Details => { <Details t={t} clock={clock} item={&screen.item} categories={&screen.categories} /> }
            }
        </section>
    }
}

#[component(css = ItemDetail)]
fn BookLinks<'a>(t: ItemMsg, address: &'a Address, slug: &'a str) -> impl Render {
    let tab = move |b: Book| url::Item { slug, state: address.with_book(b), after: Default::default() }.at(MarketBookId).href();
    let current = move |b: Book| (address.book() == b).then_some("page");
    html! {
        <nav id={(ItemChoiceId, "-book")} class={Tabs} aria-label={t.page_market_book()}>
            for (b, label) in [
                (Book::Listings, t.page_listings_2()), (Book::Offers, t.page_offers_2()),
                (Book::Sales, t.page_sales()), (Book::Details, t.page_details()),
            ] {
                <a id={ItemChoiceBookId(b.as_str())} class={Tab} data-keep-place href={&tab(b)} aria-current={current(b)}>
                    {label}
                </a>
            }
        </nav>
    }
}

/// The listings that match the options, the lowest marked, each with a Select link. With none it
/// says so once: no count of zero above a heading that repeats it.
#[component(css = ItemDetail)]
fn Listings<'a>(t: ItemMsg, screen: &'a ItemScreen, address: &'a Address, slug: &'a str, clear: Option<&'a str>) -> impl Render {
    let label = |n: usize| if n == 1 { t.page_listing_singular() } else { t.page_listing_plural() };
    let count = if clear.is_some() {
        t.page_filtered_listing_count(crate::text::item_msg::PageFilteredListingCount {
            visible_count: screen.listings.len(),
            total_count: screen.all_listings,
            listing_label: label(screen.all_listings),
        })
        .to_string()
    } else {
        t.page_active_listing_count(crate::text::item_msg::PageActiveListingCount {
            count: screen.listings.len(),
            listing_label: label(screen.listings.len()),
        })
        .to_string()
    };
    let lowest = screen
        .listings
        .iter()
        .filter_map(|l| Some((platform::money::cents(&l.price_amount)?, l.price_currency_code.as_deref()?)))
        .min();
    let lowest_in = |l: &Listing| {
        let Some(currency) = l.price_currency_code.as_deref() else { return false };
        let low = screen
            .listings
            .iter()
            .filter(|o| o.price_currency_code.as_deref() == Some(currency))
            .filter_map(|o| platform::money::cents(&o.price_amount))
            .min();
        low.is_some() && low == platform::money::cents(&l.price_amount)
    };
    let _ = lowest;
    html! {
        <div class={Panel}>
            if clear.is_some() || !screen.listings.is_empty() {
                <p class={Count}>
                    <span class={Muted}>{&count}</span>
                    if let Some(clear) = clear {
                        " "
                        <a
                            data-keep-place
                            href={clear}
                            on:click={book_choices::keepFocus(event, ElementId::of(&ItemChoiceBookId(Book::Listings.as_str())))}
                        >
                            {t.page_clear_filters()}
                        </a>
                    }
                </p>
            }
            if screen.listings.is_empty() {
                let none = if screen.all_listings > 0 { t.page_no_active_listings_match_these_filters() } else { t.page_sellers_have_not_published_inventory_for() };
                <EmptyState title={none}>{""}</EmptyState>
            } else {
                <ul class={Rows}>
                    for l in &screen.listings {
                        <Row
                            t={t}
                            price={&listing_price(t, l)}
                            badge={lowest_in(l).then(|| t.page_lowest_price())}
                            mine={None}
                            who={html! { <Reputation t={t} name={l.seller_display_name.as_deref().unwrap_or(t.page_seller())} slug={l.seller_slug.as_deref()} rating={l.seller_average_rating.as_deref()} reviews={l.seller_review_count} /> }}
                            product={&compact(l.product_summary.as_deref(), &screen.describe(&l.selected_options), t.page_standard())}
                            quantity={&t.page_listing_available_count(available(l)).to_string()}
                            limit={purchase_limit(l)}
                            selected={screen.listing_id.as_deref() == Some(l.listing_id.as_str())}
                            select={&url::Item { slug, state: address.with_listing(&l.listing_id), after: Default::default() }.href()}
                            select_id={("listing", &l.listing_id)}
                            label={&t.page_listing_row_label(crate::text::item_msg::PageListingRowLabel { price: listing_price(t, l).text(), seller: l.seller_display_name.as_deref().unwrap_or(t.page_seller()) }).to_string()}
                        />
                    }
                </ul>
            }
        </div>
    }
}

/// The offers that match the options, the best marked, the viewer's own said so. With none it
/// says so once, as the listings do.
#[component(css = ItemDetail)]
fn Offers<'a>(t: ItemMsg, screen: &'a ItemScreen, address: &'a Address, slug: &'a str, clear: Option<&'a str>) -> impl Render {
    let label = if screen.offers.len() == 1 { t.page_offer_singular() } else { t.page_offer_plural() };
    // Someone who chose Sell to make an offer finds nothing to accept: the way to the offer.
    let to_offer = (screen.market == Market::Sell && screen.can_offer(address)).then(|| {
        format!("{}#make-offer", url::Item { slug, state: address.with_market(Market::Buy), after: Default::default() }.href())
    });
    let best_in = |o: &Offer| {
        let Some(currency) = o.price_currency_code.as_deref() else { return false };
        let high = screen
            .offers
            .iter()
            .filter(|x| x.price_currency_code.as_deref() == Some(currency))
            .filter_map(|x| platform::money::cents(&x.price_amount))
            .max();
        high.is_some() && high == platform::money::cents(&o.price_amount)
    };
    html! {
        <div class={Panel}>
            if clear.is_some() || !screen.offers.is_empty() {
                <p class={Count}>
                    <span class={Muted}>
                        {t.page_matching_offer_count(crate::text::item_msg::PageMatchingOfferCount { count: screen.offers.len(), offer_label: label })}
                    </span>
                    if let Some(clear) = clear {
                        " "
                        <a
                            data-keep-place
                            href={clear}
                            on:click={book_choices::keepFocus(event, ElementId::of(&ItemChoiceBookId(Book::Offers.as_str())))}
                        >
                            {t.page_clear_filters_3()}
                        </a>
                    }
                </p>
            }
            if screen.offers.is_empty() {
                let none = if screen.all_offers > 0 { t.page_no_offers_match_these_filters() } else { t.page_buyers_have_not_placed_offers_for() };
                <EmptyState title={none}>
                    if let Some(to_offer) = &to_offer {
                        <p class={Muted}>
                            {Pilot::default().item_want_to_buy()} " " <a href={to_offer}>{t.route_make_an_offer()}</a>
                        </p>
                    }
                </EmptyState>
            } else {
                <ul class={Rows}>
                    for o in &screen.offers {
                        <Row
                            t={t}
                            price={&offer_price(t, o)}
                            badge={best_in(o).then(|| t.page_best_offer())}
                            mine={(screen.viewer_account_id.as_deref() == Some(o.buyer_account_id.as_str())).then(|| (t.page_your_offer(), t.page_own_offer_visibility()))}
                            who={html! { <Reputation t={t} name={o.buyer_display_name.as_deref().unwrap_or(&o.buyer_account_id)} slug={o.buyer_slug.as_deref()} rating={o.buyer_average_rating.as_deref()} reviews={o.buyer_review_count} /> }}
                            product={&compact(o.product_summary.as_deref(), &screen.describe(&o.selected_options), t.page_standard_2())}
                            quantity={&t.page_offer_requested_count(o.quantity_requested).to_string()}
                            limit={None}
                            selected={screen.offer_id.as_deref() == Some(o.offer_id.as_str())}
                            select={&url::Item { slug, state: address.with_offer(&o.offer_id), after: Default::default() }.href()}
                            select_id={("offer", &o.offer_id)}
                            label={&t.page_offer_row_label(crate::text::item_msg::PageOfferRowLabel { price: offer_price(t, o).text(), buyer: o.buyer_display_name.as_deref().unwrap_or(&o.buyer_account_id) }).to_string()}
                        />
                    }
                </ul>
            }
        </div>
    }
}

/// A listing or an offer (`ComparisonListRow`): price, who, product and quantity, Select.
#[component(css = ItemDetail)]
fn Row<'a, W: Render>(
    t: ItemMsg,
    price: &'a MoneyDisplay,
    badge: Option<&'a str>,
    mine: Option<(&'a str, &'a str)>,
    who: W,
    product: &'a str,
    quantity: &'a str,
    limit: Option<String>,
    selected: bool,
    select: &'a str,
    select_id: (&'a str, &'a str),
    label: &'a str,
) -> impl Render {
    html! {
        <li class={(RowItem, selected.then_some(Chosen))} aria-label={label}>
            <p class={Cell}>
                <span class={Price}>{price}</span>
                if let Some(badge) = badge {
                    " " <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{badge}</span>
                }
                if let Some((mine, _)) = mine {
                    " " <span class={Badge { tone: BadgeTone::Primary, emphasis: BadgeEmphasis::Soft }}>{mine}</span>
                }
            </p>
            <div class={Cell}>
                {who}
                if let Some((_, note)) = mine {
                    <p class={Note}>{note}</p>
                }
            </div>
            <p class={Cell}>
                <span>{product}</span>
                <span class={Note}>{quantity}</span>
                if let Some(limit) = &limit {
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{limit}</span>
                }
            </p>
            <p class={Cell}>
                <a
                    id={(ItemChoiceId, "-row-", format!("{}-{}", select_id.0, select_id.1))}
                    class={Chip {}}
                    data-keep-place
                    href={select}
                    aria-current={selected.then_some("true")}
                >
                    {if selected { t.page_selected() } else { t.page_select() }}
                </a>
            </p>
        </li>
    }
}

/// The item's description and details: its fields, the records they relate to, its language,
/// categories, tags and when it changed.
#[component(css = ItemDetail)]
fn Details<'a>(t: ItemMsg, clock: Clock, item: &'a Item, categories: &'a [CategoryName]) -> impl Render {
    let rows = detail_rows(&item.field_values);
    let categories: Vec<String> = categories.iter().map(CategoryName::label).collect();
    let tags: Vec<&str> = {
        let mut seen = std::collections::BTreeSet::new();
        item.tags.iter().map(|t| t.trim()).filter(|t| !t.is_empty() && seen.insert(*t)).collect()
    };
    let updated = clock.moment(&item.updated_at);
    html! {
        <div class={Panel}>
            if let Some(description) = item.description.as_deref().filter(|d| !d.is_empty()) {
                <h3 class={Label}>{t.page_description()}</h3>
                <p>{description}</p>
            }
            <dl class={Pairs}>
                for (label, value, reference) in &rows {
                    <div>
                        <dt>{label}</dt>
                        match reference {
                            Some(r) => {
                                <dd>
                                    <button
                                        type="button"
                                        class={RefTrigger}
                                        command="show-modal"
                                        commandfor={&reference_dialog_id(r)}
                                        aria-haspopup="dialog"
                                        aria-label={&t.page_reference_value_aria(crate::text::item_msg::PageReferenceValueAria { label, value }).to_string()}
                                    >
                                        {value}
                                    </button>
                                </dd>
                            }
                            None => { <dd>{value}</dd> }
                        }
                    </div>
                }
                <div>
                    <dt>{t.page_language()}</dt>
                    <dd>{language(t, item.language_code.as_deref().unwrap_or(""))}</dd>
                </div>
                if !categories.is_empty() {
                    <div>
                        <dt>{t.page_categories()}</dt>
                        <dd>{categories.join(", ")}</dd>
                    </div>
                }
                if !tags.is_empty() {
                    <div>
                        <dt>{t.page_tags()}</dt>
                        <dd>
                            <ul class={Tags}>
                                for tag in &tags {
                                    <li class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{*tag}</li>
                                }
                            </ul>
                        </dd>
                    </div>
                }
                <div>
                    <dt>{t.page_last_updated()}</dt>
                    <dd>{&updated}</dd>
                </div>
            </dl>
            <RefDialogs t={t} item={item} />
        </div>
    }
}

/// The Details tab's reference dialogs, one for each record its rows name, beside their
/// triggers in the market book. A change to the item draws the book again, and Corten keeps a
/// dialog the buyer opened open, and modal, through it.
#[component(css = ItemDetail)]
fn RefDialogs<'a>(t: ItemMsg, item: &'a Item) -> impl Render {
    let rows = detail_rows(&item.field_values);
    // Each record's dialog once, in the order its rows name it.
    let references: Vec<&Reference> = {
        let mut seen = std::collections::BTreeSet::new();
        rows.iter().filter_map(|(_, _, r)| *r).filter(|r| seen.insert(r.reference_id.as_str())).collect()
    };
    html! {
        for reference in &references {
            <RefDialog t={t} reference={reference} />
        }
    }
}

/// A reference record's dialog's id: one for each record, however many rows name it.
fn reference_dialog_id(reference: &Reference) -> String {
    format!("reference-{}", reference.reference_id)
}

/// Marketplace's `ReferenceDetailDialog`: the record's type, status and key, its attributes and
/// what it relates to. A native `<dialog>` the row's button opens (`command="show-modal"`), so
/// it needs no script; Escape and its close button close it.
#[component(css = ItemDetail)]
fn RefDialog<'a>(t: ItemMsg, reference: &'a Reference) -> impl Render {
    let id = reference_dialog_id(reference);
    let title = format!("{id}-title");
    let kind = type_label(&reference.type_key);
    let attributes: Vec<(&str, String)> = reference.attributes.0.iter().map(|(k, v)| (k.as_str(), field_text(v))).collect();
    let relationships: Vec<(String, &str)> = reference
        .relationships
        .iter()
        .map(|r| {
            let name = r.reference.as_ref().map_or(r.reference_id.as_str(), |related| related.name.as_str());
            (relationship_label(&r.relationship_type), name)
        })
        .collect();
    html! {
        <dialog class={RefDialog} id={&id} aria-labelledby={&title}>
            <div class={RefHead}>
                <div>
                    <h2 class={PartTitle {}} id={&title}>{&reference.name}</h2>
                    <p class={Muted}>{&kind}</p>
                </div>
                <button type="button" class={(outline(), RefClose)} command="close" commandfor={&id}>
                    {t.page_close_reference_detail()}
                </button>
            </div>
            <dl class={Pairs}>
                <div>
                    <dt>{t.page_reference_type()}</dt>
                    <dd>{&kind}</dd>
                </div>
                <div>
                    <dt>{t.page_reference_status()}</dt>
                    <dd>{&reference.status}</dd>
                </div>
                <div>
                    <dt>{t.page_reference_key()}</dt>
                    <dd>{&reference.key}</dd>
                </div>
            </dl>
            if reference.status == "active" && matches!(reference.type_key.as_str(), "set" | "expansion") {
                // The read has no slug of the set; its page moves from its id to its own address.
                <p>
                    <a class={outline()} href={crate::app::url::Set { slug: &reference.reference_id }}>
                        {Pilot::default().set_see_cards()}
                    </a>
                </p>
            }
            <h3 class={Label}>{t.page_reference_attributes()}</h3>
            if attributes.is_empty() {
                <p class={Muted}>{t.page_reference_no_attributes()}</p>
            } else {
                <dl class={Pairs}>
                    for (key, value) in &attributes {
                        <div>
                            <dt>{*key}</dt>
                            <dd>{value}</dd>
                        </div>
                    }
                </dl>
            }
            <h3 class={Label}>{t.page_reference_relationships()}</h3>
            if relationships.is_empty() {
                <p class={Muted}>{t.page_reference_no_relationships()}</p>
            } else {
                <dl class={Pairs}>
                    for (kind, name) in &relationships {
                        <div>
                            <dt>{kind}</dt>
                            <dd>{*name}</dd>
                        </div>
                    }
                </dl>
            }
        </dialog>
    }
}

/// A relationship's type as words (`formatRelationshipType`): `part-of` is "Part Of".
fn relationship_label(kind: &str) -> String {
    kind.split(['-', '_']).filter(|p| !p.is_empty()).map(capitalize).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::{Address, Book, BookLinks, ItemMsg, Market, Range, Ranges, Render, compact, percent_of};

    #[test]
    fn market_book_links_keep_their_focus_targets_and_send_the_rest_of_the_selection() {
        let state = Address {
            market: Market::Sell,
            range: Range::Year,
            options: vec![("form".into(), "raw".into())],
            ..Address::default()
        };
        let sales = state.with_book(Book::Sales);
        let before = BookLinks { t: ItemMsg::default(), address: &state, slug: "charizard" }.to_html();
        let after = BookLinks { t: ItemMsg::default(), address: &sales, slug: "charizard" }.to_html();
        for book in ["listings", "offers", "sales", "details"] {
            let id = format!(r#"id="item-choice-book-{book}""#);
            assert!(before.contains(&id) && after.contains(&id));
        }
        assert_eq!(after.matches("data-keep-place").count(), 4);
        assert!(before.contains(
            r#"href="/items/charizard?market=sell&amp;range=1y&amp;dimension.form=raw#market-book" aria-current="page""#
        ));
        assert!(after.contains(r#"href="/items/charizard?market=sell&amp;book=sales&amp;range=1y&amp;dimension.form=raw#market-book" aria-current="page""#));
    }

    #[test]
    fn sales_ranges_keep_focus_without_sharing_ids_between_currencies() {
        let state = Address { book: Some(Book::Sales), listing: Some("lst_example".into()), ..Address::default() };
        let usd = Ranges { t: ItemMsg::default(), address: &state, slug: "charizard", currency_key: "usd" }.to_html();
        let cad = Ranges { t: ItemMsg::default(), address: &state, slug: "charizard", currency_key: "cad" }.to_html();
        assert!(usd.contains(r#"id="sales-ranges-usd""#) && !cad.contains(r#"id="sales-ranges-usd""#));
        assert!(cad.contains(r#"id="sales-ranges-cad""#) && !usd.contains(r#"id="sales-ranges-cad""#));
        for range in Range::EVERY {
            let range = range.as_str();
            let usd_id = format!(r#"id="item-choice-sales-summary-usd-{range}""#);
            let cad_id = format!(r#"id="item-choice-sales-summary-cad-{range}""#);
            assert!(usd.contains(&usd_id) && !cad.contains(&usd_id) && cad.contains(&cad_id));
        }
        assert_eq!(usd.matches("data-keep-place").count(), 4);
        assert!(
            usd.contains(r#"href="/items/charizard?listing=lst_example&amp;book=sales#sales-ranges-usd" aria-current="page""#)
        );
        assert!(usd.contains(r#"href="/items/charizard?listing=lst_example&amp;book=sales&amp;range=30d#sales-ranges-usd""#));
        assert!(cad.contains(r#"href="/items/charizard?listing=lst_example&amp;book=sales&amp;range=30d#sales-ranges-cad""#));
    }

    #[test]
    fn a_percent_of_basis_points_has_at_most_two_decimals() {
        let percent = |bps| percent_of(bps).to_string();
        assert_eq!(
            (percent(500), percent(450), percent(1234), percent(0)),
            ("5".into(), "4.5".into(), "12.34".into(), "0".into())
        );
    }

    #[test]
    fn a_product_in_a_few_words_is_its_options_or_its_summary() {
        assert_eq!(
            compact(Some("Form: raw | Condition: near-mint"), &[("Form", "Raw"), ("Condition", "Near Mint")], "Standard"),
            "Raw \u{b7} Near Mint"
        );
        assert_eq!(compact(Some("Raw / NM"), &[], "Standard"), "Raw \u{b7} NM");
        assert_eq!(compact(None, &[], "Standard"), "Standard");
    }
}

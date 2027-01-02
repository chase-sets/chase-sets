//! The search page, after marketplace's `SearchPage`: the landing's hero or the control bar (the
//! words, the sort, the applied filters as chips), the filters, and the results as cards. The
//! filters are one GET form: a rail beside the results from 64rem, and below that a dialog the
//! Filters button opens. The words box and the sort are in the form by its id, so changing any
//! of them sends every choice.
use std::collections::BTreeSet;

use corten::prelude::*;
use corten::script::ElementId;
use platform::ui::motion::{Effect, Motion, SheetGrip};
use platform::{
    buttons::{ghost, outline, primary},
    callout::Callout,
    heading::{PartTitle, SubTitle},
    numeric_value::MoneyDisplay,
    search::{SearchBox, SearchGlyph},
    surface::{Elevation, Surface},
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        button::{Button, ButtonSize, ButtonVariant},
        chip::{Chip, ChipRemove, Chips},
        icon::Icon,
        input::Input,
        input_group::Adornment,
        orientation::{OrientationDestination, OrientationPath, OrientationRail},
        visually_hidden::VisuallyHidden,
    },
    unit_box::UnitBox,
};

use super::{
    item_detail::{analytics, similar_image},
    item_tile::{ItemGrid, ItemShelf, ItemTile, TileArt, TileBody, TileNote, TilePrinting, TileStage, TileTitle},
    market_nav::{CatalogSearchListId, Suggestions, header},
    on_marketplace,
    set_tiles::{GameTiles, SetTiles},
};
use crate::{
    api::{Facet, SearchItem, SearchResults},
    app::url,
    bulk_cart::Asked,
    category_names::{Game, NamedCategory, by_game},
    games::{Find, for_sale},
    items::{Address, Market},
    saving,
    search::{
        Activity, CURSOR, CategoryLead, Filter, HomeShelf, Kind, MOST_SHOWN, NEWEST, PAGE_SIZE, Place, RELEVANCE, SearchScreen,
        Terms, TermsQuery, category_destination, category_href,
    },
    text::{ItemMsg, Pilot, SearchMsg},
    views::{BulkCartSheet, SaveDialog},
};

corten::script::script!(pub mod handlers = "search.js");

/// A shelf's way on, as text a button's height.
const fn link() -> Button {
    Button { variant: ButtonVariant::Link, size: ButtonSize::Md }
}

/// One mark in a square, without a fill of its own.
const fn mark() -> Button {
    Button { variant: ButtonVariant::Ghost, size: ButtonSize::Icon }
}

/// The form every choice is in.
#[derive(Id)]
pub struct SearchFormId;

#[derive(Id)]
struct SearchWordsId;

#[derive(Id)]
struct SearchSubmitId;

#[derive(Id)]
struct SearchSortId;

#[derive(Id)]
struct SearchFilterTriggerId;

#[derive(Id)]
struct SearchRailClearId;

#[derive(Id)]
struct SearchRailApplyId;

/// The filters: the rail, or the dialog on a phone.
#[derive(Id)]
pub struct SearchFiltersId;

#[derive(Id)]
pub struct FiltersTitleId;

/// A game's name over its categories in the filters, by the game's id.
#[derive(Id)]
struct GameNameId<'a>(&'a str);

/// The newest sets, which the introduction leads to while little is for sale.
#[derive(Id)]
struct NewReleasesId;

#[derive(Id)]
struct ChooseCategoryId;

#[derive(Id)]
struct TryCategoriesId;

/// A result, so Load more without JavaScript can bring the browser to the first one it adds.
#[derive(Id)]
pub struct ResultId<'a>(pub &'a str);

/// A result's price and market intents, which the results' live stream draws again (its catalog
/// item).
#[derive(Id)]
pub struct ResultMarketId<'a>(pub &'a str);

/// The results' list, which Load more adds rows to.
#[derive(Id)]
pub struct ResultsId;

/// Load more's form, which each page it loads replaces.
#[derive(Id)]
pub struct LoadMoreId;

/// Results the landing shows a priority picture for (`PRIORITY_SEARCH_RESULT_IMAGE_COUNT`).
const PRIORITY_IMAGES: usize = 3;
/// The one word the landing's headline treats in gold (`HERO_FOIL_WORD`).
const FOIL_WORD: &str = "chasing";
/// The choices a filter group shows before its Show more (`DEFAULT_MARKETPLACE_FACET_VISIBLE_OPTIONS`).
const SHOWN_CHOICES: usize = 6;
/// A facet with more values than this offers a search of them (`FACET_OPTION_SEARCH_THRESHOLD`).
const SEARCHED_CHOICES: usize = 8;
/// A price filter's value (`readPriceFilter`), which the browser checks before sending it.
const PRICE_PATTERN: &str = r"(0|[1-9][0-9]*)(\.[0-9]{1,2})?";
/// The account's Product alerts (`productAlertSettingsHref`), which Watch on an item sets.
const ALERTS: &str = "/account/notifications?view=settings&section=product-alerts";

/// A failed read's results: none. A page with no read shows the filters, an error banner and a
/// 502, as marketplace's does since chase-sets/chase-sets#10610.
static NO_RESULTS: SearchResults = SearchResults {
    items: Vec::new(),
    facets: Vec::new(),
    category_counts: Vec::new(),
    total: None,
    next_cursor: None,
    retrieval_mode: None,
    lexical_count: None,
    interpretation: None,
    cursor_restarted: false,
    query_hash: None,
    result_set_key: None,
};

/// The sorts the page offers, by value. Without words nothing is more relevant than the rest and the API
/// lists by title, so that is what the order is called. Outside a category a sort can be all that is asked,
/// and then it stays one: without it the address is the landing's.
fn sorts(t: SearchMsg, terms: &Terms, in_category: bool) -> Vec<(&'static str, &'static str)> {
    const TITLE: &str = "title_asc";
    let first = if !terms.q.trim().is_empty() {
        vec![(RELEVANCE, t.page_relevance()), (TITLE, t.page_title_a_z())]
    } else if terms.sort == RELEVANCE || (in_category && terms.sort != TITLE) {
        vec![(RELEVANCE, t.page_title_a_z())]
    } else {
        vec![(TITLE, t.page_title_a_z())]
    };
    let rest = [
        ("title_desc", t.page_title_z_a()),
        ("newest", t.page_newest()),
        ("price_asc", t.page_price_low_to_high()),
        ("price_desc", t.page_price_high_to_low()),
    ];
    first.into_iter().chain(rest).collect()
}

fn languages(t: SearchMsg) -> [(&'static str, &'static str); 2] {
    [("en", t.page_english()), ("ja", t.page_japanese())]
}

fn activities(t: SearchMsg) -> [(Activity, &'static str); 3] {
    [
        (Activity::ListingsOrOffers, t.page_listings_or_offers()),
        (Activity::Listings, t.page_listings()),
        (Activity::Offers, t.page_offers()),
    ]
}

/// An amount in dollars as money (`formatMoney`), or as it is.
fn money(t: SearchMsg, amount: &str, currency: &str) -> String {
    display_money(t, amount, currency).into_text()
}

fn display_money(t: SearchMsg, amount: &str, currency: &str) -> MoneyDisplay {
    match (platform::money::decimal(amount), corten::i18n::Currency::parse(currency.trim())) {
        (Some(amount), Some(currency)) => MoneyDisplay::Formatted(t.money(amount, currency).to_string()),
        _ => MoneyDisplay::Fallback(format!("{amount} {}", currency.trim().to_ascii_uppercase()).trim().to_owned()),
    }
}

/// A language code's name (`formatLanguageCodeLabel`).
fn language(t: SearchMsg, code: &str) -> String {
    match code.trim().to_ascii_lowercase().as_str() {
        "en" => t.language_en().to_owned(),
        "ja" => t.language_ja().to_owned(),
        _ => code.trim().to_owned(),
    }
}

/// A dynamic filter's chip (`dynamicFilterLabel`): the facet's and the value's labels, else their ids.
fn filter_label(t: SearchMsg, facets: &[Facet], filter: &Filter) -> String {
    let facet = facets.iter().find(|f| Kind::read(&f.kind) == Some(filter.kind) && f.id == filter.id);
    match facet.and_then(|f| f.values.iter().find(|v| v.id == filter.value).map(|v| (f, v))) {
        Some((facet, value)) => t
            .page_dynamic_filter_label(crate::text::search_msg::PageDynamicFilterLabel {
                facet: &facet.label,
                value: &value.label,
            })
            .to_string(),
        None => t
            .page_dynamic_filter_label(crate::text::search_msg::PageDynamicFilterLabel {
                facet: &filter.id,
                value: &filter.value,
            })
            .to_string(),
    }
}

/// Something asked of the search: its words and the address without it.
struct Narrowing {
    label: String,
    href: String,
    /// It narrows the results, unlike the words typed and the sort.
    narrows: bool,
}

fn chips(t: SearchMsg, screen: &SearchScreen, facets: &[Facet]) -> Vec<Narrowing> {
    let terms = &screen.terms;
    let place = screen.place();
    let without = |edit: &dyn Fn(&mut Terms)| place.href(&terms.change(|next| edit(next)));
    let mut chips = Vec::new();
    if !terms.q.trim().is_empty() {
        let label = t.page_search_filter_label(&terms.q).to_string();
        chips.push(Narrowing { label, href: without(&|n| n.q.clear()), narrows: false });
    }
    if !screen.category.is_empty() {
        let href = category_href("", &terms.change(|_| {}));
        let label = t.page_category_filter_label(&screen.category_label(t)).to_string();
        chips.push(Narrowing { label, href, narrows: true });
    }
    if !terms.language.is_empty() {
        let label = language(t, &terms.language);
        let label = t.page_language_filter_label(&label).to_string();
        chips.push(Narrowing { label, href: without(&|n| n.language.clear()), narrows: true });
    }
    if terms.activity != Activity::Any {
        let label = activities(t).iter().find(|(a, _)| *a == terms.activity).map_or("", |(_, l)| l);
        chips.push(Narrowing {
            label: t.page_market_activity_filter_label(label).to_string(),
            href: without(&|n| n.activity = Activity::Any),
            narrows: true,
        });
    }
    if !terms.price_min.is_empty() {
        let price = money(t, &terms.price_min, "USD");
        let label = t.page_minimum_price_filter_label(&price).to_string();
        chips.push(Narrowing { label, href: without(&|n| n.price_min.clear()), narrows: true });
    }
    if !terms.price_max.is_empty() {
        let price = money(t, &terms.price_max, "USD");
        let label = t.page_maximum_price_filter_label(&price).to_string();
        chips.push(Narrowing { label, href: without(&|n| n.price_max.clear()), narrows: true });
    }
    if terms.in_stock {
        chips.push(Narrowing { label: t.page_in_stock().to_owned(), href: without(&|n| n.in_stock = false), narrows: true });
    }
    if !terms.tag.is_empty() {
        let label = t.page_tag_filter_label(&terms.tag).to_string();
        chips.push(Narrowing { label, href: without(&|n| n.tag.clear()), narrows: true });
    }
    if terms.sort != RELEVANCE {
        let label = sorts(t, terms, !screen.category.is_empty())
            .iter()
            .find(|(v, _)| *v == terms.sort)
            .map_or(terms.sort.as_str(), |(_, l)| l)
            .to_owned();
        chips.push(Narrowing {
            label: t.page_sort_filter_label(&label).to_string(),
            href: without(&|n| n.sort = RELEVANCE.to_owned()),
            narrows: false,
        });
    }
    for filter in &terms.filters {
        let href = without(&|n| n.filters.retain(|f| f != filter));
        chips.push(Narrowing { label: filter_label(t, facets, filter), href, narrows: true });
    }
    chips
}

/// The page.
#[component(css)]
pub fn SearchPage<'a>(req: &'a Req, t: SearchMsg, i: ItemMsg, p: Pilot, screen: &'a SearchScreen, failed: bool) -> impl Render {
    let terms = &screen.terms;
    let focused = terms.focused(&screen.category);
    let results = screen.results.as_ref().unwrap_or(&NO_RESULTS);
    let facets = results.facets.as_slice();
    let category = &screen.category_label(t);
    let total = results.total.unwrap_or(results.items.len() as u64);
    let summary = (!failed).then(|| {
        // Closest matches follow the counted ones, so there can be more items than `total`.
        if (results.items.len() as u64) < total {
            t.page_results_summary_showing(crate::text::search_msg::PageResultsSummaryShowing {
                shown: results.items.len(),
                count: total,
                category,
            })
            .to_string()
        } else {
            t.page_results_summary(crate::text::search_msg::PageResultsSummary { count: total, category }).to_string()
        }
    });
    let heading = if !terms.q.trim().is_empty() {
        t.page_results_heading_search(terms.q.trim()).to_string()
    } else if !screen.category.is_empty() {
        t.page_results_heading_category(category).to_string()
    } else {
        t.page_results_heading().to_owned()
    };
    let chips = chips(t, screen, facets);
    let marked: Vec<String> = {
        let marked: Vec<&str> = terms.marked().collect();
        let mut labels: Vec<String> =
            terms.filters.iter().filter(|f| marked.contains(&f.key().as_str())).map(|f| filter_label(t, facets, f)).collect();
        if !terms.language.is_empty() && marked.contains(&"language") {
            labels.push(language(t, &terms.language));
        }
        labels
    };
    let form = SearchFormId;
    let form_id = ElementId::of(&form);
    let fallback = ElementId::of(&SearchSubmitId);
    let f = TermsQuery::FIELDS;
    // Add matching products to Buy Cart, once the search asks for something and has results
    // (`bulkCanPreview`), with the search's parameters. All of a category is no purchase.
    let bulk = terms.asks() && !failed && !results.items.is_empty() && screen.shelf.is_none();
    let bulk_pairs = Asked { terms: terms.clone(), category: screen.category.clone(), home: screen.home }.pairs();
    html! {
        <div class={(Page, Motion { effect: Effect::Controls })} data-catalog-search on:change={handlers::apply(event, form_id)}>
            // Without scripts the open review precedes the results and never covers them.
            <BulkCartSheet t={t} sheet={screen.bulk.as_ref()} pairs={&bulk_pairs} />
            // Add to List's dialog, empty until a result's Add to List fills it, or open for the
            // product a guest picked before they registered.
            if let Some(kept) = &screen.kept {
                <SaveDialog
                    t={i}
                    save={Some(&kept.save)}
                    label={&kept.label}
                    product={&kept.product}
                    page={&Address { options: kept.options.clone(), ..Address::default() }.pairs()}
                    action={&url::Item { slug: &kept.item, state: Default::default(), after: Default::default() }.href()}
                    input={Some(&kept.input)}
                    message={None}
                />
            } else {
                <SaveDialog t={i} save={None} label="" product="" page={&[]} action="" input={None} message={None} />
            }
            <div class={Mast} data-catalog-mast>
                <WordsBox
                    t={t}
                    terms={terms}
                    home={screen.home}
                    placeholder={t.page_search_catalog_items()}
                />
                <div class={FilterBar}><FiltersButton t={t} count={chips.iter().filter(|c| c.narrows).count()} /></div>
            </div>
            if focused {
                <h1 class={VisuallyHidden {}}>{&heading}</h1>
                <div class={Controls}>
                    <label class={Sort}>
                        <span class={VisuallyHidden {}}>{t.page_sort()}</span>
                        <select
                            id={SearchSortId}
                            name={f.sort}
                            form={form}
                            on:change={handlers::sortPlace(target, screen.category.is_empty(), RELEVANCE, fallback.clone())}
                        >
                            for (value, label) in sorts(t, terms, !screen.category.is_empty()) {
                                <option value={value} selected={terms.sort == value}>{label}</option>
                            }
                        </select>
                    </label>
                    // Add matching products to Buy Cart: a GET form with the search's parameters.
                    if bulk {
                        <form class={Bulk} method="get" action={url::SearchCart.href()} data-patch>
                            for (name, value) in &bulk_pairs {
                                <input type="hidden" name={name} value={value}>
                            }
                            <button type="submit" class={outline()}>{t.page_add_matching_to_cart()}</button>
                        </form>
                    }
                    <a
                        class={outline()}
                        href={&url::Search { terms: Terms::default() }.href()}
                        data-keep-place
                        on:click={handlers::refine(event, target, fallback.clone())}
                    >
                        {t.page_clear_all_filters()}
                    </a>
                </div>
                if !chips.is_empty() {
                    <ul class={Chips {}} aria-label={t.page_filters()}>
                        for chip in &chips {
                            <li>
                                <a
                                    class={Chip {}}
                                    href={&chip.href}
                                    aria-label={&t.page_remove_filter(&chip.label).to_string()}
                                    data-keep-place
                                    on:click={handlers::refine(event, target, fallback.clone())}
                                >
                                    {&chip.label}
                                    <ChipRemove />
                                </a>
                            </li>
                        }
                    </ul>
                }
                if let Some(summary) = &summary {
                    <p class={Summary}>{summary}</p>
                }
            }
            <div class={Body} data-browse={!focused}>
                <Filters t={t} screen={screen} facets={facets} summary={summary.as_deref()} />
                <section class={Results} aria-labelledby={screen.shelf.is_none().then_some("search-results-heading")}>
                    if !focused {
                        <Hero req={req} t={t} p={p} screen={screen} />
                    }
                    if failed {
                        <div class={Callout::DANGER} role="alert">
                            <h2 id="search-results-heading" class={BannerTitle}>{t.page_results_error_title()}</h2>
                            <p>{t.page_results_error_description()}</p>
                            <a class={outline()} href={&screen.place().href(terms)}>{t.page_results_error_retry()}</a>
                        </div>
                    }
                    if !marked.is_empty() {
                        <div class={Callout::INFO}>
                            <p class={BannerTitle}>{t.page_interpretation_applied(&marked.join(", "))}</p>
                            <button type="button" class={outline()} on:click={handlers::dismiss(target)}>
                                {t.page_interpretation_dismiss()}
                            </button>
                        </div>
                    }
                    if focused {
                        <ChooseCategory p={p} screen={screen} />
                    }
                    if let Some(lead) = &screen.lead {
                        <Lead t={t} p={p} lead={lead} category={&screen.category} />
                    }
                    if let Some(shelf) = &screen.shelf {
                        <Shelf t={t} p={p} shelf={shelf} />
                    } else if !failed && results.items.is_empty() {
                        <NoResults t={t} screen={screen} />
                    } else if !failed {
                        <Found t={t} i={i} screen={screen} results={results} />
                    }
                </section>
            </div>
        </div>
    }
}

/// The public home's orientation rail, for a visitor already in discovery: what is listed, what
/// buyers want, and Watch. It promises only what the next page does.
#[component(css = SearchPage)]
fn DiscoveryOrientation(t: SearchMsg) -> impl Render {
    let with = |activity| url::Search { terms: Terms { activity, ..Terms::default() } };
    let choices = vec![
        OrientationPath {
            glyph: platform::glyphs::SEARCH,
            label: t.page_start_buy_title(),
            detail: t.page_start_buy_description(),
            action: t.page_start_buy_action(),
            destination: OrientationDestination::Href(Box::new(with(Activity::Listings))),
            cta: Some("discovery_orientation_buy"),
        },
        OrientationPath {
            glyph: platform::glyphs::TAG,
            label: t.page_start_sell_title(),
            detail: t.page_start_sell_description(),
            action: t.page_start_sell_action(),
            destination: OrientationDestination::Href(Box::new(with(Activity::Offers))),
            cta: Some("discovery_orientation_sell"),
        },
        OrientationPath {
            glyph: platform::glyphs::BELL,
            label: t.page_start_watch_title(),
            detail: t.page_watch_description(),
            action: t.page_watch_alerts(),
            // Account settings stay a plain link, so discovery never fetches a visitor's ahead.
            destination: OrientationDestination::Raw(ALERTS),
            cta: Some("discovery_orientation_watch"),
        },
    ];
    html! {
        <OrientationRail
            title_id="marketplace-orientation-rail-title"
            eyebrow={t.page_start_eyebrow()}
            title={t.page_start_title()}
            description={t.page_start_description()}
            choices={choices}
        />
    }
}

/// The native mobile dialog's opener also exists before there is an active search.
#[component(css = SearchPage)]
fn FiltersButton(t: SearchMsg, count: usize) -> impl Render {
    html! {
        <button
            id={SearchFilterTriggerId}
            type="button"
            class={(ghost(), Opener)}
            commandfor={SearchFiltersId}
            command="show-modal"
        >
            <Icon glyph={platform::glyphs::FILTER} />
            <span class={FilterLabel}>{t.page_filters()}</span>
            if count > 0 {
                <span class={Count}>{t.page_active_filter_count(count)}</span>
            }
        </button>
    }
}

/// The words box (the design system's `SearchInput`: the search glyph inside the box): in the form
/// by its id, so Enter sends every choice.
#[component(css = SearchPage)]
fn WordsBox<'a>(t: SearchMsg, terms: &'a Terms, home: bool, placeholder: &'a str) -> impl Render {
    let f = TermsQuery::FIELDS;
    let search_for = t.header_search_query("{query}").to_string();
    html! {
        <search class={Words}>
            <label class={SearchBox {}}>
                <SearchGlyph />
                <input
                    id={SearchWordsId}
                    class={Input {}}
                    type="search"
                    name={f.q}
                    form={SearchFormId}
                    value={&terms.q}
                    placeholder={placeholder}
                    enterkeyhint="search"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded="false"
                    aria-controls={CatalogSearchListId}
                    autocomplete="off"
                    on:connect={header::combobox(
                        target,
                        signal,
                        url::SearchSuggest::default().href(),
                        search_for.clone(),
                        t.header_recent_search().to_string(),
                        t.header_clear_recent_searches().to_string(),
                        t.header_no_matches().to_string(),
                        t.header_no_recent_searches().to_string()
                    )}
                >
                <span class={VisuallyHidden {}}>{t.page_marketplace_search()}</span>
            </label>
            <button
                id={SearchSubmitId}
                type="submit"
                form={SearchFormId}
                formaction={home.then(|| Place::Search.href(&Terms::default()))}
                class={(mark(), Submit)}
                data-keep-place
            >
                <span class={SubmitIcon} aria-hidden="true"><Icon glyph={platform::glyphs::CHEVRON_RIGHT} /></span>
                <span class={SubmitText}>{t.page_marketplace_search()}</span>
            </button>
            <Suggestions t={t} list={CatalogSearchListId} />
        </search>
    }
}

/// Match the same first search-card set as similar_image without ever accepting
/// a compatibility URL, back, or an unapproved alternative in the srcset.
fn spotlight(card: &crate::api::SimilarItem, marketplace: &str) -> Option<super::item_detail::Image> {
    let first = card.product_asset_sets.iter().find(|set| set.variants.iter().any(|v| v.role == "search-card"))?;
    if !first.source_policy.as_ref()?.approved()
        || card.slug.is_empty()
        || card.title.trim().is_empty()
        || card.catalog_item_id.is_empty()
        || !first
            .variants
            .iter()
            .filter(|v| v.role == "search-card")
            .all(|v| platform::catalog_art::promoted(marketplace, &v.public_url))
    {
        return None;
    }
    similar_image(card)
}

#[test]
fn spotlight_needs_an_approved_front_and_a_clean_srcset() {
    let market = "https://marketplace.chasesets.com";
    let src = "https://assets.chasesets.com/catalog/items/card/front.webp";
    let mut card: crate::api::SimilarItem = serde_json::from_value(serde_json::json!({
        "slug":"bulbasaur","catalog_item_id":"cat_001","title":"Bulbasaur","image_urls":["/compat.webp"],
        "product_asset_sets":[{"sourcePolicy":{"approval":"catalog-owned-rehost-approved"},
            "variants":[{"role":"search-card","publicUrl":src,"density":1,"width":160,"height":224}]}]
    }))
    .unwrap();
    let image = spotlight(&card, market).unwrap();
    assert_eq!(image.src, src);
    assert_eq!(image.srcset, Some(format!("{src} 160w")));
    let set = &mut card.product_asset_sets[0];
    let mut other = set.variants[0].clone();
    other.public_url = "https://assets.staging.chasesets.com/catalog/items/card/front.webp".into();
    set.variants.push(other);
    assert!(spotlight(&card, market).is_none());
    card.product_asset_sets[0].variants.pop();
    for policy in [serde_json::json!(false), serde_json::json!({"approval":42}), serde_json::json!({"approval":"pending"})] {
        card.product_asset_sets[0].source_policy = serde_json::from_value(policy).unwrap();
        assert!(spotlight(&card, market).is_none());
        assert_eq!(similar_image(&card).unwrap().src, src);
    }
    card.product_asset_sets[0].source_policy = None;
    assert!(spotlight(&card, market).is_none());
    card.product_asset_sets.clear();
    assert!(spotlight(&card, market).is_none());
}

/// A featured print links to the same item as the corresponding result.
#[component(css = SearchPage)]
fn Hero<'a>(req: &'a Req, t: SearchMsg, p: Pilot, screen: &'a SearchScreen) -> impl Render {
    let headline = t.page_find_cards_comics_figures_sneakers_and();
    let (before, after) = match headline.match_indices(FOIL_WORD).count() {
        1 => headline.split_once(FOIL_WORD).unwrap_or((headline, "")),
        _ => (headline, ""),
    };
    let foil = headline.match_indices(FOIL_WORD).count() == 1;
    let featured = screen
        .shelf
        .as_ref()
        .map(|shelf| shelf.pictured.as_slice())
        .or_else(|| screen.results.as_ref().map(|r| r.items.as_slice()))
        .unwrap_or_default()
        .iter()
        .find_map(|item| {
            let card = &item.card;
            let image = spotlight(card, crate::app::marketplace_origin())?;
            let href = url::Item { slug: &card.slug, state: Address::default(), after: Default::default() };
            Some((href, &card.title, image))
        });
    // To what is for sale, or to the newest sets while little is.
    let releases = screen.shelf.as_ref().is_some_and(|shelf| shelf.for_sale.is_empty() && !shelf.releases.is_empty());
    html! {
        <div class={Hero}>
            <section
                class={(Window, Surface { elevation: Elevation::Spotlight })}
                data-theme="dark"
                data-surface-role="discovery-feature"
            >
                <img class={Sky} src={req.asset(crate::app::Static::NEBULA_SVG)} alt="" fetchpriority="high" data-own-fallback>
                if let Some((href, title, image)) = &featured {
                    <a class={Spotlight} href={href} aria-label={&t.card_view_details_for(title).to_string()}>
                        <TileArt image={Some(image)} missing={t.page_default_product_image()} priority={true} />
                    </a>
                }
                <div class={Pitch}>
                    <p class={Kicker}>
                        <Icon glyph={platform::glyphs::STAR} />
                        {t.page_marketplace()}
                    </p>
                    <h1 class={Headline}>
                        {before}
                        if foil { <span class={platform::theme::BrandFoilText {}}>{FOIL_WORD}</span> }
                        {after}
                    </h1>
                    if releases {
                        <a class={Explore} href={NewReleasesId.fragment()}>
                            {p.home_hero_releases()}
                            <Icon glyph={platform::glyphs::CHEVRON_RIGHT} />
                        </a>
                    } else {
                        <a class={Explore} href={url::Search { terms: for_sale(Vec::new()) }}>
                            {p.home_hero_for_sale()}
                            <Icon glyph={platform::glyphs::CHEVRON_RIGHT} />
                        </a>
                    }
                </div>
            </section>
        </div>
    }
}

/// A category's name in a chip, after its game (or the path to it) where others have the name too.
/// One box, so a chip with an icon does not space the two apart.
#[component(css = SearchPage)]
fn ToldApart<'a>(category: &'a NamedCategory) -> impl Render {
    html! {
        <span>
            if let Some(lead) = category.name.lead() {
                <span class={Lead}>{lead}</span>
            }
            {&category.name.name}
        </span>
    }
}

/// Which category, when the address has a name several of them share: the results are from them
/// all until one is chosen.
#[component(css = SearchPage)]
fn ChooseCategory<'a>(p: Pilot, screen: &'a SearchScreen) -> impl Render {
    let sharing = screen.sharing();
    html! {
        if let Some(first) = sharing.first() {
            <div class={Choose}>
                <p id={ChooseCategoryId}>{p.search_shared_category(&first.category.name)}</p>
                <ul class={Chips {}} aria-labelledby={ChooseCategoryId}>
                    for category in &sharing {
                        <li>
                            <a class={Chip {}} href={&category_destination(&category.category.slug, &screen.terms)}>
                                <ToldApart category={category} />
                            </a>
                        </li>
                    }
                </ul>
            </div>
        }
    }
}

/// The filters: the categories (links, each its own path), then price and availability,
/// language, market activity and the results' own facets, in the one form.
#[component(css = SearchPage)]
fn Filters<'a>(t: SearchMsg, screen: &'a SearchScreen, facets: &'a [Facet], summary: Option<&'a str>) -> impl Render {
    let terms = &screen.terms;
    // A failed read counted nothing, which is not none.
    let counts =
        |slug: &str| screen.results.as_ref().map(|r| r.category_counts.iter().find(|c| c.slug == slug).map_or(0, |c| c.count));
    let games = by_game(&screen.categories);
    let in_view = in_view(&games, &screen.category);
    let waiting = more(screen.categories.iter().map(|c| !in_view.contains(c.category.slug.as_str())));
    let action = screen.place().href(&Terms::default());
    let price_summary = [
        (!terms.price_min.is_empty()).then(|| format!("{}: {}", t.page_minimum_price(), money(t, &terms.price_min, "USD"))),
        (!terms.price_max.is_empty()).then(|| format!("{}: {}", t.page_maximum_price(), money(t, &terms.price_max, "USD"))),
        terms.in_stock.then(|| t.page_in_stock().to_owned()),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join(", ");
    let f = TermsQuery::FIELDS;
    html! {
        <dialog id={SearchFiltersId} class={(Filters, Motion { effect: Effect::Sheet })} aria-labelledby={FiltersTitleId}>
            // The URL supplies the filters on Back and Forward, not a draft remembered by Corten.
            <form
                id={SearchFormId}
                class={FilterForm}
                method="get"
                action={&action}
                autocomplete="off"
                data-keep-place
                on:formdata={handlers::tidy(event)}
                on:submit={handlers::closeFilters(event, target, ElementId::of(&SearchFilterTriggerId))}
            >
                <div class={FiltersHead}>
                    <SheetGrip />
                    <h2 id={FiltersTitleId} class={(PartTitle {}, FiltersTitle)}>{t.page_filters()}</h2>
                    <p class={Muted}>{t.page_mobile_filters_description()}</p>
                    if let Some(summary) = summary {
                        <p class={Muted}>{summary}</p>
                    }
                    <button type="button" class={(ghost(), Close)} commandfor={SearchFiltersId} command="close">
                        {t.page_close_filters()}
                    </button>
                </div>
                if !terms.tag.is_empty() {
                    <input type="hidden" name={f.tag} value={&terms.tag}>
                }
                <details class={Facet} open>
                    <summary>
                        <span class={FacetTitle}>{t.page_browse_categories()}</span>
                        if !screen.category.is_empty() {
                            <span class={Muted}>{screen.category_label(t)}</span>
                        }
                    </summary>
                    <p class={Muted}>{t.page_mobile_categories_description()}</p>
                    <ul class={Choices}>
                        <li>
                            <a
                                href={&category_destination("", terms)}
                                aria-current={screen.category.is_empty().then_some("page")}
                            >
                                {t.page_all_categories()}
                            </a>
                        </li>
                        for game in &games {
                            if let (Some(category), true) = (game.category, game.under.is_empty()) {
                                <CategoryChoice
                                    t={t}
                                    category={category}
                                    terms={terms}
                                    current={category.category.slug == screen.category}
                                    count={counts(&category.category.slug)}
                                    waits={!in_view.contains(category.category.slug.as_str())}
                                />
                            } else {
                                <li class={GameGroup} data-waits={!game_in_view(game, &in_view)}>
                                    <p id={GameNameId(game.id)} class={GameName}>
                                        match game.category.map(|c| c.category.slug.as_str()) {
                                            Some(slug) => {
                                                <a
                                                    href={&category_destination(slug, terms)}
                                                    aria-current={(slug == screen.category).then_some("page")}
                                                >
                                                    {game.name}
                                                </a>
                                            }
                                            None => { {game.name} }
                                        }
                                    </p>
                                    <ul class={GameChoices} aria-labelledby={GameNameId(game.id)}>
                                        for category in &game.under {
                                            <CategoryChoice
                                                t={t}
                                                category={category}
                                                terms={terms}
                                                current={category.category.slug == screen.category}
                                                count={counts(&category.category.slug)}
                                                waits={!in_view.contains(category.category.slug.as_str())}
                                            />
                                        }
                                    </ul>
                                </li>
                            }
                        }
                        if waiting {
                            <li><ShowMore t={t} /></li>
                        }
                    </ul>
                </details>
                <details class={Facet} open>
                    <summary>
                        <span class={FacetTitle}>{t.page_price_and_availability()}</span>
                        if !price_summary.is_empty() {
                            <span class={Muted}>{&price_summary}</span>
                        }
                    </summary>
                    <p class={Muted}>{t.page_price_and_availability_description()}</p>
                    <div class={Prices}>
                        <label class={Field}>
                            <span>{t.page_minimum_price()}</span>
                            <span class={UnitBox {}}>
                                <Adornment>"$"</Adornment>
                                <input
                                    name={f.price_min}
                                    inputmode="decimal"
                                    value={&terms.price_min}
                                    pattern={PRICE_PATTERN}
                                    aria-description={t.page_minimum_price_accessible_description()}
                                >
                            </span>
                        </label>
                        <label class={Field}>
                            <span>{t.page_maximum_price()}</span>
                            <span class={UnitBox {}}>
                                <Adornment>"$"</Adornment>
                                <input
                                    name={f.price_max}
                                    inputmode="decimal"
                                    value={&terms.price_max}
                                    pattern={PRICE_PATTERN}
                                    aria-description={t.page_maximum_price_accessible_description()}
                                >
                            </span>
                        </label>
                    </div>
                    <label class={Check}>
                        <input type="checkbox" name={f.in_stock} value="true" checked={terms.in_stock}>
                        <span>
                            <span class={Strong}>{t.page_in_stock()}</span>
                            <span class={Muted}>{t.page_in_stock_description()}</span>
                        </span>
                    </label>
                </details>
                <details class={Facet} open={!terms.language.is_empty()}>
                    <summary>
                        <span class={FacetTitle}>{t.page_language()}</span>
                        if !terms.language.is_empty() {
                            <span class={Muted}>{language(t, &terms.language)}</span>
                        }
                    </summary>
                    <fieldset class={Choices}>
                        <legend class={VisuallyHidden {}}>{t.page_language()}</legend>
                        <p class={Muted}>{t.page_mobile_language_description()}</p>
                        <label class={Check}>
                            <input type="radio" name={f.language} value="" checked={terms.language.is_empty()}>
                            {t.page_all_languages()}
                        </label>
                        for (value, label) in languages(t) {
                            <label class={Check}>
                                <input type="radio" name={f.language} value={value} checked={terms.language == value}>{label}
                            </label>
                        }
                    </fieldset>
                </details>
                <details class={Facet} open={terms.activity != Activity::Any}>
                    <summary>
                        <span class={FacetTitle}>{t.page_market_activity()}</span>
                    </summary>
                    <fieldset class={Choices}>
                        <legend class={VisuallyHidden {}}>{t.page_market_activity()}</legend>
                        <p class={Muted}>{t.page_market_activity_description()}</p>
                        <label class={Check}>
                            <input type="radio" name={f.market_activity} value="" checked={terms.activity == Activity::Any}>
                            {t.page_any_market_activity()}
                        </label>
                        for (activity, label) in activities(t) {
                            <label class={Check}>
                                <input
                                    type="radio"
                                    name={f.market_activity}
                                    value={activity.as_str()}
                                    checked={terms.activity == activity}
                                >
                                {label}
                            </label>
                        }
                    </fieldset>
                </details>
                for facet in facets {
                    <FacetChoices t={t} facet={facet} />
                }
                <div class={FiltersFoot}>
                    <a
                        id={SearchRailClearId}
                        class={outline()}
                        href={&url::Search { terms: Terms::default() }.href()}
                        data-keep-place
                        on:click={handlers::clearRail(event, target, ElementId::of(&SearchSubmitId))}
                    >
                        {t.page_clear_all()}
                    </a>
                    <button id={SearchRailApplyId} type="submit" class={primary()}>{t.page_show_results()}</button>
                </div>
            </form>
        </dialog>
    }
}

/// Whether the choice at `index` waits behind its group's Show more (`MarketplaceFacetRail`):
/// past the first six, unless it is chosen, which stays in view.
fn waits(index: usize, chosen: bool) -> bool {
    index >= SHOWN_CHOICES && !chosen
}

/// The categories in view before Show more, by slug: six taken from the games in turn, the first
/// of each and then the second, so a game with many does not hide the rest; and the one chosen. A
/// game's own category is its name, in view with any of those under it.
fn in_view<'a>(games: &[Game<'a>], chosen: &str) -> BTreeSet<&'a str> {
    let slug = |c: &'a NamedCategory| c.category.slug.as_str();
    let offered: Vec<Vec<&str>> = games
        .iter()
        .map(|game| {
            if game.under.is_empty() {
                game.category.map(slug).into_iter().collect()
            } else {
                game.under.iter().copied().map(slug).collect()
            }
        })
        .collect();
    let turns = offered.iter().map(Vec::len).max().unwrap_or(0);
    let mut in_view: BTreeSet<&str> =
        (0..turns).flat_map(|turn| offered.iter().filter_map(move |o| o.get(turn).copied())).take(SHOWN_CHOICES).collect();
    in_view.extend(offered.iter().flatten().copied().filter(|slug| *slug == chosen));
    for game in games {
        if let Some(own) = game.category.map(slug)
            && (own == chosen || game.under.iter().copied().any(|c| in_view.contains(slug(c))))
        {
            in_view.insert(own);
        }
    }
    in_view
}

/// Whether anything of a game is in view before Show more.
fn game_in_view(game: &Game<'_>, in_view: &BTreeSet<&str>) -> bool {
    game.category.iter().chain(&game.under).any(|c| in_view.contains(c.category.slug.as_str()))
}

/// Whether a group has a choice waiting behind Show more, so it draws one.
fn more(waiting: impl IntoIterator<Item = bool>) -> bool {
    waiting.into_iter().any(|w| w)
}

/// A group's Show more: a disclosure with nothing in it, whose state the stylesheet reads to show
/// the choices that wait (`data-waits`), in the group's order. It needs no script, and its
/// summary says Show less once open, as marketplace's toggle does.
#[component(css = SearchPage)]
fn ShowMore(t: SearchMsg) -> impl Render {
    html! {
        <details class={More}>
            <summary>
                <span class={MoreLabel}>{t.page_facet_option_show_more()}</span>
                <span class={LessLabel}>{t.page_facet_option_show_less()}</span>
            </summary>
        </details>
    }
}

/// A category among the filters' choices. Under its game's name it needs only what tells it from
/// others there; its link still says the game to a screen reader listing links.
#[component(css = SearchPage)]
fn CategoryChoice<'a>(
    t: SearchMsg,
    category: &'a NamedCategory,
    terms: &'a Terms,
    current: bool,
    count: Option<u64>,
    waits: bool,
) -> impl Render {
    let name = &category.name;
    let game = name.beside().and(name.game());
    html! {
        <li data-waits={waits} data-nested={name.ancestors.len() > 1}>
            <a href={&category_destination(&category.category.slug, terms)} aria-current={current.then_some("page")}>
                if let Some(game) = game {
                    <span class={VisuallyHidden {}}>{&game.name}" "</span>
                }
                if let Some(path) = name.below_game() {
                    <span class={Lead}>{path}" / "</span>
                }
                match count {
                    Some(count) => {
                        {t.page_category_count_label(crate::text::search_msg::PageCategoryCountLabel { category: &name.name, count })}
                    }
                    None => { {&name.name} }
                }
            </a>
        </li>
    }
}

/// A facet of the results (a field, a reference or a product dimension): a checkbox a value,
/// any number chosen, the first six and the chosen ones in view and the rest behind Show more.
/// A facet with more than eight values has a search of them (`facetOptionSearchProps`), which
/// only a script makes work, so it is drawn hidden and shown once the script connects.
#[component(css = SearchPage)]
fn FacetChoices<'a>(t: SearchMsg, facet: &'a Facet) -> impl Render {
    // A kind the page does not know is not offered.
    let kind = Kind::read(&facet.kind).unwrap_or(Kind::Field);
    let known = Kind::read(&facet.kind).is_some();
    let name = format!("{}.{}", kind.as_str(), facet.id);
    let chosen: Vec<&str> = facet.values.iter().filter(|v| v.selected).map(|v| v.label.as_str()).collect();
    let description = match kind {
        Kind::Dimension => t.page_dimension_facet_description(),
        Kind::Reference => t.page_reference_facet_description(),
        Kind::Field => t.page_field_facet_description(),
    };
    let searched = facet.values.len() > SEARCHED_CHOICES;
    let waiting = more(facet.values.iter().enumerate().map(|(n, v)| waits(n, v.selected)));
    html! {
        <details class={Facet} open={!chosen.is_empty()} hidden={!known}>
            <summary>
                <span class={FacetTitle}>{&facet.label}</span>
                if !chosen.is_empty() {
                    <span class={Muted}>{&chosen.join(", ")}</span>
                }
            </summary>
            <fieldset class={Choices}>
                <legend class={VisuallyHidden {}}>{&t.page_facet_choices(&facet.label).to_string()}</legend>
                <p class={Muted}>{description}</p>
                if searched {
                    <input
                        type="search"
                        aria-label={&t.page_facet_option_search_label(&facet.label).to_string()}
                        placeholder={&t.page_facet_option_search_placeholder(&facet.label).to_string()}
                        hidden
                        on:connect={handlers::reveal(target)}
                        on:input={handlers::find(event)}
                        on:keydown={handlers::stay(event)}
                    >
                }
                for (n, value) in facet.values.iter().enumerate() {
                    <label class={Check} data-waits={waits(n, value.selected)}>
                        <input type="checkbox" name={&name} value={&value.id} checked={value.selected}>
                        <span>{&value.label}</span>
                        <span class={Muted}>{value.count}</span>
                    </label>
                }
                if searched {
                    <p class={Muted} data-none role="status" hidden>
                        {&t.page_facet_option_search_empty(&facet.label).to_string()}
                    </p>
                }
                if waiting {
                    <ShowMore t={t} />
                }
            </fieldset>
        </details>
    }
}

/// No results: why, the first categories to try, and the ways back.
#[component(css = SearchPage)]
fn NoResults<'a>(t: SearchMsg, screen: &'a SearchScreen) -> impl Render {
    let terms = &screen.terms;
    let searched = !terms.q.is_empty() || !screen.category.is_empty() || terms.narrowed();
    let words = terms.q.trim();
    let clear_filters = if words.is_empty() {
        url::Search { terms: Terms::default() }.href()
    } else {
        url::Search { terms: Terms { q: words.to_owned(), ..Terms::default() } }.href()
    };
    let clear_words = screen.place().href(&terms.change(|n| n.q.clear()));
    let fallback = ElementId::of(&SearchSubmitId);
    html! {
        <div class={Empty}>
            <h2 id="search-results-heading" class={PartTitle {}}>{t.page_no_items_found()}</h2>
            <p class={Muted}>
                if searched {
                    {t.page_try_adjusting_your_search_or_filters()}
                } else {
                    {t.page_no_catalog_items_are_available_yet()}
                }
            </p>
            if !screen.categories.is_empty() {
                <div class={Choose}>
                    <p id={TryCategoriesId} class={Strong}>{t.page_browse_categories()}</p>
                    <ul class={Chips {}} aria-labelledby={TryCategoriesId}>
                        for category in screen.categories.iter().take(3) {
                            <li>
                                <a class={Chip {}} href={&category_destination(&category.category.slug, &Terms::default())}>
                                    <ToldApart category={category} />
                                </a>
                            </li>
                        }
                    </ul>
                </div>
            }
            <p class={Actions}>
                if !words.is_empty() {
                    <a
                        class={outline()}
                        href={&clear_words}
                        data-keep-place
                        on:click={handlers::refine(event, target, fallback.clone())}
                    >
                        {t.page_clear_search()}
                    </a>
                }
                if terms.narrowed() || !screen.category.is_empty() {
                    <a
                        class={outline()}
                        href={&clear_filters}
                        data-keep-place
                        on:click={handlers::refine(event, target, fallback.clone())}
                    >
                        {t.page_clear_all_filters()}
                    </a>
                }
            </p>
        </div>
    }
}

/// What there is to discover, in place of the results: the games (or the featured categories, when the
/// games are not known), what is for sale, the newest sets, what buyers want, and what Buy, Sell and
/// Watch do.
#[component(css = SearchPage)]
fn Shelf<'a>(t: SearchMsg, p: Pilot, shelf: &'a HomeShelf) -> impl Render {
    let activity = |activity| url::Search { terms: Terms { activity, sort: NEWEST.to_owned(), ..Terms::default() } }.href();
    let everything = url::Search { terms: Terms { sort: NEWEST.to_owned(), ..Terms::default() } };
    html! {
        if !shelf.games.is_empty() {
            <section class={ShelfSection} aria-labelledby="home-games-heading">
                <h2 id="home-games-heading" class={PartTitle {}}>{p.home_games()}</h2>
                <GameTiles p={p} games={&shelf.games} />
            </section>
        }
        if !shelf.featured.is_empty() {
            <section class={ShelfSection} aria-labelledby="home-featured-heading">
                <div class={ShelfHead}>
                    <div>
                        <h2 id="home-featured-heading" class={PartTitle {}}>{t.home_featured_categories()}</h2>
                        <p class={Muted}>{t.home_featured_categories_description()}</p>
                    </div>
                </div>
                <ul class={Featured}>
                    for NamedCategory { category, name } in &shelf.featured {
                        <li>
                            <a class={Feature} href={&category_destination(&category.slug, &Terms::default())}>
                                <span class={FeatureIcon}><Icon glyph={platform::glyphs::GRID} /></span>
                                <h3 class={(SubTitle {}, FeatureName)}>
                                    if let Some(place) = name.place() {
                                        <span class={PlaceName}>{place}" "</span>
                                    }
                                    {&category.name}
                                </h3>
                                if let Some(description) = category.description.as_deref().filter(|d| !d.trim().is_empty()) {
                                    <p class={Description}>{description}</p>
                                }
                                <p class={Muted}>{t.home_item_count(category.item_count)}</p>
                            </a>
                        </li>
                    }
                </ul>
            </section>
        }
        if !shelf.for_sale.is_empty() {
            <section class={ShelfSection} aria-labelledby="home-for-sale-heading">
                <ShelfHeading
                    id="home-for-sale-heading"
                    title={p.game_for_sale()}
                    href={&activity(Activity::Listings)}
                    action={p.home_see_for_sale()}
                />
                <ItemCards t={t} items={&shelf.for_sale} shelf={true} from={Some(t.home_from())} market={Market::Buy} />
            </section>
        }
        if !shelf.releases.is_empty() {
            <section class={ShelfSection} id={NewReleasesId} aria-labelledby="home-releases-heading">
                <h2 id="home-releases-heading" class={PartTitle {}}>{p.home_releases()}</h2>
                <SetTiles p={p} sets={shelf.releases.iter().collect()} game={true} />
            </section>
        }
        if !shelf.wanted.is_empty() {
            <section class={ShelfSection} aria-labelledby="home-wanted-heading">
                <ShelfHeading
                    id="home-wanted-heading"
                    title={p.home_wanted()}
                    href={&activity(Activity::Offers)}
                    action={p.home_see_wanted()}
                />
                <p class={Hint}>{p.home_wanted_hint()}</p>
                <ItemCards t={t} items={&shelf.wanted} shelf={true} from={None} market={Market::Sell} />
            </section>
        }
        <DiscoveryOrientation t={t} />
        <p class={Everything}><a class={outline()} href={&everything}>{p.home_see_everything()}</a></p>
    }
}

/// What a category opens on above its results: its game's newest sets, and what is for sale in it.
#[component(css = SearchPage)]
fn Lead<'a>(t: SearchMsg, p: Pilot, lead: &'a CategoryLead, category: &'a str) -> impl Render {
    let offered = url::Category { slug: category, terms: for_sale(Vec::new()) };
    html! {
        if let Some((key, sets)) = lead.game.as_ref().filter(|_| !lead.newest.is_empty()) {
            <section class={ShelfSection} aria-labelledby="category-sets-heading">
                <ShelfHeading
                    id="category-sets-heading"
                    title={p.game_newest()}
                    href={&url::Game { key, find: Find::default() }.href()}
                    action={&p.game_see_all_sets(*sets as u64).to_string()}
                />
                <SetTiles p={p} sets={lead.newest.iter().collect()} game={false} />
            </section>
        }
        if !lead.for_sale.is_empty() {
            <section class={ShelfSection} aria-labelledby="category-for-sale-heading">
                <ShelfHeading
                    id="category-for-sale-heading"
                    title={p.game_for_sale()}
                    href={&offered.href()}
                    action={p.home_see_for_sale()}
                />
                <ItemCards t={t} items={&lead.for_sale} shelf={true} from={Some(t.home_from())} market={Market::Buy} />
            </section>
        }
    }
}

/// A shelf's heading with its way on.
#[component(css = SearchPage)]
pub fn ShelfHeading<'a>(id: &'a str, title: &'a str, href: &'a str, action: &'a str) -> impl Render {
    html! {
        <div class={ShelfHead}>
            <h2 id={id} class={PartTitle {}}>{title}</h2>
            <a class={link()} href={href}>{action}</a>
        </div>
    }
}

/// A search of one game, in the place of the header's: it opens the results with the game as a filter.
#[component(css = SearchPage)]
pub fn GameSearch<'a>(label: &'a str, game: &'a Filter) -> impl Render {
    html! {
        <form
            class={Mast}
            method="get"
            action={&url::Search { terms: Terms::default() }.href()}
            role="search"
            aria-label={label}
            data-catalog-mast
        >
            <input type="hidden" name={&game.key()} value={&game.value}>
            <div class={Words}>
                <label class={SearchBox {}}>
                    <SearchGlyph />
                    <input
                        id={SearchWordsId}
                        class={Input {}}
                        type="search"
                        name={TermsQuery::FIELDS.q}
                        placeholder={label}
                        enterkeyhint="search"
                        autocomplete="off"
                    >
                    <span class={VisuallyHidden {}}>{label}</span>
                </label>
                <button id={SearchSubmitId} type="submit" class={(mark(), Submit)}>
                    <span class={SubmitIcon} aria-hidden="true"><Icon glyph={platform::glyphs::CHEVRON_RIGHT} /></span>
                    <span class={SubmitText}>{label}</span>
                </button>
            </div>
        </form>
    }
}

/// A horizontal shelf on home and a wrapping grid on a set's page. Each card opens the item on `market`'s side.
#[component(css = SearchPage)]
pub fn ItemCards<'a>(t: SearchMsg, items: &'a [SearchItem], shelf: bool, from: Option<&'a str>, market: Market) -> impl Render {
    html! {
        <ol class={(shelf.then_some(ItemShelf {}), (!shelf).then_some(ItemGrid {}))}>
            for (index, item) in items.iter().enumerate() {
                <ItemCard t={t} item={item} index={index} from={from} market={market} />
            }
        </ol>
    }
}

/// An arrival has no variant selection. Open the item before offering to save an exact product. A card
/// that leads to selling has no price: the lowest asking price would read as what buyers offer.
#[component(css = SearchPage)]
fn ItemCard<'a>(t: SearchMsg, item: &'a SearchItem, index: usize, from: Option<&'a str>, market: Market) -> impl Render {
    let card = &item.card;
    let slug = if card.slug.is_empty() { card.catalog_item_id.as_str() } else { card.slug.as_str() };
    let href = url::Item { slug, state: Address { market, ..Address::default() }, after: Default::default() };
    let identity = identity(t, card);
    let image = similar_image(card);
    let price = item
        .market_summary
        .as_ref()
        .filter(|_| market != Market::Sell)
        .and_then(|m| Some(display_money(t, m.lowest_price_amount.as_deref()?, m.lowest_price_currency_code.as_deref()?)));
    let priority = index < PRIORITY_IMAGES;
    html! {
        <li class={ItemTile {}}>
            <a class={TileStage {}} href={&href} tabindex="-1" aria-hidden="true">
                <TileArt image={image.as_ref()} missing={t.page_default_product_image()} priority={priority} />
            </a>
            <div class={TileBody {}}>
                <h3 class={(SubTitle {}, TileTitle {})}>
                    <a href={&href} aria-label={&t.card_view_details_for(&identity).to_string()}>{&card.title}</a>
                </h3>
                if let Some(subtitle) = card.subtitle.as_deref().filter(|s| !s.trim().is_empty()) {
                    <p class={TileNote {}}>{subtitle}</p>
                }
                if let Some(printing) = card.printing() {
                    <p class={TilePrinting {}}>{printing}</p>
                }
                if let Some(price) = &price {
                    <p class={Price}>
                        if let Some(from) = from {
                            <span class={Muted}>{from}" "</span>
                        }
                        <span class={Strong}>{price}</span>
                    </p>
                }
            </div>
        </li>
    }
}

/// The results: close spellings or closest matches, the cards, what Watch does and Load more.
#[component(css = SearchPage)]
fn Found<'a>(t: SearchMsg, i: ItemMsg, screen: &'a SearchScreen, results: &'a SearchResults) -> impl Render {
    let terms = &screen.terms;
    let from = screen.place().href(terms);
    let shown = results.items.len();
    // Load more, while the API has more and a page without JavaScript could still show them.
    let cursor = results.next_cursor.as_deref().filter(|_| shown >= PAGE_SIZE + terms.more && shown < MOST_SHOWN);
    html! {
        if results.retrieval_mode.as_deref() == Some("corrected") {
            <div class={Callout::INFO}><p class={BannerTitle}>{t.page_close_spellings(&terms.q)}</p></div>
        }
        if results.retrieval_mode.as_deref() == Some("rescue") {
            <h2 id="search-results-heading" class={PartTitle {}}>{t.page_closest_matches()}</h2>
            <p class={Muted}>
                match results.lexical_count.filter(|n| *n > 0) {
                    Some(count) => { {t.page_closest_matches_with_lexical(count)} }
                    None => { {t.page_closest_matches_semantic_only()} }
                }
            </p>
        } else {
            <h2 id="search-results-heading" class={PartTitle {}}>{t.page_results()}</h2>
        }
        <ResultRows t={t} i={i} items={&results.items} terms={terms} first={0} keys={results.keys()} from={&from} />
        if !results.items.is_empty() {
            <corten-live src={&url::SearchLive { shown: crate::search::Shown::of(screen, &results.items) }.href()}></corten-live>
        }
        if terms.focused(&screen.category) {
            <div class={Promo}>
                <p class={BannerTitle}>{t.page_watch_prompt()}</p>
                <p>{t.page_watch_description()}</p>
                <a class={outline()} href={&on_marketplace(ALERTS)}>{t.page_watch_alerts()}</a>
            </div>
        }
        <LoadMore t={t} place={screen.place()} terms={terms} shown={shown} cursor={cursor} failed={false} kept={None} />
    }
}

/// The results' cards, numbered from `first`, with the search's analytics keys and the search
/// page they are on (`from`).
#[component(css = SearchPage)]
pub fn ResultRows<'a>(
    t: SearchMsg,
    i: ItemMsg,
    items: &'a [SearchItem],
    terms: &'a Terms,
    first: usize,
    keys: (&'a str, &'a str),
    from: &'a str,
) -> impl Patch {
    html! {
        <ol id={ResultsId} class={ItemGrid {}}>
            for (n, item) in items.iter().enumerate() {
                <ResultCard t={t} i={i} item={item} terms={terms} index={first + n} keys={keys} from={from} />
            }
        </ol>
    }
}

/// Load more, a GET form with every choice and the API's cursor. With JavaScript it is a patch
/// that adds the next page's rows and draws this form again for the page after (`search::more`);
/// without it, the address with a page more (`more=`), at the first result it adds. Hidden when
/// there is no more, so a patch can still replace it. With JavaScript it also sends itself as the
/// reader comes near (`search.near`), unless a load just failed. After a failed load it says so,
/// and its button tries again. Drawn by a patch that added rows, it puts `kept`, the address of
/// the rows the page now shows, in place of the history entry's (`search.near`'s `address`).
#[component(css = SearchPage)]
pub fn LoadMore<'a>(
    t: SearchMsg,
    place: Place<'a>,
    terms: &'a Terms,
    shown: usize,
    cursor: Option<&'a str>,
    failed: bool,
    kept: Option<&'a str>,
) -> impl Patch {
    let next = Terms { more: shown, ..terms.clone() };
    let action = format!("{}#result-{}", place.href(&Terms::default()), shown + 1);
    let pairs = next.pairs();
    html! {
        <form
            id={LoadMoreId}
            class={More}
            method="get"
            action={&action}
            data-patch
            hidden={cursor.is_none()}
            on:connect={(kept.is_some() || (cursor.is_some() && !failed))
                .then(|| handlers::near(target, signal, kept.unwrap_or("")))}
        >
            for (key, value) in &pairs {
                <input type="hidden" name={key} value={value}>
            }
            if let Some(cursor) = cursor {
                <input type="hidden" name={CURSOR} value={cursor}>
            }
            if failed {
                <div class={Callout::DANGER} role="alert">
                    <p class={BannerTitle}>{t.page_load_more_error_title()}</p>
                    <p>{t.page_load_more_error_description()}</p>
                </div>
            }
            <button class={outline()}>
                if failed { {t.page_retry_loading_results()} } else { {t.page_load_more_results()} }
            </button>
        </form>
    }
}

/// A result's card (`ListingCard`, `search-result`): its picture and title link to the item, its
/// subtitle, printing, badges and language, and its market (`ResultMarket`).
#[component(css = SearchPage)]
pub fn ResultCard<'a>(
    t: SearchMsg,
    i: ItemMsg,
    item: &'a SearchItem,
    terms: &'a Terms,
    index: usize,
    keys: (&'a str, &'a str),
    from: &'a str,
) -> impl Render {
    let card = &item.card;
    let href = market_route(item, terms, terms.activity.leads_to());
    let identity = identity(t, card);
    let image = similar_image(card);
    let cue = item.language_code.as_deref().filter(|c| !c.is_empty() && *c != "en").map(|c| language(t, c));
    let badges: Vec<&str> = item
        .display_badges
        .iter()
        .filter(|b| b.kind == "variant" || b.kind == "rarity")
        .map(|b| b.label.as_str())
        // The printing has its own line, or the subtitle says it.
        .filter(|label| card.card_variant.as_deref() != Some(*label))
        .collect();
    let priority = index < PRIORITY_IMAGES;
    let number = (index + 1).to_string();
    // Opening the item from its picture or its title (marketplace's card link), not its Buy, Sell
    // or Watch, which marketplace's card leaves uncounted.
    let (query_hash, result_set_key) = keys;
    let opened = analytics::searchResult(index + 1, query_hash, result_set_key);
    html! {
        <li id={ResultId(&number)} class={ItemTile {}}>
            <a class={TileStage {}} href={&href} tabindex="-1" aria-hidden="true" on:click={opened}>
                <TileArt image={image.as_ref()} missing={t.page_default_product_image()} priority={priority} />
            </a>
            <div class={TileBody {}}>
                <h3 class={(SubTitle {}, TileTitle {})}>
                    <a href={&href} aria-label={&t.card_view_details_for(&identity).to_string()} on:click={opened}>
                        {&card.title}
                    </a>
                </h3>
                if let Some(subtitle) = card.subtitle.as_deref().filter(|s| !s.trim().is_empty()) {
                    <p class={TileNote {}}>{subtitle}</p>
                }
                if let Some(printing) = card.printing() {
                    <p class={TilePrinting {}}>{printing}</p>
                }
                if !badges.is_empty() || cue.is_some() {
                    <p class={Badges}>
                        for badge in &badges {
                            <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{*badge}</span>
                        }
                        if let Some(cue) = &cue {
                            <span class={Badge { tone: BadgeTone::Primary, emphasis: BadgeEmphasis::Soft }}>{cue}</span>
                        }
                    </p>
                }
                <ResultMarket t={t} i={i} item={item} terms={terms} from={from} />
            </div>
        </li>
    }
}

/// A result's market (`applyDiscoverySearchPatch`'s part of the card): its lowest price when it
/// has listings, the market intents (Buy, Sell and Watch in that order on every card, or Sell
/// before Buy where the results are for selling; the first is outlined and none is filled, since
/// every card has them), and Add to List
/// (`prepare-saved-list`). Add to List posts the item's address as the search's option filters
/// make it, and `from`, the search page it is on; with a script its answer is the dialog
/// (`saving::save`). Its own element, by the item, so the results' live stream can draw it again;
/// the element adds no box, its parts are the card's.
#[component(css = SearchPage)]
pub fn ResultMarket<'a>(t: SearchMsg, i: ItemMsg, item: &'a SearchItem, terms: &'a Terms, from: &'a str) -> impl Patch {
    let card = &item.card;
    let slug = if card.slug.is_empty() { card.catalog_item_id.as_str() } else { card.slug.as_str() };
    let options = terms.dimensions();
    let save = url::Item { slug, state: Default::default(), after: Default::default() }.href();
    let address = Address { options: options.clone(), filtered: !options.is_empty(), ..Address::default() }.pairs();
    let identity = identity(t, card);
    let listings = item.market_summary.as_ref().map_or(0, |m| m.active_listing_count);
    let price = item
        .market_summary
        .as_ref()
        .filter(|_| listings > 0)
        .and_then(|m| Some(display_money(t, m.lowest_price_amount.as_deref()?, m.lowest_price_currency_code.as_deref()?)));
    let selling = terms.activity.leads_to() == Market::Sell;
    let mut intents = [
        (Market::Buy, t.page_buy(), t.page_buy_intent()),
        (Market::Sell, t.page_sell(), t.page_sell_intent()),
        (Market::Watch, t.page_watch(), t.page_watch_intent()),
    ];
    if selling {
        intents.swap(0, 1);
    }
    // The price is what sellers ask. To someone selling it must not read as what they would get.
    let whose = if selling { t.page_for_sale_from() } else { t.page_from() };
    html! {
        <div id={ResultMarketId(&card.catalog_item_id)} class={MarketPart}>
            if let Some(price) = &price {
                <p class={Price}><span class={Muted}>{whose}" "</span><span class={Strong}>{price}</span></p>
            } else {
                <p class={Unavailable} role="status">{t.page_no_active_listings()}</p>
            }
            <div class={Intents}>
                for (n, (market, label, words)) in intents.into_iter().enumerate() {
                    <a
                        class={if n == 0 { outline() } else { ghost() }}
                        href={market_route(item, terms, market)}
                        aria-label={label}
                    >
                        {words}
                    </a>
                }
                <SaveItem i={i} identity={&identity} action={&save} address={&address} from={from} />
            </div>
        </div>
    }
}

/// Preparing a list choice does not mean that the item has been saved.
#[component(css = SearchPage)]
fn SaveItem<'a>(i: ItemMsg, identity: &'a str, action: &'a str, address: &'a [(String, String)], from: &'a str) -> impl Render {
    html! {
        <form class={Save} method="post" action={action} data-patch>
            for (key, value) in address {
                <input type="hidden" name={key} value={value}>
            }
            <input type="hidden" name={saving::field::PREPARE} value="1">
            <input type="hidden" name={saving::field::FROM} value={from}>
            <button type="submit" class={mark()} aria-label={&i.saved_accessible(identity).to_string()}>
                <Icon glyph={platform::glyphs::HEART} />
                <span class={VisuallyHidden {}}>{i.saved_button()}</span>
            </button>
        </form>
    }
}

/// The item's page in `market`, with the search's option filters (the card's links).
fn market_route<'a>(item: &'a SearchItem, terms: &Terms, market: Market) -> url::Item<'a> {
    let card = &item.card;
    let slug = if card.slug.is_empty() { card.catalog_item_id.as_str() } else { card.slug.as_str() };
    let options = terms.dimensions();
    let state = Address { market, filtered: !options.is_empty(), options, ..Address::default() };
    url::Item { slug, state, after: Default::default() }
}

/// How a card names its item to a screen reader: its title, with its subtitle and printing when it
/// has them.
pub fn identity(t: SearchMsg, card: &crate::api::SimilarItem) -> String {
    let subtitle = card.subtitle.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let about = subtitle.into_iter().chain(card.printing()).collect::<Vec<_>>().join(", ");
    if about.is_empty() {
        return t.identity_title(&card.title).to_string();
    }
    t.identity_title_and_subtitle(crate::text::search_msg::IdentityTitleAndSubtitle { title: &card.title, subtitle: &about })
        .to_string()
}

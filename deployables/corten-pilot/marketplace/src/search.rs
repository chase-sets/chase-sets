//! Marketplace search: `/search` and `/categories/{slug}`, to anyone. Every choice is in the
//! address: the words (`q`), the category (the path), the filters and the sort are one GET form,
//! each filter chip is a link without its filter, and Load more is a link that shows more of the
//! same results. The page works without a script; with one, a filter applies as soon as it changes
//! (`search.js`).
//!
//! As marketplace's loader does, the page moves an old address for good: `page` is dropped, and
//! `category=..` or a category's id, key, name or old slug moves to `/categories/{slug}`. A name
//! several games' categories share is at `/categories/{name}`, which shows them all and asks which
//! (`category_names`). Words the API reads filters from (`charizard psa 10`) redirect to the
//! address with those filters applied and the words left, marked `interpreted` so they are not
//! read again.
//!
//! The home page (`/`) is the same route, as marketplace's index route is. With nothing asked, both
//! show what there is to discover in place of the results (`HomeShelf`): the games, what is for sale,
//! the newest sets and what buyers want.
//!
//! Load more is a GET form (`LoadMore`). With JavaScript it is a patch: the API's next page after
//! the cursor, added after the rows the page has (`view::Append`), however many pages that takes.
//! Without it, the form loads the address with a page more (`more=24`), up to the 192 the API reads
//! at once. A patch also puts the address of the rows it leaves (`kept_address`) in place of the
//! history entry's, so Back from an item and a reload draw them again, up to the same 192.
//!
//! A result's Add to List posts to the item's own page (`/items/{slug}`) with `prepare` (`saving`), which
//! answers the dialog this page has empty, or the item page to choose the options the filters do
//! not name. A guest who pressed it comes back from registering with their product in the address
//! (`saving::CLAIM`), and the page opens that dialog for it.
//!
//! Add matching products to Buy Cart previews and adds every match of the search (`bulk_cart`).
//!
//! The results' prices and market intents follow the market (`live`), as marketplace's page
//! patches each result's market summary from `public:market`.
//!
//! Each filter group shows its first six choices and the chosen ones, with Show more for the rest,
//! and a facet of more than eight values has a search of them (`views::FacetChoices`).
//!
//! With JavaScript, Load more also sends itself as the reader comes within 900px of it
//! (`search.near`, marketplace's `AUTO_LOAD_ROOT_MARGIN`), except after a failed load.
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use corten::{
    LiveResponse,
    http::{HeaderMap, StatusCode, Uri, header},
    prelude::*,
    view::Append,
};
use futures_util::StreamExt;
use platform::realtime::Tick;
use serde::Serialize;
use tokio::sync::OnceCell;

use crate::{
    api::{
        ApiError, Caller, Interpretation, ListingCreate as _, Search, SearchCategory, SearchItem, SearchResults, SetSummary,
        segment,
    },
    app::{Config, Shared, marketplace_origin, url},
    auth::Session,
    category_names::{self, NamedCategory},
    games::{self, GameTile},
    items::{Market, Raw},
    printing, saving,
    text::{ItemMsg, Pilot, SearchMsg},
    views,
};

/// Anonymous requests may reuse only the short-lived public Discovery read models. The page still
/// renders its own layout for every request; a session or authorization header may make the shell
/// viewer-specific, so those requests never touch this cache. This also warms the cache on the
/// first document load, making a later phone-tab navigation reuse the same public inputs.
fn cacheable_public_read(session: Option<&corten::Caller<Session>>, headers: &HeaderMap) -> bool {
    session.is_none() && !headers.contains_key(header::AUTHORIZATION)
}

/// The shared searches under way, by query. Nobody finds a failed one here: it is gone once it ends.
#[derive(Clone, Default)]
pub struct UnderWay(Arc<Mutex<HashMap<String, SharedSearch>>>);

type SharedSearch = Arc<OnceCell<Option<SearchResults>>>;

impl UnderWay {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, SharedSearch>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// A search visitors share, read once however many ask for it meanwhile. It goes on when its caller
/// stops waiting.
fn shared_search(shared: &Shared, query: String) -> tokio::task::JoinHandle<Option<SearchResults>> {
    let shared = shared.clone();
    let search = shared.searches_under_way.lock().entry(query.clone()).or_default().clone();
    tokio::spawn(async move {
        let read = async {
            let found = cached_search(&shared, &query).await;
            found.inspect_err(|error| tracing::warn!("a shared search failed: {error}")).ok()
        };
        let found = search.get_or_init(|| read).await.clone();
        let mut under_way = shared.searches_under_way.lock();
        if under_way.get(&query).is_some_and(|current| Arc::ptr_eq(current, &search)) {
            under_way.remove(&query);
        }
        found
    })
}

/// A page's public reads: shared for a moment between visitors nobody knows, and somebody's own for
/// the rest.
pub(crate) struct PublicReads<'a> {
    config: &'a Config,
    /// `None` when this request may share.
    own: Option<Caller<'a>>,
}

impl<'a> PublicReads<'a> {
    pub fn new(config: &'a Config, session: Option<&corten::Caller<Session>>, headers: &'a HeaderMap) -> Self {
        let own = (!cacheable_public_read(session, headers)).then(|| config.platform.caller(headers, config.proto, None));
        PublicReads { config, own }
    }

    pub async fn search(&self, query: &str) -> Result<SearchResults, ApiError> {
        match &self.own {
            Some(caller) => caller.search(query).await,
            None => cached_search(self.config, query).await,
        }
    }

    /// What `query` finds, if it comes within `wait`. A read that visitors share goes on after that, for
    /// whoever asks next.
    pub async fn search_within(&self, shared: &Shared, query: String, wait: Duration) -> Option<SearchResults> {
        if self.own.is_none() {
            return tokio::time::timeout(wait, shared_search(shared, query)).await.ok()?.ok()?;
        }
        let found = tokio::time::timeout(wait, self.search(&query)).await.ok()?;
        found.inspect_err(|error| tracing::warn!("a count failed: {error}")).ok()
    }

    async fn categories(&self) -> Result<Vec<SearchCategory>, ApiError> {
        match &self.own {
            Some(caller) => caller.categories().await,
            None => cached_categories(self.config).await,
        }
    }

    async fn category(&self, slug: &str) -> Result<Option<SearchCategory>, ApiError> {
        match &self.own {
            Some(caller) => caller.category(slug).await,
            None => cached_category(self.config, slug).await,
        }
    }

    /// Every set of every game. Who asks makes no difference to it, so everybody shares it.
    pub async fn sets(&self) -> Result<Arc<Vec<SetSummary>>, ApiError> {
        const KEY: &str = "sets";
        if let Some(sets) = self.config.sets_cache.get(KEY) {
            return Ok(sets);
        }
        let sets = Arc::new(self.config.anonymous().sets().await?);
        self.config.sets_cache.insert(KEY, sets.clone());
        Ok(sets)
    }

    /// The items `terms` finds in `category` (empty for all of them) for a shelf, or none when there are
    /// too few of them, or when they cannot be read.
    async fn shelf(&self, category: &str, terms: &Terms) -> Vec<SearchItem> {
        match self.search(&terms.api_query(category, games::SHELF)).await {
            Ok(found) if found.items.len() >= games::WORTH_A_SHELF => found.items,
            Ok(_) => Vec::new(),
            Err(error) => {
                tracing::warn!("a shelf's read failed: {error}");
                Vec::new()
            }
        }
    }
}

async fn cached_search(config: &Config, query: &str) -> Result<SearchResults, crate::api::ApiError> {
    let key = format!("items?{query}");
    if let Some(results) = config.search_results_cache.get(&key) {
        return Ok(results);
    }
    let results = config.anonymous().search(query).await?;
    config.search_results_cache.insert(&key, results.clone());
    Ok(results)
}

async fn cached_categories(config: &Config) -> Result<Vec<SearchCategory>, crate::api::ApiError> {
    const KEY: &str = "categories";
    if let Some(categories) = config.search_categories_cache.get(KEY) {
        return Ok(categories);
    }
    let categories = config.anonymous().categories().await?;
    config.search_categories_cache.insert(KEY, categories.clone());
    Ok(categories)
}

/// Every category with its name told apart, for a page that only names them: the short-lived public
/// list, for as long as a page can wait on it. Empty when it cannot be read in time, and each name
/// then stands alone.
pub(crate) async fn category_names(config: &Config) -> Vec<NamedCategory> {
    const WAIT: Duration = Duration::from_millis(750);
    match tokio::time::timeout(WAIT, cached_categories(config)).await {
        Ok(Ok(categories)) => category_names::named(categories),
        Ok(Err(error)) => {
            tracing::warn!("the categories' read for their names failed: {error}");
            Vec::new()
        }
        Err(_) => {
            tracing::warn!("the categories' read for their names took over {WAIT:?}");
            Vec::new()
        }
    }
}

async fn cached_category(config: &Config, slug: &str) -> Result<Option<SearchCategory>, crate::api::ApiError> {
    let key = format!("category:{slug}");
    if let Some(category) = config.search_category_cache.get(&key) {
        return Ok(category);
    }
    let category = config.anonymous().category(slug).await?;
    config.search_category_cache.insert(&key, category.clone());
    Ok(category)
}

/// Results a page shows, and each Load more adds (`PAGE_SIZE`).
pub const PAGE_SIZE: usize = 24;
/// The most results one address shows: the API answers 200 at most, so Load more stops at the
/// last whole page under it.
pub const MOST_SHOWN: usize = 192;

/// A dynamic filter's kind, which names its parameter (`field.<id>`, `reference.<id>`,
/// `dimension.<id>`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Field,
    Reference,
    Dimension,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Field => "field",
            Kind::Reference => "reference",
            Kind::Dimension => "dimension",
        }
    }

    pub fn read(text: &str) -> Option<Self> {
        match text {
            "field" => Some(Kind::Field),
            "reference" => Some(Kind::Reference),
            "dimension" => Some(Kind::Dimension),
            _ => None,
        }
    }
}

/// One value of a dynamic filter (`DynamicSearchFilterSelection`).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Filter {
    pub kind: Kind,
    pub id: String,
    pub value: String,
}

impl Filter {
    /// Its parameter's name.
    pub fn key(&self) -> String {
        format!("{}.{}", self.kind.as_str(), self.id)
    }
}

/// Results with market activity of a kind (`marketActivity`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Activity {
    #[default]
    Any,
    ListingsOrOffers,
    Listings,
    Offers,
}

impl Activity {
    fn read(text: &str) -> Self {
        match text {
            "any" => Activity::ListingsOrOffers,
            "listings" => Activity::Listings,
            "offers" => Activity::Offers,
            _ => Activity::Any,
        }
    }

    /// The side of its market a result opens on and offers first. Only the search for open offers is a
    /// seller's: they are what a seller accepts.
    pub fn leads_to(self) -> Market {
        if self == Activity::Offers { Market::Sell } else { Market::Buy }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Activity::Any => "",
            Activity::ListingsOrOffers => "any",
            Activity::Listings => "listings",
            Activity::Offers => "offers",
        }
    }
}

/// What the address asks for: everything but the category's path.
#[derive(Clone, Debug, PartialEq)]
pub struct Terms {
    /// The words (`q`, else `search`).
    pub q: String,
    /// `category=..` on `/search`, which the page moves to the category's path.
    pub category: String,
    pub tag: String,
    pub language: String,
    pub activity: Activity,
    /// A price in dollars (`0`, `12` or `12.50`); anything else is no price.
    pub price_min: String,
    pub price_max: String,
    pub in_stock: bool,
    pub sort: String,
    pub filters: Vec<Filter>,
    /// The filter parameters applied from the words (`interpreted=..`; empty is still marked).
    pub interpreted: Option<String>,
    /// How many results the page shows beyond the first page's (Load more), a whole number of pages.
    pub more: usize,
}

impl Default for Terms {
    fn default() -> Self {
        Terms {
            q: String::new(),
            category: String::new(),
            tag: String::new(),
            language: String::new(),
            activity: Activity::Any,
            price_min: String::new(),
            price_max: String::new(),
            in_stock: false,
            sort: RELEVANCE.to_owned(),
            filters: Vec::new(),
            interpreted: None,
            more: 0,
        }
    }
}

pub const RELEVANCE: &str = "relevance";
/// The sort by when an item was added.
pub const NEWEST: &str = "newest";
/// The parameter Load more adds: how many more results than a page to show.
pub const MORE: &str = "more";
/// The parameter Load more sends with JavaScript: the API's cursor for the next page.
pub const CURSOR: &str = "cursor";

/// A price filter's value (`readPriceFilter`): a whole number without leading zeros, with at most
/// two decimals.
fn price(text: &str) -> String {
    let text = text.trim();
    let (whole, cents) = text.split_once('.').map_or((text, None), |(w, c)| (w, Some(c)));
    let whole_ok = whole == "0" || (!whole.is_empty() && !whole.starts_with('0') && whole.bytes().all(|b| b.is_ascii_digit()));
    let cents_ok = cents.is_none_or(|c| (1..=2).contains(&c.len()) && c.bytes().all(|b| b.is_ascii_digit()));
    if whole_ok && cents_ok { text.to_owned() } else { String::new() }
}

impl Terms {
    /// The address's parameters, as marketplace's loader reads them.
    pub fn read(raw: &Raw) -> Self {
        let first = |key: &str| raw.get(key).and_then(|v| v.all().first()).map(String::as_str);
        let mut filters = Vec::new();
        for (key, values) in raw {
            let Some((kind, id)) = key.split_once('.') else { continue };
            let Some(kind) = Kind::read(kind) else { continue };
            if id.is_empty() {
                continue;
            }
            for value in values.all().iter().filter(|v| !v.is_empty()) {
                filters.push(Filter { kind, id: id.to_owned(), value: value.clone() });
            }
        }
        let f = TermsQuery::FIELDS;
        let more = first(MORE).and_then(|n| n.parse::<usize>().ok()).unwrap_or(0) / PAGE_SIZE * PAGE_SIZE;
        // A family's filters in the order the page writes them: dimensions, fields, references.
        filters.sort_by_key(|f: &Filter| f.kind);
        Terms {
            q: first(f.q.as_str()).or_else(|| first(OLDER_Q)).unwrap_or("").to_owned(),
            category: first(f.category.as_str()).unwrap_or("").to_owned(),
            tag: first(f.tag.as_str()).unwrap_or("").to_owned(),
            language: first(f.language.as_str()).unwrap_or("").to_owned(),
            activity: Activity::read(first(f.market_activity.as_str()).unwrap_or("")),
            price_min: price(first(f.price_min.as_str()).unwrap_or("")),
            price_max: price(first(f.price_max.as_str()).unwrap_or("")),
            in_stock: first(f.in_stock.as_str()) == Some("true"),
            sort: first(f.sort.as_str()).filter(|s| !s.is_empty()).unwrap_or(RELEVANCE).to_owned(),
            filters,
            interpreted: first(f.interpreted.as_str()).map(str::to_owned),
            more,
        }
    }

    /// The parameters as the page writes them into its links (`TermsQuery`), as pairs: Load
    /// more's form sends them as hidden fields.
    pub fn pairs(&self) -> Vec<(String, String)> {
        let href = url::Search { terms: self.clone() }.href();
        let decode = |text: &str| percent_encoding::percent_decode_str(text).decode_utf8_lossy().into_owned();
        href.split_once('?')
            .map_or("", |(_, query)| query)
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .map(|(key, value)| (decode(key), decode(value)))
            .collect()
    }

    /// The API's query string for the first `limit` results (`buildSearchQuery`), in `category`.
    pub fn api_query(&self, category: &str, limit: usize) -> String {
        self.api_query_from(category, limit, None)
    }

    /// The API's query string for the page after `cursor`, or the first `limit` results with
    /// their total when there is none.
    pub fn api_query_from(&self, category: &str, limit: usize, cursor: Option<&str>) -> String {
        let page = match cursor {
            Some(cursor) => [("limit", limit.to_string()), (CURSOR, cursor.to_owned())],
            None => [("limit", limit.to_string()), ("includeTotal", "true".to_owned())],
        };
        encode(&self.api_pairs(category, &page))
    }

    /// The API's query string for every result at once, as the bulk add's preview reads them
    /// (`buildSearchQuery`, which the API reads up to its own limit).
    pub fn bulk_query(&self, category: &str) -> String {
        encode(&self.api_pairs(category, &[]))
    }

    /// The search's parameters as the API reads them, with `page`'s (the limit and the cursor)
    /// after the sort.
    fn api_pairs(&self, category: &str, page: &[(&str, String)]) -> Vec<(String, String)> {
        let mut pairs: Vec<(String, String)> = Vec::new();
        let mut put = |key: &str, value: &str| {
            if !value.is_empty() {
                pairs.push((key.to_owned(), value.to_owned()));
            }
        };
        put("search", &self.q);
        put("category", category);
        put("tag", &self.tag);
        put("language", &self.language);
        put("marketActivity", self.activity.as_str());
        put("priceMin", &self.price_min);
        put("priceMax", &self.price_max);
        put("inStock", if self.in_stock { "true" } else { "" });
        put("sort", &self.sort);
        for (key, value) in page {
            put(key, value);
        }
        for filter in &self.filters {
            put(&filter.key(), &filter.value);
        }
        if let Some(keys) = &self.interpreted {
            pairs.push(("interpreted".to_owned(), keys.clone()));
        }
        pairs
    }

    /// Whether the page shows results for something (`hasFocusedResults`); otherwise it is the
    /// marketplace's search landing.
    pub fn focused(&self, category: &str) -> bool {
        !category.is_empty() || self.asks()
    }

    /// Whether it asks for more than all of a category: words, a filter or a sort.
    pub fn asks(&self) -> bool {
        !self.q.trim().is_empty() || self.narrowed()
    }

    /// Whether a filter or a sort is applied (`hasActiveFilters`, without the category).
    pub fn narrowed(&self) -> bool {
        !self.tag.is_empty()
            || !self.language.is_empty()
            || self.activity != Activity::Any
            || !self.price_min.is_empty()
            || !self.price_max.is_empty()
            || self.in_stock
            || !self.filters.is_empty()
            || self.sort != RELEVANCE
    }

    /// The same search after a change from the page (a chip removed, a facet toggled): from the
    /// first page, and still marked as interpreted only while the change just removes filters
    /// the words applied (`retainInterpretationMarker`).
    pub fn change(&self, edit: impl FnOnce(&mut Terms)) -> Terms {
        let mut next = self.clone();
        next.more = 0;
        edit(&mut next);
        if next.interpreted.is_some() && !self.keeps_marker(&next) {
            next.interpreted = None;
        }
        next
    }

    fn keeps_marker(&self, next: &Terms) -> bool {
        let marked: Vec<&str> = self.interpreted.as_deref().unwrap_or("").split(',').filter(|k| !k.is_empty()).collect();
        let by_key = |terms: &Terms| {
            let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for (key, value) in terms.pairs() {
                if !matches!(key.as_str(), "interpreted" | "sort" | MORE) {
                    map.entry(key).or_default().push(value);
                }
            }
            map
        };
        let (before, after) = (by_key(self), by_key(next));
        let keys: std::collections::BTreeSet<&String> = before.keys().chain(after.keys()).collect();
        keys.into_iter().all(|key| {
            let (b, a) = (before.get(key).cloned().unwrap_or_default(), after.get(key).cloned().unwrap_or_default());
            b == a || (marked.contains(&key.as_str()) && a.iter().all(|v| b.contains(v)) && a.len() < b.len())
        })
    }

    /// The canonical address for the API's reading of the words (`buildInterpretedSearchPath`):
    /// the words left as `q`, each applied filter added, and the marker naming their parameters.
    pub fn interpreted(&self, interpretation: &Interpretation) -> Terms {
        let mut next = self.clone();
        next.q = interpretation.remaining_query.clone();
        let mut keys: Vec<&str> = Vec::new();
        for applied in &interpretation.applied {
            if applied.param == "language" {
                next.language = applied.language.clone().unwrap_or_default();
            } else if let (Some((kind, id)), Some(value)) = (applied.param.split_once('.'), &applied.option_id)
                && let Some(kind) = Kind::read(kind)
            {
                next.filters.push(Filter { kind, id: id.to_owned(), value: value.clone() });
            }
            if !keys.contains(&applied.param.as_str()) {
                keys.push(&applied.param);
            }
        }
        next.interpreted = Some(keys.join(","));
        next
    }

    /// The marked filter parameters (`readInterpretedFilters`).
    pub fn marked(&self) -> impl Iterator<Item = &str> {
        self.interpreted.as_deref().unwrap_or("").split(',').filter(|k| !k.is_empty())
    }

    /// The dimension filters, which a result's link carries to its item page (`buildItemDetailHref`).
    pub fn dimensions(&self) -> Vec<(String, String)> {
        self.filters.iter().filter(|f| f.kind == Kind::Dimension).map(|f| (f.id.clone(), f.value.clone())).collect()
    }
}

/// `key=value&..`, each percent-encoded.
fn encode(pairs: &[(String, String)]) -> String {
    pairs.iter().map(|(k, v)| format!("{}={}", segment(k), segment(v))).collect::<Vec<_>>().join("&")
}

/// The words' older parameter name, read when there is no `q` and never written.
const OLDER_Q: &str = "search";

/// The address's parameters as marketplace names them (camelCase, as serde reads the fields), in
/// the order the page writes them: an empty one is left out, and the dynamic filters are their
/// three families (`dimension.<id>=<option>`, `field.`, `reference.`). Its `FIELDS` name the
/// form's controls and `Terms::read`'s parameters, so the form and the links cannot differ.
#[derive(Route, Fields)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct TermsQuery<'a> {
    q: Option<&'a str>,
    category: Option<&'a str>,
    tag: Option<&'a str>,
    language: Option<&'a str>,
    market_activity: Option<&'a str>,
    price_min: Option<&'a str>,
    price_max: Option<&'a str>,
    in_stock: Option<&'a str>,
    sort: Option<&'a str>,
    #[route(prefix = "dimension.")]
    #[serde(default)]
    dimensions: Vec<(String, String)>,
    #[route(prefix = "field.")]
    #[serde(default)]
    fields: Vec<(String, String)>,
    #[route(prefix = "reference.")]
    #[serde(default)]
    references: Vec<(String, String)>,
    interpreted: Option<&'a str>,
    more: Option<usize>,
}

/// The terms' parameters as sent, every value of each, for `Terms::read` to judge.
#[derive(Route)]
#[route(query)]
#[serde(rename_all = "camelCase")]
pub struct TermsRead {
    q: Vec<String>,
    /// The words' older name, read when there is no `q` and never written.
    #[route(read_only)]
    search: Vec<String>,
    category: Vec<String>,
    tag: Vec<String>,
    language: Vec<String>,
    market_activity: Vec<String>,
    price_min: Vec<String>,
    price_max: Vec<String>,
    in_stock: Vec<String>,
    sort: Vec<String>,
    #[route(prefix = "dimension.")]
    dimensions: Vec<(String, String)>,
    #[route(prefix = "field.")]
    fields: Vec<(String, String)>,
    #[route(prefix = "reference.")]
    references: Vec<(String, String)>,
    interpreted: Vec<String>,
    more: Vec<String>,
}

impl TermsRead {
    /// As a form's fields read (`Raw`), so the page's address and the search form's post are
    /// read by one rule.
    fn into_raw(self) -> Raw {
        let mut raw = Raw::new();
        let f = TermsQuery::FIELDS;
        for (key, values) in [
            (f.q.as_str(), self.q),
            (OLDER_Q, self.search),
            (f.category.as_str(), self.category),
            (f.tag.as_str(), self.tag),
            (f.language.as_str(), self.language),
            (f.market_activity.as_str(), self.market_activity),
            (f.price_min.as_str(), self.price_min),
            (f.price_max.as_str(), self.price_max),
            (f.in_stock.as_str(), self.in_stock),
            (f.sort.as_str(), self.sort),
            (f.interpreted.as_str(), self.interpreted),
            (f.more.as_str(), self.more),
        ] {
            for value in values {
                crate::items::put(&mut raw, key.to_owned(), value);
            }
        }
        for (prefix, entries) in [("dimension.", self.dimensions), ("field.", self.fields), ("reference.", self.references)] {
            for (id, value) in entries {
                crate::items::put(&mut raw, format!("{prefix}{id}"), value);
            }
        }
        raw
    }
}

/// Every page that searches reads its terms with the rule, and writes them in the order above.
impl corten::route::FromQuery for Terms {
    type Link<'a> = TermsQuery<'a>;
    type Read = TermsRead;

    fn link(&self) -> TermsQuery<'_> {
        let family = |kind: Kind| -> Vec<(String, String)> {
            self.filters.iter().filter(|f| f.kind == kind).map(|f| (f.id.clone(), f.value.clone())).collect()
        };
        let given = |text: &str| -> bool { !text.is_empty() };
        let (dimensions, fields, references) = (family(Kind::Dimension), family(Kind::Field), family(Kind::Reference));
        TermsQuery {
            q: Some(self.q.as_str()).filter(|t| given(t)),
            category: Some(self.category.as_str()).filter(|t| given(t)),
            tag: Some(self.tag.as_str()).filter(|t| given(t)),
            language: Some(self.language.as_str()).filter(|t| given(t)),
            market_activity: Some(self.activity.as_str()).filter(|t| given(t)),
            price_min: Some(self.price_min.as_str()).filter(|t| given(t)),
            price_max: Some(self.price_max.as_str()).filter(|t| given(t)),
            in_stock: self.in_stock.then_some("true"),
            sort: Some(self.sort.as_str()).filter(|s| *s != RELEVANCE && given(s)),
            dimensions,
            fields,
            references,
            interpreted: self.interpreted.as_deref(),
            more: (self.more > 0).then_some(self.more),
        }
    }

    fn from_query(read: TermsRead) -> Result<Self, corten::form::FormError> {
        Ok(Terms::read(&read.into_raw()))
    }
}

/// Where the search is: `/search`, a category's page, or the home page (marketplace's index
/// route is the search route).
#[derive(Clone, Copy, Debug)]
pub enum Place<'a> {
    Search,
    Category(&'a str),
    Home,
}

/// A discovery destination that keeps Corten's typed route and prefetch policy when a link
/// needs to choose between the all-results search and a category page.
#[derive(corten::Href)]
pub enum SearchDestination<'a> {
    Search(url::Search),
    Category(url::Category<'a>),
}

/// The typed destination for a category chip or shelf link. Keep this separate from
/// [`category_href`] because forms and canonical URLs still need the serialized string.
pub fn category_destination<'a>(slug: &'a str, terms: &Terms) -> SearchDestination<'a> {
    let terms = Terms { category: String::new(), more: 0, ..terms.clone() };
    if slug.is_empty() {
        SearchDestination::Search(url::Search { terms })
    } else {
        SearchDestination::Category(url::Category { slug, terms })
    }
}

impl Place<'_> {
    /// The address of `terms` here.
    pub fn href(&self, terms: &Terms) -> String {
        match self {
            Place::Search => url::Search { terms: terms.clone() }.href(),
            Place::Category(slug) => url::Category { slug, terms: terms.clone() }.href(),
            Place::Home => url::Home { terms: terms.clone() }.href(),
        }
    }
}

/// The results a search page drew, for its live stream (`url::SearchLive`): the search, where it
/// is (its category page's slug, or the home page), and each result's catalog item.
#[derive(Clone, Debug, Default, Route)]
#[route(query)]
pub struct Shown {
    #[route(query)]
    pub terms: Terms,
    pub slug: Option<String>,
    pub home: Option<bool>,
    #[serde(default)]
    pub item: Vec<String>,
}

impl Shown {
    /// What `screen` drew: `items`, its results.
    pub fn of(screen: &SearchScreen, items: &[SearchItem]) -> Shown {
        Shown {
            terms: screen.terms.clone(),
            slug: Some(screen.category.clone()).filter(|s| !s.is_empty()),
            home: (screen.category.is_empty() && screen.home).then_some(true),
            item: items.iter().map(|i| i.card.catalog_item_id.clone()).collect(),
        }
    }

    fn place(&self) -> Place<'_> {
        match (&self.slug, self.home) {
            (Some(slug), _) => Place::Category(slug),
            (None, Some(true)) => Place::Home,
            (None, _) => Place::Search,
        }
    }
}

/// The topic every change to the marketplace's market is published on (`discoveryRealtimeTopics.publicMarket`).
const PUBLIC_MARKET: &str = "public:market";

/// The results' market for `<corten-live>` (marketplace's `useRealtimePatchedSnapshot` with
/// `applyDiscoverySearchPatch`): on each change to `public:market` that names a result the page
/// drew (or asks for a full read, `sync.required`), the search is read again, and each named
/// result's market (`views::ResultMarket`, its price and intents) is drawn again by its item. A
/// result the read no longer has keeps what it shows, as marketplace's patch leaves a row it does
/// not find. Rows a script's Load more added are not followed: the stream's address names the rows
/// the page was drawn with. Each fragment carries the stream's cursor, so a reconnect goes on from
/// there.
pub(crate) async fn live(
    req: Req,
    State(config): State<Shared>,
    headers: HeaderMap,
    client: Option<corten::ClientIp>,
    since: corten::LiveSince,
    Params(route): Params<url::SearchLive>,
) -> LiveResponse {
    let (t, i): (SearchMsg, ItemMsg) = (req.t(), req.t());
    let shown = route.shown;
    let from = shown.place().href(&shown.terms);
    let slug = shown.slug.clone().unwrap_or_default();
    let limit = PAGE_SIZE + shown.terms.more.min(MOST_SHOWN - PAGE_SIZE);
    let query = shown.terms.api_query(&slug, limit);
    let (terms, drawn) = (shown.terms, shown.item);
    let changes = config.platform.caller(&headers, config.proto, None).client(client).changes(&[PUBLIC_MARKET], since.0);
    let fragments = changes
        .take_while(|tick| std::future::ready(!matches!(tick, Tick::Refused(_))))
        .filter_map(move |tick| {
            std::future::ready(match tick {
                Tick::Changed(cursor, changes) => {
                    let named: Vec<String> = if changes.sync {
                        drawn.clone()
                    } else {
                        changes.ids.into_iter().filter(|id| drawn.contains(id)).collect()
                    };
                    (!named.is_empty()).then_some((cursor, named))
                }
                // Not a read of its own, unlike a page of one item or one account (`Caller::redraws`): every visit to
                // Browse would search twice, and a price that changed in that second is right on the item's page.
                Tick::Opened(_) | Tick::Refused(_) => None,
            })
        })
        .then(move |(cursor, named)| {
            let (config, headers, query, terms, from) =
                (config.clone(), headers.clone(), query.clone(), terms.clone(), from.clone());
            async move {
                let caller = config.platform.caller(&headers, config.proto, None);
                let results = match caller.search(&query).await {
                    Ok(results) => results,
                    Err(error) => {
                        tracing::warn!("the search's read for a market change failed: {error}");
                        return None;
                    }
                };
                let changed: Vec<&SearchItem> =
                    results.items.iter().filter(|item| named.contains(&item.card.catalog_item_id)).collect();
                if changed.is_empty() {
                    return None;
                }
                let html = html! {
                    for item in &changed {
                        <views::ResultMarket t={t} i={i} item={item} terms={&terms} from={&from} />
                    }
                }
                .to_html();
                Some(match cursor {
                    Some(cursor) => corten::Fragment::new(html).cursor(cursor),
                    None => corten::Fragment::new(html),
                })
            }
        })
        .filter_map(std::future::ready);
    corten::live(fragments).ends_with_client()
}

/// The most of its words the header search sends (`truncateDiscoverySearchSuggestionQuery`), in
/// characters.
pub const SUGGEST_MOST: usize = 80;

/// The header search's words (`/search/suggest?q=..`).
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct SuggestWords {
    pub q: Option<String>,
}

/// A catalog item the header search lists: its title, the line under it (its subtitle, else its
/// category, then its printing; "Catalog item" for none of them) and its page.
#[derive(Debug, PartialEq, Serialize)]
pub struct Suggested {
    pub title: String,
    pub description: String,
    pub href: String,
}

/// The header search's suggestions: none for no words, and none when Discovery's read failed, as
/// `HeaderSearch` shows none then.
#[derive(Debug, Serialize, ToJson)]
pub struct Suggestions {
    pub items: Vec<Suggested>,
}

/// The header search's suggestions for its words (`suggestItems`, Discovery's
/// `/api/marketplace/items/suggest`), read for no one in particular: the first 80 characters,
/// trimmed. An item without a page's slug is left out, since choosing it would go nowhere.
pub(crate) async fn suggest(
    req: Req,
    State(config): State<Shared>,
    Params(route): Params<url::SearchSuggest>,
) -> JsonResult<Suggestions> {
    let t: SearchMsg = req.t();
    let words: String = route.words.q.unwrap_or_default().chars().take(SUGGEST_MOST).collect();
    let words = words.trim();
    if words.is_empty() {
        return Ok(Json(Suggestions { items: Vec::new() }));
    }
    let found = match config.anonymous().suggest(words).await {
        Ok(found) => found,
        Err(error) => {
            tracing::warn!("the header search's suggestions failed: {error}");
            Vec::new()
        }
    };
    let items = found
        .into_iter()
        .filter_map(|item| {
            let slug = item.slug.filter(|slug| !slug.trim().is_empty())?;
            let subtitle = item.subtitle.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let printing = printing::unsaid(item.card_variant.as_deref(), subtitle);
            let said: Vec<&str> = subtitle.or(item.category.as_deref()).into_iter().chain(printing).collect();
            let description = if said.is_empty() { t.header_catalog_item().to_string() } else { said.join(" \u{b7} ") };
            let href = url::Item { slug: &slug, state: crate::items::Address::default(), after: Default::default() }.href();
            Some(Suggested { title: item.title, description, href })
        })
        .collect();
    Ok(Json(Suggestions { items }))
}

/// Featured categories the home page shows while it has no games (`HOME_FEATURED_CATEGORY_LIMIT`).
const HOME_CATEGORIES: usize = 4;

/// What there is to discover, in place of the results. Each part is empty when there is too little of
/// it, and is then left out.
#[derive(Default)]
pub struct HomeShelf {
    pub games: Vec<GameTile>,
    /// The first categories by their order, when the games are not known.
    pub featured: Vec<NamedCategory>,
    pub for_sale: Vec<SearchItem>,
    /// The newest sets of every game.
    pub releases: Vec<SetSummary>,
    /// Items with an open offer.
    pub wanted: Vec<SearchItem>,
    /// Whose picture the introduction may show: what is for sale, else items of the newest set.
    pub pictured: Vec<SearchItem>,
}

impl HomeShelf {
    async fn read(reads: &PublicReads<'_>, categories: &[NamedCategory]) -> Self {
        let wanted = Terms { activity: Activity::Offers, sort: NEWEST.to_owned(), ..Terms::default() };
        let for_sale = games::for_sale(Vec::new());
        let (sets, for_sale, wanted) = tokio::join!(reads.sets(), reads.shelf("", &for_sale), reads.shelf("", &wanted));
        let sets = sets.unwrap_or_else(|error| {
            tracing::warn!("the sets' read failed: {error}");
            Arc::default()
        });
        let games = games::games(&sets);
        let mut featured = if games.is_empty() { categories.to_vec() } else { Vec::new() };
        featured.sort_by_key(|c| c.category.display_order);
        featured.truncate(HOME_CATEGORIES);
        let releases: Vec<SetSummary> =
            games::released(&sets, &games::today(), games::NEWEST_SETS).into_iter().cloned().collect();
        let pictured = match releases.first().filter(|_| for_sale.is_empty()) {
            Some(set) => {
                let filter = Filter { kind: Kind::Reference, id: set.type_key.clone(), value: set.reference_record_id.clone() };
                reads.shelf("", &Terms { filters: vec![filter], ..Terms::default() }).await
            }
            None => for_sale.clone(),
        };
        HomeShelf { games, featured, for_sale, releases, wanted, pictured }
    }

    fn is_empty(&self) -> bool {
        self.games.is_empty()
            && self.featured.is_empty()
            && self.for_sale.is_empty()
            && self.releases.is_empty()
            && self.wanted.is_empty()
    }
}

/// How long a category's results wait for what stands above them.
const LEAD_WAIT: Duration = Duration::from_secs(2);

/// What a category opens on, above its results, while nothing narrows it: nobody looks for a card
/// by paging through all of them from A to Z.
pub struct CategoryLead {
    /// The game's key and number of whole sets, when its sets are shown.
    pub game: Option<(String, usize)>,
    pub newest: Vec<SetSummary>,
    pub for_sale: Vec<SearchItem>,
}

impl CategoryLead {
    /// Of a category with `results`. Its game's sets lead only where most of the game's items are: a
    /// set's page is no answer to somebody who opened the game's sealed products.
    fn of(sets: &[SetSummary], results: &SearchResults, for_sale: Vec<SearchItem>) -> Option<Self> {
        let game = results.only_reference(games::GAME_FILTER).and_then(|named| {
            let of_it = |set: &&SetSummary| set.game.as_ref().is_some_and(|game| game.id.eq_ignore_ascii_case(&named.id));
            let sets: Vec<SetSummary> = sets.iter().filter(of_it).cloned().collect();
            let game = games::games(&sets).pop()?;
            (named.count * 2 >= game.items).then_some((game, sets))
        });
        let (game, newest) = match game {
            Some((game, sets)) => {
                let newest = games::released(&sets, &games::today(), games::NEWEST_SETS).into_iter().cloned().collect();
                (Some((game.key, game.sets)), newest)
            }
            None => (None, Vec::new()),
        };
        (!newest.is_empty() || !for_sale.is_empty()).then_some(CategoryLead { game, newest, for_sale })
    }
}

/// `/categories/{slug}`, or `/search` for none, with `terms` but its category and page
/// (`buildCategoryPath`).
pub fn category_href(slug: &str, terms: &Terms) -> String {
    let terms = Terms { category: String::new(), more: 0, ..terms.clone() };
    if slug.is_empty() { Place::Search.href(&terms) } else { Place::Category(slug).href(&terms) }
}

/// What the page shows.
pub struct SearchScreen {
    pub terms: Terms,
    /// The category's slug, or a name several share; or none.
    pub category: String,
    pub categories: Vec<NamedCategory>,
    /// `None` when the read failed.
    pub results: Option<SearchResults>,
    /// With nothing asked, when there is something to show.
    pub shelf: Option<HomeShelf>,
    /// What a category that nothing narrows opens on.
    pub lead: Option<CategoryLead>,
    pub home: bool,
    /// Add matching products to Buy Cart's sheet, open (without JavaScript); `None` draws it empty
    /// for a script to fill.
    pub bulk: Option<crate::bulk_cart::Sheet>,
    /// The product a guest picked here before they had an account, its Add to List dialog open.
    pub kept: Option<saving::Kept>,
}

impl SearchScreen {
    pub fn place(&self) -> Place<'_> {
        if !self.category.is_empty() {
            Place::Category(&self.category)
        } else if self.home {
            Place::Home
        } else {
            Place::Search
        }
    }

    /// The category's name (`activeCategoryLabel`), told apart from others with the same one, else
    /// "All Categories".
    pub fn category_label(&self, t: SearchMsg) -> String {
        if let Some(category) = self.categories.iter().find(|c| c.category.slug == self.category) {
            return category.name.label();
        }
        self.sharing().first().map_or_else(|| t.page_all_categories().to_owned(), |c| c.category.name.clone())
    }

    /// The categories to choose between when the address has a name several of them share.
    pub fn sharing(&self) -> Vec<&NamedCategory> {
        if self.categories.iter().any(|c| c.category.slug == self.category) {
            return Vec::new();
        }
        let sharing = category_names::sharing(&self.categories, &self.category);
        if sharing.len() > 1 { sharing } else { Vec::new() }
    }
}

pub(crate) async fn page(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    show(req, session, config, headers, uri, raw, None).await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn category(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    uri: Uri,
    Params(route): Params<url::Category<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let slug = route.slug;
    show(req, session, config, headers, uri, raw, Some(slug)).await
}

#[allow(clippy::too_many_arguments)]
async fn show(
    req: Req,
    session: Option<corten::Caller<Session>>,
    config: Shared,
    headers: HeaderMap,
    uri: Uri,
    raw: Raw,
    slug: Option<String>,
) -> HtmlResult {
    // `page` is gone for good: the same address without it, as sent.
    if raw.contains_key("page") {
        let kept: Vec<&str> =
            uri.query().unwrap_or("").split('&').filter(|p| !p.is_empty() && p.split('=').next() != Some("page")).collect();
        let to = if kept.is_empty() { uri.path().to_owned() } else { format!("{}?{}", uri.path(), kept.join("&")) };
        let to: Uri = to.parse().map_err(corten::Error::new)?;
        return req.moved(&to);
    }
    let terms = Terms::read(&raw);
    let caller = config.platform.caller(&headers, config.proto, None);
    let reads = PublicReads::new(&config, session.as_ref(), &headers);
    // Load more with JavaScript: only the next page, after the rows the page has. The form is on
    // a page whose category is already its slug's path, so nothing is resolved or moved.
    if let Some(script) = req.action()
        && let Some(cursor) = raw.get(CURSOR).and_then(|v| v.all().first()).filter(|c| !c.is_empty())
    {
        let category = slug.unwrap_or_default();
        let place = if !category.is_empty() {
            Place::Category(&category)
        } else if uri.path() == "/" {
            Place::Home
        } else {
            Place::Search
        };
        return more(&req, script, &caller, place, &terms, cursor).await;
    }
    let asked = slug.clone().unwrap_or_else(|| terms.category.clone());
    let (by_slug, all) = tokio::join!(
        async {
            if asked.is_empty() {
                return None;
            }
            reads.category(&asked).await.unwrap_or_else(|error| {
                tracing::warn!("the category's read failed: {error}");
                None
            })
        },
        reads.categories()
    );
    let categories = category_names::named(all.unwrap_or_else(|error| {
        tracing::warn!("the categories' read failed: {error}");
        Vec::new()
    }));
    let resolved = match &by_slug {
        Some(category) => category_names::Asked::One(&category.slug),
        None => category_names::asked(&categories, &asked),
    };
    let moves = |to: &str| match &slug {
        Some(slug) => slug != to,
        None => !terms.category.is_empty(),
    };
    let category = match resolved {
        // A category by its id, key, name or old slug, or asked for as `category=..`, is at its
        // slug's path for good.
        category_names::Asked::One(to) => {
            if moves(to) {
                let to: Uri = category_href(to, &terms).parse().map_err(corten::Error::new)?;
                return req.moved(&to);
            }
            to.to_owned()
        }
        // A name several games' categories share picks none of them: its own address shows what is
        // in all of them and asks which. Not for good, since the list decides what is shared.
        category_names::Asked::Several(name) => {
            if moves(name) {
                let to: Uri = category_href(name, &terms).parse().map_err(corten::Error::new)?;
                return req.redirect(&to);
            }
            name.to_owned()
        }
        category_names::Asked::Unknown => asked.clone(),
    };
    let home = uri.path() == "/";
    // A guest who pressed Add to List here is back with an account: the dialog opens for the product
    // they picked. One that is on a list already, or gone, leaves the search's own address.
    let here = match (&slug, home) {
        (Some(_), _) => Place::Category(&category),
        (None, true) => Place::Home,
        (None, false) => Place::Search,
    };
    let here = here.href(&terms);
    let kept = match saving::returned(session.as_deref(), &caller, &headers, &raw, &here).await {
        None => None,
        Some(saving::Returned::Waiting(kept)) => Some(*kept),
        Some(saving::Returned::Added) => {
            let to: Uri = here.parse().map_err(corten::Error::new)?;
            return req.redirect(&to);
        }
        Some(saving::Returned::Lost) => {
            let p: Pilot = req.t();
            let Some(to) = corten::Local::parse(&here) else {
                return Err(corten::Error::status(StatusCode::INTERNAL_SERVER_ERROR));
            };
            return req.redirect_with_notice(&to, p.item_saved_lost());
        }
    };
    let landing = !terms.focused(&category);
    let limit = PAGE_SIZE + terms.more.min(MOST_SHOWN - PAGE_SIZE);
    let query = terms.api_query(&category, limit);
    // A category opened, and neither searched, narrowed nor loaded further.
    let opened = slug.is_some() && !landing && !terms.asks() && terms.more == 0;
    let (results, shelf, lead) = tokio::join!(
        reads.search(&query),
        async { if landing { Some(HomeShelf::read(&reads, &categories).await) } else { None } },
        async {
            if !opened {
                return None;
            }
            let for_sale = games::for_sale(Vec::new());
            // The results do not wait long for what stands above them.
            let (sets, for_sale) = tokio::join!(
                tokio::time::timeout(LEAD_WAIT, reads.sets()),
                tokio::time::timeout(LEAD_WAIT, reads.shelf(&category, &for_sale)),
            );
            let sets = sets.unwrap_or_else(|_| {
                tracing::warn!("the sets took too long for a category's page");
                Ok(Arc::default())
            });
            let sets = sets.inspect_err(|error| tracing::warn!("the sets' read failed: {error}")).unwrap_or_default();
            let for_sale = for_sale.unwrap_or_default();
            Some((sets, for_sale))
        }
    );
    let shelf = shelf.filter(|shelf| !shelf.is_empty());
    let results = match results {
        Ok(results) => Some(results),
        Err(error) => {
            tracing::warn!("the search's read failed: {error}");
            None
        }
    };
    let lead = lead.zip(results.as_ref()).and_then(|((sets, for_sale), results)| CategoryLead::of(&sets, results, for_sale));
    // Filters the API read from the words: the address with them applied, which is not read again.
    if let Some(interpretation) = results.as_ref().and_then(|r| r.interpretation.as_ref())
        && terms.interpreted.is_none()
    {
        let next = terms.interpreted(interpretation);
        let place = match (&slug, home) {
            (Some(_), _) => Place::Category(&category),
            (None, true) => Place::Home,
            (None, false) => Place::Search,
        };
        let to: Uri = place.href(&next).parse().map_err(corten::Error::new)?;
        return req.redirect(&to);
    }
    let session = session.as_deref();
    let viewer = session.and_then(Session::viewer);
    let failed = results.is_none();
    // A category the path names that does not exist shows no results, as marketplace's does.
    let category = if slug.is_some() { category } else { String::new() };
    let screen = SearchScreen { terms, category, categories, results, shelf, lead, home, bulk: None, kept };
    let status = if failed { StatusCode::BAD_GATEWAY } else { StatusCode::OK };
    render(&req, viewer, &screen, failed, status)
}

/// The results for `asked`'s search, where it is, with Add matching products to Buy Cart's `sheet` open,
/// answered `status` (a 502 when the results' read fails): its answer for a browser without
/// JavaScript. Nothing is moved or read again from the words: the address it came from was already
/// the search's own.
pub(crate) async fn with_sheet(
    req: &Req,
    session: Option<&Session>,
    caller: &impl Search,
    asked: crate::bulk_cart::Asked,
    sheet: crate::bulk_cart::Sheet,
    status: StatusCode,
) -> HtmlResult {
    let crate::bulk_cart::Asked { terms, category, home } = asked;
    let limit = PAGE_SIZE + terms.more.min(MOST_SHOWN - PAGE_SIZE);
    let query = terms.api_query(&category, limit);
    let (results, categories) = tokio::join!(caller.search(&query), caller.categories());
    let results = results.inspect_err(|error| tracing::warn!("the search's read failed: {error}")).ok();
    let categories = category_names::named(categories.unwrap_or_else(|error| {
        tracing::warn!("the categories' read failed: {error}");
        Vec::new()
    }));
    let failed = results.is_none();
    let status = if failed { StatusCode::BAD_GATEWAY } else { status };
    let screen =
        SearchScreen { terms, category, categories, results, shelf: None, lead: None, home, bulk: Some(sheet), kept: None };
    render(req, session.and_then(Session::viewer), &screen, failed, status)
}

/// The address that draws `rows` results here: the whole pages beyond the first that hold them,
/// up to the most one address shows. A Load more patch puts it in the history entry's place, since a
/// `data-patch` GET leaves the address it was sent from.
pub(crate) fn kept_address(place: Place<'_>, terms: &Terms, rows: usize) -> String {
    let beyond = rows.saturating_sub(PAGE_SIZE).div_ceil(PAGE_SIZE) * PAGE_SIZE;
    place.href(&Terms { more: beyond.min(MOST_SHOWN - PAGE_SIZE), ..terms.clone() })
}

/// The page after `cursor`: its rows added after the ones the page has (`terms.more` of them),
/// and Load more for the page after it. When the API restarts the cursor (the results changed),
/// its first page replaces the rows instead. A failed read leaves the rows and offers Load more
/// again, saying it failed.
async fn more(
    req: &Req,
    script: corten::Action<'_>,
    caller: &impl Search,
    place: Place<'_>,
    terms: &Terms,
    cursor: &str,
) -> HtmlResult {
    let (t, i): (SearchMsg, ItemMsg) = (req.t(), req.t());
    let from = place.href(terms);
    let category = match place {
        Place::Category(slug) => slug,
        _ => "",
    };
    let shown = terms.more;
    match caller.search(&terms.api_query_from(category, PAGE_SIZE, Some(cursor))).await {
        Ok(page) if page.cursor_restarted => {
            let kept = kept_address(place, terms, page.items.len());
            script.patch(html! {
                <views::ResultRows t={t} i={i} items={&page.items} terms={terms} first={0} keys={page.keys()} from={&from} />
                <views::LoadMore
                    t={t}
                    place={place}
                    terms={terms}
                    shown={page.items.len()}
                    cursor={page.next_cursor.as_deref()}
                    failed={false}
                    kept={Some(kept.as_str())}
                />
            })
        }
        Ok(page) => {
            let keys = page.keys();
            let (items, next) = (&page.items, page.next_cursor.as_deref());
            let kept = kept_address(place, terms, shown + items.len());
            script.patch(html! {
                {Append(views::ResultsId, html! { for (n, item) in items.iter().enumerate() { <views::ResultCard t={t} i={i} item={item} terms={terms} index={shown + n} keys={keys} from={&from} /> } })}
                <views::LoadMore
                    t={t}
                    place={place}
                    terms={terms}
                    shown={shown + items.len()}
                    cursor={next}
                    failed={false}
                    kept={Some(kept.as_str())}
                />
            })
        }
        Err(error) => {
            tracing::warn!("the next page's read failed: {error}");
            script.patch(html! {
                <views::LoadMore
                    t={t}
                    place={place}
                    terms={terms}
                    shown={shown}
                    cursor={Some(cursor)}
                    failed={true}
                    kept={None}
                />
            })
        }
    }
}

fn render(
    req: &Req,
    viewer: Option<&crate::auth::Viewer>,
    screen: &SearchScreen,
    failed: bool,
    status: StatusCode,
) -> HtmlResult {
    let t: SearchMsg = req.t();
    let terms = &screen.terms;
    let title = if terms.q.is_empty() {
        t.route_marketplace_search().to_owned()
    } else {
        t.route_search_meta_title(&terms.q).to_string()
    };
    let description = t.route_browse_the_chase_sets_marketplace_with();
    // The canonical address: the category's path or `/search`, with the parameters but Load more.
    let canonical = format!("{}{}", marketplace_origin(), category_href(&screen.category, &Terms { more: 0, ..terms.clone() }));
    let og_title = title.as_str();
    let head = html! {
        <meta name="description" content={description}>
        <link rel="canonical" href={&canonical}>
        <meta property="og:title" content={og_title}>
        <meta property="og:description" content={description}>
        <meta property="og:type" content="website">
    };
    let p: Pilot = req.t();
    req.page_with_status(
        status,
        html! {
            <views::Layout req={req} viewer={viewer} title={&title} head={head}>
                <views::SearchPage req={req} t={t} i={req.t()} p={p} screen={screen} failed={failed} />
            </views::Layout>
        },
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// `n` whole sets of ten items each, of a game whose id is spelled as its record spells it.
    fn sets(n: usize) -> Vec<SetSummary> {
        let set = |at| {
            json!({ "reference_record_id": format!("ref_{at}"), "type_key": "set", "slug": format!("set-{at}"),
                "name": format!("Set {at}"), "code": null, "series": null, "release_date": "2020-01-01",
                "game": { "id": "ref_Game", "key": "game", "name": "Game" }, "item_count": 10, "for_sale_count": 0, "release_id": null })
        };
        (0..n).map(|at| serde_json::from_value(set(at)).unwrap()).collect()
    }

    /// A category's results, of which `named` say they are of the game, as the facets spell its id.
    fn results(total: u64, named: u64) -> SearchResults {
        let values = json!([{ "id": "ref_game", "label": "Game", "count": named }]);
        let facet = json!({ "id": games::GAME_FILTER, "kind": "reference", "label": "Game", "values": values });
        serde_json::from_value(json!({ "total": total, "facets": [facet] })).unwrap()
    }

    #[test]
    fn a_categorys_game_is_found_however_its_id_is_spelled_and_leads_only_with_most_of_its_items() {
        let lead = CategoryLead::of(&sets(4), &results(40, 40), Vec::new()).expect("the game's sets lead");
        assert_eq!(lead.game, Some(("game".to_owned(), 4)));
        assert!(!lead.newest.is_empty());
        // Items that say no game are not the game's.
        assert!(CategoryLead::of(&sets(4), &results(40, 3), Vec::new()).is_none());
    }
}

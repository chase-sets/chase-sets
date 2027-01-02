//! A game's page, to anyone: `/games/{key}`, its sets with the newest first, what is for sale and
//! the ways into all of it. The sets come from Discovery's list of every set, which names each
//! set's game; a game with no set there is a 404, and a failed read a 502. What is for sale and the
//! kinds of products are left out when their reads fail.
use std::{collections::BTreeMap, sync::Arc, time::Duration};

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde_json::json;

use crate::{
    api::SetSummary,
    app::{Shared, marketplace_origin, url},
    auth::Session,
    search::{self, Activity, Filter, Kind, NEWEST, Terms},
    text::{Pilot, SearchMsg, pilot},
    views,
};

/// Items a shelf offers, and the fewest it is shown for.
pub const SHELF: usize = 12;
pub const WORTH_A_SHELF: usize = 3;
/// The newest sets a page leads with.
pub const NEWEST_SETS: usize = 6;
/// How long a page waits for its game's count. Discovery counts on without it, for the next visit: after a quiet
/// time a large game's takes it several seconds.
const COUNT_WAIT: Duration = Duration::from_millis(750);
/// Kinds of products a game's page names.
const KINDS: usize = 4;
/// Sets a list has before it offers to narrow them, or parts them by year.
pub const MANY: usize = 12;

/// What the list of a game's sets is narrowed to: a part of a name, or a code.
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Find {
    pub find: Option<String>,
}

/// A game, as a list of games offers it.
#[derive(Clone, Debug, PartialEq)]
pub struct GameTile {
    pub id: String,
    pub key: String,
    pub name: String,
    pub sets: usize,
    pub items: u64,
}

/// The games that have a set, the one with the most items first.
pub fn games(sets: &[SetSummary]) -> Vec<GameTile> {
    let mut games: BTreeMap<&str, GameTile> = BTreeMap::new();
    for (set, game) in sets.iter().filter(|set| !is_part(set, sets)).filter_map(|set| Some((set, set.game.as_ref()?))) {
        let tile = games.entry(&game.id).or_insert_with(|| GameTile {
            id: game.id.clone(),
            key: game.key.clone(),
            name: game.name.clone(),
            sets: 0,
            items: 0,
        });
        tile.sets += 1;
        tile.items += set.item_count;
    }
    let mut games: Vec<GameTile> = games.into_values().collect();
    games.sort_by(|a, b| b.items.cmp(&a.items).then_with(|| a.name.cmp(&b.name)));
    games
}

/// Whether the set is a part of another one in the list, as a gallery is of its release, whose page shows it.
fn is_part(set: &SetSummary, sets: &[SetSummary]) -> bool {
    set.release_id.as_ref().is_some_and(|release| sets.iter().any(|other| other.reference_record_id == *release))
}

/// The sets released by `today` (`2026-12-31`), the newest first, each a whole release.
pub fn released<'a>(sets: &'a [SetSummary], today: &str, most: usize) -> Vec<&'a SetSummary> {
    let out = |set: &&SetSummary| set.release_date.as_deref().and_then(|date| date.get(..10)).is_some_and(|day| day <= today);
    let mut found: Vec<&SetSummary> = sets.iter().filter(out).filter(|set| !is_part(set, sets)).collect();
    found.sort_by(|a, b| b.release_date.cmp(&a.release_date));
    found.truncate(most);
    found
}

/// Today's day in UTC, as a release date is written.
pub fn today() -> String {
    jiff::Timestamp::now().strftime("%Y-%m-%d").to_string()
}

/// The sets of one series or one year, in the order of the list.
#[derive(Debug, PartialEq)]
pub struct Era<'a> {
    /// `None` for the sets of no series or without a date.
    pub name: Option<&'a str>,
    pub sets: Vec<&'a SetSummary>,
}

/// The sets by their series, the series of the newest set first and the sets of none last. Where most sets
/// have none, the few that do would stand above the newest ones: a long list is parted by year then, and a
/// short one not at all.
fn eras<'a>(sets: &[&'a SetSummary]) -> Vec<Era<'a>> {
    let series = |set: &&'a SetSummary| set.series.as_deref().filter(|name| !name.trim().is_empty());
    let year = |set: &&'a SetSummary| set.release_date.as_deref().and_then(|date| date.get(..4));
    let by_series = sets.iter().filter(|set| series(set).is_some()).count() * 2 >= sets.len();
    let mut eras: Vec<Era<'a>> = Vec::new();
    for set in sets {
        let name = match (by_series, sets.len() > MANY) {
            (true, _) => series(set),
            (false, true) => year(set),
            (false, false) => None,
        };
        match eras.iter_mut().find(|era| era.name == name) {
            Some(era) => era.sets.push(set),
            None => eras.push(Era { name, sets: vec![set] }),
        }
    }
    eras.sort_by_key(|era| era.name.is_none());
    eras
}

/// The sets whose name or code has every one of `words`, whatever their case. Parts of a release are
/// found too: somebody may know a gallery by its own name.
fn found<'a>(sets: &'a [SetSummary], words: &str) -> Vec<&'a SetSummary> {
    let words: Vec<String> = words.to_lowercase().split_whitespace().map(str::to_owned).collect();
    let has = |set: &SetSummary| {
        let said = format!("{} {}", set.name, set.code.as_deref().unwrap_or_default()).to_lowercase();
        words.iter().all(|word| said.contains(word))
    };
    sets.iter().filter(|set| has(set)).collect()
}

/// A kind of product of the game: a category with items of it.
pub struct ProductKind {
    pub slug: String,
    pub name: String,
    pub count: u64,
}

/// What a game's page shows.
pub struct GameScreen {
    pub key: String,
    pub name: String,
    /// The game as a search's filter.
    pub filter: Filter,
    /// Every whole release, whatever the list below is narrowed to.
    pub set_count: usize,
    pub newest: Vec<SetSummary>,
    pub kinds: Vec<ProductKind>,
    /// Everything of the game; `None` when it could not be counted.
    pub item_count: Option<u64>,
    pub for_sale: Vec<crate::api::SearchItem>,
    pub for_sale_count: u64,
    /// The words the sets are narrowed to, and those that have them.
    pub find: String,
    pub sets: Vec<SetSummary>,
}

impl GameScreen {
    /// The sets below the newest, by their series or year.
    pub fn eras(&self) -> Vec<Era<'_>> {
        eras(&self.sets.iter().collect::<Vec<_>>())
    }

    /// A search of the game.
    pub fn terms(&self) -> Terms {
        Terms { filters: vec![self.filter.clone()], ..Terms::default() }
    }
}

/// What is for sale of `filters`, for a shelf.
pub fn for_sale(filters: Vec<Filter>) -> Terms {
    Terms { activity: Activity::Listings, sort: NEWEST.to_owned(), filters, ..Terms::default() }
}

pub(crate) async fn page(
    req: Req,
    session: Option<corten::Caller<Session>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Game<'_>>,
) -> HtmlResult {
    let reads = search::PublicReads::new(&config, session.as_ref(), &headers);
    let all: Arc<Vec<SetSummary>> = match reads.sets().await {
        Ok(sets) => sets,
        Err(error) => return Err(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY)),
    };
    let sets: Vec<SetSummary> =
        all.iter().filter(|set| set.game.as_ref().is_some_and(|game| game.key == route.key)).cloned().collect();
    let Some(game) = sets.first().and_then(|set| set.game.clone()) else {
        return Err(corten::Error::status(StatusCode::NOT_FOUND));
    };
    let filter = Filter { kind: Kind::Reference, id: GAME_FILTER.to_owned(), value: game.id.clone() };
    let whole = Terms { filters: vec![filter.clone()], ..Terms::default() }.api_query("", 1);
    let offered = for_sale(vec![filter.clone()]).api_query("", SHELF);
    let (whole, offered, categories) = tokio::join!(
        tokio::time::timeout(COUNT_WAIT, reads.search(&whole)),
        reads.search(&offered),
        search::category_names(&config)
    );
    let whole = match whole {
        Ok(whole) => whole.inspect_err(|error| tracing::warn!("the game's count failed: {error}")).ok(),
        Err(_) => None,
    };
    let offered = offered.inspect_err(|error| tracing::warn!("the game's listings failed: {error}")).unwrap_or_default();
    let mut kinds: Vec<ProductKind> = whole
        .iter()
        .flat_map(|whole| &whole.category_counts)
        .filter(|of| of.count > 0)
        .filter_map(|of| {
            let category = categories.iter().find(|known| known.category.slug == of.slug)?;
            // The game's own category says nothing its page does not.
            category.name.game()?;
            Some(ProductKind { slug: of.slug.clone(), name: category.name.name.clone(), count: of.count })
        })
        .collect();
    kinds.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));
    kinds.truncate(KINDS);
    let item_count = whole.and_then(|whole| whole.total);
    // The only kind there is, is everything.
    if let [only] = &kinds[..]
        && Some(only.count) == item_count
    {
        kinds.clear();
    }
    let find = route.find.find.unwrap_or_default().trim().to_owned();
    let listed: Vec<SetSummary> = if find.is_empty() {
        sets.iter().filter(|set| !is_part(set, &sets)).cloned().collect()
    } else {
        found(&sets, &find).into_iter().cloned().collect()
    };
    let screen = GameScreen {
        set_count: sets.iter().filter(|set| !is_part(set, &sets)).count(),
        newest: released(&sets, &today(), NEWEST_SETS).into_iter().cloned().collect(),
        kinds,
        item_count,
        for_sale_count: offered.total.unwrap_or(offered.items.len() as u64),
        for_sale: offered.items,
        find,
        sets: listed,
        filter,
        key: game.key,
        name: game.name,
    };
    let (t, p): (SearchMsg, Pilot) = (req.t(), req.t());
    let origin = marketplace_origin();
    let canonical = format!("{origin}{}", url::Game { key: &screen.key, find: Find::default() }.href());
    let title = p.game_title(&screen.name).to_string();
    let description = p.game_description(pilot::GameDescription { game: &screen.name, count: screen.set_count }).to_string();
    let trail = [
        (t.set_marketplace(), format!("{origin}/")),
        (t.set_browse(), format!("{origin}/search")),
        (screen.name.as_str(), canonical.clone()),
    ];
    let trail: Vec<_> = trail
        .iter()
        .enumerate()
        .map(|(i, (name, url))| json!({ "@type": "ListItem", "position": i + 1, "name": name, "item": url }))
        .collect();
    let breadcrumb = json!({ "@context": "https://schema.org", "@type": "BreadcrumbList", "itemListElement": trail });
    let (og_title, og_description) = (title.as_str(), description.as_str());
    let head = html! {
        <meta name="description" content={og_description}>
        <link rel="canonical" href={&canonical}>
        <meta property="og:title" content={og_title}>
        <meta property="og:description" content={og_description}>
        <meta property="og:type" content="website">
        <JsonLd value={&breadcrumb} />
    };
    let viewer = session.as_deref().and_then(Session::viewer);
    req.page(html! {
        <views::Layout req={&req} viewer={viewer} title={&title} head={head}>
            <views::GamePage t={t} p={p} screen={&screen} />
        </views::Layout>
    })
}

/// The reference every item of a game has, which a search narrows by.
pub const GAME_FILTER: &str = "product-line";

#[cfg(test)]
mod tests {
    use super::{Era, eras, found, games, released};
    use crate::api::{SetGame, SetSummary};

    fn set(id: &str, game: &str, series: Option<&str>, date: Option<&str>, release: Option<&str>) -> SetSummary {
        SetSummary {
            reference_record_id: id.to_owned(),
            type_key: "expansion".to_owned(),
            slug: id.to_owned(),
            name: format!("Set {id}"),
            code: Some(format!("C-{id}")),
            game: Some(SetGame { id: game.to_owned(), key: game.to_owned(), name: game.to_uppercase() }),
            series: series.map(str::to_owned),
            release_date: date.map(str::to_owned),
            item_count: 10,
            for_sale_count: 0,
            release_id: release.map(str::to_owned),
        }
    }

    #[test]
    fn a_game_is_counted_by_its_whole_releases() {
        let mut sets = vec![
            set("one", "a", None, None, None),
            set("two", "b", None, None, None),
            set("part", "b", None, None, Some("two")),
            set("three", "b", None, None, Some("not in the list")),
            set("four", "b", None, None, None),
        ];
        sets[4].game = None;
        let games: Vec<(String, usize)> = games(&sets).into_iter().map(|game| (game.name, game.sets)).collect();
        assert_eq!(games, [("B".to_owned(), 2), ("A".to_owned(), 1)]);
    }

    #[test]
    fn the_newest_sets_are_out_and_whole() {
        let sets = [
            set("old", "a", None, Some("1999-01-09"), None),
            set("soon", "a", None, Some("2027-03-01"), None),
            set("undated", "a", None, None, None),
            set("new", "a", None, Some("2027-01-02T00:00:00.000Z"), None),
            set("part", "a", None, Some("2027-01-02"), Some("new")),
        ];
        let ids = |most| released(&sets, "2027-01-02", most).iter().map(|set| set.slug.as_str()).collect::<Vec<_>>();
        assert_eq!(ids(6), ["new", "old"]);
        assert_eq!(ids(1), ["new"]);
    }

    #[test]
    fn sets_stand_by_their_series_and_those_of_none_last() {
        let sets = [
            set("loose", "a", None, None, None),
            set("new", "a", Some("Second"), None, None),
            set("old", "a", Some("First"), None, None),
            set("other", "a", Some("Second"), None, None),
            set("blank", "a", Some(" "), None, None),
        ];
        let all: Vec<&SetSummary> = sets.iter().collect();
        let named = |eras: Vec<Era<'_>>| {
            let slugs = |era: &Era<'_>| era.sets.iter().map(|set| set.slug.clone()).collect::<Vec<_>>().join(",");
            eras.iter().map(|era| format!("{}: {}", era.name.unwrap_or("-"), slugs(era))).collect::<Vec<_>>()
        };
        assert_eq!(named(eras(&all)), ["Second: new,other", "First: old", "-: loose,blank"]);
    }

    #[test]
    fn sets_stand_by_year_where_few_have_a_series() {
        let dated = |n: usize, date: &str| set(&format!("s{n}"), "a", None, Some(date), None);
        let mut sets: Vec<SetSummary> = (1..=7).map(|n| dated(n, "2026-03-01")).collect();
        sets.extend((8..=12).map(|n| dated(n, "2025-03-01T00:00:00.000Z")));
        sets.push(set("undated", "a", None, None, None));
        sets.push(set("neo", "a", Some("Neo"), Some("2000-12-16"), None));
        let named = |sets: &[SetSummary]| {
            eras(&sets.iter().collect::<Vec<_>>())
                .iter()
                .map(|era| (era.name.map(str::to_owned), era.sets.len()))
                .collect::<Vec<_>>()
        };
        let year = |year: &str, sets| (Some(year.to_owned()), sets);
        assert_eq!(named(&sets), [year("2026", 7), year("2025", 5), year("2000", 1), (None, 1)]);
        // A short list says each year on its tiles and needs no parts.
        assert_eq!(named(&sets[4..]), [(None, 10)]);
    }

    #[test]
    fn a_set_is_found_by_its_name_or_code_and_so_is_a_part() {
        let sets = [set("one", "a", None, None, None), set("two", "a", None, None, Some("one"))];
        let ids = |words| found(&sets, words).iter().map(|set| set.slug.as_str()).collect::<Vec<_>>();
        assert_eq!(ids("set TWO"), ["two"]);
        assert_eq!(ids("c-one"), ["one"]);
        assert_eq!(ids("set"), ["one", "two"]);
        assert!(ids("three").is_empty());
    }
}

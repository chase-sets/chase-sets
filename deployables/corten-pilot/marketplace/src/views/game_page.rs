//! A game's page: a search of it, its kinds of products, its newest sets, what is for sale, and all
//! of its sets by series with a field that narrows them by name or code. A part with nothing to show
//! is left out.
use corten::prelude::*;
use platform::{
    buttons::outline,
    heading::{PageTitle, PartTitle, SubTitle},
    search::{SearchBox, SearchGlyph},
    ui::{
        chip::{Chip, Chips},
        input::Input,
    },
};

use super::{
    search_page::{GameSearch, ItemCards, ShelfHeading},
    set_tiles::SetTiles,
};
use crate::{
    app::url,
    games::{Find, GameScreen, WORTH_A_SHELF, for_sale},
    items::Market,
    search::{NEWEST, Terms},
    text::{Pilot, SearchMsg, pilot},
};

/// All sets, where the field that narrows them brings the browser back to.
#[derive(Id)]
struct AllSetsId;

#[derive(Id)]
struct FindSetId;

/// Sets a page has before it offers to narrow them.
const MANY: usize = 12;

/// The page.
#[component(css)]
pub fn GamePage<'a>(t: SearchMsg, p: Pilot, screen: &'a GameScreen) -> impl Render {
    let everything = url::Search { terms: Terms { sort: NEWEST.to_owned(), ..screen.terms() } };
    let offered = url::Search { terms: for_sale(vec![screen.filter.clone()]) };
    let here = url::Game { key: &screen.key, find: Find::default() };
    let eras = screen.eras();
    let named = eras.len() > 1;
    let narrowed = !screen.find.is_empty();
    // All of a few sets are the newest too: they are shown once, in the list.
    let newest = screen.set_count > screen.newest.len() && !screen.newest.is_empty();
    html! {
        <div class={Page} data-catalog-search>
            <GameSearch label={&p.game_search(&screen.name).to_string()} game={&screen.filter} />
            <header class={Head}>
                <h1 class={PageTitle {}}>{&screen.name}</h1>
                <nav aria-label={p.game_kinds()}>
                    <ul class={Chips {}}>
                        for kind in &screen.kinds {
                            <li>
                                <a class={Chip {}} href={url::Category { slug: &kind.slug, terms: screen.terms() }}>
                                    {p.game_kind_count(pilot::GameKindCount { kind: &kind.name, count: kind.count }).to_string()}
                                </a>
                            </li>
                        }
                        <li>
                            <a class={Chip {}} href={&everything}>
                                if let Some(count) = screen.item_count {
                                    {p.game_everything_count(count).to_string()}
                                } else {
                                    {p.game_everything()}
                                }
                            </a>
                        </li>
                    </ul>
                </nav>
            </header>
            if newest {
                <section class={Part} aria-labelledby="game-newest">
                    <h2 id="game-newest" class={PartTitle {}}>{p.game_newest()}</h2>
                    <SetTiles p={p} sets={screen.newest.iter().collect()} game={false} />
                </section>
            }
            if screen.for_sale.len() >= WORTH_A_SHELF {
                <section class={Part} aria-labelledby="game-for-sale">
                    <ShelfHeading
                        id="game-for-sale"
                        title={p.game_for_sale()}
                        href={&offered.href()}
                        action={&p.game_see_for_sale(screen.for_sale_count).to_string()}
                    />
                    <ItemCards t={t} items={&screen.for_sale} shelf={true} from={Some(t.home_from())} market={Market::Buy} />
                </section>
            }
            <section class={Part} id={AllSetsId} aria-labelledby="game-sets">
                <h2 id="game-sets" class={PartTitle {}}>
                    if narrowed {
                        {p.game_matching_sets()}
                    } else {
                        {p.game_all_sets(screen.set_count as u64).to_string()}
                    }
                </h2>
                if screen.set_count > MANY || narrowed {
                    <form class={Narrow} method="get" action={here.at(AllSetsId)} role="search" aria-label={p.game_find()}>
                        <label for={FindSetId}>{p.game_find()}</label>
                        <div class={NarrowField}>
                            <span class={SearchBox {}}>
                                <SearchGlyph />
                                <input
                                    id={FindSetId}
                                    class={Input {}}
                                    type="search"
                                    name={Find::FIELDS.find}
                                    value={&screen.find}
                                    placeholder={p.game_find_hint()}
                                    enterkeyhint="search"
                                    autocomplete="off"
                                >
                            </span>
                            <button type="submit" class={outline()}>{p.game_find_action()}</button>
                        </div>
                    </form>
                }
                if narrowed {
                    <p class={Found} role="status">
                        if screen.sets.is_empty() {
                            {p.game_none_found(&screen.find).to_string()}
                        } else {
                            {p.game_found(pilot::GameFound { words: &screen.find, count: screen.sets.len() as u64 }).to_string()}
                        }
                        " "
                        <a href={&here}>{p.game_show_all()}</a>
                    </p>
                }
                for era in &eras {
                    <div class={Part}>
                        if named {
                            <h3 class={SubTitle {}}>{era.name.unwrap_or(p.game_other_sets())}</h3>
                        }
                        <SetTiles p={p} sets={era.sets.clone()} game={false} />
                    </div>
                }
            </section>
        </div>
    }
}

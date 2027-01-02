//! Sets and games as links in a grid: a set's tile says its name, when it came out, how many items
//! it has and how many of those are for sale; a game's its name and its number of sets.
use corten::prelude::*;
use platform::glyphs;
use platform::heading::SubTitle;
use platform::ui::icon::Icon;

use crate::{
    api::SetSummary,
    app::url,
    games::{Find, GameTile},
    text::{Pilot, pilot},
};

/// Sets, each a link to its page. `game` says each one's game, where several games' sets stand together.
#[component(css)]
pub fn SetTiles<'a>(p: Pilot, sets: Vec<&'a SetSummary>, game: bool) -> impl Render {
    html! {
        <ul class={Tiles}>
            for set in sets {
                <li>
                    <a class={Tile} href={url::Set { slug: &set.slug }}>
                        if let Some(game) = set.game.as_ref().filter(|_| game) {
                            <span class={Note}>{&game.name}</span>
                        }
                        <span class={(SubTitle {}, Name)}>{&set.name}</span>
                        <span class={Note}>{&facts(p, set)}</span>
                        if set.for_sale_count > 0 {
                            <span class={ForSale}>{p.game_for_sale_count(set.for_sale_count)}</span>
                        }
                    </a>
                </li>
            }
        </ul>
    }
}

/// The year it came out and how many items it has.
fn facts(p: Pilot, set: &SetSummary) -> String {
    let count = p.game_item_count(set.item_count).to_string();
    match set.release_date.as_deref().and_then(|date| date.get(..4)) {
        Some(year) => p.game_set_facts(pilot::GameSetFacts { year, count: &count }).to_string(),
        None => count,
    }
}

/// Games, each a link to its page.
#[component(css = SetTiles)]
pub fn GameTiles<'a>(p: Pilot, games: &'a [GameTile]) -> impl Render {
    html! {
        <ul class={(Tiles, Games)}>
            for game in games {
                <li>
                    <a class={(Tile, GameLink)} href={url::Game { key: &game.key, find: Find::default() }}>
                        <span class={(SubTitle {}, Name)}>{&game.name}</span>
                        <span class={Note}>{p.game_set_count(game.sets as u64)}</span>
                        <Icon glyph={glyphs::CHEVRON_RIGHT} />
                    </a>
                </li>
            }
        </ul>
    }
}

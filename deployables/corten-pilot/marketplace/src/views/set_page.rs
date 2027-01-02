//! A set's page: the game, the set's name and what is known of it (its card count, cataloged items,
//! code and release date), its sections when galleries or the like were printed with it and its
//! editions when it was printed in several, each a page of its own, and its cataloged items as tiles, with a link to all of them in search
//! when the API sent only the first; or, with none yet, an empty state that offers the marketplace.
use corten::prelude::*;
use platform::{
    buttons::{outline, primary},
    heading::PageTitle,
    ui::{
        badge::{Badge, BadgeEmphasis, BadgeTone},
        empty_state::EmptyState,
        segmented::{SegmentedLinks, SegmentedWidth},
    },
};

use super::search_page::ItemCards;
use crate::{
    api::SetPage as Set,
    app::url,
    items::Market,
    search::{Filter, Kind, Terms},
    text::{Pilot, SearchMsg, pilot},
};

/// The page.
#[component(css)]
pub fn SetPage<'a>(t: SearchMsg, p: Pilot, set: &'a Set) -> impl Render {
    let facts = facts(t, p, set);
    let more = set.item_count > set.items.len() as u64;
    let own = set.edition.as_ref().map(|edition| edition.key.as_str());
    let current = move |edition: Option<&str>| (edition == own).then_some("page");
    // On an edition's page these links lead to the whole of a set, so none of them is this page.
    let here = move |slug: &str| (own.is_none() && slug == set.slug).then_some("page");
    let is_special = own == Some(SPECIAL_PRINTS);
    // Without ordinary editions, show the extra prints alongside the set's other sections.
    let (special, editions): (Vec<_>, Vec<_>) =
        set.editions.iter().partition(|of| matches!(of.key.as_str(), SPECIAL_PRINTS | ERROR_CARDS));
    let (special, editions) = if editions.is_empty() { (special, editions) } else { (Vec::new(), set.editions.iter().collect()) };
    let release = set.release.as_ref().map_or(set.slug.as_str(), |release| release.slug.as_str());
    let browse = url::Search { terms: Terms::default() }.href();
    html! {
        <div class={Page}>
            <header class={Head}>
                if let Some(game) = set.game.as_deref().filter(|g| !g.trim().is_empty()) {
                    <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{game}</span>
                }
                <h1 class={PageTitle {}}>{&name(p, set)}</h1>
                <p class={Facts}>{&facts}</p>
                if is_special {
                    <p class={Facts}>{p.set_special_prints_hint()}</p>
                }
            </header>
            if !set.sections.is_empty() || !special.is_empty() {
                <nav class={(SegmentedLinks { width: SegmentedWidth::Fit }, Editions)} aria-label={p.set_sections()}>
                    <a href={url::Set { slug: release }} aria-current={here(release)}>
                        {p.set_whole_set()}
                    </a>
                    for section in &set.sections {
                        <a href={url::Set { slug: &section.slug }} aria-current={here(&section.slug)}>
                            {p.set_edition_count(pilot::SetEditionCount { edition: &section.name, count: section.item_count }).to_string()}
                        </a>
                    }
                    for part in &special {
                        <a href={url::SetEdition { slug: &set.slug, edition: &part.key }} aria-current={current(Some(&part.key))}>
                            {p.set_edition_count(pilot::SetEditionCount { edition: &part.name, count: part.item_count }).to_string()}
                        </a>
                    }
                </nav>
            }
            if !editions.is_empty() {
                <nav class={(SegmentedLinks { width: SegmentedWidth::Fit }, Editions)} aria-label={p.set_editions()}>
                    <a href={url::Set { slug: &set.slug }} aria-current={current(None)}>{p.set_all_editions()}</a>
                    for edition in &editions {
                        <a
                            href={url::SetEdition { slug: &set.slug, edition: &edition.key }}
                            aria-current={current(Some(&edition.key))}
                        >
                            {p.set_edition_count(pilot::SetEditionCount { edition: &edition.name, count: edition.item_count }).to_string()}
                        </a>
                    }
                </nav>
            }
            if set.items.is_empty() {
                <EmptyState title={t.set_no_cards_yet()}>
                    <p>{t.set_this_set_does_not_have_any_cataloged_cards_yet()}</p>
                    <p><a class={primary()} href={&browse}>{t.set_browse_marketplace()}</a></p>
                </EmptyState>
            } else {
                <ItemCards t={t} items={&set.items} shelf={false} from={None} market={Market::Buy} />
                if more {
                    <p class={More}>
                        <a class={outline()} href={&browse_all(set)}>{t.set_browse_all_cards_in_this_set(set.item_count)}</a>
                    </p>
                }
            }
        </div>
    }
}

/// The set's name, with its edition's after it on the page of one.
pub fn name(p: Pilot, set: &Set) -> String {
    match &set.edition {
        Some(edition) => p.set_edition_name(pilot::SetEditionName { set: &set.name, edition: &edition.name }).to_string(),
        None => set.name.clone(),
    }
}

/// The key of the prints that did not come in a booster pack, which Discovery counts beside the editions.
const SPECIAL_PRINTS: &str = "special-prints";
const ERROR_CARDS: &str = "error-cards";

/// The whole set's checklist excludes special prints and errors. A filtered page counts its own items.
fn facts(t: SearchMsg, p: Pilot, set: &Set) -> String {
    let extra = |key: &str| set.editions.iter().find(|of| of.key == key && set.edition.is_none()).map_or(0, |of| of.item_count);
    let special = extra(SPECIAL_PRINTS).min(set.item_count);
    let checklist = (set.item_count - special).saturating_sub(extra(ERROR_CARDS));
    let mut facts = Vec::new();
    if let Some(count) = set.reference_card_count {
        facts.push(t.set_reference_cards_count(count).to_string());
    }
    facts.push(t.set_cataloged_items_count(checklist).to_string());
    if special > 0 {
        facts.push(p.set_special_prints_count(special).to_string());
    }
    if let Some(code) = set.code.as_deref().filter(|c| !c.is_empty()) {
        facts.push(t.set_set_code(code).to_string());
    }
    if let Some(date) = set.release_date.as_deref().and_then(long_date) {
        facts.push(t.set_released_on(&date).to_string());
    }
    facts.join(" \u{b7} ")
}

/// Search for every item in the set (`browseAllHref`): `/search?reference.<type>=<set>`, and the
/// printings of its edition on the page of one.
fn browse_all(set: &Set) -> String {
    let mut filters = vec![Filter { kind: Kind::Reference, id: set.type_key.clone(), value: set.reference_record_id.clone() }];
    if let Some(edition) = &set.edition {
        filters.extend(edition.field_values.iter().map(|value| Filter {
            kind: Kind::Field,
            id: edition.field_id.clone(),
            value: value.clone(),
        }));
    }
    url::Search { terms: Terms { filters, ..Terms::default() } }.href()
}

/// A date as Chase Sets writes it in English for public pages (`formatDate`'s `long` preset, in
/// UTC): `January 9, 1999`. The API sends a day (`1999-01-09`) or a timestamp that starts with one.
pub fn long_date(value: &str) -> Option<String> {
    let (year, name, date) = date_parts(value)?;
    (1..=31).contains(&date).then(|| format!("{name} {date}, {year}"))
}

/// The same date without its year, for a day close enough not to need one: `November 4`.
pub fn month_day(value: &str) -> Option<String> {
    let (_, name, date) = date_parts(value)?;
    (1..=31).contains(&date).then(|| format!("{name} {date}"))
}

/// A date's year, month name and day, from the first ten characters (`2026-10-24`).
fn date_parts(value: &str) -> Option<(u32, &'static str, u32)> {
    const MONTHS: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];
    let day = value.get(..10)?;
    let mut parts = day.split('-');
    let (year, month, date) = (parts.next()?, parts.next()?, parts.next()?);
    let year: u32 = year.parse().ok()?;
    let month: usize = month.parse().ok()?;
    let date: u32 = date.parse().ok()?;
    let name = MONTHS.get(month.checked_sub(1)?)?;
    Some((year, name, date))
}

#[cfg(test)]
mod tests {
    use super::{long_date, month_day};

    #[test]
    fn a_release_date_is_written_long() {
        assert_eq!(long_date("1999-01-09").as_deref(), Some("January 9, 1999"));
        assert_eq!(long_date("2024-11-08T00:00:00.000Z").as_deref(), Some("November 8, 2024"));
        assert_eq!(long_date("1999-13-01"), None);
        assert_eq!(long_date("soon"), None);
        assert_eq!(month_day("2026-11-04").as_deref(), Some("November 4"));
        assert_eq!(month_day("2026-11-40"), None);
    }
}

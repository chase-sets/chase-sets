//! The English name of a promoted Japanese Pokemon card, once the facts of its record settle it, and
//! the title that shows it with the Japanese name beside it. `publishEnglishName`,
//! `pokemon-english-name-publication.ts` and `pokemon-card-english-name.ts`.
use super::{
    super::{
        Entry, Refusal,
        aliases::{self, Alias, ITEM, SPECIES_NAME, Settled},
        approval::Candidate,
        author::Author,
        facts,
        item::{self, DISPLAY_RESOLVED, Item, Written},
        list,
        plan::{self, Mode},
        profile::{same, small},
        session::Write,
        source::Revision,
        text,
    },
    Applied, Failed, Fault, Rest, Step, Store, Told, Unit,
    backfill::current_authors,
    members, own, spared, stored,
};
use chase_sets_catalog_admin_item_runner::{history::Item as Named, identity};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};
use unicode_normalization::UnicodeNormalization;

/// `MAX_ATTEMPTS`
const TRIES: usize = 3;
/// `POKEMON_CARD_ENGLISH_NAME_RULE`
const RULE: &str = "species-card-name-v1";
/// `nameSuffixes`: what the name of a card adds to that of its species.
const SUFFIXES: [&str; 8] = ["ex", "EX", "GX", "V", "VMAX", "VSTAR", "V-UNION", "BREAK"];

/// Each species by its number: its Japanese name as `comparable` has it, and its English one.
static SPECIES: LazyLock<HashMap<u64, (String, String)>> = LazyLock::new(|| {
    let told: Value = serde_json::from_str(include_str!("../../../species.json"))
        .expect("the list of species is JSON");
    let species = list(&told, "species").iter();
    let species = species.filter_map(|of| {
        let japanese = comparable(of.get(1)?.as_str()?);
        // English cards are written with a straight apostrophe.
        let english = of.get(2)?.as_str()?.replace('\u{2019}', "'");
        Some((of.get(0)?.as_u64()?, (japanese, english)))
    });
    species.collect()
});

fn comparable(name: &str) -> String {
    let name: String = name.nfkc().collect();
    js::trim(&name).to_owned()
}

/// `PokemonCardEnglishName`
#[derive(Debug, Clone, PartialEq)]
struct English {
    text: String,
    number: u64,
    suffix: Option<String>,
}

/// `pokemonCardEnglishName` of what a provider says of a card.
fn english(card: &Value) -> Option<English> {
    if small(js::trim(text(card, "category")?)) != "pokemon" {
        return None;
    }
    let printed = comparable(text(card, "name")?);
    let [number] = card.get("dexId")?.as_array()?.as_slice() else {
        return None;
    };
    // A number may be written with a fraction of zero.
    let number = number
        .as_f64()
        .filter(|of| of.fract() == 0.0 && *of >= 0.0)? as u64;
    let (japanese, english) = SPECIES.get(&number)?;
    let suffix = js::trim(printed.strip_prefix(japanese.as_str())?);
    let (text, suffix) = match suffix {
        "" => (english.clone(), None),
        of if SUFFIXES.contains(&of) => (format!("{english} {of}"), Some(of.to_owned())),
        _ => return None,
    };
    Some(English {
        text,
        number,
        suffix,
    })
}

/// `statesPokemonSpecies`
fn states_species(of: &Revision) -> bool {
    let language = text(of.facts(), "languageCode").unwrap_or_default();
    same(&of.provider, "tcgdex") && of.kind() == "pokemon-card" && same(language, "ja")
}

/// Whether its record may settle a name. A linked Item keeps the words it is shown by.
fn may_be_named(candidate: &Candidate) -> bool {
    let (Some(plan), Some(snapshot)) = (&candidate.plan, &candidate.snapshot) else {
        return false;
    };
    let is = |of: &Value, member, wanted| text(of, member).is_some_and(|of| same(of, wanted));
    let mut members = list(snapshot, "membership").iter();
    plan["mode"] != Mode::Link.name()
        && is(&snapshot["identity"], "languageCode", "ja")
        && members.any(|of| is(of, "providerKey", "tcgdex"))
}

pub(super) fn follow(applied: Applied) -> Step {
    if !may_be_named(&applied.candidate) {
        return Step::End(applied.told);
    }
    Step::Next(Box::new(Rest::English(applied)))
}

pub(super) async fn finish<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    applied: Applied,
) -> Result<Told, Failed<S>> {
    let is_named = published(store, unit, &applied.candidate).await?;
    Ok(applied.after(is_named).told)
}

/// The current records of the candidate that can state a species, with what the provider sent.
/// The application is complete, so one that cannot be read settles no name and fails nothing.
async fn cards<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    snapshot: &Value,
) -> Result<Vec<Author>, Failed<S>> {
    let members = spared(members(store, snapshot, states_species).await)?;
    let describing = members.iter().filter(|member| {
        states_species(&member.current)
            && facts::same_product(member.approved.facts(), member.current.facts())
    });
    let describing: Vec<_> = describing.map(|member| &member.current).collect();
    current_authors(store, unit, &describing).await
}

/// `publishPokemonEnglishName`: whether the Item is shown by other words now. The names it has and
/// the title that shows them are written together.
async fn published<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    candidate: &Candidate,
) -> Result<bool, Failed<S>> {
    let (Some(plan), Some(snapshot)) = (&candidate.plan, &candidate.snapshot) else {
        return Ok(false);
    };
    let cards = cards(store, unit, snapshot).await?;
    if cards.is_empty() {
        return Ok(false);
    }
    let id = text(plan, "catalogItemId").unwrap_or_default();
    let stream = format!("{}{id}", item::STREAM);
    for _ in 0..TRIES {
        let history = store.stream(&stream).await?;
        let target = Item::read(&history)?;
        if target.id().is_none() || !target.is_open() {
            return Ok(false);
        }
        let named = plan::named(Mode::Link, id, &[], &target)?;
        let mut stated = cards
            .iter()
            .filter_map(|of| text(of.revision.facts(), "name"));
        // An Item somebody retitled keeps their words.
        if !stated.any(|name| js::trim(name) == named.title) {
            return Ok(false);
        }
        let Settled {
            shown,
            proposed,
            mut writes,
        } = aliases::settle(store, id, settled(id, &cards)?).await?;
        let shown = title(store, &history, &named, shown.as_ref()).await?;
        let now = store.now()?;
        let events: Vec<Written> = shown.iter().map(|of| target.shown(of, &now)).collect();
        if events.is_empty() && writes.is_empty() {
            return Ok(false);
        }
        writes.push(Write {
            stream: stream.clone(),
            expected: history.len(),
            events,
        });
        if stored(store, &writes).await? {
            if let Some(alias) = proposed {
                aliases::reconcile(store, alias, &now).await?;
            }
            return Ok(shown.is_some());
        }
    }
    Err(Fault::moved())
}

/// What the Item is shown by behind this alias, unless that is what it is shown by already. One that
/// is shown by the words of its template keeps them, and stays as it is while they are not whole.
async fn title<S: Store>(
    store: &mut S,
    history: &[Entry],
    named: &Named,
    alias: Option<&identity::Alias>,
) -> Result<Option<identity::Identity>, Failed<S>> {
    let mut last = history.iter().rev();
    let last = last.find(|entry| entry.kind == DISPLAY_RESOLVED);
    let last = last.map(|entry| &entry.payload);
    let template = last.and_then(|last| text(last, "displayTemplateKey"));
    let shown = if template.is_some_and(|key| !key.is_empty()) {
        let shown = store.behind(named, alias).await?;
        if shown.status != "resolved" {
            return Ok(None);
        }
        shown
    } else {
        own(named, alias)?
    };
    let is_same = match last {
        Some(last) => {
            last.get("title") == Some(&json!(shown.title))
                && last.get("subtitle") == Some(&json!(shown.subtitle))
        }
        None => {
            let before = own(named, None)?;
            before.title == shown.title && before.subtitle == shown.subtitle
        }
    };
    Ok((!is_same).then_some(shown))
}

/// `settledCandidate`: the name each of these settles, as a fact the first one stands for.
fn settled(item: &str, cards: &[Author]) -> Result<Option<Alias>, Refusal> {
    let names: Vec<_> = cards
        .iter()
        .map(|of| english(&of.revision.payload))
        .collect();
    let (Some(card), Some(Some(name))) = (cards.first(), names.first()) else {
        return Ok(None);
    };
    let mut others = names.iter();
    if !others.all(|other| other.as_ref().is_some_and(|other| other.text == name.text)) {
        return Ok(None);
    }
    let of = &card.revision;
    let review = "auto-accepted";
    let alias = Alias {
        kind: ITEM.into(),
        id: Some(item.into()),
        key: "card-name".into(),
        text: name.text.clone(),
        language: "en".into(),
        source_language: Some(of.language.clone()),
        of: aliases::EQUIVALENT.into(),
        confidence: "high".into(),
        review: review.into(),
        provider: of.provider.clone(),
        observation: Some(of.id.clone()),
        category: SPECIES_NAME.into(),
        profile: of.profile.clone(),
        version: of.profile_version.clone(),
        fingerprint: of.mapping_fingerprint.clone(),
        evidence: json!({
            "evidenceKind": "dex-id-and-card-name",
            "rule": RULE,
            "dexId": [name.number],
            "suffix": name.suffix,
            "sourceCategory": SPECIES_NAME,
            "policyVersion": aliases::POLICY,
            "governedReviewState": review,
            "governedOfficial": true,
        }),
        ..Alias::default()
    };
    alias.built().map(Some)
}

#[cfg(test)]
mod tests;

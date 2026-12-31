//! What the title of a listing made elsewhere says of its card: the shorter searches the catalog may
//! know it by, which of their results it can be, and a slab's grading company and grade. A title is the
//! seller's own words, so what it gives is a start for the seller to check, never a decision.
use crate::{
    api::{CatalogItem, Suggestion},
    items::{self, Picks},
};

/// The most searches a title is worth when the title itself finds nothing.
const MOST: usize = 6;
/// The companies whose slabs sellers list, so a grade is not read as a card's number.
const GRADERS: [&str; 12] = ["PSA", "BGS", "CGC", "SGC", "TAG", "ACE", "AGS", "BCCG", "BVG", "CSG", "FCG", "RCG"];
/// Words of three letters or more that say a card's game, language, rarity, condition or kind, which
/// find too many cards to be worth a search.
const ASIDES: &str = "1st alt alternate art ball base black card cards ccg chinese chr csr deck double edition eng english \
    foil full gem graded holo holofoil illustration japanese jpn korean mega mint near pokemon pristine \
    promo rare reverse rrr sar sealed secret set shadowless simplified sir slab special ssr star tcg the \
    ultra unlimited vmax vstar wotc";

/// A title's words, without the marks around them.
fn words(title: &str) -> Vec<&str> {
    title
        .split(|c: char| c.is_whitespace() || "–—|·•,()[]{}\"“”:;".contains(c))
        .map(|word| word.trim_matches(|c: char| !c.is_alphanumeric() && c != '#'))
        .filter(|word| !word.is_empty())
        .collect()
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

fn year(text: &str) -> bool {
    text.len() == 4 && digits(text) && (text.starts_with("19") || text.starts_with("20"))
}

fn grader(word: &str) -> bool {
    GRADERS.iter().any(|name| name.eq_ignore_ascii_case(word))
}

/// Whether a word is a grade as a slab states it: 1 to 10, by halves.
fn is_grade(word: &str) -> bool {
    let (whole, half) = word.split_once('.').unwrap_or((word, "5"));
    whole.parse::<u8>().is_ok_and(|n| (1..=10).contains(&n)) && half == "5" && !whole.starts_with('0')
}

/// How surely a word is the card's number, surest first, and the number without its set's count.
fn number(word: &str) -> Option<(u8, &str)> {
    let marked = word.starts_with('#');
    let word = word.trim_start_matches('#');
    let has_digit = |text: &str| text.bytes().any(|b| b.is_ascii_digit());
    if let Some((left, right)) = word.split_once('/') {
        return (has_digit(left) && !right.is_empty() && !year(left)).then_some((0, left));
    }
    if marked {
        return has_digit(word).then_some((1, word));
    }
    // SWSH284, TG02, OP06-042: letters, then a number to the end.
    let letters = word.bytes().take_while(u8::is_ascii_alphabetic).count();
    let end = word.bytes().rev().take_while(u8::is_ascii_digit).count();
    if letters >= 2 && end >= 2 && word.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Some((2, word));
    }
    (digits(word) && (2..=3).contains(&word.len())).then_some((if word.starts_with('0') { 3 } else { 4 }, word))
}

/// The number as catalogs print it: 060 is also 60, and SVP087 is also 87.
fn printed(number: &str) -> Vec<String> {
    let unpadded = |text: &str| text.trim_start_matches('0').to_owned();
    let mut forms = Vec::new();
    if digits(number) {
        forms.push(unpadded(number));
        forms.push(number.to_owned());
    } else {
        forms.push(number.to_owned());
        let end = number.trim_start_matches(|c: char| c.is_ascii_alphabetic());
        if digits(end) {
            forms.push(unpadded(end));
        }
    }
    forms.retain(|form| !form.is_empty());
    forms.dedup();
    forms
}

/// A name's words as they are compared: Yveltal-GX is Yveltal GX, and Poké is Poke.
fn plain(text: &str) -> Vec<String> {
    let text = text.to_lowercase().replace('é', "e");
    text.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()).map(str::to_owned).collect()
}

/// The card a title names, as far as a search can use it.
pub struct Card {
    /// Every word of the title.
    said: Vec<String>,
    /// The words that may be the card's name, the likeliest first.
    names: Vec<String>,
    /// Its number, as catalogs may print it.
    numbers: Vec<String>,
}

impl Card {
    /// None for a title without a card's number: its words alone would find other cards.
    pub fn read(title: &str) -> Option<Self> {
        let all = words(title);
        // A company's grade is no card's number, and no part of its name.
        let graded: Vec<bool> = (0..all.len())
            .map(|i| grader(all[i]) || (is_grade(all[i]) && all[i.saturating_sub(3)..i].iter().any(|word| grader(word))))
            .collect();
        let (at, _, card) = (0..all.len())
            .filter(|i| !graded[*i])
            .filter_map(|i| number(all[i]).map(|(rank, card)| (i, rank, card)))
            .min_by_key(|(_, rank, _)| *rank)?;
        // A name is usually just before its number, and its set's further off.
        let mut names: Vec<String> = Vec::new();
        for i in (0..at).rev().chain(at + 1..all.len()).filter(|i| !graded[*i] && number(all[*i]).is_none()) {
            for word in plain(all[i]) {
                let short = word.chars().count() < 3 || !word.chars().any(char::is_alphabetic);
                if !short && !ASIDES.split(' ').any(|aside| aside == word) && !names.contains(&word) {
                    names.push(word);
                }
            }
        }
        Some(Card { said: plain(title), names, numbers: printed(card) })
    }

    /// The searches worth trying when the catalog knows nothing by all of the title, best first.
    pub fn searches(&self) -> Vec<String> {
        let forms = self.numbers.iter().flat_map(|number| self.names.iter().map(move |name| format!("{name} {number}")));
        let mut searches: Vec<String> = forms.collect();
        // The likeliest name in the number's other form comes before a sixth name.
        if self.numbers.len() > 1 && self.names.len() >= MOST {
            searches.swap(MOST - 1, self.names.len());
        }
        searches.truncate(MOST);
        searches
    }

    /// Whether a result can be this card: the title has all of its name, and its number when it states one.
    pub fn may_be(&self, found: &Suggestion) -> bool {
        let named = plain(&found.title);
        !named.is_empty()
            && named.iter().all(|word| self.said.contains(word))
            && stated(found).is_none_or(|number| {
                printed(number).iter().any(|form| self.numbers.iter().any(|own| own.eq_ignore_ascii_case(form)))
            })
    }

    /// Whether a result may be this card although the title leaves out part of its name: few cards share a number
    /// with letters, as GG67. Sets do repeat them, so this is only for a title that no whole name matches.
    pub fn nearly(&self, found: &Suggestion) -> bool {
        stated(found).is_some_and(|number| {
            number.starts_with(|c: char| c.is_ascii_alphabetic())
                && self.numbers.iter().any(|own| own.eq_ignore_ascii_case(number))
        }) && plain(&found.title).iter().any(|word| self.names.contains(word))
    }
}

/// The number a result states, after its set.
fn stated(found: &Suggestion) -> Option<&str> {
    Some(found.subtitle.as_deref()?.rsplit_once('#')?.1.trim())
}

/// The company and grade a title says a slab has: CGC Pristine 10, PSA 9 Mint.
struct Slab<'a> {
    company: &'a str,
    grade: &'a str,
    pristine: bool,
}

fn slab(title: &str) -> Option<Slab<'_>> {
    let all = words(title);
    let pristine = all.iter().any(|word| word.eq_ignore_ascii_case("pristine"));
    // Tag and Ace are words of card names too: the company is the one a grade follows.
    all.iter().enumerate().filter(|(_, word)| grader(word)).find_map(|(at, company)| {
        let grade = all[at + 1..].iter().take(3).copied().find(|word| is_grade(word))?;
        Some(Slab { company, grade, pristine })
    })
}

/// The options a slab's title gives the item: Graded, then the company and grade the item offers by
/// those names. What the title leaves unsaid, or says of a company the item does not offer, stays
/// for the seller to choose.
pub fn slab_options(item: &CatalogItem, title: &str) -> Picks {
    let Some(schema) = item.product_schema.as_ref() else { return Picks::new() };
    let form: Picks = item.graded_selections.iter().map(|pick| (pick.dimension_id.clone(), pick.option_id.clone())).collect();
    let form = items::normalize(schema, &form);
    let Some(slab) = slab(title) else { return form };
    let open: Vec<_> =
        items::active_dimensions(schema, &form).into_iter().filter(|d| !form.contains_key(&d.dimension_id)).collect();
    // A grade means nothing without its company.
    let Some((company, option)) = open.iter().find_map(|dimension| {
        let named = |o: &&crate::api::DimensionOption| items::option_label(o).eq_ignore_ascii_case(slab.company);
        Some((&dimension.dimension_id, items::applicable_options(dimension, &form).find(named)?))
    }) else {
        return form;
    };
    let mut picks = form;
    picks.insert(company.clone(), option.option_id.clone());
    for dimension in open.iter().filter(|d| &d.dimension_id != company) {
        // Gem Mint 10 and Pristine 10 are two grades, which a title tells apart in words. Two
        // companies may each have a grade of one name, and only the slab's own applies.
        let same: Vec<_> = items::applicable_options(dimension, &picks)
            .filter(|option| {
                let label = items::option_label(option).to_lowercase();
                label.split_whitespace().next_back() == Some(slab.grade) && label.contains("pristine") == slab.pristine
            })
            .collect();
        if let [option] = same[..] {
            picks.insert(dimension.dimension_id.clone(), option.option_id.clone());
        }
    }
    items::normalize(schema, &picks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{Clause, Dimension, DimensionOption, DimensionRef, Schema, Selected};

    fn searches(title: &str) -> Vec<String> {
        Card::read(title).map(|card| card.searches()).unwrap_or_default()
    }

    fn result(name: &str, subtitle: Option<&str>) -> Suggestion {
        Suggestion {
            catalog_item_id: "cat".into(),
            title: name.into(),
            subtitle: subtitle.map(str::to_owned),
            category: None,
            card_variant: None,
            slug: None,
        }
    }

    #[test]
    fn a_title_is_searched_by_its_cards_number_and_the_words_nearest_it() {
        let first = |title: &str| searches(title).first().cloned().unwrap_or_default();
        assert_eq!(searches("Ponyta 60/102"), ["ponyta 60"]);
        assert_eq!(searches("Muk 13/62 Holo Rare - RCG 7 NM - 1999 Fossil"), ["muk 13", "fossil 13"]);
        assert_eq!(first("Okidogi ex #090/064 SIR Shrouded Fable CGC 10 GEM MINT 2024 Pokémon EN"), "okidogi 90");
        assert_eq!(first("Galarian Moltres SWSH284 CGC 10 GEM MINT – Crown Zenith Tin Black Star Promo"), "moltres SWSH284");
        assert_eq!(first("2018 Pokémon Yveltal-GX Full Art 124/131 Forbidden Light PSA 9 Mint"), "yveltal 124");
        assert_eq!(first("2024 One Piece Sentomaru ST03-007 Bandai Games Fest CGC 10"), "sentomaru ST03-007");
        assert_eq!(first("1999 Pokemon Base Set 1st Edition Shadowless Ponyta 60/102 PSA 9 Mint"), "ponyta 60");
        assert_eq!(first("2024 JP Pikachu 197/SV-P Gym Participation Promo CGC Pristine 10"), "pikachu 197");
        assert_eq!(first("2024 Pokemon SVP 129 Pecharunt Shrouded Fable ETB Promo CGC Pristine 10"), "svp 129");
        // A name with others between it and its number, and a number printed with zeros.
        assert!(searches("Moltres Master Ball Reverse Holo 146/165 Japanese 151 CGC 10").contains(&"moltres 146".to_owned()));
        let all = searches("One Two Three Four Five Six Seven Rapidash 005/032");
        assert_eq!((all.len(), all[0].as_str(), all[5].as_str()), (MOST, "rapidash 5", "rapidash 005"));
    }

    #[test]
    fn a_title_without_a_cards_number_is_only_searched_as_it_is() {
        for title in ["", "charizard", "Charizard PSA 10", "1999/2000 Topps Pokemon", "Fire Imp - CGC 9 MINT - Portal"] {
            assert_eq!(searches(title), Vec::<String>::new(), "{title}");
        }
    }

    #[test]
    fn a_result_is_the_titles_card_only_by_its_whole_name_and_number() {
        let found = |title: &str, name: &str, subtitle: Option<&str>| Card::read(title).unwrap().may_be(&result(name, subtitle));
        assert!(found("1999 Pokemon Base Set Ponyta 60/102 PSA 9", "Ponyta", Some("Base Set #60")));
        assert!(found("Koga’s Beedrill Holo 9/132 Gym Challenge", "Koga's Beedrill", Some("Gym Challenge #9")));
        assert!(found("Okidogi ex #090/064", "Okidogi ex", Some("Shrouded Fable #90")));
        assert!(found("Sentomaru ST03-007", "Sentomaru", Some("The Seven Warlords #ST03-007")));
        assert!(found("Ponyta 60/102", "Ponyta", None), "a result that states no number");
        assert!(!found("Suicune ex 010/034", "Hariyama ex", Some("Deoxys #10")), "another card's name");
        assert!(!found("Suicune ex 010/034", "Suicune ex", Some("Deoxys #100")), "another card's number");
    }

    #[test]
    fn part_of_a_name_is_nearly_the_titles_card_only_with_the_same_lettered_number() {
        let nearly = |title: &str, name: &str, subtitle: &str| {
            let (card, result) = (Card::read(title).unwrap(), result(name, Some(subtitle)));
            assert!(!card.may_be(&result), "{name}: not the whole name and number");
            card.nearly(&result)
        };
        let palkia = "2023 Pokemon Crown Zenith Palkia VSTAR GG67/GG70 Secret PSA 9";
        assert_eq!(searches(palkia).first().map(String::as_str), Some("palkia GG67"));
        assert!(nearly(palkia, "Origin Forme Palkia VSTAR", "Crown Zenith Galarian Gallery #GG67"));
        assert!(!nearly(palkia, "Origin Forme Palkia VSTAR", "Crown Zenith Galarian Gallery #GG68"));
        assert!(!nearly(palkia, "Origin Forme Dialga VSTAR", "Crown Zenith Galarian Gallery #GG67"), "only VSTAR in common");
        assert!(!nearly("Palkia VSTAR 067/070", "Origin Forme Palkia VSTAR", "Crown Zenith #67"));
        let shiny = "2019 Pokemon Hidden Fates Shiny Vault Rowlet SV25/SV94 PSA 10";
        assert!(searches(shiny).contains(&"rowlet SV25".to_owned()));
        assert!(nearly(shiny, "Alolan Rowlet", "Hidden Fates: Shiny Vault #SV25"));
    }

    fn card() -> CatalogItem {
        let option = |id: &str, label: &str| DimensionOption {
            option_id: id.into(),
            code: id.into(),
            label: Some(label.into()),
            display_order: 0,
            numeric_value: None,
            applies_when: Vec::new(),
        };
        let only_for = |company: &str, option: DimensionOption| DimensionOption {
            applies_when: vec![Clause { dimension_id: "company".into(), option_ids: vec![company.into()] }],
            ..option
        };
        let dimension = |id: &str, options: Vec<DimensionOption>, form: Option<&str>| Dimension {
            dimension_id: id.into(),
            dimension_name: id.into(),
            value_kind: "unordered".into(),
            required: true,
            applies_when: form.map(|o| Clause { dimension_id: "form".into(), option_ids: vec![o.into()] }).into_iter().collect(),
            allowed_options: options,
        };
        let grades = [("pristine", "Pristine 10"), ("9", "Mint 9"), ("95", "Mint 9.5")];
        let mut grades = grades.map(|(id, label)| option(id, label)).to_vec();
        grades.push(only_for("cgc", option("gem", "Gem Mint 10")));
        grades.push(only_for("psa", option("psa-gem", "Gem Mint 10")));
        CatalogItem {
            catalog_item_id: "cat".into(),
            title: "Card".into(),
            subtitle: None,
            status: "active".into(),
            card_variant: None,
            product_schema: Some(Schema {
                dimensions: vec![
                    dimension("condition", vec![option("nm", "Near Mint")], Some("raw")),
                    dimension("form", vec![option("graded", "Graded"), option("raw", "Raw")], None),
                    dimension("grade", grades, Some("graded")),
                    dimension("company", vec![option("cgc", "CGC"), option("psa", "PSA")], Some("graded")),
                ],
                canonical_dimension_order: ["form", "condition", "company", "grade"]
                    .map(|d| DimensionRef { dimension_id: d.into() })
                    .to_vec(),
            }),
            graded_selections: vec![Selected { dimension_id: "form".into(), option_id: "graded".into() }],
        }
    }

    #[test]
    fn a_slabs_company_and_grade_are_chosen_only_as_its_title_says_them() {
        let chosen = |title: &str| {
            let picks = slab_options(&card(), title);
            ["form", "company", "grade"].map(|d| picks.get(d).cloned().unwrap_or("?".into())).join(" ")
        };
        assert_eq!(chosen("Bellsprout 49/64 Jungle CGC 9 Mint WOTC"), "graded cgc 9");
        assert_eq!(chosen("Lunatone 184/172 - CGC 10 GEM MINT - s12a"), "graded cgc gem");
        assert_eq!(chosen("2022 Pokémon JP Moltres 018/100 – CGC Pristine 10"), "graded cgc pristine");
        assert_eq!(chosen("Greavard 087/078 AR CGC 10 Pristine"), "graded cgc pristine");
        assert_eq!(chosen("2025 Pikachu #214 — PSA 9 Mint"), "graded psa 9");
        // The same grade name of two companies.
        assert_eq!(chosen("2025 Pikachu #214 — PSA 10 Gem Mint"), "graded psa psa-gem");
        assert_eq!(chosen("Latias 195/172 - CGC 9.5 MINT+"), "graded cgc 95");
        // A grade the item does not offer, a company it does not, and a title that says neither.
        assert_eq!(chosen("Koga’s Beedrill 9/132 CGC 8 – Unlimited"), "graded cgc ?");
        assert_eq!(chosen("Muk 13/62 - RCG 7 NM"), "graded ? ?");
        assert_eq!(chosen("Muk 13/62"), "graded ? ?");
        assert_eq!(slab_options(&CatalogItem { product_schema: None, ..card() }, "PSA 9"), Picks::new());
    }
}

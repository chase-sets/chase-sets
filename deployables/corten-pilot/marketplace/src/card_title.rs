//! What the title of a listing made elsewhere says of its card: the shorter searches the catalog may
//! know it by, which of their results it can be, and a slab's grading company and grade. A title is the
//! seller's own words, so what it gives is a start for the seller to check, never a decision.
use crate::{
    api::{CardSet, CardSets, CatalogItem, Suggestion},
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

/// Whether a word is a company's name joined to its grade, as CGC10, PSA-9, #PSA10 or CGC10/10.
fn is_joined_grade(word: &str) -> bool {
    let word = word.trim_start_matches('#');
    let word = word.strip_suffix("/10").unwrap_or(word);
    GRADERS.iter().any(|name| {
        let (start, grade) = word.split_at_checked(name.len()).unwrap_or_default();
        start.eq_ignore_ascii_case(name) && is_grade(grade.trim_start_matches('-'))
    })
}

/// How surely a word is the card's number, surest first, and the number without its set's count.
fn number(word: &str) -> Option<(u8, &str)> {
    let marked = word.starts_with('#');
    let word = word.trim_start_matches('#');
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

fn has_digit(text: &str) -> bool {
    text.bytes().any(|b| b.is_ascii_digit())
}

/// A set's code without its hyphen, as SV-P: a title's is not always the catalog's.
fn bare(code: &str) -> String {
    code.replace('-', "")
}

/// Whether a word that is not the card's number is a set's code by its looks, as s12a and SV09.
fn is_code(word: &str) -> bool {
    (2..=6).contains(&word.len())
        && word.bytes().all(|b| b.is_ascii_alphanumeric())
        && word.starts_with(|c: char| c.is_ascii_alphabetic())
        && has_digit(word)
        && !GRADERS.iter().any(|name| word.get(..name.len()).is_some_and(|start| start.eq_ignore_ascii_case(name)))
}

/// The language a title says its card is in, by its code; none when it says two.
fn language(all: &[&str]) -> Option<&'static str> {
    let mut said = all.iter().filter_map(|word| match (*word, word.to_lowercase().as_str()) {
        // Only in capitals: "en" and "jp" may be part of other words.
        ("JP", _) | (_, "japanese" | "japan" | "jpn") => Some("ja"),
        ("EN", _) | (_, "english" | "eng") => Some("en"),
        (_, "korean") => Some("ko"),
        (_, "chinese" | "chn") => Some("zh"),
        _ => None,
    });
    let first = said.next()?;
    said.all(|other| other == first).then_some(first)
}

/// Whether `words` have all of a name's.
fn has_all(words: &[String], name: &[String]) -> bool {
    !name.is_empty() && name.iter().all(|word| words.contains(word))
}

/// The two names of a card the catalog shows by its English name, with its own in brackets: Leafeon VSTAR
/// (リーフィアVSTAR). None for other brackets, as an English card's may have.
fn both_names(title: &str) -> Option<(&str, &str)> {
    let (english, own) = title.trim().strip_suffix(')')?.rsplit_once(" (")?;
    (own.chars().any(east_asian) && !english.chars().any(east_asian)).then_some((english, own))
}

/// Whether a letter is of Japanese, Korean or Chinese writing.
fn east_asian(c: char) -> bool {
    let kana = matches!(c, '\u{3041}'..='\u{3096}' | '\u{30A1}'..='\u{30FA}' | '\u{31F0}'..='\u{31FF}' | '\u{FF66}'..='\u{FF9D}');
    let hangul = matches!(c, '\u{1100}'..='\u{11FF}' | '\u{3131}'..='\u{318E}' | '\u{AC00}'..='\u{D7A3}');
    let han =
        matches!(c, '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}' | '\u{20000}'..='\u{323AF}');
    kana || hangul || han
}

fn promo(words: &[String]) -> bool {
    words.iter().any(|word| word == "promo" || word == "promos")
}

/// One of the searches a title is worth.
#[derive(Debug, PartialEq)]
pub struct Search {
    pub words: String,
    /// By the code of the card's set, which finds it whatever language its name is in.
    pub by_code: bool,
}

/// How surely a result is the card a title names.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Match {
    /// Another card: another name or number, or a set, set size or language the title contradicts.
    No,
    /// Only part of the name, with the same lettered number.
    Near,
    /// The whole name and number, in a set the title says nothing of.
    Whole,
    /// The whole name and number, in the set the title says.
    Sure,
}

/// The card a title names, as far as a search can use it.
pub struct Card {
    /// Every word of the title.
    said: Vec<String>,
    /// The words that may be the card's name, the likeliest first.
    names: Vec<String>,
    /// Its number, as catalogs may print it.
    numbers: Vec<String>,
    /// The count after its number, as 102 in 60/102.
    size: Option<u32>,
    /// The words that may be its set's code.
    codes: Vec<String>,
    /// The one of them that looks like a code, in lower case.
    code: Option<String>,
    language: Option<&'static str>,
    /// The year the title begins with: the card's, or that of its grading or of the listing.
    year: Option<u16>,
}

impl Card {
    /// None for a title without a card's number: its words alone would find other cards.
    pub fn read(title: &str) -> Option<Self> {
        let all = words(title);
        // A company's grade is no card's number, and no part of its name.
        let graded: Vec<bool> = (0..all.len())
            .map(|i| {
                let follows_company = || all[i.saturating_sub(3)..i].iter().any(|word| grader(word));
                grader(all[i]) || is_joined_grade(all[i]) || (is_grade(all[i]) && follows_company())
            })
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
        // 124/198 has its set's count, and 197/SV-P its code.
        let after = all[at].split_once('/').map(|(_, after)| after);
        let size = after.filter(|after| digits(after)).and_then(|after| after.parse().ok());
        let by_number = after.filter(|after| after.len() >= 2 && after.bytes().all(|b| b.is_ascii_alphabetic() || b == b'-'));
        let others: Vec<&str> = (0..all.len()).filter(|i| *i != at && !graded[*i]).map(|i| all[i]).collect();
        Some(Card {
            said: plain(title),
            names,
            numbers: printed(card),
            size,
            code: by_number.or_else(|| others.iter().copied().find(|word| is_code(word))).map(str::to_lowercase),
            codes: by_number.into_iter().chain(others).map(bare).collect(),
            language: language(&all),
            year: all.first().filter(|word| year(word)).and_then(|word| word.parse().ok()),
        })
    }

    /// The searches worth trying when the catalog knows nothing by all of the title, best first.
    pub fn searches(&self) -> Vec<Search> {
        let mut searches: Vec<Search> = self.by_name().into_iter().map(|words| Search { words, by_code: false }).collect();
        if let Some(code) = &self.code {
            let words = format!("{code} {}", self.numbers[0]);
            searches.retain(|search| search.words != words);
            searches.insert(searches.len().min(1), Search { words, by_code: true });
        }
        searches
    }

    fn by_name(&self) -> Vec<String> {
        let forms = self.numbers.iter().flat_map(|number| self.names.iter().map(move |name| format!("{name} {number}")));
        let mut searches: Vec<String> = forms.collect();
        // The likeliest name in the number's other form comes before a sixth name.
        if self.numbers.len() > 1 && self.names.len() >= MOST {
            searches.swap(MOST - 1, self.names.len());
        }
        searches.truncate(MOST);
        searches
    }

    /// How surely a result is this card, by its name and number and by what `sets` knows of its set. Where that is
    /// nothing, only the name and number count.
    pub fn is(&self, found: &Suggestion, sets: &CardSets) -> Match {
        let set = sets.of(&found.catalog_item_id);
        if set.is_some_and(|set| self.contradicts(found, set, sets)) {
            return Match::No;
        }
        let says_set = set.is_some_and(|set| self.says_set(found, set, sets));
        let sure = says_set || set.is_some_and(|set| self.size.is_some() && self.size == set.set_size);
        // The names the title may give the card by, in whole or in part.
        let names = match both_names(&found.title) {
            Some(_) if set.is_some_and(|set| self.has_code_of_another(found, set)) => return Match::No,
            // An English card may have the same name, number and even size, and its title seldom says it is English.
            Some((english, own)) if says_set || set.is_some_and(|set| self.says_language_of(set)) => vec![own, english],
            Some((_, own)) => vec![own],
            None => vec![found.title.as_str()],
        };
        let named = names.iter().any(|name| self.has_name(found, name));
        match (named || set.is_some_and(|set| self.has_code_of(found, set)), sure) {
            (true, true) => Match::Sure,
            (true, false) => Match::Whole,
            (false, _) if names.iter().any(|name| self.nearly(found, name)) => Match::Near,
            (false, _) => Match::No,
        }
    }

    /// Where a result goes among those the title can mean, the first the lowest: in the set the title names, then in
    /// one it says another way, then of its year. A set with a longer name than the title's comes after it, as
    /// Celebrations Classic Collection for Celebrations.
    pub fn place(&self, found: &Suggestion, sets: &CardSets) -> [bool; 3] {
        let set = sets.of(&found.catalog_item_id);
        let named = set.is_some_and(|set| names_set(set, sets));
        let said = set.is_some_and(|set| self.says_set(found, set, sets));
        [!named, !said, !self.of_year(found, sets)]
    }

    /// Whether a result's set came out in about the year the title begins with. This only puts a card before others:
    /// a title may begin with the year the card was graded or listed.
    fn of_year(&self, found: &Suggestion, sets: &CardSets) -> bool {
        let released = sets.of(&found.catalog_item_id).and_then(|set| set.release_year);
        self.year.zip(released).is_some_and(|(said, known)| said.abs_diff(known) <= 1)
    }

    /// Whether the title has all of one of a result's names, and its number when the result states one.
    fn has_name(&self, found: &Suggestion, name: &str) -> bool {
        has_all(&self.said, &plain(name)) && self.numbered(found)
    }

    /// Whether the title says that its card is in a set's language, which is known and not English.
    fn says_language_of(&self, set: &CardSet) -> bool {
        self.language.is_some_and(|said| said != "en" && set.language_code.starts_with(said))
    }

    /// Whether the title has a word that looks like a set's code, as SV4K, and none of a result's set. Whether a set
    /// has that code is not known here, so this only keeps a card from being offered by one of its two names.
    fn has_code_of_another(&self, found: &Suggestion, set: &CardSet) -> bool {
        self.code.is_some() && !self.says_code(found, set)
    }

    /// Whether a result has the title's number, or states none. Any other is another card, whatever its set.
    pub fn numbered(&self, found: &Suggestion) -> bool {
        stated(found).is_none_or(|number| self.has_number(number))
    }

    /// Whether a result may be this card although the title leaves out part of its name: few cards share a number
    /// with letters, as GG67. Sets do repeat them, so this is only for a title that no whole name matches.
    fn nearly(&self, found: &Suggestion, name: &str) -> bool {
        stated(found).is_some_and(|number| {
            number.starts_with(|c: char| c.is_ascii_alphabetic())
                && self.numbers.iter().any(|own| own.eq_ignore_ascii_case(number))
        }) && plain(name).iter().any(|word| self.names.contains(word))
    }

    /// Whether a result is this card by its set's code and its number. An English name has to be in the title as
    /// well; a card in another language has a name the title gives in English, which cannot be compared.
    fn has_code_of(&self, found: &Suggestion, set: &CardSet) -> bool {
        !set.language_code.starts_with("en")
            && self.says_code(found, set)
            && stated(found).is_some_and(|number| self.has_number(number))
    }

    fn has_number(&self, number: &str) -> bool {
        printed(number).iter().any(|form| self.numbers.iter().any(|own| own.eq_ignore_ascii_case(form)))
    }

    /// Whether the title has a code of a result's set. One of letters alone is a word too: it has to be in capitals,
    /// and is not told apart from the card's own name, as MEW.
    fn says_code(&self, found: &Suggestion, set: &CardSet) -> bool {
        let named = plain(&found.title);
        set.set_codes.iter().map(|known| bare(known)).filter(|known| !named.contains(known)).any(|known| {
            self.codes
                .iter()
                .filter(|said| said.eq_ignore_ascii_case(&known))
                .any(|said| has_digit(said) || (said.len() >= 3 && said.bytes().all(|b| b.is_ascii_uppercase())))
        })
    }

    /// Whether the title says a result's set: by its name or its code, as one of the promos, or by a number that has
    /// the set in it, as SWSH284.
    fn says_set(&self, found: &Suggestion, set: &CardSet, sets: &CardSets) -> bool {
        let name = plain(set.set_name.as_deref().unwrap_or_default());
        let numbered = stated(found).is_some_and(|number| {
            let letters: String = number.chars().take_while(char::is_ascii_alphabetic).collect();
            letters.len() >= 2 && name.contains(&letters.to_lowercase())
        });
        names_set(set, sets) || self.says_code(found, set) || (promo(&self.said) && promo(&name)) || numbered
    }

    /// Whether the title says something a result's set is not. A title that says that set as well may have another
    /// beside it: a promo in a box of Crown Zenith.
    fn contradicts(&self, found: &Suggestion, set: &CardSet, sets: &CardSets) -> bool {
        // Catalog tells Traditional from Simplified Chinese, and a title seldom does.
        let language = self.language.is_some_and(|said| !set.language_code.starts_with(said));
        let size = self.size.zip(set.set_size).is_some_and(|(said, known)| said != known);
        if language || size || self.says_set(found, set, sets) {
            return language || size;
        }
        let (title, name) = (plain(&found.title), plain(set.set_name.as_deref().unwrap_or_default()));
        // Team Rocket is a set and, in Team Rocket's Mewtwo, a name; and Lost Origin Trainer Gallery is of Lost Origin.
        let another = sets.title_sets.iter().any(|said| {
            let words = plain(&said.name);
            said.product_line_id.is_some()
                && same_line(&said.product_line_id, set)
                && !name.starts_with(&words)
                && !has_all(&title, &words)
        });
        let star =
            !promo(&name) && self.said.windows(3).any(|words| words[0] == "black" && words[1] == "star" && promo(&words[2..]));
        !name.is_empty() && (another || star)
    }
}

/// Whether a title has the whole name of a result's set, and not only the start of it.
fn names_set(set: &CardSet, sets: &CardSets) -> bool {
    let name = plain(set.set_name.as_deref().unwrap_or_default());
    sets.title_sets.iter().any(|said| same_line(&said.product_line_id, set) && plain(&said.name) == name)
}

/// Whether a set a title names is of a result's game: Legends is a word of many titles, and a set of one game.
fn same_line(said: &Option<String>, set: &CardSet) -> bool {
    said.is_none() || *said == set.product_line_id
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
    use crate::api::{Clause, Dimension, DimensionOption, DimensionRef, Schema, Selected, TitleSet};

    fn searches(title: &str) -> Vec<String> {
        let searches = Card::read(title).map(|card| card.searches()).unwrap_or_default();
        searches.into_iter().map(|search| search.words).collect()
    }

    fn result(name: &str, subtitle: Option<&str>) -> Suggestion {
        Suggestion {
            catalog_item_id: "cat".into(),
            title: name.into(),
            subtitle: subtitle.map(str::to_owned),
            category: None,
            card_variant: None,
            slug: None,
            language: None,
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
    fn a_companys_name_joined_to_its_grade_is_no_cards_number() {
        let first = |title: &str| searches(title).first().cloned().unwrap_or_default();
        let marked = ["#PSA10", "#CGC-10", "CGC10/10", "BGS9.5/10", "#CGC9/10"];
        for grade in ["CGC10", "cgc10", "CGC-10", "PSA10", "PSA9", "BGS9.5", "TAG10"].into_iter().chain(marked) {
            assert_eq!(first(&format!("Articuno 144 Japanese 151 {grade}")), "articuno 144", "{grade}");
            assert_eq!(first(&format!("{grade} Articuno 144 Japanese 151")), "articuno 144", "{grade}");
        }
        for title in ["Charizard PSA10", "Charizard #PSA10", "Charizard CGC10/10"] {
            assert_eq!(searches(title), Vec::<String>::new(), "{title}");
        }
        // A set's letters before a number are still the card's.
        assert_eq!(first("Galarian Moltres SWSH284 CGC10"), "moltres SWSH284");
        assert_eq!(first("Mewtwo TG30 PSA10"), "mewtwo TG30");
        assert_eq!(first("Sentomaru ST03-007 CGC10"), "sentomaru ST03-007");
        assert_eq!(first("Zoroark GG67 ACE10"), "zoroark GG67");
    }

    #[test]
    fn a_title_without_a_cards_number_is_only_searched_as_it_is() {
        for title in ["", "charizard", "Charizard PSA 10", "1999/2000 Topps Pokemon", "Fire Imp - CGC 9 MINT - Portal"] {
            assert_eq!(searches(title), Vec::<String>::new(), "{title}");
        }
    }

    #[test]
    fn a_result_is_the_titles_card_only_by_its_whole_name_and_number() {
        let found =
            |title: &str, name: &str, subtitle: Option<&str>| Card::read(title).unwrap().has_name(&result(name, subtitle), name);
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
            assert!(!card.has_name(&result, name), "{name}: not the whole name and number");
            card.nearly(&result, name)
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

    const POKEMON: Option<&str> = Some("ref_pokemon");

    /// A set as the catalog knows it: its language, name, codes, size and year.
    type Known<'a> = (&'a str, &'a str, &'a [&'a str], Option<u32>, Option<u16>);
    /// Sets as the production and staging catalogs have them.
    const LOST_ORIGIN: Known = ("en", "Lost Origin", &["lor", "swsh11"], Some(196), Some(2022));
    const LOST_GALLERY: Known = ("en", "Lost Origin Trainer Gallery", &["swsh11tg"], Some(30), Some(2022));
    const PARADOX_RIFT: Known = ("en", "Paradox Rift", &["par", "sv04"], Some(182), Some(2023));
    const PRISMATIC: Known = ("en", "Prismatic Evolutions", &["pre", "sv08.5"], None, Some(2025));
    const PHANTASMAL: Known = ("en", "Phantasmal Flames", &["pfl", "me02"], Some(94), Some(2025));
    const DIAMOND: Known = ("en", "Diamond & Pearl", &["dp", "dp1"], Some(130), Some(2007));
    const THIRTIETH: Known = ("en", "30th Celebration", &["cel"], Some(128), Some(2026));
    const SCARLET: Known = ("en", "Scarlet & Violet", &["svi", "sv01"], Some(198), Some(2023));
    const FIFTY_ONE: Known = ("en", "151", &["mew", "sv03.5"], None, Some(2023));
    const SVP: Known = ("en", "SVP Black Star Promos", &["svp"], None, Some(2023));
    const SWSH: Known = ("en", "SWSH Black Star Promos", &["pr-sw", "swshp"], None, Some(2019));
    const BATTLE_PARTNERS: Known = ("ja", "バトルパートナーズ", &["sv9"], Some(100), Some(2025));
    const VSTAR_UNIVERSE: Known = ("ja", "VSTARユニバース", &["s12a"], None, Some(2022));

    /// How surely a title means `name` with `number` in a set, when the title names the sets `says` whole.
    fn means(title: &str, name: &str, number: &str, set: Known, says: &[&str]) -> Match {
        let (language, set_name, codes, size, year) = set;
        let sets = CardSets {
            items: vec![CardSet {
                catalog_item_id: "cat".into(),
                language_code: language.into(),
                set_name: Some(set_name.into()),
                set_codes: codes.iter().map(|code| (*code).into()).collect(),
                set_size: size,
                release_year: year,
                product_line_id: POKEMON.map(str::to_owned),
            }],
            title_sets: says
                .iter()
                .map(|name| TitleSet { name: (*name).into(), product_line_id: POKEMON.map(str::to_owned) })
                .collect(),
        };
        Card::read(title).unwrap().is(&result(name, Some(&format!("{set_name} #{number}"))), &sets)
    }

    #[test]
    fn one_name_and_number_in_two_sets_is_the_card_of_the_set_the_title_names() {
        let buneary = "2025 Pokémon Prismatic Evolutions Buneary #083 Master Ball Reverse Holo PSA 10";
        assert_eq!(means(buneary, "Buneary", "83", PRISMATIC, &["Prismatic Evolutions"]), Match::Sure);
        assert_eq!(means(buneary, "Buneary", "83", PHANTASMAL, &["Prismatic Evolutions"]), Match::No);
        let goodra = "Hisuian Goodra VSTAR Lost Origin 136/196 CGC 10 Gem Mint Ultra Rare Pokemon TCG";
        assert_eq!(means(goodra, "Hisuian Goodra VSTAR", "136", LOST_ORIGIN, &["Lost Origin"]), Match::Sure);
        // A part of the set the title names, which it need not say.
        let rowlet = "2022 Pokémon Hisuian Rowlet TG05 Lost Origin CGC 10 Gem Mint";
        assert_eq!(means(rowlet, "Hisuian Rowlet", "TG05", LOST_GALLERY, &["Lost Origin"]), Match::Whole);
        // A set's name that the card has in its own, and a set of another game.
        let mewtwo = "Team Rocket's Mewtwo ex 231 PSA 10";
        assert_eq!(means(mewtwo, "Team Rocket's Mewtwo ex", "231", PRISMATIC, &["Team Rocket"]), Match::Whole);
    }

    #[test]
    fn a_set_of_another_size_is_not_the_titles() {
        let weavile = "2007 Pokemon Secret Wonders Weavile 40/132 Countdown Calendar Promo PSA 8 POP 6";
        assert_eq!(means(weavile, "Weavile", "40", DIAMOND, &[]), Match::No);
        // A series' name says no one set of it, and its size does.
        let alakazam = "2023 Pokemon Scarlet & Violet 151 Alakazam ex 201/165 SIR CGC Gem Mint 10";
        assert_eq!(means(alakazam, "Alakazam ex", "201", SCARLET, &[]), Match::No);
        assert_eq!(means(alakazam, "Alakazam ex", "201", FIFTY_ONE, &[]), Match::Whole);
        let koraidon = "2023 Pokemon SVI Koraidon Reverse Holo 124/198 PSA 9 MINT Scarlet & Violet";
        assert_eq!(means(koraidon, "Koraidon", "124", SCARLET, &[]), Match::Sure);
        // A lettered count is a gallery's, and not compared.
        let palkia = "2023 Pokemon Crown Zenith Palkia VSTAR GG67/GG70 Secret PSA 9";
        assert_eq!(means(palkia, "Origin Forme Palkia VSTAR", "GG67", LOST_GALLERY, &[]), Match::Near);
        let espathra = "2023 Pokemon Paradox Rift Espathra 081 Two Pack Blister PSA 8";
        assert_eq!(means(espathra, "Espathra", "81", PARADOX_RIFT, &["Paradox Rift"]), Match::Sure);
    }

    #[test]
    fn the_year_a_title_begins_with_never_rules_a_card_out() {
        // A year of grading or listing, and one the card is of.
        for title in ["2025 Gengar #27 PSA 9", "2007 Gengar #27 PSA 9", "Gengar #27 PSA 9"] {
            assert_eq!(means(title, "Gengar", "27", DIAMOND, &[]), Match::Whole, "{title}");
        }
        // So another name in the title, of a card of long before, stays for the seller to turn down.
        let haunter = "2025 Pokemon Haunter 027 Mega Gengar ex Mega Battle Deck PSA 9";
        assert_eq!(means(haunter, "Gengar", "27", DIAMOND, &[]), Match::Whole);
        let of_year = |title: &str, release_year: Option<u16>| {
            let set = CardSet { catalog_item_id: "cat".into(), release_year, ..CardSet::default() };
            let sets = CardSets { items: vec![set], title_sets: Vec::new() };
            Card::read(title).unwrap().of_year(&result("Gengar", Some("Diamond & Pearl #27")), &sets)
        };
        assert!(of_year("2007 Gengar #27 PSA 9", Some(2007)));
        assert!(of_year("2006 Gengar #27 PSA 9", Some(2007)), "a set of January has cards of the year before");
        assert!(!of_year("2025 Gengar #27 PSA 9", Some(2007)));
        assert!(!of_year("2025 Gengar #27 PSA 9", None));
        assert!(!of_year("Gengar #27 PSA 9 2007", Some(2007)), "only a year at the start");
    }

    #[test]
    fn the_set_a_title_names_comes_before_one_whose_name_goes_on() {
        let set = |id: &str, name: &str, code: &str, year: u16| CardSet {
            catalog_item_id: id.into(),
            language_code: "en".into(),
            set_name: Some(name.into()),
            set_codes: vec![code.into()],
            set_size: Some(25),
            release_year: Some(year),
            product_line_id: POKEMON.map(str::to_owned),
        };
        // Pairs the catalogs have. The longer name has the title's size and year, and the one it names another year.
        for (named, longer) in [
            ("Celebrations", "Celebrations Classic Collection"),
            ("Crown Zenith", "Crown Zenith Galarian Gallery"),
            ("Hidden Fates", "Hidden Fates: Shiny Vault"),
            ("Base Set", "Base Set 2"),
            ("Team Rocket", "Team Rocket Returns"),
        ] {
            let sets = CardSets {
                items: vec![set("longer", longer, "lon", 2021), set("named", named, "nam", 1999)],
                title_sets: vec![TitleSet { name: named.into(), product_line_id: POKEMON.map(str::to_owned) }],
            };
            let of = |id: &str| Suggestion { catalog_item_id: id.into(), ..result("Mew", Some("Set #11")) };
            let card = Card::read(&format!("2021 Pokemon {named} Mew 11/25 PSA 10")).unwrap();
            assert_eq!((card.is(&of("longer"), &sets), card.is(&of("named"), &sets)), (Match::Sure, Match::Sure), "{named}");
            assert!(card.place(&of("named"), &sets) < card.place(&of("longer"), &sets), "{named}");
            // One the title says by its code comes before one of its year.
            let card = Card::read("2021 Pokemon Mew 11/25 NAM PSA 10").unwrap();
            let sets = CardSets { title_sets: Vec::new(), ..sets };
            assert!(card.place(&of("named"), &sets) < card.place(&of("longer"), &sets), "{named} by its code");
        }
    }

    #[test]
    fn a_black_star_promo_is_in_a_promo_set_whatever_box_it_came_in() {
        let morpeko = "2025 Pokémon Marnie’s Morpeko SVP #206 PSA 9 Black Star Promo (Rival Battle Deck";
        assert_eq!(means(morpeko, "Morpeko", "206", PARADOX_RIFT, &[]), Match::No);
        assert_eq!(means(morpeko, "Marnie's Morpeko", "206", SVP, &[]), Match::Sure);
        let moltres = "Galarian Moltres SWSH284 CGC 10 GEM MINT – Crown Zenith Tin Black Star Promo";
        assert_eq!(means(moltres, "Galarian Moltres", "SWSH284", SWSH, &["Crown Zenith"]), Match::Sure);
        // By the set in its number, and years after the set began.
        let crobat = "2024 Pokemon Crobat VMAX SWSH099 Shining Fates Full Art CGC 10 Gem Mint";
        assert_eq!(means(crobat, "Crobat VMAX", "SWSH099", SWSH, &["Shining Fates"]), Match::Sure);
        let mimikyu = "2024 Pokemon SVP Mimikyu 075 Paldean Fates PC ETB PSA 9";
        assert_eq!(means(mimikyu, "Mimikyu", "75", SVP, &["Paldean Fates"]), Match::Sure);
    }

    #[test]
    fn a_card_in_another_language_than_the_title_says_is_not_the_titles() {
        let pikachu = "CGC 10 Gem Mint Flying Pikachu VMAX 024/028 Japanese 25th Anniversary Holo";
        assert_eq!(means(pikachu, "Pikachu VMAX", "24", THIRTIETH, &[]), Match::No);
        assert_eq!(means("2021 Pikachu 24 JP PSA 9", "Pikachu", "24", THIRTIETH, &[]), Match::No);
        let english = "Dudunsparce ex 120/100 SV9 PSA 9 English";
        assert_eq!(means(english, "ノココッチex", "120", BATTLE_PARTNERS, &[]), Match::No);
        assert_eq!(means("Pikachu 24 Japanese and English PSA 9", "Pikachu", "24", THIRTIETH, &[]), Match::Whole);
        assert_eq!(means("Pikachu 24 en jp PSA 9", "Pikachu", "24", THIRTIETH, &[]), Match::Whole, "not in capitals");
    }

    #[test]
    fn a_sets_code_and_number_find_a_card_whose_name_is_in_another_language() {
        let dudunsparce = "2025 Pokémon JP Dudunsparce ex 120/100 SR SV9 Battle Partners – CGC 10";
        let card = Card::read(dudunsparce).unwrap();
        assert_eq!(card.searches()[1], Search { words: "sv9 120".into(), by_code: true });
        assert_eq!(means(dudunsparce, "ノココッチex", "120", BATTLE_PARTNERS, &[]), Match::Sure);
        assert_eq!(means(dudunsparce, "ノココッチex", "12", BATTLE_PARTNERS, &[]), Match::No, "another number");
        assert_eq!(means(dudunsparce, "ルナトーン", "120", VSTAR_UNIVERSE, &[]), Match::No, "another set");
        // The title need not say the language.
        assert_eq!(means("Lunatone 184/172 s12a", "ルナトーン", "184", VSTAR_UNIVERSE, &[]), Match::Sure);
        // An English name is compared: MEW is a set's code, and here the card's name.
        assert_eq!(means("MEW 201 PSA 10", "Alakazam ex", "201", FIFTY_ONE, &[]), Match::No);
        assert_eq!(searches("2024 JP Pikachu 197/SV-P Gym Participation Promo CGC Pristine 10")[1], "sv-p 197");
        assert_eq!(searches("Lunatone 184/172 - CGC 10 GEM MINT - s12a VSTAR Universe AR - Japanese")[1], "s12a 184");
        // A grade is no set's code, and nor is the card's own number.
        assert_eq!(searches("Pikachu 58/102 PSA10"), ["pikachu 58"]);
        assert!(!searches("Galarian Moltres SWSH284 CGC 10").contains(&"swsh284 SWSH284".to_owned()));
    }

    /// Japanese sets, the first with the size of an English one.
    const JA_151: Known = ("ja", "ポケモンカード151", &["sv2a"], Some(165), Some(2023));
    const JA_ARCANA: Known = ("ja", "白熱のアルカナ", &["s11a"], Some(68), Some(2022));
    const JA_ROAR: Known = ("ja", "古代の咆哮", &["sv4k"], Some(66), Some(2023));
    const JA_E_CARD: Known = ("ja", "基本拡張パック", &["e1"], Some(128), Some(2001));
    const JA_UNIVERSE: Known = ("ja", "VSTARユニバース", &["s12a"], Some(172), Some(2022));

    #[test]
    fn a_card_in_another_language_is_found_by_its_english_name_without_its_sets_code() {
        for (title, name, number, set) in [
            ("Articuno Master Ball Reverse Holo 144/165 Japanese 151 CGC 10", "Articuno (フリーザー)", "144", JA_151),
            ("2023 Pokemon Card 151 Japanese Squirtle 170/165 Art Rare PSA 9", "Squirtle (ゼニガメ)", "170", JA_151),
            ("2022 Pokémon JPN Incandescent Arcana Altaria 075/068 CHR CGC 9", "Altaria (チルタリス)", "075", JA_ARCANA),
            ("Sandy Shocks AR 073/066 CGC 9 Japanese Ancient Roar Pokémon Card", "Sandy Shocks (スナノケガワ)", "073", JA_ROAR),
            ("2001 Pokémon JPN Psyduck e-Card 1st Ed #020/128 PSA 8 Base Expansion Pack", "Psyduck (コダック)", "020", JA_E_CARD),
            (
                "2022 Japanese Pokemon VSTAR Universe Glaceon VSTAR 211/172 CGC 9",
                "Glaceon VSTAR (グレイシアVSTAR)",
                "211",
                JA_UNIVERSE,
            ),
        ] {
            assert_eq!(means(title, name, number, set, &[]), Match::Sure, "{title}");
        }
        // Its own name is enough, and a card without an English name still needs its set's code.
        assert_eq!(means("フリーザー 144/165 PSA 9", "Articuno (フリーザー)", "144", JA_151, &[]), Match::Sure);
        assert_eq!(means("Irida 236/172 Japanese", "カイ", "236", JA_UNIVERSE, &[]), Match::No);
    }

    #[test]
    fn an_english_name_does_not_count_for_a_card_whose_own_language_is_not_known() {
        let glaceon = result("Glaceon VSTAR (グレイシアVSTAR)", Some("VSTARユニバース #211"));
        let bare = CardSet { catalog_item_id: "cat".into(), ..CardSet::default() };
        // The sets could not be read, they leave this card out, and they do not say its language.
        for items in [vec![], vec![CardSet { catalog_item_id: "other".into(), ..bare.clone() }], vec![bare]] {
            let sets = CardSets { items, title_sets: Vec::new() };
            for title in ["Glaceon VSTAR 211/172 Korean", "Glaceon VSTAR 211/172 Japanese"] {
                assert_eq!(Card::read(title).unwrap().is(&glaceon, &sets), Match::No, "{title}");
            }
            let own = Card::read("グレイシアVSTAR 211/172").unwrap();
            assert_eq!(own.is(&glaceon, &sets), Match::Whole, "its own name needs no language");
        }
    }

    #[test]
    fn part_of_a_name_counts_by_the_same_rules_as_the_whole() {
        const GALLERY: Known = ("ja", "ギャラリー", &["s12a"], None, Some(2022));
        let is = |title: &str| means(title, "Origin Articuno (オリジン フリーザー)", "GG67", GALLERY, &[]);
        assert_eq!(is("Articuno GG67 Japanese"), Match::Near);
        assert_eq!(is("フリーザー GG67"), Match::Near, "its own name");
        assert_eq!(is("Articuno GG67 Japanese SV4K"), Match::No, "another set's code");
        assert_eq!(is("フリーザー GG67 SV4K"), Match::No);
        assert_eq!(is("Articuno GG67"), Match::No, "nothing says it is not an English card");
        // The card's language is not known.
        let card = result("Origin Articuno (オリジン フリーザー)", Some("ギャラリー #GG67"));
        let unknown = |title: &str| Card::read(title).unwrap().is(&card, &CardSets::default());
        assert_eq!(unknown("Articuno GG67 Japanese"), Match::No);
        assert_eq!(unknown("フリーザー GG67"), Match::Near);
    }

    #[test]
    fn a_cards_own_name_is_in_the_last_brackets_and_in_its_languages_writing() {
        assert_eq!(both_names("Pikachu (Full Art) (ピカチュウ)"), Some(("Pikachu (Full Art)", "ピカチュウ")));
        assert_eq!(both_names("Leafeon VSTAR (リーフィアVSTAR)"), Some(("Leafeon VSTAR", "リーフィアVSTAR")));
        assert_eq!(both_names("Pikachu (피카츄)"), Some(("Pikachu", "피카츄")));
        assert_eq!(both_names("Pikachu (皮卡丘)"), Some(("Pikachu", "皮卡丘")));
        for title in [
            "Forest (Full Art)",
            "Pikachu (ピカチュウ) (Full Art)",
            "Pikachu (δ)",
            "Pikachu (Ḁḁ)",
            "Pikachu (ⴰⴱ)",
            "Pikachu (Ａ)",
            "ピカチュウ",
        ] {
            assert_eq!(both_names(title), None, "{title}");
        }
    }

    #[test]
    fn a_title_with_the_code_of_another_set_is_not_of_a_card_with_two_names() {
        let is = |title: &str| means(title, "Articuno (フリーザー)", "144", JA_151, &[]);
        assert_eq!(is("Articuno 144 Japanese"), Match::Whole);
        assert_eq!(is("Articuno 144 Japanese SV4K"), Match::No);
        assert_eq!(is("フリーザー 144 Japanese SV4K"), Match::No);
        assert_eq!(is("Articuno 144/SV-P Japanese"), Match::No);
        assert_eq!(is("Articuno 144 Japanese SV2a"), Match::Sure);
        assert_eq!(is("Articuno 144/165 Japanese CGC10"), Match::Sure, "a grade is no code");
    }

    #[test]
    fn an_english_name_alone_does_not_make_a_card_in_another_language_the_titles() {
        let articuno = |title: &str| means(title, "Articuno (フリーザー)", "144", JA_151, &[]);
        assert_eq!(articuno("Articuno 144/165 PSA 9"), Match::No, "nothing says it is not the English card of that size");
        assert_eq!(articuno("Articuno 144/165 English PSA 9"), Match::No);
        assert_eq!(articuno("Articuno 144/165 Korean PSA 9"), Match::No);
        assert_eq!(articuno("Articuno 145/165 Japanese PSA 9"), Match::No, "another number");
        assert_eq!(articuno("Articuno 144/172 Japanese PSA 9"), Match::No, "a set of another size");
        assert_eq!(articuno("Articuno 144/165 SV4a English PSA 9"), Match::No);
        assert_eq!(articuno("Zapdos 144/165 Japanese PSA 9"), Match::No, "another name");
        let vstar = |title: &str| means(title, "Glaceon VSTAR (グレイシアVSTAR)", "211", JA_UNIVERSE, &[]);
        assert_eq!(vstar("Glaceon V 211/172 Japanese"), Match::No, "only part of the name");
        // Another set the title names whole.
        let title = "Articuno 144 Japanese Paradox Rift PSA 9";
        assert_eq!(means(title, "Articuno (フリーザー)", "144", JA_151, &["Paradox Rift"]), Match::No);
        // Brackets of an English name are part of it.
        assert_eq!(means("Forest 144 Japanese", "Forest (Full Art)", "144", JA_151, &[]), Match::No);
        assert_eq!(means("Pikachu 144 Japanese", "Pikachu (δ Delta Species)", "144", JA_151, &[]), Match::No);
    }

    #[test]
    fn one_english_name_and_number_in_two_japanese_sets_stays_for_the_seller_to_choose() {
        let title = "Articuno 144 Japanese PSA 9";
        for set in [JA_151, JA_UNIVERSE] {
            assert_eq!(means(title, "Articuno (フリーザー)", "144", set, &[]), Match::Whole, "{}", set.1);
        }
    }

    #[test]
    fn a_title_or_a_catalog_that_says_nothing_of_the_set_leaves_the_name_and_number() {
        assert_eq!(means("Pikachu 24 PSA 9", "Pikachu", "24", THIRTIETH, &[]), Match::Whole);
        assert_eq!(means("Pikachu 24 PSA 9", "Pikachu", "25", THIRTIETH, &[]), Match::No);
        let nothing = CardSets::default();
        let weavile = Card::read("2007 Pokemon Secret Wonders Weavile 40/132 PSA 8").unwrap();
        assert_eq!(weavile.is(&result("Weavile", Some("Diamond & Pearl #40")), &nothing), Match::Whole);
        // A sealed product has no set at all.
        let mut bare = nothing;
        bare.items.push(CardSet { catalog_item_id: "cat".into(), language_code: "en".into(), ..CardSet::default() });
        assert_eq!(weavile.is(&result("Weavile", None), &bare), Match::Whole);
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

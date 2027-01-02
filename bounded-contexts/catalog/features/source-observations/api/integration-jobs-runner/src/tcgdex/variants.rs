//! In which variants a card was printed, after what TCGdex is known to record wrongly:
//! `providers/tcgdex/card-corrections.ts` and `providers/tcgdex/card-variants.ts`.
use super::compared;
use crate::mapping::plain;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{is_truthy, list, text};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use std::{cmp::Ordering, collections::HashSet};

/// The publisher's rarity for every card in these sets is Promo. TCGdex says so for some only.
const PROMOS: [&str; 10] = [
    "basep", "np", "dpp", "hgssp", "bwp", "xyp", "smp", "swshp", "svp", "mep",
];
/// What a card printed without a rarity symbol gets as its rarity.
const NO_MARK: &str = "No rarity mark";
/// ACE SPEC cards within the printed count of their set, which TCGdex knows no rarity of.
const ACE_SPECS: [(&str, &[u32]); 4] = [
    ("SV7", &[94, 96, 101]),
    ("SV7a", &[52, 56, 64]),
    ("SV8", &[95]),
    ("SV8a", &[142, 146, 148, 149, 152, 159, 184, 187]),
];
/// `cardFactCorrections`: a fact of one English card that TCGdex has wrong. Other languages have a name
/// and a rarity of their own under the same number.
const CORRECTED: [(&str, &str, &str, &str); 7] = [
    ("sm2", "124", "rarity", "Uncommon"),
    ("sm2", "130", "rarity", "Uncommon"),
    ("sm3", "116", "rarity", "Uncommon"),
    ("xy10", "111a", "rarity", "Ultra Rare"),
    ("dp1", "120", "name", "Empoleon LV.X"),
    ("dp1", "121", "name", "Infernape LV.X"),
    ("dp1", "122", "name", "Torterra LV.X"),
];
/// `asianPromoSetIds`: promo sets in which TCGdex marks every card as ordinary, foils too.
const ASIAN_PROMOS: [&str; 3] = ["S-P", "SV-P", "M-P"];
/// `setIdsWithFoilsMarkedOrdinary`: sets whose Japanese ACE SPEC cards and cards numbered above the
/// printed count are foils that TCGdex marks as ordinary.
const FOILS_AS_ORDINARY: [&str; 4] = ["SV7", "SV7a", "SV8", "SV8a"];
/// Expansions printed without reverse foils.
const WITHOUT_REVERSE: [&str; 11] = [
    "base1", "base2", "base3", "base4", "base5", "gym1", "gym2", "neo1", "neo2", "neo3", "neo4",
];
/// Expansions whose reverse foil TCGdex lists as a stamped version and marks nowhere.
const WITH_LOGO: [&str; 6] = ["ex11", "ex12", "ex13", "ex14", "ex15", "ex16"];
/// `reverseFoilLookBySet`, where `swsh1` is by itself: expansions whose reverse foils all look the same way.
const LOOK_OF_SET: [(&str, &str); 11] = [
    ("ex7", "set-logo"),
    ("ex8", "set-logo"),
    ("ex9", "set-logo"),
    ("ex10", "set-logo"),
    ("ex11", "set-logo"),
    ("ex12", "set-logo"),
    ("ex13", "set-logo"),
    ("ex14", "set-logo"),
    ("ex15", "set-logo"),
    ("ex16", "set-logo"),
    ("lc", "firework"),
];
/// `galleryRarities`: the rarities of a gallery's own cards, by the last number of each.
const GALLERIES: [(&str, &[(u32, &str)]); 5] = [
    ("swsh9tg", &trainer_gallery(12, 23)),
    ("swsh10tg", &trainer_gallery(12, 23)),
    ("swsh11tg", &trainer_gallery(11, 22)),
    ("swsh12tg", &trainer_gallery(11, 22)),
    (
        "swsh12.5gg",
        &[
            (34, "Galarian Gallery Holo Rare"),
            (66, "Galarian Gallery Ultra Rare"),
            (70, "Galarian Gallery Secret Rare"),
        ],
    ),
];
const fn trainer_gallery(last_holo: u32, last_v: u32) -> [(u32, &'static str); 4] {
    [
        (last_holo, "Trainer Gallery Holo Rare"),
        (last_v, "Trainer Gallery Holo Rare V or VMAX"),
        (28, "Trainer Gallery Ultra Rare"),
        (30, "Trainer Gallery Secret Rare"),
    ]
}
const FINISHES: [&str; 3] = ["normal", "holo", "reverse"];

/// The marks of a card in place of an ordinary one that was only filled in.
type Marks = &'static [(&'static str, bool)];
const ORDINARY: Marks = &[("normal", true)];
const FOIL: Marks = &[("normal", false), ("holo", true)];
const FOIL_AND_REVERSE: Marks = &[("normal", false), ("holo", true), ("reverse", true)];
/// `unknownFinishSourceKey`: none of TCGdex's own marks. It becomes a variant of its own, which cannot
/// be promoted as it is.
const UNKNOWN: Marks = &[("normal", false), ("unknownFinish", true)];
/// `foilRarities`: those that are only printed as foils.
const FOIL_RARITIES: [&str; 3] = ["Ultra Rare", "Secret Rare", "Shiny rare"];
/// `foilPromoSetIds`: promo sets whose cards are foils but for those of `KNOWN`.
const FOIL_PROMOS: [&str; 2] = ["xyp", "bwp"];
/// `knownPrints`: cards whose name or rarity does not tell their finish, or tells the wrong one.
const KNOWN: [(&str, Marks, &[&str]); 12] = [
    ("xy12", ORDINARY, &["109"]),
    ("sm115", ORDINARY, &["51", "52", "56"]),
    (
        "xyp",
        ORDINARY,
        &[
            "XY33", "XY91", "XY99", "XY105", "XY159", "XY169", "XY172", "XY177", "XY199", "XY201",
            "XY211",
        ],
    ),
    (
        "bwp",
        ORDINARY,
        &[
            "BW14", "BW15", "BW16", "BW28", "BW35", "BW50", "BW54", "BW55", "BW65", "BW68", "BW69",
            "BW95", "BW101",
        ],
    ),
    ("xyp", UNKNOWN, &["XY67a", "XY176", "XY177a", "XY202"]),
    ("bwp", UNKNOWN, &["BW41", "BW42", "BW52", "BW77", "BW78"]),
    ("xy4", FOIL, &["97", "98"]),
    ("sm115", FOIL_AND_REVERSE, &["55", "63"]),
    ("sm7", FOIL_AND_REVERSE, &["145"]),
    ("sm7.5", FOIL_AND_REVERSE, &["58"]),
    ("sm9", FOIL_AND_REVERSE, &["133", "140"]),
    ("sm10", FOIL_AND_REVERSE, &["184"]),
];
/// `foilRadiantCollectionNumbers`: cards of the Radiant Collection in Legendary Treasures that TCGdex
/// lists as ordinary.
const RADIANT: (&str, [&str; 14]) = (
    "bw11",
    [
        "RC4", "RC5", "RC7", "RC10", "RC11", "RC13", "RC14", "RC15", "RC16", "RC17", "RC20",
        "RC21", "RC24", "RC25",
    ],
);
/// `japaneseHoloNumbers`: Japanese cards whose ordinary print is a holo though TCGdex marks it as
/// normal. The TypeScript names where each list comes from.
const JAPANESE_HOLOS: [(&str, &[u32]); 7] = [
    ("E1", &[101, 103, 112, 117, 126]),
    (
        "SM8b",
        &[
            9, 14, 17, 21, 30, 34, 37, 38, 48, 50, 56, 57, 62, 68, 73, 74, 75, 80, 81, 83, 85, 89,
            93, 94, 97, 101, 102, 109, 110,
        ],
    ),
    (
        "SM12a",
        &[
            6, 14, 15, 20, 22, 31, 34, 35, 43, 44, 50, 54, 55, 57, 64, 66, 69, 71, 74, 75, 76, 79,
            80, 81, 88, 90, 93, 112,
        ],
    ),
    (
        "S8b",
        &[
            3, 6, 13, 14, 17, 26, 31, 35, 38, 40, 42, 48, 50, 53, 63, 68, 69, 79, 87, 103, 106,
            108, 111, 113, 114, 124, 126, 129, 154, 158,
        ],
    ),
    (
        "S12a",
        &[
            8, 18, 31, 32, 44, 48, 49, 52, 59, 60, 63, 70, 73, 77, 79, 83, 91, 96, 99, 106, 114,
            117, 119, 122, 123, 146, 149, 155, 159, 161,
        ],
    ),
    (
        "SV8a",
        &[
            5, 12, 15, 18, 21, 24, 25, 30, 34, 38, 48, 51, 53, 55, 59, 66, 70, 72, 75, 76, 77, 79,
            80, 84, 85, 89, 90, 97, 98, 99, 100, 111, 113, 115, 122, 123, 128, 130, 135,
        ],
    ),
    (
        "M2a",
        &[
            10, 14, 16, 19, 20, 26, 34, 43, 54, 55, 59, 66, 74, 78, 81, 86, 97, 103, 104, 118, 120,
            127, 128, 129, 136, 138, 142, 144,
        ],
    ),
];
/// `japaneseMirrorSetIds`: Japanese sets that printed each card without a rarity symbol also as a mirror,
/// which TCGdex marks nowhere.
const MIRRORED: [&str; 2] = ["SM8b", "SM12a"];
/// `japaneseCardCorrections`: Japanese cards that TCGdex has the rarity and the finish of another for.
const JAPANESE_CORRECTED: [(&str, u32, &str, &str); 2] = [
    ("SM12a", 11, "Rare Holo", "holo"),
    ("SM12a", 12, "None", "normal"),
];

/// The rarities of the secret cards of a Scarlet & Violet set, printed AR, SR, SAR and UR.
const SECRETS: [&str; 4] = [
    "Illustration rare",
    "Ultra Rare",
    "Special illustration rare",
    "Hyper rare",
];
/// `japaneseRarities`: the printed rarity of Japanese cards TCGdex has none for, by set and number. Each
/// set has the numbers of its `SECRETS` and then those of other rarities.
type Rarities = (
    &'static str,
    [&'static str; 4],
    &'static [(&'static str, &'static str)],
);
const JAPANESE_RARITIES: [Rarities; 16] = [
    (
        "S9",
        [""; 4],
        &[
            ("Triple Rare", "13 15 50 84"),
            ("Ultra Rare", "101-116"),
            ("Hyper rare", "117-124"),
            ("Secret Rare", "125-127"),
        ],
    ),
    (
        "S9a",
        [""; 4],
        &[
            ("Radiant Rare", "11 26 43"),
            ("Triple Rare", "29 45 53"),
            ("Character Rare", "68-73"),
            ("Ultra Rare", "74-82"),
            ("Character Super Rare", "83-84"),
            ("Hyper rare", "85-90"),
            ("Secret Rare", "91-93"),
        ],
    ),
    (
        "S12",
        [""; 4],
        &[
            ("Triple Rare", "34 36 77 80"),
            ("Ultra Rare", "99-114"),
            ("Hyper rare", "115-122"),
            ("Secret Rare", "123-125"),
        ],
    ),
    ("SV1S", ["79-90", "91-100", "101-105", "106-108"], &[]),
    ("SV1a", ["74-85", "86-95", "96-100", "101-103"], &[]),
    ("SV2D", ["72-83", "84-91", "92-96", "97-99"], &[]),
    ("SV2P", ["72-83", "84-91", "92-96", "97-99"], &[]),
    ("SV3", ["109-120", "121-132", "133-138", "139-141"], &[]),
    ("SV3a", ["63-74", "75-84", "85-89", "90-92"], &[]),
    ("SV4K", ["67-78", "79-87", "88-92", "93-95"], &[]),
    ("SV4M", ["67-78", "79-87", "88-92", "93-95"], &[]),
    (
        "SV5a",
        ["67-78", "79-88", "89-93", "94-96"],
        &[(ACE_SPEC, "53 55 59")],
    ),
    (
        "SV7",
        ["103-114", "115-126", "127-132", "133-135"],
        &[(ACE_SPEC, "94 96 101")],
    ),
    (
        "SV7a",
        ["65-76", "77-86", "87-91", "92-94"],
        &[(ACE_SPEC, "52 56 64")],
    ),
    ("SV8", [""; 4], &[(ACE_SPEC, "95")]),
    (
        "SV8a",
        ["", "188-199", "200-232", "233-237"],
        &[(ACE_SPEC, "142 146 148 149 152 159 184 187")],
    ),
];
const ACE_SPEC: &str = "ACE SPEC Rare";

/// TCGdex's mark for the 1st Edition.
const FIRST_EDITION: &str = "firstEdition";
/// `detailedOnlySubtypes`: prints TCGdex names only in the detailed list, by the words it uses there.
const SUBTYPES: [&str; 3] = ["shadowless", "shadowless-red-cheek", LAST_PRINT];
/// `baseSetLastPrint`: the cards of Base Set with 1999-2000 in the copyright line. TCGdex has the same word for
/// cards of Fossil, which are no print of their own.
const LAST_PRINT: &str = "1999-2000";
/// `detailedOnlyReverseFoils`, the same of reverse foils.
const PATTERNS: [&str; 7] = [
    "pokeball",
    "masterball",
    "duskball",
    "friendball",
    "loveball",
    "quickball",
    "team-rocket",
];
/// `reverseFoilLooks`: what a whole set's reverse foils can look like. Beside a plain one it is a variant
/// of its own; otherwise it is the card's reverse foil, under that variant's key.
const LOOKS: [&str; 3] = ["energy", "firework", "set-logo"];
/// `unnamedReverseFoil`
const UNNAMED: &str = "parallel-set";
/// `specialPrintPrefix`: before the name of a print that did not come in a booster pack.
const SPECIAL: &str = "special:";
const FIRST_EDITIONS: [&str; 3] = ["", "unlimited", "shadowless"];

/// How ordinary a version of a card is, best first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Rank {
    Ordinary,
    OtherFoil,
    Special,
    Oversized,
}

/// A variant of a card, which is its own Catalog Item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Variant {
    pub key: String,
    pub name: String,
    /// What TCGdex calls it.
    pub source: Option<String>,
    /// Whether it has the card's own key.
    pub is_primary: bool,
    pub is_parallel: bool,
}

/// A version of a card that TCGdex lists by itself.
pub struct Version<'a> {
    pub key: String,
    pub rank: Rank,
    source: String,
    pub detail: &'a Value,
}

/// `variantRules` of a profile.
#[derive(Clone, Copy)]
pub struct Rules<'a>(&'a Value);

/// The set and the language a card was asked for in.
#[derive(Clone, Copy)]
pub struct Place<'a> {
    pub set: &'a str,
    pub language: &'a str,
    /// The printed count the set itself states, for a card that leaves it out.
    pub printed: Option<f64>,
}

/// `correctTcgdexCard`. None where the card is not written as TCGdex writes one.
pub fn corrected(card: &Value, place: Place<'_>) -> Option<Value> {
    let set = place.set;
    let details = card.get("variants_detailed").filter(|of| !of.is_null());
    let is_read = details.is_none_or(|of| {
        let details = of.as_array();
        details.is_some_and(|of| !of.contains(&Value::Null))
    });
    let mut card = card.clone();
    if !is_read || !card.is_object() {
        return None;
    }
    // The name is ours, so one that TCGdex states says nothing.
    for detail in details_of(&mut card).filter_map(Value::as_object_mut) {
        detail.shift_remove("specialPrint");
    }
    if place.language.to_lowercase() == "en" {
        let number = plain(&card["localId"]).unwrap_or_default();
        for (_, _, fact, value) in CORRECTED
            .iter()
            .filter(|(of, at, ..)| (*of, *at) == (set, number.as_str()))
        {
            card[*fact] = (*value).into();
        }
        if set == "base1" {
            let last = details_of(&mut card).filter(|of| of["subtype"] == "1999-2000-copyright");
            last.for_each(|detail| detail["subtype"] = LAST_PRINT.into());
        }
    }
    if place.language.to_lowercase() == "ja" {
        correct_japanese(&mut card, set);
        if MIRRORED.contains(&set) && card["rarity"] == "None" && is_without_mark(&card, set) {
            with_mirror(&mut card, place);
            return Some(card);
        }
    }
    correct_printings(&mut card, place);
    with_reverse_look(&mut card, set);
    if place.language.to_lowercase() == "en" {
        with_special_prints(&mut card, set);
    }
    let is_stated = is_truthy(&card["rarity"]) && card["rarity"] != "None";
    if PROMOS.contains(&set) {
        card["rarity"] = "Promo".into();
    } else if let Some(rarity) = gallery_rarity(&card, place) {
        card["rarity"] = rarity.into();
    } else if let Some(rarity) = japanese_rarity(&card, place).filter(|_| !is_stated) {
        card["rarity"] = rarity.into();
    } else if card["rarity"] == "None" {
        if is_without_mark(&card, set) {
            card["rarity"] = NO_MARK.into();
        } else if let Some(card) = card.as_object_mut() {
            card.shift_remove("rarity");
        }
    }
    Some(card)
}

/// `correctJapaneseCard`
fn correct_japanese(card: &mut Value, set: &str) {
    let number = number_of(card);
    let mut cards = JAPANESE_CORRECTED.iter();
    let own = cards.find(|(of, at, ..)| *of == set && f64::from(*at) == number);
    let Some((_, _, rarity, finish)) = own else {
        return;
    };
    card["rarity"] = (*rarity).into();
    let is_holo = *finish == "holo";
    mark(card, &[("normal", !is_holo), ("holo", is_holo)]);
    for detail in details_of(card) {
        let mut members = super::spread(detail).unwrap_or_default();
        members.insert("type".into(), (*finish).into());
        *detail = members.into();
    }
}

/// `withMirror`: a card in its ordinary print and its mirror. Both are known, so TCGdex's marks don't
/// count: without an ordinary one the mirror would become the card itself.
fn with_mirror(card: &mut Value, place: Place<'_>) {
    let is_holo = is_japanese_holo(card, place);
    card["rarity"] = NO_MARK.into();
    mark(
        card,
        &[("normal", !is_holo), ("holo", is_holo), ("reverse", true)],
    );
    if is_holo {
        rename(card, |detail| detail["type"] == "normal", "holo");
    }
}

/// `isPrintedWithoutRarityMark`: whether TCGdex's "None" is a fact about this card. It also says so
/// of cards whose rarity it does not know, such as those numbered above the set's printed count.
fn is_without_mark(card: &Value, set: &str) -> bool {
    let number = number_of(card);
    number >= 1.0 && number <= printed_count(card) && !is_ace(set, number)
}

/// `cardNumber`: the number a card is printed with, or 0 where that is no plain number.
fn number_of(card: &Value) -> f64 {
    let number = plain(&card["localId"]).unwrap_or_default();
    let is_number = !number.is_empty() && number.bytes().all(|c| c.is_ascii_digit());
    let number = number.parse().ok().filter(|_| is_number);
    number.unwrap_or_default()
}

/// `printedCount`
fn printed_count(card: &Value) -> f64 {
    let count = card["set"]["cardCount"]["official"].as_f64();
    count.unwrap_or_default()
}

fn is_ace(set: &str, number: f64) -> bool {
    let own = ACE_SPECS.iter().filter(|(of, _)| *of == set);
    let mut aces = own.flat_map(|(_, aces)| *aces);
    aces.any(|ace| f64::from(*ace) == number)
}

fn is_japanese_holo(card: &Value, place: Place<'_>) -> bool {
    let number = number_of(card);
    let mut sets = JAPANESE_HOLOS.iter();
    let own = sets.find(|(of, _)| *of == place.set);
    let is_listed = own.is_some_and(|(_, holos)| holos.iter().any(|of| f64::from(*of) == number));
    is_listed && place.language.to_lowercase() == "ja"
}

fn japanese_rarity(card: &Value, place: Place<'_>) -> Option<&'static str> {
    let number = number_of(card);
    let mut sets = JAPANESE_RARITIES.iter();
    let (_, secrets, others) = sets.find(|(of, ..)| *of == place.set)?;
    let secrets = SECRETS.into_iter().zip(*secrets);
    let mut listed = secrets.chain(others.iter().copied());
    let (rarity, _) = listed.find(|(_, numbers)| is_in(numbers, number))?;
    (place.language.to_lowercase() == "ja").then_some(rarity)
}

/// `galleryRarity`
fn gallery_rarity(card: &Value, place: Place<'_>) -> Option<&'static str> {
    let number = plain(&card["localId"]).unwrap_or_default();
    let digits = number
        .strip_prefix("TG")
        .or_else(|| number.strip_prefix("GG"))?;
    let is_number = digits.bytes().all(|c| c.is_ascii_digit());
    let number: f64 = digits.parse().ok().filter(|_| is_number)?;
    let (_, rarities) = GALLERIES.iter().find(|(set, _)| *set == place.set)?;
    let (_, rarity) = rarities
        .iter()
        .find(|(last, _)| number <= f64::from(*last))?;
    (number > 0.0 && place.language.to_lowercase() == "en").then_some(rarity)
}

/// `numbersIn`: whether a list such as "13 15 101-116" has the number.
fn is_in(numbers: &str, number: f64) -> bool {
    numbers.split(' ').any(|part| {
        let (first, last) = part.split_once('-').unwrap_or((part, part));
        let bounds = first.parse::<f64>().ok().zip(last.parse::<f64>().ok());
        bounds.is_some_and(|(first, last)| (first..=last).contains(&number))
    })
}

/// `asianPrintMarkedOrdinary`: the finish of an unpriced card of an Asian set, where TCGdex's mark for
/// an ordinary one cannot be relied on. None where the mark stands.
fn asian(card: &Value, place: Place<'_>) -> Option<Marks> {
    if ASIAN_PROMOS.contains(&place.set) {
        return Some(UNKNOWN);
    }
    // `asianModernSetId`: the English sets are written in small letters.
    let rest = place.set.strip_prefix("SV");
    let rest = rest.or_else(|| place.set.strip_prefix('M'))?;
    if !rest.starts_with(|c: char| c.is_ascii_digit() || c.is_ascii_uppercase() || c == '-') {
        return None;
    }
    let number = number_of(card);
    let count = Some(printed_count(card)).filter(|count| *count != 0.0);
    let count = count.or(place.printed).unwrap_or_default();
    if (count > 0.0 && number > count) || is_ace(place.set, number) {
        let is_foil =
            place.language.to_lowercase() == "ja" && FOILS_AS_ORDINARY.contains(&place.set);
        return Some(if is_foil { FOIL } else { UNKNOWN });
    }
    let name = text(card, "name").unwrap_or_default();
    name.ends_with("ex").then_some(UNKNOWN)
}

/// `correctPrintings`
fn correct_printings(card: &mut Value, place: Place<'_>) {
    let set = place.set;
    let marks = card["variants"].clone();
    let [normal, holo, reverse] = FINISHES.map(|finish| &marks[finish]);
    if is_truthy(reverse) && WITHOUT_REVERSE.contains(&set) {
        // The card itself is real, so unless it is a holo the mark is for the ordinary printing.
        let is_normal = *normal == true || *holo != true;
        mark(card, &[("normal", is_normal), ("reverse", false)]);
        rename(card, |detail| detail["type"] == "reverse", "normal");
        return;
    }
    if WITH_LOGO.contains(&set) && list(card, "variants_detailed").iter().any(is_logo_reverse) {
        mark(card, &[("reverse", true)]);
        for detail in details_of(card) {
            if is_logo_reverse(detail)
                && let Some(detail) = detail.as_object_mut()
            {
                detail.shift_remove("stamp");
                detail.insert("type".into(), "reverse".into());
            }
        }
        return;
    }
    let number = plain(&card["localId"]).unwrap_or_default();
    let is_radiant = set == RADIANT.0 && RADIANT.1.contains(&number.as_str());
    if is_radiant && is_truthy(normal) && !is_truthy(holo) {
        mark(card, FOIL);
        rename(card, |detail| detail["type"] == "normal", "holo");
        return;
    }
    let sold = sold(&card["pricing"]);
    let is_marked = sold.is_none() && is_truthy(normal) && !is_truthy(holo);
    if is_marked && is_japanese_holo(card, place) {
        mark(card, FOIL);
        rename(card, |detail| detail["type"] == "normal", "holo");
        return;
    }
    if let Some(marks) = asian(card, place).filter(|_| is_marked) {
        mark(card, &[("normal", false), ("reverse", false)]);
        mark(card, marks);
        if marks != FOIL {
            card["variants_detailed"] = Vec::<Value>::new().into();
        } else if let Some(details) = card["variants_detailed"].as_array_mut() {
            details.retain(|of| of["type"] == "normal" && of["variantId"] != "generated");
            rename(card, |_| true, "holo");
        } else if let Some(card) = card.as_object_mut() {
            card.shift_remove("variants_detailed");
        }
        return;
    }
    let details = list(card, "variants_detailed");
    let is_filled_in = |detail: &Value| detail["variantId"] == "generated";
    let is_plain = !is_truthy(holo) && !is_truthy(reverse);
    if is_plain && !details.is_empty() && details.iter().all(is_filled_in) {
        // TCGdex knows no version of this card, so its mark says nothing.
        let sold = sold.map(|sold| FINISHES.into_iter().zip(sold).collect::<Vec<_>>());
        let marks = match &sold {
            Some(sold) => sold.as_slice(),
            None if is_by_edition(&card["pricing"]) => ORDINARY,
            None => guessed(card, set, &number),
        };
        if marks != ORDINARY {
            mark(card, marks);
            card["variants_detailed"] = Vec::<Value>::new().into();
        }
        return;
    }
    let Some([sold_normal, sold_holo, _]) = sold else {
        return;
    };
    if is_truthy(normal) && !is_truthy(holo) && sold_holo && !sold_normal {
        mark(card, FOIL);
        rename(card, |detail| detail["type"] == "normal", "holo");
    }
}

/// `printedFinishes`: the finishes of a card TCGdex knows no version of and TCGplayer's prices do not
/// tell either. Nothing tells the finish of a reprint whose number ends in a letter.
fn guessed(card: &Value, set: &str, number: &str) -> Marks {
    let mut known = KNOWN.iter();
    let known = known.find(|(of, _, numbers)| *of == set && numbers.contains(&number));
    if let Some((_, marks, _)) = known {
        return marks;
    }
    let name = text(card, "name").unwrap_or_default();
    let is_foil = ["-EX", "-GX"].iter().any(|end| name.ends_with(end)) || name.contains('\u{25c7}');
    if is_foil || FOIL_PROMOS.contains(&set) {
        return FOIL;
    }
    if PROMOS.contains(&set) || !number.ends_with(|c: char| c.is_ascii_digit()) {
        return UNKNOWN;
    }
    match text(card, "rarity").unwrap_or_default() {
        rarity if FOIL_RARITIES.contains(&rarity) => FOIL,
        "Common" | "Uncommon" => ORDINARY,
        _ => UNKNOWN,
    }
}

fn mark(card: &mut Value, marks: &[(&str, bool)]) {
    if !card["variants"].is_object() {
        card["variants"] = Map::new().into();
    }
    for (finish, is) in marks {
        card["variants"][*finish] = (*is).into();
    }
}

fn details_of(card: &mut Value) -> impl Iterator<Item = &mut Value> {
    let details = card.get_mut("variants_detailed");
    details.and_then(Value::as_array_mut).into_iter().flatten()
}

fn rename(card: &mut Value, is_it: fn(&Value) -> bool, to: &str) {
    for detail in details_of(card).filter(|detail| is_it(detail)) {
        detail["type"] = to.into();
    }
}

/// The stamps of a version: `[detail.stamp ?? []].flat()`.
fn stamps(detail: &Value) -> Vec<&Value> {
    match &detail["stamp"] {
        Value::Null => Vec::new(),
        Value::Array(stamps) => stamps.iter().collect(),
        stamp => vec![stamp],
    }
}

/// `isFirstEditionStamp`: TCGdex writes the stamp in several ways. One that says more is another stamp.
fn is_first_edition(stamp: &str) -> bool {
    let stamp = js::trim(stamp);
    ["1st-edition", "1st edition"]
        .iter()
        .any(|of| stamp.eq_ignore_ascii_case(of))
}

fn is_logo_reverse(detail: &Value) -> bool {
    matches!(stamps(detail)[..], [stamp] if stamp == "set-logo")
}

/// `withReverseFoilLook`: the look of a set's reverse foils. It changes what they are called and not which there are.
fn with_reverse_look(card: &mut Value, set: &str) {
    let is_ordinary = |detail: &Value| {
        detail["type"] == "reverse"
            && !is_truthy(&detail["subtype"])
            && (!is_truthy(&detail["size"]) || detail["size"] == "standard")
    };
    if set == "swsh1" {
        let named = details_of(card).filter(|of| is_ordinary(of) && of["foil"] == "quickball");
        named.for_each(|detail| detail["foil"] = "".into());
        return;
    }
    let Some((_, look)) = LOOK_OF_SET.iter().find(|(of, _)| *of == set) else {
        return;
    };
    for detail in details_of(card).filter(|detail| is_ordinary(detail)) {
        let is_plain =
            stamps(detail).is_empty() || (*look == "set-logo" && is_logo_reverse(detail));
        if is_plain
            && !is_truthy(&detail["foil"])
            && let Some(detail) = detail.as_object_mut()
        {
            detail.shift_remove("stamp");
            detail.insert("foil".into(), (*look).into());
        }
    }
}

/// `specialStamps`
fn special_stamps(detail: &Value) -> Vec<&str> {
    let stamps = stamps(detail).into_iter().filter_map(Value::as_str);
    let stamps = stamps.map(js::trim).filter(|stamp| !stamp.is_empty());
    stamps.filter(|stamp| !is_first_edition(stamp)).collect()
}

fn is_standard(detail: &Value) -> bool {
    detail["size"].is_null() || detail["size"] == "standard"
}

/// `isNoSubtype`
fn is_no_subtype(detail: &Value) -> bool {
    let subtype = &detail["subtype"];
    subtype.is_null() || subtype == "" || subtype == "unlimited"
}

/// `isOrdinaryPrint`
fn is_ordinary_print(detail: &Value) -> bool {
    is_standard(detail)
        && special_stamps(detail).is_empty()
        && (!is_truthy(&detail["foil"]) || detail["type"] == "reverse")
}

/// `specialPrintName`: its stamps in alphabetical order and then its foil. TCGdex's words for both are
/// small, with dashes, and anything else is no name we know.
fn special_print(detail: &Value) -> Option<String> {
    let foil = match &detail["foil"] {
        Value::Null => "",
        foil => foil.as_str()?,
    };
    let mut names = special_stamps(detail);
    names.sort_unstable();
    let is_foil_alone = detail["type"] == "holo" && !foil.is_empty() && stamps(detail).is_empty();
    if !is_standard(detail) || !is_no_subtype(detail) || (names.is_empty() && !is_foil_alone) {
        return None;
    }
    let is_kept = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-';
    let is_word = |word: &&str| !word.is_empty() && word.bytes().all(is_kept);
    if !names.iter().all(is_word) || !(foil.is_empty() || is_word(&foil)) {
        return None;
    }
    let foil = (!foil.is_empty()).then(|| format!("foil:{foil}"));
    names.extend(foil.as_deref());
    Some(names.join("+"))
}

/// `withSpecialPrints`: a name for each print that did not come in a booster pack. A foil alone is one only
/// beside a normal print or a plain holo: otherwise packs had that holo. Two finishes under one name are
/// not told apart by it, so neither gets it.
fn with_special_prints(card: &mut Value, set: &str) {
    let details = list(card, "variants_detailed");
    let pop = set.strip_prefix("pop").filter(|of| !of.is_empty());
    let is_pop = pop.is_some_and(|of| of.bytes().all(|c| c.is_ascii_digit()));
    if PROMOS.contains(&set) || is_pop || !details.iter().any(is_ordinary_print) {
        return;
    }
    let is_in_packs = { details.iter() }.any(|of| {
        is_ordinary_print(of)
            && is_no_subtype(of)
            && (of["type"] == "normal" || of["type"] == "holo")
    });
    let number = number_of(card);
    let names: Vec<_> = details
        .iter()
        .map(|detail| {
            special_print(detail).or_else(|| {
                if is_in_packs {
                    error_print(detail, set, number).map(str::to_owned)
                } else {
                    None
                }
            })
        })
        .map(|name| name.filter(|name| is_in_packs || !name.starts_with("foil:")))
        .collect();
    for (detail, name) in details_of(card).zip(&names) {
        let Some(name) = name.as_deref().filter(|name| !name.is_empty()) else {
            continue;
        };
        if names
            .iter()
            .filter(|of| of.as_deref() == Some(name))
            .count()
            == 1
        {
            detail["specialPrint"] = name.into();
        }
    }
}

/// `errorPrintName`: the checked English printing, not another card with a similar error.
fn error_print(detail: &Value, set: &str, number: f64) -> Option<&'static str> {
    if !is_standard(detail) || is_truthy(&detail["foil"]) {
        return None;
    }
    let stamps = stamps(detail);
    let subtype = text(detail, "subtype")?;
    if set == "base1"
        && number == 58.0
        && detail["type"] == "normal"
        && subtype == "shadowless-red-cheek"
    {
        return matches!(stamps.as_slice(), [stamp] if stamp.as_str().is_some_and(is_first_edition))
            .then_some("error-red-cheeks-1st-edition");
    }
    if !stamps.is_empty() || detail["type"] != "holo" {
        return None;
    }
    match (set, subtype) {
        ("base2", "missing-expansion-symbol") if (1.0..=16.0).contains(&number) => {
            Some("error-no-symbol")
        }
        ("base3", "evolution-box-error") if number == 15.0 => Some("error-holo-cutout"),
        ("base5", "no-holo-error") if number == 5.0 => Some("error-no-holo"),
        _ => None,
    }
}

/// `tcgplayerSections`: the printings that TCGplayer's prices have a product of.
fn sections(pricing: &Value) -> Vec<&str> {
    let sections = pricing["tcgplayer"].as_object().into_iter().flatten();
    let sections = sections.filter(|(_, section)| is_truthy(&section["productId"]));
    sections.map(|(name, _)| name.as_str()).collect()
}

/// `isPricedByEdition`
fn is_by_edition(pricing: &Value) -> bool {
    let is_edition = |name: &&str| name.contains("1st") || name.contains("unlimited");
    sections(pricing).iter().any(is_edition)
}

/// `soldPrintings`: whether a card is sold as normal, holo and reverse. None where its prices name
/// none of these, or tell editions apart.
fn sold(pricing: &Value) -> Option<[bool; 3]> {
    if is_by_edition(pricing) {
        return None;
    }
    let sections = sections(pricing);
    let sold = ["normal", "holofoil", "reverse-holofoil"].map(|name| sections.contains(&name));
    sold.contains(&true).then_some(sold)
}

/// `tcgdexCardVariants`, in the order of the profile.
pub fn printed(profile: &Value, card: &Value) -> Vec<Variant> {
    let rules = Rules::of(profile);
    let marks = card["variants"].as_object().into_iter().flatten();
    let marks = marks.filter(|(name, mark)| **mark == true && !js::trim(name).is_empty());
    let marked = rules.distinct(marks.map(|(name, _)| js::trim(name).to_owned()).collect());
    let known: HashSet<String> = marked.iter().map(|name| rules.key(name)).collect();
    let versions = rules.versions(card);
    let ordinary = versions.iter().filter(|of| of.rank == Rank::Ordinary);
    let ordinary = ordinary.filter(|of| is_by_detail(&of.source));
    let mut detailed = rules.distinct(ordinary.map(|of| of.source.clone()).collect());
    detailed.retain(|name| !known.contains(&rules.key(name)));

    let standard = marked.iter().find(|name| rules.key(name) == "standard");
    let Some(primary) = standard.or(marked.first()).cloned() else {
        let card = Variant {
            key: "standard".into(),
            name: "Standard Set".into(),
            source: None,
            is_primary: true,
            is_parallel: false,
        };
        let others = detailed.into_iter().map(|name| rules.variant(name, false));
        return by_edition(std::iter::once(card).chain(others).collect());
    };
    let mut unprinted = rules.special_copies(card);
    if has_only_balls(card, &versions) {
        unprinted.insert(rules.key("reverse"));
    }
    let mut names = marked;
    names.retain(|name| !unprinted.contains(&rules.key(name)));
    names.append(&mut detailed);
    names.sort_by(|left, right| rules.order(left, right));
    let look = rules.reverse_look(card);
    let reverse = rules.key("reverse");
    let foil = rules.only_holo(card).and_then(|of| rules.special(of));
    let holo = rules.key("holo");
    let variant = |name: String| {
        let is_primary = name == primary;
        let variant = rules.variant(name, is_primary);
        match look {
            Some(look) if variant.key == reverse => Variant {
                name: rules.name(look),
                ..variant
            },
            _ => match &foil {
                Some(foil) if variant.key == holo => Variant {
                    name: rules.name(foil),
                    ..variant
                },
                _ => variant,
            },
        }
    };
    by_edition(names.into_iter().map(variant).collect())
}

/// `namedByEdition`: the ordinary print of a card that has another edition is its Unlimited one.
fn by_edition(mut variants: Vec<Variant>) -> Vec<Variant> {
    let editions = [
        "1st-edition",
        "shadowless",
        "shadowless-red-cheeks",
        "1999-2000-print",
    ];
    if variants.iter().any(|of| editions.contains(&&*of.key)) {
        for variant in &mut variants {
            variant.name = match &*variant.name {
                "Standard Set" => "Unlimited".into(),
                "Standard Set Foil" => "Unlimited Foil".into(),
                _ => continue,
            };
        }
    }
    variants
}

/// The foils of a card's reverse foils that are no special copy: `isOrdinaryReverseFoil`.
fn reverse_foils(card: &Value) -> impl Iterator<Item = &str> {
    let said = |detail, member| js::trim(text(detail, member).unwrap_or_default());
    let details = list(card, "variants_detailed").iter();
    let ordinary = details.filter(move |detail| {
        let mut stamps = stamps(detail).into_iter().filter_map(Value::as_str);
        said(detail, "type") == "reverse"
            && said(detail, "subtype").is_empty()
            && ["", "standard"].contains(&said(detail, "size"))
            && stamps.all(|stamp| js::trim(stamp).is_empty())
    });
    ordinary.map(move |detail| said(detail, "foil"))
}

/// `hasOnlyBallReverseFoils`: whether the card's mark for a reverse foil stands for its ball patterns
/// alone, which are variants of their own.
fn has_only_balls(card: &Value, versions: &[Version<'_>]) -> bool {
    let is_reverse = |of: &&Version<'_>| {
        let kind = text(of.detail, "type").map(js::trim);
        kind == Some("reverse") && of.rank != Rank::Oversized
    };
    let mut reverses = versions.iter().filter(is_reverse).peekable();
    let is_sold = sold(&card["pricing"]).is_some_and(|[_, _, reverse]| reverse);
    reverses.peek().is_some()
        && reverses.all(|of| PATTERNS.contains(&of.source.as_str()))
        && !is_sold
}

/// `detailedOnly`: whether nothing recorded for the whole card is about it.
pub fn is_detailed(source: &str) -> bool {
    SUBTYPES.contains(&source)
        || PATTERNS.contains(&source)
        || LOOKS.contains(&source)
        || source.starts_with(SPECIAL)
}

/// `isVariantByDetail`: whether a version on the detailed list makes its variant without a mark for it.
/// TCGdex leaves the mark of the 1st Edition out for most Japanese sets that have one.
fn is_by_detail(source: &str) -> bool {
    source == FIRST_EDITION || is_detailed(source)
}

impl<'a> Rules<'a> {
    pub fn of(profile: &'a Value) -> Self {
        Self(&profile["normalizedObservationMapping"])
    }

    fn all(self) -> &'a [Value] {
        list(self.0, "variantRules")
    }

    /// `variantRuleByVariantKey`
    pub fn of_key(self, key: &str) -> Option<&'a Value> {
        self.all().iter().find(|rule| rule["variantKey"] == *key)
    }

    fn of_source(self, source: &str) -> Option<&'a Value> {
        let compact = |name: &str| {
            let small = name.to_lowercase();
            let is_kept = |c: &char| c.is_ascii_lowercase() || c.is_ascii_digit();
            small.chars().filter(is_kept).collect::<String>()
        };
        let wanted = compact(source);
        self.all().iter().find(|rule| {
            let mut names = list(rule, "sourceKeys").iter().filter_map(Value::as_str);
            names.any(|name| compact(name) == wanted)
        })
    }

    /// `normalizeVariantKey`
    pub fn key(self, source: &str) -> String {
        if let Some(key) = self
            .of_source(source)
            .and_then(|rule| text(rule, "variantKey"))
        {
            return key.to_owned();
        }
        let small = parted(source, '-').to_lowercase();
        let is_kept = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
        let words = small.split(|c| !is_kept(c)).filter(|word| !word.is_empty());
        words.collect::<Vec<_>>().join("-")
    }

    /// `variantLabel`
    fn name(self, source: &str) -> String {
        if let Some(name) = self
            .of_source(source)
            .and_then(|rule| text(rule, "displayName"))
        {
            return name.to_owned();
        }
        let words = parted(source, ' ');
        let words = words.split(|c: char| !c.is_ascii_alphanumeric());
        let words = words.filter(|word| !word.is_empty());
        let words: Vec<_> = words
            .map(|word| word[..1].to_ascii_uppercase() + &word[1..])
            .collect();
        let prefix = text(self.0, "unknownVariantLabelPrefix").unwrap_or_default();
        format!("{prefix} - {}", words.join(" "))
    }

    /// `reverseFoilLook`: what names a card's reverse foil, or None for an ordinary one. A stored profile
    /// version can be older than a name.
    fn reverse_look(self, card: &Value) -> Option<&'static str> {
        let has_name = |foil: &str| self.of_source(foil).is_some();
        let is_pattern = |foil: &&str| PATTERNS.contains(foil) && has_name(foil);
        let foils: HashSet<&str> = reverse_foils(card).filter(|of| !is_pattern(of)).collect();
        if !has_name(UNNAMED) || foils.is_empty() || foils.contains("") {
            return None;
        }
        let looks = LOOKS.into_iter();
        let mut looks = looks.filter(|look| foils.contains(look) && has_name(look));
        match (looks.next(), looks.next()) {
            (Some(look), None) => Some(look),
            _ => Some(UNNAMED),
        }
    }

    /// `specialPrintSourceKey`: None where the profile has no name for the print.
    fn special(self, detail: &Value) -> Option<String> {
        let name = text(detail, "specialPrint").map(js::trim);
        let source = SPECIAL.to_owned() + name.filter(|name| !name.is_empty())?;
        let mut names = self.all().iter().flat_map(|rule| list(rule, "sourceKeys"));
        names.any(|of| *of == source).then_some(source)
    }

    /// `onlyHolo`: the version whose foil a card's only holo has. It is the card's holo, under that
    /// variant's key. Beside a plain holo it is a variant of its own. TCGplayer sells it as a product of its
    /// own, so a product recorded for the whole card is not about it.
    pub fn only_holo(self, card: &Value) -> Option<&Value> {
        let said = |detail, member| js::trim(text(detail, member).unwrap_or_default());
        let holo = self.key("holo");
        let mut marks = card["variants"].as_object().into_iter().flatten();
        if !marks.any(|(name, mark)| *mark == true && self.key(name) == holo) {
            return None;
        }
        let mut holos = list(card, "variants_detailed").iter().filter(|detail| {
            let mut stamps = stamps(detail).into_iter().filter_map(Value::as_str);
            self.key(said(detail, "type")) == holo
                && ["", "unlimited"].contains(&said(detail, "subtype"))
                && ["", "standard"].contains(&said(detail, "size"))
                && stamps.all(|stamp| js::trim(stamp).is_empty())
        });
        let only = holos.next().filter(|_| holos.next().is_none())?;
        self.special(only).is_some().then_some(only)
    }

    /// `compareVariantSourceKeys`
    fn order(self, left: &str, right: &str) -> Ordering {
        let place = |name: &str| {
            let place = self
                .of_source(name)
                .and_then(|rule| rule["sortOrder"].as_f64());
            place.unwrap_or(100.0)
        };
        let by_place = place(left).total_cmp(&place(right));
        by_place.then_with(|| compared(left, right))
    }

    /// `distinctSourceKeys`: one name for each variant, in the order of the profile.
    fn distinct(self, mut names: Vec<String>) -> Vec<String> {
        names.sort_by(|left, right| self.order(left, right));
        let mut known = HashSet::new();
        names.retain(|name| known.insert(self.key(name)));
        names
    }

    fn variant(self, source: String, is_primary: bool) -> Variant {
        let key = self.key(&source);
        let rule = self.of_key(&key);
        Variant {
            name: self.name(&source),
            source: Some(source),
            is_primary,
            is_parallel: rule.is_some_and(|rule| rule["parallelSet"] == true),
            key,
        }
    }

    /// `cardVersions`
    pub fn versions(self, card: &Value) -> Vec<Version<'_>> {
        let has_plain = reverse_foils(card).any(str::is_empty);
        let details = list(card, "variants_detailed").iter();
        let holo = self.only_holo(card);
        let versions = details.filter_map(|detail| {
            let is_holo = holo.is_some_and(|holo| std::ptr::eq(holo, detail));
            self.version(detail, has_plain, is_holo)
        });
        versions.collect()
    }

    /// `cardVersion`
    fn version(self, detail: &Value, has_plain: bool, is_holo: bool) -> Option<Version<'_>> {
        let said = |member: &str| js::trim(text(detail, member).unwrap_or_default());
        let kind = Some(said("type")).filter(|kind| !kind.is_empty())?;
        let (subtype, foil) = (said("subtype"), said("foil"));
        let stamps = stamps(detail).into_iter().filter_map(Value::as_str);
        let stamps: Vec<&str> = stamps
            .map(js::trim)
            .filter(|stamp| !stamp.is_empty())
            .collect();
        let is_plain = stamps.is_empty();
        let special = self.special(detail).filter(|_| !is_holo);
        let (source, rank) = if let Some(special) = &special {
            (special.as_str(), Rank::Ordinary)
        } else if matches!(stamps[..], [stamp] if is_first_edition(stamp)) {
            let is_ordinary = FIRST_EDITIONS.contains(&subtype) && foil.is_empty();
            let rank = if is_ordinary {
                Rank::Ordinary
            } else {
                Rank::Special
            };
            (FIRST_EDITION, rank)
        } else if is_plain
            && SUBTYPES.contains(&subtype)
            && (subtype != LAST_PRINT || self.of_source(subtype).is_some())
        {
            (subtype, Rank::Ordinary)
        } else if is_plain
            && subtype.is_empty()
            && kind == "reverse"
            && (PATTERNS.contains(&foil) || LOOKS.contains(&foil))
            && self.of_source(foil).is_some()
        {
            let is_own = has_plain || PATTERNS.contains(&foil);
            (if is_own { foil } else { kind }, Rank::Ordinary)
        } else if !is_plain || !["", "unlimited"].contains(&subtype) {
            (kind, Rank::Special)
        } else if foil.is_empty() {
            (kind, Rank::Ordinary)
        } else {
            (kind, Rank::OtherFoil)
        };
        let is_oversized = !["", "standard"].contains(&said("size"));
        Some(Version {
            key: self.key(source),
            rank: if is_oversized { Rank::Oversized } else { rank },
            source: source.to_owned(),
            detail,
        })
    }

    /// `specialCopyFinishes`: the variants a card was only printed in as a special copy.
    fn special_copies(self, card: &Value) -> HashSet<String> {
        let details = list(card, "variants_detailed").iter();
        let details = details.filter(|detail| {
            let size = &detail["size"];
            size.is_null() || size == "standard"
        });
        let reverse = self.key("reverse");
        let versions: Vec<_> = details
            .map(|detail| {
                let finish = self.key(&plain(&detail["type"]).unwrap_or_default());
                let is_own_reverse = finish == reverse && is_logo_reverse(detail);
                let is_other = |stamp: &&Value| !stamp.as_str().is_some_and(is_first_edition);
                let is_stamped = stamps(detail).iter().any(is_other);
                (finish, !is_own_reverse && is_stamped)
            })
            .collect();
        let ordinary = versions.iter().filter(|(_, is_special)| !is_special);
        let ordinary: HashSet<&String> = ordinary.map(|(finish, _)| finish).collect();
        if ordinary.is_empty() {
            return HashSet::new();
        }
        let sold = sold(&card["pricing"]).unwrap_or_default();
        let unsold = FINISHES
            .into_iter()
            .zip(sold)
            .filter(|(_, is_sold)| !is_sold);
        let unsold = unsold.map(|(finish, _)| self.key(finish));
        let is_listed = |finish: &String| versions.iter().any(|(listed, _)| listed == finish);
        unsold
            .filter(|finish| !ordinary.contains(finish) && is_listed(finish))
            .collect()
    }

    /// The keys a card of these marks may have beside its own.
    pub fn keys_beside(self, marks: &Value) -> Vec<String> {
        let marks = marks.as_object().into_iter().flatten();
        let marked = marks.filter(|(_, mark)| **mark == true);
        let names = marked.map(|(name, _)| name.as_str());
        let names = names.chain([FIRST_EDITION]);
        let names = names.chain(SUBTYPES).chain(PATTERNS).chain(LOOKS);
        let mut known = HashSet::new();
        let keys = names.map(|name| self.key(name));
        keys.filter(|key| known.insert(key.clone())).collect()
    }

    /// The order `printed` has them in, of the facts recorded of two variants of a card.
    pub fn order_of(self, left: &Value, right: &Value) -> Ordering {
        let source = |facts| text(facts, "cardVariantSourceKey");
        match (source(left), source(right)) {
            (Some(left), Some(right)) => self.order(left, right),
            (left, right) => left.is_some().cmp(&right.is_some()),
        }
    }

    pub fn keys(self) -> impl Iterator<Item = &'a str> {
        self.all()
            .iter()
            .filter_map(|rule| text(rule, "variantKey"))
    }
}

/// A name in capitals and small letters with a sign between its words.
fn parted(name: &str, sign: char) -> String {
    let mut parted = String::new();
    let mut before = ' ';
    for c in js::trim(name).chars() {
        if c.is_ascii_uppercase() && (before.is_ascii_lowercase() || before.is_ascii_digit()) {
            parted.push(sign);
        }
        parted.push(c);
        before = c;
    }
    parted
}

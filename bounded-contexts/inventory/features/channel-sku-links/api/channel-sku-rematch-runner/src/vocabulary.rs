//! TCGplayer's names for a SKU's condition, printing and language, and the
//! Catalog option key each means (`option-vocabulary.ts` and `sku-facts.ts` of
//! contracts/tcgplayer-market-observations). A test holds these lists to those.
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// An option key and the names TCGplayer gives it.
pub type Synonym = (&'static str, &'static [&'static str]);

pub const CONDITIONS: &[Synonym] = &[
    ("pristine", &["Pristine"]),
    ("mint", &["Mint"]),
    ("near-mint", &["Near Mint", "Near-Mint", "NM"]),
    ("excellent", &["Excellent", "Lightly Played", "LP"]),
    ("good", &["Good", "Moderately Played", "MP"]),
    ("poor", &["Poor", "Heavily Played", "HP"]),
    ("damaged", &["Damaged", "DMG"]),
];

/// Every product line's printings, in `tcgplayerAnyPrintingSynonyms`'s order.
pub const PRINTINGS: &[Synonym] = &[
    ("normal", &["Normal", "Standard"]),
    ("holofoil", &["Holofoil", "Holo", "Foil"]),
    (
        "reverse-holofoil",
        &["Reverse Holofoil", "Reverse Holo", "Reverse"],
    ),
    ("normal", &["Normal", "Standard", "Nonfoil", "Non-Foil"]),
    ("foil", &["Foil", "Holofoil"]),
    ("unlimited", &["Unlimited", "Unlimited Edition"]),
    ("first-edition", &["1st Edition", "First Edition", "1st"]),
    ("limited", &["Limited", "Limited Edition"]),
    ("duel-terminal", &["Duel Terminal"]),
    ("unlimited-holofoil", &["Unlimited Holofoil"]),
    (
        "first-edition-holofoil",
        &["1st Edition Holofoil", "First Edition Holofoil"],
    ),
    ("normal", &["Normal", "Standard"]),
    ("foil", &["Foil", "Holofoil"]),
    ("parallel", &["Parallel", "Parallel Foil"]),
    ("normal", &["Normal", "Standard"]),
    ("foil", &["Foil", "Cold Foil", "Holofoil"]),
    ("enchanted", &["Enchanted", "Alternate Art", "Alt Art"]),
];

/// A Yu-Gi-Oh! card's printings, which are its editions.
pub const YUGIOH_PRINTINGS: &[Synonym] = &[
    ("unlimited", &["Unlimited", "Unlimited Edition"]),
    ("first-edition", &["1st Edition", "First Edition", "1st"]),
    ("limited", &["Limited", "Limited Edition"]),
    ("duel-terminal", &["Duel Terminal"]),
];

pub const LANGUAGES: &[Synonym] = &[("english", &["English", "EN"])];

/// The printings a Catalog Card Variant label proves.
pub const VARIANTS: &[Synonym] = &[
    ("Standard Set", &["normal", "unlimited"]),
    ("Standard Set Foil", &["holofoil", "unlimited-holofoil"]),
    ("Unlimited", &["normal", "unlimited"]),
    ("Unlimited Foil", &["holofoil", "unlimited-holofoil"]),
    ("Shadowless", &["unlimited", "unlimited-holofoil"]),
    (
        "Shadowless - Red Cheeks",
        &["unlimited", "unlimited-holofoil"],
    ),
    ("Error - Red Cheeks (1st Edition)", &["first-edition"]),
    ("Error - No Symbol", &["holofoil", "unlimited-holofoil"]),
    ("Error - Holo Cutout", &["holofoil", "unlimited-holofoil"]),
    (
        "Error - No Holo",
        &["normal", "unlimited", "holofoil", "unlimited-holofoil"],
    ),
    ("1999-2000 Print", &["unlimited", "unlimited-holofoil"]),
    ("1st Edition", &["first-edition", "first-edition-holofoil"]),
    ("Parallel Set - Reverse Foil", &["reverse-holofoil"]),
    ("Parallel Set", &["reverse-holofoil"]),
    ("Parallel Set - Energy Foil", &["reverse-holofoil"]),
    ("Parallel Set - Firework Foil", &["reverse-holofoil"]),
    ("Parallel Set - Set Logo Stamp", &["reverse-holofoil"]),
    (
        "Premium Parallel Set - Poke Ball",
        &["holofoil", "reverse-holofoil"],
    ),
    ("Premium Parallel Set - Master Ball", &["holofoil"]),
    ("Premium Parallel Set - Dusk Ball", &["reverse-holofoil"]),
    ("Premium Parallel Set - Friend Ball", &["reverse-holofoil"]),
    ("Premium Parallel Set - Love Ball", &["reverse-holofoil"]),
    ("Premium Parallel Set - Quick Ball", &["reverse-holofoil"]),
    ("Premium Parallel Set - Team Rocket", &["reverse-holofoil"]),
    ("Nonfoil", &["normal"]),
    ("Foil", &["foil"]),
    ("Etched Foil", &["foil"]),
];

/// Before the name of a print that did not come in a booster pack (`catalogSpecialPrintCardVariantPrefix`),
/// and the printings such a label proves: its product tells the print and its SKU only the finish.
pub const SPECIAL_PRINT: Synonym = (
    "Special Print - ",
    &[
        "normal",
        "holofoil",
        "reverse-holofoil",
        "unlimited",
        "unlimited-holofoil",
    ],
);

/// The printings TCGplayer can list under another printing's product, by the
/// ending of the Catalog key each has there.
pub const SHARED_PRINTINGS: &[Synonym] = &[
    ("foil", &["foil", "unlimited-holofoil"]),
    ("1st-edition", &["first-edition", "first-edition-holofoil"]),
    ("reverse-holofoil", &["reverse-holofoil"]),
];

/// The language code Catalog gives each TCGplayer language.
pub const LANGUAGE_CODES: &[(&str, &str)] = &[
    ("english", "en"),
    ("japanese", "ja"),
    ("korean", "ko"),
    ("french", "fr"),
    ("german", "de"),
    ("italian", "it"),
    ("portuguese", "pt"),
    ("spanish", "es"),
    ("russian", "ru"),
    ("chinese (s)", "zh-hans"),
    ("chinese (t)", "zh-hant"),
];

/// `normalizeTcgplayerOptionName`: case, spacing and punctuation do not count.
pub fn key(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .collect()
}

/// `tcgplayerOptionKeysFor`: the option keys a name may mean, none when unknown.
pub fn option_keys(name: &str, synonyms: &[Synonym]) -> Vec<&'static str> {
    let name = key(name);
    let mut keys = Vec::new();
    for (option, names) in synonyms {
        if !name.is_empty() && !keys.contains(option) && names.iter().any(|of| key(of) == name) {
            keys.push(*option);
        }
    }
    keys
}

/// `tcgplayerSharedPrinting`: None for a plain printing.
pub fn shared_printing(printing: &str) -> Option<&'static str> {
    let keys = option_keys(printing, PRINTINGS);
    let shared = SHARED_PRINTINGS
        .iter()
        .find(|(_, meant)| meant.iter().any(|key| keys.contains(key)));
    shared.map(|(ending, _)| *ending)
}

/// `catalogCardVariantPrintingKeys`: None when the label proves nothing either way.
pub fn proven_printings(variant: Option<&str>) -> Option<&'static [&'static str]> {
    let variant = key(variant?);
    if variant.starts_with(&key(SPECIAL_PRINT.0)) {
        return Some(SPECIAL_PRINT.1);
    }
    let known = VARIANTS.iter().find(|(label, _)| key(label) == variant);
    known.map(|(_, printings)| *printings)
}

/// The language code a TCGplayer language name or abbreviation means.
pub fn language_code(language: &str) -> Option<&'static str> {
    let named = |language: &str| {
        let language = js::trim(language).to_lowercase();
        let known = LANGUAGE_CODES.iter().find(|(name, _)| *name == language);
        known.map(|(_, code)| *code)
    };
    named(language).or_else(|| {
        let keys = option_keys(language, LANGUAGES);
        let mut codes = keys.into_iter().filter_map(named);
        codes.next().filter(|_| codes.next().is_none())
    })
}

/// What TCGplayer says one SKU is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Facts {
    pub sku: String,
    pub product: String,
    pub condition: String,
    pub printing: String,
    pub language: String,
}

impl Facts {
    /// As they are stored, and read again.
    pub fn stored(&self) -> Value {
        json!({
            "skuId": self.sku,
            "productId": self.product,
            "condition": self.condition,
            "printing": self.printing,
            "language": self.language,
        })
    }

    /// `readTcgplayerSkuFacts`: a closed record of plain values, or nothing.
    pub fn read(value: &Value) -> Option<Self> {
        let record = value.as_object().filter(|record| record.len() == 5)?;
        let id = |key: &str| {
            let id = record.get(key)?.as_str()?;
            let plain = matches!(id.as_bytes(), [b'1'..=b'9', rest @ ..]
                if rest.len() <= 15 && rest.iter().all(u8::is_ascii_digit));
            plain.then(|| id.to_owned())
        };
        let text = |key: &str| {
            let text = record.get(key)?.as_str()?;
            let plain = js::trim(text) == text
                && (1..=64).contains(&js::length(text))
                && !text.chars().any(|c| c < ' ');
            plain.then(|| text.to_owned())
        };
        Some(Self {
            sku: id("skuId")?,
            product: id("productId")?,
            condition: text("condition")?,
            printing: text("printing")?,
            language: text("language")?,
        })
    }
}

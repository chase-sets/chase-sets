//! The SKUs a seller's channel lists, as Inventory's channel SKU links keep them.
//! `postgres::note` is `noteListedSkus`, which opens a link for each SKU that is
//! new or says something else than before, and `postgres::decided` is
//! `readDecidedChannelSkuProducts`, which says what each settled one is.
//! Channels' live export job calls both. The library has no lease or checkpoint
//! of its own.
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// What an export says of a SKU, in the order its digest reads them.
pub const FIELDS: [&str; 5] = [
    "productLine",
    "setName",
    "productName",
    "number",
    "condition",
];
/// The longest of them, in UTF-16 units.
const FIELD: usize = 256;

/// One SKU an export lists, with what the export says of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Listed {
    sku: String,
    fields: [String; 5],
    in_stock: bool,
}

impl Listed {
    /// One in_stock is read before those that are sold out. None is a SKU or a
    /// field the incumbent refuses.
    pub fn new(sku: &str, fields: [&str; 5], in_stock: bool) -> Option<Self> {
        let sound = is_sku(sku) && fields.iter().all(|field| js::length(field) <= FIELD);
        sound.then(|| Self {
            sku: sku.to_owned(),
            fields: fields.map(|field| js::trim(field).to_owned()),
            in_stock,
        })
    }

    pub fn sku(&self) -> &str {
        &self.sku
    }

    /// `channelSkuEvidenceDigest`. Stock is no evidence, so a sale opens no SKU again.
    fn digest(&self) -> String {
        let fields = Value::from(self.fields.as_slice());
        let digest = Sha256::digest(js::stringify(&fields));
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    /// The row the statement that opens links reads.
    fn row(&self) -> Value {
        let named = FIELDS.iter().zip(&self.fields);
        let listing: serde_json::Map<String, Value> = named
            .map(|(name, field)| ((*name).to_owned(), field.as_str().into()))
            .collect();
        json!({
            "sku_id": self.sku, "evidence_digest": self.digest(), "listing": listing,
            "in_stock": self.in_stock,
        })
    }
}

/// `SKU_ID`.
pub fn is_sku(text: &str) -> bool {
    (1..=16).contains(&text.len())
        && text.bytes().all(|c| c.is_ascii_digit())
        && !text.starts_with('0')
}

/// `compareSku`: as numbers, since none starts with a zero.
fn order(sku: &str) -> (usize, &str) {
    (sku.len(), sku)
}

/// `normalizeTcgplayerOptionName`: case, spaces and punctuation do not count.
fn plain(name: &str) -> String {
    name.to_lowercase()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect()
}

/// Plain names TCGplayer gives a printing, by what they are of.
type Names = (&'static str, &'static [&'static str]);

/// The printings that can be listed under another one's product, by the ending of
/// their key there (`tcgplayerSharedPrintings`).
const SHARED: [Names; 3] = [
    (
        "foil",
        &["foil", "holofoil", "coldfoil", "unlimitedholofoil"],
    ),
    (
        "1st-edition",
        &[
            "1stedition",
            "firstedition",
            "1st",
            "1steditionholofoil",
            "firsteditionholofoil",
        ],
    ),
    (
        "reverse-holofoil",
        &["reverseholofoil", "reverseholo", "reverse"],
    ),
];

/// The printings a Card Variant label proves (`catalogCardVariantPrintings`).
const PROVEN: [Names; 27] = [
    ("standardset", NORMAL),
    ("standardsetfoil", HOLO),
    ("unlimited", NORMAL),
    ("unlimitedfoil", HOLO),
    ("shadowless", UNLIMITED),
    ("shadowlessredcheeks", UNLIMITED),
    (
        "errorredcheeks1stedition",
        &["1stedition", "firstedition", "1st"],
    ),
    ("errornosymbol", HOLO),
    ("errorholocutout", HOLO),
    (
        "errornoholo",
        &[
            "normal",
            "standard",
            "nonfoil",
            "unlimited",
            "unlimitededition",
            "holofoil",
            "holo",
            "foil",
            "unlimitedholofoil",
        ],
    ),
    ("19992000print", UNLIMITED),
    ("1stedition", SHARED[1].1),
    ("parallelsetreversefoil", SHARED[2].1),
    ("parallelset", SHARED[2].1),
    ("parallelsetenergyfoil", SHARED[2].1),
    ("parallelsetfireworkfoil", SHARED[2].1),
    ("parallelsetsetlogostamp", SHARED[2].1),
    (
        "premiumparallelsetpokeball",
        &[
            "holofoil",
            "holo",
            "foil",
            "reverseholofoil",
            "reverseholo",
            "reverse",
        ],
    ),
    (
        "premiumparallelsetmasterball",
        &["holofoil", "holo", "foil"],
    ),
    ("premiumparallelsetduskball", SHARED[2].1),
    ("premiumparallelsetfriendball", SHARED[2].1),
    ("premiumparallelsetloveball", SHARED[2].1),
    ("premiumparallelsetquickball", SHARED[2].1),
    ("premiumparallelsetteamrocket", SHARED[2].1),
    ("nonfoil", &["normal", "standard", "nonfoil"]),
    ("foil", &["foil", "holofoil", "coldfoil"]),
    ("etchedfoil", &["foil", "holofoil", "coldfoil"]),
];
const NORMAL: &[&str] = &[
    "normal",
    "standard",
    "nonfoil",
    "unlimited",
    "unlimitededition",
];
const HOLO: &[&str] = &["holofoil", "holo", "foil", "unlimitedholofoil"];
const UNLIMITED: &[&str] = &["unlimited", "unlimitededition", "unlimitedholofoil"];

/// How the label of a print that did not come in a booster pack starts, and the printings it proves: its
/// product tells the print and its SKU only the finish (`catalogSpecialPrintCardVariantPrefix`).
const SPECIAL_PRINT: &str = "specialprint";
const OF_SPECIAL_PRINTS: [&[&str]; 3] = [NORMAL, HOLO, SHARED[2].1];

/// The Catalog keys a SKU's product can have, its own printing's first.
fn keys(product: &str, printing: &str) -> Vec<String> {
    let printing = plain(printing);
    let shared = SHARED
        .iter()
        .find(|(_, names)| names.contains(&printing.as_str()));
    let shared = shared.map(|(ending, _)| format!("product:{product}:{ending}"));
    shared
        .into_iter()
        .chain([format!("product:{product}")])
        .collect()
}

/// `catalogCardVariantProvesPrinting`.
fn proves(variant: Option<&str>, printing: &str) -> bool {
    let (variant, printing) = (variant.map(plain), plain(printing));
    if variant
        .as_ref()
        .is_some_and(|label| label.starts_with(SPECIAL_PRINT))
    {
        let mut names = OF_SPECIAL_PRINTS.iter();
        return names.any(|names| names.contains(&printing.as_str()));
    }
    PROVEN.iter().any(|(label, names)| {
        variant.as_deref() == Some(label) && names.contains(&printing.as_str())
    })
}

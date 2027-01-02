//! Which Product a SKU's facts name (`resolveChannelSku` in
//! `domain/resolution.ts`), for a SKU matched again from facts already read and for
//! one its seller answers about.
use crate::{
    editions::{Printed, proves_only_edition},
    selection::{Choice, Dimension, Opt, Product, Schema, choices_json, chosen, product},
    vocabulary::{
        CONDITIONS, Facts, LANGUAGES, PRINTINGS, YUGIOH_PRINTINGS, key, language_code, option_keys,
        proven_printings,
    },
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// The Catalog Item a SKU's provider product points to.
#[derive(Debug, Clone)]
pub struct Target {
    pub item: String,
    pub active: bool,
    pub language: String,
    pub schema: Option<Schema>,
    /// The options of Catalog's exact Product reference for this SKU, when it has one.
    pub exact: Option<Vec<Choice>>,
    /// The item the SKU's provider product maps to, when Catalog maps it.
    pub product_item: Option<String>,
    pub variant: Option<String>,
    pub number: Option<String>,
    pub blueprint: Option<String>,
    /// The seller has another printing of this card, so the only edition it came in settles nothing.
    pub holds_other_printing: bool,
}

/// The seller's statement that their listings are raw cards.
#[derive(Debug, Clone)]
pub struct Statement {
    pub assertion: String,
    pub asserted_at: String,
}

impl Statement {
    /// Whether it says so of every listing, so that a graded unit in stock suggests nothing against it.
    pub fn is_of_all(&self) -> bool {
        self.assertion == "all-raw"
    }
}

#[derive(Debug, Clone, Default)]
pub struct Form {
    /// None while the seller has not said so.
    pub raw: Option<Statement>,
    /// The seller marked this SKU as a slab, or stocks a graded unit of its item and did not say that
    /// all their listings are raw.
    pub may_be_slab: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    Matched {
        product: Product,
        /// What proved the item's form, when it has one.
        evidence: Option<Value>,
        /// Only the edition the card came in names its printing, so it may not join another
        /// printing of the seller's.
        settled_by_card: bool,
    },
    NeedsYou {
        question: &'static str,
        dimension: String,
        options: Vec<String>,
        selected: Vec<Choice>,
        /// The Product this becomes once the seller confirms raw cards.
        raw: Option<Product>,
    },
    Excluded(&'static str),
}
use Resolution::{Excluded, Matched, NeedsYou};

const NOT_IN_CATALOG: Resolution = Excluded("not-in-catalog");
const CONFLICT: Resolution = Excluded("catalog-reference-conflict");

/// `channelSkuPrintingConfirmationDimensionId`: no Catalog dimension.
pub const PRINTING_CONFIRMATION: &str = "channel-sku:printing";

/// `channelSkuPrintingConfirmationOptionId`
pub fn confirmation(printing: &str) -> String {
    format!("printing:{}", key(printing))
}

/// `isSamePrinting`: TCGplayer has more than one name for an edition. Every other name is compared
/// as it is written.
pub fn is_same_printing(one: &str, other: &str) -> bool {
    let editions = option_keys(one, YUGIOH_PRINTINGS);
    let mut others = option_keys(other, YUGIOH_PRINTINGS).into_iter();
    key(one) == key(other) || others.any(|edition| editions.contains(&edition))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Form,
    Condition,
    Printing,
    Language,
}
const KINDS: [Kind; 4] = [Kind::Form, Kind::Condition, Kind::Printing, Kind::Language];

impl Kind {
    /// The names a dimension of this kind goes by.
    fn names(self) -> &'static [&'static str] {
        match self {
            Self::Form => &["form", "productform"],
            Self::Condition => &["condition"],
            Self::Printing => &["printing", "finish"],
            Self::Language => &["language"],
        }
    }

    fn question(self) -> &'static str {
        match self {
            Self::Form => "choose-form",
            Self::Condition => "choose-condition",
            Self::Printing => "choose-printing",
            Self::Language => "choose-language",
        }
    }

    fn exclusion(self) -> Resolution {
        Excluded(match self {
            Self::Form | Self::Condition => "condition-not-in-catalog",
            Self::Printing => "printing-not-in-catalog",
            Self::Language => "language-not-in-catalog",
        })
    }

    fn dimensions(self, schema: Option<&Schema>) -> Vec<&Dimension> {
        let named = |name: &str| self.names().contains(&key(name).as_str());
        let dimensions = schema.map_or(&[][..], |schema| &schema.dimensions);
        dimensions
            .iter()
            .filter(|dimension| named(&dimension.name) || named(&dimension.id))
            .collect()
    }

    /// The options, of those given, that the facts may mean.
    fn named<'a>(self, options: impl IntoIterator<Item = &'a Opt>, facts: &Facts) -> Vec<String> {
        let keys = match self {
            Self::Form if !option_keys(&facts.condition, CONDITIONS).is_empty() => {
                vec!["raw", "graded"]
            }
            Self::Form if sealed(&facts.condition) => vec!["unopened"],
            Self::Form => Vec::new(),
            Self::Condition => option_keys(&facts.condition, CONDITIONS),
            Self::Printing => option_keys(&facts.printing, PRINTINGS),
            Self::Language => language_code(&facts.language)
                .into_iter()
                .chain(option_keys(&facts.language, LANGUAGES))
                .collect(),
        };
        let keys: Vec<String> = keys.into_iter().map(key).collect();
        options
            .into_iter()
            .filter(|option| keys.contains(&key(&option.code)))
            .map(|option| option.id.clone())
            .collect()
    }

    /// Whether the facts fit an item that has no dimension of this kind.
    fn without_dimension(self, facts: &Facts, target: &Target) -> Fit {
        let fits = match self {
            Self::Form => true,
            Self::Condition => sealed(&facts.condition),
            Self::Printing => return printing_fit(facts, target.variant.as_deref()),
            Self::Language => {
                let item = js::trim(&target.language).to_lowercase();
                language_code(&facts.language) == Some(item.as_str())
            }
        };
        if fits { Fit::Fits } else { Fit::Excluded }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fit {
    Fits,
    Ask,
    Excluded,
}

/// A condition that carries no distinction on an item without that dimension.
fn sealed(condition: &str) -> bool {
    ["sealed", "unopened"].contains(&key(condition).as_str())
}

/// `printingWithoutDimension`.
fn printing_fit(facts: &Facts, variant: Option<&str>) -> Fit {
    let named = option_keys(&facts.printing, PRINTINGS);
    let fits = match proven_printings(variant) {
        Some(proven) => proven.iter().any(|printing| named.contains(printing)),
        None if sealed(&facts.condition) => {
            ["normal", "sealed"].contains(&key(&facts.printing).as_str())
        }
        None if !named.is_empty() => return Fit::Ask,
        None => false,
    };
    if fits { Fit::Fits } else { Fit::Excluded }
}

/// `unsupportedFact`: every fact is checked before anything is asked.
fn unsupported(facts: &Facts, target: &Target) -> Option<Resolution> {
    KINDS.into_iter().find_map(|kind| {
        let dimensions = kind.dimensions(target.schema.as_ref());
        if kind == Kind::Form && dimensions.len() > 1 {
            return Some(CONFLICT);
        }
        let fits = if dimensions.is_empty() {
            kind.without_dimension(facts, target) != Fit::Excluded
        } else {
            let mut dimensions = dimensions.iter();
            dimensions.all(|dimension| !kind.named(&dimension.allowed, facts).is_empty())
        };
        (!fits).then(|| kind.exclusion())
    })
}

/// Resolves a SKU's facts against the item they point to. `seller` is what its
/// seller chose, none for a SKU matched again, and `listing` the card number on the
/// seller's listing.
pub fn resolve(
    facts: &Facts,
    target: Option<&Target>,
    seller: &[Choice],
    form: &Form,
    listing: Option<&str>,
) -> Resolution {
    let Some(target) = target.filter(|target| target.active) else {
        return NOT_IN_CATALOG;
    };
    let mapped = target.product_item.as_ref();
    if target.exact.is_some() && mapped.is_some_and(|item| *item != target.item)
        || !same_number(listing, target.number.as_deref())
    {
        return CONFLICT;
    }
    if let Some(unsupported) = unsupported(facts, target) {
        return unsupported;
    }
    let printed = Printed {
        blueprint: target.blueprint.as_deref(),
        language: &target.language,
        number: target.number.as_deref(),
    };
    let proves_edition =
        !target.holds_other_printing && proves_only_edition(printed, listing, &facts.printing);
    let mut settled_by_card = false;
    let schema = target.schema.as_ref();
    let mut selected: Vec<Choice> = Vec::new();
    let mut evidence = None;
    for kind in KINDS {
        let dimensions = kind.dimensions(schema);
        let is_open = dimensions.is_empty() && kind.without_dimension(facts, target) == Fit::Ask;
        settled_by_card |= is_open && proves_edition;
        if is_open && !proves_edition {
            let confirmation = Choice {
                dimension: PRINTING_CONFIRMATION.to_owned(),
                option: confirmation(&facts.printing),
            };
            if !seller.contains(&confirmation) {
                return NeedsYou {
                    question: kind.question(),
                    dimension: confirmation.dimension,
                    options: vec![confirmation.option],
                    selected,
                    raw: None,
                };
            }
        }
        for dimension in dimensions {
            // One an earlier choice switched off is neither asked nor filled.
            if !dimension.active(&selected) {
                continue;
            }
            let possible = schema
                .into_iter()
                .flat_map(|schema| schema.possible(dimension, &selected));
            let options = kind.named(possible, facts);
            if options.is_empty() {
                return kind.exclusion();
            }
            let mut exact = target.exact.iter().flatten();
            let referenced = exact.find(|choice| choice.dimension == dimension.id);
            if referenced.is_some_and(|choice| !options.contains(&choice.option)) {
                return CONFLICT;
            }
            // The seller chooses only where the facts leave more than one option, and what form
            // the card has.
            let mut sellers = seller.iter();
            let answer = sellers.find(|choice| choice.dimension == dimension.id);
            let answer = answer.filter(|choice| options.contains(&choice.option));
            let ask = |question, selected, raw| NeedsYou {
                question,
                dimension: dimension.id.clone(),
                options: options.clone(),
                selected,
                raw,
            };
            let option = if let (Kind::Form, Some(answer)) = (kind, answer) {
                evidence = Some(json!({ "source": "seller-answer" }));
                answer.option.clone()
            } else if kind == Kind::Form {
                if form.may_be_slab {
                    return ask(kind.question(), selected, None);
                }
                let raw = dimension
                    .allowed
                    .iter()
                    .find(|option| key(&option.code) == "raw" && options.contains(&option.id));
                let Some(statement) = &form.raw else {
                    // A card that settles its own printing is matched then from what it is then.
                    let raw = raw.filter(|_| !proves_edition);
                    let raw = raw.and_then(|_| if_raw(facts, target, seller, listing));
                    return ask("confirm-raw-listings", selected, raw);
                };
                let Some(raw) = raw else {
                    return kind.exclusion();
                };
                evidence = Some(json!({
                    "source": "seller-confirmed-raw",
                    "assertion": statement.assertion,
                    "assertedAt": statement.asserted_at,
                    "dimensionId": dimension.id,
                    "optionIds": options,
                }));
                raw.id.clone()
            } else {
                match (options.as_slice(), answer) {
                    ([only], _) => only.clone(),
                    (_, Some(answer)) => {
                        if referenced.is_some_and(|choice| choice.option != answer.option) {
                            return CONFLICT;
                        }
                        answer.option.clone()
                    }
                    _ => return ask(kind.question(), selected, None),
                }
            };
            selected.push(Choice {
                dimension: dimension.id.clone(),
                option,
            });
        }
    }
    // What TCGplayer does not report comes from the exact reference, else from the
    // seller, while the facts leave it in play.
    for choice in target.exact.iter().flatten().chain(seller) {
        let in_play = schema.is_some_and(|schema| {
            schema
                .dimension(&choice.dimension)
                .is_some_and(|dimension| {
                    let mut possible = schema.possible(dimension, &selected);
                    dimension.active(&selected) && possible.any(|option| option.id == choice.option)
                })
        });
        if in_play && chosen(&selected, &choice.dimension).is_none() {
            selected.push(choice.clone());
        }
    }
    match product(&target.item, schema, &selected) {
        Some(product) => Matched {
            product,
            evidence,
            settled_by_card,
        },
        None => needs_details(schema, selected),
    }
}

/// The Product the SKU becomes once the seller says their listings are raw.
fn if_raw(
    facts: &Facts,
    target: &Target,
    seller: &[Choice],
    listing: Option<&str>,
) -> Option<Product> {
    let form = Form {
        raw: Some(Statement {
            assertion: "all-raw".into(),
            asserted_at: "1970-01-01T00:00:00.000Z".into(),
        }),
        may_be_slab: false,
    };
    match resolve(facts, Some(target), seller, &form, listing) {
        Matched { product, .. } => Some(product),
        _ => None,
    }
}

fn needs_details(schema: Option<&Schema>, selected: Vec<Choice>) -> Resolution {
    let missing = schema.and_then(|schema| Some((schema, schema.missing(&selected)?)));
    let Some((schema, missing)) = missing else {
        return NOT_IN_CATALOG;
    };
    let options = schema.possible(missing, &selected);
    let options: Vec<_> = options.map(|option| option.id.clone()).collect();
    if options.is_empty() {
        return NOT_IN_CATALOG;
    }
    // A dimension of two kinds may have been chosen twice: its last option stands.
    let stands = |choice: &&Choice| chosen(&selected, &choice.dimension) == Some(&*choice.option);
    let selected = selected.iter().filter(stands).cloned().collect();
    NeedsYou {
        question: "choose-details",
        dimension: missing.id.clone(),
        options,
        selected,
        raw: None,
    }
}

/// `sameCardNumber`: a listing with another card number is another card. A side
/// that is missing or has no digits proves nothing.
pub fn same_number(listing: Option<&str>, item: Option<&str>) -> bool {
    let (Some(listing), Some(item)) = (listing.and_then(number_parts), item.and_then(number_parts))
    else {
        return true;
    };
    listing.0 == item.0
        && match (listing.1, item.1) {
            (Some(listing), Some(item)) => listing == item,
            _ => true,
        }
}

/// A set code's language segment (`LOB-EN001`), which is notation.
const SET_LANGUAGES: [&str; 20] = [
    "-EN", "-EU", "-NA", "-JP", "-JA", "-KR", "-KO", "-DE", "-FR", "-IT", "-SP", "-ES", "-PT",
    "-AE", "-E", "-G", "-F", "-I", "-S", "-P",
];

/// The last digits before any set total, and the collector's letters before them.
fn number_parts(number: &str) -> Option<(String, Option<String>)> {
    let head = number.split('/').next()?.to_uppercase();
    let end = head.rfind(|c: char| c.is_ascii_digit())? + 1;
    let digits = |c: char| c.is_ascii_digit();
    let start = head[..end].trim_end_matches(digits).len();
    let (prefix, digits) = (&head[..start], head[start..end].trim_start_matches('0'));
    if prefix.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    let open = prefix.strip_suffix('-').unwrap_or(prefix);
    let mut languages = SET_LANGUAGES.iter();
    let without = languages.find_map(|language| open.strip_suffix(language));
    let prefix = without.unwrap_or(prefix);
    let plain = |c: &char| c.is_ascii_uppercase() || c.is_ascii_digit();
    let prefix: String = prefix.chars().filter(plain).collect();
    let digits = if digits.is_empty() { "0" } else { digits };
    let lettered = prefix.contains(|c: char| c.is_ascii_uppercase());
    Some((digits.to_owned(), lettered.then_some(prefix)))
}

/// A question's raw Product as a link keeps it.
pub fn candidate_json(product: &Product) -> Value {
    json!({ "productId": product.id, "selectedOptions": choices_json(&product.choices) })
}

//! What an order says a card is when it is not linked to anything the seller
//! stocks here (`readSkuNames` and `describeUnlinkedLine`).
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const CONDITIONS: [&str; 5] = [
    "near mint",
    "lightly played",
    "moderately played",
    "heavily played",
    "damaged",
];
const LARGE: [&str; 3] = ["oversize", "oversized", "jumbo"];

/// What the seller's own TCGplayer export calls a SKU, or the listing it is
/// linked to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SkuName {
    pub title: Option<String>,
    pub set: Option<String>,
    pub number: Option<String>,
    pub condition: Option<String>,
    /// The seller's own words for one particular item.
    pub own_title: Option<String>,
}

impl SkuName {
    pub fn new(columns: Option<&Value>, linked: Option<String>) -> Self {
        let column = |name: &str| {
            let text = columns?.get(name)?.as_str()?;
            Some(js::trim(text))
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        Self {
            title: column("Product Name").or(linked),
            set: column("Set Name"),
            number: column("Number"),
            condition: column("Condition"),
            own_title: column("Title"),
        }
    }

    /// An empty title names nothing.
    pub fn named(&self) -> bool {
        self.title.as_ref().is_some_and(|title| !title.is_empty())
    }

    /// The line's `itemTitle` and `listing`.
    pub fn describe(&self) -> (String, Value) {
        let words = [&self.title, &self.set, &self.number];
        let words: Vec<&str> = words.into_iter().filter_map(|w| w.as_deref()).collect();
        let listing = json!({ "condition": self.condition, "singleCard": self.single_card() });
        (words.join(" \u{b7} "), listing)
    }

    /// Whether the listing sells one card of ordinary size. TCGplayer grades and
    /// numbers cards and nothing else. An item the seller named or photographed
    /// may be a graded slab, so its size is not known.
    fn single_card(&self) -> bool {
        let condition = self.condition.as_deref().unwrap_or_default();
        let large = |text: &Option<String>| {
            let text = text.as_deref().unwrap_or_default();
            text.split(|c: char| !word(c))
                .any(|w| LARGE.iter().any(|large| w.eq_ignore_ascii_case(large)))
        };
        self.number.is_some()
            && self.own_title.is_none()
            && CONDITIONS.iter().any(|name| begins(condition, name))
            && !large(&self.title)
            && !large(&self.set)
    }
}

/// `\w`.
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `/^name\b/i`.
fn begins(text: &str, name: &str) -> bool {
    text.get(..name.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(name))
        && !text[name.len()..].starts_with(word)
}

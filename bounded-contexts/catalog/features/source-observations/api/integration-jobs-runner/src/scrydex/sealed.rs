//! Sealed products as Scrydex sends them, and the form their names say.
use super::{expansion, inner, kept, pictures};
use crate::mapping::said;
use chase_sets_projection_runner::js;
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

/// `sanitizeScrydexSealedProduct`
pub fn product(sent: &Value) -> Map<String, Value> {
    let record = inner(sent, &["data", "result", "item", "record"]).unwrap_or(sent);
    let nested = ["sealedProduct", "sealed_product", "product"].iter();
    let mut nested = nested.filter_map(|member| record.get(member));
    let record = nested.find(|nested| nested.is_object()).unwrap_or(record);
    // The first of these that is there counts, also where it says nothing.
    let first = |members: &[&str]| {
        let mut values = members.iter().filter_map(|member| record.get(member));
        said(values.find(|value| !value.is_null()))
    };
    let set = expansion(&record["expansion"]);
    let kind = first(&["type", "product_type", "productType"]);
    let name = first(&["name", "title", "product_name", "productName"]).or_else(|| {
        let names = ["name", "code", "id"].iter();
        let set = names
            .filter_map(|member| set.get(member)?.as_str())
            .next()?;
        Some(format!("{set} {}", kind.as_ref()?))
    });
    let id = first(&[
        "id",
        "sealed_product_id",
        "sealedProductId",
        "product_id",
        "productId",
    ]);
    let language = first(&["language_code", "languageCode"]);
    let pictures = pictures(record.get("images"));
    let mut product = Map::new();
    for (member, text) in [("id", id), ("name", name), ("type", kind)] {
        product.extend(text.map(|text| (member.to_owned(), text.into())));
    }
    if !pictures.is_empty() {
        product.insert("imageUrls".into(), pictures.into());
    }
    product.extend(kept(record, &["language"]));
    product.extend(language.map(|text| ("language_code".to_owned(), text.into())));
    product.insert("expansion".into(), set);
    product
}

/// `sealedProductFormFromName`, where a bundle has no size of its own.
pub fn form(name: &str) -> &'static str {
    let name = js::trim(name).to_lowercase();
    let form = FORMS.iter().find(|(pattern, _)| pattern.is_match(&name));
    form.map_or(ANY, |(_, form)| form)
}

const ANY: &str = "sealed-product";

/// The first that fits a name says its form.
static FORMS: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    [
        (r"<cases?>", ANY),
        (
            r"<of (?:[2-9]|[0-9]{2,})>|<(?:[2-9]|[0-9]{2,})x>|<x ?(?:[2-9]|[0-9]{2,})>|<(?:[2-9]|[0-9]{2,}|two|three|four|five|six|ten|twelve|double|twin|triple)[- ]?(?:count|ct|pack|pk|pcs?|pieces?)>",
            ANY,
        ),
        (
            r"<(?:commander masters|double masters 2022)>_*<collector booster>|<foundations>_*<commander deck>|<bloomburrow>_*<starter kit>|<2023>_*<starter kit>|<starter kit>_*<2023>",
            ANY,
        ),
        (
            r"<jumpstart>|<(?:beyond|epilogue|jumbo|mini|half) booster>",
            ANY,
        ),
        (r"<collector booster (?:box|display)>", "collector-booster-box"),
        (r"<booster (?:box|display)>", "booster-box"),
        (r"<(?:displays?|box(?:es)?|packs)>", ANY),
        (
            r"<blisters?>|<(?:two|2)-player>|<collector['\u{2019}]s edition>",
            ANY,
        ),
        (r"<bundle>", ANY),
        (r"<booster pack>", "booster-pack"),
        (r"<illumineer['\u{2019}]s trove>", "trove"),
        (r"<gift set>", "gift-set"),
        (r"<starter kit>", "starter-kit"),
        (r"<commander deck>", "commander-deck"),
        (r"<theme deck>", "theme-deck"),
        (r"<starter deck>", "starter-deck"),
    ]
    .map(|(pattern, form)| {
        // `<` and `>` stand for the edge of a word as JavaScript sees it, and `_` for any sign of
        // one line.
        let pattern = pattern
            .replace(['<', '>'], r"(?-u:\b)")
            .replace('_', r"[^\n\r\u{2028}\u{2029}]");
        (Regex::new(&pattern).expect("a pattern of our own"), form)
    })
    .into()
});

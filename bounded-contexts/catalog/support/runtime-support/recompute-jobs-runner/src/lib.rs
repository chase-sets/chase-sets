//! Catalog's scheduled jobs that work something out again from the rows other
//! projections keep, and publish it where it changed. See the README for what they do
//! not cover.
pub mod aliases;
pub mod identities;
pub mod measures;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_catalog_item_runner::text::normalize_locale;
use chase_sets_projection_runner::js;

/// `text.slice(0, units)`, which counts UTF-16 units. It never ends in half a character.
pub(crate) fn cut(text: &str, units: usize) -> &str {
    let mut left = units;
    let end = text.char_indices().find(|(_, character)| {
        let fits = character.len_utf16() <= left;
        left = left.saturating_sub(character.len_utf16());
        !fits
    });
    end.map_or(text, |(at, _)| &text[..at])
}
/// `normalizeLocaleCode`, or why it refuses.
pub(crate) fn language(code: &str) -> Result<String, &'static str> {
    let code = js::trim(code);
    if code.is_empty() {
        return Err("Locale codes are required.");
    }
    if code.eq_ignore_ascii_case("jp") {
        return Err("Use the BCP 47 language code \"ja\" for Japanese.");
    }
    let normal = code.is_ascii().then(|| normalize_locale(code)).flatten();
    normal.ok_or("Locale codes must be valid BCP 47 language tags.")
}

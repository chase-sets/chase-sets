//! The option values a stored product summary names, as a person reads them.
//!
//! A summary is written once, when the listing, line or offer is, and some hold Catalog's option
//! codes instead of its labels. Every page reads its options here, so a code is never shown.

/// A Catalog option code's label (`catalog/features/dimensions/api/seed.ts`), or the value as it
/// was written: a label, or an option this list does not know.
fn label(value: &str) -> &str {
    match value {
        "raw" => "Raw",
        "graded" => "Graded",
        "pristine" => "Pristine",
        "mint" => "Mint",
        "near-mint" => "Near Mint",
        "excellent" => "Excellent",
        "good" => "Good",
        "poor" => "Poor",
        "damaged" => "Damaged",
        "psa" => "PSA",
        "bgs" => "BGS",
        "cgc" => "CGC",
        "sgc" => "SGC",
        "ace" => "ACE",
        "tag" => "TAG",
        "pristine-10" => "Pristine 10",
        "gem-mint-10" => "Gem Mint 10",
        "mint-9.5" => "Mint 9.5",
        "mint-9" => "Mint 9",
        "nm-mt-8.5" => "NM-MT 8.5",
        "nm-mt-8" => "NM-MT 8",
        "nm-7" => "NM 7",
        "ex-6" => "EX 6",
        "ex-5" => "EX 5",
        "vg-4" => "VG 4",
        "good-3" => "Good 3",
        "good-2" => "Good 2",
        "poor-1" => "Poor 1",
        other => other,
    }
}

/// The option values a product summary names (`productOptionsFromSummary`): "Form: Raw |
/// Condition: near-mint" is Raw and Near Mint.
pub(crate) fn options(summary: Option<&str>) -> Vec<&str> {
    summary
        .unwrap_or("")
        .split(['|', '/', ',', '\u{2022}'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|part| match part.split_once(':') {
            Some((_, value)) if !value.trim().is_empty() => label(value.trim()),
            _ => label(part),
        })
        .collect()
}

/// Those options in one line of text, or none when the summary names none.
pub(crate) fn options_text(summary: Option<&str>) -> Option<String> {
    let options = options(summary);
    (!options.is_empty()).then(|| options.join(" \u{b7} "))
}

#[cfg(test)]
mod tests {
    use super::{label, options, options_text};

    #[test]
    fn a_summary_reads_as_labels_whichever_way_it_was_stored() {
        assert_eq!(options(Some("Form: graded | Grading Company: psa | Grade: nm-mt-8")), ["Graded", "PSA", "NM-MT 8"]);
        assert_eq!(options(Some("Form: Raw | Condition: Near Mint")), ["Raw", "Near Mint"]);
        assert_eq!(options(Some("sealed / 24 packs")), ["sealed", "24 packs"], "an unknown value stays as written");
        assert!(options(None).is_empty() && options(Some(" | ")).is_empty());
        assert_eq!(options_text(Some("Form: graded | Grade: mint-9.5")).as_deref(), Some("Graded \u{b7} Mint 9.5"));
        assert_eq!(options_text(Some(" ")), None);
    }

    /// Catalog's own list, so a code it adds or renames is not shown raw.
    #[test]
    fn every_catalog_option_code_has_its_label() {
        let seed = include_str!("../../../../../bounded-contexts/catalog/features/dimensions/api/seed.ts");
        let quoted = |line: &'static str, key: &str| {
            line.trim().strip_prefix(key).and_then(|v| v.trim().strip_prefix('"')).and_then(|v| v.split('"').next())
        };
        let mut code = None;
        let mut seen = 0;
        for line in seed.lines() {
            if let Some(found) = quoted(line, "code:") {
                code = Some(found);
            } else if let Some(written) = quoted(line, "label:") {
                if let Some(code) = code.take() {
                    assert_eq!(label(code), written, "{code}");
                    seen += 1;
                }
            }
        }
        assert!(seen >= 28, "read {seen} options from Catalog's seed");
    }
}

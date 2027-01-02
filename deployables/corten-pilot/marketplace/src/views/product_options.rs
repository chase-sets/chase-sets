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
        "rcg" => "RCG",
        "bccg" => "BCCG",
        "ags" => "AGS",
        "fcg" => "FCG",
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
        "crown-jewel-10" => "Crown Jewel 10",
        "legendary-10" => "Legendary 10",
        other => other,
    }
}

/// The full name of a grading company that few buyers know by its letters, or that another
/// company's letters are easily taken for. None for the rest.
pub(crate) fn grader_name(company: &str) -> Option<&'static str> {
    match company {
        "RCG" => Some("Revolution Card Grading"),
        "BCCG" => Some("Beckett Collectors Club Grading"),
        "AGS" => Some("Automated Grading Systems"),
        "FCG" => Some("Forensic Card Grading"),
        _ => None,
    }
}

/// The option values a product summary names (`productOptionsFromSummary`): "Form: Raw |
/// Condition: near-mint" is Raw and Near Mint.
pub(crate) fn options(summary: Option<&str>) -> Vec<&str> {
    named_options(summary).into_iter().map(|(_, value)| value).collect()
}

/// Those options in one line of text, or none when the summary names none.
pub(crate) fn options_text(summary: Option<&str>) -> Option<String> {
    let options = options(summary);
    (!options.is_empty()).then(|| options.join(" \u{b7} "))
}

/// Those options with what each is, when the summary says it: "Form: Raw" is Raw, a Form.
pub(crate) fn named_options(summary: Option<&str>) -> Vec<(Option<&str>, &str)> {
    let parts = summary.unwrap_or("").split(['|', '/', ',', '\u{2022}']).map(str::trim).filter(|s| !s.is_empty());
    parts
        .map(|part| match part.split_once(':') {
            Some((name, value)) if !value.trim().is_empty() => {
                (Some(name.trim()).filter(|name| !name.is_empty()), label(value.trim()))
            }
            _ => (None, label(part)),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{grader_name, label, named_options, options, options_text};

    #[test]
    fn a_summary_reads_as_labels_whichever_way_it_was_stored() {
        assert_eq!(options(Some("Form: graded | Grading Company: psa | Grade: nm-mt-8")), ["Graded", "PSA", "NM-MT 8"]);
        assert_eq!(options(Some("Form: Raw | Condition: Near Mint")), ["Raw", "Near Mint"]);
        assert_eq!(options(Some("sealed / 24 packs")), ["sealed", "24 packs"], "an unknown value stays as written");
        assert!(options(None).is_empty() && options(Some(" | ")).is_empty());
        assert_eq!(options_text(Some("Form: graded | Grade: mint-9.5")).as_deref(), Some("Graded \u{b7} Mint 9.5"));
        assert_eq!(options_text(Some(" ")), None);
        let named = named_options(Some("Form: raw | Condition: near-mint | 24 packs"));
        assert_eq!(named, [(Some("Form"), "Raw"), (Some("Condition"), "Near Mint"), (None, "24 packs")]);
    }

    #[test]
    fn a_company_taken_for_another_has_its_full_name() {
        assert_eq!(grader_name("BCCG"), Some("Beckett Collectors Club Grading"));
        assert_eq!((grader_name("BGS"), grader_name("PSA"), grader_name("")), (None, None, None));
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
            } else if let Some(written) = quoted(line, "label:")
                && let Some(code) = code.take()
            {
                assert_eq!(label(code), written, "{code}");
                seen += 1;
            }
        }
        assert!(seen >= 53, "read {seen} options from Catalog's seed");
    }
}

//! The editions of a release, which collectors complete as sets of their own: `set-editions.ts`.
use serde::{Deserialize, Serialize};

const SET_PRINTINGS: &str = r#"SELECT printing ->> 'value' AS value, btrim(printing ->> 'valueLabel') AS label, count(*)::int AS items
     FROM (
       SELECT jsonb_path_query_first(field_filter_values, 'strict $[*] ? (@.fieldId == "fld_seed_card_variant")', '{}', true) AS printing
       FROM discovery_search_items
       WHERE status = 'active'
         AND discovery_search_facet_tokens(reference_filter_values, 'typeKey', 'referenceId') && $1::text[]
     ) AS item
     WHERE btrim(printing ->> 'value') <> '' AND printing ->> 'valueLabel' IS NOT NULL
     GROUP BY 1, 2
     ORDER BY 1, 2"#;
const CARD_VARIANT: &str = "fld_seed_card_variant";
/// The editions in the order they were printed, each by Catalog's words for its items' printing.
const EDITIONS: [(&str, &str, &[&str]); 4] = [
    ("1st-edition", "1st Edition", &["1st Edition"]),
    (
        "shadowless",
        "Shadowless",
        &["Shadowless", "Shadowless - Red Cheeks"],
    ),
    (
        "unlimited",
        "Unlimited",
        &["Standard Set", "Standard Set Foil"],
    ),
    ("1999-2000", "1999-2000 Print", &["1999-2000 Print"]),
];
const ONLY_EDITION: &str = "unlimited";

/// How many active items of a set there are of each printing.
#[derive(Debug)]
pub struct SetPrintings<'a> {
    pub type_key: &'a str,
    pub reference_id: &'a str,
}

impl SetPrintings<'_> {
    pub const fn statement(&self) -> &'static str {
        SET_PRINTINGS
    }

    /// `facetToken`: a type key is plain text, so its bytes are its length. The index has each record's id in
    /// lower case, as a search for it asks.
    pub fn tokens(&self) -> [String; 1] {
        let (key, id) = (self.type_key, self.reference_id.trim().to_lowercase());
        [format!("{}:{key}{id}", key.len())]
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct PrintingCount {
    pub value: String,
    pub label: String,
    pub items: usize,
}

/// One edition of a release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SetEdition {
    pub key: &'static str,
    pub name: &'static str,
    pub item_count: usize,
    /// The Field and its values that a search for the edition's items filters by.
    pub field_id: &'static str,
    pub field_values: Vec<String>,
}

/// Catalog calls an unlimited card by its finish alone, so a release without another edition has none.
pub(crate) fn of(rows: &[PrintingCount]) -> Vec<SetEdition> {
    let editions = EDITIONS.iter().filter_map(|(key, name, printings)| {
        let own = rows.iter();
        let own: Vec<_> = own
            .filter(|row| printings.contains(&row.label.as_str()))
            .collect();
        let mut field_values: Vec<String> = Vec::new();
        for row in &own {
            if !field_values.contains(&row.value) {
                field_values.push(row.value.clone());
            }
        }
        (!own.is_empty()).then(|| SetEdition {
            key,
            name,
            item_count: own.iter().map(|row| row.items).sum(),
            field_id: CARD_VARIANT,
            field_values,
        })
    });
    let editions: Vec<_> = editions.collect();
    if editions.iter().all(|of| of.key == ONLY_EDITION) {
        return Vec::new();
    }
    editions
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_statement_is_the_incumbents() {
        let incumbent = include_str!("../../set-editions.ts");
        let id = "${catalogSeedIds.fields.cardVariant}";
        assert!(incumbent.contains(&SET_PRINTINGS.replace(CARD_VARIANT, id)));
        for (key, name, printings) in EDITIONS {
            let printings: Vec<_> = printings.iter().map(|of| format!("\"{of}\"")).collect();
            let printings = printings.join(", ");
            let line = format!("{{ key: \"{key}\", name: \"{name}\", printings: [{printings}] }},");
            assert!(incumbent.contains(&line), "{line}");
        }
    }

    #[test]
    fn a_record_is_looked_for_as_the_index_has_its_id() {
        let of = |reference_id| SetPrintings {
            type_key: "expansion",
            reference_id,
        };
        assert_eq!(of("ref_01HZX").tokens(), ["9:expansionref_01hzx"]);
    }

    #[test]
    fn a_release_with_one_edition_has_none() {
        let row = |label: &str, items| PrintingCount {
            value: label.to_lowercase(),
            label: label.into(),
            items,
        };
        let plain = [row("Standard Set", 60), row("Standard Set Foil", 16)];
        assert!(of(&plain).is_empty());
        assert!(of(&[row("Parallel Set - Reverse Foil", 3)]).is_empty());
        let mut all = plain.to_vec();
        all.extend([
            row("1st Edition", 102),
            row("Shadowless", 100),
            row("Shadowless - Red Cheeks", 1),
            row("1999-2000 Print", 102),
        ]);
        let told: Vec<_> = of(&all)
            .into_iter()
            .map(|of| (of.key, of.item_count, of.field_values.len()))
            .collect();
        let expected = [
            ("1st-edition", 102, 1),
            ("shadowless", 101, 2),
            ("unlimited", 76, 2),
            ("1999-2000", 102, 1),
        ];
        assert_eq!(told, expected);
    }
}

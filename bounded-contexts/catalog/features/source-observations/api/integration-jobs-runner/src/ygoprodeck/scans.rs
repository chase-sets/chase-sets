//! The scans that YGOJSON names for prints of cards with several artworks: `ygojsonPrintPicture`.
use std::{collections::HashMap, sync::LazyLock};

/// The path of a scan by a print's code and rarity, by the name of its card.
type Scans = HashMap<String, HashMap<String, String>>;

static LISTED: LazyLock<Scans> = LazyLock::new(|| {
    serde_json::from_str(include_str!("ygojson-pictures.json")).expect("the list is JSON")
});

/// The scan of this very print.
pub fn scan(name: &str, code: &str, rarity: &str) -> Option<String> {
    let path = LISTED.get(name)?.get(&format!("{code} {rarity}"))?;
    Some(format!("https://ms.yugipedia.com//{path}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_catalog_bulk_review_jobs_runner::promotion::pictures;

    #[test]
    fn the_list_is_the_incumbents() {
        let read = |text| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let own = read(include_str!("ygojson-pictures.json"));
        let incumbents = include_str!("../../../providers/ygoprodeck/ygojson-pictures.json");
        assert_eq!(own, read(incumbents));
        for path in LISTED.values().flat_map(HashMap::values) {
            let address = format!("https://ms.yugipedia.com//{path}");
            assert!(pictures::is_known("ygoprodeck", &address), "{address}");
        }
    }

    #[test]
    fn only_the_very_print_has_its_scan() {
        let there = "https://ms.yugipedia.com//8/84/DarkMagician-SDY-NA-UR-1E.png";
        let of = |name, code, rarity| scan(name, code, rarity);
        assert_eq!(
            of("Dark Magician", "SDY-006", "Ultra Rare").as_deref(),
            Some(there)
        );
        for (name, code, rarity) in [
            ("dark magician", "SDY-006", "Ultra Rare"),
            ("Dark Magician", "sdy-006", "Ultra Rare"),
            ("Dark Magician", "SDY-006", "Common"),
            ("Dark Magician", "SDY-999", "Ultra Rare"),
            ("Vorse Raider", "SDY-006", "Ultra Rare"),
        ] {
            assert_eq!(of(name, code, rarity), None, "{name} {code} {rarity}");
        }
    }
}

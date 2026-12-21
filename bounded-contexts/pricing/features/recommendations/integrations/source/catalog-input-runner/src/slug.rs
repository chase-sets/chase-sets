//! Pricing's `createPricingCatalogItemSlug` from `slugs.ts`. Pricing keeps
//! its own copy of Discovery's slug algorithm on purpose, so this mirrors
//! that algorithm rather than depending on another context's crate.
use unicode_normalization::UnicodeNormalization;

fn create_slug_base(value: &str) -> String {
    let normalized: String = value
        .nfkd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect();
    let mut slug = String::new();
    let mut separator = false;
    for c in normalized.replace('&', " and ").to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            if separator {
                slug.push('-');
            }
            slug.push(c);
            separator = false;
        } else {
            separator = !slug.is_empty();
        }
    }
    slug
}

/// `createPricingCatalogItemSlug(parts, id)`: the non-empty parts joined
/// with a space, `createSlugBase(...) || "item"`, then `compactIdSuffix(id)`.
pub fn item(parts: &[&str], id: &str) -> String {
    let joined = parts
        .iter()
        .filter(|part| !part.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(" ");
    let base = create_slug_base(&joined);
    let id_label = create_slug_base(id);
    let suffix = id_label[id_label.len().saturating_sub(24)..].trim_start_matches('-');
    format!(
        "{}-{}-{}",
        if base.is_empty() { "item" } else { &base },
        if suffix.is_empty() { "item" } else { suffix },
        id_hash(id)
    )
}

fn id_hash(id: &str) -> String {
    let mut hash: u32 = 0x811c9dc5;
    for c in id.chars() {
        // JS for...of iterates code points, but charCodeAt(0) takes only the first UTF-16 unit.
        hash ^= u32::from(c.encode_utf16(&mut [0; 2])[0]);
        hash = hash.wrapping_mul(0x01000193);
    }

    let alphabet = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut digits = [0; 7]; // A u32 uses at most seven base-36 digits.
    let mut start = digits.len();
    loop {
        start -= 1;
        digits[start] = alphabet[(hash % 36) as usize];
        hash /= 36;
        if hash == 0 {
            return std::str::from_utf8(&digits[start..])
                .expect("base-36 alphabet is ASCII")
                .to_owned();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_incumbent_slug_base_and_item_slug() {
        assert_eq!(unicode_normalization::UNICODE_VERSION, (17, 0, 0));
        // Generated with createSlugBase and createPricingCatalogItemSlug from
        // slugs.ts under Node's Unicode 17.
        for (parts, id, base, expected) in [
            (["", ""], "", "", "item-item-ztntfp"),
            (["---", ""], "!", "", "item-item-a030mk"),
            (
                [
                    "  Caf\u{e9} & \u{ff26}\u{ff4f}\u{ff49}\u{ff4c} Stra\u{df}e  ",
                    "Holo",
                ],
                "cat-01",
                "cafe-and-foil-stra-e-holo",
                "cafe-and-foil-stra-e-holo-cat-01-12on5tt",
            ),
            (
                ["A\u{36f}b\u{370}c", ""],
                "left-abcdefghijklmnopqrstuvw",
                "ab-c",
                "ab-c-abcdefghijklmnopqrstuvw-1mjk7xh",
            ),
            (
                ["me\u{1e83}\u{1aef}x", ""],
                "\u{1f600}",
                "mew-x",
                "mew-x-item-fegh9k",
            ),
            (["\u{1f4e6}", ""], "\u{1f601}", "", "item-item-fegh9k"),
            (
                ["Charizard ex", "Obsidian Flames 125/197"],
                "ci_01JABCDEFGHJKMNPQRSTVWXYZ",
                "charizard-ex-obsidian-flames-125-197",
                "charizard-ex-obsidian-flames-125-197-1jabcdefghjkmnpqrstvwxyz-3ordej",
            ),
            (
                [
                    "\u{feff}\u{c0}\u{b2}\u{ff06}\u{212a}\u{fb03}\u{2079}",
                    "\u{c0}",
                ],
                "\u{1f98a}",
                "a2-and-kffi9-a",
                "a2-and-kffi9-a-item-g8fach",
            ),
        ] {
            let joined = parts
                .iter()
                .filter(|p| !p.is_empty())
                .copied()
                .collect::<Vec<_>>()
                .join(" ");
            assert_eq!(create_slug_base(&joined), base);
            assert_eq!(item(&parts, id), expected);
        }
    }
}

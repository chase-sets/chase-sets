//! Marketplace's `createReviewAccountSlug` from `source-projection.ts`.
//! Marketplace keeps its own copy of Discovery's slug algorithm on purpose, so
//! this mirrors that algorithm rather than depending on another context's
//! crate.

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

/// `createReviewAccountSlug(displayName, accountId)`:
/// `createSlugBase(displayName) || "marketplace"`, then `compactIdSuffix`.
pub fn account(display_name: &str, id: &str) -> String {
    let base = create_slug_base(display_name);
    let id_label = create_slug_base(id);
    let suffix = id_label[id_label.len().saturating_sub(24)..].trim_start_matches('-');
    format!(
        "{}-{}-{}",
        if base.is_empty() {
            "marketplace"
        } else {
            &base
        },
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
    fn matches_incumbent_slug_base_and_identity() {
        assert_eq!(unicode_normalization::UNICODE_VERSION, (17, 0, 0));
        // Generated with createSlugBase and createReviewAccountSlug from
        // source-projection.ts under Node's Unicode 17.
        for (label, id, base, expected) in [
            ("", "", "", "marketplace-item-ztntfp"),
            ("---", "!", "", "marketplace-item-a030mk"),
            (
                "  Caf\u{e9} & \u{ff26}\u{ff4f}\u{ff49}\u{ff4c} Stra\u{df}e  ",
                "cat-01",
                "cafe-and-foil-stra-e",
                "cafe-and-foil-stra-e-cat-01-12on5tt",
            ),
            (
                "A\u{36f}b\u{370}c",
                "left-abcdefghijklmnopqrstuvw",
                "ab-c",
                "ab-c-abcdefghijklmnopqrstuvw-1mjk7xh",
            ),
            (
                "me\u{1e83}\u{1aef}x",
                "\u{1f600}",
                "mew-x",
                "mew-x-item-fegh9k",
            ),
            ("\u{1f4e6}", "\u{1f601}", "", "marketplace-item-fegh9k"),
            (
                "\u{feff}\u{c0}\u{b2}\u{ff06}\u{212a}\u{fb03}\u{2079}",
                "\u{1f98a}",
                "a2-and-kffi9",
                "a2-and-kffi9-item-g8fach",
            ),
            (
                "  A__b-& C   ",
                "Aa-Bb-abcdefghijklmnopqrstuvwxyz",
                "a-b-and-c",
                "a-b-and-c-cdefghijklmnopqrstuvwxyz-1m8pddm",
            ),
        ] {
            assert_eq!(create_slug_base(label), base);
            assert_eq!(account(label, id), expected);
        }
    }
}

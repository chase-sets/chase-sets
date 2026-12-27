//! The TypeScript this crate follows. When one of these parts changes, carry the change over, or see
//! that nothing here depends on it, and then take the hash the failure names.

const GALLERY: &str = include_str!("../../evidence-gallery.ts");
const URLS: &str = include_str!("../../listing-photo-urls.ts");

/// From the one place where a source says `from` to its end.
fn part(source: &str, from: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let (_, rest) = source.split_once(from).unwrap();
    format!("{from}{rest}")
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            GALLERY,
            "export function toPublicListingGallery(",
            0x2071_2703_eda8_f216,
        ),
        (
            URLS,
            "export type ListingPhotoDelivery",
            0x673e_7b02_a896_32c9,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, pin)| {
            let hash = hash(&part(source, from));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

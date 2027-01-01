use chase_sets_channels_ebay_listing_check_runner::sha256;

#[cfg(feature = "native-postgres")]
mod job;
mod listed;
#[cfg(feature = "native-postgres")]
mod pictures;
#[cfg(feature = "native-postgres")]
mod slabs;

const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const PICTURES_TS: &str = include_str!("../../pictures.ts");
const PHOTOS_TS: &str = include_str!("../../../domain/listing-photos.ts");
const SLABS_TS: &str = include_str!("../../../read-model/slab-drafts.ts");

/// The incumbent's rules this crate has its own copy of, each with the digest of its text
/// without line breaks and indentation. One that changes has to be read again, and its
/// change made here.
const RULES: [(&str, &str, &str); 4] = [
    (
        "api/runtime.ts",
        RUNTIME_TS,
        "b5280346c2be25a309e0857afcb1f3fc93789e778761ccf81f2df47ae0f1f0f5",
    ),
    (
        "read-model/slab-drafts.ts",
        SLABS_TS,
        "406bae321b2016b8c41d0d01046012f563462ee0c5b949a0671f8c14ef3b24f6",
    ),
    (
        "api/pictures.ts",
        PICTURES_TS,
        "2ee31f60fe2c8b7f840b91805df07c6d43e63e64bb2a048efe82e455179638d1",
    ),
    (
        "domain/listing-photos.ts",
        PHOTOS_TS,
        "ef5bd0c0b81682be9cca200e3762b693fdbc19d7a33a895ee363f76970efe170",
    ),
];

#[test]
fn the_rules_are_the_incumbents() {
    let changed: Vec<_> = RULES
        .iter()
        .map(|(name, source, digest)| (name, sha256(&flat(source)), digest))
        .filter(|(_, now, digest)| now != *digest)
        .collect();
    assert_eq!(changed, []);
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

use chase_sets_channels_ebay_listing_check_runner::sha256;

#[cfg(feature = "native-postgres")]
mod job;
mod judging;

const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const STOCK_TS: &str = include_str!("../../../domain/listing-stock.ts");

/// The incumbent's rules this crate has its own copy of, each with the digest of its text
/// without line breaks and indentation. One that changes has to be read again, and its
/// change made here.
const RULES: [(&str, &str, &str); 2] = [
    (
        "api/runtime.ts",
        RUNTIME_TS,
        "7ad250df5d3d455f7de883b3001989f4adf4e42e60c815ce6dbe1c26b5f01d6c",
    ),
    (
        "domain/listing-stock.ts",
        STOCK_TS,
        "80487dd507584e6e28ae4b64eb0ff93ce00d8342f4a21e957e873d60fd608408",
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

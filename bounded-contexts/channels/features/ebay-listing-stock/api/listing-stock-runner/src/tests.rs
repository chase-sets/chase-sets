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
        "cf7026f59919ac492134e505e05d9df5d9101a0b7007d6d26549f48594ddab2a",
    ),
    (
        "domain/listing-stock.ts",
        STOCK_TS,
        "2659f8107a34d3711f183c505855452cbb92eaeaf841cc76de77088d041b4930",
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

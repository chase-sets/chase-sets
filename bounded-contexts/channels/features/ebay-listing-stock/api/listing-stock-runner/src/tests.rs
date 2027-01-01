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
        "27df4fe6abbe049e2d866bb2370854c00288d390947789cc822bf81f6c49a317",
    ),
    (
        "domain/listing-stock.ts",
        STOCK_TS,
        "ba874fce07f0d0448620941a48beb4e532008d103e6d543c122edee8115909e4",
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

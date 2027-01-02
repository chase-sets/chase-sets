use chase_sets_channels_ebay_listing_check_runner::sha256;

mod feeding;
mod files;
#[cfg(feature = "native-postgres")]
mod job;
mod judging;

const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const FEED_TS: &str = include_str!("../../feed.ts");
const FILE_TS: &str = include_str!("../../../domain/feed-file.ts");
const LABELS_TS: &str = include_str!("../../../domain/listing-labels.ts");

/// The incumbent's rules this crate has its own copy of, each with the digest of its text
/// without line breaks and indentation. One that changes has to be read again, and its
/// change made here.
const RULES: [(&str, &str, &str); 4] = [
    (
        "api/runtime.ts",
        RUNTIME_TS,
        "ecae8e1d70d5b215312c4125093d8904e5d6b0cf41bff084958ca4629e850ec6",
    ),
    (
        "api/feed.ts",
        FEED_TS,
        "064fa708095faf8bc1cb7828fd97647d77e022abaf321a812291e8c679799d43",
    ),
    (
        "domain/feed-file.ts",
        FILE_TS,
        "d0d0586d299fd410e53a01be3f7387e0e15fcb0fba6524483ab04ce1b9c8aa4c",
    ),
    (
        "domain/listing-labels.ts",
        LABELS_TS,
        "22f076585c231087a65da035e78d2a0d8f01d64b6d390f0c7728623fb13ff210",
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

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
        "459c60c968e7cb0b897bc85b5a8f0cade4d26280be1876b13976864afc16a563",
    ),
    (
        "api/feed.ts",
        FEED_TS,
        "064fa708095faf8bc1cb7828fd97647d77e022abaf321a812291e8c679799d43",
    ),
    (
        "domain/feed-file.ts",
        FILE_TS,
        "f0817103e52ee70fe6ddb4357c4fc291c880f4f4706eb5bb9c8140482efe3242",
    ),
    (
        "domain/listing-labels.ts",
        LABELS_TS,
        "0e6981b2ef0bd77b4a54b1835a3efb32261a4e3e52bf60c3c9315545439a8293",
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

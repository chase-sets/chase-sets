use chase_sets_channels_ebay_listing_check_runner::sha256;

mod comparing;
#[cfg(feature = "native-postgres")]
mod job;

const RUNTIME_TS: &str = include_str!("../../outside-changes.ts");
const DOMAIN_TS: &str = include_str!("../../../domain/outside-changes.ts");
const PROVIDER_TS: &str = include_str!("../../provider.ts");

/// The incumbent's rules this crate has its own copy of, each with the digest of its text
/// without line breaks and indentation. One that changes has to be read again, and its
/// change made here.
#[test]
fn the_rules_are_the_incumbents() {
    let pass = part(
        RUNTIME_TS,
        "/** Looks at the listings of one seller that are due.",
        "/** Null for a connection that is not this seller's eBay. */",
    );
    let unusable = part(RUNTIME_TS, "function unusable(", "function side(");
    let read = part(
        PROVIDER_TS,
        "export async function readEbayListingNow(",
        "function liveOffer(",
    );
    let changed: Vec<_> = [
        (
            "a pass",
            pass,
            "d6a02e874681663fa88b8b9f619ff158cff8a75bf0c202aea56dcab7bbc361d6",
        ),
        (
            "what is unusable",
            unusable,
            "effee9cbfadbdfebab2cf0c8b0d4e94a7585808f3226d71ec0435ea64c61c6e2",
        ),
        (
            "reading an offer",
            read,
            "354943dea0be893f5cab1d1f1d8a0d366fd3e108d1bb80f8534aef6d2dc5a082",
        ),
        (
            "comparing",
            flat(DOMAIN_TS),
            "1c5273aac7433ce3fbd6c3fce00d8b1c894f906740ab8b3d09f7dca6f2ea3ef3",
        ),
    ]
    .into_iter()
    .map(|(name, text, digest)| (name, sha256(&text), digest))
    .filter(|(_, now, digest)| now != digest)
    .collect();
    assert_eq!(changed, []);
}

fn part(source: &str, from: &str, to: &str) -> String {
    let source = flat(source);
    let rest = source.split_once(from).expect(from).1;
    rest.split_once(to).expect(to).0.to_owned()
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

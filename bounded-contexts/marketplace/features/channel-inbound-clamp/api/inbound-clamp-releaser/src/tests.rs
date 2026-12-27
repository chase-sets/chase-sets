use super::*;

const CLAMP: &str = include_str!("../../runtime.ts");
const LISTINGS: &str = include_str!("../../../../listings/api/runtime.ts");
const ATTEMPT: &str = include_str!("../../../../listings/api/listing-attempt.ts");
const RECOVERY: &str = include_str!("../../../../mutation-recovery/domain/contracts.ts");

const RUN: Run<'_> = Run {
    account: "acc_1",
    connection: "chc_1",
    id: "csr_1",
};

/// The events of `lst_1` in order, each named for what follows `marketplace.listing.`.
fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    let fact = |(at, (kind, payload)): (usize, &(&str, Value))| Fact {
        id: format!("evt_{at}"),
        stream: "marketplace.listing-lst_1".into(),
        version: at as i64 + 1,
        position: at as i64 + 1,
        kind: format!("marketplace.listing.{kind}"),
        payload: payload.clone(),
        recorded_at: "2026-12-01T10:00:00.000Z".into(),
        occurred_at: "2026-12-01T10:00:00.000Z".into(),
        trace_id: None,
    };
    events.iter().enumerate().map(fact).collect()
}

fn created() -> Value {
    json!({
        "listingId": "lst_1", "accountId": "acc_1", "inventoryItemId": "inv_1", "catalogItemId": "cat_1",
        "productId": "cat_1::", "selectedOptions": [], "priceAmount": "10.00", "priceCurrencyCode": "USD",
        "productMeasureSnapshot": { "measureVersion": "pm_1" }, "gradedCard": null, "quantityCap": 2,
        "evidence": [],
    })
}

fn paused(reason: &str) -> Vec<Fact> {
    history(&[
        ("created", created()),
        ("published", json!({})),
        ("paused", json!({ "reason": reason })),
    ])
}

fn holds(history: &[Fact], version: i64) -> bool {
    RUN.holds(history, "lst_1", version).unwrap()
}

/// What `listingAttempt` and `listingAttemptMetadata` give for the keys
/// `channelInboundClampAttemptKey` makes.
#[test]
fn an_attempt_is_the_one_the_incumbent_makes() {
    for (act, version, mutation, ends, fingerprint, request) in [
        (
            Act::Pause,
            3,
            "listing.pause",
            "marketplace.listing.paused",
            "1338a497dfc057c939e0ecd870ee9714d31611a96c5235bfcf3a58639653d6bd",
            "6161b6b264b86a550359def776780a1277abb97bc6ebc875cdc1e4001ee4dca4",
        ),
        (
            Act::Release,
            4,
            "listing.publish",
            "marketplace.listing.published",
            "ab3edd31bf3140e77baa9e371562822e01f2dd3afc2a703138de19e24a5698fc",
            "df0f2559f43c9317ee9e22ffca13cfe407247524730229c51611ec08fb290ec1",
        ),
    ] {
        let attempt = RUN.attempt(act, "lst_1", version);
        assert_eq!(attempt.account, "acc_1");
        assert_eq!(attempt.prefix, format!("mla_{fingerprint}"));
        assert_eq!(attempt.ends, ends);
        let expected = json!({
            "marketplaceAttempt": {
                "schemaVersion": 1,
                "mutationKind": mutation,
                "attemptKeyFingerprint": fingerprint,
                "requestHash": request,
            },
        });
        assert_eq!(attempt.metadata, expected);
    }
    // A listing that moves on is another attempt.
    let other = RUN.attempt(Act::Release, "lst_1", 5);
    assert_ne!(other.prefix, RUN.attempt(Act::Release, "lst_1", 4).prefix);
}

#[test]
fn only_an_attempts_own_events_are_its_receipt() {
    let attempt = RUN.attempt(Act::Release, "lst_1", 4);
    let stamped = Stamped {
        kind: PUBLISHED.into(),
        account: "acc_1".into(),
        metadata: attempt.metadata.clone(),
    };
    assert_eq!(attempt.receipt(&[]), Receipt::Missing);
    assert_eq!(
        attempt.receipt(std::slice::from_ref(&stamped)),
        Receipt::Kept
    );
    let changed = |change: &dyn Fn(&mut Stamped)| {
        let mut other = stamped.clone();
        change(&mut other);
        attempt.receipt(&[stamped.clone(), other])
    };
    assert_eq!(changed(&|_| {}), Receipt::Kept);
    // The one that ends it need not be the last.
    assert_eq!(changed(&|event| event.kind = PAUSED.into()), Receipt::Kept);
    assert_eq!(
        changed(&|event| event.account = "acc_2".into()),
        Receipt::Refused
    );
    assert_eq!(
        changed(&|event| event.metadata = json!({})),
        Receipt::Refused
    );
    for member in ["mutationKind", "attemptKeyFingerprint", "requestHash"] {
        let change =
            |event: &mut Stamped| event.metadata["marketplaceAttempt"][member] = "a".into();
        assert_eq!(changed(&change), Receipt::Refused, "{member}");
    }
    let unended = Stamped {
        kind: PAUSED.into(),
        ..stamped.clone()
    };
    assert_eq!(attempt.receipt(&[unended]), Receipt::Refused);
}

#[test]
fn an_attempt_is_last_when_the_last_event_has_its_id() {
    let attempt = RUN.attempt(Act::Pause, "lst_1", 2);
    let mut history = paused(DARK);
    assert!(!attempt.is_last(&history));
    history[2].id = format!("{}:0", attempt.prefix);
    assert!(attempt.is_last(&history));
    history[2].id = format!("{}0:0", attempt.prefix);
    assert!(!attempt.is_last(&history));
    history[1].id = format!("{}:0", attempt.prefix);
    assert!(!attempt.is_last(&history));
    assert!(!attempt.is_last(&[]));
}

#[test]
fn a_run_holds_only_its_accounts_listing_at_the_version_it_paused() {
    assert!(holds(&paused(DARK), 3));
    assert!(!holds(&paused(DARK), 2));
    assert!(!holds(&paused(DARK), 4));
    assert!(!holds(&paused("seller"), 3));
    assert!(!holds(&paused("inventory-capacity"), 3));
    assert!(!holds(&[], 0));
    // On sale again, though the pause is there.
    let mut again = paused(DARK);
    again.extend(history(&[("published", json!({}))]));
    again[3].version = 4;
    assert!(!holds(&again, 4));
    let other = Run {
        account: "acc_2",
        ..RUN
    };
    assert_eq!(other.holds(&paused(DARK), "lst_1", 3), Ok(false));
    assert_eq!(RUN.holds(&paused(DARK), "lst_2", 3), Ok(false));
    // A history that opens with something else, and one that cannot be folded.
    let mut late = paused(DARK);
    late.remove(0);
    assert!(!holds(&late, 3));
    let broken = history(&[("created", created()), ("unheard-of", json!({}))]);
    assert!(!holds(&broken, 2));
}

#[test]
fn a_listing_of_another_account_is_not_the_runs() {
    let listing = |run: &Run<'_>, history: &[Fact]| run.listing(history, "lst_1").unwrap();
    let own = listing(&RUN, &paused(DARK)).unwrap();
    assert!(own.paused_for(DARK));
    let other = Run {
        account: "acc_2",
        ..RUN
    };
    assert!(listing(&other, &paused(DARK)).is_none());
    assert!(listing(&RUN, &[]).is_none());
}

#[test]
fn a_run_is_over_at_least_one_listing_and_names_each_once() {
    let ids = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
    assert!(RUN.takes(&ids(&["lst_1", "lst_2"])));
    assert!(!RUN.takes(&[]));
    assert!(!RUN.takes(&ids(&["lst_1", "lst_1"])));
    assert!(!RUN.takes(&ids(&["lst_1", ""])));
    // Two units each.
    let faces = |count: usize| "\u{1f600}".repeat(count);
    assert!(RUN.takes(&ids(&[&faces(256)])));
    assert!(!RUN.takes(&ids(&[&faces(257)])));
    let long = "a".repeat(513);
    for run in [
        Run { account: "", ..RUN },
        Run {
            connection: &long,
            ..RUN
        },
        Run { id: &long, ..RUN },
    ] {
        assert!(!run.takes(&ids(&["lst_1"])), "{run:?}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::*;
    let plain = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let incumbent = plain(CLAMP);
    for sql in [CLAMPS, ENGAGED, DROPPED, OWNER, RECOVERY, RELEASED] {
        assert!(incumbent.contains(&plain(sql)), "{sql}");
    }
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let between = |text: &str, from: &str, to: &str| {
        let text = text.replace("\r\n", "\n");
        let after = text.split_once(from).unwrap().1;
        after.split_once(to).unwrap().0.to_owned()
    };
    for (name, text, pin) in [
        (
            "channelInboundClampAttemptKey",
            between(
                CLAMP,
                "export function channelInboundClampAttemptKey(",
                "export function createMarketplaceChannelInboundClampRuntime(",
            ),
            "3fca825e87c485cc3f73943072bf489f9803a662170460fdb6cce20d6fcf6b5c",
        ),
        (
            "markPendingEngaged, pauseOnce, definiteRefusal, heldByClamp, recover and settlePending",
            between(
                CLAMP,
                "async function markPendingEngaged(",
                "async function readCandidates(",
            ),
            "a031c1b753ab97868cc093466a2ffd5725c35e1b5a42c6c6429d7b73a037c723",
        ),
        (
            "assertRequestedListings",
            between(
                CLAMP,
                "async function assertRequestedListings(",
                "async function insertPendingClamp(",
            ),
            "268a468e7011d598dc1e8d7ea6ce75723aab3b93a45090fb244171d14b24c4ea",
        ),
        (
            "validateInput and isBoundedId",
            between(
                CLAMP,
                "function validateInput(",
                "function toPositiveInteger(",
            ),
            "d01ea286f19a002a8c9a33cfe12f27a57dc65ee9a8dfa324599b1b456d37e1b4",
        ),
        (
            "commitCapacityBoundListingCommand",
            between(
                LISTINGS,
                "async function commitCapacityBoundListingCommand(",
                "async function registeredInventoryListingIds(",
            ),
            "8aff34858da175ac6421edee7975430d7c2645d5c2b31f5a734f01da0b1b9e36",
        ),
        (
            "readAuthoritativeListing",
            between(
                LISTINGS,
                "async function readAuthoritativeListing(",
                "const services: MarketplaceListingServices = {",
            ),
            "5cee999c4049b721abbe449ba2c7c132642aba0295c5b7ffe6e08ec4342900a0",
        ),
        (
            "publishListing",
            between(
                LISTINGS,
                "publishListing: async (params, context) => {",
                "pauseListing: async (params, context) => {",
            ),
            "77ba0babedb452db76ac3211afc2f5c78320641651ca2ccc6fa351b4e9baa34f",
        ),
        (
            "listingAttempt, its metadata and its receipt",
            between(
                ATTEMPT,
                "export function listingAttempt(",
                "/** Read-only owner lookup",
            ),
            "42856d4318ac39ac89b4087004ef1b5d4028062cc4e00c37cfa4a64c6869b2c6",
        ),
        (
            "the requests of listing.publish and listing.pause",
            between(
                RECOVERY,
                "export function marketplaceListingCanonicalRequest(",
                "case \"seller.availability\":",
            ),
            "a98df1b7cfe29a85e0ee9d6773cd01d8666671f2748900a4987bd5aebb47f61e",
        ),
    ] {
        let digest = Sha256::digest(text.as_bytes());
        let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(digest, pin, "{name}");
    }
}

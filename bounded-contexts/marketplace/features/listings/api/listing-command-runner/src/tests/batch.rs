//! What a batch of prices records, and what a later send of it finds.
use super::*;
use crate::batch::{Batch, MOST, RECORDED, Recorded};

const BATCH_TS: &str = include_str!("../../../listing-batch.ts");
const POLICY_TS: &str = include_str!("../../../../domain/bulk-price-update-policy.ts");
const LANE_TS: &str =
    include_str!("../../../../../../../../infrastructure/platform-runtime/bulk-append-lane.ts");
const WORDS_TS: &str =
    include_str!("../../../../../../../../contracts/localization/locales/en/marketplace.ts");
const FINGERPRINT: &str = "ee63627c5346c5289561da4d9ccec3638c6edc865393f876c72e6e8191ec72fb";

/// What makes a history unreadable.
type Change<'a> = &'a dyn Fn(&mut Vec<Recorded>);

fn wave() -> Key {
    Key::stringified("bri_wave", &json!(["bulk-reprice-wave", "job_1", 0]))
}

fn batch() -> Batch {
    Batch::new(SELLER, &wave())
}

/// The batch's facts as they are stored, with these entries.
fn stored(facts: &[Vec<Value>]) -> Vec<Recorded> {
    let fact = |(at, entries): (usize, &Vec<Value>)| Recorded {
        version: at as i64 + 1,
        kind: RECORDED.into(),
        account: SELLER.into(),
        payload: batch().facts(entries).remove(0),
        metadata: Batch::metadata(),
    };
    facts.iter().enumerate().map(fact).collect()
}

/// What records `decision` in a batch that has nothing yet.
fn entry(decision: &Decision) -> Value {
    let vector = batch().read(&[]).unwrap();
    vector.entry("lst_1", &priced("12.50"), decision).unwrap()
}

fn done(version: i64, no_op: bool) -> Decision {
    Decision::Succeeded { version, no_op }
}

/// The hashes are those of the incumbent's formula.
#[test]
fn a_batch_is_named_by_its_seller_and_its_id() {
    assert_eq!(
        wave().as_str(),
        "bri_wave_e3c303005e337f7b30d5face1eb0b93d8f75934af2c6bd59"
    );
    let row = json!(["bulk-reprice-row", "job_1", "lst_1", 2]);
    assert_eq!(
        Key::stringified("bri_row", &row).as_str(),
        "bri_row_683dc7ea0e3f0cad1cf01c8fbd66dd78c43b2f31054ec657"
    );
    let stream = batch().stream();
    assert_eq!(
        stream,
        format!("marketplace.listing-batch-v1-{FINGERPRINT}")
    );
}

#[test]
fn a_fact_records_what_became_of_each_price() {
    let attempt = priced("12.50");
    let of = |outcome: &str, version: i64| {
        json!({
            "targetId": "lst_1", "attemptKeyFingerprint": attempt.fingerprint,
            "requestHash": attempt.request, "outcome": outcome, "version": version,
        })
    };
    assert_eq!(entry(&done(3, false)), of("succeeded", 3));
    let mut same = of("succeeded", 2);
    same["noOp"] = json!(true);
    assert_eq!(entry(&done(2, true)), same);
    assert_eq!(entry(&Decision::refused("No.")), of("error", 0));
    assert_eq!(entry(&Decision::Conflict("No.".into())), of("conflict", 0));
    assert_eq!(entry(&Decision::Unknown), of("unknown", 0));

    let entries = vec![of("succeeded", 3); 201];
    let facts = batch().facts(&entries);
    assert_eq!(facts.len(), 2);
    assert_eq!(
        facts[1],
        json!({
            "schemaVersion": 1, "family": "listing.update-price",
            "batchKeyFingerprint": FINGERPRINT, "entries": [of("succeeded", 3)],
        })
    );
    assert!(batch().facts(&[]).is_empty());
}

#[test]
fn a_later_send_finds_what_was_decided_and_decides_only_what_was_not() {
    let attempt = priced("12.50");
    let found = |facts: &[Decision]| {
        let facts: Vec<_> = facts.iter().map(|told| vec![entry(told)]).collect();
        batch().read(&stored(&facts)).unwrap()
    };
    let words = |outcome: &str| format!("The batch already recorded this target as {outcome}.");
    for (told, answer) in [
        (done(3, false), Some(done(3, false))),
        (done(2, true), Some(done(2, true))),
        (
            Decision::refused("No."),
            Some(Decision::Refused(words("error"))),
        ),
        (
            Decision::Conflict("No.".into()),
            Some(Decision::Conflict(words("conflict"))),
        ),
        (Decision::Unknown, None),
    ] {
        assert_eq!(found(&[told]).decided("lst_1", &attempt), answer);
    }

    let vector = found(&[Decision::Unknown, done(3, false)]);
    assert_eq!(vector.version, 2);
    assert_eq!(vector.decided("lst_1", &attempt), Some(done(3, false)));
    assert_eq!(vector.decided("lst_2", &attempt), None);
    // Another price, or the same one by another key.
    let changed = "The batch already recorded a different request for this target.";
    let other = Attempt::price(SELLER, &wave(), &costs("12.50")).unwrap();
    for attempt in [priced("12.51"), other] {
        let answer = vector.decided("lst_1", &attempt);
        assert_eq!(answer, Some(Decision::Conflict(changed.into())));
    }

    // What is recorded already is not recorded again.
    let unknown = found(&[Decision::Unknown]);
    let again = |decision| unknown.entry("lst_1", &attempt, &decision);
    assert_eq!(again(Decision::Unknown), None);
    assert_eq!(again(done(3, false)), Some(entry(&done(3, false))));
}

#[test]
fn a_history_that_no_batch_of_prices_leaves_is_not_read() {
    let good = || stored(&[vec![entry(&done(3, false))], vec![entry(&done(3, false))]]);
    assert!(batch().read(&good()).is_some());
    let bad: &[Change] = &[
        &|facts| facts[1].version = 3,
        &|facts| facts[1].kind = "marketplace.listing.created".into(),
        &|facts| facts[1].account = "acc_other".into(),
        &|facts| facts[1].metadata = json!({}),
        &|facts| facts[1].metadata = json!({"listingBatchOrigin": "prepared"}),
        &|facts| facts[1].payload = json!([]),
        &|facts| facts[1].payload["more"] = json!(1),
        &|facts| facts[1].payload["schemaVersion"] = json!(2),
        &|facts| facts[1].payload["family"] = json!("listing.pause"),
        &|facts| facts[1].payload["batchKeyFingerprint"] = json!("0".repeat(64)),
        &|facts| facts[1].payload["entries"] = json!([]),
        &|facts| facts[1].payload["entries"] = json!(vec![entry(&done(3, false)); 201]),
        // A listing that was decided is decided once, and by one attempt.
        &|facts| facts[1].payload["entries"][0] = entry(&done(4, false)),
        &|facts| {
            facts[0].payload["entries"][0] = entry(&Decision::Unknown);
            facts[1].payload["entries"][0]["attemptKeyFingerprint"] = json!("0".repeat(64));
        },
    ];
    for (at, change) in bad.iter().enumerate() {
        let mut facts = good();
        change(&mut facts);
        assert!(batch().read(&facts).is_none(), "{at}");
    }
    for (name, value) in [
        ("targetId", json!("")),
        ("targetId", json!("l".repeat(513))),
        ("attemptKeyFingerprint", json!("F".repeat(64))),
        ("requestHash", json!("0")),
        ("outcome", json!("done")),
        ("version", json!(-1)),
        ("version", json!(1.5)),
        ("noOp", json!(false)),
        ("noOp", json!(null)),
        ("more", json!(1)),
    ] {
        let mut facts = good();
        facts.truncate(1);
        facts[0].payload["entries"][0][name] = value;
        assert!(batch().read(&facts).is_none(), "{name}");
    }
    let mut many = stored(&vec![vec![entry(&done(3, false))]; MOST]);
    assert!(batch().read(&many).is_some());
    many.push(Recorded {
        version: MOST as i64 + 1,
        ..stored(&[vec![entry(&done(3, false))]]).remove(0)
    });
    assert!(batch().read(&many).is_none());
}

#[test]
fn the_rules_of_a_batch_are_the_incumbent_text() {
    let end = "\n}\n";
    super::pinned(&[
        (
            BATCH_TS,
            "const LISTING_BATCH_FACT",
            "const listingBatchFamilies",
            0x97c8_61b6_967e_1f33,
        ),
        (
            BATCH_TS,
            "const entrySchema",
            "export type ListingBatchEntry",
            0x2971_25c1_ead8_fa0b,
        ),
        (
            BATCH_TS,
            "function batchKeyFingerprint(",
            "export function assertListingBatchId(",
            0x424d_832c_ff3c_bb12,
        ),
        (
            BATCH_TS,
            "function sameEntry(",
            "export async function assertPreparedListingAttempt(",
            0x9681_a35a_a345_d765,
        ),
        (
            BATCH_TS,
            "async function persistVector(",
            end,
            0x3cb6_4931_cdda_aa33,
        ),
        (
            BATCH_TS,
            "export async function runListingBatch<",
            end,
            0xf445_bbb8_0b05_8055,
        ),
        (
            POLICY_TS,
            "export const MARKETPLACE_LISTING_BULK_PRICE_UPDATE_LAUNCH",
            "export class ",
            0xd0ce_3946_66c6_be0b,
        ),
        (
            POLICY_TS,
            "function normalizeBoundedInteger(",
            "export const marketplaceListingBulk",
            0x0cd7_637b_1c66_5b52,
        ),
        (
            LANE_TS,
            "async function prepareBulkAppendItem<",
            "/** Exported for callers",
            0x9820_e565_9c5f_a51f,
        ),
        (
            RUNTIME_TS,
            "function listingBatchFailure(",
            end,
            0xe5ce_00ea_52b6_5cd4,
        ),
        (
            WORDS_TS,
            "  \"marketplace.features.listings.api.listingBatch.target.recorded\"",
            "  \"marketplace.features.listings.api.listingGatePolicyRoute",
            0xeb00_1c41_3c29_cfff,
        ),
    ]);
}

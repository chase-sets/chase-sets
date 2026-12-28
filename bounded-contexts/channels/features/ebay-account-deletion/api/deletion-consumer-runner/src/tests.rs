use crate::postgres::*;

const RUNNER_TS: &str = include_str!("../../consumer-runner.ts");
const CONSUMER_TS: &str = include_str!("../../consumer.ts");
const POLICY_TS: &str = include_str!("../../../domain/policy.ts");
const LEASE_TS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/row-lease.ts");

/// Text without its line breaks and indentation.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn it_claims_and_finds_receipts_as_the_incumbent_does() {
    let consumer = flat(CONSUMER_TS);
    // Only the notices of people who never sold here are left out.
    let (before, rest) = RECEIPTS.split_once("AND EXISTS (").unwrap();
    let (_, after) = rest
        .split_once("record.binding_id=binding.binding_id)))")
        .unwrap();
    let page = flat(&format!("{before}{after}")).replace(
        "notification_id>$1",
        "($1::text IS NULL OR notification_id>$1)",
    );
    for sql in [
        page,
        flat(RECEIPT),
        flat(MATCHES),
        flat(HOLD_ATTEMPTS),
        flat(DROP_ATTEMPTS),
        flat(COMPLETE),
        "await forgetEbaySeller(db, target.binding_id);".into(),
    ] {
        assert!(consumer.contains(&sql), "{sql}");
    }
    for (locked, sql) in [(LOCKED_RECEIPT, RECEIPT), (LOCKED_MATCHES, MATCHES)] {
        assert_eq!(locked, format!("{sql} FOR UPDATE"));
        assert!(consumer.contains(&format!("{} ${{lock ? \"FOR UPDATE\" : \"\"}}", flat(sql))));
    }

    let leases = flat(LEASE_TS);
    let take = TAKE
        .replace("$2::", "$3::")
        .replace("gen_random_uuid()::text", "$2");
    for sql in [&take, EXTEND, GIVE_BACK, EARLIER] {
        let sql = flat(sql).replace("channels_ebay_account_deletion_leases", "${settings.table}");
        assert!(leases.contains(&sql), "{sql}");
    }
    for rule in [
        "table: ebayDeletionConsumerLeaseTable, key: notificationId, ttlMs: consumeLeaseTtlMs, legacySessionLockKey: `ebay-deletion:${notificationId}`,",
        "const consumeLeaseTtlMs = 60_000;",
    ] {
        assert!(consumer.contains(rule), "{rule}");
    }
    assert_eq!(HELD.as_millis(), 60_000);
}

#[test]
fn it_keeps_the_incumbent_schedule_and_list() {
    let schedule = DeletionConsumer::SCHEDULE;
    assert!(schedule.valid());
    let runner = flat(RUNNER_TS);
    for rule in [
        &format!("const name = \"{}\";", schedule.name),
        "const intervalMs = ebayReceiptRetention.sweepSeconds * 1000;",
        "processed += await consumer.consume(notificationId);",
        "if (batch.length < ebayReceiptRetention.batchSize) {",
    ] {
        assert!(runner.contains(rule), "{rule}");
    }
    assert!(POLICY_TS.contains(&format!(
        "{{ retentionSeconds: 2592000, sweepSeconds: 3600, batchSize: {BATCH} }}"
    )));
    // A receipt that takes its longest still ends within the pass: a seller has one
    // binding at each of eBay's two environments.
    let longest = STARTING + 2 * chase_sets_channels_ebay::REVOCATION;
    assert!(longest + STARTING < schedule.pass_timeout);
    assert!(longest < HELD);
}

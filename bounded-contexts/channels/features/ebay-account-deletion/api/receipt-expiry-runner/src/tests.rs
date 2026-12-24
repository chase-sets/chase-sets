use crate::postgres::*;

const RUNNER_TS: &str = include_str!("../../expiry-runner.ts");
const STORE_TS: &str = include_str!("../../../read-model/expiry.ts");
const POLICY_TS: &str = include_str!("../../../domain/policy.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

/// Text without its line breaks and indentation.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn it_runs_the_incumbent_statements_with_its_limits() {
    let store = flat(STORE_TS);
    for sql in [CUTOFF, DELETE, REMAINING] {
        assert!(store.contains(&flat(sql)), "{sql}");
    }
    assert!(store.contains("SET LOCAL statement_timeout = '1000ms'"));
    assert_eq!(ReceiptExpiry::SCHEDULE.statement_seconds.get(), 1);
    assert!(POLICY_TS.contains(&format!(
        "{{ retentionSeconds: 2592000, sweepSeconds: 3600, batchSize: {BATCH} }}"
    )));
}

#[test]
fn it_takes_the_incumbent_schedule_and_completes_only_an_empty_list() {
    let name = ReceiptExpiry::SCHEDULE.name;
    assert!(ReceiptExpiry::SCHEDULE.valid());
    assert!(RUNNER_TS.contains(&format!("name: \"{name}\",")));
    let runner = flat(RUNNER_TS);
    for rule in [
        "const intervalMs = ebayReceiptRetention.sweepSeconds * 500;",
        "sweep = { cutoff: await store.cutoff(), started: quantumStart, deleted: 0 };",
        "const batch = await store.batch(sweep.cutoff);",
        "if (!batch.remaining) { await controlPlane?.recordScheduledRunnerCompleted({",
        "if (batch.deleted === 0) { retryAfter = now() + 1000; break; }",
        "sweep = null; nextStart = 0; retryAfter = 0; throw new Error(",
    ] {
        assert!(runner.contains(rule), "{rule}");
    }
    // Nothing switches it off or gives it another interval.
    assert!(JOBS_TS.contains(
        "createEbayReceiptExpiryRunner(channels.ebayReceiptExpiry, logger, undefined, controlPlane)"
    ));
}

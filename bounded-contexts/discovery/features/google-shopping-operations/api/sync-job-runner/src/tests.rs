use super::*;

const INCUMBENT: &str = include_str!("../../sync-job.ts");

fn ids(ids: &[&str]) -> Vec<String> {
    ids.iter().map(ToString::to_string).collect()
}

#[test]
fn maintenance_names_each_listing_once_with_every_reason_for_it() {
    assert_eq!(maintenance(Mode::Live, &[], &[]), None);
    let job = maintenance(Mode::DryRun, &ids(&["b", "a"]), &ids(&["c", "a"])).unwrap();
    assert_eq!(job.kind, "incremental-sync");
    assert_eq!(
        job.payload,
        json!({
            "mode": "dry-run",
            "batchSize": 3,
            "listingIds": ["b", "a", "c"],
            "reasonsByListingId": {
                "a": ["stale-cleanup", "scheduled-refresh"],
                "b": ["stale-cleanup"],
                "c": ["scheduled-refresh"],
            },
            "requestedByUserId": "usr_discovery_google_shopping_system",
            "requestedForAccountId": "acc_discovery_google_shopping_system",
        })
    );
    assert_eq!(job.progress()["total"], 3);
}

#[test]
fn sizes_are_whole_and_bounded_as_the_incumbent_makes_them() {
    for (given, size) in [
        (0.4, 1),
        (1.9, 1),
        (100.0, 100),
        (500.7, 500),
        (1e9, 500),
        (f64::INFINITY, 100),
        (f64::NAN, 100),
    ] {
        assert_eq!(batch(given), size, "{given}");
    }
    for (given, days) in [
        (0.9, 25),
        (1.9, 1),
        (30.0, 30),
        (f64::INFINITY, 25),
        (1e18, 36_525),
    ] {
        assert_eq!(window(given).as_secs(), days * 86_400, "{given}");
    }
}

#[test]
fn the_incumbent_still_queues_this() {
    for constant in [
        format!("const INCREMENTAL_SYNC_JOB_KIND = \"{INCREMENTAL}\""),
        format!("const DIAGNOSTICS_REFRESH_JOB_KIND = \"{DIAGNOSTICS}\""),
        format!("tenantId: \"{TENANT}\""),
        format!("performedByUserId: \"{USER}\""),
        format!("forAccountId: \"{ACCOUNT}\""),
        format!("reasons: [\"{CLEANUP}\" as const]"),
        format!("reasons: [\"{REFRESH}\" as const]"),
        "const MAX_BATCH_SIZE = 500;".into(),
        "const DEFAULT_BATCH_SIZE = 100;".into(),
        "const DEFAULT_REFRESH_WINDOW_DAYS = 25;".into(),
    ] {
        assert!(INCUMBENT.contains(&constant), "{constant}");
    }
    let words = include_str!("../../../../../../../contracts/localization/locales/en.ts");
    for (key, message) in [
        ("scheduledMaintenanceQueued", MAINTENANCE_QUEUED),
        ("scheduledDiagnosticsQueued", DIAGNOSTICS_QUEUED),
    ] {
        let key = format!("discovery.googleShoppingOperations.sync.{key}");
        assert!(INCUMBENT.contains(&format!("t(\"{key}\")")));
        assert!(words.contains(&format!("\"{key}\": \"{message}\"")));
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_incumbent_still_reads_and_writes_this_way() {
    use crate::postgres::*;
    use chase_sets_projection_runner::postgres::job::Job;

    // These jobs read only the listing of a row the incumbent reads twelve columns of.
    for (action, read) in [("cleanup", STALE), ("refresh", AGING)] {
        let (_, theirs) = INCUMBENT
            .split_once(&format!("`SELECT '{action}' AS action,"))
            .unwrap();
        let theirs = theirs.split('`').next().unwrap();
        let from = "     FROM discovery_google_shopping_feed_rows";
        assert_eq!(
            theirs.split_once(from).unwrap().1,
            read.split_once(from).unwrap().1
        );
    }
    assert!(INCUMBENT.contains(SUBMITTED));

    let store =
        include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
    let named = |sql: &str, table: &str, theirs: &str| sql.replacen(table, theirs, 1);
    let job = named(JOB, "discovery_google_shopping_sync_jobs", "${jobsTable}")
        .replace("'job_' || gen_random_uuid()::text, $1,", "$1, $2,")
        .replace(
            "$2::jsonb, $3::jsonb, $4::jsonb",
            "$3::jsonb, $4::jsonb, $5::jsonb",
        )
        .replace("job_id, created_at, updated_at", "${DURABLE_JOB_COLUMNS}");
    assert!(store.contains(&job));
    // A new job's first event is its only one.
    let (columns, _) = JOB_EVENT.split_once("VALUES").unwrap();
    let events = "discovery_google_shopping_sync_job_events";
    assert!(store.contains(&named(columns, events, "${eventsTable}")));
    assert!(INCUMBENT.contains(&format!("notifyChannel: \"{events}\"")));
    assert!(NOTIFY.contains(&format!("pg_notify('{events}', $1)")));

    let jobs =
        include_str!("../../../../../support/runtime-support/google-shopping-worker-jobs.ts");
    for schedule in [Maintenance::SCHEDULE, Diagnostics::SCHEDULE] {
        assert!(jobs.contains(&format!("\"{}\"", schedule.name)));
        // What was read is queued although both reads took all the time they may.
        assert!(
            Duration::from_secs(2 * u64::from(schedule.statement_seconds.get()))
                < schedule.pass_timeout / 2
        );
    }
}

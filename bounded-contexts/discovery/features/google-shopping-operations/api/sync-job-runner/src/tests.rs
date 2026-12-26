use super::*;

const INCUMBENT: &str = include_str!("../../sync-job.ts");
const PROJECTION: &str = include_str!("../../feed-row-projection.ts");
const WORDS: &str = include_str!("../../../../../../../contracts/localization/locales/en.ts");
#[cfg(feature = "native-postgres")]
const JOBS: &str =
    include_str!("../../../../../support/runtime-support/google-shopping-worker-jobs.ts");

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
fn a_change_keeps_the_reasons_there_are() {
    let stored = json!([
        "price",
        "scheduled-refresh",
        7,
        "manual",
        "stale-cleanup",
        null
    ]);
    assert_eq!(changes(&stored), ["price", "manual"]);
    assert!(changes(&Value::Null).is_empty());
    let theirs: String = CHANGES
        .iter()
        .map(|reason| format!("      \"{reason}\",\n"))
        .collect();
    assert!(PROJECTION.contains(&format!("    [\n{theirs}    ].includes(reason)")));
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
        format!("const FULL_SYNC_JOB_KIND = \"{FULL}\""),
        format!("const INCREMENTAL_SYNC_JOB_KIND = \"{INCREMENTAL}\""),
        format!("const DIAGNOSTICS_REFRESH_JOB_KIND = \"{DIAGNOSTICS}\""),
        format!("tenantId: \"{TENANT}\""),
        format!("performedByUserId: \"{USER}\""),
        format!("forAccountId: \"{ACCOUNT}\""),
        format!("reasons: [\"{CLEANUP}\" as const]"),
        format!("reasons: [\"{REFRESH}\" as const]"),
        format!("message: input.message ?? \"{CHANGES_QUEUED}\""),
        "const MAX_BATCH_SIZE = 500;".into(),
        "const DEFAULT_BATCH_SIZE = 100;".into(),
        "const DEFAULT_REFRESH_WINDOW_DAYS = 25;".into(),
    ] {
        assert!(INCUMBENT.contains(&constant), "{constant}");
    }
    for (key, message) in [
        ("scheduledMaintenanceQueued", MAINTENANCE_QUEUED),
        ("scheduledDiagnosticsQueued", DIAGNOSTICS_QUEUED),
    ] {
        says(key, message);
    }
}

/// Under this key the incumbent has this message.
fn says(key: &str, message: &str) {
    let key = format!("discovery.googleShoppingOperations.sync.{key}");
    assert!(INCUMBENT.contains(&format!("t(\"{key}\")")), "{key}");
    assert!(
        WORDS.contains(&format!("\"{key}\": \"{message}\"")),
        "{key}"
    );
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

    for schedule in [Maintenance::SCHEDULE, Diagnostics::SCHEDULE] {
        assert!(JOBS.contains(&format!("\"{}\"", schedule.name)));
        // What was read is queued although both reads took all the time they may.
        assert!(
            Duration::from_secs(2 * u64::from(schedule.statement_seconds.get()))
                < schedule.pass_timeout / 2
        );
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_incumbents_lanes_still_read_and_write_this_way() {
    use crate::postgres::feed::*;

    for sql in [ALL, SENT, GONE, FAILED, CHECKED, UNCHECKED] {
        assert!(INCUMBENT.contains(&format!("`{sql}`")), "{sql}");
    }
    assert!(PROJECTION.contains(&format!("`{DRAIN}`")));
    assert!(INCUMBENT.contains(&format!(
        "const DEFAULT_INCREMENTAL_BATCH_SIZE = {REQUESTS};"
    )));
    // The incumbent reads more columns.
    for sql in [AFTER, LISTED, SENT_AFTER] {
        let (_, which) = sql.split_once("     FROM ").unwrap();
        assert!(INCUMBENT.contains(&format!("     FROM {which}`")), "{sql}");
    }
    // What its rows say of an error that says nothing.
    for words in [crate::rows::UNSYNCED, crate::rows::UNCHECKED] {
        let unsaid = format!("message: error instanceof Error ? error.message : \"{words}\"");
        assert!(INCUMBENT.contains(&unsaid), "{words}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn changes_wait_only_for_a_job_the_lane_could_take() {
    use crate::postgres::{feed::WAITS, lanes::IncrementalSync};
    use chase_sets_platform_runtime::DurableJobLaneStatements;
    use chase_sets_projection_runner::postgres::lane::Lane;

    let jobs = IncrementalSync::JOBS;
    let lane = DurableJobLaneStatements::new(jobs.jobs, jobs.events, jobs.channel).unwrap();
    // But for the places of its parameters.
    let bare = |sql: &str| sql.replace(|c: char| c.is_whitespace() || c.is_ascii_digit(), "");
    for (takes, to) in [
        (&lane.resume, "AND job_kind = ANY"),
        (&lane.claim, "AND ($3::text[] IS NULL"),
    ] {
        let (_, which) = takes.split_once("WHERE ").unwrap();
        let (which, _) = which.split_once(to).unwrap();
        assert!(bare(WAITS).contains(&bare(which)), "{which}");
    }
    assert!(WAITS.contains(&format!("FROM {}\n", jobs.jobs)));
}

#[cfg(feature = "native-postgres")]
#[test]
fn each_lane_is_the_incumbents_and_has_time_for_its_last_question() {
    use crate::postgres::{feed::READING, lanes::*};
    use chase_sets_google_merchant::LONGEST;
    use chase_sets_projection_runner::postgres::lane::Lane;

    /// The most statements a pass has left once Google answered. Each transaction renews
    /// the claim first, and a job is saved with an event and a notification. So these are
    /// a row the database refuses, the row's failure with its job, and the failure of the
    /// job when that is refused too.
    const WRITES: u32 = (1 + 1) + (1 + 1 + 3) + (1 + 3);

    fn lane<L: Lane>(workflow: &str, kind: &str, key: &str, what: &str) {
        let schedule = L::SCHEDULE;
        assert_eq!(schedule.name, format!("job:{workflow}.lane-1"));
        assert!(JOBS.contains(&format!(
            "workflowName: \"{workflow}\",\n          laneCount: 1"
        )));
        assert_eq!(L::JOBS.kinds, [kind]);
        assert!(INCUMBENT.contains(&format!("notifyChannel: \"{}\"", L::JOBS.channel)));
        says(
            &format!("{key}Processing"),
            &format!("Processing Google Shopping {what}."),
        );
        says(
            &format!("{key}Completed"),
            &format!("Google Shopping {what} completed."),
        );
        assert_eq!(L::FAILED, format!("Google Shopping {what} job failed."));
        assert!(INCUMBENT.contains(&format!("\"{}\"", L::FAILED)));
        // One it asks at the last moment is answered and written down within the pass,
        // whatever the database refuses of that. Neither its slice nor a long read at the
        // start keeps a pass from asking any.
        let statement = Duration::from_secs(schedule.statement_seconds.get().into());
        assert!(ASKING + LONGEST + WRITES * statement < schedule.pass_timeout);
        assert!(L::SLICE < ASKING && READING < ASKING);
    }
    let (full, incremental, diagnostics) = (
        "discovery.google-shopping-full-sync-jobs",
        "discovery.google-shopping-incremental-sync-jobs",
        "discovery.google-shopping-diagnostics-jobs",
    );
    lane::<FullSync>(full, FULL, "full", FULL_SYNC);
    lane::<IncrementalSync>(incremental, INCREMENTAL, "incremental", INCREMENTAL_SYNC);
    lane::<DiagnosticsRefresh>(diagnostics, DIAGNOSTICS, "diagnostics", DIAGNOSTICS_REFRESH);
}

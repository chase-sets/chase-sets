use super::{
    asked::TAKE,
    keeping::{PROPOSALS, PROPOSE, RECORDS, STORE as KEEP},
    reading::{FRESH, LIVE, STALE, STORE, STORED, pages},
    *,
};
use crate::cadence::CADENCES;

const JOBS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
const CADENCE: &str = include_str!("../../../provider-refresh-cadence.ts");
const RUNTIME: &str = include_str!("../../../runtime.ts");
const SCHEDULE: &str = include_str!("../../../refresh-schedule-store.ts");
const PROPOSAL: &str = include_str!("../../../scope-record-proposal-store.ts");
const MATCHER: &str = include_str!("../../../scope-observation-matcher.ts");
const CACHE: &str =
    include_str!("../../../../../source-observations/api/providers/provider-option-query-cache.ts");
const LEDGER: &str =
    include_str!("../../../../../source-observations/api/providers/provider-send-ledger.ts");
const PROFILE: &str = include_str!(
    "../../../../../source-observations/api/providers/provider-integration-profile-store.ts"
);
const CONFIG: &str =
    include_str!("../../../../../../../../infrastructure/platform-runtime/config-schema.ts");

fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Checks that a statement and the incumbent's source have each of these parts. Values
/// are bound as text here.
fn share(ours: &str, theirs: &str, parts: &[&str]) {
    let ours = words(ours).replace("::text::", "::");
    let theirs = words(theirs);
    for part in parts {
        let part = words(part);
        assert!(ours.contains(&part), "ours lacks {part}");
        assert!(theirs.contains(&part), "the incumbent lacks {part}");
    }
}

#[test]
fn the_job_is_the_incumbents_and_leaves_time_to_record() {
    let schedule = ScopeRefresh::SCHEDULE;
    assert!(schedule.valid());
    assert_eq!(schedule.lease(), "job:catalog.provider-scope-refresh");
    assert!(JOBS.contains(&format!("\"{}\"", schedule.name)));
    assert!(READING < KEEPING);
    assert!(KEEPING < schedule.pass_timeout);
}

#[test]
fn options_count_as_the_pages_the_incumbent_reads_them_in() {
    assert!(CACHE.contains("const DEFAULT_PAGE_LIMIT = 50;"));
    assert_eq!(pages(0, false, true), [LIVE]);
    assert_eq!(pages(50, false, true), [LIVE]);
    assert_eq!(pages(51, false, true), [LIVE, FRESH]);
    assert_eq!(pages(1_250, false, true).len(), 25);
    assert_eq!(pages(101, true, true), [STALE, FRESH, FRESH]);
    assert_eq!(pages(51, true, false), [STALE, STALE]);
}

#[test]
fn every_provider_keeps_the_incumbents_cadence() {
    let member = |entry: &str, name: &str| {
        let (_, value) = entry.split_once(&format!("{name}: ")).unwrap();
        value.split_once(',').unwrap().0.to_owned()
    };
    let (_, entries) = CADENCE.split_once("Config[] = [").unwrap();
    let (entries, _) = entries.split_once("];").unwrap();
    let theirs: Vec<_> = entries
        .split("{\n")
        .skip(1)
        .map(|entry| {
            let scheduled = member(entry, "scheduleEnabled");
            assert_ne!(scheduled, member(entry, "manualOnly"));
            let interval = member(entry, "intervalMs");
            let factors = interval.strip_suffix(" * HOUR_MS").unwrap().split(" * ");
            (
                member(entry, "providerKey").trim_matches('"').to_owned(),
                scheduled == "true",
                member(entry, "creditAware") == "true",
                factors
                    .map(|factor| factor.parse::<i64>().unwrap())
                    .product(),
            )
        })
        .collect();
    let ours = CADENCES.map(|(provider, scheduled, credits, hours)| {
        (provider.to_owned(), scheduled, credits, hours)
    });
    assert_eq!(theirs, ours);
}

#[test]
fn turns_are_taken_and_recorded_with_the_incumbents_statements() {
    let due = "WHERE schedule_enabled = true AND manual_only = false AND paused = false
        AND (next_run_at IS NULL OR next_run_at <= $1::timestamptz)";
    let longest = "ORDER BY next_run_at NULLS FIRST, provider_key LIMIT 1";
    let one = format!("SELECT provider_key FROM catalog_provider_refresh_schedule {due} {longest}");
    share(DUE, SCHEDULE, &[&one]);
    share(
        CLAIM,
        SCHEDULE,
        &[
            "UPDATE catalog_provider_refresh_schedule
             SET next_run_at = $1::timestamptz + make_interval(secs => interval_ms / 1000.0),
                 last_run_started_at = $1::timestamptz,
                 updated_at = now()",
            due,
        ],
    );
    // An operator's run takes a turn whatever its state. The interval is the one just stored.
    share(
        &TAKE.replace("interval_ms / 1000.0", "$3 / 1000.0"),
        RUNTIME,
        &["UPDATE catalog_provider_refresh_schedule
             SET next_run_at = $2::timestamptz + make_interval(secs => $3 / 1000.0),
                 last_run_started_at = $2::timestamptz,
                 updated_at = now()
             WHERE provider_key = $1"],
    );
    share(
        RECONCILE,
        SCHEDULE,
        &["ON CONFLICT (provider_key) DO UPDATE SET
         schedule_enabled = EXCLUDED.schedule_enabled,
         manual_only = EXCLUDED.manual_only,
         credit_aware = EXCLUDED.credit_aware,
         interval_ms = EXCLUDED.interval_ms,
         updated_at = now()"],
    );
    for column in ["status = $3", "observation_count = $4", "error = $5"] {
        share(RECORD, SCHEDULE, &[&format!("last_run_{column}")]);
    }
    share(
        PROFILES,
        PROFILE,
        &["profile_version DESC, profile_key ASC"],
    );
}

#[test]
fn options_and_proposals_are_stored_with_the_incumbents_statements() {
    let written = |statement: &'static str| words(statement.split_once("ON CONFLICT").unwrap().1);
    share(STORE, CACHE, &[&written(STORE)]);
    share(STORED, CACHE, &["WHERE cache_key = $1"]);
    assert!(CACHE.contains("DEFAULT_FRESH_TTL_SECONDS = 15 * 60;"));
    assert!(CACHE.contains("DEFAULT_STALE_TTL_SECONDS = 24 * 60 * 60;"));

    let kept = written(KEEP);
    let (kept, _) = kept.split_once(" )").unwrap();
    share(KEEP, SCHEDULE, &[kept]);
    let propose = PROPOSE.split_once("RETURNING").unwrap().0;
    share(PROPOSE, PROPOSAL, &[&propose.replace("::text::", "::")]);
    share(
        PROPOSALS,
        PROPOSAL,
        &["ORDER BY first_proposed_at DESC, proposal_id ASC"],
    );
    assert!(MATCHER.contains("languageEdition, limit: 2_000 }"));
    share(
        RECORDS,
        MATCHER,
        &["FROM catalog_scope_records records
     LEFT JOIN catalog_reference_record_aliases aliases
       ON aliases.reference_record_id = records.reference_record_id
      AND aliases.review_status IN ('accepted', 'auto-accepted')
      AND aliases.alias_type IN ('set-equivalent', 'series-equivalent')
     WHERE records.product_domain = $1
       AND records.lifecycle_status IN ('draft', 'active')"],
    );
}

/// The ledger answers `unarmed` where its one authority row names no window and none was
/// ever armed.
#[test]
fn a_send_window_holds_the_job_wherever_the_ledger_counts() {
    share(
        UNARMED,
        LEDGER,
        &["FROM catalog_provider_send_authority WHERE singleton = true"],
    );
    for rule in [
        "if (authority.rows.length !== 1) invalid();",
        "SELECT window_id FROM catalog_provider_send_windows LIMIT 1",
        "if (history.rows.length !== 0) invalid();",
        "if (!row) return { state: \"unarmed\" };",
    ] {
        assert!(words(LEDGER).contains(rule), "{rule}");
    }
}

#[test]
fn the_settings_are_the_incumbents_and_a_mistake_in_one_is_refused() {
    let read = |set: &[(&str, &str)], stand_in: Option<&str>| {
        let value = |name: &str| {
            let (_, value) = set.iter().find(|(set, _)| *set == name)?;
            Some((*value).to_owned())
        };
        Settings::read(value, stand_in).map(|settings| settings.windows)
    };
    assert_eq!(read(&[], None), Ok(false));
    assert_eq!(read(&[(WINDOWS, "false")], None), Ok(false));
    let staging = (ENVIRONMENT, "staging");
    assert_eq!(read(&[(WINDOWS, "true"), staging], None), Ok(true));
    for refused in [
        &[(WINDOWS, "true")][..],
        &[(WINDOWS, "true"), (ENVIRONMENT, "production")],
        &[(WINDOWS, "yes"), staging],
        &[(WINDOWS, ""), staging],
    ] {
        assert_eq!(read(refused, None), Err(WINDOWS), "{refused:?}");
    }
    let stop = STOPS[4];
    assert_eq!(read(&[(stop, "perhaps")], None), Err(stop));
    assert_eq!(read(&[], Some("http://127.0.0.1:9")), Ok(false));
    assert_eq!(read(&[], Some("http://example.com")), Err("stand-in"));

    let config = words(CONFIG);
    for rule in [
        "const enabled = env.CATALOG_PROVIDER_SEND_WINDOW_ENABLED; if (enabled === undefined || enabled === \"false\") return false;",
        "if (env.DEPLOYMENT_ENVIRONMENT !== \"staging\") {",
    ] {
        assert!(config.contains(rule), "{rule}");
    }
}

#[test]
fn a_run_records_a_reason_its_row_can_hold() {
    assert_eq!(reason(" a\0b "), Some("ab".into()));
    assert_eq!(reason(" \0 "), None);
    let long = "\u{e9}".repeat(REASON + 1);
    assert_eq!(reason(&long).unwrap().chars().count(), REASON);
}

#[test]
fn a_lost_lease_ends_the_pass_and_every_other_failure_only_its_provider() {
    let code = |stop: Stop| match Fault::from(stop) {
        Fault::Failed(code) => Ok(code),
        Fault::Ends(error) => Err(error),
    };
    assert_eq!(code(Stop::Failed("x".into())), Ok("refresh-failed".into()));
    assert_eq!(code(Stop::OutOfTime), Ok("out-of-time".into()));
    assert_eq!(code(Error::Handler.into()), Ok("record-refused".into()));
    assert_eq!(
        code(Error::Database.into()),
        Ok("record-unavailable".into())
    );
    assert_eq!(code(Error::Lease.into()), Err(Error::Lease));
    assert_eq!(code(Error::Drain.into()), Err(Error::Drain));
}

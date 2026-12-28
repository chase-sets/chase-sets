//! The statements and limits this job has its own copy of.
use super::{RUNTIME_TS, flat};
use crate::{
    Reason,
    postgres::{
        Halt, ListingLabels, READ,
        run::{ANSWERED, ASKED, SENT, UPLOAD_WINDOW, UPLOADED, pause},
        store::{
            self, ANSWER, CLAIM_LOOK, CONFIRMED_SECONDS, COUNT_LOOK, DELAY_LOOKS, END_CHECK, FAIL,
            FINISH, FINISH_LIST, FORGET_LABELS, FORGET_RUNS, LATE, LEASE_SECONDS, OPEN, POSTPONE,
            SAVE, SAVE_TASK, SETTLE, SKUS, START_READING, START_UPLOAD, WRITE, stages,
        },
    },
};
use chase_sets_channels_ebay_listing_check_runner::Refusal;
use serde_json::json;
use std::time::Duration;

const STORE_TS: &str = include_str!("../../../../read-model/store.ts");
const JOBS_TS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");

fn found(source: &str, texts: &[&str]) {
    let source = flat(source);
    for text in texts {
        let text = flat(text);
        assert!(source.contains(&text), "{text}");
    }
}

#[test]
fn labels_are_kept_with_the_incumbents_statements() {
    // The lease is made in the statement here, so what follows it has another number.
    let claim = store::CLAIM
        .replace("$3", "$4")
        .replace("$2", "$3")
        .replace("$1", "$2")
        .replace("gen_random_uuid()", "$1")
        .replace("lease_id::text AS lease", "lease_id AS lease")
        .replace("census_reservation::text", "census_reservation");
    let json = |sql: &str| sql.replace("::text::jsonb", "::jsonb");
    let late = LATE.replace("$2::text::uuid", "$2");
    let old = "label.asked_at<now()-interval '90 days'";
    let defined = format!("export const oldLabelSql = \"{old}\";");
    found(
        &STORE_TS.replace("${oldLabelSql}", old),
        &[
            &defined,
            &claim,
            &late,
            &json(WRITE),
            &json(ANSWER),
            OPEN,
            CLAIM_LOOK,
            DELAY_LOOKS,
            COUNT_LOOK,
            &json(SETTLE),
            FORGET_RUNS,
            FORGET_LABELS,
            SKUS,
        ],
    );
}

#[test]
fn following_a_file_needs_only_the_listings_of_what_was_confirmed() {
    let stored = json!([{ "listingId": "1", "quantity": "many" }, { "listingId": 2 }, {}]);
    assert_eq!(store::listings(&stored), ["1", "", ""]);
    assert!(store::listings(&json!("spoiled")).is_empty());
}

#[test]
fn a_run_changes_with_the_incumbents_statements() {
    let text = flat(STORE_TS).replace("checked_at=NULL,\" + \"due_at", "checked_at=NULL,due_at");
    let (before, after) = (
        "UPDATE channels_ebay_label_runs SET ",
        " WHERE connection_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING connection_id",
    );
    assert!(text.contains(&format!("{before}${{assignments}}{after}")));
    for (sql, json) in [
        (START_READING, ""),
        (SAVE, ""),
        (END_CHECK, "$3::jsonb"),
        // The incumbent leaves what is stored in a jsonb column for the database to say.
        (FINISH_LIST, "$3"),
        (FAIL, ""),
        (POSTPONE, ""),
        (SAVE_TASK, ""),
        (START_UPLOAD, ""),
        (FINISH, ""),
    ] {
        let sql = flat(sql)
            .replace("lease_id=$2::text::uuid", "lease_id=$2")
            .replace("$3::text::jsonb", json)
            .replace("$3::text::uuid", "$3");
        let assignments = sql
            .strip_prefix(before)
            .unwrap()
            .strip_suffix(after)
            .unwrap();
        assert!(
            text.contains(&format!("\"{assignments}\"")),
            "{assignments}"
        );
    }
}

#[test]
fn the_job_and_its_limits_are_the_incumbents() {
    found(
        JOBS_TS,
        &[
            "workflowName: \"channels.ebay-listing-labels\", laneCount: 1, runLane: async () => ({ processed: await ebayListingLabels.processListingLabels(),",
        ],
    );
    let schedule = ListingLabels::SCHEDULE;
    assert_eq!(schedule.name, "job:channels.ebay-listing-labels.lane-1");
    assert!(schedule.valid());
    found(
        RUNTIME_TS,
        &[
            "const leaseSeconds = 180;",
            "const readMs = 60_000;",
            "const maximumAttempts = 4;",
            "const listSeconds = 900;",
            "const confirmationSeconds = 3600;",
            "const freshSeconds = 300;",
            "const uploadWindowSeconds = 65 * 60;",
            "const answerSeconds = 24 * 3600;",
            "deps.enabled ? [\"reading\", \"confirmed\", \"sent\"] : [\"sent\"],",
            "Math.min(10 * 2 ** Math.min(claim.attempts, 6), 600)",
        ],
    );
    assert_eq!((LEASE_SECONDS, CONFIRMED_SECONDS), (180.0, 3600.0));
    assert_eq!((UPLOAD_WINDOW, ANSWERED), (3900.0, 86_400.0));
    assert_eq!(stages(true), ["reading", "confirmed", "sent"]);
    assert_eq!(stages(false), ["sent"]);
    let pauses = [1, 2, 5, 6, 7, 40].map(pause);
    assert_eq!(pauses, [20.0, 40.0, 320.0, 600.0, 600.0, 600.0]);
}

/// A run is held for longer than a pass takes, and what eBay answers to an upload is
/// recorded within the pass that asked.
#[test]
fn a_pass_has_time_for_everything_it_begins() {
    let most = ListingLabels::SCHEDULE.pass_timeout;
    assert_eq!(READ, Duration::from_secs(60));
    assert!(Duration::from_secs_f64(LEASE_SECONDS) > most * 2);
    assert!(SENT + crate::feed::CALLING < UPLOADED);
    assert!(UPLOADED + crate::feed::CALLING <= ASKED);
    assert!(ASKED + Duration::from_secs(5) <= most);
}

#[test]
fn a_seller_is_told_what_the_incumbent_says() {
    for (refusal, reason) in [
        (Refusal::CredentialNotCurrent, Reason::Access),
        (Refusal::InvalidSelection, Reason::Access),
        (Refusal::Incomplete, Reason::Incomplete),
        (Refusal::GenerationConflict, Reason::Incomplete),
    ] {
        assert_eq!(Halt::from(refusal), Halt::For(reason));
    }
    let reasons = [
        Reason::Access,
        Reason::Incomplete,
        Reason::Unreadable,
        Reason::SellerDaily,
        Reason::AppDaily,
    ];
    for reason in reasons {
        assert!(RUNTIME_TS.contains(&format!("  | \"{}\"", reason.as_str())));
    }
}

//! The statements and limits this job has its own copy of.
use super::{RUNTIME_TS, flat};
use crate::postgres::{
    ListingStock,
    read::{AGAIN, ATTEMPTS, Kept, LIST},
    store::{
        CLAIM, FAIL, FINISH, FORGET_RUNS, FORGET_STOCK, LEASE_SECONDS, POSTPONE, SAVE,
        START_READING,
    },
};
use chase_sets_channels_ebay_listing_label_runner::{Reason, postgres::reading::READ};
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
fn a_run_is_claimed_and_forgotten_with_the_incumbents_statements() {
    // The lease is made in the statement here, so what follows it has another number.
    let claim = CLAIM
        .replace("$2", "$3")
        .replace("$1", "$2")
        .replace("gen_random_uuid()", "$1")
        .replace("lease_id::text AS lease", "lease_id AS lease")
        .replace("census_reservation::text", "census_reservation");
    let old = "stock.asked_at<now()-interval '90 days'";
    let defined = format!("export const oldStockSql = \"{old}\";");
    found(
        &STORE_TS.replace("${oldStockSql}", old),
        &[&defined, &claim, FORGET_RUNS, FORGET_STOCK],
    );
}

#[test]
fn a_run_changes_with_the_incumbents_statements() {
    let over = "due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL";
    assert!(STORE_TS.contains(&format!("const over = \"{over}\";")));
    let text = flat(STORE_TS).replace(",\" + over", &format!(",{over}\""));
    let (before, after) = (
        "UPDATE channels_ebay_stock_runs SET ",
        " WHERE connection_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING connection_id",
    );
    assert!(text.contains(&format!("{before}${{assignments}}{after}")));
    for sql in [START_READING, SAVE, FINISH, FAIL, POSTPONE] {
        let sql = flat(sql)
            .replace("lease_id=$2::text::uuid", "lease_id=$2")
            .replace("$3::text::jsonb", "$3")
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
            "workflowName: \"channels.ebay-listing-stock\", laneCount: 1, runLane: async () => ({ processed: await ebayListingStock.processStockLists(),",
        ],
    );
    let schedule = ListingStock::SCHEDULE;
    assert_eq!(schedule.name, "job:channels.ebay-listing-stock.lane-1");
    assert!(schedule.valid());
    found(
        RUNTIME_TS,
        &[
            "const leaseSeconds = 180;",
            "const readMs = 60_000;",
            "const maximumAttempts = 4;",
            "const readSeconds = 900;",
            "return postponeStockRun(db, claim, 20);",
            "reserveListingCensus(db, \"stock:\" + bindingId, \"review\", {",
        ],
    );
    assert_eq!((LEASE_SECONDS, LIST, AGAIN), (180.0, 900.0, 20.0));
    assert_eq!(ATTEMPTS, 4);
    assert_eq!(READ, Duration::from_secs(60));
}

/// A run is held for longer than a pass takes, and one that read until its limit still says
/// what came of it.
#[test]
fn a_pass_has_time_for_everything_it_begins() {
    let most = ListingStock::SCHEDULE.pass_timeout;
    assert!(Duration::from_secs_f64(LEASE_SECONDS) > most * 2);
    assert!(READ + Duration::from_secs(5) <= most);
}

/// Labels are given the same words for the same refusals.
#[test]
fn a_seller_is_told_what_the_incumbent_says() {
    const LABELS_TS: &str = include_str!("../../../../../ebay-listing-labels/api/runtime.ts");
    found(
        RUNTIME_TS,
        &[
            "import { CensusRefused, failure, naming } from \"../../ebay-listing-labels/api/runtime\";",
        ],
    );
    for reason in [
        Reason::Access,
        Reason::Incomplete,
        Reason::Unreadable,
        Reason::SellerDaily,
        Reason::AppDaily,
    ] {
        assert!(LABELS_TS.contains(&format!("  | \"{}\"", reason.as_str())));
    }
}

/// Either runtime goes on from what the other kept.
#[test]
fn what_was_read_is_kept_in_the_incumbents_shape() {
    found(
        RUNTIME_TS,
        &["JSON.stringify({ legacy, single: [...single] })"],
    );
    let kept = Kept {
        legacy: Default::default(),
        single: ["2".to_owned(), "1".to_owned()].into(),
    };
    let text = serde_json::to_string(&kept).unwrap();
    assert!(text.starts_with("{\"legacy\":{"), "{text}");
    assert!(text.ends_with("},\"single\":[\"1\",\"2\"]}"), "{text}");
    assert_eq!(serde_json::from_str::<Kept>(&text).unwrap(), kept);
}

use crate::{
    issues::{KNOWN, normalize},
    progress::{Check, Checks, Outcome, PROCESSED, Progress, Status},
    rows::*,
};
use chase_sets_google_merchant::{Answer, Ask, Mode};
use serde_json::{Value, json};

const INCUMBENT: &str = include_str!("../../sync-job.ts");
const INSERT: &str = "insert-product-input";
const PATCH: &str = "patch-product-input";
const DELETE: &str = "delete-product-input";

/// A row on sale, of which Google was last sent the payload with this hash.
fn row(sent: Option<&str>) -> Row {
    Row {
        id: "google-shopping:listing:lst_1".into(),
        listing: "lst_1".into(),
        offer: "offer-1".into(),
        payload: json!({ "offerId": "offer-1" }),
        hash: Some("new".into()),
        eligibility: "eligible".into(),
        tombstone: "live".into(),
        sent: sent.map(Into::into),
        deleted: false,
    }
}

fn step(row: &Row, reasons: &[&str]) -> String {
    match row.step(reasons) {
        Step::Leave(outcome) => format!("{outcome:?}"),
        Step::Empty => "Empty".into(),
        Step::Ask(ask) => ask.operation().into(),
    }
}

#[test]
fn a_row_is_sent_taken_back_or_left_as_it_stands() {
    for (sent, reasons, expected) in [
        (None, &[][..], INSERT),
        (None, &["price"], INSERT),
        (Some(""), &["price"], INSERT),
        (Some("new"), &[], "Skipped"),
        (Some("new"), &["price"], "Skipped"),
        (Some("new"), &["price", "scheduled-refresh"], INSERT),
        (Some("old"), &[], INSERT),
        (Some("old"), &["price", "catalog"], INSERT),
        (Some("old"), &["price", "availability"], PATCH),
        (Some("old"), &["seller-availability"], PATCH),
    ] {
        assert_eq!(step(&row(sent), reasons), expected, "{sent:?} {reasons:?}");
    }
    // What Google was told to forget is sent whole.
    let forgotten = Row {
        deleted: true,
        ..row(Some("new"))
    };
    assert_eq!(step(&forgotten, &["price"]), INSERT);

    for (tombstone, eligibility) in [("removed", "eligible"), ("live", "excluded")] {
        let ended = |row| Row {
            tombstone: tombstone.into(),
            eligibility: eligibility.into(),
            ..row
        };
        assert_eq!(step(&ended(row(Some("new"))), &["price"]), DELETE);
        assert_eq!(step(&ended(row(None)), &[]), "Excluded");
        assert_eq!(step(&ended(row(Some(""))), &[]), "Excluded");
        assert_eq!(step(&ended(forgotten.clone()), &[]), "Excluded");
    }
    for (payload, hash) in [
        (Value::Null, Some("new")),
        (json!({}), None),
        (json!({}), Some("")),
    ] {
        let nothing = Row {
            payload,
            hash: hash.map(Into::into),
            ..row(Some("old"))
        };
        assert_eq!(step(&nothing, &["price"]), "Empty");
    }
}

#[test]
fn a_sync_goes_on_after_the_row_or_listing_it_did_last() {
    let left = |last: Option<&str>| {
        let rows = ["a", "b", "c", "stranger"].map(|listing| Row {
            id: format!("row-{listing}"),
            listing: listing.into(),
            ..row(None)
        });
        left(&["b", "a", "none", "c"], rows.into(), last)
    };
    let all = ["row-b", "row-a", "none", "row-c"];
    for (last, done) in [
        (None, 0),
        (Some("row-b"), 1),
        // It had no row then.
        (Some("a"), 2),
        (Some("none"), 3),
        (Some("row-c"), 4),
        (Some("row-stranger"), 0),
    ] {
        let ids: Vec<_> = left(last).into_iter().map(|row| row.id).collect();
        assert_eq!(ids, all[done..], "{last:?}");
    }
    assert_eq!(step(&left(None)[2], &["price"]), "Excluded");
}

fn reply(operation: &'static str, response: Value) -> Reply {
    Reply {
        operation,
        response,
    }
}

fn reason(code: &str, message: &str, request_id: Option<&str>) -> Reason {
    Reason {
        code: code.into(),
        message: message.into(),
        request_id: request_id.map(Into::into),
    }
}

#[test]
fn a_row_keeps_what_google_said_to_a_sync() {
    let payload = json!({});
    let (insert, delete) = (Ask::Insert(&payload), Ask::Delete("offer-1"));
    let patch = Ask::Patch("offer-1", &payload);
    assert_eq!(synced(insert, Answer::DryRun), (Outcome::Submitted, None));
    assert_eq!(synced(delete, Answer::DryRun), (Outcome::Deleted, None));

    let done = json!({ "status": "success", "attempts": 2 });
    let success = || Answer::Success(done.clone());
    let sent = Record::Sent(reply(PATCH, done.clone()));
    assert_eq!(synced(patch, success()), (Outcome::Submitted, Some(sent)));
    let gone = Record::Gone(reply(DELETE, done.clone()));
    assert_eq!(synced(delete, success()), (Outcome::Deleted, Some(gone)));

    let refused = json!({ "status": "permanent-failure", "error": {
        "code": "not_found", "message": "No such offer.", "providerRequestId": "req-1",
    } });
    let why = reason("not_found", "No such offer.", Some("req-1"));
    let failed = Record::Failed(reply(DELETE, refused.clone()), why);
    let refusal = synced(delete, Answer::Failure(refused));
    assert_eq!(refusal, (Outcome::Failed, Some(failed)));

    // The incumbent does not say that it was a patch that never arrived.
    for (ask, operation) in [(insert, INSERT), (patch, INSERT), (delete, DELETE)] {
        let why = reason("google_shopping_sync_exception", "fetch failed", None);
        let failed = Record::Failed(reply(operation, json!({ "error": "fetch failed" })), why);
        let thrown = synced(ask, Answer::Exception("fetch failed".into()));
        assert_eq!(thrown, (Outcome::Failed, Some(failed)));
    }

    let why = json!({ "classification": { "action": "fail", "reason": "missing-payload" } });
    let code = reason("google_shopping_missing_payload", EMPTY, None);
    assert_eq!(empty(), Record::Failed(reply(INSERT, why), code));
}

#[test]
fn a_row_keeps_what_google_made_of_it() {
    let ask = Ask::Status("offer-1");
    let look = |answer| checked(ask, answer, &json!([]), "2026-02-01T00:00:00.000Z");
    assert_eq!(look(Answer::DryRun), (Check::Skipped, None));

    let said = json!({ "status": "success", "diagnostics": {
        "destinationStatuses": [{ "approvedCountries": ["US"] }], "issues": [],
    } });
    let (check, record) = look(Answer::Success(said.clone()));
    let approved = Check::Checked {
        status: Status::Approved,
        unknown: 0,
        resolved: 0,
    };
    assert_eq!(check, approved);
    let Some(Record::Checked(kept, found)) = record else {
        panic!("{record:?}");
    };
    assert_eq!(kept, reply("get-processed-product", said));
    assert_eq!(found.destinations, json!([{ "approvedCountries": ["US"] }]));

    // No column takes a U+0000.
    let odd = json!({ "diagnostics": { "issues": [{ "code": "odd\0" }] } });
    let Some(Record::Checked(_, found)) = look(Answer::Success(odd)).1 else {
        panic!("not recorded");
    };
    assert_eq!(found.issues[0]["code"], "odd\u{fffd}");

    let refused =
        json!({ "error": { "code": "http_500", "message": "", "providerRequestId": null } });
    let code = "google_shopping_diagnostics_exception";
    for (answer, response, why) in [
        (
            Answer::Failure(refused.clone()),
            refused,
            reason("http_500", "", None),
        ),
        (
            Answer::Exception("terminated".into()),
            json!({ "error": "terminated" }),
            reason(code, "terminated", None),
        ),
    ] {
        let record = Record::Unchecked(reply("get-processed-product", response), why);
        assert_eq!(look(answer), (Check::Failed, Some(record)));
    }
}

#[test]
fn a_reply_is_kept_without_its_bodies_and_in_the_room_there_is() {
    let said = json!({
        "Body": { "offerId": "1" },
        "list": [{ "body": null, "a\0": "b\0" }],
        "numbers": [1.0, 12_345_678_901_234_567_890_u64, 1e-7],
    });
    let kept = json!({
        "Body": "[omitted]",
        "list": [{ "body": "[omitted]", "a\u{fffd}": "b\u{fffd}" }],
        "numbers": [1, 12_345_678_901_234_567_000_u64, 1e-7],
    });
    assert_eq!(safe(&said), kept);

    let error = |code: String, message: String| {
        let refused = json!({ "error": { "code": code, "message": message } });
        match synced(Ask::Delete("1"), Answer::Failure(refused)).1 {
            Some(Record::Failed(_, why)) => why,
            other => panic!("{other:?}"),
        }
    };
    // Half of the last character fits.
    let why = error("c".repeat(201), format!("m{}", "\u{1f600}".repeat(500)));
    assert_eq!(why.code, "c".repeat(200));
    assert_eq!(why.message, format!("m{}\u{fffd}", "\u{1f600}".repeat(499)));
}

#[test]
fn a_job_counts_on_from_what_it_saved() {
    let mut progress = Progress::read(&json!({ "total": 9 }));
    for (row, outcome) in [
        ("row-1", Outcome::Submitted),
        ("row-2", Outcome::Submitted),
        ("row-3", Outcome::Skipped),
        ("row-4", Outcome::Deleted),
        ("row-5", Outcome::Failed),
        ("lst_6", Outcome::Excluded),
    ] {
        progress = Progress::read(&progress.json("processing", PROCESSED));
        progress.add(row, outcome);
    }
    assert_eq!(
        progress.json("processing", PROCESSED),
        json!({
            "phase": "processing",
            "completed": 6,
            "total": 9,
            "currentRowId": "lst_6",
            "submitted": 2,
            "skipped": 1,
            "deleted": 1,
            "failed": 1,
            "excluded": 1,
            "message": "Processed Google Shopping feed row.",
        })
    );
    assert_eq!(
        progress.result(Mode::Live),
        json!({
            "mode": "live",
            "submitted": 2,
            "skipped": 1,
            "deleted": 1,
            "failed": 1,
            "excluded": 1,
            "total": 9,
        })
    );
}

#[test]
fn a_refresh_counts_each_answer_and_what_it_found() {
    let checked = |status| Check::Checked {
        status,
        unknown: 1,
        resolved: 2,
    };
    let mut checks = Checks::of(9);
    for (check, outcome) in [
        (checked(Status::Approved), Outcome::Submitted),
        (checked(Status::ApprovedWithIssues), Outcome::Submitted),
        (checked(Status::Disapproved), Outcome::Excluded),
        (checked(Status::Pending), Outcome::Submitted),
        (checked(Status::Unknown), Outcome::Submitted),
        (Check::Failed, Outcome::Failed),
        (Check::Skipped, Outcome::Submitted),
    ] {
        assert_eq!(check.outcome(), outcome, "{check:?}");
        checks = Checks::read(&checks.json(Mode::Live));
        checks.add(check);
    }
    assert_eq!(
        checks.json(Mode::DryRun),
        json!({
            "mode": "dry-run",
            "checked": 5,
            "approved": 1,
            "disapproved": 1,
            "pending": 1,
            "approvedWithIssues": 1,
            "failed": 1,
            "unknownIssueCodes": 5,
            "resolvedIssues": 10,
            "total": 9,
        })
    );
}

const THEN: &str = "2026-01-01T00:00:00.000Z";
const LATER: &str = "2026-01-15T00:00:00.000Z";
const NOW: &str = "2026-02-01T00:00:00.000Z";

/// An issue as the client tells of it.
fn told(code: &str, severity: &str, countries: &[&str]) -> Value {
    json!({
        "code": code,
        "severity": severity,
        "resolution": null,
        "attribute": null,
        "reportingContext": "SHOPPING_ADS",
        "description": null,
        "detail": null,
        "documentation": null,
        "applicableCountries": countries,
    })
}

/// The same as a row holds it.
fn held(mut issue: Value, first: &str, last: &str, resolved: Option<&str>, known: bool) -> Value {
    issue["firstSeenAt"] = first.into();
    issue["lastSeenAt"] = last.into();
    issue["resolvedAt"] = resolved.into();
    issue["known"] = known.into();
    issue
}

#[test]
fn an_issue_is_followed_from_look_to_look() {
    let stays = |countries: &[&str]| told("invalid_price", "NOT_IMPACTED", countries);
    let back = told("missing_price", "DEMOTED", &["US"]);
    let ends = told("image_too_small", "DEMOTED", &["US"]);
    let ended = told("invalid_gtin", "DEMOTED", &["US"]);
    let new = told("Something_New", "DEMOTED", &["US"]);
    let previous = json!([
        held(ended.clone(), THEN, THEN, Some(LATER), true),
        held(ends.clone(), THEN, LATER, None, true),
        7,
        null,
        // Its countries in another order are the same issue's.
        held(stays(&["US", "CA"]), THEN, LATER, None, true),
        held(back.clone(), THEN, THEN, Some(LATER), true),
    ]);
    let look = json!({
        "destinationStatuses": [],
        "issues": [new, back, stays(&["CA", "US"])],
    });
    let found = normalize(&previous, &look, NOW);
    assert_eq!(
        found.issues,
        json!([
            held(new, NOW, NOW, None, false),
            held(back, NOW, NOW, None, true),
            held(stays(&["CA", "US"]), THEN, NOW, None, true),
            held(ends, THEN, LATER, Some(NOW), true),
            held(ended, THEN, THEN, Some(LATER), true),
        ])
    );
    assert_eq!((found.unknown, found.resolved), (1, 1));
    assert_eq!(found.status, Status::ApprovedWithIssues);

    // What an older release or a hand wrote is read as far as it goes.
    let bare = normalize(&json!([{ "code": " ", "known": "yes" }]), &json!({}), NOW);
    let mut unnamed = told("unknown_issue", "UNKNOWN", &[]);
    unnamed["reportingContext"] = Value::Null;
    let epoch = "1970-01-01T00:00:00.000Z";
    assert_eq!(
        bare.issues,
        json!([held(unnamed, epoch, epoch, Some(NOW), false)])
    );
    assert_eq!(normalize(&json!({}), &json!({}), NOW).issues, json!([]));
}

#[test]
fn a_product_is_as_good_as_its_worst_issue() {
    let at = json!([{ "reportingContext": "SHOPPING_ADS", "pendingCountries": ["US"] }]);
    let fine = json!([{ "reportingContext": "SHOPPING_ADS", "approvedCountries": ["US"] }]);
    let minor = told("invalid_gtin", "DEMOTED", &[]);
    let refused = told("invalid_gtin", "Disapproved", &[]);
    for (issues, destinations, status) in [
        (json!([]), json!([]), "unknown"),
        (json!([]), fine.clone(), "approved"),
        (json!([]), at, "pending"),
        (json!([minor]), fine.clone(), "approved_with_issues"),
        (json!([minor, refused]), fine, "disapproved"),
    ] {
        let look = json!({ "issues": issues, "destinationStatuses": destinations });
        let found = normalize(&Value::Null, &look, NOW);
        assert_eq!(found.status.name(), status);
    }
}

#[test]
fn the_incumbent_still_goes_by_these() {
    let codes: String = KNOWN
        .iter()
        .map(|code| format!("  \"{code}\",\n"))
        .collect();
    let known = format!("const knownGoogleShoppingIssueCodes = new Set([\n{codes}]);");
    for text in [
        known.as_str(),
        "reason === \"price\" || reason === \"availability\" || reason === \"seller-availability\"",
        "code: \"google_shopping_missing_payload\"",
        "code: \"google_shopping_sync_exception\"",
        "code: \"google_shopping_diagnostics_exception\"",
        "input.code.slice(0, 200)",
        "input.message.slice(0, 1_000)",
    ] {
        assert!(INCUMBENT.contains(text), "{text}");
    }
    let words = include_str!("../../../../../../../contracts/localization/locales/en.ts");
    for (key, message) in [("rowMissingPayload", EMPTY), ("rowProcessed", PROCESSED)] {
        let key = format!("discovery.googleShoppingOperations.sync.{key}");
        assert!(INCUMBENT.contains(&format!("t(\"{key}\")")));
        assert!(words.contains(&format!("\"{key}\": \"{message}\"")));
    }
}

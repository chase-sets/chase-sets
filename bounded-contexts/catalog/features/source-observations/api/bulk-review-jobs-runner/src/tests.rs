use crate::{
    Decision, Event, Outcome, UNBOUND, Unread,
    candidate::{self, Actor, State},
    job::{self, CANCELLED, Served, Settled},
    observation::{self, Review, Row, status},
};
use serde_json::{Value, json};
use std::collections::HashSet;

const JOBS: &str = include_str!("../../source-observation-bulk-review-job-runtime.ts");
const CANDIDATE_JOBS: &str =
    include_str!("../../source-observation-merge-candidate-bulk-job-runtime.ts");
const PROGRESS: &str = include_str!("../../source-observation-bulk-review-progress.ts");
const RETRIES: &str = include_str!("../../bulk-review-retry.ts");
const REVIEWS: &str = include_str!("../../source-observation-promotion-reapply-runtime.ts");
const CONTRACTS: &str = include_str!("../../source-observation-runtime-contracts.ts");
const READER_WAIT: &str = include_str!("../../promotion/promotion-reader-wait.ts");
const SERIALIZED: &str = include_str!("../../source-observation-job-serialization.ts");
const IDENTITY: &str = include_str!("../../source-observation-stream-identity.ts");
const DOMAIN: &str = include_str!("../../../domain/domain.ts");
const CANDIDATES: &str = include_str!("../../../domain/catalog-merge-candidate.ts");
const CANDIDATE_REVIEWS: &str = include_str!("../../source-observation-merge-candidate-runtime.ts");
const WINDOWS: &str = include_str!("../../providers/provider-send-runtime.ts");
const ADMISSION: &str = include_str!("../../providers/provider-send-admission.ts");
const COUNTS: &str = include_str!("../../providers/provider-option-queries.ts");
const EVENTS: &str = include_str!("../../governance/catalog-integration-observability.ts");
const METRICS: &str = include_str!("../../../../../../../infrastructure/observability/index.ts");

const NOW: &str = "2026-12-24T10:00:00.000Z";
const ACTOR: Actor<'static> = Actor {
    user: "usr_asker",
    account: "acc_asker",
};

fn events(record: &str, changes: &[(&str, Value)]) -> Vec<Event> {
    let event = |(change, payload): &(&str, Value)| Event {
        kind: format!("catalog.{record}.{change}"),
        payload: payload.clone(),
    };
    changes.iter().map(event).collect()
}

fn observed(changes: &[(&str, Value)]) -> Vec<Event> {
    events("source-observation", changes)
}

fn reviewed(changes: &[(&str, Value)]) -> Vec<Event> {
    events("merge-candidate", changes)
}

/// A record as an import stores it, with what `other` says of it instead.
fn record(other: Value) -> Value {
    let mut record = json!({
        "observationId": "obs_1", "sourceProfileKey": "tcgdex", "sourceProfileVersion": "3",
        "sourceMappingFingerprint": "sha256:a",
    });
    for (member, value) in other.as_object().unwrap() {
        record[member] = value.clone();
    }
    record
}

fn promoted() -> Value {
    json!({
        "promotionProfileKey": "tcgdex", "promotionProfileVersion": "3",
        "promotionPlanFingerprint": "sha256:b",
    })
}

fn row(status: &str) -> Row {
    Row {
        status: status.into(),
        item: Some("item_1".into()),
    }
}

/// A candidate as the matcher creates it.
fn created(status: &str) -> (&'static str, Value) {
    let snapshot = json!({ "identity": { "scopeRecordId": "scope_1" } });
    let payload = json!({ "candidateId": "cand_1", "status": status, "snapshot": snapshot });
    ("created", payload)
}

/// Every `"catalog.<record>.<change>"` a source writes.
fn named<'a>(source: &'a str, record: &str) -> HashSet<&'a str> {
    let start = format!("catalog.{record}.");
    let quoted = source.split('"');
    quoted.filter(|text| text.starts_with(&start)).collect()
}

fn quotes(source: &str, words: &str) {
    assert!(source.contains(&format!("\"{words}\"")), "{words}");
}

#[test]
fn says_what_the_incumbent_says() {
    for review in [Review::Reject, Review::Defer] {
        quotes(JOBS, review.reason());
        quotes(REVIEWS, review.failed());
        quotes(DOMAIN, review.refusal());
        quotes(DOMAIN, review.unreasoned());
    }
    quotes(REVIEWS, observation::NOT_FOUND);
    assert!(REVIEWS.contains("`Source observation is already ${observation.status}.`"));
    assert!(REVIEWS.contains("`Source observation is ${observation.status}.`"));
    quotes(DOMAIN, "Source observation must be recorded first.");
    quotes(JOBS, "No outcome.");
    quotes(JOBS, "Bulk review job failed.");
    quotes(CANDIDATE_JOBS, candidate::KIND);
    quotes(CANDIDATE_JOBS, candidate::FAILED);
    quotes(CANDIDATE_JOBS, candidate::LOST);
    let conflicts = format!("const maxConflictAttempts = {};", candidate::ATTEMPTS);
    assert!(CANDIDATE_JOBS.contains(&conflicts));
    assert!(
        CANDIDATE_JOBS.contains(
            "((isPassingConflict(error) || isPassingPictureFailure(error)) && claim.unit.attemptCount < maxConflictAttempts)"
        )
    );
    quotes(CANDIDATE_JOBS, candidate::RESUBMIT);
    quotes(JOBS, observation::LOST);
    let reviews = format!("const maxReviewAttempts = {};", observation::ATTEMPTS);
    assert!(JOBS.contains(&reviews));
    for jobs in [JOBS, CANDIDATE_JOBS] {
        assert!(jobs.contains("const missingWorkUnitGraceMs = 5 * 60_000;"));
    }
    let stopped = "`Catalog provider-send window stopped (${code}).`";
    assert!(ADMISSION.contains(stopped));
    assert_eq!(
        UNBOUND,
        stopped
            .trim_matches('`')
            .replace("${code}", "stale-binding")
    );
    quotes(CANDIDATE_JOBS, "Catalog Merge Candidate was not found.");
    assert!(CANDIDATE_JOBS.contains("`Catalog Merge Candidate is ${state.status}.`"));
    assert!(CANDIDATE_JOBS.contains("return `(bulk job ${jobId})`;"));
    let missing = "Catalog Merge Candidate bulk job is missing claim context.";
    quotes(CANDIDATE_JOBS, missing);
    let missing = "Source Observation bulk job is missing claim context.";
    quotes(SERIALIZED, missing);
    quotes(CANDIDATES, "Catalog Merge Candidate must be created first.");
    quotes(CONTRACTS, CANCELLED);
    for stream in [observation::STREAM, candidate::STREAM] {
        assert!(IDENTITY.contains(&format!("`{stream}${{")), "{stream}");
    }
}

/// Each kind of job the incumbent's lane claims, a unit at a time.
#[test]
fn knows_every_kind_the_incumbent_serves() {
    let listed = |source: &'static str, start: &str| -> Vec<&'static str> {
        let list = source.split_once(start).unwrap().1;
        list.split_once("];")
            .unwrap()
            .0
            .split(',')
            .map(str::trim)
            .filter(|kind| !kind.is_empty())
            .collect()
    };
    let observations = listed(
        JOBS,
        "const sourceObservationBulkJobKinds: readonly SourceObservationBulkJobAction[] = [",
    );
    let stored = listed(
        CANDIDATE_JOBS,
        "const storedJobKinds: readonly string[] = [",
    );
    let named = |kind: &&'static str| {
        let value = kind.trim_matches('"');
        if value != *kind {
            return value;
        }
        let start = format!("const {kind} = \"");
        CANDIDATE_JOBS
            .split_once(&start)
            .unwrap()
            .1
            .split('"')
            .next()
            .unwrap()
    };
    let kinds: Vec<&str> = observations.iter().chain(&stored).map(named).collect();
    let served = [
        "reject",
        "defer",
        candidate::RETIRED,
        candidate::KIND,
        candidate::PROMOTION,
        observation::PROMOTE,
        observation::REAPPLY,
    ];
    let mut known = served.to_vec();
    known.sort_unstable();
    let mut all = kinds.clone();
    all.sort_unstable();
    assert_eq!(all, known);
}

#[test]
fn follows_every_event_the_two_domains_store() {
    let every = json!({
        "status": "observed", "reviewStatus": "observed", "candidateId": "cand_1",
        "snapshot": { "identity": {} }, "remainingSnapshot": { "identity": {} },
        "audit": { "reason": "Later." },
    });
    let mut every = record(every);
    for (member, value) in promoted().as_object().unwrap() {
        every[member] = value.clone();
    }
    let stored = |kind: &&str| Event {
        kind: (*kind).into(),
        payload: every.clone(),
    };
    let kinds = named(DOMAIN, "source-observation");
    assert!(kinds.len() > 10);
    for event in kinds.iter().map(stored) {
        // A part of a record is followed only after one that announced it.
        if event.kind.ends_with("-chunk-recorded") {
            let words = status(std::slice::from_ref(&event)).unwrap_err().0;
            quotes(DOMAIN, &words.unwrap());
            continue;
        }
        assert!(status(std::slice::from_ref(&event)).is_ok(), "{event:?}");
    }
    let kinds = named(CANDIDATES, "merge-candidate");
    assert!(kinds.len() > 12);
    let first = stored(&"catalog.merge-candidate.created");
    for event in kinds.iter().map(stored) {
        assert!(State::read(&[first.clone(), event]).is_ok());
    }
    let odd = [(("renamed"), json!({}))];
    assert_eq!(status(&observed(&odd)), Err(Unread(None)));
    assert_eq!(State::read(&reviewed(&odd)), Err(Unread(None)));
}

#[test]
fn reads_the_status_a_stream_leaves_an_observation() {
    let deferred = |of: &str| {
        (
            "deferred",
            json!({ "reason": "Later.", "reviewStatus": of }),
        )
    };
    for (changes, expected) in [
        (vec![], None),
        (vec![("rejected", json!({}))], None),
        (vec![("recorded", record(json!({})))], Some("observed")),
        (
            vec![("recorded", record(json!({}))), ("rejected", json!({}))],
            Some("rejected"),
        ),
        (
            vec![
                ("recorded", record(json!({}))),
                ("promotion-plan-recorded", json!({})),
                ("promoted", promoted()),
            ],
            Some("promoted"),
        ),
        (
            vec![
                ("recorded", record(json!({}))),
                ("reference-promoted", promoted()),
                ("changed", record(json!({}))),
                deferred("changed"),
            ],
            Some("changed"),
        ),
        (
            vec![
                ("recorded", record(json!({}))),
                ("refreshed", record(json!({ "status": "rejected" }))),
            ],
            Some("rejected"),
        ),
    ] {
        let read = status(&observed(&changes));
        assert_eq!(read, Ok(expected.map(str::to_owned)), "{changes:?}");
    }
}

#[test]
fn counts_the_parts_of_a_large_record() {
    // As an import cuts it: two parts of its facts, then three of what the provider sent.
    let cut = |other: Value| {
        let mut cut = record(json!({
            "sourceRecordHash": "sha256:r",
            "normalizedEvidenceEncoding": "json-utf8-base64-v1", "normalizedEvidenceChunkCount": 2,
            "sourcePayloadEncoding": "json-utf8-base64-v1", "sourcePayloadChunkCount": 3,
        }));
        for (member, value) in other.as_object().unwrap() {
            cut[member] = value.clone();
        }
        ("recorded", cut)
    };
    let fact = |index: u64, other: Value| {
        let mut fact = json!({
            "observationId": "obs_1", "sourceRecordHash": "sha256:r", "chunkIndex": index,
            "chunkCount": 2,
        });
        for (member, value) in other.as_object().unwrap() {
            fact[member] = value.clone();
        }
        ("normalized-evidence-chunk-recorded", fact)
    };
    let source = || ("source-payload-chunk-recorded", json!({}));
    let whole = || cut(json!({}));
    let first = || fact(0, json!({}));
    let second = || fact(1, json!({}));
    let read = |changes: &[(&str, Value)]| status(&observed(changes));
    let is = |status: &str| Ok(Some(status.to_owned()));
    let refused = |words: &str| {
        quotes(DOMAIN, words);
        Err(Unread::from(words))
    };
    let mut all = vec![
        whole(),
        first(),
        second(),
        source(),
        source(),
        source(),
        ("rejected", json!({})),
    ];
    assert_eq!(read(&all), is("rejected"));
    // One that is still missing parts is reviewed too, and a newer record starts over.
    assert_eq!(read(&all[..2]), is("observed"));
    let newer = [whole(), first(), whole(), first(), second(), source()];
    assert_eq!(read(&newer), is("observed"));
    let unasked = "Source Observation payload chunk requires an active assembly.";
    all.push(source());
    assert_eq!(read(&all), refused(unasked));
    let inline = cut(json!({ "sourcePayload": null, "normalized": {} }));
    assert_eq!(read(&[inline.clone(), source()]), refused(unasked));
    let unasked = "Source Observation normalized evidence chunk requires an active assembly.";
    assert_eq!(read(&[inline, first()]), refused(unasked));
    assert_eq!(
        read(&[whole(), first(), second(), second()]),
        refused(unasked)
    );
    for (part, words) in [
        (
            fact(0, json!({ "observationId": "obs_2" })),
            "Source Observation normalized evidence chunk targets the active observation.",
        ),
        (
            fact(0, json!({ "sourceRecordHash": "sha256:s" })),
            "Source Observation normalized evidence chunk targets the active source revision.",
        ),
        (
            fact(0, json!({ "chunkCount": 3 })),
            "Source Observation normalized evidence chunk count must match its header.",
        ),
        (
            second(),
            "Source Observation normalized evidence chunks must replay in order.",
        ),
    ] {
        assert_eq!(read(&[whole(), part]), refused(words));
    }
    // No import announces a number of parts that is none.
    let odd = cut(json!({ "sourcePayloadChunkCount": "3" }));
    assert_eq!(read(&[odd]), Err(Unread(None)));
}

#[test]
fn refuses_a_record_without_the_markers_of_its_profile() {
    let marker = |other: Value| status(&observed(&[("recorded", record(other))]));
    let refused = |words: &str| Err(Unread::from(words));
    assert_eq!(
        marker(json!({ "sourceProfileKey": " " })),
        refused("Source observation source profile key is required.")
    );
    assert_eq!(
        marker(json!({ "sourceProfileVersion": null })),
        refused("Source observation source profile version is required.")
    );
    assert_eq!(
        marker(json!({ "sourceMappingFingerprint": " Legacy " })),
        refused(
            "Source observation source mapping fingerprint cannot use the retired legacy marker."
        )
    );
    for (member, label) in [
        ("promotionProfileKey", "Promotion profile key"),
        ("promotionProfileVersion", "Promotion profile version"),
        ("promotionPlanFingerprint", "Promotion plan fingerprint"),
    ] {
        quotes(DOMAIN, label);
        let mut unmarked = promoted();
        unmarked[member] = "legacy".into();
        assert_eq!(
            status(&observed(&[("promoted", unmarked)])),
            refused(&format!("{label} cannot use the retired legacy marker."))
        );
    }
    assert!(DOMAIN.contains("`${label} is required.`"));
    assert!(DOMAIN.contains("`${label} cannot use the retired legacy marker.`"));
}

#[test]
fn settles_an_observation_whose_row_has_been_reviewed() {
    let told = |words: &str| {
        Some(Outcome {
            status: "skipped",
            item: Some("item_1".into()),
            reason: Some(words.into()),
        })
    };
    assert_eq!(Review::Reject.settled(&row("observed")), None);
    assert_eq!(Review::Defer.settled(&row("observed")), None);
    assert_eq!(Review::Defer.settled(&row("changed")), None);
    assert_eq!(
        Review::Reject.settled(&row("changed")),
        told("Source observation is already changed.")
    );
    assert_eq!(
        Review::Defer.settled(&row("promoted")),
        told("Source observation is promoted.")
    );
}

#[test]
fn decides_a_review_on_what_the_stream_says() {
    let recorded = observed(&[("recorded", record(json!({})))]);
    let changed = observed(&[("changed", record(json!({})))]);
    let decide = |review: Review, history: &[Event], reason: &str| {
        review.decide(history, &row("observed"), reason, NOW)
    };
    assert_eq!(
        decide(Review::Reject, &recorded, " Not a card. "),
        Decision::Write(
            "catalog.source-observation.rejected",
            json!({ "reason": "Not a card." }),
            Outcome::done("rejected"),
        )
    );
    let deferred = Outcome {
        item: Some("item_1".into()),
        ..Outcome::done("deferred")
    };
    assert_eq!(
        decide(Review::Defer, &changed, "Later."),
        Decision::Write(
            "catalog.source-observation.deferred",
            json!({ "reason": "Later.", "deferredAt": NOW, "reviewStatus": "changed" }),
            deferred,
        )
    );
    let refused = |words: &str| Decision::End(Outcome::failed(words));
    for review in [Review::Reject, Review::Defer] {
        assert_eq!(decide(review, &recorded, " "), refused(review.unreasoned()));
        assert_eq!(
            decide(review, &[], "Later."),
            refused("Source observation must be recorded first.")
        );
        let odd = observed(&[("renamed", json!({}))]);
        assert_eq!(decide(review, &odd, "Later."), refused(review.failed()));
    }
    assert_eq!(
        decide(Review::Reject, &changed, " "),
        refused("Only observed source observations can transition.")
    );
    let settled = observed(&[("recorded", record(json!({}))), ("rejected", json!({}))]);
    assert_eq!(
        decide(Review::Defer, &settled, "Later."),
        refused("Only observed or changed source observations can be deferred.")
    );
}

#[test]
fn defers_the_candidates_that_still_need_it() {
    let defer = |changes: &[(&str, Value)]| {
        candidate::defer(&reviewed(changes), "job_1", "Left over.", ACTOR, NOW)
    };
    let skipped = |words: &str| {
        Decision::End(Outcome {
            status: "skipped-not-eligible",
            item: None,
            reason: Some(words.into()),
        })
    };
    assert_eq!(
        defer(&[]),
        skipped("Catalog Merge Candidate was not found.")
    );
    assert_eq!(
        defer(&[created("ready")]),
        skipped("Catalog Merge Candidate is ready.")
    );
    let ignored = [created("has-conflicts"), ("ignored", json!({}))];
    assert_eq!(
        defer(&ignored),
        skipped("Catalog Merge Candidate is rejected.")
    );
    assert_eq!(
        defer(&[("superseded", json!({}))]),
        Decision::End(Outcome::failed(
            "Catalog Merge Candidate must be created first."
        ))
    );
    let by = |reason: &str| ("deferred", json!({ "audit": { "reason": reason } }));
    assert_eq!(
        defer(&[created("stale"), by("Left over. (bulk job job_1)")]),
        Decision::End(Outcome::done("deferred"))
    );
    assert_eq!(
        defer(&[created("stale"), by("Left over. (bulk job job_2)")]),
        skipped("Catalog Merge Candidate is deferred.")
    );
    let moved = json!({ "identity": { "scopeRecordId": "scope_2" } });
    let split = json!({ "status": "ready", "remainingSnapshot": moved });
    let identity = json!({ "scopeRecordId": "scope_2" });
    let audit = json!({
        "action": "defer", "actor": { "userId": "usr_asker", "accountId": "acc_asker" },
        "reason": "Left over. (bulk job job_1)", "decidedAt": NOW,
        "beforeIdentity": identity, "afterIdentity": identity,
        "membershipChanges": { "addedObservationIds": [], "removedObservationIds": [] },
        "conflictResolutions": [],
    });
    assert_eq!(
        defer(&[
            created("ready"),
            ("split", split),
            ("marked-stale", json!({}))
        ]),
        Decision::Write(
            "catalog.merge-candidate.deferred",
            json!({ "candidateId": "cand_1", "deferredAt": NOW, "audit": audit }),
            Outcome::done("deferred"),
        )
    );
}

fn served(id: &str, outcome: Option<Value>) -> Served {
    Served {
        id: id.into(),
        ended: outcome.is_some(),
        outcome,
    }
}

fn outcome(id: &str, status: &'static str) -> Value {
    Outcome::done(status).value("observationId", Some(id))
}

#[test]
fn counts_what_a_job_has_reviewed() {
    let before = json!({ "total": 9 });
    let kept = json!({ "outcomes": [outcome("obs_0", "promoted"), outcome("obs_1", "failed")] });
    let units = || {
        vec![
            served("obs_1", Some(outcome("obs_1", "rejected"))),
            served("obs_2", None),
        ]
    };
    let told = job::observations("reject", &before, Some(&kept), units());
    assert!(!told.complete);
    assert_eq!(
        told.progress,
        json!({
            "phase": "processing", "completed": 2, "total": 9, "currentName": null,
            "status": "rejected",
        })
    );
    assert_eq!(
        told.result,
        json!({
            "requested": 9, "promoted": 1, "rejected": 1, "deferred": 0, "skipped": 0, "failed": 0,
            "outcomes": [outcome("obs_0", "promoted"), outcome("obs_1", "rejected")],
        })
    );
    // Once all have ended, the number a job began with no longer counts.
    let mut units = units();
    units[1] = served("obs_2", Some(outcome("obs_2", "reapplied")));
    let same = units.clone();
    let told = job::observations("reject", &before, None, units);
    assert!(told.complete);
    assert_eq!(told.progress["total"], 2);
    assert_eq!(told.progress["status"], "reapplied");
    assert_eq!(
        told.result["outcomes"],
        json!([outcome("obs_1", "rejected")])
    );
    // One that brings observations up to date lists other ends.
    let told = job::observations("reapply", &before, None, same);
    assert_eq!(
        told.result,
        json!({
            "requested": 2, "reapplied": 1, "skipped": 0, "failed": 0,
            "outcomes": [outcome("obs_2", "reapplied")],
        })
    );
    let mut lost = vec![served("obs_1", None)];
    lost[0].ended = true;
    assert!(!job::observations("reject", &before, None, lost).complete);
}

#[test]
fn counts_an_observation_of_a_running_job_by_one() {
    let queued = json!({
        "phase": "queued", "completed": 0, "total": 3, "currentName": null, "status": null,
    });
    let first = job::one_further(&queued, "rejected");
    assert_eq!(
        first,
        json!({
            "phase": "processing", "completed": 1, "total": 3, "currentName": null,
            "status": "rejected",
        })
    );
    let second = job::one_further(&first, "skipped");
    assert_eq!(
        (&second["completed"], &second["status"]),
        (&json!(2), &json!("skipped"))
    );
}

#[test]
fn settles_a_job_that_has_no_unit_left_to_end_it() {
    let queued = |total: u64| {
        json!({
            "phase": "queued", "completed": 0, "total": total, "currentName": null, "status": null,
        })
    };
    let ends = |settled: Settled| match settled {
        Settled::Completed { progress, result } => {
            assert_eq!(progress["phase"], "completed");
            assert_eq!(progress["total"], result["requested"]);
            result["requested"].as_u64()
        }
        _ => None,
    };
    let bare = |total: u64, result: Option<&Value>| {
        job::settle_observations("reject", &queued(total), result, vec![])
    };
    let mut short = queued(3);
    short["phase"] = "failed".into();
    let short = Settled::Short { progress: short };
    assert_eq!(bare(3, None), short);
    let empty = json!({ "requested": 3, "outcomes": [] });
    assert_eq!(bare(3, Some(&empty)), short);
    assert_eq!(ends(bare(0, None)), Some(0));
    // What an earlier release kept of a job without units still counts.
    let kept = json!({ "outcomes": [outcome("obs_0", "promoted")] });
    assert_eq!(ends(bare(3, Some(&kept))), Some(1));
    // A job that has some of its units is done with those.
    let some = || vec![served("obs_1", Some(outcome("obs_1", "rejected")))];
    assert_eq!(
        ends(job::settle_observations("reject", &queued(3), None, some())),
        Some(1)
    );
    let mut lost = some();
    lost[0].outcome = None;
    assert_eq!(
        job::settle_observations("reject", &queued(1), None, lost),
        Settled::Open
    );
    // A scope's job is not.
    let settled = job::settle_candidates(&queued(3), some());
    let Settled::Short { progress } = settled else {
        panic!("a scope that lost candidates is not complete");
    };
    assert_eq!(
        progress,
        json!({
            "phase": "failed", "completed": 1, "total": 3, "currentName": null,
            "status": "rejected",
        })
    );
    assert_eq!(ends(job::settle_candidates(&queued(1), some())), Some(1));
    assert_eq!(ends(job::settle_candidates(&queued(0), vec![])), Some(0));
}

#[test]
fn counts_what_a_scope_has_deferred() {
    let told = |id: &str, status| Outcome::done(status).value("candidateId", Some(id));
    let units = vec![
        served("cand_1", Some(told("cand_1", "deferred"))),
        served("cand_2", Some(told("cand_2", "skipped-not-eligible"))),
    ];
    let whole = job::candidates(&json!({ "total": 2 }), units.clone());
    assert!(whole.complete);
    assert_eq!(
        whole.progress,
        json!({
            "phase": "completed", "completed": 2, "total": 2, "currentName": null,
            "status": "skipped",
        })
    );
    assert_eq!(
        whole.result,
        json!({
            "requested": 2, "promoted": 0, "deferred": 1, "skippedNotEligible": 1, "failed": 0,
            "outcomes": [told("cand_1", "deferred"), told("cand_2", "skipped-not-eligible")],
        })
    );
    // A candidate whose unit is gone keeps the job open.
    let lost = job::candidates(&json!({ "total": 3 }), units);
    assert!(!lost.complete);
    assert_eq!(lost.progress["total"], 3);
}

#[test]
fn counts_a_candidate_of_a_running_job_by_one() {
    let first = job::one_more(&json!({ "completed": 0, "total": 3 }), "deferred").unwrap();
    let counts = |promoted, deferred, skipped, failed| {
        json!({
            "promoted": promoted, "deferred": deferred, "skippedNotEligible": skipped,
            "failed": failed,
        })
    };
    assert_eq!(
        first,
        json!({
            "phase": "processing", "completed": 1, "total": 3, "currentName": null,
            "status": "deferred", "counts": counts(0, 1, 0, 0),
        })
    );
    let second = job::one_more(&first, "skipped-not-eligible").unwrap();
    assert_eq!(second["status"], "skipped");
    assert_eq!(second["counts"], counts(0, 1, 1, 0));
    // A worker of an earlier release left no counts, so they are taken from the units.
    assert_eq!(
        job::one_more(&json!({ "completed": 1, "total": 3 }), "failed"),
        None
    );
    let failed = Outcome::failed("No.").value("candidateId", Some("cand_1"));
    let units = vec![
        served("cand_1", Some(failed)),
        Served {
            id: "cand_2".into(),
            ended: false,
            outcome: None,
        },
    ];
    let told = job::counted(job::candidates(&json!({ "total": 3 }), units));
    assert_eq!(told["counts"], counts(0, 0, 0, 1));
    assert_eq!((&told["completed"], &told["total"]), (&json!(1), &json!(3)));
}

#[test]
fn says_what_a_job_was_asked() {
    let payload = json!({
        "action": "defer", "selectionMode": "filter", "observationIds": [],
        "scope": { "search": " pika ", "status": "", "setId": "base1", "expansionId": " base2 " },
        "reason": "Later.", "reapplyProfileMode": "newest", "promoteAsDraft": "true",
    });
    assert_eq!(
        Value::Object(job::asked(&payload)),
        json!({
            "action": "defer", "selectionMode": "filter", "observationIds": [],
            "scope": { "search": "pika", "setId": "base2" },
            "reason": "Later.", "profileSnapshot": null, "reapplyProfileMode": null,
            "promoteAsDraft": false,
        })
    );
}

/// What this crate does is what this text says. A change of it belongs here too.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            JOBS,
            "  async function processNextBulkReviewJob(",
            "\n  }\n",
            0xb023_8a3b_e6fc_b54c,
        ),
        (
            JOBS,
            "  async function reconcileTerminalBulkReviewJobs(",
            "\n  }\n",
            0xe96d_8f0d_eab4_c369,
        ),
        (
            JOBS,
            "  async function bulkReviewParentUpdateAfterWorkUnit(",
            "\n  }\n",
            0xc2f2_5ac2_faea_4dbf,
        ),
        (
            PROGRESS,
            "export async function bulkReviewProgressWhileUnitsAreOpen(",
            "\n}\n",
            0x6d55_426c_5ac6_f0ab,
        ),
        (
            JOBS,
            "  async function bulkReviewParentUpdateFromWorkUnits(",
            "\n  }\n",
            0x8d26_e0cb_27c6_210b,
        ),
        (
            CANDIDATE_JOBS,
            "  async function processNextCatalogMergeCandidateBulkJob(",
            "\n  }\n",
            0x6f4b_3ef8_6291_8e44,
        ),
        (
            CANDIDATE_JOBS,
            "  async function recordUnitTerminal(",
            "\n  }\n",
            0x6f78_aba6_abd2_96fa,
        ),
        (
            CANDIDATE_JOBS,
            "  async function countFinishedUnitsOfCancelledJob(",
            "\n  }\n",
            0xa13e_006d_e085_9a21,
        ),
        (
            CANDIDATE_JOBS,
            "  async function reviewCandidate(",
            "\n  }\n",
            0x20eb_da89_5166_f9c2,
        ),
        (
            CANDIDATE_JOBS,
            "  async function reconcileTerminalCatalogMergeCandidateBulkJobs(",
            "\n  }\n",
            0x7b77_ac69_6eac_40c0,
        ),
        (
            CANDIDATE_JOBS,
            "  async function parentUpdateAfterWorkUnit(",
            "\n  }\n",
            0xa6f6_a5f2_abb0_5f3e,
        ),
        (
            CANDIDATE_JOBS,
            "  async function parentUpdateFromWorkUnits(",
            "\n  }\n",
            0xd963_f065_b616_c38c,
        ),
        (
            CANDIDATE_JOBS,
            "export function toCatalogMergeCandidateBulkJob(",
            "\n}\n",
            0xe241_66ee_9231_2a1f,
        ),
        (
            CANDIDATE_JOBS,
            "export function toCatalogMergeCandidateBulkJobEventSnapshot(",
            "\n}\n",
            0x8707_ccfa_acbb_77b8,
        ),
        (
            CANDIDATE_JOBS,
            "\nfunction readClaimableCatalogMergeCandidateBulkJob(",
            "\n}\n",
            0xdd80_4141_b0f2_c03b,
        ),
        (
            CANDIDATE_JOBS,
            "export function summarizeCatalogMergeCandidateBulkOutcomes(",
            "\n}\n",
            0xb4d9_03de_7380_0638,
        ),
        (
            CANDIDATE_JOBS,
            "\nfunction readCatalogMergeCandidateBulkJobDiscriminator(",
            "\n}\n",
            0xca45_3d24_7282_db03,
        ),
        (
            CANDIDATE_JOBS,
            "\nfunction deferredOutcome(",
            "\n}\n",
            0x085e_b438_56aa_4eef,
        ),
        (
            CANDIDATE_JOBS,
            "\nfunction skippedNotEligible(",
            "\n}\n",
            0x191d_832c_6cd7_541d,
        ),
        (
            CANDIDATE_JOBS,
            "\nfunction unitTerminalState(",
            "\n}\n",
            0x49f6_19e0_6c6a_170b,
        ),
        (
            CANDIDATE_JOBS,
            "\nfunction progressStatus(",
            "\n}\n",
            0xe639_ac77_20e9_0df6,
        ),
        (
            REVIEWS,
            "  async function planObservationReview(",
            "\n  }\n",
            0x5083_bf67_eeba_319b,
        ),
        (
            REVIEWS,
            "export function observationReviewFailureReason(",
            "\n}\n",
            0x366f_7747_f748_0853,
        ),
        (
            RETRIES,
            "export function isPassingConflict(",
            "\n}\n",
            0xb88a_9d45_6459_0821,
        ),
        (
            RETRIES,
            "export function withBulkReviewRetryPause<",
            "\n}\n",
            0x483d_00af_52a2_20bb,
        ),
        (
            RETRIES,
            "\nasync function claimableJobs(",
            "\n}\n",
            0x6d90_73c4_61df_b763,
        ),
        (
            READER_WAIT,
            "export function createPromotionReaderWait(",
            "\n}\n",
            0x2f9f_b55a_2fe2_1e98,
        ),
        (
            READER_WAIT,
            "\nfunction describe(",
            "\n}\n",
            0x62da_6250_6c11_08f9,
        ),
        (
            SERIALIZED,
            "export function toSourceObservationBulkJob(",
            "\n}\n",
            0xf75c_dfab_d749_0f47,
        ),
        (
            SERIALIZED,
            "export function toSourceObservationBulkJobEventSnapshot(",
            "\n}\n",
            0x549a_d512_05fc_6254,
        ),
        (
            SERIALIZED,
            "export function toClaimedSourceObservationBulkJobFromWorkUnitClaim(",
            "\n}\n",
            0xc8e8_ae16_780b_4ea0,
        ),
        (
            SERIALIZED,
            "export function normalizeBulkJobScope(",
            "\n}\n",
            0x0528_61e4_4ae0_e08c,
        ),
        (
            SERIALIZED,
            "export function summarizePromotionOutcomes(",
            "\n}\n",
            0xfb8a_7df8_0427_bdfe,
        ),
        (
            SERIALIZED,
            "export function bulkResultOutcomes(",
            "\n}\n",
            0x7da6_b067_1331_d849,
        ),
        (
            SERIALIZED,
            "export function isPromotionOutcome(",
            "\n}\n",
            0x9dc9_4146_e852_1e30,
        ),
        (
            SERIALIZED,
            "export function workUnitTerminalState(",
            "\n}\n",
            0xbb66_86dd_753d_f414,
        ),
        (
            SERIALIZED,
            "export function failedBulkWorkUnitOutcome(",
            "\n}\n",
            0xa335_2e78_9183_4215,
        ),
        (
            SERIALIZED,
            "export function bulkProgress(",
            "\n}\n",
            0x6cc4_bee2_f6d1_af48,
        ),
        (
            IDENTITY,
            "export function catalogMergeCandidateReviewActor(",
            "\n}\n",
            0x0fe2_0c99_c4c0_3737,
        ),
        (
            DOMAIN,
            "    case \"RejectSourceObservation\":",
            "\n    default:",
            0x90b8_9759_d3bc_6995,
        ),
        (
            DOMAIN,
            "export const evolveSourceObservation:",
            "\n};\n",
            0x050f_6d88_4885_9462,
        ),
        (
            DOMAIN,
            "export const evolveSourceObservationWithoutSourcePayload:",
            "\n};\n",
            0xc76a_ba37_67ab_2b0d,
        ),
        (
            DOMAIN,
            "\nfunction requireObserved(",
            "\n}\n",
            0x25c2_a7e0_6c7a_a94b,
        ),
        (
            DOMAIN,
            "\nfunction requireReviewable(",
            "\n}\n",
            0x032e_c2e3_3ad7_ae4a,
        ),
        (
            DOMAIN,
            "\nfunction evolveSourceObservationRecord(",
            "\n}\n",
            0x513d_46bf_7acb_5088,
        ),
        (
            DOMAIN,
            "\nfunction sourceProfileKeyFromEvent(",
            "\nfunction assertLaunchProfileMarker(",
            0xbf61_3e20_70f6_2bae,
        ),
        (
            DOMAIN,
            "\nfunction requireLaunchProfileMarker(",
            "\n}\n",
            0xc7d7_6c74_ec17_26f8,
        ),
        (
            CANDIDATES,
            "    case \"DeferCatalogMergeCandidate\": {",
            "    case \"PlanCatalogMergeCandidatePromotion\": {",
            0x5959_398e_ad74_a6a1,
        ),
        (
            CANDIDATES,
            "export const evolveCatalogMergeCandidate:",
            "\n};\n",
            0xdce6_898b_bb1e_d769,
        ),
        (
            CANDIDATES,
            "\nfunction requireRefreshable(",
            "\n}\n",
            0xe351_fdd2_8eb5_bf40,
        ),
        (
            CANDIDATES,
            "\nfunction requireReviewActionable(",
            "\n}\n",
            0xff2b_840b_6df1_5f0c,
        ),
        (
            CANDIDATES,
            "\nfunction requireSnapshot(",
            "\n}\n",
            0xc2f2_d32e_3ea9_7567,
        ),
        (
            CANDIDATES,
            "\nfunction normalizeReviewActor(",
            "\n}\n",
            0x93c6_e6bd_aeb9_54fd,
        ),
        (
            CANDIDATES,
            "\nfunction actionAudit(",
            "\n}\n",
            0x8ce1_7c83_960c_ce6b,
        ),
        (
            CANDIDATES,
            "\nfunction membershipChanges(",
            "\n}\n",
            0xc582_1a52_ad2c_f913,
        ),
        (
            CANDIDATES,
            "\nfunction requireText(",
            "\n}\n",
            0x1287_6d76_3942_53b8,
        ),
        (
            CANDIDATE_REVIEWS,
            "  async function loadCatalogMergeCandidateForReview(",
            "\n  }\n",
            0x93f5_4ebf_e11d_b751,
        ),
        (
            CANDIDATE_REVIEWS,
            "  async function applyCatalogMergeCandidateReviewAtVersion(",
            "\n  }\n",
            0xf1db_4759_2487_0256,
        ),
        (
            WINDOWS,
            "export async function runProviderSendJob<",
            "\n}\n",
            0x6a68_b33d_9543_740c,
        ),
        (
            COUNTS,
            "export function recordBulkReviewControlPlaneTelemetry(",
            "\n}\n",
            0x0dc6_95dd_3bca_6d6e,
        ),
        (
            COUNTS,
            "export function promotionScopeTelemetryRef(",
            "\n}\n",
            0xba5c_2234_79ef_8ba8,
        ),
        (
            EVENTS,
            "export function normalizeCatalogControlPlaneTelemetryEvent(",
            "\n}\n",
            0x889d_e66b_0520_b7c8,
        ),
        (
            EVENTS,
            "function safeTelemetryDimension(",
            "\n}\n",
            0xa54c_19bd_08fe_6296,
        ),
        (
            METRICS,
            "export function catalogIntegrationJobAttributes(",
            "\n}\n",
            0x6450_9de4_298f_86af,
        ),
        (
            METRICS,
            "export function catalogControlPlaneEventAttributes(",
            "\n}\n",
            0x5ea9_cc23_1ad5_a91d,
        ),
    ];
    assert_eq!(moved(&pins), Vec::<String>::new());
}

/// The pinned texts that changed, with the pin each has now. Each is from its first mark up to its
/// second, or a whole file if the first is empty and the second its name.
pub(crate) fn moved(pins: &[(&str, &str, &str, u64)]) -> Vec<String> {
    let read = |(text, from, to, pin): &(&str, &str, &str, u64)| {
        let text = text.replace('\r', "");
        let start = text.find(from).unwrap();
        let end = match *from {
            "" => text.len(),
            _ => start + text[start..].find(to).unwrap(),
        };
        let bytes = text[start..end].bytes();
        let hash = bytes.fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
        (hash != *pin).then(|| format!("{from}{to}|{hash:#018x}"))
    };
    pins.iter().filter_map(read).collect()
}

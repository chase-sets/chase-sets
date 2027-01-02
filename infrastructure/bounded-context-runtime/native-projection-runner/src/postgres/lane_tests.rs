use super::*;
use serde_json::json;
use std::num::NonZeroU32;

const SCHEDULE: Schedule = Schedule {
    name: "job:pricing.some-jobs.lane-1",
    target: "pricing",
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    pass_timeout: Duration::from_secs(40),
};
const SLICE: Duration = Duration::from_secs(5);
const UNITS: Units = Units {
    table: "some_work_units",
    kinds: &["dismiss"],
    workflow_limit: 1,
    job_limit: 1,
};

fn jobs() -> Jobs {
    Jobs::new("some_jobs", "some_job_events", &["refresh"])
}

fn record() -> Record {
    Record {
        id: "job_1".into(),
        kind: "refresh".into(),
        status: DurableJobStatus::Running,
        payload: json!({}),
        progress: json!({"phase": "processing"}),
        result: None,
        error_message: None,
        event_context: None,
        attempt: 1,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        started_at: Some("2026-01-01T00:00:01.000Z".into()),
        completed_at: None,
        updated_at: "2026-01-01T00:00:01.000Z".into(),
    }
}

#[test]
fn a_lane_holds_its_claims_under_its_own_name() {
    let plan = Plan::new(&SCHEDULE, SLICE, jobs(), "worker-1").unwrap();
    assert_eq!(plan.owner, "worker-1:job:pricing.some-jobs.lane-1");
    // Whichever process has the lane next resumes what this one parked.
    assert_eq!(plan.parked, "parked:job:pricing.some-jobs.lane-1");
    assert_eq!(plan.target, "pricing");
    assert_eq!(plan.jobs.channel, "durable_job_events");
    assert!(plan.units().is_err());
    assert_eq!(CLAIM_MS, CLAIM.as_millis().to_string());
}

#[test]
fn a_lane_that_cannot_keep_its_claims_is_refused() {
    let refused = |schedule: Schedule, slice, jobs| {
        assert_eq!(
            Plan::new(&schedule, slice, jobs, "worker-1").err(),
            Some(Error::Identity)
        );
    };
    let units = |units| Jobs {
        units: Some(units),
        ..jobs()
    };
    // A pass that could outlast its claims, or has no time left after its slice.
    let long = Schedule {
        pass_timeout: CLAIM,
        ..SCHEDULE
    };
    refused(long, SLICE, jobs());
    refused(SCHEDULE, Duration::ZERO, jobs());
    refused(SCHEDULE, Duration::from_secs(21), jobs());
    refused(
        SCHEDULE,
        SLICE,
        Jobs::new("some_jobs", "events; DROP", &["refresh"]),
    );
    // Nothing to claim.
    refused(
        SCHEDULE,
        SLICE,
        Jobs::new("some_jobs", "some_job_events", &[]),
    );
    refused(
        SCHEDULE,
        SLICE,
        units(Units {
            kinds: &[],
            ..UNITS
        }),
    );
    refused(
        SCHEDULE,
        SLICE,
        units(Units {
            workflow_limit: 0,
            ..UNITS
        }),
    );
    refused(
        SCHEDULE,
        SLICE,
        units(Units {
            job_limit: 0,
            ..UNITS
        }),
    );
    refused(
        SCHEDULE,
        SLICE,
        units(Units {
            table: "Units",
            ..UNITS
        }),
    );

    let only_units = Jobs {
        kinds: &[],
        ..units(UNITS)
    };
    let plan = Plan::new(&SCHEDULE, Duration::from_secs(20), only_units, "worker-1").unwrap();
    assert!(plan.units().is_ok());
}

#[test]
fn a_lane_claims_the_units_of_several_kinds_of_jobs() {
    const LATER: Units = Units {
        kinds: &["create", "import"],
        workflow_limit: 3,
        job_limit: 2,
        ..UNITS
    };
    let plan = |kinds, units, later| {
        let jobs = Jobs {
            units,
            later,
            ..Jobs::new("some_jobs", "some_job_events", kinds)
        };
        Plan::new(&SCHEDULE, SLICE, jobs, "worker-1")
    };
    let both = plan(&["refresh", "import", "dismiss"], Some(UNITS), &[LATER]).unwrap();
    assert_eq!(both.unit_kinds, ["dismiss", "create", "import"]);
    // A kind it claims both ways waits as a job while units of it wait.
    assert_eq!(both.cut_kinds, ["import", "dismiss"]);
    let first = plan(&["refresh"], Some(UNITS), &[]).unwrap();
    assert_eq!(first.unit_kinds, ["dismiss"]);
    assert!(first.cut_kinds.is_empty());

    // One that looks for whole jobs first must not cut any of them.
    let whole_first = |kinds| {
        let jobs = Jobs {
            units: Some(UNITS),
            whole_first: true,
            ..Jobs::new("some_jobs", "some_job_events", kinds)
        };
        Plan::new(&SCHEDULE, SLICE, jobs, "worker-1").map(|plan| plan.jobs.whole_first)
    };
    assert!(!first.jobs.whole_first);
    assert_eq!(whole_first(&["refresh"]), Ok(true));
    assert_eq!(whole_first(&["refresh", "dismiss"]), Err(Error::Identity));

    let refused = |later: &'static [Units]| {
        let refused = plan(&["refresh"], Some(UNITS), later).err();
        assert_eq!(refused, Some(Error::Identity));
    };
    refused(&[Units {
        table: "other_work_units",
        ..LATER
    }]);
    refused(&[Units {
        kinds: &[],
        ..LATER
    }]);
    refused(&[
        LATER,
        Units {
            workflow_limit: 0,
            ..LATER
        },
    ]);
    refused(&[Units {
        job_limit: 0,
        ..LATER
    }]);
    let alone = plan(&["refresh"], None, &[LATER]).err();
    assert_eq!(alone, Some(Error::Identity));
}

#[test]
fn a_lane_keeps_to_the_limits_its_worker_was_told() {
    let plan = || {
        let jobs = Jobs {
            units: Some(UNITS),
            ..jobs()
        };
        Plan::new(&SCHEDULE, SLICE, jobs, "worker-1").unwrap()
    };
    let both = |workflow, job| Limits { workflow, job };
    assert_eq!(plan().within(None).unwrap().limits_of(&UNITS), both(1, 1));
    let told = plan().within(Some(both(3, 2))).unwrap();
    assert_eq!(told.limits_of(&UNITS), both(3, 2));
    for none in [both(0, 2), both(2, 0)] {
        assert_eq!(plan().within(Some(none)).err(), Some(Error::Identity));
    }
}

#[test]
fn a_lane_ends_only_jobs_whose_units_it_claims() {
    let refused = |units, reconciled| {
        let jobs = Jobs {
            units,
            reconciled,
            ..jobs()
        };
        Plan::new(&SCHEDULE, SLICE, jobs, "worker-1").err()
    };
    let identity = Some(Error::Identity);
    assert_eq!(refused(Some(UNITS), &["dismiss"]), None);
    assert_eq!(refused(Some(UNITS), &["dismiss", "refresh"]), identity);
    assert_eq!(refused(None, &["refresh"]), identity);
}

#[test]
fn a_claim_is_left_as_its_work_stopped() {
    let left = |step, fate| Ok(Some((step, fate)));
    for (stopping, spent) in [(false, false), (false, true), (true, false), (true, true)] {
        let after = |halt| after(halt, stopping, spent);
        // Only a worker that was told to stop gives back what the slice cut short.
        let kept = if stopping { Step::HandOff } else { Step::Park };
        assert_eq!(after(Halt::Pause), left(kept, Fate::Kept));
        assert_eq!(after(Halt::Lost), Ok(None));
        let (words, ended) = (Some("No.".into()), Fate::Ended { acted: true });
        assert_eq!(
            after(Halt::Fail("No.".into())),
            left(Step::Fail(words), ended)
        );
        for error in [Error::Drain, Error::Lease] {
            assert_eq!(after(error.into()), Err(error));
        }
        for error in [Error::Handler, Error::State] {
            assert_eq!(after(error.into()), left(Step::Fail(None), Fate::Failed));
        }
        // What may pass is tried again, but a unit that was tried too often only for a
        // reservation. A job's store counts the attempts itself.
        assert_eq!(
            after(Error::Unsettled.into()),
            left(Step::Release, Fate::Failed)
        );
        for error in [Error::Database, Error::Session] {
            let tried = if spent {
                Step::Fail(None)
            } else {
                Step::Release
            };
            assert_eq!(after(error.into()), left(tried, Fate::Failed));
        }
    }
}

#[test]
fn a_lane_is_told_what_became_of_a_claim_it_left() {
    assert_eq!(Step::Park.outcome(), None);
    assert_eq!(Step::HandOff.outcome(), Some(Outcome::Released));
    assert_eq!(Step::Release.outcome(), Some(Outcome::Released));
    assert_eq!(Step::Fail(None).outcome(), Some(Outcome::Failed));
    let told = [UnitState::Completed, UnitState::Skipped, UnitState::Failed];
    let told = told.map(|state| Outcome::from(state).as_str());
    assert_eq!(told, ["completed", "skipped", "failed"]);
}

#[test]
fn a_unit_s_claim_says_how_many_were_lost_before_it() {
    for (token, before) in [
        ("durable-job-claim_01ARZ3NDEKTSV4RRFFQ69G5FAV", 0),
        ("durable-job-claim_01ARZ3NDEKTSV4RRFFQ69G5FAV~1", 1),
        ("durable-job-claim_01ARZ3NDEKTSV4RRFFQ69G5FAV~10", 10),
        ("durable-job-claim_01ARZ3NDEKTSV4RRFFQ69G5FAV~", 0),
        ("", 0),
    ] {
        assert_eq!(lost(token), before, "{token}");
    }
}

#[test]
fn only_a_reservation_that_an_append_met_is_settled() {
    let undone = |halt: Halt| undoes(&halt);
    assert_eq!(undone(Error::Unsettled.into()), Error::Unsettled);
    for halt in [
        Halt::Lost,
        Halt::Pause,
        Halt::Fail("No.".into()),
        Error::Database.into(),
        Error::Lease.into(),
        Error::State.into(),
    ] {
        assert_eq!(undone(halt), Error::State);
    }
}

#[test]
fn a_pass_counts_what_the_worker_accepts() {
    let mut tally = Tally::default();
    tally.unclaimed("job_1");
    for (job, fate) in [
        ("job_2", Fate::Ended { acted: true }),
        ("job_2", Fate::Ended { acted: false }),
        ("job_3", Fate::Lost),
        ("job_4", Fate::Failed),
        ("job_4", Fate::Failed),
        ("job_5", Fate::Kept),
    ] {
        tally.claimed(job, fate);
    }
    let done = tally.done();
    let (due, ran, acted) = (7, 3, 2);
    assert_eq!(done.pass, JobPass::Ran { due, ran, acted });
    let failed: Vec<_> = done.failed.iter().map(|f| f.item.as_str()).collect();
    assert_eq!(failed, ["job_1", "job_4"]);
    assert!(done.failed.iter().all(|failed| failed.code.is_none()));
    assert!(done.amounts.is_empty());
    assert!(ran + done.failed.len() as u64 <= due);
}

#[test]
fn a_pass_counts_the_jobs_it_ended_without_a_claim() {
    let mut tally = Tally::default();
    for (job, ended) in [
        ("job_1", Ok(true)),
        ("job_2", Ok(false)),
        // The jobs after one that its lane cannot end are still reached.
        ("job_3", Err(Error::Handler)),
        ("job_4", Err(Error::State)),
    ] {
        assert_eq!(tally.reconciled(job, ended), Ok(()));
    }
    for error in [Error::Database, Error::Lease, Error::Drain] {
        assert_eq!(tally.reconciled("job_5", Err(error)), Err(error));
    }
    let done = tally.done();
    let (due, ran, acted) = (3, 1, 1);
    assert_eq!(done.pass, JobPass::Ran { due, ran, acted });
    let failed: Vec<_> = done.failed.iter().map(|f| f.item.as_str()).collect();
    assert_eq!(failed, ["job_3", "job_4"]);
}

#[test]
fn a_pass_counts_what_was_done_before_its_claims() {
    let mut tally = Tally::default();
    assert!(!tally.add(JobPass::NotDue.into()));
    let idle = JobPass::Ran {
        due: 0,
        ran: 0,
        acted: 0,
    };
    assert!(!tally.add(idle.into()));
    let refused = Failed {
        item: "requeued.msg_1.2".into(),
        code: Some("busy".into()),
    };
    // One that was tried is something, whatever came of it.
    assert!(
        tally.add(Done {
            failed: vec![refused.clone()],
            ..JobPass::Ran {
                due: 1,
                ran: 0,
                acted: 0
            }
            .into()
        })
    );
    tally.claimed("job_1", Fate::Ended { acted: true });
    let done = tally.done();
    let (due, ran, acted) = (2, 1, 1);
    assert_eq!(done.pass, JobPass::Ran { due, ran, acted });
    assert_eq!(done.failed, [refused]);
}

#[test]
fn a_job_is_named_as_a_reply_may_name_it() {
    assert_eq!(named("job_01ARYZ6S41.a-b"), "job_01ARYZ6S41.a-b");
    assert_eq!(named("job 1=x\n\u{e9}"), "job_1_x__");
    assert_eq!(named(""), "_");
    assert_eq!(named(&"j".repeat(200)), "j".repeat(96));
}

#[test]
fn a_job_appends_in_the_context_it_was_asked_in() {
    let asked = |event_context| Record {
        event_context,
        ..record()
    };
    let stored = json!({
        "tenantId": "tnt_1",
        "trace": {"traceId": "trace"},
        "audit": {"performedByUserId": "usr_1", "forAccountId": "acc_1"},
    });
    let context = asked(Some(stored.clone())).context().unwrap();
    assert_eq!(
        context.audit,
        Audit {
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            tenant_id: "tnt_1".into(),
        }
    );
    assert_eq!(context.trace_id.as_deref(), Some("trace"));
    assert_eq!(context.span_id, None);
    let mut untraced = stored.clone();
    untraced.as_object_mut().unwrap().remove("trace");
    assert_eq!(asked(Some(untraced)).context().unwrap().trace_id, None);
    assert_eq!(asked(None).context(), None);
    for missing in ["tenantId", "audit"] {
        let mut stored = stored.clone();
        stored.as_object_mut().unwrap().remove(missing);
        assert_eq!(asked(Some(stored)).context(), None, "{missing}");
    }
}

#[test]
fn a_status_event_is_the_store_s_public_snapshot() {
    let told = Record {
        event_context: Some(json!({"tenantId": "tnt_1"})),
        payload: json!({"secret": 1}),
        ..record()
    }
    .public();
    assert_eq!(told["jobId"], "job_1");
    assert_eq!(told["status"], "running");
    assert_eq!(told["progress"], json!({"phase": "processing"}));
    let text = told.to_string();
    assert!(
        !text.contains("secret") && !text.contains("tnt_1"),
        "{text}"
    );
}

#[test]
fn a_stored_text_is_read_as_json_again() {
    assert_eq!(parsed(json!({"a": 1})), Ok(Some(json!({"a": 1}))));
    assert_eq!(parsed(json!("{\"a\":1}")), Ok(Some(json!({"a": 1}))));
    for none in [Value::Null, json!("null")] {
        assert_eq!(parsed(none), Ok(None));
    }
    // Its job is tried again, and not failed for good.
    assert_eq!(parsed(json!("not json")), Err(Error::Database));
}

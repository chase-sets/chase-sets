use std::{
    future::{Future, ready},
    pin::pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_shopping_job_status::{
    StatusEndpointError, StatusQuery, StatusReadError, StatusReader, StatusRefusal, StatusRow,
    get_job_status, read_status,
};
use serde_json::Value;

const EXPECTED_QUERY: &str = concat!(
    "SELECT job_id, job_kind, status, progress, result, error_message, ",
    "created_at, started_at, completed_at, updated_at FROM discovery_google_shopping_sync_jobs ",
    "WHERE job_id = $1",
);
const FIXTURE: &str = include_str!("../../../api/test-support/sync-job-status-fixture.json");

struct FixtureReader<'a> {
    expected_id: &'a str,
    response: Mutex<Option<Result<Option<StatusRow>, &'static str>>>,
}

impl StatusReader for FixtureReader<'_> {
    type Error = &'static str;

    fn read(
        &self,
        query: StatusQuery<'_>,
    ) -> impl Future<Output = Result<Option<StatusRow>, Self::Error>> + Send {
        let (sql, params) = query.sql_and_params();
        assert_eq!(
            sql.split_whitespace().collect::<Vec<_>>().join(" "),
            EXPECTED_QUERY
        );
        assert_eq!(params, [self.expected_id]);
        ready(self.response.lock().unwrap().take().expect("one read only"))
    }
}

fn read_once(
    job_id: &str,
    response: Result<Option<StatusRow>, &'static str>,
) -> Result<Option<Value>, StatusReadError<&'static str>> {
    let reader = FixtureReader {
        expected_id: job_id,
        response: Mutex::new(Some(response)),
    };
    let result =
        match pin!(read_status(&reader, job_id)).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("fixture reader must complete immediately"),
        };
    assert!(reader.response.lock().unwrap().is_none());
    result
}

fn cases() -> Vec<Value> {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    fixture["cases"].as_array().unwrap().clone()
}

fn row(wire: &Value) -> StatusRow {
    let text = |key: &str| wire[key].as_str().unwrap().to_owned();
    let optional = |key: &str| wire[key].as_str().map(str::to_owned);
    StatusRow {
        job_id: text("jobId"),
        job_kind: text("jobKind"),
        status: text("status"),
        progress: wire["progress"].clone(),
        result: (!wire["result"].is_null()).then(|| wire["result"].clone()),
        error_message: optional("errorMessage"),
        created_at: text("createdAt"),
        started_at: optional("startedAt"),
        completed_at: optional("completedAt"),
        updated_at: text("updatedAt"),
    }
}

#[test]
fn uses_the_incumbent_wire_for_all_four_database_states() {
    let cases = cases();
    assert_eq!(
        cases
            .iter()
            .map(|wire| wire["status"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["queued", "running", "completed", "failed"],
    );
    for wire in cases {
        let job = row(&wire);
        let job_id = job.job_id.clone();
        assert_eq!(read_once(&job_id, Ok(Some(job))), Ok(Some(wire)));
    }
}

#[test]
fn does_not_normalize_ids_or_erase_reader_failure() {
    assert_eq!(read_once(" job+missing ", Ok(None)), Ok(None));
    assert_eq!(
        read_once("missing", Err("read failed")),
        Err(StatusReadError::Read("read failed")),
    );
}

#[test]
fn rejects_unexpected_job_identity_and_invalid_stored_state() {
    let mut job = row(&cases()[0]);
    assert_eq!(
        read_once("different", Ok(Some(row(&cases()[0])))),
        Err(StatusReadError::UnexpectedJob),
    );
    job.status = "unrecognized".into();
    let job_id = job.job_id.clone();
    assert_eq!(
        read_once(&job_id, Ok(Some(job))),
        Err(StatusReadError::UnknownStatus),
    );
}

#[test]
fn endpoint_matches_the_incumbent_access_denials_without_reading() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../api/feed-rows-route-fixture.json")).unwrap();
    let cases = fixture["denials"].as_array().unwrap();
    assert_eq!(cases.len(), 4);
    for case in cases {
        let permissions = case["permissions"].as_array().map(|values| {
            values
                .iter()
                .map(|v| v.as_str().unwrap())
                .collect::<Vec<_>>()
        });
        let reader = FixtureReader {
            expected_id: "never read",
            response: Mutex::new(Some(Err("storage must not be consulted"))),
        };
        let StatusEndpointError::Refused(refusal) = run_endpoint(
            &reader,
            permissions.as_deref(),
            case["hasContext"].as_bool().unwrap(),
            "job_denied",
        )
        .unwrap_err() else {
            panic!("denial entered storage: {case}");
        };
        assert_eq!(
            u64::from(refusal.status()),
            case["status"].as_u64().unwrap()
        );
        assert_eq!(refusal.code(), case["code"].as_str().unwrap());
        assert_eq!(refusal.message_key(), case["messageKey"].as_str().unwrap());
        assert!(reader.response.lock().unwrap().is_some(), "{case}");
    }
}

#[test]
fn authorized_endpoint_keeps_the_wire_snapshot_missing_and_internal_failure_distinct() {
    let wire = &cases()[0];
    let job = row(wire);
    let id = job.job_id.clone();
    for (response, expected) in [
        (Ok(Some(job)), Ok(wire.clone())),
        (
            Ok(None),
            Err(StatusEndpointError::Refused(StatusRefusal::NotFound)),
        ),
        (
            Err("unavailable"),
            Err(StatusEndpointError::Read(StatusReadError::Read(
                "unavailable",
            ))),
        ),
    ] {
        let reader = FixtureReader {
            expected_id: &id,
            response: Mutex::new(Some(response)),
        };
        assert_eq!(
            run_endpoint(&reader, Some(&["google-shopping.manage"]), true, &id),
            expected,
        );
        assert!(reader.response.lock().unwrap().is_none());
    }
    assert_eq!(StatusRefusal::NotFound.status(), 404);
    assert_eq!(StatusRefusal::NotFound.code(), "not_found");
    assert_eq!(
        StatusRefusal::NotFound.message_key(),
        "discovery.googleShoppingOperations.api.syncJob.notFound"
    );
}

fn run_endpoint(
    reader: &FixtureReader<'_>,
    permissions: Option<&[&str]>,
    has_context: bool,
    job_id: &str,
) -> Result<Value, StatusEndpointError<&'static str>> {
    match pin!(get_job_status(reader, permissions, has_context, job_id))
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("fixture reader must complete immediately"),
    }
}

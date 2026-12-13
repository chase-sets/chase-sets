use catalog_scope_sync_count_quote::{
    CountAccountSlot, HISTORICAL_RESULTS_SQL, HistoricalResult, HistoricalResultsQuery,
    LATEST_DEBIT_SQL, LatestDebit, LatestDebitQuery, LatestObservation, QUOTE_STATE_SQL, QuoteId,
    QuoteStateQuery, QuoteStateRow, ReadRetainedQuoteError, RetainedQuoteReads, STORED_QUOTE_SQL,
    StoredQuoteQuery, read_retained_quote,
};
use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};
use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use super::{ID, OWNER, owner, query, quote, signed};

mod preparation;

const SLOT: &str = "d8dfbdb7e8281ce1f5d85ef86609131a7dd934fb32af0a8949ddeacc2097446f";
const QUERY_KEY: &str = "b77926bdc888817b114a79479ae00cabe2b9ee27b9e6ee3753d0c912fc5f95c4";
const NEXT_KEY: &str = "e6f454fd0b7d314bce25ec8481de35b3348427cdb3921d5e679b35203033693b";
const NOW: i64 = 900_000;

#[derive(Default)]
struct Reads {
    stored: Option<Box<RawValue>>,
    history: Vec<HistoricalResult>,
    latest: Vec<LatestObservation>,
    state: Option<QuoteStateRow>,
    fail_latest: bool,
    calls: Vec<&'static str>,
    latest_keys: Vec<String>,
}

impl RetainedQuoteReads for Reads {
    type Error = &'static str;

    async fn stored_quote(
        &mut self,
        query: StoredQuoteQuery<'_>,
    ) -> Result<Option<Box<RawValue>>, Self::Error> {
        assert_eq!(query.bindings(), [SLOT, ID]);
        self.calls.push("quote");
        Ok(self.stored.take())
    }
    async fn historical_results(
        &mut self,
        query: HistoricalResultsQuery<'_>,
    ) -> Result<Vec<HistoricalResult>, Self::Error> {
        assert_eq!(query.bindings(), [SLOT, ID]);
        self.calls.push("history");
        Ok(std::mem::take(&mut self.history))
    }
    async fn latest_debits(
        &mut self,
        queries: &[LatestDebitQuery<'_>],
    ) -> Result<Vec<LatestObservation>, Self::Error> {
        self.calls.push("latest");
        for query in queries {
            let [slot, key] = query.bindings();
            assert_eq!(slot, SLOT);
            self.latest_keys.push(key.to_owned());
        }
        if self.fail_latest {
            return Err("latest failed");
        }
        Ok(std::mem::take(&mut self.latest))
    }
    async fn quote_state(
        &mut self,
        query: QuoteStateQuery<'_>,
    ) -> Result<Option<QuoteStateRow>, Self::Error> {
        assert_eq!(query.bindings(), [ID]);
        self.calls.push("state");
        Ok(self.state.take())
    }
}

fn run(reads: &mut Reads) -> Result<Value, ReadRetainedQuoteError<&'static str>> {
    let slot = CountAccountSlot::from_configuration("staging", "synthetic");
    let owner = owner();
    let mut call = pin!(read_retained_quote(
        reads,
        &slot,
        &owner,
        QuoteId::parse(ID).unwrap()
    ));
    let Poll::Ready(result) = Future::poll(call.as_mut(), &mut Context::from_waker(Waker::noop()))
    else {
        panic!("the in-memory receiver does not suspend");
    };
    result.map(|value| from_str(value.get()).unwrap())
}

fn fixture(targets: Vec<Value>, planned_credits: u32) -> Reads {
    let mut stored = quote();
    stored["targets"] = json!(targets);
    stored["plannedCredits"] = json!(planned_credits);
    Reads {
        stored: Some(raw(json!({"owner": OWNER, "quote": signed(stored)}))),
        ..Reads::default()
    }
}

fn target(query: Value, source: Value) -> Value {
    json!({"scopeRecordId": "synthetic-record", "query": query, "source": source, "blocked": false})
}

fn raw(value: Value) -> Box<RawValue> {
    to_raw_value(&value).unwrap()
}

fn result(id: &str, observed: &str, expires: &str, query: Value) -> Value {
    json!({"outcome": "complete", "evidence": {
        "query": query, "validationKind": "page-1-count", "sourceId": id, "totalCount": 12, "pageSize": 10,
        "returnedPage": 1, "returnedItemCount": 10, "observedAt": observed, "expiresAt": expires
    }})
}

fn latest(value: Value, read_at_ms: i64) -> LatestObservation {
    LatestObservation {
        read_at_ms,
        debit: Some(LatestDebit {
            event_id: "latest".to_owned(),
            result: Some(raw(value)),
        }),
    }
}

fn old_result() -> HistoricalResult {
    HistoricalResult {
        query_key: Some(QUERY_KEY.to_owned()),
        debit_id: Some("history".to_owned()),
        payload: raw(result(
            "history",
            "1969-12-30T00:00:00Z",
            "1969-12-30T00:15:00Z",
            query(),
        )),
    }
}

fn ready_outcome(approvals: u64, outcomes: &[Option<&str>]) -> Option<QuoteStateRow> {
    Some(QuoteStateRow {
        approvals,
        outcomes: outcomes.iter().map(|x| x.map(str::to_owned)).collect(),
    })
}

#[test]
fn fixed_statements_match_the_incumbent_sql() {
    let incumbent = include_str!("../../../../read-model/count-store.ts");
    let normalize = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let incumbent = normalize(incumbent);
    for statement in [
        STORED_QUOTE_SQL,
        HISTORICAL_RESULTS_SQL,
        LATEST_DEBIT_SQL,
        QUOTE_STATE_SQL,
    ] {
        assert!(statement.starts_with("SELECT"));
        assert!(incumbent.contains(&normalize(statement)), "{statement}");
    }
}

#[test]
fn refuses_before_any_related_fetch_when_the_quote_is_missing_or_foreign() {
    let mut missing = Reads::default();
    assert_eq!(run(&mut missing), Err(ReadRetainedQuoteError::Refused));
    assert_eq!(missing.calls, ["quote"]);
    let mut foreign = fixture(vec![target(query(), Value::Null)], 1);
    foreign.stored = Some(raw(json!({"owner":"foreign","quote":signed(quote())})));
    assert_eq!(run(&mut foreign), Err(ReadRetainedQuoteError::Refused));
    assert_eq!(foreign.calls, ["quote"]);
    assert!(QuoteId::parse("not-a-uuid").is_none());
}

#[test]
fn chooses_fresh_latest_at_both_inclusive_boundaries_and_keeps_original_target_order() {
    let mut next_query = query();
    next_query["parentValue"] = json!("next-expansion");
    let mut reads = fixture(
        vec![
            target(query(), Value::Null),
            target(next_query.clone(), Value::Null),
        ],
        1,
    );
    reads.history = vec![old_result()];
    reads.latest = vec![
        latest(
            result(
                "latest",
                "1970-01-01T01:00:00.0009+01:00",
                "1970-01-01T00:15:00.0000Z",
                query(),
            ),
            NOW,
        ),
        latest(
            result(
                "latest",
                "1969-12-31T23:15:00-01:00",
                "1970-01-01T00:30:00Z",
                next_query,
            ),
            NOW,
        ),
    ];
    reads.state = ready_outcome(1, &[Some("complete")]);
    let seal =
        from_str::<Value>(reads.stored.as_ref().unwrap().get()).unwrap()["quote"]["fingerprint"]
            .clone();
    let result = run(&mut reads).unwrap();
    assert_eq!(reads.calls, ["quote", "history", "latest", "state"]);
    assert_eq!(reads.latest_keys, [QUERY_KEY, NEXT_KEY]);
    assert_eq!(
        result["targets"][0]["source"]["observedAt"],
        "1970-01-01T01:00:00.0009+01:00"
    );
    assert_eq!(
        result["targets"][1]["source"]["query"]["parentValue"],
        "next-expansion"
    );
    assert_eq!(result["state"], "complete");
    assert_eq!(result["fingerprint"], seal);
}

#[test]
fn falls_back_to_historical_evidence_without_reapplying_the_latest_age_gate() {
    let fresh = result(
        "latest",
        "1970-01-01T00:00:00Z",
        "1970-01-01T01:00:00Z",
        query(),
    );
    let mut invalid_count = fresh.clone();
    invalid_count["evidence"]["returnedItemCount"] = json!(9);
    let mut foreign_query = query();
    foreign_query["parentValue"] = json!("unrelated");
    for observation in [
        latest(fresh, NOW + 1),
        latest(
            result(
                "latest",
                "1970-01-01T00:00:00Z",
                "1970-01-01T00:14:59.999Z",
                query(),
            ),
            NOW,
        ),
        latest(
            result(
                "latest",
                "1970-01-01T00:15:00.001Z",
                "1970-01-01T01:00:00Z",
                query(),
            ),
            NOW,
        ),
        latest(
            result(
                "foreign-debit",
                "1970-01-01T00:15:00Z",
                "1970-01-01T01:00:00Z",
                query(),
            ),
            NOW,
        ),
        latest(
            result(
                "latest",
                "1970-01-01T00:15:00Z",
                "1970-01-01T01:00:00Z",
                foreign_query,
            ),
            NOW,
        ),
        latest(invalid_count, NOW),
    ] {
        let mut reads = fixture(vec![target(query(), Value::Null)], 1);
        reads.history = vec![old_result()];
        reads.latest = vec![observation];
        let projected = run(&mut reads).unwrap();
        assert_eq!(projected["targets"][0]["source"]["sourceId"], "history");
    }
}

#[test]
fn does_not_skip_the_first_matching_historical_row_or_drop_an_original_snapshot() {
    let original = result(
        "original",
        "1969-12-30T00:00:00Z",
        "1969-12-30T00:15:00Z",
        query(),
    )["evidence"]
        .clone();
    let mut corrupt = old_result();
    corrupt.debit_id = None;
    let mut unrelated = old_result();
    unrelated.query_key = None;
    let mut reads = fixture(vec![target(query(), original.clone())], 0);
    reads.history = vec![unrelated, corrupt, old_result()];
    reads.latest = vec![LatestObservation {
        read_at_ms: NOW,
        debit: None,
    }];
    let projected = run(&mut reads).unwrap();
    assert_eq!(projected["targets"][0]["source"], original);
    assert_eq!(projected["state"], "complete");
}

#[test]
fn preserves_uncertain_before_failed_and_does_not_read_latest_for_empty_targets() {
    for (approvals, outcomes, expected) in [
        (1, vec![Some("failed"), None], "uncertain"),
        (1, vec![Some("failed"), Some("uncertain")], "uncertain"),
        (1, vec![Some("failed")], "failed"),
        (1, vec![], "failed"),
        (0, vec![Some("unknown")], "quoted"),
    ] {
        let mut reads = fixture(vec![target(query(), Value::Null)], 1);
        reads.latest = vec![LatestObservation {
            read_at_ms: NOW,
            debit: None,
        }];
        reads.state = ready_outcome(approvals, &outcomes);
        assert_eq!(run(&mut reads).unwrap()["state"], expected);
    }
    let mut empty = fixture(vec![], 0);
    assert_eq!(run(&mut empty).unwrap()["state"], "complete");
    assert_eq!(empty.calls, ["quote", "history", "state"]);
}

#[test]
fn does_not_turn_a_store_failure_or_incomplete_batch_into_a_retained_result() {
    let mut failed = fixture(vec![target(query(), Value::Null)], 1);
    failed.fail_latest = true;
    assert_eq!(
        run(&mut failed),
        Err(ReadRetainedQuoteError::Store("latest failed"))
    );
    assert_eq!(failed.calls, ["quote", "history", "latest"]);
    let mut partial = fixture(vec![target(query(), Value::Null)], 1);
    assert_eq!(
        run(&mut partial),
        Err(ReadRetainedQuoteError::IncompleteStoreRead)
    );
    assert_eq!(partial.calls, ["quote", "history", "latest"]);
}
